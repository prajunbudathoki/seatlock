/**
 * The core guarantee (PRD §11 #1 and #2), proven against the real HTTP stack and a real Postgres:
 * concurrent requests for the same seats produce exactly one winner, never a partial hold, never
 * a deadlock error, and the invariant checker finds nothing.
 *
 * Every test runs against each seat-claim strategy, so alternatives must pass the same bar.
 * RACE_RUNS (default 20) controls repetitions; run with RACE_RUNS=100 for the full PRD check.
 */
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { createApp } from '../../src/http/app.js';
import {
  claimWithConditionalUpdate,
  claimWithRowLocks,
  type SeatClaim,
} from '../../src/modules/holds/claim-seats.js';
import { registerAndLogin, silentLogger } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { createUsersFast, type TestUser } from '../helpers/users.js';

const RACE_RUNS = Number(process.env.RACE_RUNS ?? 20);
const CONTENDERS = 50;
/** Each run takes ~100 ms; leave generous headroom for slow CI machines. */
const RACE_TIMEOUT_MS = 10_000 + RACE_RUNS * 1_000;

const strategies: [string, SeatClaim][] = [
  ['row locks (ADR-002)', claimWithRowLocks],
  ['conditional update', claimWithConditionalUpdate],
];

// A pool big enough that the contenders really run in parallel inside Postgres.
const db = createTestDatabase({ poolMax: 25 });
afterAll(async () => {
  await db.close();
});

describe.each(strategies)('seat holds under concurrency: %s', (_name, claimSeats) => {
  const app = createApp({ config: loadConfig(), logger: silentLogger, db, claimSeats });
  const bearer = { type: 'bearer' } as const;

  let eventId: string;
  let seatIds: string[];
  let users: TestUser[];

  beforeAll(async () => {
    await resetDatabase(db);
    const organizer = await registerAndLogin(app, 'organizer');
    const venue = await createVenue(app, organizer.token);
    eventId = await createPublishedEvent(app, organizer.token, venue.id);
    const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    seatIds = (map.body.seats as { id: string }[]).map((s) => s.id);
    users = await createUsersFast(db, CONTENDERS);
  });

  /** Releases every seat and hold so each run starts from an empty event. */
  async function resetSeats() {
    await db.pool.query(
      `UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE event_id = $1`,
      [eventId],
    );
    await db.pool.query('DELETE FROM hold_seats');
    await db.pool.query('DELETE FROM holds');
  }
  beforeEach(resetSeats);

  const hold = (user: TestUser, ids: string[]) =>
    request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth(user.token, bearer)
      .send({ seatIds: ids });

  it(
    `${CONTENDERS} users race for one seat: exactly one wins, ${RACE_RUNS} runs in a row`,
    async () => {
      const seat = seatIds[0] ?? '';
      for (let run = 1; run <= RACE_RUNS; run++) {
        if (run > 1) await resetSeats();

        const responses = await Promise.all(users.map((u) => hold(u, [seat])));
        const statuses = responses.map((r) => r.status);

        expect(
          statuses.filter((s) => s === 201),
          `run ${run}`,
        ).toHaveLength(1);
        expect(
          statuses.filter((s) => s === 409),
          `run ${run}`,
        ).toHaveLength(CONTENDERS - 1);
        expect(await findInvariantViolations(db), `run ${run}`).toEqual([]);

        // The one winner's hold is the one the seat points to.
        const winner = responses.find((r) => r.status === 201)?.body.hold.id as string;
        const { rows } = await db.pool.query('SELECT hold_id FROM event_seats WHERE id = $1', [
          seat,
        ]);
        expect(rows[0]?.hold_id, `run ${run}`).toBe(winner);
      }
    },
    RACE_TIMEOUT_MS,
  );

  it(
    'overlapping multi-seat requests in opposite orders: no deadlock errors, no partial holds',
    async () => {
      // Pairs of users ask for {a, b} and {b, a} at the same time, across many seat pairs at once.
      // Without sorted locking this is the textbook deadlock (A waits for B's seat, B for A's).
      for (let run = 1; run <= Math.max(5, Math.floor(RACE_RUNS / 4)); run++) {
        if (run > 1) await resetSeats();

        const pairs = [0, 2, 4, 6, 8].map((i) => [seatIds[i] ?? '', seatIds[i + 1] ?? ''] as const);
        const attempts = pairs.flatMap(([a, b], p) => [
          { user: users[p * 2], ids: [a, b] },
          { user: users[p * 2 + 1], ids: [b, a] },
        ]);
        const responses = await Promise.all(
          attempts.map(({ user, ids }) =>
            user ? hold(user, ids) : Promise.reject(new Error('user')),
          ),
        );

        // Never a 500 (unhandled deadlock), and exactly one winner per pair.
        expect(
          responses.map((r) => r.status).filter((s) => s !== 201 && s !== 409),
          `run ${run}`,
        ).toEqual([]);
        expect(
          responses.filter((r) => r.status === 201),
          `run ${run}`,
        ).toHaveLength(pairs.length);

        // All-or-nothing: every winner holds both seats of its pair; no seat is held alone.
        for (const r of responses.filter((x) => x.status === 201)) {
          expect(r.body.hold.seats, `run ${run}`).toHaveLength(2);
        }
        expect(await findInvariantViolations(db), `run ${run}`).toEqual([]);
      }
    },
    RACE_TIMEOUT_MS,
  );

  it(
    'a crowd grabbing random overlapping seat sets never double-books',
    async () => {
      // 50 users each want 1-3 random seats out of 10: heavy, irregular overlap.
      for (let run = 1; run <= Math.max(5, Math.floor(RACE_RUNS / 4)); run++) {
        if (run > 1) await resetSeats();

        const wants = users.map(() => {
          const shuffled = [...seatIds].sort(() => Math.random() - 0.5);
          return shuffled.slice(0, 1 + Math.floor(Math.random() * 3));
        });
        const responses = await Promise.all(users.map((u, i) => hold(u, wants[i] ?? [])));

        expect(
          responses.map((r) => r.status).filter((s) => s !== 201 && s !== 409),
          `run ${run}`,
        ).toEqual([]);
        // Winners' seats are disjoint, and every winner got everything it asked for.
        const won = responses.flatMap((r, i) => (r.status === 201 ? (wants[i] ?? []) : []));
        expect(new Set(won).size, `run ${run}`).toBe(won.length);
        expect(await findInvariantViolations(db), `run ${run}`).toEqual([]);

        const { rows } = await db.pool.query<{ held: number }>(
          `SELECT count(*)::int AS held FROM event_seats WHERE event_id = $1 AND status = 'held'`,
          [eventId],
        );
        expect(rows[0]?.held, `run ${run}`).toBe(won.length);
      }
    },
    RACE_TIMEOUT_MS,
  );
});
