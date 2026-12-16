import type { Express } from 'express';
import request from 'supertest';

export interface LayoutInput {
  name: string;
  rows: { label: string; seats: number }[];
}

/** Floor: rows A, B (4 seats each). Balcony: row A (2 seats). 10 seats total. */
export const SMALL_LAYOUT: LayoutInput[] = [
  {
    name: 'Floor',
    rows: [
      { label: 'A', seats: 4 },
      { label: 'B', seats: 4 },
    ],
  },
  { name: 'Balcony', rows: [{ label: 'A', seats: 2 }] },
];

export const SMALL_LAYOUT_TIERS = [
  { name: 'Floor', priceCents: 12_000, sections: ['Floor'] },
  { name: 'Balcony', priceCents: 4_500, sections: ['Balcony'] },
];

/** An ISO timestamp `days` from now (negative for the past). */
export function daysFromNow(days: number): string {
  return new Date(Date.now() + days * 86_400_000).toISOString();
}

export async function createVenue(
  app: Express,
  token: string,
  sections: LayoutInput[] = SMALL_LAYOUT,
): Promise<{ id: string; seatCount: number }> {
  const res = await request(app)
    .post('/v1/venues')
    .auth(token, { type: 'bearer' })
    .send({ name: 'Test Hall', sections })
    .expect(201);
  return res.body.venue as { id: string; seatCount: number };
}

export function eventBody(venueId: string, overrides: Record<string, unknown> = {}) {
  return {
    venueId,
    name: 'Test Concert',
    startsAt: daysFromNow(30),
    timezone: 'America/Denver',
    priceTiers: SMALL_LAYOUT_TIERS,
    ...overrides,
  };
}

export async function createEvent(
  app: Express,
  token: string,
  venueId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await request(app)
    .post('/v1/events')
    .auth(token, { type: 'bearer' })
    .send(eventBody(venueId, overrides))
    .expect(201);
  return res.body.event.id as string;
}

export async function createPublishedEvent(
  app: Express,
  token: string,
  venueId: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const id = await createEvent(app, token, venueId, overrides);
  await request(app).post(`/v1/events/${id}/publish`).auth(token, { type: 'bearer' }).expect(200);
  return id;
}

/**
 * Inserts a hold row directly (bypassing the API) to set up seat states for tests.
 * `expiresInSeconds` may be negative to create an already-expired hold (ADR-003: tests move
 * timestamps, not clocks).
 */
export async function insertHold(
  db: { pool: { query: (text: string, values: unknown[]) => Promise<{ rows: { id: string }[] }> } },
  {
    userId,
    eventId,
    expiresInSeconds,
  }: { userId: string; eventId: string; expiresInSeconds: number },
): Promise<string> {
  const { rows } = await db.pool.query(
    `INSERT INTO holds (user_id, event_id, expires_at)
     VALUES ($1, $2, now() + make_interval(secs => $3))
     RETURNING id`,
    [userId, eventId, expiresInSeconds],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error('hold insert returned no row');
  return id;
}
