import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import { venues, venueSeats } from '../../db/schema/index.js';
import type { SeatSpec } from './layout.js';
import type { Layout } from './venues.schemas.js';

export interface Venue {
  id: string;
  name: string;
  createdAt: Date;
  seatCount: number;
  sections: Layout;
}

export function createVenuesRepository(db: Database) {
  /** Rebuilds the compact layout from the stored seats, in layout order. */
  async function loadLayout(venueId: string): Promise<{ sections: Layout; seatCount: number }> {
    const rows = await db.orm
      .select({
        section: venueSeats.section,
        row: venueSeats.row,
        seats: sql<number>`count(*)::int`,
      })
      .from(venueSeats)
      .where(eq(venueSeats.venueId, venueId))
      .groupBy(venueSeats.section, venueSeats.row)
      .orderBy(sql`min(${venueSeats.position})`);

    const sections: Layout = [];
    for (const { section, row, seats } of rows) {
      let current = sections.at(-1);
      if (current?.name !== section) {
        current = { name: section, rows: [] };
        sections.push(current);
      }
      current.rows.push({ label: row, seats });
    }
    return { sections, seatCount: rows.reduce((total, r) => total + r.seats, 0) };
  }

  /** Ownership is part of the query: another organizer's venue is simply "not found" (ADR-009). */
  async function findOwned(organizerId: string, venueId: string): Promise<Venue | undefined> {
    const [venue] = await db.orm
      .select({ id: venues.id, name: venues.name, createdAt: venues.createdAt })
      .from(venues)
      .where(and(eq(venues.id, venueId), eq(venues.organizerId, organizerId)));
    if (!venue) return undefined;
    return { ...venue, ...(await loadLayout(venue.id)) };
  }

  return {
    async create(organizerId: string, name: string, seats: SeatSpec[]): Promise<Venue> {
      const venueId = await db.orm.transaction(async (tx) => {
        const [venue] = await tx
          .insert(venues)
          .values({ organizerId, name })
          .returning({ id: venues.id });
        if (!venue) throw new Error('INSERT ... RETURNING returned no row');

        // One statement for all seats, whatever the venue size. Each column travels as ONE array
        // parameter and unnest() turns the arrays back into rows. A multi-row VALUES list would
        // need 5 parameters per seat and hit Postgres's 65,535-parameter limit around 13k seats.
        // sql.param() is essential: a bare array in Drizzle's sql`` is spread into ($1, $2, ...).
        await tx.execute(sql`
          INSERT INTO venue_seats (venue_id, section, row, number, position)
          SELECT ${venue.id}, s.section, s.row, s.number, s.position
          FROM unnest(
            ${sql.param(seats.map((s) => s.section))}::text[],
            ${sql.param(seats.map((s) => s.row))}::text[],
            ${sql.param(seats.map((s) => s.number))}::int[],
            ${sql.param(seats.map((s) => s.position))}::int[]
          ) AS s(section, row, number, position)
        `);
        return venue.id;
      });

      const venue = await findOwned(organizerId, venueId);
      if (!venue) throw new Error('venue vanished after creation');
      return venue;
    },

    findOwned,

    /** Section names of a venue the organizer owns, or undefined if it is not theirs. */
    async ownedSectionNames(organizerId: string, venueId: string): Promise<string[] | undefined> {
      const owned = await db.orm
        .select({ id: venues.id })
        .from(venues)
        .where(and(eq(venues.id, venueId), eq(venues.organizerId, organizerId)));
      if (owned.length === 0) return undefined;
      const rows = await db.orm
        .selectDistinct({ section: venueSeats.section })
        .from(venueSeats)
        .where(eq(venueSeats.venueId, venueId));
      return rows.map((r) => r.section);
    },

    async listOwned(organizerId: string) {
      // A join, not a correlated subquery: Drizzle writes single-table select columns without the
      // table name, so `(SELECT ... FROM venue_seats WHERE venue_id = ${venues.id})` would render
      // as `WHERE "venue_id" = "id"`, and "id" would silently resolve to venue_seats.id.
      return db.orm
        .select({
          id: venues.id,
          name: venues.name,
          createdAt: venues.createdAt,
          seatCount: sql<number>`count(${venueSeats.id})::int`,
        })
        .from(venues)
        .leftJoin(venueSeats, eq(venueSeats.venueId, venues.id))
        .where(eq(venues.organizerId, organizerId))
        .groupBy(venues.id)
        .orderBy(desc(venues.createdAt), asc(venues.id));
    },
  };
}

export type VenuesRepository = ReturnType<typeof createVenuesRepository>;
