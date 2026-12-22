import { AppError } from '../../http/errors.js';
import { notFound } from '../../http/params.js';
import type { VenuesRepository } from '../venues/venues.repository.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import type { EventsRepository } from './events.repository.js';
import type { CreateEventBody, UpdateEventBody } from './events.schemas.js';
import { createSeatMapCache, type SeatMapCache } from './seat-map-cache.js';

export function createEventsService(deps: {
  events: EventsRepository;
  venues: VenuesRepository;
  /** Seat-map responses (FR-5, ADR-015). Defaults to no caching. */
  seatMapCache?: SeatMapCache;
}) {
  const { events, venues } = deps;
  const seatMapCache = deps.seatMapCache ?? createSeatMapCache({ ttlMs: 0 });

  /**
   * A conditional UPDATE matched no row. Work out why, only to pick the right response.
   * The decision itself was already made atomically by the UPDATE, so a race here can at worst
   * produce a slightly stale explanation, never a wrong change.
   */
  async function explainRejectedChange(organizerId: string, eventId: string): Promise<AppError> {
    const state = await events.ownedState(organizerId, eventId);
    if (!state) return notFound('Event');
    if (state.status === 'published') {
      return new AppError(409, 'Event already published', {
        type: '/problems/event-published',
        detail: 'Published events are frozen and cannot be changed',
      });
    }
    if (state.hasStarted) {
      return new AppError(422, 'Event start time has passed', {
        type: '/problems/event-in-past',
        detail: 'Move the start time into the future before publishing',
      });
    }
    return new AppError(409, 'Event changed concurrently', { detail: 'Retry the request' });
  }

  return {
    async create(organizerId: string, input: CreateEventBody) {
      // Ownership check: another organizer's venue is "not found", like one that does not exist.
      // (The composite foreign key would reject it anyway; this gives a clean 404 first.)
      const venueSections = await venues.ownedSectionNames(organizerId, input.venueId);
      if (!venueSections) throw notFound('Venue');

      // Every venue section needs exactly one price tier, and tiers may only name real sections.
      const tierBySection = new Map<string, string>();
      for (const tier of input.priceTiers) {
        for (const section of tier.sections) tierBySection.set(section, tier.name);
      }
      const missingSections = venueSections.filter((s) => !tierBySection.has(s));
      const unknownSections = [...tierBySection.keys()].filter((s) => !venueSections.includes(s));
      if (missingSections.length > 0 || unknownSections.length > 0) {
        throw new AppError(422, 'Price tiers do not match the venue sections', {
          type: '/problems/invalid-price-tiers',
          detail: 'Every venue section must be assigned to exactly one price tier',
          extensions: { missingSections, unknownSections },
        });
      }

      const eventId = await events.createDraft(organizerId, input, tierBySection);
      const event = await events.findVisible(eventId, organizerId);
      if (!event) throw new Error('event vanished after creation');
      return event;
    },

    async update(organizerId: string, eventId: string, patch: UpdateEventBody) {
      if (!(await events.updateDraft(organizerId, eventId, patch))) {
        throw await explainRejectedChange(organizerId, eventId);
      }
      return this.get(eventId, organizerId);
    },

    async publish(organizerId: string, eventId: string) {
      if (!(await events.publish(organizerId, eventId))) {
        throw await explainRejectedChange(organizerId, eventId);
      }
      return this.get(eventId, organizerId);
    },

    async get(eventId: string, viewerId: string | undefined) {
      const event = await events.findVisible(eventId, viewerId);
      if (!event) throw notFound('Event');
      return event;
    },

    /**
     * The seat-map response body, as JSON bytes: `{ eventId, seats }`. The visibility check runs
     * on EVERY request (a draft's map is its organizer's only), and only then may the shared,
     * possibly up to SEAT_MAP_CACHE_MS old, body be served (FR-5).
     */
    async seatMapBody(eventId: string, viewerId: string | undefined): Promise<Buffer> {
      if (!(await events.isVisible(eventId, viewerId))) throw notFound('Event');
      return seatMapCache.get(eventId, async () =>
        Buffer.from(JSON.stringify({ eventId, seats: await events.seatMap(eventId) })),
      );
    },

    async listPublished(limit: number, cursor: string | undefined) {
      const rows = await events.listPublished(limit, cursor ? decodeCursor(cursor) : undefined);
      const items = rows.slice(0, limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
      };
    },

    listOwned: (organizerId: string) => events.listOwned(organizerId),
  };
}

export type EventsService = ReturnType<typeof createEventsService>;
