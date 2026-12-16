import { sql } from 'drizzle-orm';
import { check, index, integer, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

/** A place with a fixed seat layout, owned by one organizer. Immutable after creation (MVP). */
export const venues = pgTable(
  'venues',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    organizerId: uuid('organizer_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('venues_organizer_id_idx').on(t.organizerId),
    // Target of the composite foreign key from events: lets the database itself guarantee that an
    // event's venue belongs to the event's organizer.
    unique('venues_id_organizer_id_unique').on(t.id, t.organizerId),
  ],
);

/** A physical seat. Has no availability: that lives on event_seats (ADR-001). */
export const venueSeats = pgTable(
  'venue_seats',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    venueId: uuid('venue_id')
      .notNull()
      .references(() => venues.id, { onDelete: 'cascade' }),
    section: text('section').notNull(),
    row: text('row').notNull(),
    number: integer('number').notNull(),
    /** Order of the seat in the organizer's layout, so seat maps render as designed. */
    position: integer('position').notNull(),
  },
  (t) => [
    unique('venue_seats_location_unique').on(t.venueId, t.section, t.row, t.number),
    check('venue_seats_number_positive', sql`${t.number} > 0`),
  ],
);

export type VenueRow = typeof venues.$inferSelect;
