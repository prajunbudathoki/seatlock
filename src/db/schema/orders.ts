import { sql } from 'drizzle-orm';
import {
  check,
  foreignKey,
  index,
  integer,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';
import { events, eventSeats } from './events.js';
import { holds, holdSeats } from './holds.js';
import { users } from './users.js';

/** PRD §5.4. Phase 6 creates orders in `pending_payment`; Phase 7's payment outcome moves them on. */
export const orderStatus = pgEnum('order_status', [
  'pending_payment',
  'confirmed',
  'failed',
  'cancelled',
]);
export type OrderStatus = (typeof orderStatus.enumValues)[number];

/** What a customer is paying for: one checked-out hold, with prices frozen at checkout. */
export const orders = pgTable(
  'orders',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    holdId: uuid('hold_id').notNull(),
    status: orderStatus('status').notNull().default('pending_payment'),
    /** Integer cents (ADR-006): the sum of the items' price snapshots. */
    totalCents: integer('total_cents').notNull(),
    currency: text('currency').notNull().default('USD'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    // The last line of defense for PRD §11 #4: whatever the application does, one hold can
    // become at most one order.
    unique('orders_hold_id_unique').on(t.holdId),
    // Target of order_items' composite foreign key.
    unique('orders_id_hold_id_unique').on(t.id, t.holdId),
    // The order belongs to the hold's owner, for the hold's event. The database refuses
    // anything else, even if application code had a bug.
    foreignKey({
      name: 'orders_hold_same_user_fk',
      columns: [t.holdId, t.userId],
      foreignColumns: [holds.id, holds.userId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'orders_hold_same_event_fk',
      columns: [t.holdId, t.eventId],
      foreignColumns: [holds.id, holds.eventId],
    }).onDelete('restrict'),
    index('orders_user_id_created_at_idx').on(t.userId, t.createdAt),
    check('orders_total_non_negative', sql`${t.totalCents} >= 0`),
    check('orders_currency_usd', sql`${t.currency} = 'USD'`),
  ],
);

/**
 * One seat of an order, with its price as it was at checkout (a snapshot: a receipt must never
 * change because something else did).
 */
export const orderItems = pgTable(
  'order_items',
  {
    orderId: uuid('order_id').notNull(),
    /** Redundant on purpose: lets the foreign keys below require that the seat is one of THIS
     * order's hold's seats. */
    holdId: uuid('hold_id').notNull(),
    eventSeatId: uuid('event_seat_id').notNull(),
    tierName: text('tier_name').notNull(),
    priceCents: integer('price_cents').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.orderId, t.eventSeatId] }),
    foreignKey({
      name: 'order_items_order_same_hold_fk',
      columns: [t.orderId, t.holdId],
      foreignColumns: [orders.id, orders.holdId],
    }).onDelete('cascade'),
    // An order can only contain seats its hold actually claimed.
    foreignKey({
      name: 'order_items_seat_of_hold_fk',
      columns: [t.holdId, t.eventSeatId],
      foreignColumns: [holdSeats.holdId, holdSeats.eventSeatId],
    }).onDelete('restrict'),
    foreignKey({
      name: 'order_items_event_seat_fk',
      columns: [t.eventSeatId],
      foreignColumns: [eventSeats.id],
    }).onDelete('restrict'),
    check('order_items_price_non_negative', sql`${t.priceCents} >= 0`),
  ],
);

export type OrderRow = typeof orders.$inferSelect;
