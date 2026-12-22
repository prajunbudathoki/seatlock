import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Counter, Histogram } from 'prom-client';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { startMetricsServer } from '../../src/lib/metrics.js';
import { buildPaymentsTestApp, silentLogger } from '../helpers/app.js';
import { checkout, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { deliverAll } from '../helpers/payments.js';
import type { TestUser } from '../helpers/users.js';

// Its own app, so its own registry: counts here are not shared with any other test file.
const db = createTestDatabase();
const { app, gateway, payments, metrics } = buildPaymentsTestApp(db);
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
  gateway.reset();
  metrics.registry.resetMetrics();
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

async function count(metric: Counter, labels: Record<string, string> = {}): Promise<number> {
  const { values } = await metric.get();
  const match = values.find((v) => Object.entries(labels).every(([k, x]) => v.labels[k] === x));
  return match?.value ?? 0;
}

/** Number of observations a histogram recorded with these labels. */
async function observations(metric: Histogram, labels: Record<string, string>): Promise<number> {
  const { values } = await metric.get();
  const match = values.find(
    (v) =>
      v.metricName?.endsWith('_count') &&
      Object.entries(labels).every(([k, x]) => v.labels[k] === x),
  );
  return match?.value ?? 0;
}

describe('HTTP metrics', () => {
  it('labels requests with the route template, never the real path', async () => {
    const { eventId } = await setupEvent(app, db, 0);
    await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    await request(app).get(`/v1/events/${randomUUID()}/seats`).expect(404);
    await request(app).get('/no/such/route').expect(404);

    const text = await metrics.registry.getSingleMetricAsString(
      'seatlock_http_request_duration_seconds',
    );
    expect(
      await observations(metrics.httpRequestDuration, {
        method: 'GET',
        route: '/v1/events/:id/seats',
        status_code: '200',
      }),
    ).toBeGreaterThanOrEqual(2); // setupEvent reads the seat map too
    expect(
      await observations(metrics.httpRequestDuration, {
        route: '/v1/events/:id/seats',
        status_code: '404',
      }),
    ).toBe(1);
    expect(
      await observations(metrics.httpRequestDuration, { route: 'unmatched', status_code: '404' }),
    ).toBe(1);
    // No id ever becomes a label value: each would be a new time series.
    expect(text).not.toContain(eventId);
  });
});

describe('hold metrics', () => {
  it('counts each outcome: held, conflict, replayed, active hold, rejected', async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, 2);
    const [ann, ben] = users as [TestUser, TestUser];
    const hold = (user: TestUser, seats: string[], key?: string) => {
      const req = request(app).post(`/v1/events/${eventId}/holds`).auth(user.token, bearer);
      if (key) void req.set('Idempotency-Key', key);
      return req.send({ seatIds: seats });
    };

    const key = randomUUID();
    await hold(ann, [seatIds[0] as string], key).expect(201);
    await hold(ann, [seatIds[0] as string], key).expect(201); // replay
    await hold(ann, [seatIds[1] as string]).expect(409); // already has an open hold
    await hold(ben, [seatIds[0] as string]).expect(409); // seat taken
    await hold(ben, [randomUUID()]).expect(422); // not a seat of this event

    expect(await count(metrics.holdAttempts, { outcome: 'held' })).toBe(1);
    expect(await count(metrics.holdAttempts, { outcome: 'replayed' })).toBe(1);
    expect(await count(metrics.holdAttempts, { outcome: 'active_hold_exists' })).toBe(1);
    expect(await count(metrics.holdAttempts, { outcome: 'conflict' })).toBe(1);
    expect(await count(metrics.holdAttempts, { outcome: 'rejected' })).toBe(1);

    expect(await observations(metrics.seatClaimDuration, { outcome: 'claimed' })).toBe(1);
    expect(await observations(metrics.seatClaimDuration, { outcome: 'unavailable' })).toBe(1);
    expect(await observations(metrics.seatClaimDuration, { outcome: 'unknown-seats' })).toBe(1);
  });

  it('counts a lock timeout when a seat stays locked past lock_timeout (3 s)', async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, 1);
    const [ann] = users as [TestUser];
    const blocker = await db.pool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT 1 FROM event_seats WHERE id = $1 FOR UPDATE', [seatIds[0]]);
      const res = await request(app)
        .post(`/v1/events/${eventId}/holds`)
        .auth(ann.token, bearer)
        .send({ seatIds: [seatIds[0]] })
        .expect(503);
      expect(res.body.type).toBe('/problems/lock-timeout');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await count(metrics.lockTimeouts)).toBe(1);
    expect(await count(metrics.holdAttempts, { outcome: 'lock_timeout' })).toBe(1);
  }, 10_000);
});

describe('payment metrics', () => {
  it('counts outcomes, duplicates and unanswered charges; the gauge reads unresolved payments', async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, 2);
    const [ann, ben] = users as [TestUser, TestUser];

    // Ann pays normally: one succeeded/applied. Ben's webhook arrives twice: one duplicate.
    await checkout(app, await createHold(app, eventId, ann, [seatIds[0] as string]), ann).expect(
      201,
    );
    await checkout(app, await createHold(app, eventId, ben, [seatIds[1] as string]), ben).expect(
      201,
    );
    await payments.drain();
    const events = gateway.takeOutbox();
    gateway.requeue([...events, events[1] as (typeof events)[number]]);
    await deliverAll(app, gateway);

    expect(await count(metrics.paymentOutcomes, { outcome: 'succeeded', result: 'applied' })).toBe(
      2,
    );
    expect(
      await count(metrics.paymentOutcomes, { outcome: 'succeeded', result: 'duplicate' }),
    ).toBe(1);

    // The gateway is down at checkout: the payment becomes unknown, and the gauge sees it.
    const users2 = await setupEvent(app, db, 1);
    const [cat] = users2.users as [TestUser];
    gateway.dropRequests = true;
    await checkout(
      app,
      await createHold(app, users2.eventId, cat, [users2.seatIds[0] as string]),
      cat,
    ).expect(201);
    await payments.drain();
    gateway.dropRequests = false;

    expect(await count(metrics.gatewayTimeouts)).toBe(1);
    const text = await metrics.registry.getSingleMetricAsString('seatlock_payments_unresolved');
    expect(text).toContain('seatlock_payments_unresolved{status="unknown"} 1');
    expect(text).toContain('seatlock_payments_unresolved{status="initiated"} 0');
  });
});

describe('metrics server', () => {
  it('serves /metrics on its own port, and nothing else', async () => {
    const server = startMetricsServer({
      metrics,
      port: 0,
      host: '127.0.0.1',
      logger: silentLogger,
    });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const ok = await fetch(`${base}/metrics`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get('content-type')).toContain('text/plain');
      const body = await ok.text();
      expect(body).toContain('# TYPE seatlock_http_request_duration_seconds histogram');
      expect(body).toContain('seatlock_db_pool_connections{state="waiting"}');
      expect((await fetch(`${base}/`)).status).toBe(404);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    // And the public API does not expose it.
    await request(app).get('/metrics').expect(404);
  });
});
