import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, registerAndLogin } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createVenue, SMALL_LAYOUT } from '../helpers/fixtures.js';

const db = createTestDatabase();
const app = buildTestApp(db);

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

describe('venues', () => {
  it('an organizer creates a venue; the layout round-trips and every seat is stored', async () => {
    const { token } = await registerAndLogin(app, 'organizer');

    const res = await request(app)
      .post('/v1/venues')
      .auth(token, { type: 'bearer' })
      .send({ name: 'Red Rocks', sections: SMALL_LAYOUT })
      .expect(201);

    expect(res.body.venue).toMatchObject({
      name: 'Red Rocks',
      seatCount: 10,
      sections: SMALL_LAYOUT,
    });
    const { rows } = await db.pool.query('SELECT 1 FROM venue_seats WHERE venue_id = $1', [
      res.body.venue.id,
    ]);
    expect(rows).toHaveLength(10);
  });

  it('stores a maximum-size venue (10,000 seats) in one statement', async () => {
    const { token } = await registerAndLogin(app, 'organizer');
    const rows = Array.from({ length: 20 }, (_, i) => ({ label: `R${i + 1}`, seats: 500 }));

    const venue = await createVenue(app, token, [{ name: 'Arena', rows }]);

    expect(venue.seatCount).toBe(10_000);
  });

  it('customers cannot create venues (403); anonymous callers are 401', async () => {
    const { token } = await registerAndLogin(app, 'customer');
    await request(app).post('/v1/venues').auth(token, { type: 'bearer' }).send({}).expect(403);
    await request(app).post('/v1/venues').send({}).expect(401);
  });

  it("an organizer can neither see nor list another organizer's venue", async () => {
    const alice = await registerAndLogin(app, 'organizer');
    const bob = await registerAndLogin(app, 'organizer');
    const venue = await createVenue(app, alice.token);

    await request(app)
      .get(`/v1/venues/${venue.id}`)
      .auth(bob.token, { type: 'bearer' })
      .expect(404);
    const list = await request(app)
      .get('/v1/venues')
      .auth(bob.token, { type: 'bearer' })
      .expect(200);
    expect(list.body.items).toEqual([]);

    const own = await request(app)
      .get('/v1/venues')
      .auth(alice.token, { type: 'bearer' })
      .expect(200);
    expect(own.body.items).toEqual([expect.objectContaining({ id: venue.id, seatCount: 10 })]);
  });

  it('a malformed venue id is a 404, not a database error', async () => {
    const { token } = await registerAndLogin(app, 'organizer');
    await request(app).get('/v1/venues/not-a-uuid').auth(token, { type: 'bearer' }).expect(404);
  });
});
