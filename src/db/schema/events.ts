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
// Circular import (holds references events, event_seats references holds) is safe: Drizzle
// resolves references lazily, through the () => holds.id callbacks.
import { holds } from './holds.js';
import { users } from './users.js';
import { venues } from './venues.js';

export const eventStatus = pgEnum('event_status', ['draft', 'published']);
export type EventStatus = (typeof eventStatus.enumValues)[number];

export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizerId: uuid('organizer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    venueId: uuid('venue_id').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    startsAt: timestamp('starts_at', { withTimezone: true }).notNull(),
    /** IANA zone of the venue (e.g. "America/Denver"), for displaying local time. */
    timezone: text('timezone').notNull(),
    status: eventStatus('status').notNull().default('draft'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => sql`now()`),
  },
  (t) => [
    // The venue must belong to the SAME organizer as the event. Enforced by the database, so no
    // code path can create an event at someone else's venue.
    foreignKey({
      name: 'events_venue_same_organizer_fk',
      columns: [t.venueId, t.organizerId],
      foreignColumns: [venues.id, venues.organizerId],
    }).onDelete('restrict'),
    check(
      'events_published_at_matches_status',
      sql`(${t.status} = 'published') = (${t.publishedAt} IS NOT NULL)`,
    ),
    index('events_organizer_id_idx').on(t.organizerId),
    // Serves the public listing (published events ordered by start time, keyset pagination).
    index('events_published_listing_idx')
      .on(t.startsAt, t.id)
      .where(sql`${t.status} = 'published'`),
  ],
);

export const priceTiers = pgTable(
  'price_tiers',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    /** Integer cents, never floating point (ADR-006). */
    priceCents: integer('price_cents').notNull(),
    currency: text('currency').notNull().default('USD'),
  },
  (t) => [
    unique('price_tiers_event_name_unique').on(t.eventId, t.name),
    // Target of the composite foreign key from event_seats.
    unique('price_tiers_event_id_id_unique').on(t.eventId, t.id),
    check('price_tiers_price_non_negative', sql`${t.priceCents} >= 0`),
    check('price_tiers_currency_usd', sql`${t.currency} = 'USD'`),
  ],
);

export const seatStatus = pgEnum('seat_status', ['available', 'held', 'sold']);
export type SeatStatus = (typeof seatStatus.enumValues)[number];

/**
 * One seat at one event: where availability lives (ADR-001). Seat labels are COPIED from the
 * venue, so later venue changes never alter a published event.
 *
 * The stored `status` is not the whole truth: a 'held' seat whose held_until has passed is
 * effectively available. Always read status through effectiveSeatStatus (modules/seats).
 */
export const eventSeats = pgTable(
  'event_seats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id, { onDelete: 'cascade' }),
    priceTierId: uuid('price_tier_id').notNull(),
    section: text('section').notNull(),
    row: text('row').notNull(),
    number: integer('number').notNull(),
    position: integer('position').notNull(),
    status: seatStatus('status').notNull().default('available'),
    /** The hold currently holding this seat (only while status = 'held'). */
    holdId: uuid('hold_id'),
    heldUntil: timestamp('held_until', { withTimezone: true }),
  },
  (t) => [
    unique('event_seats_location_unique').on(t.eventId, t.section, t.row, t.number),
    // Target of hold_seats' composite foreign key.
    unique('event_seats_id_event_id_unique').on(t.id, t.eventId),
    // Expiry sweeper (ADR-004): find held seats whose time is up without scanning every seat.
    index('event_seats_held_until_idx')
      .on(t.heldUntil)
      .where(sql`${t.status} = 'held'`),
    // Releasing a hold: find its seats.
    index('event_seats_hold_id_idx')
      .on(t.holdId)
      .where(sql`${t.holdId} IS NOT NULL`),
    // A seat can only be held by a hold for the seat's own event.
    foreignKey({
      name: 'event_seats_hold_same_event_fk',
      columns: [t.holdId, t.eventId],
      foreignColumns: [holds.id, holds.eventId],
    }).onDelete('restrict'),
    // A seat's price tier must belong to the seat's own event.
    foreignKey({
      name: 'event_seats_tier_same_event_fk',
      columns: [t.eventId, t.priceTierId],
      foreignColumns: [priceTiers.eventId, priceTiers.id],
    }).onDelete('cascade'),
    // 'held' and the hold columns must agree: a held seat always says by whom and until when,
    // and a seat that is not held carries no stale hold data.
    check(
      'event_seats_hold_columns_match_status',
      sql`(${t.status} = 'held' AND ${t.holdId} IS NOT NULL AND ${t.heldUntil} IS NOT NULL)
       OR (${t.status} <> 'held' AND ${t.holdId} IS NULL AND ${t.heldUntil} IS NULL)`,
    ),
  ],
);

export type EventRow = typeof events.$inferSelect;
export type PriceTierRow = typeof priceTiers.$inferSelect;
export type EventSeatRow = typeof eventSeats.$inferSelect;
