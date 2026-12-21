import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { events, eventSeats } from './events.js';
import { orderItems, orders } from './orders.js';
import { users } from './users.js';

/**
 * PRD §5.5. `unknown` means "we asked and never heard back": never treated as failed, because the
 * customer may have been charged (resolved by reconciliation, ADR-014).
 */
export const paymentStatus = pgEnum('payment_status', [
  'initiated',
  'succeeded',
  'failed',
  'unknown',
  'refund_pending',
  'refunded',
]);
export type PaymentStatus = (typeof paymentStatus.enumValues)[number];

/** One attempt to charge for an order. Its id is also the gateway idempotency key (ADR-013). */
export const payments = pgTable(
  'payments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id')
      .notNull()
      .references(() => orders.id, { onDelete: 'restrict' }),
    status: paymentStatus('status').notNull().default('initiated'),
    amountCents: integer('amount_cents').notNull(),
    currency: text('currency').notNull().default('USD'),
    /** Opaque token from the client (simulated: `sim_ok`, `sim_decline`). Never card data (NFR-5). */
    paymentToken: text('payment_token').notNull(),
    /** The gateway's id for the charge, once it has told us. */
    gatewayChargeId: text('gateway_charge_id'),
    /**
     * Reconciliation lease (ADR-014): the earliest time reconciliation may look at this payment
     * again. Set on insert to now() + RECONCILE_AFTER_SECONDS, so the normal path (direct answer,
     * webhook) always gets the first chance; pushed forward, with backoff, each time it is claimed.
     */
    nextReconcileAt: timestamp('next_reconcile_at', { withTimezone: true }).notNull().defaultNow(),
    reconcileAttempts: integer('reconcile_attempts').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    // PRD §11 #4: one order, one payment. A failed payment fails the order (FR-20); paying again
    // means a new hold and a new order.
    unique('payments_order_id_unique').on(t.orderId),
    unique('payments_gateway_charge_id_unique').on(t.gatewayChargeId),
    // Reconciliation: unresolved payments that are due.
    index('payments_reconcile_due_idx')
      .on(t.nextReconcileAt)
      .where(sql`${t.status} IN ('initiated', 'unknown', 'refund_pending')`),
    check('payments_amount_non_negative', sql`${t.amountCents} >= 0`),
    check('payments_currency_usd', sql`${t.currency} = 'USD'`),
  ],
);

/**
 * Every gateway webhook event we have processed, by the gateway's event id. Inserted in the SAME
 * transaction as the change the event causes, so an event is applied at most once (FR-17): a
 * redelivery conflicts on the primary key and changes nothing.
 */
export const paymentEvents = pgTable('payment_events', {
  gatewayEventId: text('gateway_event_id').primaryKey(),
  paymentId: uuid('payment_id')
    .notNull()
    .references(() => payments.id, { onDelete: 'restrict' }),
  type: text('type').notNull(),
  /** What the event did: 'applied', or 'ignored' (stale, or the payment had already moved on). */
  outcome: text('outcome').notNull(),
  receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
});

/** A sold seat: the final record that a user owns it. */
export const bookings = pgTable(
  'bookings',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    orderId: uuid('order_id').notNull(),
    eventSeatId: uuid('event_seat_id').notNull(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // NFR-1: no seat is ever sold twice, enforced by the database whatever the code does.
    unique('bookings_event_seat_id_unique').on(t.eventSeatId),
    // A booking is one of its order's items: it cannot name a seat the order did not contain.
    foreignKey({
      name: 'bookings_order_item_fk',
      columns: [t.orderId, t.eventSeatId],
      foreignColumns: [orderItems.orderId, orderItems.eventSeatId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'bookings_event_seat_fk',
      columns: [t.eventSeatId],
      foreignColumns: [eventSeats.id],
    }).onDelete('restrict'),
    index('bookings_user_id_idx').on(t.userId),
  ],
);
