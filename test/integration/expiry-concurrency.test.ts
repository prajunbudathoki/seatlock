/**
 * The sweeper running flat out while customers grab seats (ADR-011). Every seat starts out held by
 * an EXPIRED hold, so the sweeper (freeing them) and the customers (taking them over through
 * effective availability) compete for exactly the same rows at the same time.
 *
 * Must hold: no 5xx, no double booking, the sweeper never fails, and Postgres records 0 deadlocks.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { sweepExpiredHolds } from '../../src/modules/holds/expiry-sweeper.js';
import { buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { createUsersFast, type TestUser } from '../helpers/users.js';

const RUNS = Math.max(5, Math.floor(Number(process.env.RACE_RUNS ?? 20) / 2));
const db = createTestDatabase({ poolMax: 25 });
const app = buildTestApp(db);

afterAll(async () => {
  await db.close();
});

let eventId: string;
let seatIds: string[];
let previousHolders: TestUser[];
let customers: TestUser[];

beforeAll(async () => {
  await resetDatabase(db);
  const organizer = await registerAndLogin(app, 'organizer');
  const venue = await createVenue(app, organizer.token, [
    { name: 'Floor', rows: ['A', 'B', 'C', 'D'].map((label) => ({ label, seats: 10 })) },
  ]);
  eventId = await createPublishedEvent(app, organizer.token, venue.id, {
    priceTiers: [{ name: 'GA', priceCents: 1000, sections: ['Floor'] }],
  });
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  seatIds = (map.body.seats as { id: string }[]).map((s) => s.id);
  previousHolders = await createUsersFast(db, seatIds.length);
  customers = await createUsersFast(db, 50);
});

/** Every seat held by its own already-expired hold; nothing swept yet. */
async function everySeatHeldByAnExpiredHold() {
  await db.pool.query(
    `UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE event_id = $1`,
    [eventId],
  );
  await db.pool.query('DELETE FROM hold_seats');
  await db.pool.query('DELETE FROM holds');
  await db.pool.query(
    `WITH new_holds AS (
       INSERT INTO holds (user_id, event_id, expires_at)
       SELECT unnest($2::uuid[]), $1, now() - interval '1 second'
       RETURNING id, expires_at
     ), numbered AS (
       SELECT id, expires_at, row_number() OVER (ORDER BY id) AS n FROM new_holds
     ), seats AS (
       SELECT seat_id, n FROM unnest($3::uuid[]) WITH ORDINALITY AS s(seat_id, n)
     )
     UPDATE event_seats e SET status = 'held', hold_id = h.id, held_until = h.expires_at
       FROM numbered h JOIN seats s USING (n)
      WHERE e.id = s.seat_id`,
    [eventId, previousHolders.map((u) => u.userId), seatIds],
  );
}

const deadlocks = async () =>
  Number(
    (
      await db.pool.query<{ d: string }>(
        `SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`,
      )
    ).rows[0]?.d,
  );

describe('expiry sweeper running concurrently with customers', () => {
  it(
    `never fails, never double-books, never deadlocks (${RUNS} runs)`,
    async () => {
      const deadlocksBefore = await deadlocks();
      let sweeperErrors = 0;
      let seatsFreedBySweeper = 0;
      let seatsWonByCustomers = 0;

      for (let run = 1; run <= RUNS; run++) {
        await everySeatHeldByAnExpiredHold();

        // The sweeper loops in small batches for as long as customers are still requesting.
        const race = { customersDone: false };
        const sweeperLoop = (async () => {
          while (!race.customersDone) {
            try {
              seatsFreedBySweeper += (await sweepExpiredHolds(db, { batchSize: 3 })).seatsFreed;
            } catch {
              sweeperErrors += 1;
            }
          }
        })();

        const wants = customers.map(() =>
          [...seatIds].sort(() => Math.random() - 0.5).slice(0, 1 + Math.floor(Math.random() * 3)),
        );
        const responses = await Promise.all(
          customers.map((u, i) =>
            request(app)
              .post(`/v1/events/${eventId}/holds`)
              .auth(u.token, { type: 'bearer' })
              .send({ seatIds: wants[i] }),
          ),
        );
        race.customersDone = true;
        await sweeperLoop;

        const statuses = responses.map((r) => r.status);
        expect(
          statuses.filter((s) => s !== 201 && s !== 409),
          `run ${run}`,
        ).toEqual([]);
        const won = responses.flatMap((r, i) => (r.status === 201 ? (wants[i] ?? []) : []));
        expect(new Set(won).size, `run ${run}: winners' seats overlap`).toBe(won.length);
        expect(await findInvariantViolations(db), `run ${run}`).toEqual([]);
        seatsWonByCustomers += won.length;
      }

      expect(sweeperErrors).toBe(0);
      expect((await deadlocks()) - deadlocksBefore).toBe(0);
      // Both sides really did work on the same rows during the test.
      expect(seatsFreedBySweeper).toBeGreaterThan(0);
      expect(seatsWonByCustomers).toBeGreaterThan(0);
      console.info(
        `[sweeper-race] ${RUNS} runs: sweeper freed ${seatsFreedBySweeper} seats, customers won ${seatsWonByCustomers}, 0 deadlocks`,
      );
    },
    30_000 + RUNS * 3_000,
  );
});
