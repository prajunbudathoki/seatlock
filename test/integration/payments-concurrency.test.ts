/**
 * The race FR-18 exists for: Ann's hold has expired, her payment's success webhook arrives, and
 * at the same moment Ben grabs one of her seats. Exactly one of them may end up with it, and if it
 * is Ben, Ann's money goes back.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import type { WebhookEvent } from '../../src/modules/payments/gateway.js';
import { buildPaymentsTestApp } from '../helpers/app.js';
import { checkout, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { deliverAll, expireHold, postWebhook, states } from '../helpers/payments.js';
import type { TestUser } from '../helpers/users.js';

const RUNS = Number(process.env.RACE_RUNS ?? 20);
const db = createTestDatabase({ poolMax: 25 });
const { app, gateway, payments } = buildPaymentsTestApp(db);

beforeAll(async () => {
  await resetDatabase(db);
  gateway.takeOutbox();
});
afterAll(async () => {
  await payments.drain();
  await db.close();
});

describe('late payment confirmation racing another customer', () => {
  it(
    `exactly one gets the seat, and the loser's money is refunded (${String(RUNS)} runs)`,
    async () => {
      const { eventId, seatIds, users } = await setupEvent(app, db, RUNS * 2, {
        floorSeats: RUNS,
      });
      const seen = { annConfirmed: 0, benWon: 0 };

      for (let run = 0; run < RUNS; run++) {
        const ann = users[run * 2] as TestUser;
        const ben = users[run * 2 + 1] as TestUser;
        const seat = seatIds[run] as string;

        const holdId = await createHold(app, eventId, ann, [seat]);
        const order = (await checkout(app, holdId, ann).expect(201)).body.order as { id: string };
        await payments.drain();
        const [success] = gateway.takeOutbox() as [WebhookEvent];
        await expireHold(db, holdId);
        await Promise.all(Array.from({ length: 5 }, () => db.pool.query('SELECT 1')));

        // The webhook path is shorter than a hold request, so it usually won a simultaneous
        // start (19/20, 20/20). Delaying it a little in some runs lets both orders happen
        // (measured after the change: Ann/Ben 14/6, 13/7, 8/12).
        const [webhook, grab] = await Promise.all([
          sleep(run % 4).then(() => postWebhook(app, success)),
          request(app)
            .post(`/v1/events/${eventId}/holds`)
            .auth(ben.token, { type: 'bearer' })
            .send({ seatIds: [seat] }),
        ]);

        expect(webhook.status, `run ${String(run)}`).toBe(200);
        expect([201, 409], `run ${String(run)}`).toContain(grab.status);
        const annState = await states(db, order.id);
        if (grab.status === 201) {
          seen.benWon += 1;
          expect(annState, `run ${String(run)}`).toMatchObject({
            order: 'cancelled',
            payment: 'refund_pending',
            bookings: 0,
          });
        } else {
          seen.annConfirmed += 1;
          expect(annState, `run ${String(run)}`).toMatchObject({ order: 'confirmed', bookings: 1 });
        }
        await deliverAll(app, gateway); // refunds, if any
        expect(await findInvariantViolations(db), `run ${String(run)}`).toEqual([]);
      }

      console.info(`[confirm-vs-grab] ${String(RUNS)} runs:`, seen);
      expect(seen.annConfirmed).toBeGreaterThan(0);
      expect(seen.benWon).toBeGreaterThan(0);
    },
    30_000 + RUNS * 1_500,
  );
});
