import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config/env.js';
import { buildPaymentsTestApp, buildTestApp, TEST_PASSWORD, uniqueEmail } from '../helpers/app.js';
import { setupEvent } from '../helpers/checkout.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import type { TestUser } from '../helpers/users.js';

const db = createTestDatabase();
// Set-up (organizers, events, users) goes through an app WITHOUT limits, so only the requests
// under test spend tokens.
const setupApp = buildTestApp(db);
const bearer = { type: 'bearer' } as const;

const SMALL: Partial<Config> = {
  RATE_LIMITS_ENABLED: true,
  RATE_LIMIT_LOGIN_PER_MIN: 3,
  RATE_LIMIT_AUTH_IP_PER_MIN: 6,
  RATE_LIMIT_HOLDS_USER_PER_MIN: 2,
  RATE_LIMIT_HOLDS_IP_PER_MIN: 4,
  RATE_LIMIT_CHECKOUT_USER_PER_MIN: 2,
};
/** A fresh app (fresh buckets) with small limits. */
const limited = (config: Partial<Config> = {}) =>
  buildPaymentsTestApp(db, { config: { ...SMALL, ...config } });

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

const login = (app: Parameters<typeof request>[0], email: string, ip?: string) => {
  const req = request(app).post('/v1/auth/login');
  if (ip) void req.set('X-Forwarded-For', ip);
  return req.send({ email, password: 'wrong password, long enough' });
};

describe('login: per IP + email', () => {
  it('refuses the 4th attempt on one account with 429, Retry-After and Problem Details', async () => {
    const { app, metrics } = limited();
    const email = uniqueEmail();
    for (let i = 0; i < 3; i++) await login(app, email).expect(401);

    const res = await login(app, email).expect(429);
    expect(res.body).toMatchObject({
      type: '/problems/rate-limited',
      status: 429,
      policy: 'login',
    });
    expect(res.headers['retry-after']).toBe('20'); // 3 per minute: one token every 20 s
    expect(res.headers['ratelimit-limit']).toBe('3');
    expect(res.headers['ratelimit-remaining']).toBe('0');
    const { values } = await metrics.rateLimited.get();
    expect(values.find((v) => v.labels.policy === 'login')?.value).toBe(1);
  });

  it('a different account from the same IP still has its own login budget', async () => {
    const { app } = limited();
    const ann = uniqueEmail();
    for (let i = 0; i < 3; i++) await login(app, ann).expect(401);
    await login(app, ann).expect(429);
    await login(app, uniqueEmail()).expect(401); // not 429
  });

  it('a correct password is limited too: the limiter runs before credentials are checked', async () => {
    const { app } = limited();
    const email = uniqueEmail();
    await request(setupApp)
      .post('/v1/auth/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);
    for (let i = 0; i < 3; i++) await login(app, email).expect(401);
    await request(app).post('/v1/auth/login').send({ email, password: TEST_PASSWORD }).expect(429);
  });
});

describe('login lockout cannot be used against someone else', () => {
  it("an attacker exhausting a victim's login budget does not lock the victim out", async () => {
    const { app } = limited({ TRUST_PROXY_HOPS: 1 });
    const email = uniqueEmail();
    await request(setupApp)
      .post('/v1/auth/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);
    for (let i = 0; i < 3; i++) await login(app, email, '198.51.100.66').expect(401);
    await login(app, email, '198.51.100.66').expect(429); // the attacker is stopped...
    await request(app) // ...and the owner, from their own IP, still gets in
      .post('/v1/auth/login')
      .set('X-Forwarded-For', '203.0.113.7')
      .send({ email, password: TEST_PASSWORD })
      .expect(200);
  });
});

describe('register + login: per IP', () => {
  it('one IP cycling through many emails is stopped after 6 auth requests', async () => {
    const { app } = limited();
    for (let i = 0; i < 6; i++) await login(app, uniqueEmail()).expect(401);
    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD })
      .expect(429);
    expect(res.body.policy).toBe('auth-ip');
  });
});

describe('client IP and X-Forwarded-For (TRUST_PROXY_HOPS)', () => {
  it('ignores X-Forwarded-For by default: a client cannot pick a new IP per request', async () => {
    const { app } = limited();
    for (let i = 0; i < 6; i++)
      await login(app, uniqueEmail(), `203.0.113.${String(i)}`).expect(401);
    const res = await login(app, uniqueEmail(), '203.0.113.99').expect(429);
    expect(res.body.policy).toBe('auth-ip');
  });

  it('with one trusted proxy, the forwarded client IP is the key', async () => {
    const { app } = limited({ TRUST_PROXY_HOPS: 1 });
    for (let i = 0; i < 6; i++) await login(app, uniqueEmail(), '203.0.113.1').expect(401);
    await login(app, uniqueEmail(), '203.0.113.1').expect(429);
    await login(app, uniqueEmail(), '203.0.113.2').expect(401); // a different client
  });
});

describe('holds and checkout', () => {
  it('limits hold attempts per user (whatever their outcome), then per IP', async () => {
    const { eventId, seatIds, users } = await setupEvent(setupApp, db, 3);
    const [ann, ben, cat] = users as [TestUser, TestUser, TestUser];
    const { app } = limited();
    const hold = (user: TestUser, seat: string) =>
      request(app)
        .post(`/v1/events/${eventId}/holds`)
        .auth(user.token, bearer)
        .send({ seatIds: [seat] });

    await hold(ann, seatIds[0] as string).expect(201);
    await hold(ann, seatIds[1] as string).expect(409); // already has a hold: still an attempt
    expect((await hold(ann, seatIds[2] as string).expect(429)).body.policy).toBe('holds-user');

    await hold(ben, seatIds[0] as string).expect(409); // 4th request from this IP
    expect((await hold(cat, seatIds[3] as string).expect(429)).body.policy).toBe('holds-ip');
  });

  it('limits checkout per user', async () => {
    const { eventId, seatIds, users } = await setupEvent(setupApp, db, 1);
    const [ann] = users as [TestUser];
    const held = await request(setupApp)
      .post(`/v1/events/${eventId}/holds`)
      .auth(ann.token, bearer)
      .send({ seatIds: [seatIds[0]] })
      .expect(201);
    const { app, payments } = limited();
    const checkout = (key: string) =>
      request(app)
        .post(`/v1/holds/${held.body.hold.id as string}/checkout`)
        .auth(ann.token, bearer)
        .set('Idempotency-Key', key)
        .send({ paymentToken: 'sim_ok' });

    const key = randomUUID();
    await checkout(key).expect(201);
    await checkout(key).expect(201); // the idempotent retry also counts
    expect((await checkout(key).expect(429)).body.policy).toBe('checkout-user');
    await payments.drain();
  });

  it('shows the tightest remaining budget on allowed responses', async () => {
    const { eventId, seatIds, users } = await setupEvent(setupApp, db, 1);
    const { app } = limited();
    const res = await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth((users[0] as TestUser).token, bearer)
      .send({ seatIds: [seatIds[0]] })
      .expect(201);
    // holds-ip has 4 (3 left), holds-user has 2 (1 left): the header shows the tighter one.
    expect(res.headers['ratelimit-limit']).toBe('2');
    expect(res.headers['ratelimit-remaining']).toBe('1');
  });
});

describe('RATE_LIMITS_ENABLED=false', () => {
  it('turns every limit off', async () => {
    const { app } = limited({ RATE_LIMITS_ENABLED: false });
    const email = uniqueEmail();
    for (let i = 0; i < 10; i++) await login(app, email).expect(401);
  });
});
