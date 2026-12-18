import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { startExpirySweeper, sweepExpiredHolds } from '../../src/modules/holds/expiry-sweeper.js';
import { buildTestApp, registerAndLogin, silentLogger } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { createUsersFast, type TestUser } from '../helpers/users.js';

const db = createTestDatabase({ poolMax: 10 });
const app = buildTestApp(db);
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

/** A published 10-seat event with five 2-seat holds by five users. */
async function setup() {
  const organizer = await registerAndLogin(app, 'organizer');
  const venue = await createVenue(app, organizer.token);
  const eventId = await createPublishedEvent(app, organizer.token, venue.id);
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  const seatIds = (map.body.seats as { id: string }[]).map((s) => s.id);
  const users = await createUsersFast(db, 6);
  const holdIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const res = await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth(users[i]?.token ?? '', bearer)
      .send({ seatIds: [seatIds[i * 2], seatIds[i * 2 + 1]] })
      .expect(201);
    holdIds.push(res.body.hold.id as string);
  }
  return { eventId, seatIds, holdIds, users };
}

/** Moves a hold and its seats into the past (ADR-003: move timestamps, not clocks). */
async function expire(holdId: string) {
  await db.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    holdId,
  ]);
  await db.pool.query(
    `UPDATE event_seats SET held_until = now() - interval '1 second' WHERE hold_id = $1`,
    [holdId],
  );
}

async function rawState() {
  const seats = await db.pool.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM event_seats GROUP BY status ORDER BY status`,
  );
  const holds = await db.pool.query<{ status: string; n: number }>(
    `SELECT status, count(*)::int AS n FROM holds GROUP BY status ORDER BY status`,
  );
  return {
    seats: Object.fromEntries(seats.rows.map((r) => [r.status, r.n])),
    holds: Object.fromEntries(holds.rows.map((r) => [r.status, r.n])),
  };
}

describe('sweepExpiredHolds', () => {
  it('frees only expired seats and expires only expired active holds', async () => {
    const { holdIds } = await setup();
    await expire(holdIds[0] ?? '');
    await expire(holdIds[1] ?? '');

    const result = await sweepExpiredHolds(db, { batchSize: 500 });

    expect(result).toEqual({ seatsFreed: 4, holdsExpired: 2 });
    expect(await rawState()).toEqual({
      seats: { available: 4, held: 6 },
      holds: { active: 3, expired: 2 },
    });
    const { rows } = await db.pool.query(
      `SELECT count(*)::int AS n FROM event_seats WHERE status = 'available' AND (hold_id IS NOT NULL OR held_until IS NOT NULL)`,
    );
    expect(rows[0]).toEqual({ n: 0 });
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it("frees an expired payment_pending hold's seats but leaves the hold's status to the payment outcome", async () => {
    const { holdIds } = await setup();
    const id = holdIds[0] ?? '';
    await db.pool.query(`UPDATE holds SET status = 'payment_pending' WHERE id = $1`, [id]);
    await expire(id);

    expect(await sweepExpiredHolds(db, { batchSize: 500 })).toEqual({
      seatsFreed: 2,
      holdsExpired: 0,
    });
    const { rows } = await db.pool.query('SELECT status FROM holds WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ status: 'payment_pending' });
  });

  it('is idempotent: a second sweep finds nothing', async () => {
    const { holdIds } = await setup();
    await expire(holdIds[0] ?? '');
    await sweepExpiredHolds(db, { batchSize: 500 });

    expect(await sweepExpiredHolds(db, { batchSize: 500 })).toEqual({
      seatsFreed: 0,
      holdsExpired: 0,
    });
  });

  it('works through everything in small batches', async () => {
    const { holdIds } = await setup();
    for (const id of holdIds) await expire(id);

    expect(await sweepExpiredHolds(db, { batchSize: 3 })).toEqual({
      seatsFreed: 10,
      holdsExpired: 5,
    });
  });

  it('concurrent sweepers (several app instances) split the work without double counting', async () => {
    const { holdIds } = await setup();
    for (const id of holdIds) await expire(id);

    const results = await Promise.all(
      Array.from({ length: 4 }, () => sweepExpiredHolds(db, { batchSize: 1 })),
    );

    const total = results.reduce(
      (sum, r) => ({
        seatsFreed: sum.seatsFreed + r.seatsFreed,
        holdsExpired: sum.holdsExpired + r.holdsExpired,
      }),
      { seatsFreed: 0, holdsExpired: 0 },
    );
    expect(total).toEqual({ seatsFreed: 10, holdsExpired: 5 });
    expect(await rawState()).toEqual({ seats: { available: 10 }, holds: { expired: 5 } });
  });

  it('does not free a seat that was re-held after its old hold expired', async () => {
    const { eventId, seatIds, holdIds, users } = await setup();
    await expire(holdIds[0] ?? '');
    // Before any sweep, a new user takes one of the expired seats (effective availability).
    await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth((users[5] as TestUser).token, bearer)
      .send({ seatIds: [seatIds[0]] })
      .expect(201);

    expect(await sweepExpiredHolds(db, { batchSize: 500 })).toEqual({
      seatsFreed: 1,
      holdsExpired: 1,
    });
    expect(await findInvariantViolations(db)).toEqual([]);
  });
});

describe('correctness without the sweeper (PRD §11 #3)', () => {
  it('with no sweeper running, an expired seat can be held by someone else', async () => {
    const { eventId, seatIds, holdIds, users } = await setup();
    await expire(holdIds[0] ?? '');
    // Raw rows still say 'held': nothing has cleaned up.
    const before = await db.pool.query('SELECT status FROM event_seats WHERE id = $1', [
      seatIds[0],
    ]);
    expect(before.rows[0]).toEqual({ status: 'held' });

    await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth((users[5] as TestUser).token, bearer)
      .send({ seatIds: [seatIds[0], seatIds[1]] })
      .expect(201);
    expect(await findInvariantViolations(db)).toEqual([]);
  });
});

describe('startExpirySweeper', () => {
  it('sweeps on a schedule and stop() waits for the run in progress', async () => {
    const { holdIds } = await setup();
    await expire(holdIds[0] ?? '');

    const sweeper = startExpirySweeper({
      db,
      logger: silentLogger,
      intervalMs: 10,
      batchSize: 500,
      idempotencyKeyTtlSeconds: 86_400,
    });
    try {
      await expect
        .poll(async () => (await rawState()).holds, { timeout: 2000, interval: 20 })
        .toEqual({ active: 4, expired: 1 });
    } finally {
      await sweeper.stop();
    }
  });
});
