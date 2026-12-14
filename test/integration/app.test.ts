import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { buildTestApp } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

const db = createTestDatabase();
const app = buildTestApp(db);

afterAll(async () => {
  await db.close();
});

describe('request IDs', () => {
  it('generates one when the caller sends none', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("reuses the caller's ID when it is safe", async () => {
    const res = await request(app).get('/health').set('X-Request-Id', 'trace-abc_123');
    expect(res.headers['x-request-id']).toBe('trace-abc_123');
  });

  it('replaces an unsafe caller ID instead of logging it', async () => {
    const res = await request(app).get('/health').set('X-Request-Id', 'bad id; drop table');
    expect(res.headers['x-request-id']).not.toBe('bad id; drop table');
  });
});

describe('unknown routes and bad input', () => {
  it('returns a 404 problem for an unknown route', async () => {
    const res = await request(app).get('/v1/nope');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({ status: 404, detail: 'No route for GET /v1/nope' });
  });

  it('returns a 400 problem for malformed JSON', async () => {
    const res = await request(app)
      .post('/v1/anything')
      .set('Content-Type', 'application/json')
      .send('{"seatIds": [');
    expect(res.status).toBe(400);
    expect(res.body.type).toBe('/problems/malformed-json');
  });

  it('does not advertise the framework', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});
