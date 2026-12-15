import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { authenticate, requireRole } from '../../src/http/middleware/authenticate.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { requestLogger } from '../../src/http/middleware/request-logger.js';
import { createTokenService } from '../../src/modules/auth/tokens.js';
import { silentLogger } from '../helpers/app.js';

const tokens = createTokenService({
  JWT_SECRET: 'unit-test-secret-0123456789-0123456789',
  JWT_TTL_SECONDS: 3600,
  JWT_ISSUER: 'seatlock',
  JWT_AUDIENCE: 'seatlock-api',
});

// A stand-in for a future organizer-only endpoint (e.g. creating an event in Phase 3).
const app = express();
app.use(requestLogger(silentLogger));
app.post(
  '/organizer-only',
  authenticate(tokens),
  requireRole('organizer', 'admin'),
  (_req, res) => {
    res.json({ ok: true });
  },
);
app.use(errorHandler);

const userId = '7d3c1d8e-2f1a-4b6c-9e0d-1a2b3c4d5e6f';

describe('requireRole', () => {
  it('lets an allowed role through', async () => {
    const { accessToken } = await tokens.issue({ userId, role: 'organizer' });
    await request(app).post('/organizer-only').auth(accessToken, { type: 'bearer' }).expect(200);
  });

  it('answers 403 (not 401) for an authenticated user with the wrong role', async () => {
    const { accessToken } = await tokens.issue({ userId, role: 'customer' });
    const res = await request(app).post('/organizer-only').auth(accessToken, { type: 'bearer' });
    expect(res.status).toBe(403);
    expect(res.headers['www-authenticate']).toBeUndefined();
  });

  it('answers 401 when there is no token at all', async () => {
    const res = await request(app).post('/organizer-only');
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
  });
});
