import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { createUsersFast } from '../helpers/users.js';

const db = createTestDatabase({ poolMax: 25 });
const app = buildTestApp(db);
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

async function setup() {
  const organizer = await registerAndLogin(app, 'organizer');
  const venue = await createVenue(app, organizer.token);
  const eventId = await createPublishedEvent(app, organizer.token, venue.id);
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  const seatIds = (map.body.seats as { id: string }[]).map((s) => s.id);
  const [ann, ben] = await createUsersFast(db, 2);
  if (!ann || !ben) throw new Error('users');
  return { eventId, seatIds, ann, ben };
}

const hold = (eventId: string, token: string, seatIds: string[]) =>
  request(app).post(`/v1/events/${eventId}/holds`).auth(token, bearer).send({ seatIds });
const release = (holdId: string, token: string) =>
  request(app).delete(`/v1/holds/${holdId}`).auth(token, bearer);

async function seatStatuses(eventId: string, ids: string[]) {
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  return ids.map(
    (id) => (map.body.seats as { id: string; status: string }[]).find((s) => s.id === id)?.status,
  );
}

describe('DELETE /v1/holds/:id', () => {
  it('frees the seats immediately and lets the user open a new hold', async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const mine = seatIds.slice(0, 2);
    const created = await hold(eventId, ann.token, mine).expect(201);
    const holdId = created.body.hold.id as string;

    await release(holdId, ann.token).expect(204);

    expect(await seatStatuses(eventId, mine)).toEqual(['available', 'available']);
    const view = await request(app).get(`/v1/holds/${holdId}`).auth(ann.token, bearer).expect(200);
    expect(view.body.hold.status).toBe('released');
    // Someone else can take the seats at once, and Ann's FR-8 slot is free again.
    await hold(eventId, ben.token, mine).expect(201);
    await hold(eventId, ann.token, [seatIds[5] ?? '']).expect(201);
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('is idempotent: releasing twice, or releasing an expired hold, succeeds', async () => {
    const { eventId, seatIds, ann } = await setup();
    const first = await hold(eventId, ann.token, [seatIds[0] ?? '']).expect(201);
    await release(first.body.hold.id as string, ann.token).expect(204);
    await release(first.body.hold.id as string, ann.token).expect(204);

    const second = await hold(eventId, ann.token, [seatIds[1] ?? '']).expect(201);
    await db.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      second.body.hold.id,
    ]);
    await release(second.body.hold.id as string, ann.token).expect(204);
  });

  it('refuses to release a hold whose payment is in progress (409)', async () => {
    const { eventId, seatIds, ann } = await setup();
    const created = await hold(eventId, ann.token, [seatIds[0] ?? '']).expect(201);
    await db.pool.query(`UPDATE holds SET status = 'payment_pending' WHERE id = $1`, [
      created.body.hold.id,
    ]);

    const res = await release(created.body.hold.id as string, ann.token).expect(409);
    expect(res.body.type).toBe('/problems/hold-not-releasable');
    expect(await seatStatuses(eventId, [seatIds[0] ?? ''])).toEqual(['held']);
  });

  it("another user's hold is not found (404) and stays untouched", async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const created = await hold(eventId, ann.token, [seatIds[0] ?? '']).expect(201);

    await release(created.body.hold.id as string, ben.token).expect(404);
    expect(await seatStatuses(eventId, [seatIds[0] ?? ''])).toEqual(['held']);
  });

  it('release racing other users grabbing the same seats: never a 500, never a double booking', async () => {
    const { eventId, seatIds } = await setup();
    const users = await createUsersFast(db, 21);
    const [owner, ...grabbers] = users;
    if (!owner) throw new Error('users');
    const target = [seatIds[0] ?? '', seatIds[1] ?? ''];

    let grabberWins = 0;
    for (let run = 1; run <= 15; run++) {
      await db.pool.query(
        `UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE event_id = $1`,
        [eventId],
      );
      await db.pool.query('DELETE FROM hold_seats');
      await db.pool.query('DELETE FROM holds');
      const created = await hold(eventId, owner.token, target).expect(201);

      // The owner releases while 20 others ask for the same two seats (half in reverse order).
      const responses = await Promise.all([
        release(created.body.hold.id as string, owner.token),
        ...grabbers.map((u, i) => hold(eventId, u.token, i % 2 ? target : [...target].reverse())),
      ]);

      const statuses = responses.map((r) => r.status);
      expect(statuses[0], `run ${run}: release`).toBe(204);
      expect(
        statuses.filter((s) => s >= 500),
        `run ${run}`,
      ).toEqual([]);
      // Grabbers that ran after the release could win; at most one of them did.
      expect(statuses.slice(1).filter((s) => s === 201).length, `run ${run}`).toBeLessThanOrEqual(
        1,
      );
      expect(await findInvariantViolations(db), `run ${run}`).toEqual([]);
      grabberWins += statuses.slice(1).filter((s) => s === 201).length;
    }
    // Measured: a grabber won in 15/15 runs (4 repetitions). If none ever wins, the release is no
    // longer overlapping the grabs and this test has stopped exercising the race.
    expect(
      grabberWins,
      'a grabber should win after the release in at least one run',
    ).toBeGreaterThan(0);
  });
});
