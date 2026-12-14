import express, { type Express } from 'express';
import type { Database } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import { healthRouter } from '../modules/health/health.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { requestLogger } from './middleware/request-logger.js';

export interface AppDependencies {
  logger: Logger;
  db: Database;
}

/**
 * Builds the Express app from its dependencies but does not start listening.
 * Tests call this directly with a test database, so they exercise the real middleware stack.
 */
export function createApp({ logger, db }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  // Order matters: request ID and logging first, so everything after it can log with the ID.
  app.use(requestLogger(logger));
  app.use(express.json({ limit: '100kb' }));

  // Operational endpoints live outside the versioned API.
  app.use(healthRouter(db));

  // Feature routers are mounted here as they are built (Phase 2 onwards).
  const v1 = express.Router();
  app.use('/v1', v1);

  // Must come last: unmatched routes, then the single place errors become responses.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
