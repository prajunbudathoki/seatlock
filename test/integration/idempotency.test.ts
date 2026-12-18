import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { purgeExpiredIdempotencyKeys } from '../../src/modules/holds/expiry-sweeper.js';
import { buildTestApp } from '../helpers/app.js';
import { checkout, countOrders, createHold, setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import type { TestUser } from '../helpers/users.js';

const db = createTestDatabase();
const app = buildTestApp(db);
const bearer = { type: 'bearer' } as const;
const { IDEMPOTENCY_KEY_TTL_SECONDS: ttl } = loadConfig();

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

async function setup() {
  const { eventId, seatIds, users } = await setupEvent(app, db);
  const [ann, ben] = users as [TestUser, TestUser];
  return { eventId, seatIds, ann, ben };
}

const holdWithKey = (eventId: string, user: TestUser, seatIds: string[], key?: string) => {
  const req = request(app).post(`/v1/events/${eventId}/holds`).auth(user.token, bearer);
  return (key ? req.set('Idempotency-Key', key) : req).send({ seatIds });
};

const ageKeys = (seconds: number) =>
  db.pool.query(`UPDATE idempotency_keys SET created_at = now() - make_interval(secs => $1)`, [
    seconds,
  ]);

describe('Idempotency-Key on checkout (PRD §8)', () => {
  it('a retry with the same key replays the original response and creates nothing new', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const key = randomUUID();

    const first = await checkout(app, holdId, ann, key).expect(201);
    const retry = await checkout(app, holdId, ann, key).expect(201);

    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.headers.location).toBe(first.headers.location);
    expect(retry.body).toEqual(first.body);
    expect(await countOrders(db)).toBe(1);
  });

  it('the same key for a different request is 422, and changes nothing', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdA = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const key = randomUUID();
    await checkout(app, holdA, ann, key).expect(201);

    // Different path (another hold): a client bug, not a retry.
    const res = await checkout(app, randomUUID(), ann, key).expect(422);
    expect(res.body.type).toBe('/problems/idempotency-key-reused');
    expect(await countOrders(db)).toBe(1);
  });

  it('keys are per user: two users may pick the same key', async () => {
    const { eventId, seatIds, ann, ben } = await setup();
    const key = randomUUID();
    const annHold = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const benHold = await createHold(app, eventId, ben, [seatIds[1] as string]);

    await checkout(app, annHold, ann, key).expect(201);
    const res = await checkout(app, benHold, ben, key).expect(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(await countOrders(db)).toBe(2);
  });

  it('a rejected request is not stored, so the same key can be used again', async () => {
    const { eventId, seatIds, ann } = await setup();
    const released = await createHold(app, eventId, ann, [seatIds[0] as string]);
    await request(app).delete(`/v1/holds/${released}`).auth(ann.token, bearer).expect(204);
    const key = randomUUID();

    await checkout(app, released, ann, key).expect(409);

    // Nothing was remembered under the key, so it is not "reused for a different request".
    const fresh = await createHold(app, eventId, ann, [seatIds[1] as string]);
    await checkout(app, fresh, ann, key).expect(201);
  });

  it('while the same key is in progress, a duplicate gets 409 at once instead of waiting', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const key = randomUUID();

    // Stand in for the first request: hold the key's advisory lock from another connection.
    const client = await db.pool.connect();
    try {
      await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [
        `${ann.userId}:${key}`,
      ]);
      const started = Date.now();
      const res = await checkout(app, holdId, ann, key).expect(409);
      expect(Date.now() - started).toBeLessThan(1000); // did not wait for lock_timeout (3 s)
      expect(res.body.type).toBe('/problems/idempotency-key-in-use');
      expect(res.headers['retry-after']).toBe('1');
      expect(await countOrders(db)).toBe(0);
    } finally {
      await client.query('SELECT pg_advisory_unlock_all()');
      client.release();
    }

    // Once the "first request" is gone, the retry runs normally.
    await checkout(app, holdId, ann, key).expect(201);
  });

  it('after retention, a key is forgotten: the request runs again instead of replaying', async () => {
    const { eventId, seatIds, ann } = await setup();
    const holdId = await createHold(app, eventId, ann, [seatIds[0] as string]);
    const key = randomUUID();
    await checkout(app, holdId, ann, key).expect(201);
    await ageKeys(ttl + 60);

    // Ran again: this hold is already checked out, so the answer is now a 409, not a replay.
    const res = await checkout(app, holdId, ann, key).expect(409);
    expect(res.body.type).toBe('/problems/hold-already-checked-out');
  });

  it('the sweeper purges keys past retention and keeps recent ones', async () => {
    const { eventId, seatIds, users } = await setupEvent(app, db, 3);
    for (const [i, user] of users.entries()) {
      const holdId = await createHold(app, eventId, user, [seatIds[i] as string]);
      await checkout(app, holdId, user).expect(201);
      if (i === 1) await ageKeys(ttl + 60); // the first two are old, the third is recent
    }

    expect(await purgeExpiredIdempotencyKeys(db, { batchSize: 1, ttlSeconds: ttl })).toBe(2);
    const { rows } = await db.pool.query('SELECT count(*)::int AS n FROM idempotency_keys');
    expect(rows[0]).toEqual({ n: 1 });
  });
});

describe('Idempotency-Key on hold creation (FR-10b)', () => {
  it('a retried hold request with the same key returns the same hold', async () => {
    const { eventId, seatIds, ann } = await setup();
    const key = randomUUID();
    const seats = [seatIds[0], seatIds[1]] as string[];

    const first = await holdWithKey(eventId, ann, seats, key).expect(201);
    const retry = await holdWithKey(eventId, ann, seats, key).expect(201);

    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.hold.id).toBe(first.body.hold.id);
    // Without the key, the same retry is the FR-8 conflict.
    await holdWithKey(eventId, ann, seats).expect(409);
  });

  it('the same key with different seats is 422', async () => {
    const { eventId, seatIds, ann } = await setup();
    const key = randomUUID();
    await holdWithKey(eventId, ann, [seatIds[0] as string], key).expect(201);
    await holdWithKey(eventId, ann, [seatIds[1] as string], key).expect(422);
  });

  it('the key is optional on hold creation', async () => {
    const { eventId, seatIds, ann } = await setup();
    await holdWithKey(eventId, ann, [seatIds[0] as string]).expect(201);
    await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth(ann.token, bearer)
      .set('Idempotency-Key', 'not-a-uuid')
      .send({ seatIds: [seatIds[1]] })
      .expect(400);
  });
});
