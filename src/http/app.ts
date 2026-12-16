import express, { type Express } from 'express';
import type { Config } from '../config/env.js';
import type { Database } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { authRouter } from '../modules/auth/auth.routes.js';
import { createAuthService } from '../modules/auth/auth.service.js';
import { createTokenService } from '../modules/auth/tokens.js';
import { createEventsRepository } from '../modules/events/events.repository.js';
import { eventsRouter } from '../modules/events/events.routes.js';
import { createEventsService } from '../modules/events/events.service.js';
import { claimWithRowLocks, type SeatClaim } from '../modules/holds/claim-seats.js';
import { createHoldsRepository } from '../modules/holds/holds.repository.js';
import { holdsRouter } from '../modules/holds/holds.routes.js';
import { createHoldsService } from '../modules/holds/holds.service.js';
import { healthRouter } from '../modules/health/health.routes.js';
import { createUsersRepository } from '../modules/users/users.repository.js';
import { createVenuesRepository } from '../modules/venues/venues.repository.js';
import { venuesRouter } from '../modules/venues/venues.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestLogger } from './middleware/request-logger.js';

export type AppConfig = Pick<
  Config,
  | 'JWT_SECRET'
  | 'JWT_TTL_SECONDS'
  | 'JWT_ISSUER'
  | 'JWT_AUDIENCE'
  | 'HOLD_TTL_SECONDS'
  | 'MAX_SEATS_PER_HOLD'
>;

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  db: Database;
  /** How seats are claimed (ADR-002). Defaults to row locks; tests can swap in alternatives. */
  claimSeats?: SeatClaim;
}

/**
 * Builds the Express app from its dependencies but does not start listening.
 * Tests call this directly with a test database, so they exercise the real middleware stack.
 */
export function createApp({
  config,
  logger,
  db,
  claimSeats = claimWithRowLocks,
}: AppDependencies): Express {
  // Wire modules together. Each piece receives what it needs; nothing reaches for globals.
  const tokens = createTokenService(config);
  const users = createUsersRepository(db);
  const auth = createAuthService({ users, tokens });
  const venues = createVenuesRepository(db);
  const events = createEventsService({ events: createEventsRepository(db), venues });
  const holds = createHoldsService({
    db,
    holds: createHoldsRepository(db),
    claimSeats,
    config,
    logger,
  });

  const app = express();
  app.disable('x-powered-by');

  // Order matters: request ID and logging first, so everything after it can log with the ID.
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '100kb' }));

  // Operational endpoints live outside the versioned API.
  app.use(healthRouter(db));

  const v1 = express.Router();
  v1.use(authRouter({ auth, tokens, users }));
  v1.use(venuesRouter({ tokens, venues }));
  v1.use(eventsRouter({ tokens, events }));
  v1.use(holdsRouter({ tokens, holds, maxSeatsPerHold: config.MAX_SEATS_PER_HOLD }));
  app.use('/v1', v1);

  // Must come last: unmatched routes, then the single place errors become responses.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
