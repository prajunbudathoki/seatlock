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
  {
    // A held seat and its hold must expire at the same instant. Otherwise there is a window in
    // which the hold is still valid but its seat already reads as available (or the reverse).
    // Caught a real bug: the expiry went through a JS Date (milliseconds) on its way from the hold
    // to the seats and lost Postgres's microseconds.
    invariant: 'a held seat expires exactly when its hold does',
    sql: `
      SELECT s.id AS seat_id, s.held_until, h.id AS hold_id, h.expires_at
        FROM event_seats s
        JOIN holds h ON h.id = s.hold_id
       WHERE s.status = 'held' AND s.held_until IS DISTINCT FROM h.expires_at`,
  },
  {
    // An order awaiting payment is backed by a hold awaiting payment, and the reverse (FR-13).
    invariant: 'pending_payment orders and payment_pending holds come in pairs',
    sql: `
      SELECT o.id AS order_id, o.status AS order_status, h.id AS hold_id, h.status AS hold_status
        FROM holds h
        FULL JOIN orders o ON o.hold_id = h.id
       WHERE (o.status = 'pending_payment' AND h.status IS DISTINCT FROM 'payment_pending')
          OR (h.status = 'payment_pending' AND o.id IS NULL)`,
  },
  {
    // An order contains exactly its hold's seats, and its total is the sum of its items.
    invariant: "an order has exactly its hold's seats and the right total",
    sql: `
      SELECT o.id AS order_id, o.total_cents,
             (SELECT coalesce(sum(i.price_cents), 0) FROM order_items i WHERE i.order_id = o.id) AS items_total,
             (SELECT count(*) FROM order_items i WHERE i.order_id = o.id) AS items,
             (SELECT count(*) FROM hold_seats hs WHERE hs.hold_id = o.hold_id) AS hold_seats
        FROM orders o
       WHERE o.total_cents <> (SELECT coalesce(sum(i.price_cents), 0) FROM order_items i WHERE i.order_id = o.id)
          OR (SELECT count(*) FROM order_items i WHERE i.order_id = o.id)
             <> (SELECT count(*) FROM hold_seats hs WHERE hs.hold_id = o.hold_id)`,
  },
  {
    // NFR-2, the money invariant: wherever money was taken (payment succeeded), the order is
    // confirmed with a booking for every item. Money that could not be honored is never left
    // 'succeeded': it is refund_pending or refunded.
    invariant: 'money taken means a confirmed order with every seat booked',
    sql: `
      SELECT p.id AS payment_id, o.id AS order_id, o.status AS order_status,
             (SELECT count(*) FROM bookings b WHERE b.order_id = o.id) AS bookings,
             (SELECT count(*) FROM order_items i WHERE i.order_id = o.id) AS items
        FROM payments p
        JOIN orders o ON o.id = p.order_id
       WHERE p.status = 'succeeded'
         AND (o.status <> 'confirmed'
              OR (SELECT count(*) FROM bookings b WHERE b.order_id = o.id)
                 <> (SELECT count(*) FROM order_items i WHERE i.order_id = o.id))`,
  },
  {
    // The reverse: a confirmed order was paid for, and its hold was converted.
    invariant: 'a confirmed order has a succeeded payment and a converted hold',
    sql: `
      SELECT o.id AS order_id, p.status AS payment_status, h.status AS hold_status
        FROM orders o
        JOIN holds h ON h.id = o.hold_id
        LEFT JOIN payments p ON p.order_id = o.id
       WHERE o.status = 'confirmed'
         AND (p.status IS DISTINCT FROM 'succeeded' OR h.status <> 'converted')`,
  },
  {
    // Refunds only ever belong to orders that did not go ahead.
    invariant: 'a refund belongs to a cancelled or failed order',
    sql: `
      SELECT p.id AS payment_id, p.status, o.status AS order_status
        FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.status IN ('refund_pending', 'refunded') AND o.status NOT IN ('cancelled', 'failed')`,
  },
  {
    // A seat is sold exactly when it has a booking (the booking is the record of the sale).
    invariant: 'a seat is sold if and only if it has a booking',
    sql: `
      SELECT s.id AS seat_id, s.status, b.id AS booking_id
        FROM event_seats s
        LEFT JOIN bookings b ON b.event_seat_id = s.id
       WHERE (s.status = 'sold') <> (b.id IS NOT NULL)`,
  },
  {
    // What we charge is what the order says.
    invariant: "a payment's amount is its order's total",
    sql: `
      SELECT p.id AS payment_id, p.amount_cents, o.total_cents
        FROM payments p JOIN orders o ON o.id = p.order_id
       WHERE p.amount_cents <> o.total_cents`,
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
