import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import {
  createEvent,
  createPublishedEvent,
  createVenue,
  daysFromNow,
  eventBody,
  insertHold,
} from '../helpers/fixtures.js';

const db = createTestDatabase();
const app = buildTestApp(db);

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

/** Two organizers and a customer; Alice owns a venue. */
async function setup() {
  const alice = await registerAndLogin(app, 'organizer');
  const bob = await registerAndLogin(app, 'organizer');
  const customer = await registerAndLogin(app, 'customer');
  const venue = await createVenue(app, alice.token);
  return { alice, bob, customer, venue };
}

describe('creating events', () => {
  it('creates a draft with tiers and a copy of every venue seat, all available', async () => {
    const { alice, venue } = await setup();

    const res = await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(eventBody(venue.id))
      .expect(201);

    expect(res.body.event).toMatchObject({
      status: 'draft',
      publishedAt: null,
      timezone: 'America/Denver',
      venue: { id: venue.id, name: 'Test Hall' },
      seatCounts: { available: 10, held: 0, sold: 0, total: 10 },
    });
    expect(res.body.event.priceTiers).toEqual([
      expect.objectContaining({ name: 'Balcony', priceCents: 4500, currency: 'USD' }),
      expect.objectContaining({ name: 'Floor', priceCents: 12000, currency: 'USD' }),
    ]);

    // Every seat got the tier of its own section.
    const { rows } = await db.pool.query<{ mismatched: number }>(
      `SELECT count(*)::int AS mismatched
         FROM event_seats s JOIN price_tiers t ON t.id = s.price_tier_id
        WHERE s.event_id = $1 AND t.name <> s.section`,
      [res.body.event.id],
    );
    expect(rows[0]?.mismatched).toBe(0);
  });

  it('copies all 5,000 seats of a large venue', async () => {
    const { alice } = await setup();
    const rows = Array.from({ length: 10 }, (_, i) => ({ label: `R${i + 1}`, seats: 500 }));
    const venue = await createVenue(app, alice.token, [{ name: 'Floor', rows }]);

    const res = await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(
        eventBody(venue.id, {
          priceTiers: [{ name: 'GA', priceCents: 5000, sections: ['Floor'] }],
        }),
      )
      .expect(201);

    expect(res.body.event.seatCounts.total).toBe(5000);
  });

  it('canonicalises the time zone and rejects an unknown one', async () => {
    const { alice, venue } = await setup();
    const ok = await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(eventBody(venue.id, { timezone: 'america/new_york' }))
      .expect(201);
    expect(ok.body.event.timezone).toBe('America/New_York');

    await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(eventBody(venue.id, { timezone: 'Mars/Olympus' }))
      .expect(400);
  });

  it('rejects price tiers that miss a section or name an unknown one (422)', async () => {
    const { alice, venue } = await setup();
    const res = await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(
        eventBody(venue.id, {
          priceTiers: [{ name: 'Floor', priceCents: 100, sections: ['Floor', 'Mezzanine'] }],
        }),
      )
      .expect(422);
    expect(res.body).toMatchObject({
      type: '/problems/invalid-price-tiers',
      missingSections: ['Balcony'],
      unknownSections: ['Mezzanine'],
    });
  });

  it('rejects a section assigned to two tiers (400)', async () => {
    const { alice, venue } = await setup();
    await request(app)
      .post('/v1/events')
      .auth(alice.token, { type: 'bearer' })
      .send(
        eventBody(venue.id, {
          priceTiers: [
            { name: 'A', priceCents: 1, sections: ['Floor', 'Balcony'] },
            { name: 'B', priceCents: 2, sections: ['Floor'] },
          ],
        }),
      )
      .expect(400);
  });

  it("cannot create an event at another organizer's venue (404)", async () => {
    const { bob, venue } = await setup();
    await request(app)
      .post('/v1/events')
      .auth(bob.token, { type: 'bearer' })
      .send(eventBody(venue.id))
      .expect(404);
  });

  it("the database itself refuses an event at another organizer's venue (composite foreign key)", async () => {
    const { bob, venue } = await setup();
    await expect(
      db.pool.query(
        `INSERT INTO events (organizer_id, venue_id, name, starts_at, timezone)
         VALUES ($1, $2, 'sneaky', now() + interval '1 day', 'UTC')`,
        [bob.userId, venue.id],
      ),
    ).rejects.toThrow(/events_venue_same_organizer_fk/);
  });
});

describe('ownership and visibility', () => {
  it('a draft is visible only to its organizer', async () => {
    const { alice, bob, customer, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id);

    await request(app).get(`/v1/events/${id}`).auth(alice.token, { type: 'bearer' }).expect(200);
    await request(app)
      .get(`/v1/events/${id}/seats`)
      .auth(alice.token, { type: 'bearer' })
      .expect(200);

    for (const token of [bob.token, customer.token]) {
      await request(app).get(`/v1/events/${id}`).auth(token, { type: 'bearer' }).expect(404);
      await request(app).get(`/v1/events/${id}/seats`).auth(token, { type: 'bearer' }).expect(404);
    }
    await request(app).get(`/v1/events/${id}`).expect(404);
  });

  it('another organizer can neither edit nor publish the event: 404, as if it did not exist', async () => {
    const { alice, bob, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id);

    await request(app)
      .patch(`/v1/events/${id}`)
      .auth(bob.token, { type: 'bearer' })
      .send({ name: 'Hijacked' })
      .expect(404);
    await request(app)
      .post(`/v1/events/${id}/publish`)
      .auth(bob.token, { type: 'bearer' })
      .expect(404);

    const { rows } = await db.pool.query('SELECT name, status FROM events WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ name: 'Test Concert', status: 'draft' });
  });

  it('/v1/me/events lists only my events, drafts included', async () => {
    const { alice, bob, venue } = await setup();
    const draft = await createEvent(app, alice.token, venue.id);
    const published = await createPublishedEvent(app, alice.token, venue.id);
    const bobsVenue = await createVenue(app, bob.token);
    await createEvent(app, bob.token, bobsVenue.id);

    const res = await request(app)
      .get('/v1/me/events')
      .auth(alice.token, { type: 'bearer' })
      .expect(200);
    expect(res.body.items.map((e: { id: string }) => e.id).sort()).toEqual(
      [draft, published].sort(),
    );
  });

  it('a present but invalid token on a public endpoint is still a 401', async () => {
    const { alice, venue } = await setup();
    const id = await createPublishedEvent(app, alice.token, venue.id);
    await request(app).get(`/v1/events/${id}`).set('Authorization', 'Bearer nonsense').expect(401);
  });
});

describe('editing and publishing', () => {
  it('edits a draft, rejects unknown fields, and freezes the event once published', async () => {
    const { alice, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id);
    const auth = { type: 'bearer' } as const;

    const edited = await request(app)
      .patch(`/v1/events/${id}`)
      .auth(alice.token, auth)
      .send({ name: 'Renamed', description: 'Now with fireworks' })
      .expect(200);
    expect(edited.body.event).toMatchObject({ name: 'Renamed', description: 'Now with fireworks' });

    await request(app)
      .patch(`/v1/events/${id}`)
      .auth(alice.token, auth)
      .send({ priceTiers: [] })
      .expect(400);

    const published = await request(app)
      .post(`/v1/events/${id}/publish`)
      .auth(alice.token, auth)
      .expect(200);
    expect(published.body.event).toMatchObject({
      status: 'published',
      publishedAt: expect.any(String),
    });

    const frozen = await request(app)
      .patch(`/v1/events/${id}`)
      .auth(alice.token, auth)
      .send({ name: 'Too late' })
      .expect(409);
    expect(frozen.body.type).toBe('/problems/event-published');
    await request(app).post(`/v1/events/${id}/publish`).auth(alice.token, auth).expect(409);
  });

  it('refuses to publish an event whose start time has passed (database clock)', async () => {
    const { alice, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id, { startsAt: daysFromNow(-1) });

    const res = await request(app)
      .post(`/v1/events/${id}/publish`)
      .auth(alice.token, { type: 'bearer' })
      .expect(422);
    expect(res.body.type).toBe('/problems/event-in-past');
  });

  it('concurrent publish requests: exactly one succeeds', async () => {
    const { alice, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id);

    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        request(app).post(`/v1/events/${id}/publish`).auth(alice.token, { type: 'bearer' }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409, 409, 409, 409]);
  });
});

describe('seat map', () => {
  it('returns seats in layout order with their price tier', async () => {
    const { alice } = await setup();
    // Row "B" is listed before "AA": alphabetical sorting would get this wrong.
    const venue = await createVenue(app, alice.token, [
      {
        name: 'Floor',
        rows: [
          { label: 'B', seats: 1 },
          { label: 'AA', seats: 1 },
        ],
      },
    ]);
    const id = await createPublishedEvent(app, alice.token, venue.id, {
      priceTiers: [{ name: 'GA', priceCents: 1000, sections: ['Floor'] }],
    });

    const res = await request(app).get(`/v1/events/${id}/seats`).expect(200);
    expect(res.body.seats.map((s: { row: string }) => s.row)).toEqual(['B', 'AA']);
    expect(res.body.seats[0]).toEqual({
      id: expect.any(String),
      section: 'Floor',
      row: 'B',
      number: 1,
      priceTierId: expect.any(String),
      status: 'available',
    });
  });

  it('shows the EFFECTIVE status: an expired hold is available even though nothing cleaned it up', async () => {
    const { alice, bob, customer, venue } = await setup();
    const id = await createPublishedEvent(app, alice.token, venue.id);

    // Simulate Phase 4 state directly in the database (ADR-003: move timestamps, not clocks).
    const liveHold = await insertHold(db, {
      userId: bob.userId,
      eventId: id,
      expiresInSeconds: 300,
    });
    const expiredHold = await insertHold(db, {
      userId: customer.userId,
      eventId: id,
      expiresInSeconds: -1,
    });
    const seat = (n: number) =>
      `(SELECT id FROM event_seats WHERE event_id = $1 AND section = 'Floor' AND row = 'A' AND number = ${n})`;
    const holdSeat = (n: number, holdId: string) =>
      db.pool.query(
        `UPDATE event_seats
            SET status = 'held', hold_id = $2, held_until = (SELECT expires_at FROM holds WHERE id = $2)
          WHERE id = ${seat(n)}`,
        [id, holdId],
      );
    await holdSeat(1, liveHold);
    await holdSeat(2, expiredHold);
    await db.pool.query(`UPDATE event_seats SET status = 'sold' WHERE id = ${seat(3)}`, [id]);

    const map = await request(app).get(`/v1/events/${id}/seats`).expect(200);
    const statusOf = (n: number) =>
      map.body.seats.find(
        (s: { section: string; row: string; number: number }) =>
          s.section === 'Floor' && s.row === 'A' && s.number === n,
      ).status;
    expect([statusOf(1), statusOf(2), statusOf(3)]).toEqual(['held', 'available', 'sold']);

    // The raw column still says 'held' for seat 2: only the effective status changed.
    const raw = await db.pool.query(`SELECT status FROM event_seats WHERE id = ${seat(2)}`, [id]);
    expect(raw.rows[0]).toEqual({ status: 'held' });

    const event = await request(app).get(`/v1/events/${id}`).expect(200);
    expect(event.body.event.seatCounts).toEqual({ available: 8, held: 1, sold: 1, total: 10 });
  });

  it('the database rejects a held seat without hold details (check constraint)', async () => {
    const { alice, venue } = await setup();
    const id = await createEvent(app, alice.token, venue.id);
    await expect(
      db.pool.query(`UPDATE event_seats SET status = 'held' WHERE event_id = $1`, [id]),
    ).rejects.toThrow(/event_seats_hold_columns_match_status/);
  });
});

describe('public event list', () => {
  it('pages through upcoming published events with a cursor: no repeats, no gaps', async () => {
    const { alice, venue } = await setup();
    // Two events share a start time, to prove the id tie-breaker.
    const sameTime = daysFromNow(10);
    const ids = [
      await createPublishedEvent(app, alice.token, venue.id, { startsAt: daysFromNow(5) }),
      await createPublishedEvent(app, alice.token, venue.id, { startsAt: sameTime }),
      await createPublishedEvent(app, alice.token, venue.id, { startsAt: sameTime }),
      await createPublishedEvent(app, alice.token, venue.id, { startsAt: daysFromNow(20) }),
      await createPublishedEvent(app, alice.token, venue.id, { startsAt: daysFromNow(30) }),
    ];
    await createEvent(app, alice.token, venue.id); // a draft: never listed

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await request(app)
        .get('/v1/events')
        .query({ limit: 2, ...(cursor ? { cursor } : {}) })
        .expect(200);
      seen.push(...res.body.items.map((e: { id: string }) => e.id));
      cursor = res.body.nextCursor as string | null;
      pages += 1;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen[0]).toBe(ids[0]); // soonest first
    expect(seen.at(-1)).toBe(ids[4]);
  });

  it('hides events that have already started', async () => {
    const { alice, venue } = await setup();
    const id = await createPublishedEvent(app, alice.token, venue.id);
    await db.pool.query(`UPDATE events SET starts_at = now() - interval '1 hour' WHERE id = $1`, [
      id,
    ]);

    const res = await request(app).get('/v1/events').expect(200);
    expect(res.body.items).toEqual([]);
  });

  it('rejects a tampered cursor with a 400', async () => {
    const res = await request(app).get('/v1/events').query({ cursor: 'garbage' }).expect(400);
    expect(res.body.type).toBe('/problems/invalid-cursor');
  });
});
