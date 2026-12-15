import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, registerAndLogin, TEST_PASSWORD, uniqueEmail } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';

function withoutRequestId(body: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'requestId'));
}

const db = createTestDatabase();
const app = buildTestApp(db);

beforeEach(async () => {
  await resetDatabase(db);
});
afterAll(async () => {
  await db.close();
});

describe('POST /v1/auth/register', () => {
  it('creates a customer by default and never returns the password hash', async () => {
    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: '  Ann@Example.COM ', password: TEST_PASSWORD })
      .expect(201);

    expect(res.body.user).toEqual({
      id: expect.any(String),
      email: 'ann@example.com', // trimmed and lower-cased
      role: 'customer',
      createdAt: expect.any(String),
    });
    expect(JSON.stringify(res.body)).not.toMatch(/argon2|password/i);

    const { rows } = await db.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM users WHERE email = $1',
      ['ann@example.com'],
    );
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$/);
  });

  it('lets someone sign up as an organizer', async () => {
    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD, role: 'organizer' })
      .expect(201);
    expect(res.body.user.role).toBe('organizer');
  });

  it('never lets someone sign up as an admin', async () => {
    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: uniqueEmail(), password: TEST_PASSWORD, role: 'admin' })
      .expect(400);
    expect(res.body.errors).toEqual([expect.objectContaining({ path: 'role' })]);
  });

  it.each([
    ['an invalid email', { email: 'not-an-email', password: TEST_PASSWORD }, 'email'],
    ['a short password', { email: 'a@example.com', password: 'short' }, 'password'],
    ['a missing password', { email: 'a@example.com' }, 'password'],
  ])('rejects %s with a 400 naming the field', async (_label, body, field) => {
    const res = await request(app).post('/v1/auth/register').send(body).expect(400);
    expect(res.body.type).toBe('/problems/validation-error');
    expect(res.body.errors).toEqual([expect.objectContaining({ path: field })]);
  });

  it('rejects a duplicate email regardless of letter case', async () => {
    await request(app)
      .post('/v1/auth/register')
      .send({ email: 'dup@example.com', password: TEST_PASSWORD })
      .expect(201);

    const res = await request(app)
      .post('/v1/auth/register')
      .send({ email: 'DUP@example.com', password: TEST_PASSWORD })
      .expect(409);
    expect(res.body.type).toBe('/problems/email-taken');
  });

  it('under concurrent sign-ups with the same email, exactly one succeeds', async () => {
    // All requests hash their password first, then race to INSERT. Only the database's unique
    // constraint can pick a single winner; a "check then insert" in code would let several in.
    const attempts = 10;
    const responses = await Promise.all(
      Array.from({ length: attempts }, () =>
        request(app)
          .post('/v1/auth/register')
          .send({ email: 'race@example.com', password: TEST_PASSWORD }),
      ),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses).toEqual([201, ...Array<number>(attempts - 1).fill(409)]);

    const { rows } = await db.pool.query('SELECT 1 FROM users WHERE email = $1', [
      'race@example.com',
    ]);
    expect(rows).toHaveLength(1);
  });

  it('the database itself rejects a non-normalised email (check constraint)', async () => {
    await expect(
      db.pool.query(`INSERT INTO users (email, password_hash) VALUES ('Mixed@Example.com', 'x')`),
    ).rejects.toThrow(/users_email_normalized/);
  });
});

describe('POST /v1/auth/login', () => {
  it('returns a bearer token that works on /v1/me', async () => {
    const email = uniqueEmail();
    await request(app).post('/v1/auth/register').send({ email, password: TEST_PASSWORD });

    const login = await request(app)
      .post('/v1/auth/login')
      .send({ email: email.toUpperCase(), password: TEST_PASSWORD }) // case-insensitive
      .expect(200);
    expect(login.body).toEqual({
      accessToken: expect.any(String),
      tokenType: 'Bearer',
      expiresIn: 3600,
    });

    const me = await request(app)
      .get('/v1/me')
      .auth(login.body.accessToken as string, { type: 'bearer' })
      .expect(200);
    expect(me.body.user.email).toBe(email);
  });

  it('gives the identical answer for a wrong password and an unknown email', async () => {
    const email = uniqueEmail();
    await request(app).post('/v1/auth/register').send({ email, password: TEST_PASSWORD });

    const wrongPassword = await request(app)
      .post('/v1/auth/login')
      .send({ email, password: 'not the right password' });
    const unknownEmail = await request(app)
      .post('/v1/auth/login')
      .send({ email: uniqueEmail('nobody'), password: TEST_PASSWORD });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    // Same body apart from the per-request ID: nothing reveals whether the account exists.
    const wrongBody = withoutRequestId(wrongPassword.body);
    const unknownBody = withoutRequestId(unknownEmail.body);
    expect(wrongBody).toEqual(unknownBody);
    expect(wrongBody).toMatchObject({ type: '/problems/invalid-credentials' });
  });
});

describe('GET /v1/me', () => {
  it('requires a token: 401 with WWW-Authenticate: Bearer', async () => {
    const res = await request(app).get('/v1/me').expect(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });

  it.each([
    ['a malformed header', 'Token abc'],
    ['an invalid token', 'Bearer not.a.jwt'],
    ['extra parts', 'Bearer a b'],
  ])('rejects %s with invalid_token', async (_label, header) => {
    const res = await request(app).get('/v1/me').set('Authorization', header).expect(401);
    expect(res.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
  });

  it('rejects a valid token whose account has since been deleted', async () => {
    const { token, userId } = await registerAndLogin(app);
    await db.pool.query('DELETE FROM users WHERE id = $1', [userId]);

    await request(app).get('/v1/me').auth(token, { type: 'bearer' }).expect(401);
  });
});
