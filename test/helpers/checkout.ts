import { randomUUID } from 'node:crypto';
import type { Express } from 'express';
import request from 'supertest';
import type { Database } from '../../src/db/client.js';
import { registerAndLogin } from './app.js';
import { createPublishedEvent, createVenue } from './fixtures.js';
import { createUsersFast, type TestUser } from './users.js';

const bearer = { type: 'bearer' } as const;

/**
 * A published event and some customers. By default SMALL_LAYOUT (8 Floor seats at 12,000, then 2
 * Balcony at 4,500). With `floorSeats`, one section of that many seats at 12,000, so race tests
 * can give every run its own seat instead of recycling seats behind the application's back.
 */
export async function setupEvent(
  app: Express,
  db: Database,
  customers = 2,
  { floorSeats }: { floorSeats?: number } = {},
) {
  const organizer = await registerAndLogin(app, 'organizer');
  const venue = floorSeats
    ? await createVenue(app, organizer.token, [
        { name: 'Floor', rows: [{ label: 'A', seats: floorSeats }] },
      ])
    : await createVenue(app, organizer.token);
  const eventId = await createPublishedEvent(
    app,
    organizer.token,
    venue.id,
    floorSeats ? { priceTiers: [{ name: 'Floor', priceCents: 12_000, sections: ['Floor'] }] } : {},
  );
  const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  const seatIds = (map.body.seats as { id: string }[]).map((s) => s.id);
  const users = await createUsersFast(db, customers);
  return { eventId, seatIds, users };
}

export async function createHold(
  app: Express,
  eventId: string,
  user: TestUser,
  seatIds: string[],
): Promise<string> {
  const res = await request(app)
    .post(`/v1/events/${eventId}/holds`)
    .auth(user.token, bearer)
    .send({ seatIds })
    .expect(201);
  return res.body.hold.id as string;
}

export function checkout(
  app: Express,
  holdId: string,
  user: TestUser,
  key: string = randomUUID(),
  paymentToken = 'sim_ok',
) {
  return request(app)
    .post(`/v1/holds/${holdId}/checkout`)
    .auth(user.token, bearer)
    .set('Idempotency-Key', key)
    .send({ paymentToken });
}

export async function countOrders(db: Database, holdId?: string): Promise<number> {
  const { rows } = await db.pool.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders WHERE $1::uuid IS NULL OR hold_id = $1`,
    [holdId ?? null],
  );
  return rows[0]?.n ?? 0;
}
