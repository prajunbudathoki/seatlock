import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { createTokenService } from '../../src/modules/auth/tokens.js';
import { buildTestApp } from '../helpers/app.js';
import { checkout, countOrders, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import type { TestUser } from '../helpers/users.js';

const db = createTestDatabase();
const app = buildTestApp(db);
const bearer = { type: 'bearer' } as const;
const config = loadConfig();

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

async function setup() {
  const { eventId, seatIds, users } = await setupEvent(app, db);
  const [ann, ben] = users as [TestUser, TestUser];
  return { eventId, seatIds, ann, ben };
}

/** Seconds from the database's now() to the given timestamp. */
async function secondsUntil(table: 'holds' | 'event_seats', column: string, id: string) {
  const { rows } = await db.pool.query<{ s: number }>(
    `SELECT extract(epoch FROM ${column} - now())::float AS s FROM ${table} WHERE id = $1`,
    [id],
  );
  return rows[0]?.s ?? Number.NaN;
}

describe('POST /v1/holds/:id/checkout', () => {
  it('turns an active hold into an order with price snapshots, and extends the hold', async () => {
    const { eventId, seatIds, ann } = await setup();
    // Two Floor seats (12,000 each) and one Balcony seat (4,500).
    const mine = [seatIds[0], seatIds[1], seatIds[8]] as string[];
    const holdId = await createHold(app, eventId, ann, mine);

    const res = await checkout(app, holdId, ann).expect(201);

    const order = res.body.order;
    expect(res.headers.location).toBe(`/v1/orders/${order.id as string}`);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(order).toMatchObject({
      holdId,
      eventId,
      status: 'pending_payment',
      totalCents: 28_500,
      currency: 'USD',
    });
    expect(
      (order.items as { tierName: string; priceCents: number }[]).map((i) => i.tierName),
    ).toEqual(['Floor', 'Floor', 'Balcony']);

    // ADR-005: hold and seats now share a fresh payment window.
    const hold = await request(app).get(`/v1/holds/${holdId}`).auth(ann.token, bearer).expect(200);
    expect(hold.body.hold.status).toBe('payment_pending');
    expect(order.paymentDueBy).toBe(hold.body.hold.expiresAt);
    const left = await secondsUntil('holds', 'expires_at', holdId);
    expect(left).toBeGreaterThan(config.PAYMENT_WINDOW_SECONDS - 5);
    expect(left).toBeLessThanOrEqual(config.PAYMENT_WINDOW_SECONDS);
    for (const seatId of mine) {
      const { rows } = await db.pool.query(
        `SELECT s.held_until = h.expires_at AS same FROM event_seats s JOIN holds h ON h.id = s.hold_id WHERE s.id = $1`,
        [seatId],
      );
      expect(rows[0]).toEqual({ same: true });
    }
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('keeps the price the customer saw, even if the tier price later changes', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const res = await checkout(app, holdId, ann).expect(201);

    // Published events cannot be edited through the API; simulate a later change directly.
    await db.pool.query(`UPDATE price_tiers SET price_cents = 1 WHERE event_id = $1`, [eventId]);

    const view = await request(app)
      .get(`/v1/orders/${res.body.order.id as string}`)
      .auth(ann.token, bearer)
      .expect(200);
    expect(view.body.order.totalCents).toBe(12_000);
    expect(view.body.order.items[0].priceCents).toBe(12_000);
  });

  it('rejects an expired hold with 409 and creates nothing', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    await db.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      holdId,
    ]);

    const res = await checkout(app, holdId, ann).expect(409);
    expect(res.body).toMatchObject({
      type: '/problems/hold-not-checkoutable',
      holdStatus: 'expired',
    });
    expect(await countOrders(db)).toBe(0);
    // Nothing is remembered for a rejected request: the key is not stored.
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM idempotency_keys');
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('rejects a released hold with 409', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    await request(app).delete(`/v1/holds/${holdId}`).auth(ann.token, bearer).expect(204);

    const res = await checkout(app, holdId, ann).expect(409);
    expect(res.body).toMatchObject({
      type: '/problems/hold-not-checkoutable',
      holdStatus: 'released',
    });
  });

  it('a second checkout of the same hold (new key) gets 409 pointing at the existing order', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const first = await checkout(app, holdId, ann).expect(201);

    const second = await checkout(app, holdId, ann).expect(409);
    expect(second.body).toMatchObject({
      type: '/problems/hold-already-checked-out',
      orderId: first.body.order.id,
    });
    expect(await countOrders(db)).toBe(1);
  });

  it("returns 404 for someone else's hold and for a hold that does not exist", async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);

    await checkout(app, holdId, ben).expect(404);
    await checkout(app, randomUUID(), ann).expect(404);
    await checkout(app, 'not-a-uuid', ann).expect(404);
    expect(await countOrders(db)).toBe(0);
  });

  it('requires a UUID Idempotency-Key (FR-14) and rejects unknown body fields', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const url = `/v1/holds/${holdId}/checkout`;

    const missing = await request(app).post(url).auth(ann.token, bearer).expect(400);
    expect(missing.body.type).toBe('/problems/idempotency-key-required');
    const invalid = await request(app)
      .post(url)
      .auth(ann.token, bearer)
      .set('Idempotency-Key', 'abc')
      .expect(400);
    expect(invalid.body.type).toBe('/problems/idempotency-key-invalid');
    await checkout(app, holdId, ann).send({ discount: 100 }).expect(400);
    await request(app).post(url).set('Idempotency-Key', randomUUID()).expect(401);
    expect(await countOrders(db)).toBe(0);
  });

  it('a checked-out hold cannot be released, and its seats stay unavailable to others', async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const seat = seatIds[0] as string;
    const holdId = await createHold(app, eventId, ann, [seat]);
    await checkout(app, holdId, ann).expect(201);

    await request(app).delete(`/v1/holds/${holdId}`).auth(ann.token, bearer).expect(409);
    await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth(ben.token, bearer)
      .send({ seatIds: [seat] })
      .expect(409);
  });
});

describe('GET /v1/orders', () => {
  it('lists only my orders, newest first, with seat counts', async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const annHold = await createHold(app, eventId, ann, [seatIds[0], seatIds[1]] as string[]);
    const annOrder = (await checkout(app, annHold, ann).expect(201)).body.order;
    const benHold = await createHold(app, eventId, ben, [seatIds[2] as string]);
    await checkout(app, benHold, ben).expect(201);

    const res = await request(app).get('/v1/orders').auth(ann.token, bearer).expect(200);
    expect(res.body.orders).toHaveLength(1);
    expect(res.body.orders[0]).toMatchObject({
      id: annOrder.id,
      seatCount: 2,
      totalCents: 24_000,
      status: 'pending_payment',
    });
  });

  it('an order is readable by its owner and an admin, and is 404 for anyone else', async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const orderId = (await checkout(app, holdId, ann).expect(201)).body.order.id as string;

    await request(app).get(`/v1/orders/${orderId}`).auth(ann.token, bearer).expect(200);
    await request(app).get(`/v1/orders/${orderId}`).auth(ben.token, bearer).expect(404);
    await request(app).get(`/v1/orders/${randomUUID()}`).auth(ann.token, bearer).expect(404);

    // No admin sign-up path exists (by design); issue an admin token directly.
    await db.pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [ben.userId]);
    const { accessToken } = await createTokenService(config).issue({
      userId: ben.userId,
      role: 'admin',
    });
    await request(app).get(`/v1/orders/${orderId}`).auth(accessToken, bearer).expect(200);
  });
});
