import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Counter } from 'prom-client';
import { buildPaymentsTestApp, registerAndLogin } from '../helpers/app.js';
import { createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createEvent, createVenue } from '../helpers/fixtures.js';
import type { TestUser } from '../helpers/users.js';

// The real app with the seat-map cache ON (the rest of the suite runs with it off).
const TTL_MS = 300;
const db = createTestDatabase({ poolMax: 10 });
const { app, payments, metrics } = buildPaymentsTestApp(db, {
  config: { SEAT_MAP_CACHE_MS: TTL_MS },
});

beforeEach(async () => {
  await resetDatabase(db);
  metrics.registry.resetMetrics();
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

async function count(metric: Counter, labels: Record<string, string>): Promise<number> {
  const { values } = await metric.get();
  return (
    values.find((v) => Object.entries(labels).every(([k, x]) => v.labels[k] === x))?.value ?? 0
  );
}
const seatStatus = async (eventId: string, seatId: string) => {
  const res = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  return (res.body.seats as { id: string; status: string }[]).find((s) => s.id === seatId)?.status;
};

describe('seat-map cache (SEAT_MAP_CACHE_MS on)', () => {
  it('serves the same response as before: JSON { eventId, seats }', async () => {
    const { eventId, seatIds } = await setupEvent(app, db, 0);
    const res = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body.eventId).toBe(eventId);
    expect((res.body.seats as { id: string }[]).map((s) => s.id)).toEqual(seatIds);
    expect(Object.keys(res.body.seats[0] as object).sort()).toEqual(
      ['id', 'number', 'priceTierId', 'row', 'section', 'status'].sort(),
    );
  });

  it('may be stale for at most the TTL (FR-5), then shows the hold', async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, 1);
    const seat = seatIds[0] as string;
    expect(await seatStatus(eventId, seat)).toBe('available'); // cached now

    await createHold(app, eventId, users[0] as TestUser, [seat]);
    // Within the TTL the map may still say available. That is allowed: the hold itself was
    // decided under a row lock, and anyone else trying this seat gets a 409.
    expect(['available', 'held']).toContain(await seatStatus(eventId, seat));

    await sleep(TTL_MS + 50);
    expect(await seatStatus(eventId, seat)).toBe('held');
  });

  it('50 concurrent requests on a cold cache build the map ONCE (no stampede)', async () => {
    const { eventId } = await setupEvent(app, db, 0, { floorSeats: 500 });
    await sleep(TTL_MS + 50); // setupEvent read the map: let that entry expire
    metrics.registry.resetMetrics();

    const responses = await Promise.all(
      Array.from({ length: 50 }, () => request(app).get(`/v1/events/${eventId}/seats`)),
    );
    expect(responses.every((r) => r.status === 200 && r.body.seats.length === 500)).toBe(true);
    expect(await count(metrics.seatMapCache, { result: 'miss' })).toBe(1);
    expect(
      (await count(metrics.seatMapCache, { result: 'shared' })) +
        (await count(metrics.seatMapCache, { result: 'hit' })),
    ).toBe(49);
  });

  it("checks visibility on every request: a cached draft map stays its organizer's only", async () => {
    const organizer = await registerAndLogin(app, 'organizer');
    const other = await registerAndLogin(app, 'organizer');
    const venue = await createVenue(app, organizer.token);
    const draftId = await createEvent(app, organizer.token, venue.id);

    // The organizer's read fills the cache with the draft's map...
    await request(app)
      .get(`/v1/events/${draftId}/seats`)
      .auth(organizer.token, { type: 'bearer' })
      .expect(200);
    // ...which must not leak to anyone else while it is cached.
    await request(app).get(`/v1/events/${draftId}/seats`).expect(404);
    await request(app)
      .get(`/v1/events/${draftId}/seats`)
      .auth(other.token, { type: 'bearer' })
      .expect(404);
    expect(await count(metrics.seatMapCache, { result: 'hit' })).toBe(0);
  });
});
