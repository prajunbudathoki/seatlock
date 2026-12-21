import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { loadConfig } from '../../src/config/env.js';
import type { WebhookEvent } from '../../src/modules/payments/gateway.js';
import { signedWebhook } from '../../src/modules/payments/simulated-gateway.js';
import { buildPaymentsTestApp } from '../helpers/app.js';
import { checkout, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { deliverAll, expireHold, postWebhook, seatRows, states } from '../helpers/payments.js';
import type { TestUser } from '../helpers/users.js';

const db = createTestDatabase({ poolMax: 15 });
const { app, gateway, payments } = buildPaymentsTestApp(db);
const bearer = { type: 'bearer' } as const;
const { PAYMENT_WEBHOOK_SECRET } = loadConfig();

beforeEach(async () => {
  await resetDatabase(db);
  gateway.takeOutbox(); // nothing left over from a previous test
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

async function setup() {
  const { eventId, seatIds, users } = await setupEvent(app, db, 3);
  const [ann, ben, cat] = users as [TestUser, TestUser, TestUser];
  return { eventId, seatIds, ann, ben, cat };
}

/** Ann holds `seats` and checks out; the charge has been submitted (not yet webhooked). */
async function annCheckedOut(
  ctx: Awaited<ReturnType<typeof setup>>,
  seats: string[],
  token = 'sim_ok',
) {
  const holdId = await createHold(app, ctx.eventId, ctx.ann, seats);
  const res = await checkout(app, holdId, ctx.ann, randomUUID(), token).expect(201);
  await payments.drain();
  const order = res.body.order as { id: string; payment: { id: string; status: string } };
  return { holdId, orderId: order.id, paymentId: order.payment.id, response: res.body };
}

const holdSeats = (ctx: Awaited<ReturnType<typeof setup>>, user: TestUser, seatIds: string[]) =>
  request(app).post(`/v1/events/${ctx.eventId}/holds`).auth(user.token, bearer).send({ seatIds });

describe('payment succeeds (FR-18)', () => {
  it('confirms the order, sells the seats and creates bookings', async () => {
    const ctx = await setup();
    const seats = [ctx.seatIds[0], ctx.seatIds[1]] as string[];
    const { orderId, response } = await annCheckedOut(ctx, seats);
    // The checkout response is what committed: the gateway's answer comes later (ADR-013).
    expect(response.order.payment.status).toBe('initiated');

    expect(await deliverAll(app, gateway)).toEqual(['applied']);

    expect(await states(db, orderId)).toEqual({
      order: 'confirmed',
      payment: 'succeeded',
      hold: 'converted',
      bookings: 2,
    });
    expect((await seatRows(db, seats)).map((s) => s.status)).toEqual(['sold', 'sold']);
    const view = await request(app)
      .get(`/v1/orders/${orderId}`)
      .auth(ctx.ann.token, bearer)
      .expect(200);
    expect(view.body.order).toMatchObject({
      status: 'confirmed',
      payment: { status: 'succeeded' },
    });
    expect(view.body.order.paymentDueBy).toBeNull();
    await holdSeats(ctx, ctx.ben, [seats[0] as string]).expect(409); // sold is sold
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('honors a LATE payment when nobody took the seats meanwhile', async () => {
    const ctx = await setup();
    const { holdId, orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    await expireHold(db, holdId); // the payment window passed before the webhook arrived

    expect(await deliverAll(app, gateway)).toEqual(['applied']);
    expect(await states(db, orderId)).toMatchObject({ order: 'confirmed', bookings: 1 });
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('honors a late payment even after the sweeper reset the expired seats', async () => {
    const ctx = await setup();
    const { holdId, orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    await expireHold(db, holdId);
    await db.pool.query(
      `UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE hold_id = $1`,
      [holdId],
    );

    await deliverAll(app, gateway);
    expect(await states(db, orderId)).toMatchObject({ order: 'confirmed', bookings: 1 });
  });
});

describe('payment succeeds but the seats cannot be honored (FR-19)', () => {
  it('cancels the order, frees what was still ours, refunds, and leaves the new holder alone', async () => {
    const ctx = await setup();
    const [a, b] = [ctx.seatIds[0], ctx.seatIds[1]] as [string, string];
    const { holdId, orderId, paymentId } = await annCheckedOut(ctx, [a, b]);
    await expireHold(db, holdId);
    const benHold = (await holdSeats(ctx, ctx.ben, [a]).expect(201)).body.hold.id as string;

    expect(await deliverAll(app, gateway)).toEqual(['applied']); // charge.succeeded
    expect(await states(db, orderId)).toEqual({
      order: 'cancelled',
      payment: 'refund_pending',
      hold: 'released',
      bookings: 0,
    });
    // Seat A is still Ben's; seat B, which nobody took, is free again.
    expect(await seatRows(db, [a, b])).toEqual(
      [
        { id: a, status: 'held', hold_id: benHold },
        { id: b, status: 'available', hold_id: null },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );

    // The refund was requested after commit; the gateway confirms it by webhook.
    expect(await deliverAll(app, gateway)).toEqual(['applied']); // charge.refunded
    expect((await states(db, orderId))?.payment).toBe('refunded');
    expect(gateway.capturedPaymentIds()).not.toContain(paymentId);
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('refunds when the seat was already checked out by someone else, whose order then confirms', async () => {
    const ctx = await setup();
    const seat = ctx.seatIds[0] as string;
    const ann = await annCheckedOut(ctx, [seat]);
    const annEvents = gateway.takeOutbox(); // Ann's success webhook is delayed...
    await expireHold(db, ann.holdId);
    // ...Ben holds the seat, checks out and pays...
    const benHold = (await holdSeats(ctx, ctx.ben, [seat]).expect(201)).body.hold.id as string;
    const benOrder = (await checkout(app, benHold, ctx.ben).expect(201)).body.order.id as string;
    await payments.drain();
    const benEvents = gateway.takeOutbox();

    // ...then Ann's success finally arrives, then Ben's.
    for (const e of [...annEvents, ...benEvents]) await postWebhook(app, e).expect(200);

    expect((await states(db, ann.orderId))?.order).toBe('cancelled');
    expect(await states(db, benOrder)).toMatchObject({ order: 'confirmed', bookings: 1 });
    expect(await findInvariantViolations(db)).toEqual([]);
  });
});

describe('payment fails (FR-20)', () => {
  it('a decline fails the order and frees the seats at once; the failure webhook then changes nothing', async () => {
    const ctx = await setup();
    const seats = [ctx.seatIds[0], ctx.seatIds[1]] as string[];
    const { orderId } = await annCheckedOut(ctx, seats, 'sim_decline');

    // The gateway's direct answer was enough: no webhook needed.
    expect(await states(db, orderId)).toEqual({
      order: 'failed',
      payment: 'failed',
      hold: 'released',
      bookings: 0,
    });
    expect((await seatRows(db, seats)).map((s) => s.status)).toEqual(['available', 'available']);
    await holdSeats(ctx, ctx.ben, seats).expect(201);

    expect(await deliverAll(app, gateway)).toEqual(['ignored']); // charge.failed: already applied
    expect(await findInvariantViolations(db)).toEqual([]);
  });

  it('an unknown payment token is declined', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string], 'not-a-real-token');
    expect((await states(db, orderId))?.order).toBe('failed');
  });

  it('after a failure, the user can hold and pay again', async () => {
    const ctx = await setup();
    await annCheckedOut(ctx, [ctx.seatIds[0] as string], 'sim_decline');
    const retry = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    await deliverAll(app, gateway);
    expect((await states(db, retry.orderId))?.order).toBe('confirmed');
  });
});

describe('webhooks (FR-17)', () => {
  it('the same event delivered 5 times changes state once (PRD §11 #7)', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [event] = gateway.takeOutbox() as [WebhookEvent];

    const results = [];
    for (let i = 0; i < 5; i++)
      results.push((await postWebhook(app, event).expect(200)).body.result);

    expect(results).toEqual(['applied', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(await states(db, orderId)).toMatchObject({ order: 'confirmed', bookings: 1 });
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM payment_events');
    expect(rows[0]).toEqual({ n: 1 });
  });

  it('5 simultaneous deliveries of one event: exactly one applies', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [event] = gateway.takeOutbox() as [WebhookEvent];

    const results = await Promise.all(
      Array.from({ length: 5 }, () => postWebhook(app, event).then((r) => r.body.result as string)),
    );

    expect(results.sort()).toEqual(['applied', 'duplicate', 'duplicate', 'duplicate', 'duplicate']);
    expect(await states(db, orderId)).toMatchObject({ order: 'confirmed', bookings: 1 });
  });

  it('a different event with the same outcome (a gateway retry with a new id) is ignored', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [event] = gateway.takeOutbox() as [WebhookEvent];

    await postWebhook(app, event).expect(200);
    const again = await postWebhook(app, { ...event, id: `evt_${randomUUID()}` }).expect(200);
    expect(again.body.result).toBe('ignored');
    expect(await states(db, orderId)).toMatchObject({ order: 'confirmed', bookings: 1 });
  });

  it('a stale event out of order (failure after success) changes nothing', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [event] = gateway.takeOutbox() as [WebhookEvent];
    await postWebhook(app, event).expect(200);

    const stale = await postWebhook(app, {
      ...event,
      id: `evt_${randomUUID()}`,
      type: 'charge.failed',
    });
    expect(stale.body.result).toBe('ignored');
    expect((await states(db, orderId))?.order).toBe('confirmed');
  });

  it('rejects anything not signed by the gateway, and changes nothing', async () => {
    const ctx = await setup();
    const { orderId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [event] = gateway.takeOutbox() as [WebhookEvent];
    const url = '/v1/webhooks/payments';
    const body = JSON.stringify(event);

    await request(app).post(url).set('Content-Type', 'application/json').send(body).expect(400);
    await postWebhook(app, event, { secret: 'not-the-gateway-secret-0123456789-0123' }).expect(400);
    // An old, captured delivery replayed later.
    await postWebhook(app, event, { at: Math.floor(Date.now() / 1000) - 600 }).expect(400);
    // A correctly signed body, then tampered with (the amount changed in transit).
    const { headers } = signedWebhook(event, PAYMENT_WEBHOOK_SECRET);
    const tampered = JSON.stringify({ ...event, data: { ...event.data, amountCents: 1 } });
    await request(app).post(url).set(headers).send(tampered).expect(400);

    expect((await states(db, orderId))?.order).toBe('pending_payment');
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM payment_events');
    expect(rows[0]).toEqual({ n: 0 });
  });

  it('a validly signed event for an unknown payment is acknowledged and ignored', async () => {
    const res = await postWebhook(app, {
      id: `evt_${randomUUID()}`,
      type: 'charge.succeeded',
      created: Math.floor(Date.now() / 1000),
      data: { chargeId: 'ch_x', paymentId: randomUUID(), amountCents: 100 },
    }).expect(200);
    expect(res.body.result).toBe('unknown-payment');
  });
});

describe('money is never kept without a booking (NFR-2)', () => {
  it('a success arriving after we had given up on the payment is refunded', async () => {
    const ctx = await setup();
    const { orderId, paymentId } = await annCheckedOut(ctx, [ctx.seatIds[0] as string]);
    const [success] = gateway.takeOutbox() as [WebhookEvent];
    // We concluded the payment failed (e.g. reconciliation found no charge after the window closed), released the
    // seats... and then the gateway reports that the charge went through after all.
    await payments.applyOutcome(paymentId, { kind: 'failed', chargeId: success.data.chargeId });

    expect((await postWebhook(app, success).expect(200)).body.result).toBe('applied');
    expect(await states(db, orderId)).toMatchObject({ order: 'failed', payment: 'refund_pending' });
    expect(await deliverAll(app, gateway)).toEqual(['applied']); // charge.refunded
    expect((await states(db, orderId))?.payment).toBe('refunded');
    expect(gateway.capturedPaymentIds()).not.toContain(paymentId);
    expect(await findInvariantViolations(db)).toEqual([]);
  });
});
