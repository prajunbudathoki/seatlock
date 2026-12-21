import type { Express } from 'express';
import request from 'supertest';
import { loadConfig } from '../../src/config/env.js';
import type { Database } from '../../src/db/client.js';
import type { WebhookEvent } from '../../src/modules/payments/gateway.js';
import {
  signedWebhook,
  type SimulatedGateway,
} from '../../src/modules/payments/simulated-gateway.js';

const { PAYMENT_WEBHOOK_SECRET: secret } = loadConfig();

/** POSTs one event exactly as the gateway would: raw JSON body, signed. */
export function postWebhook(
  app: Express,
  event: WebhookEvent,
  options: { secret?: string; at?: number } = {},
) {
  const { body, headers } = signedWebhook(event, options.secret ?? secret, options.at);
  return request(app).post('/v1/webhooks/payments').set(headers).send(body);
}

/** Delivers every queued gateway event, in order. Returns each event's result. */
export async function deliverAll(app: Express, gateway: SimulatedGateway): Promise<string[]> {
  const results: string[] = [];
  for (const event of gateway.takeOutbox()) {
    const res = await postWebhook(app, event).expect(200);
    results.push(res.body.result as string);
  }
  return results;
}

/** Moves a hold and its seats' expiry into the past (ADR-003: move timestamps, not clocks). */
export async function expireHold(db: Database, holdId: string): Promise<void> {
  await db.pool.query(`UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`, [
    holdId,
  ]);
  await db.pool.query(
    `UPDATE event_seats SET held_until = h.expires_at FROM holds h WHERE h.id = $1 AND event_seats.hold_id = $1`,
    [holdId],
  );
}

export async function states(db: Database, orderId: string) {
  const { rows } = await db.pool.query<{
    order: string;
    payment: string;
    hold: string;
    bookings: number;
  }>(
    `SELECT o.status AS order, p.status AS payment, h.status AS hold,
            (SELECT count(*)::int FROM bookings b WHERE b.order_id = o.id) AS bookings
       FROM orders o JOIN payments p ON p.order_id = o.id JOIN holds h ON h.id = o.hold_id
      WHERE o.id = $1`,
    [orderId],
  );
  return rows[0];
}

export async function seatRows(db: Database, seatIds: string[]) {
  const { rows } = await db.pool.query<{ id: string; status: string; hold_id: string | null }>(
    `SELECT id, status, hold_id FROM event_seats WHERE id = ANY($1::uuid[]) ORDER BY id`,
    [seatIds],
  );
  return rows;
}
