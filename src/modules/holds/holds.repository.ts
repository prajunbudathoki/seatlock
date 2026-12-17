import { and, asc, eq, lte, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../../db/client.js';
import {
  events,
  eventSeats,
  holds,
  holdSeats,
  priceTiers,
  type HoldStatus,
} from '../../db/schema/index.js';

export interface HoldDetail {
  id: string;
  eventId: string;
  status: HoldStatus;
  expiresAt: Date;
  createdAt: Date;
  seats: {
    id: string;
    section: string;
    row: string;
    number: number;
    priceTierId: string;
    priceCents: number;
  }[];
  totalCents: number;
  currency: 'USD';
}

/**
 * An 'active' hold whose expiry has passed is expired, whether or not anything has recorded it
 * yet: the same derived-state idea as effectiveSeatStatus. ('payment_pending' holds leave that
 * state only through the payment outcome, PRD §5.3.)
 */
const effectiveHoldStatus = sql<HoldStatus>`(CASE
  WHEN ${holds.status} = 'active' AND ${holds.expiresAt} <= now() THEN 'expired'::hold_status
  ELSE ${holds.status}
END)`;

export function createHoldsRepository(db: Database) {
  return {
    /** Is the event open for holds? Published events are frozen, so no lock is needed. */
    async eventBookability(tx: Transaction, eventId: string) {
      const [event] = await tx
        .select({ hasStarted: sql<boolean>`${events.startsAt} <= now()` })
        .from(events)
        .where(and(eq(events.id, eventId), eq(events.status, 'published')));
      return event;
    },

    /**
     * The caller's own 'active' holds for this event that have run out of time become 'expired'.
     * Needed because the FR-8 unique index cannot look at the clock: without this, a hold that
     * expired but was never cleaned up would block the user from ever holding seats again.
     */
    async expireOwnStaleHolds(tx: Transaction, userId: string, eventId: string): Promise<void> {
      await tx
        .update(holds)
        .set({ status: 'expired' })
        .where(
          and(
            eq(holds.userId, userId),
            eq(holds.eventId, eventId),
            eq(holds.status, 'active'),
            lte(holds.expiresAt, sql`now()`),
          ),
        );
    },

    async insertHold(tx: Transaction, userId: string, eventId: string, ttlSeconds: number) {
      const [hold] = await tx
        .insert(holds)
        .values({ userId, eventId, expiresAt: sql`now() + make_interval(secs => ${ttlSeconds})` })
        .returning({ id: holds.id, expiresAt: holds.expiresAt });
      if (!hold) throw new Error('INSERT ... RETURNING returned no row');
      return hold;
    },

    async insertHoldSeats(tx: Transaction, holdId: string, eventId: string, seatIds: string[]) {
      await tx
        .insert(holdSeats)
        .values(seatIds.map((eventSeatId) => ({ holdId, eventSeatId, eventId })));
    },

    /** The caller's hold status as the outside world should see it, or undefined if not theirs. */
    async ownedEffectiveStatus(userId: string, holdId: string): Promise<HoldStatus | undefined> {
      const [hold] = await db.orm
        .select({ status: effectiveHoldStatus })
        .from(holds)
        .where(and(eq(holds.id, holdId), eq(holds.userId, userId)));
      return hold?.status;
    },

    /**
     * Locks every seat this hold currently holds, in id order. ADR-011: a transaction that
     * locks seats AND a hold row always takes the seats first, in id order, so it can never form
     * a cycle with hold creation (which also locks seats in id order).
     */
    async lockSeatsOfHold(tx: Transaction, holdId: string): Promise<void> {
      await tx
        .select({ id: eventSeats.id })
        .from(eventSeats)
        .where(eq(eventSeats.holdId, holdId))
        .orderBy(asc(eventSeats.id))
        .for('update');
    },

    /** Conditional update: only the owner's still-valid active hold becomes 'released'. */
    async markReleased(tx: Transaction, userId: string, holdId: string): Promise<boolean> {
      const released = await tx
        .update(holds)
        .set({ status: 'released' })
        .where(
          and(
            eq(holds.id, holdId),
            eq(holds.userId, userId),
            eq(holds.status, 'active'),
            sql`${holds.expiresAt} > now()`,
          ),
        )
        .returning({ id: holds.id });
      return released.length > 0;
    },

    /** Frees the seats still held by this hold. Returns how many. */
    async freeSeatsOfHold(tx: Transaction, holdId: string): Promise<number> {
      const freed = await tx
        .update(eventSeats)
        .set({ status: 'available', holdId: null, heldUntil: null })
        .where(and(eq(eventSeats.holdId, holdId), eq(eventSeats.status, 'held')))
        .returning({ id: eventSeats.id });
      return freed.length;
    },

    /** The user's open hold for an event (for the FR-8 conflict response). */
    async findOpenHoldId(userId: string, eventId: string): Promise<string | undefined> {
      const [hold] = await db.orm
        .select({ id: holds.id })
        .from(holds)
        .where(
          and(
            eq(holds.userId, userId),
            eq(holds.eventId, eventId),
            sql`${holds.status} IN ('active', 'payment_pending')`,
          ),
        );
      return hold?.id;
    },

    /** Ownership in the query (ADR-009): another user's hold is "not found". */
    async findOwned(userId: string, holdId: string): Promise<HoldDetail | undefined> {
      const [hold] = await db.orm
        .select({
          id: holds.id,
          eventId: holds.eventId,
          status: effectiveHoldStatus,
          expiresAt: holds.expiresAt,
          createdAt: holds.createdAt,
        })
        .from(holds)
        .where(and(eq(holds.id, holdId), eq(holds.userId, userId)));
      if (!hold) return undefined;

      const seats = await db.orm
        .select({
          id: eventSeats.id,
          section: eventSeats.section,
          row: eventSeats.row,
          number: eventSeats.number,
          priceTierId: eventSeats.priceTierId,
          priceCents: priceTiers.priceCents,
        })
        .from(holdSeats)
        .innerJoin(eventSeats, eq(eventSeats.id, holdSeats.eventSeatId))
        .innerJoin(priceTiers, eq(priceTiers.id, eventSeats.priceTierId))
        .where(eq(holdSeats.holdId, holdId))
        .orderBy(asc(eventSeats.position));

      return {
        ...hold,
        seats,
        totalCents: seats.reduce((total, s) => total + s.priceCents, 0),
        currency: 'USD',
      };
    },
  };
}

export type HoldsRepository = ReturnType<typeof createHoldsRepository>;
