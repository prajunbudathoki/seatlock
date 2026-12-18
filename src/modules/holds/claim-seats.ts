import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Transaction } from '../../db/client.js';
import { eventSeats } from '../../db/schema/index.js';
import { effectiveSeatStatus } from '../seats/effective-status.js';

export interface ClaimRequest {
  eventId: string;
  /** Distinct seat IDs. */
  seatIds: string[];
  holdId: string;
}

/**
 * A seat's held_until is copied from its hold row INSIDE Postgres. Never pass it through a JS Date:
 * Date has millisecond precision, timestamptz has microseconds, so the seat would expire up to
 * 1 ms before its hold (caught by the 'a held seat expires exactly when its hold does' invariant).
 */
export const heldUntilOfHold = (holdId: string) =>
  sql<Date>`(SELECT expires_at FROM holds WHERE id = ${holdId})`;

export type ClaimOutcome =
  | { kind: 'claimed' }
  | { kind: 'unknown-seats'; seatIds: string[] }
  | { kind: 'unavailable'; seatIds: string[] };

/**
 * Atomically marks every requested seat as held by `holdId`, or changes nothing and says why.
 * Must run inside the caller's transaction, which also contains the hold row.
 */
export type SeatClaim = (tx: Transaction, request: ClaimRequest) => Promise<ClaimOutcome>;

/**
 * ADR-002: pessimistic row locks, taken in sorted order.
 *
 *   1. SELECT ... ORDER BY id FOR UPDATE locks the requested seat rows. A concurrent request for
 *      any of the same seats now WAITS here until this transaction commits or rolls back.
 *   2. With the locks held, read each seat's effective status. Nobody can change these rows
 *      until we finish, so "available" now stays true until our UPDATE.
 *   3. If all are available, mark them held.
 *
 * Why the waiting request then gets a 409: under READ COMMITTED, when the lock is released,
 * Postgres re-reads the locked row's latest committed version before returning it. The waiter
 * sees status = 'held' by the winner, so its availability check fails.
 *
 * Why ORDER BY id: two requests for {A12, A13} and {A13, A12} lock in the same order (A12
 * first), so neither can hold one lock while waiting for the other's: no deadlock between holds.
 */
export const claimWithRowLocks: SeatClaim = async (tx, { eventId, seatIds, holdId }) => {
  const locked = await tx
    .select({ id: eventSeats.id, status: effectiveSeatStatus })
    .from(eventSeats)
    .where(and(eq(eventSeats.eventId, eventId), inArray(eventSeats.id, seatIds)))
    .orderBy(asc(eventSeats.id))
    .for('update');

  if (locked.length !== seatIds.length) {
    const found = new Set(locked.map((s) => s.id));
    return { kind: 'unknown-seats', seatIds: seatIds.filter((id) => !found.has(id)) };
  }

  const unavailable = locked.filter((s) => s.status !== 'available').map((s) => s.id);
  if (unavailable.length > 0) return { kind: 'unavailable', seatIds: unavailable };

  await tx
    .update(eventSeats)
    .set({ status: 'held', holdId, heldUntil: heldUntilOfHold(holdId) })
    .where(and(eq(eventSeats.eventId, eventId), inArray(eventSeats.id, seatIds)));

  return { kind: 'claimed' };
};

/**
 * Alternative (ADR-002, compared in ADR-010): one conditional UPDATE, no separate read.
 *
 *   UPDATE event_seats SET status = 'held', ...
 *    WHERE event_id = $1 AND id IN (...) AND <effectively available>
 *   RETURNING id
 *
 * The availability check and the write are one statement. When two transactions target the same
 * row, the second UPDATE waits for the first to commit, then Postgres re-evaluates the WHERE
 * against the row's new version (READ COMMITTED "re-check"), sees 'held', and skips the row. Same
 * guarantee as row locks, one fewer round trip.
 *
 * All-or-nothing comes from the caller: if fewer rows changed than requested, the caller throws
 * and the transaction rolls back, undoing the partial update.
 */
export const claimWithConditionalUpdate: SeatClaim = async (tx, { eventId, seatIds, holdId }) => {
  const claimed = await tx
    .update(eventSeats)
    .set({ status: 'held', holdId, heldUntil: heldUntilOfHold(holdId) })
    .where(
      and(
        eq(eventSeats.eventId, eventId),
        inArray(eventSeats.id, seatIds),
        sql`${effectiveSeatStatus} = 'available'`,
      ),
    )
    .returning({ id: eventSeats.id });
  if (claimed.length === seatIds.length) return { kind: 'claimed' };

  // Only on failure: work out which seats were the problem (we roll back either way).
  const existing = await tx
    .select({ id: eventSeats.id })
    .from(eventSeats)
    .where(and(eq(eventSeats.eventId, eventId), inArray(eventSeats.id, seatIds)));
  const found = new Set(existing.map((s) => s.id));
  const unknown = seatIds.filter((id) => !found.has(id));
  if (unknown.length > 0) return { kind: 'unknown-seats', seatIds: unknown };

  const won = new Set(claimed.map((s) => s.id));
  return { kind: 'unavailable', seatIds: seatIds.filter((id) => !won.has(id)) };
};
