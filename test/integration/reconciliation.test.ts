/**
 * PRD §11 #6 (ADR-014): every uncertain payment ends `confirmed`, or `cancelled`/`failed` with no
 * money kept. Nothing stays stuck, and the gateway's money matches our bookings (ledger check).
 */
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import type { WebhookEvent } from '../../src/modules/payments/gateway.js';
import { buildPaymentsTestApp } from '../helpers/app.js';
import { checkout, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { deliverAll, expireHold, postWebhook, seatRows, states } from '../helpers/payments.js';
import type { TestUser } from '../helpers/users.js';

const TIMEOUT_MS = 150;
const db = createTestDatabase({ poolMax: 25 });
const { app, gateway, payments } = buildPaymentsTestApp(db, {
  config: { GATEWAY_TIMEOUT_MS: TIMEOUT_MS },
  slowResponseMs: TIMEOUT_MS * 4,
});
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
  gateway.reset();
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

/** Makes every unresolved payment due now (ADR-003: move timestamps, not clocks). */
const makeDue = () => db.pool.query(`UPDATE payments SET next_reconcile_at = now()`);

async function paymentStatus(paymentId: string): Promise<string> {
  const { rows } = await db.pool.query('SELECT status FROM payments WHERE id = $1', [paymentId]);
  return rows[0]?.status as string;
}

async function unresolved(): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM payments WHERE status IN ('initiated', 'unknown', 'refund_pending')`,
  );
  return rows[0]?.n ?? 0;
}

/** Runs everything (submissions, webhooks, reconciliation) until there is nothing left to do. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await payments.drain();
    await deliverAll(app, gateway);
    if ((await unresolved()) === 0) return;
    await makeDue();
    await payments.reconcileDue();
  }
  throw new Error(`still ${String(await unresolved())} unresolved payments after 10 rounds`);
}

/**
 * The cross-system check: money the gateway kept, payment by payment, equals our succeeded
 * payments. A double charge shows up as a payment id listed twice.
 */
async function ledgerCheck(): Promise<void> {
  const { rows } = await db.pool.query<{ id: string }>(
    `SELECT id FROM payments WHERE status = 'succeeded'`,
  );
  expect(gateway.capturedPaymentIds().sort()).toEqual(rows.map((r) => r.id).sort());
  expect(await findInvariantViolations(db)).toEqual([]);
}

async function setup(customers = 2) {
  const { eventId, seatIds, users } = await setupEvent(app, db, customers, {
    floorSeats: Math.max(10, customers * 2),
  });
  return { eventId, seatIds, users };
}

async function checkedOut(
  ctx: Awaited<ReturnType<typeof setup>>,
  user: TestUser,
  seats: string[],
  token: string,
) {
  const holdId = await createHold(app, ctx.eventId, user, seats);
  const res = await checkout(app, holdId, user, randomUUID(), token).expect(201);
  const order = res.body.order as { id: string; payment: { id: string } };
  await payments.drain();
  return { holdId, orderId: order.id, paymentId: order.payment.id };
}

describe('the gateway does not answer in time', () => {
  it('a timeout is unknown, not failed: seats stay held, and the webhook later confirms', async () => {
    const ctx = await setup();
    const [ann, ben] = ctx.users as [TestUser, TestUser];
    const seat = ctx.seatIds[0] as string;
    const p = await checkedOut(ctx, ann, [seat], 'sim_timeout');

    expect(await paymentStatus(p.paymentId)).toBe('unknown');
    expect((await states(db, p.orderId))?.order).toBe('pending_payment');
    await request(app)
      .post(`/v1/events/${ctx.eventId}/holds`)
      .auth(ben.token, bearer)
      .send({ seatIds: [seat] })
      .expect(409);

    expect(await deliverAll(app, gateway)).toEqual(['applied']);
    expect(await states(db, p.orderId)).toMatchObject({ order: 'confirmed', payment: 'succeeded' });
    await ledgerCheck();
  });

  it('timeout AND the webhook lost: reconciliation finds the charge and confirms', async () => {
    const ctx = await setup();
    const p = await checkedOut(
      ctx,
      ctx.users[0] as TestUser,
      [ctx.seatIds[0] as string],
      'sim_timeout',
    );
    gateway.takeOutbox(); // lost

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ 'confirmed-or-refunded': 1 });
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
    await ledgerCheck();
  });

  it('timeout, declined, webhook lost: reconciliation fails it and frees the seats', async () => {
    const ctx = await setup();
    const seats = [ctx.seatIds[0], ctx.seatIds[1]] as string[];
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, seats, 'sim_timeout_decline');
    gateway.takeOutbox();

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ failed: 1 });
    expect(await states(db, p.orderId)).toMatchObject({ order: 'failed', payment: 'failed' });
    expect((await seatRows(db, seats)).map((s) => s.status)).toEqual(['available', 'available']);
    await ledgerCheck();
  });

  it('reconciliation leaves a payment the gateway still reports pending, and comes back later', async () => {
    const ctx = await setup();
    const p = await checkedOut(
      ctx,
      ctx.users[0] as TestUser,
      [ctx.seatIds[0] as string],
      'sim_timeout',
    );
    gateway.takeOutbox();

    gateway.dropRequests = true; // the gateway is down during reconciliation
    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ error: 1 });
    // Leased with backoff: not retried until later.
    expect(await payments.reconcileDue()).toEqual({});
    const after = await db.pool.query(
      'SELECT reconcile_attempts, next_reconcile_at > now() AS later FROM payments WHERE id = $1',
      [p.paymentId],
    );
    expect(after.rows[0]).toEqual({ reconcile_attempts: 1, later: true });

    gateway.dropRequests = false;
    await settle();
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
  });
});

describe('the webhook is lost', () => {
  it('a charge that was answered but never webhooked is confirmed by reconciliation', async () => {
    const ctx = await setup();
    const p = await checkedOut(
      ctx,
      ctx.users[0] as TestUser,
      [ctx.seatIds[0] as string],
      'sim_no_webhook',
    );
    expect(await paymentStatus(p.paymentId)).toBe('initiated');
    expect(gateway.takeOutbox()).toEqual([]);

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ 'confirmed-or-refunded': 1 });
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
    await ledgerCheck();
  });

  it('a lost webhook for a late payment whose seat was taken: reconciliation refunds', async () => {
    const ctx = await setup();
    const [ann, ben] = ctx.users as [TestUser, TestUser];
    const seat = ctx.seatIds[0] as string;
    const p = await checkedOut(ctx, ann, [seat], 'sim_no_webhook');
    await expireHold(db, p.holdId);
    await request(app)
      .post(`/v1/events/${ctx.eventId}/holds`)
      .auth(ben.token, bearer)
      .send({ seatIds: [seat] })
      .expect(201);

    await settle();
    expect(await states(db, p.orderId)).toMatchObject({ order: 'cancelled', payment: 'refunded' });
    await ledgerCheck();
  });
});

describe('the charge never reached the gateway', () => {
  it('an outage during checkout: unknown, then resubmitted with the SAME key and confirmed', async () => {
    const ctx = await setup();
    gateway.dropRequests = true;
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, [ctx.seatIds[0] as string], 'sim_ok');
    expect(await paymentStatus(p.paymentId)).toBe('unknown');
    gateway.dropRequests = false;

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ resubmitted: 1 });
    await settle();
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
    await ledgerCheck();
  });

  it('a crash between commit and the gateway call (payment left initiated) is resubmitted', async () => {
    const ctx = await setup();
    gateway.dropRequests = true;
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, [ctx.seatIds[0] as string], 'sim_ok');
    // As if the process died before it could record anything: back to 'initiated'.
    await db.pool.query(`UPDATE payments SET status = 'initiated' WHERE id = $1`, [p.paymentId]);
    gateway.dropRequests = false;

    await settle();
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
    await ledgerCheck();
  });

  it('never charged and the payment window has closed: failed, seats freed, nothing charged', async () => {
    const ctx = await setup();
    gateway.dropRequests = true;
    const seat = ctx.seatIds[0] as string;
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, [seat], 'sim_ok');
    gateway.dropRequests = false;
    await expireHold(db, p.holdId);

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ 'failed-never-charged': 1 });
    expect(await states(db, p.orderId)).toMatchObject({ order: 'failed', payment: 'failed' });
    expect((await seatRows(db, [seat]))[0]?.status).toBe('available');
    expect(gateway.calls.createCharge).toBe(1); // no new charge was started
    await ledgerCheck();
  });

  it('the original request lands AFTER reconciliation resubmitted it: still one charge', async () => {
    const ctx = await setup();
    gateway.arrivalDelayMs = TIMEOUT_MS * 3; // the first request is still travelling...
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, [ctx.seatIds[0] as string], 'sim_ok');
    gateway.arrivalDelayMs = 0;

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ resubmitted: 1 }); // ...so we try again
    await sleep(TIMEOUT_MS * 3); // and now the first one arrives too
    await settle();

    expect(gateway.calls.createCharge).toBe(2);
    expect(gateway.capturedPaymentIds()).toEqual([p.paymentId]); // charged ONCE: same key
    expect((await states(db, p.orderId))?.order).toBe('confirmed');
    await ledgerCheck();
  });

  it('the original request lands AFTER reconciliation gave up: the money is refunded', async () => {
    const ctx = await setup();
    gateway.arrivalDelayMs = TIMEOUT_MS * 3; // still travelling when we stop waiting
    const p = await checkedOut(ctx, ctx.users[0] as TestUser, [ctx.seatIds[0] as string], 'sim_ok');
    gateway.arrivalDelayMs = 0;
    expect(await paymentStatus(p.paymentId)).toBe('unknown');
    await expireHold(db, p.holdId);

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ 'failed-never-charged': 1 });

    await sleep(TIMEOUT_MS * 3); // ...and now the charge goes through at the gateway
    await settle();
    expect(await states(db, p.orderId)).toMatchObject({ order: 'failed', payment: 'refunded' });
    await ledgerCheck();
  });
});

describe('refunds that do not complete', () => {
  it('a failed refund request stays refund_pending until reconciliation retries it', async () => {
    const ctx = await setup();
    const [ann, ben] = ctx.users as [TestUser, TestUser];
    const seat = ctx.seatIds[0] as string;
    const p = await checkedOut(ctx, ann, [seat], 'sim_ok');
    await expireHold(db, p.holdId);
    await request(app)
      .post(`/v1/events/${ctx.eventId}/holds`)
      .auth(ben.token, bearer)
      .send({ seatIds: [seat] })
      .expect(201);

    gateway.failRefunds = true;
    await deliverAll(app, gateway);
    expect(await paymentStatus(p.paymentId)).toBe('refund_pending');
    expect(gateway.capturedPaymentIds()).toContain(p.paymentId); // money still taken

    gateway.failRefunds = false;
    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ 'refund-requested': 1 });
    await settle();
    expect(await paymentStatus(p.paymentId)).toBe('refunded');
    await ledgerCheck();
  });

  it('a refund that happened but whose webhook was lost is recorded by reconciliation', async () => {
    const ctx = await setup();
    const [ann, ben] = ctx.users as [TestUser, TestUser];
    const seat = ctx.seatIds[0] as string;
    const p = await checkedOut(ctx, ann, [seat], 'sim_ok');
    await expireHold(db, p.holdId);
    await request(app)
      .post(`/v1/events/${ctx.eventId}/holds`)
      .auth(ben.token, bearer)
      .send({ seatIds: [seat] })
      .expect(201);
    const [success] = gateway.takeOutbox() as [WebhookEvent];
    await postWebhook(app, success).expect(200);
    gateway.takeOutbox(); // charge.refunded lost

    await makeDue();
    expect(await payments.reconcileDue()).toEqual({ refunded: 1 });
    expect(await paymentStatus(p.paymentId)).toBe('refunded');
    await ledgerCheck();
  });
});

describe('reconciliation running concurrently', () => {
  it('racing the webhook for the same payment: applied once (10 runs)', async () => {
    const ctx = await setup(10);
    for (const [run, user] of ctx.users.entries()) {
      const p = await checkedOut(ctx, user, [ctx.seatIds[run] as string], 'sim_ok');
      const [success] = gateway.takeOutbox() as [WebhookEvent];
      await makeDue();
      await Promise.all([postWebhook(app, success).expect(200), payments.reconcileDue()]);
      expect(await states(db, p.orderId), `run ${String(run)}`).toMatchObject({
        order: 'confirmed',
        bookings: 1,
      });
    }
    await ledgerCheck();
  });

  it('two reconcilers at once take different payments (the lease)', async () => {
    const ctx = await setup(10);
    for (const [i, user] of ctx.users.entries()) {
      await checkedOut(ctx, user, [ctx.seatIds[i] as string], 'sim_no_webhook');
    }
    await makeDue();
    const before = gateway.calls.getCharge;

    const [a, b] = await Promise.all([payments.reconcileDue(), payments.reconcileDue()]);

    const handled = (t: Record<string, number>) => Object.values(t).reduce((x, y) => x + y, 0);
    expect(handled(a) + handled(b)).toBe(10);
    expect(gateway.calls.getCharge - before).toBe(10); // nobody asked twice
    expect(await unresolved()).toBe(0);
    await ledgerCheck();
  });
});

describe('everything at once (PRD §11 #6: nothing stuck)', () => {
  it('random tokens, lost/duplicated/reordered webhooks, expiries and grabbers all settle', async () => {
    const ctx = await setup(30);
    const buyers = ctx.users.slice(0, 20);
    const grabbers = ctx.users.slice(20);
    const tokens = [
      'sim_ok',
      'sim_decline',
      'sim_timeout',
      'sim_timeout_decline',
      'sim_no_webhook',
    ];

    const placed = [];
    for (const [i, user] of buyers.entries()) {
      const token = tokens[i % tokens.length] as string;
      placed.push(await checkedOut(ctx, user, [ctx.seatIds[i] as string], token));
    }
    // A third of the holds run out before anything is delivered; grabbers take some of those seats.
    for (const [i, p] of placed.entries()) {
      if (i % 3 !== 0) continue;
      await expireHold(db, p.holdId);
      const grabber = grabbers[i / 3];
      if (grabber && i % 2 === 0) {
        await request(app)
          .post(`/v1/events/${ctx.eventId}/holds`)
          .auth(grabber.token, bearer)
          .send({ seatIds: [ctx.seatIds[i]] });
      }
    }
    // Webhooks: shuffled, some twice, some lost.
    const events = gateway
      .takeOutbox()
      .flatMap((e, i) => (i % 4 === 0 ? [] : i % 3 === 0 ? [e, e] : [e]));
    events.sort(() => Math.random() - 0.5);
    for (const e of events) await postWebhook(app, e).expect(200);

    await settle();

    expect(await unresolved()).toBe(0);
    const { rows } = await db.pool.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY status`,
    );
    expect(rows.find((r) => r.status === 'pending_payment')).toBeUndefined();
    console.info('[settle-all] orders:', Object.fromEntries(rows.map((r) => [r.status, r.n])));
    await ledgerCheck();
  }, 60_000);
});
