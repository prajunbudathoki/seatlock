import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { Database } from '../../db/client.js';
import { findInvariantViolations } from '../../db/invariants.js';
import { AppError } from '../../http/errors.js';
import { notFound } from '../../http/params.js';
import type { Logger } from '../../lib/logger.js';
import { hashPassword } from '../auth/password.js';
import type { EventsService } from '../events/events.service.js';
import type { HoldsService } from '../holds/holds.service.js';
import { expandLayout } from '../venues/layout.js';
import type { VenuesRepository } from '../venues/venues.repository.js';
import type { DemoRepository } from './demo.repository.js';

const ROWS = ['A', 'B', 'C', 'D'];
const SEATS_PER_ROW = 10;

export interface RaceAttempt {
  contender: number;
  /** HTTP status the hold route would have answered: 201 for the winner. */
  status: number;
  /** `held`, or the Problem Details type of the rejection (e.g. `/problems/seats-unavailable`). */
  outcome: string;
  /** The order this contender asked for the seats in (shuffled, to provoke deadlocks). */
  seatOrder: string[];
  /** Milliseconds from the start of the race: when the attempt was launched and answered. */
  startedMs: number;
  finishedMs: number;
}

/**
 * The race demo (ADR-018): one API call launches N hold attempts for the same seats at once.
 *
 * Why on the server: a browser opens at most 6 connections per site (HTTP/1.1), so N fetches from
 * a page would mostly arrive one after another, and even a broken check-then-write would "pass".
 * Here every attempt is started before any can finish, each in its own transaction, through the
 * same `holds.create` the route uses. Only the HTTP layer is skipped.
 */
export function createDemoService(deps: {
  db: Database;
  demo: DemoRepository;
  venues: VenuesRepository;
  events: EventsService;
  holds: HoldsService;
  poolSize: number;
  logger: Logger;
}) {
  const { db, demo, venues, events, holds, logger } = deps;
  // One argon2 hash per process, of a secret that is thrown away: demo accounts cannot log in.
  let unusableHash: Promise<string> | undefined;
  const passwordHash = () => (unusableHash ??= hashPassword(randomBytes(32).toString('hex')));

  return {
    /** A published 40-seat event (rows A–D, 10 seats each), owned by a fresh demo organizer. */
    async createEvent() {
      const [organizerId] = await demo.createAccounts('organizer', 1, await passwordHash());
      if (!organizerId) throw new Error('demo organizer was not created');
      const venue = await venues.create(
        organizerId,
        'Demo Hall',
        expandLayout([
          { name: 'Floor', rows: ROWS.map((label) => ({ label, seats: SEATS_PER_ROW })) },
        ]),
      );
      const draft = await events.create(organizerId, {
        venueId: venue.id,
        name: 'Race demo',
        description: 'Created by the race demo. Every hold here comes from a demo account.',
        startsAt: new Date(Date.now() + 30 * 24 * 3600 * 1000),
        timezone: 'UTC',
        priceTiers: [{ name: 'Floor', priceCents: 5000, sections: ['Floor'] }],
      });
      return events.publish(organizerId, draft.id);
    },

    async race(eventId: string, seatIds: string[], contenders: number) {
      if (!(await demo.isDemoEvent(eventId))) throw notFound('Demo event');
      const userIds = await demo.createAccounts('customer', contenders, await passwordHash());

      const t0 = performance.now();
      const elapsed = () => Math.round((performance.now() - t0) * 10) / 10;
      // All attempts are launched in this loop, before the first await inside any of them yields.
      const attempts = await Promise.all(
        userIds.map(async (userId, i): Promise<RaceAttempt> => {
          const seatOrder = shuffle(seatIds);
          const startedMs = elapsed();
          try {
            const result = await holds.create(userId, eventId, seatOrder);
            return {
              contender: i + 1,
              status: result.status,
              outcome: 'held',
              seatOrder,
              startedMs,
              finishedMs: elapsed(),
            };
          } catch (err) {
            if (!(err instanceof AppError)) logger.error({ err }, 'demo race: unexpected error');
            const status = err instanceof AppError ? err.status : 500;
            const outcome = err instanceof AppError ? err.type : 'internal-error';
            return {
              contender: i + 1,
              status,
              outcome,
              seatOrder,
              startedMs,
              finishedMs: elapsed(),
            };
          }
        }),
      );
      const durationMs = elapsed();

      const winners = attempts.filter((a) => a.status === 201).length;
      const conflicts = attempts.filter((a) => a.status === 409).length;
      return {
        eventId,
        seatIds,
        contenders,
        poolSize: deps.poolSize,
        winners,
        conflicts,
        others: contenders - winners - conflicts,
        durationMs,
        // Scans the whole database, not just this event: no seat promised to two holds anywhere.
        invariantViolations: (await findInvariantViolations(db)).length,
        attempts,
      };
    },
  };
}

function shuffle<T>(items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

export type DemoService = ReturnType<typeof createDemoService>;
