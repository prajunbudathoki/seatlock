import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { createApp } from '../../src/http/app.js';
import {
  claimWithConditionalUpdate,
  claimWithRowLocks,
  type SeatClaim,
} from '../../src/modules/holds/claim-seats.js';
import { registerAndLogin, silentLogger } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createEvent, createPublishedEvent, createVenue } from '../helpers/fixtures.js';

const db = createTestDatabase();
const bearer = { type: 'bearer' } as const;

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

const strategies: [string, SeatClaim][] = [
  ['row locks (ADR-002)', claimWithRowLocks],
  ['conditional update', claimWithConditionalUpdate],
];

describe.each(strategies)('holds: %s', (_strategy, claimSeats) => {
  const app = createApp({ config: loadConfig(), logger: silentLogger, db, claimSeats });

  interface Seat {
    id: string;
    section: string;
    row: string;
    number: number;
    status: string;
  }

  /** A published 10-seat event (Floor A1-4, B1-4 at $120; Balcony A1-2 at $45) and two customers. */
  async function setup() {
    const organizer = await registerAndLogin(app, 'organizer');
    const venue = await createVenue(app, organizer.token);
    const eventId = await createPublishedEvent(app, organizer.token, venue.id);
    const ann = await registerAndLogin(app, 'customer');
    const ben = await registerAndLogin(app, 'customer');
    const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    const seats = map.body.seats as Seat[];
    const seat = (section: string, row: string, number: number) => {
      const found = seats.find(
        (s) => s.section === section && s.row === row && s.number === number,
      );
      if (!found) throw new Error(`no seat ${section}-${row}-${number}`);
      return found.id;
    };
    return { organizer, venue, eventId, ann, ben, seat };
  }

  function hold(eventId: string, token: string, seatIds: string[]) {
    return request(app).post(`/v1/events/${eventId}/holds`).auth(token, bearer).send({ seatIds });
  }

  async function statusOf(eventId: string, seatId: string): Promise<string> {
    const map = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
    return (map.body.seats as Seat[]).find((s) => s.id === seatId)?.status ?? 'missing';
  }

  describe('POST /v1/events/:id/holds', () => {
    it('holds the seats, prices them, and shows them as held on the seat map', async () => {
      const { eventId, ann, seat } = await setup();
      const seats = [seat('Floor', 'A', 1), seat('Balcony', 'A', 1)];

      const res = await hold(eventId, ann.token, seats).expect(201);

      expect(res.headers.location).toBe(`/v1/holds/${res.body.hold.id}`);
      expect(res.body.hold).toMatchObject({
        eventId,
        status: 'active',
        totalCents: 12_000 + 4_500,
        currency: 'USD',
      });
      expect(res.body.hold.seats).toHaveLength(2);
      // Expires about 10 minutes from now (HOLD_TTL_SECONDS = 600), by the database clock.
      const ttl = (Date.parse(res.body.hold.expiresAt) - Date.now()) / 1000;
      expect(ttl).toBeGreaterThan(590);
      expect(ttl).toBeLessThanOrEqual(601);

      expect(await statusOf(eventId, seats[0] ?? '')).toBe('held');
      expect(await findInvariantViolations(db)).toEqual([]);
    });

    it('is all-or-nothing: if one seat is taken, none are held', async () => {
      const { eventId, ann, ben, seat } = await setup();
      await hold(eventId, ann.token, [seat('Floor', 'A', 2)]).expect(201);

      const res = await hold(eventId, ben.token, [
        seat('Floor', 'A', 1),
        seat('Floor', 'A', 2),
      ]).expect(409);

      expect(res.body).toMatchObject({
        type: '/problems/seats-unavailable',
        unavailableSeatIds: [seat('Floor', 'A', 2)],
      });
      expect(await statusOf(eventId, seat('Floor', 'A', 1))).toBe('available');
      // The rejected attempt left no hold behind, so Ben can still hold other seats.
      await hold(eventId, ben.token, [seat('Floor', 'A', 1)]).expect(201);
    });

    it('rejects seats that belong to another event (422)', async () => {
      const { organizer, venue, eventId, ann } = await setup();
      const otherEvent = await createPublishedEvent(app, organizer.token, venue.id);
      const otherSeats = await request(app).get(`/v1/events/${otherEvent}/seats`).expect(200);
      const foreignSeat = (otherSeats.body.seats as Seat[])[0]?.id ?? '';

      const res = await hold(eventId, ann.token, [foreignSeat]).expect(422);
      expect(res.body).toMatchObject({
        type: '/problems/unknown-seats',
        unknownSeatIds: [foreignSeat],
      });
    });

    it.each([
      ['no seats', []],
      ['duplicate seats', ['dup', 'dup']],
      ['more than 8 seats', Array.from({ length: 9 }, () => crypto.randomUUID())],
      ['a non-uuid seat id', ['A12']],
    ])('rejects %s (400)', async (_label, seatIds) => {
      const { eventId, ann } = await setup();
      const ids = seatIds.map((id) => (id === 'dup' ? '7d3c1d8e-2f1a-4b6c-9e0d-1a2b3c4d5e6f' : id));
      await hold(eventId, ann.token, ids).expect(400);
    });

    it('treats a draft event as not found, and refuses an event that has started', async () => {
      const { organizer, venue, eventId, ann, seat } = await setup();
      const draft = await createEvent(app, organizer.token, venue.id);
      await hold(draft, ann.token, [seat('Floor', 'A', 1)]).expect(404);

      await db.pool.query(
        `UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = $1`,
        [eventId],
      );
      const res = await hold(eventId, ann.token, [seat('Floor', 'A', 1)]).expect(422);
      expect(res.body.type).toBe('/problems/event-started');
    });

    it('requires authentication', async () => {
      const { eventId, seat } = await setup();
      await request(app)
        .post(`/v1/events/${eventId}/holds`)
        .send({ seatIds: [seat('Floor', 'A', 1)] })
        .expect(401);
    });
  });

  describe('one open hold per user per event (FR-8)', () => {
    it('rejects a second hold and points to the existing one', async () => {
      const { eventId, ann, seat } = await setup();
      const first = await hold(eventId, ann.token, [seat('Floor', 'A', 1)]).expect(201);

      const second = await hold(eventId, ann.token, [seat('Floor', 'A', 2)]).expect(409);
      expect(second.body).toMatchObject({
        type: '/problems/active-hold-exists',
        holdId: first.body.hold.id,
      });
    });

    it('two simultaneous requests from the same user: exactly one hold', async () => {
      const { eventId, ann, seat } = await setup();
      const responses = await Promise.all([
        hold(eventId, ann.token, [seat('Floor', 'A', 1)]),
        hold(eventId, ann.token, [seat('Floor', 'B', 1)]),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    });

    it("the user's own expired hold does not block a new one", async () => {
      const { eventId, ann, seat } = await setup();
      const old = await hold(eventId, ann.token, [seat('Floor', 'A', 1)]).expect(201);
      await db.pool.query(
        `UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1`,
        [old.body.hold.id],
      );

      await hold(eventId, ann.token, [seat('Floor', 'A', 2)]).expect(201);
      const { rows } = await db.pool.query('SELECT status FROM holds WHERE id = $1', [
        old.body.hold.id,
      ]);
      expect(rows[0]).toEqual({ status: 'expired' });
    });
  });

  describe('expired holds release their seats (no cleanup job needed)', () => {
    it('another user can take a seat whose hold has expired', async () => {
      const { eventId, ann, ben, seat } = await setup();
      const annHold = await hold(eventId, ann.token, [seat('Floor', 'A', 1)]).expect(201);
      await hold(eventId, ben.token, [seat('Floor', 'A', 1)]).expect(409);

      // Time passes (ADR-003: move the timestamps, not the clock).
      await db.pool.query(
        `UPDATE holds SET expires_at = now() - interval '1 second' WHERE id = $1;`,
        [annHold.body.hold.id],
      );
      await db.pool.query(
        `UPDATE event_seats SET held_until = now() - interval '1 second' WHERE hold_id = $1`,
        [annHold.body.hold.id],
      );

      await hold(eventId, ben.token, [seat('Floor', 'A', 1)]).expect(201);
      expect(await findInvariantViolations(db)).toEqual([]);

      const annView = await request(app)
        .get(`/v1/holds/${annHold.body.hold.id}`)
        .auth(ann.token, bearer)
        .expect(200);
      expect(annView.body.hold.status).toBe('expired');
    });
  });

  describe('GET /v1/holds/:id', () => {
    it('shows the hold to its owner and 404s for anyone else (ADR-009)', async () => {
      const { eventId, ann, ben, seat } = await setup();
      const created = await hold(eventId, ann.token, [seat('Floor', 'A', 1)]).expect(201);
      const id = created.body.hold.id as string;

      const own = await request(app).get(`/v1/holds/${id}`).auth(ann.token, bearer).expect(200);
      expect(own.body.hold).toEqual(created.body.hold);

      await request(app).get(`/v1/holds/${id}`).auth(ben.token, bearer).expect(404);
    });
  });
});
