import { and, asc, desc, eq, or, sql, type SQL } from 'drizzle-orm';
import type { Database } from '../../db/client.js';
import {
  events,
  eventSeats,
  priceTiers,
  venues,
  type EventStatus,
  type SeatStatus,
} from '../../db/schema/index.js';
import { effectiveSeatStatus } from '../seats/effective-status.js';
import type { EventCursor } from './cursor.js';
import type { CreateEventBody, UpdateEventBody } from './events.schemas.js';

export interface EventSummary {
  id: string;
  name: string;
  startsAt: Date;
  timezone: string;
  status: EventStatus;
  venue: { id: string; name: string };
}

export interface EventDetail extends EventSummary {
  description: string | null;
  publishedAt: Date | null;
  createdAt: Date;
  priceTiers: { id: string; name: string; priceCents: number; currency: string }[];
  seatCounts: Record<SeatStatus, number> & { total: number };
}

const summaryColumns = {
  id: events.id,
  name: events.name,
  startsAt: events.startsAt,
  timezone: events.timezone,
  status: events.status,
  venue: { id: venues.id, name: venues.name },
};

/** Published events are visible to everyone; drafts only to their organizer. */
function visibleTo(viewerId: string | undefined): SQL | undefined {
  const published = eq(events.status, 'published');
  return viewerId ? or(published, eq(events.organizerId, viewerId)) : published;
}

export function createEventsRepository(db: Database) {
  return {
    /**
     * Creates the event, its price tiers, and a copy of every venue seat, in ONE transaction:
     * either the event exists with all its seats, or nothing was written at all.
     *
     * @param tierBySection maps every venue section to the name of its price tier
     */
    async createDraft(
      organizerId: string,
      input: CreateEventBody,
      tierBySection: Map<string, string>,
    ): Promise<string> {
      return db.orm.transaction(async (tx) => {
        const [event] = await tx
          .insert(events)
          .values({
            organizerId,
            venueId: input.venueId,
            name: input.name,
            description: input.description ?? null,
            startsAt: input.startsAt,
            timezone: input.timezone,
          })
          .returning({ id: events.id });
        if (!event) throw new Error('INSERT ... RETURNING returned no row');

        const tiers = await tx
          .insert(priceTiers)
          .values(
            input.priceTiers.map((t) => ({
              eventId: event.id,
              name: t.name,
              priceCents: t.priceCents,
            })),
          )
          .returning({ id: priceTiers.id, name: priceTiers.name });
        const tierIdByName = new Map(tiers.map((t) => [t.name, t.id]));

        const sections = [...tierBySection.keys()];
        const tierIds = sections.map((section) => {
          const tierId = tierIdByName.get(tierBySection.get(section) ?? '');
          if (!tierId) throw new Error(`no tier id for section ${section}`);
          return tierId;
        });

        // Copy the venue's seats inside Postgres with INSERT ... SELECT: thousands of rows are
        // never shipped to Node and back. The unnest() join attaches each seat's price tier.
        await tx.execute(sql`
          INSERT INTO event_seats (event_id, price_tier_id, section, row, number, position)
          SELECT ${event.id}, m.tier_id, vs.section, vs.row, vs.number, vs.position
          FROM venue_seats vs
          JOIN unnest(${sql.param(sections)}::text[], ${sql.param(tierIds)}::uuid[])
            AS m(section, tier_id) ON m.section = vs.section
          WHERE vs.venue_id = ${input.venueId}
        `);

        return event.id;
      });
    },

    /**
     * Conditional update: changes the event only if it is the caller's AND still a draft, checked
     * and applied in one atomic statement. Returns false when nothing matched.
     */
    async updateDraft(
      organizerId: string,
      eventId: string,
      patch: UpdateEventBody,
    ): Promise<boolean> {
      const updated = await db.orm
        .update(events)
        .set(patch)
        .where(
          and(
            eq(events.id, eventId),
            eq(events.organizerId, organizerId),
            eq(events.status, 'draft'),
          ),
        )
        .returning({ id: events.id });
      return updated.length > 0;
    },

    /** Same pattern: publish only an owned draft whose start is still in the future (database clock). */
    async publish(organizerId: string, eventId: string): Promise<boolean> {
      const published = await db.orm
        .update(events)
        .set({ status: 'published', publishedAt: sql`now()` })
        .where(
          and(
            eq(events.id, eventId),
            eq(events.organizerId, organizerId),
            eq(events.status, 'draft'),
            sql`${events.startsAt} > now()`,
          ),
        )
        .returning({ id: events.id });
      return published.length > 0;
    },

    /** After a conditional update matched nothing: why? Used only to choose the error response. */
    async ownedState(organizerId: string, eventId: string) {
      const [state] = await db.orm
        .select({ status: events.status, hasStarted: sql<boolean>`${events.startsAt} <= now()` })
        .from(events)
        .where(and(eq(events.id, eventId), eq(events.organizerId, organizerId)));
      return state;
    },

    /** Only the yes/no of `findVisible`: one indexed lookup instead of three queries. */
    async isVisible(eventId: string, viewerId: string | undefined): Promise<boolean> {
      const [row] = await db.orm
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.id, eventId), visibleTo(viewerId)));
      return row !== undefined;
    },

    async findVisible(
      eventId: string,
      viewerId: string | undefined,
    ): Promise<EventDetail | undefined> {
      const [event] = await db.orm
        .select({
          ...summaryColumns,
          description: events.description,
          publishedAt: events.publishedAt,
          createdAt: events.createdAt,
        })
        .from(events)
        .innerJoin(venues, eq(venues.id, events.venueId))
        .where(and(eq(events.id, eventId), visibleTo(viewerId)));
      if (!event) return undefined;

      const tiers = await db.orm
        .select({
          id: priceTiers.id,
          name: priceTiers.name,
          priceCents: priceTiers.priceCents,
          currency: priceTiers.currency,
        })
        .from(priceTiers)
        .where(eq(priceTiers.eventId, eventId))
        .orderBy(asc(priceTiers.priceCents), asc(priceTiers.name));

      const counts = await db.orm
        .select({ status: effectiveSeatStatus, count: sql<number>`count(*)::int` })
        .from(eventSeats)
        .where(eq(eventSeats.eventId, eventId))
        .groupBy(effectiveSeatStatus);

      const seatCounts = { available: 0, held: 0, sold: 0, total: 0 };
      for (const { status, count } of counts) {
        seatCounts[status] = count;
        seatCounts.total += count;
      }
      return { ...event, priceTiers: tiers, seatCounts };
    },

    /** Every seat with its effective status, in layout order. Caller must check visibility first. */
    async seatMap(eventId: string) {
      return db.orm
        .select({
          id: eventSeats.id,
          section: eventSeats.section,
          row: eventSeats.row,
          number: eventSeats.number,
          priceTierId: eventSeats.priceTierId,
          status: effectiveSeatStatus,
        })
        .from(eventSeats)
        .where(eq(eventSeats.eventId, eventId))
        .orderBy(asc(eventSeats.position));
    },

    /** Upcoming published events, keyset-paginated by (starts_at, id). Fetches one extra row to know if there is a next page. */
    async listPublished(limit: number, after: EventCursor | undefined) {
      return db.orm
        .select(summaryColumns)
        .from(events)
        .innerJoin(venues, eq(venues.id, events.venueId))
        .where(
          and(
            eq(events.status, 'published'),
            sql`${events.startsAt} > now()`,
            after
              ? sql`(${events.startsAt}, ${events.id}) > (${after.startsAt.toISOString()}::timestamptz, ${after.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(asc(events.startsAt), asc(events.id))
        .limit(limit + 1);
    },

    /** The organizer's own events, drafts included. Not paginated: one organizer's list stays small in the MVP. */
    async listOwned(organizerId: string) {
      return db.orm
        .select(summaryColumns)
        .from(events)
        .innerJoin(venues, eq(venues.id, events.venueId))
        .where(eq(events.organizerId, organizerId))
        .orderBy(desc(events.createdAt), asc(events.id))
        .limit(200);
    },
  };
}

export type EventsRepository = ReturnType<typeof createEventsRepository>;
