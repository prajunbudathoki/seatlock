/**
 * The race demo and the docs pages (ADR-018). The demo is a teaching tool, but it creates users
 * and holds on request, so its guard rails are tested like any other feature: off by default,
 * only on demo events, rate-limited, and the race itself must show exactly one winner.
 */
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DemoRaceResponse, EventResponse } from '../../src/http/openapi/responses.js';
import { buildPaymentsTestApp, buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';

const db = createTestDatabase();
const { app } = buildPaymentsTestApp(db, { config: { DEMO_ENABLED: true } });
const disabledApp = buildTestApp(db);

beforeEach(() => resetDatabase(db));
afterAll(() => db.close());

interface Race {
  winners: number;
  conflicts: number;
  others: number;
  contenders: number;
  invariantViolations: number;
  attempts: { status: number; outcome: string; startedMs: number; finishedMs: number }[];
}

async function demoEvent(): Promise<{ eventId: string; seatIds: string[] }> {
  const created = await request(app).post('/v1/demo/events').expect(201);
  const eventId = created.body.event.id as string;
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  return { eventId, seatIds: (map.body.seats as { id: string }[]).map((s) => s.id) };
}

async function race(eventId: string, seatIds: string[], contenders: number): Promise<Race> {
  const res = await request(app)
    .post(`/v1/demo/events/${eventId}/race`)
    .send({ seatIds, contenders })
    .expect(200);
  expect(DemoRaceResponse.safeParse(res.body).error?.issues).toBeUndefined();
  return res.body.race as Race;
}

describe('off by default', () => {
  it('without DEMO_ENABLED there is no demo API and no demo page', async () => {
    await request(disabledApp).post('/v1/demo/events').expect(404);
    await request(disabledApp).get('/demo/').expect(404);
  });

  it('the API docs page is always served, with Swagger UI from the package (no CDN)', async () => {
    const page = await request(disabledApp).get('/docs/').expect(200);
    expect(page.text).toContain('/docs/assets/swagger-ui-bundle.js');
    expect(page.text).not.toMatch(/https?:\/\//); // nothing loaded from another site
    await request(disabledApp)
      .get('/docs/assets/swagger-ui-bundle.js')
      .expect(200)
      .expect('content-type', /javascript/);
    const init = await request(disabledApp).get('/docs/docs.js').expect(200);
    expect(init.text).toContain("url: '/openapi.json'");
  });
});

describe('the demo event', () => {
  it('is a published 40-seat event, and the demo page is served', async () => {
    const res = await request(app).post('/v1/demo/events').expect(201);
    expect(EventResponse.safeParse(res.body).error?.issues).toBeUndefined();
    expect(res.body.event).toMatchObject({
      status: 'published',
      seatCounts: { total: 40, available: 40 },
    });
    const page = await request(app).get('/demo/').expect(200);
    expect(page.text).toContain('SeatLock race demo');
    await request(app).get('/demo/demo.js').expect(200);
  });

  it('demo accounts cannot log in (and a login attempt is a clean 401, not a 500)', async () => {
    await request(app).post('/v1/demo/events').expect(201);
    const { rows } = await db.pool.query<{ email: string }>(
      `SELECT email FROM users WHERE email LIKE '%@demo.seatlock.invalid' LIMIT 1`,
    );
    const email = rows[0]?.email as string;
    await request(app)
      .post('/v1/auth/login')
      .send({ email, password: 'correct horse battery staple' })
      .expect(401);
  });
});

describe('the race', () => {
  it('one seat, 30 contenders, 5 races in a row: exactly one wins each time, all overlapped', async () => {
    const { eventId, seatIds } = await demoEvent();
    // Several races, not one: the first race in a process can run while the pool is still
    // opening connections, so its attempts barely overlap. Without the row lock, that first race
    // still had one winner; every later race had one winner per database connection.
    for (const seat of seatIds.slice(0, 5)) {
      const result = await race(eventId, [seat], 30);
      expect(result).toMatchObject({
        winners: 1,
        conflicts: 29,
        others: 0,
        invariantViolations: 0,
      });
      for (const a of result.attempts.filter((x) => x.status === 409)) {
        expect(a.outcome).toBe('/problems/seats-unavailable');
      }
      // Every attempt was launched before the winner finished: a real race, not 30 in a row.
      const winner = result.attempts.find((a) => a.status === 201);
      expect(result.attempts.every((a) => a.startedMs <= (winner?.finishedMs ?? -1))).toBe(true);
    }

    const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    const held = (map.body.seats as { id: string; status: string }[]).filter(
      (s) => s.status === 'held',
    );
    expect(held.map((s) => s.id).sort()).toEqual(seatIds.slice(0, 5).sort());
  });

  it('four seats in shuffled orders: one winner holds all four, nobody holds part, no deadlock errors', async () => {
    const { eventId, seatIds } = await demoEvent();
    const four = seatIds.slice(10, 14);
    const result = await race(eventId, four, 20);

    expect(result).toMatchObject({ winners: 1, conflicts: 19, others: 0, invariantViolations: 0 });
    const { rows } = await db.pool.query<{ holds: number; seats: number }>(
      `SELECT count(DISTINCT hold_id)::int AS holds, count(*)::int AS seats
         FROM event_seats WHERE id = ANY($1::uuid[]) AND status = 'held'`,
      [four],
    );
    expect(rows[0]).toEqual({ holds: 1, seats: 4 });
  });

  it('racing for a seat that is already held: nobody wins', async () => {
    const { eventId, seatIds } = await demoEvent();
    await race(eventId, [seatIds[0] as string], 5);
    const again = await race(eventId, [seatIds[0] as string], 5);
    expect(again).toMatchObject({ winners: 0, conflicts: 5, others: 0 });
  });

  it('a seat from another event is refused by every contender (422), never a 500', async () => {
    const { eventId } = await demoEvent();
    const other = await demoEvent();
    const result = await race(eventId, [other.seatIds[0] as string], 4);
    expect(result).toMatchObject({ winners: 0, others: 4 });
    expect(result.attempts.every((a) => a.status === 422)).toBe(true);
  });
});

describe('guard rails', () => {
  it('only events the demo created can be raced: a real event is "not found" and untouched', async () => {
    const organizer = await registerAndLogin(app, 'organizer');
    const venue = await createVenue(app, organizer.token);
    const realEvent = await createPublishedEvent(app, organizer.token, venue.id);
    const map = await request(app).get(`/v1/events/${realEvent}/seats`).expect(200);

    await request(app)
      .post(`/v1/demo/events/${realEvent}/race`)
      .send({ seatIds: [map.body.seats[0].id], contenders: 5 })
      .expect(404);
    const { rows } = await db.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM holds WHERE event_id = $1`,
      [realEvent],
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('rejects invalid races with 400', async () => {
    const { eventId, seatIds } = await demoEvent();
    const seat = seatIds[0] as string;
    for (const body of [
      { seatIds: [seat], contenders: 101 },
      { seatIds: [seat], contenders: 1 },
      { seatIds: [], contenders: 5 },
      { seatIds: [seat, seat], contenders: 5 },
      { seatIds: seatIds.slice(0, 9), contenders: 5 },
      { seatIds: [seat], contenders: 5, extra: true },
    ]) {
      await request(app).post(`/v1/demo/events/${eventId}/race`).send(body).expect(400);
    }
  });

  it('is rate-limited per IP', async () => {
    const { app: limited } = buildPaymentsTestApp(db, {
      config: { DEMO_ENABLED: true, RATE_LIMITS_ENABLED: true, RATE_LIMIT_DEMO_IP_PER_MIN: 2 },
    });
    await request(limited).post('/v1/demo/events').expect(201);
    await request(limited).post('/v1/demo/events').expect(201);
    const refused = await request(limited).post('/v1/demo/events').expect(429);
    expect(refused.body.policy).toBe('demo-ip');
  });
});
