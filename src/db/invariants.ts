import type { Database } from './client.js';

/**
 * The core guarantees of SeatLock, written as queries that must return no rows.
 * Run after concurrency tests, and against any database with `npm run check:invariants`.
 */
export interface InvariantViolation {
  invariant: string;
  details: Record<string, unknown>;
}

const CHECKS: { invariant: string; sql: string }[] = [
  {
    // The double-booking check. A hold that is still valid (open state, not expired) was promised
    // its seats. If any of those seats now points to a different hold, or is no longer held, two
    // people were told they have the same seat.
    invariant: 'every seat of a valid hold is held by that hold',
    sql: `
      SELECT h.id AS hold_id, s.id AS seat_id, s.status AS seat_status, s.hold_id AS seat_hold_id
        FROM holds h
        JOIN hold_seats hs ON hs.hold_id = h.id
        JOIN event_seats s ON s.id = hs.event_seat_id
       WHERE h.status IN ('active', 'payment_pending')
         AND h.expires_at > now()
         AND (s.status <> 'held' OR s.hold_id IS DISTINCT FROM h.id)`,
  },
  {
    // A seat that is effectively held must belong to a hold that is still open.
    invariant: 'every effectively held seat belongs to an open hold',
    sql: `
      SELECT s.id AS seat_id, s.hold_id, h.status AS hold_status
        FROM event_seats s
        JOIN holds h ON h.id = s.hold_id
       WHERE s.status = 'held' AND s.held_until > now()
         AND h.status NOT IN ('active', 'payment_pending')`,
  },
];

export async function findInvariantViolations(db: Database): Promise<InvariantViolation[]> {
  const violations: InvariantViolation[] = [];
  for (const check of CHECKS) {
    const { rows } = await db.pool.query<Record<string, unknown>>(check.sql);
    for (const details of rows) violations.push({ invariant: check.invariant, details });
  }
  return violations;
}
