/**
 * Minimal admin (Phase 9): admin is granted only by an operator (`npm run admin:promote`), never
 * through the API (PRD §3), and an admin can list the payments that need a human (ADR-014).
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createUsersRepository } from '../../src/modules/users/users.repository.js';
import { buildPaymentsTestApp, registerAndLogin, TEST_PASSWORD } from '../helpers/app.js';
import { checkout, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { deliverAll } from '../helpers/payments.js';
import type { TestUser } from '../helpers/users.js';

const TIMEOUT_MS = 150;
const db = createTestDatabase();
const { app, gateway, payments } = buildPaymentsTestApp(db, {
  config: { GATEWAY_TIMEOUT_MS: TIMEOUT_MS },
  slowResponseMs: TIMEOUT_MS * 4,
});
const users = createUsersRepository(db);
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
  gateway.reset();
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

/** Registers a user, promotes them like the operator script does, and logs in again. */
async function adminToken(): Promise<string> {
  const { email } = await registerAndLogin(app);
  await users.promoteToAdmin(email);
  const login = await request(app)
    .post('/v1/auth/login')
    .send({ email, password: TEST_PASSWORD })
    .expect(200);
  return login.body.accessToken as string;
}

describe('promoting a user to admin', () => {
  it('works by email (trimmed, case-insensitive); an unknown email changes nothing', async () => {
    const { email } = await registerAndLogin(app);
    const promoted = await users.promoteToAdmin(`  ${email.toUpperCase()} `);
    expect(promoted).toMatchObject({ email, role: 'admin' });
    expect(await users.promoteToAdmin('nobody@example.com')).toBeUndefined();
  });

  it('the token issued before promotion keeps the old role until the user logs in again', async () => {
    const { email, token } = await registerAndLogin(app);
    await users.promoteToAdmin(email);
    await request(app).get('/v1/admin/payments').auth(token, bearer).expect(403);
  });

  it('the API never grants admin: registering with role admin is rejected', async () => {
    await request(app)
      .post('/v1/auth/register')
      .send({ email: 'sneaky@example.com', password: TEST_PASSWORD, role: 'admin' })
      .expect(400);
  });
});

describe('GET /v1/admin/payments', () => {
  it('requires a token (401) and the admin role (403 for customers and organizers)', async () => {
    await request(app).get('/v1/admin/payments').expect(401);
    for (const role of ['customer', 'organizer'] as const) {
      const { token } = await registerAndLogin(app, role);
      await request(app).get('/v1/admin/payments').auth(token, bearer).expect(403);
    }
  });

  it('lists payments without a final outcome, across all users; settled ones are left out', async () => {
    const { eventId, seatIds, users: buyers } = await setupEvent(app, db, 2);
    const [ann, ben] = buyers as [TestUser, TestUser];

    // Ben's payment settles (its webhook is delivered); Ann's gateway call times out: `unknown`.
    const okHold = await createHold(app, eventId, ben, [seatIds[1] as string]);
    await checkout(app, okHold, ben, randomUUID(), 'sim_ok').expect(201);
    await payments.drain();
    await deliverAll(app, gateway);
    const stuckHold = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const stuck = await checkout(app, stuckHold, ann, randomUUID(), 'sim_timeout').expect(201);
    await payments.drain();

    const token = await adminToken();
    const all = await request(app).get('/v1/admin/payments').auth(token, bearer).expect(200);
    expect(all.body.items).toEqual([
      expect.objectContaining({
        id: stuck.body.order.payment.id,
        orderId: stuck.body.order.id,
        userId: ann.userId,
        status: 'unknown',
        orderStatus: 'pending_payment',
        amountCents: 12_000,
      }),
    ]);

    // The support flow: from the stuck payment to its order (FR-15: admins may read any order).
    const order = await request(app)
      .get(`/v1/orders/${stuck.body.order.id as string}`)
      .auth(token, bearer)
      .expect(200);
    expect(order.body.order.id).toBe(stuck.body.order.id);

    const refunds = await request(app)
      .get('/v1/admin/payments?status=refund_pending')
      .auth(token, bearer)
      .expect(200);
    expect(refunds.body.items).toEqual([]);
  });

  it('rejects an unknown status filter and an out-of-range limit with 400', async () => {
    const token = await adminToken();
    for (const q of ['status=succeeded', 'limit=0', 'limit=500', 'extra=1']) {
      await request(app).get(`/v1/admin/payments?${q}`).auth(token, bearer).expect(400);
    }
  });
});
