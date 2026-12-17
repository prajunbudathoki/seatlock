/**
 * Demonstration: the naive check-then-act reservation DOUBLE-BOOKS.
 *
 * This test passes when the bug happens. It documents why the real implementation
 * (src/modules/holds) locks rows, and gives the concurrency tests something to be measured
 * against: the same scenario that breaks here must produce exactly one winner there.
 */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findInvariantViolations } from '../../src/db/invariants.js';
import { buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { createUsersFast } from '../helpers/users.js';
import { naiveCreateHold } from '../support/naive-hold.js';

const db = createTestDatabase({ poolMax: 25 });
const app = buildTestApp(db);

let eventId: string;
let seatId: string;

beforeAll(async () => {
  await resetDatabase(db);
  const organizer = await registerAndLogin(app, 'organizer');
  const venue = await createVenue(app, organizer.token);
  eventId = await createPublishedEvent(app, organizer.token, venue.id);
  const seats = await request(app).get(`/v1/events/${eventId}/seats`).expect(200);
  seatId = seats.body.seats[0].id as string;
});

afterAll(async () => {
  await db.close();
});

describe('naive check-then-act reservation (deliberately broken)', () => {
  it('lets many users "successfully" hold the same seat', async () => {
    const users = await createUsersFast(db, 20);
    // Open all 20 connections before the race. With a cold pool, connection set-up staggers the
    // requests and can hide the race (CI once saw only 7/20 winners), so the demonstration would
    // depend on timing luck.
    await Promise.all(users.map(() => db.pool.query('SELECT pg_sleep(0.05)')));

    const results = await Promise.all(
      users.map((u) => naiveCreateHold(db, { userId: u.userId, eventId, seatIds: [seatId] })),
    );
    const winners = results.filter((r) => r.ok);

    // Everyone read "available" before anyone wrote: far more than one "success".
    expect(winners.length).toBeGreaterThan(1);

    // The seat row can only point to ONE hold (the last writer). Every other "winner" was told
    // they have a seat they do not have.
    const { rows } = await db.pool.query<{ hold_id: string }>(
      'SELECT hold_id FROM event_seats WHERE id = $1',
      [seatId],
    );
    expect(winners.map((w) => w.holdId)).toContain(rows[0]?.hold_id);

    const violations = await findInvariantViolations(db);
    expect(violations).toHaveLength(winners.length - 1);

    console.info(
      `[naive] ${winners.length}/${users.length} requests "won" the same seat; ` +
        `${violations.length} holds point at a seat that belongs to someone else.`,
    );
  });
});
