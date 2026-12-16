import { sql } from 'drizzle-orm';
import { eventSeats, type SeatStatus } from '../../db/schema/index.js';

/**
 * THE definition of a seat's effective status (ADR-001). Every read of seat status goes through
 * this expression; never compare event_seats.status directly.
 *
 * A seat stored as 'held' whose held_until has passed is available. It does not matter whether
 * the cleanup job (Phase 5) has run yet. Evaluated with the database clock, now() (ADR-003).
 */
export const effectiveSeatStatus = sql<SeatStatus>`(CASE
  WHEN ${eventSeats.status} = 'held' AND ${eventSeats.heldUntil} <= now() THEN 'available'::seat_status
  ELSE ${eventSeats.status}
END)`;
