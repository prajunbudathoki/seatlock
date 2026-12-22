import type { Express } from 'express';
import request from 'supertest';
import { loadConfig, type Config } from '../../src/config/env.js';
import type { Database } from '../../src/db/client.js';
import { createApp, createAppWithServices } from '../../src/http/app.js';
import { createLogger } from '../../src/lib/logger.js';
import type { SeatClaim } from '../../src/modules/holds/claim-seats.js';
import { SimulatedGateway } from '../../src/modules/payments/simulated-gateway.js';

const silentLogger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });

/** The real application, wired to the given database, with logging silenced. */
export function buildTestApp(db: Database, options: { claimSeats?: SeatClaim } = {}): Express {
  return createApp({
    config: loadConfig(),
    logger: silentLogger,
    db,
    gateway: new SimulatedGateway(),
    ...options,
  });
}

/**
 * The app plus its simulated gateway and payments service, for payment tests. `config` overrides
 * let tests shorten timeouts (e.g. GATEWAY_TIMEOUT_MS) instead of waiting seconds.
 */
export function buildPaymentsTestApp(
  db: Database,
  { config = {}, slowResponseMs }: { config?: Partial<Config>; slowResponseMs?: number } = {},
) {
  const gateway = new SimulatedGateway(slowResponseMs === undefined ? {} : { slowResponseMs });
  const { app, services } = createAppWithServices({
    config: { ...loadConfig(), ...config },
    logger: silentLogger,
    db,
    gateway,
  });
  return { app, gateway, payments: services.payments, metrics: services.metrics };
}

export { silentLogger };

/** A valid password for tests (meets the 15-character minimum). */
export const TEST_PASSWORD = 'correct horse battery staple';

let counter = 0;
/** A unique email per call, so tests never collide with each other. */
export function uniqueEmail(prefix = 'user'): string {
  counter += 1;
  return `${prefix}-${counter}-${Date.now()}@example.com`;
}

/** Registers a user through the real API and returns their access token. */
export async function registerAndLogin(
  app: Express,
  role: 'customer' | 'organizer' = 'customer',
): Promise<{ email: string; token: string; userId: string }> {
  const email = uniqueEmail(role);
  const registered = await request(app)
    .post('/v1/auth/register')
    .send({ email, password: TEST_PASSWORD, role })
    .expect(201);
  const login = await request(app)
    .post('/v1/auth/login')
    .send({ email, password: TEST_PASSWORD })
    .expect(200);
  return {
    email,
    token: login.body.accessToken as string,
    userId: registered.body.user.id as string,
  };
}
