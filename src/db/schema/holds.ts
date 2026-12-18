import { sql } from 'drizzle-orm';
import {
  foreignKey,
  index,
  pgEnum,
  pgTable,
  primaryKey,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { events, eventSeats } from './events.js';
import { users } from './users.js';

/** PRD §5.3. Only the first two states can claim seats. */
export const holdStatus = pgEnum('hold_status', [
  'active',
  'payment_pending',
  'converted',
  'released',
  'expired',
]);
export type HoldStatus = (typeof holdStatus.enumValues)[number];

/** A user's temporary claim on one or more seats of one event. */
export const holds = pgTable(
  'holds',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'restrict' }),
    status: holdStatus('status').notNull().default('active'),
    /** Database clock (ADR-003). The hold is only valid while expires_at > now(). */
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    // FR-8: at most one open hold per user per event, enforced by the database. Two concurrent
    // requests from the same user cannot both create one. The predicate cannot mention now()
    // (index predicates must be immutable), so an expired-but-still-'active' hold must be marked
    // 'expired' before the user can open a new one (done inside the hold transaction).
    uniqueIndex('holds_one_open_per_user_event')
      .on(t.userId, t.eventId)
      .where(sql`${t.status} IN ('active', 'payment_pending')`),
    index('holds_event_id_idx').on(t.eventId),
    // Expiry sweeper: active holds whose time is up.
    index('holds_active_expires_at_idx')
      .on(t.expiresAt)
      .where(sql`${t.status} = 'active'`),
    // Target of composite foreign keys: lets the database check that seats and holds belong to
    // the same event.
    unique('holds_id_event_id_unique').on(t.id, t.eventId),
    // Target of orders' composite foreign key: an order belongs to its hold's owner.
    unique('holds_id_user_id_unique').on(t.id, t.userId),
  ],
);

/**
 * Which seats a hold claimed. Kept as history after the hold ends (the seat's own hold_id is
 * overwritten when someone else holds it), and the basis of the double-booking invariant:
 * every seat of a still-valid hold must point back to that hold.
 */
export const holdSeats = pgTable(
  'hold_seats',
  {
    holdId: uuid('hold_id').notNull(),
    eventSeatId: uuid('event_seat_id').notNull(),
    /** Redundant on purpose: lets both foreign keys below require the SAME event. */
    eventId: uuid('event_id').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.holdId, t.eventSeatId] }),
    foreignKey({
      name: 'hold_seats_hold_same_event_fk',
      columns: [t.holdId, t.eventId],
      foreignColumns: [holds.id, holds.eventId],
    }).onDelete('cascade'),
    foreignKey({
      name: 'hold_seats_seat_same_event_fk',
      columns: [t.eventSeatId, t.eventId],
      foreignColumns: [eventSeats.id, eventSeats.eventId],
    }).onDelete('restrict'),
    index('hold_seats_event_seat_id_idx').on(t.eventSeatId),
  ],
);

export type HoldRow = typeof holds.$inferSelect;
