import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type Express } from 'express';
import type { Config } from '../config/env.js';
import type { Database } from '../db/client.js';
import type { Logger } from '../lib/logger.js';
import {
  createMetrics,
  httpMetrics,
  recordRouteBase,
  registerDatabaseGauges,
  type Metrics,
} from '../lib/metrics.js';
import { adminRouter } from '../modules/admin/admin.routes.js';
import { authRouter } from '../modules/auth/auth.routes.js';
import { createDemoRepository } from '../modules/demo/demo.repository.js';
import { demoRouter } from '../modules/demo/demo.routes.js';
import { createDemoService } from '../modules/demo/demo.service.js';
import { createAuthService } from '../modules/auth/auth.service.js';
import { createTokenService } from '../modules/auth/tokens.js';
import { createEventsRepository } from '../modules/events/events.repository.js';
import { eventsRouter } from '../modules/events/events.routes.js';
import { createEventsService } from '../modules/events/events.service.js';
import { createSeatMapCache } from '../modules/events/seat-map-cache.js';
import { claimWithRowLocks, type SeatClaim } from '../modules/holds/claim-seats.js';
import { createHoldsRepository } from '../modules/holds/holds.repository.js';
import { holdsRouter } from '../modules/holds/holds.routes.js';
import { createHoldsService } from '../modules/holds/holds.service.js';
import { healthRouter } from '../modules/health/health.routes.js';
import { createOrdersRepository } from '../modules/orders/orders.repository.js';
import { ordersRouter } from '../modules/orders/orders.routes.js';
import { createOrdersService } from '../modules/orders/orders.service.js';
import type { PaymentGateway } from '../modules/payments/gateway.js';
import { createPaymentsRepository } from '../modules/payments/payments.repository.js';
import {
  createPaymentsService,
  type PaymentsService,
} from '../modules/payments/payments.service.js';
import { webhooksRouter } from '../modules/payments/webhooks.routes.js';
import { createUsersRepository } from '../modules/users/users.repository.js';
import { createVenuesRepository } from '../modules/venues/venues.repository.js';
import { venuesRouter } from '../modules/venues/venues.routes.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createRateLimits, type RateLimitConfig } from './middleware/rate-limit.js';
import { requestLogger } from './middleware/request-logger.js';
import { buildOpenApiDocument } from './openapi/document.js';

/** `public/` at the repository root: two levels up from both `src/http/` and `dist/http/`. */
const PUBLIC_DIR = fileURLToPath(new URL('../../public', import.meta.url));
/** Swagger UI's prebuilt files, served from the package rather than a CDN. */
const SWAGGER_UI_DIR = dirname(
  createRequire(import.meta.url).resolve('swagger-ui-dist/package.json'),
);

export type AppConfig = Pick<
  Config,
  | 'JWT_SECRET'
  | 'JWT_TTL_SECONDS'
  | 'JWT_ISSUER'
  | 'JWT_AUDIENCE'
  | 'HOLD_TTL_SECONDS'
  | 'MAX_SEATS_PER_HOLD'
  | 'PAYMENT_WINDOW_SECONDS'
  | 'IDEMPOTENCY_KEY_TTL_SECONDS'
  | 'PAYMENT_WEBHOOK_SECRET'
  | 'WEBHOOK_TOLERANCE_SECONDS'
  | 'GATEWAY_TIMEOUT_MS'
  | 'RECONCILE_AFTER_SECONDS'
  | 'RECONCILE_MAX_BACKOFF_SECONDS'
  | 'RECONCILE_BATCH_SIZE'
  | 'SEAT_MAP_CACHE_MS'
  | 'TRUST_PROXY_HOPS'
  | 'DEMO_ENABLED'
  | 'DB_POOL_MAX'
> &
  RateLimitConfig;

export interface AppDependencies {
  config: AppConfig;
  logger: Logger;
  db: Database;
  /** How seats are claimed (ADR-002). Defaults to row locks; tests can swap in alternatives. */
  claimSeats?: SeatClaim;
  /** The payment gateway (ADR-013). The process entry point and tests supply one. */
  gateway: PaymentGateway;
  /** Where metrics are recorded. Defaults to a fresh registry, so each app (and test) has its own. */
  metrics?: Metrics;
}

export interface AppServices {
  /** Background charge submissions: `drain()` waits for them (shutdown, tests). */
  payments: PaymentsService;
  metrics: Metrics;
}

/**
 * Builds the Express app from its dependencies but does not start listening.
 * Tests call this directly with a test database, so they exercise the real middleware stack.
 */
export function createApp(deps: AppDependencies): Express {
  return createAppWithServices(deps).app;
}

/** createApp, plus the services that outlive a request (background work to wait for). */
export function createAppWithServices({
  config,
  logger,
  db,
  claimSeats = claimWithRowLocks,
  gateway,
  metrics = createMetrics(),
}: AppDependencies): { app: Express; services: AppServices } {
  registerDatabaseGauges(metrics, db);
  // Wire modules together. Each piece receives what it needs; nothing reaches for globals.
  const tokens = createTokenService(config);
  const users = createUsersRepository(db);
  const auth = createAuthService({ users, tokens });
  const venues = createVenuesRepository(db);
  const events = createEventsService({
    events: createEventsRepository(db),
    venues,
    seatMapCache: createSeatMapCache({
      ttlMs: config.SEAT_MAP_CACHE_MS,
      onResult: (result) => {
        metrics.seatMapCache.inc({ result });
      },
    }),
  });
  const holdsRepository = createHoldsRepository(db);
  const holds = createHoldsService({
    db,
    holds: holdsRepository,
    claimSeats,
    config,
    logger,
    metrics,
  });
  const paymentsRepository = createPaymentsRepository(db, {
    reconcileAfterSeconds: config.RECONCILE_AFTER_SECONDS,
    maxBackoffSeconds: config.RECONCILE_MAX_BACKOFF_SECONDS,
  });
  const payments = createPaymentsService({
    db,
    payments: paymentsRepository,
    holds: holdsRepository,
    gateway,
    config,
    logger,
    metrics,
  });
  const orders = createOrdersService({
    db,
    holds: holdsRepository,
    orders: createOrdersRepository(db),
    payments: paymentsRepository,
    paymentsService: payments,
    config,
    logger,
    metrics,
  });

  const limits = createRateLimits(config, metrics);

  const app = express();
  app.disable('x-powered-by');
  // req.ip: the socket address, unless we run behind proxies we trust (ADR-016).
  app.set('trust proxy', config.TRUST_PROXY_HOPS);

  // Order matters: request ID and logging first, so everything after it can log with the ID.
  app.use(requestLogger(logger));
  app.use(httpMetrics(metrics));
  app.use('/v1', recordRouteBase);
  // Webhooks read their own raw body (the signature covers the exact bytes), so they come
  // before the JSON parser.
  app.use(
    '/v1',
    webhooksRouter({
      payments,
      secret: config.PAYMENT_WEBHOOK_SECRET,
      toleranceSeconds: config.WEBHOOK_TOLERANCE_SECONDS,
      logger,
    }),
  );
  app.use(express.json({ limit: '100kb' }));

  // Operational endpoints live outside the versioned API.
  app.use(healthRouter(db));
  // Built once: the document only depends on configuration.
  const openApi = buildOpenApiDocument({
    maxSeatsPerHold: config.MAX_SEATS_PER_HOLD,
    demo: config.DEMO_ENABLED,
  });
  app.get('/openapi.json', (_req, res) => {
    res.json(openApi);
  });

  // Static pages (ADR-018): interactive API docs always; the race demo only when enabled.
  app.use('/docs/assets', express.static(SWAGGER_UI_DIR, { index: false }));
  app.use('/docs', express.static(`${PUBLIC_DIR}/docs`));
  if (config.DEMO_ENABLED) app.use('/demo', express.static(`${PUBLIC_DIR}/demo`));

  const v1 = express.Router();
  v1.use(authRouter({ auth, tokens, users, limits }));
  v1.use(venuesRouter({ tokens, venues }));
  v1.use(eventsRouter({ tokens, events }));
  v1.use(holdsRouter({ tokens, holds, maxSeatsPerHold: config.MAX_SEATS_PER_HOLD, limits }));
  v1.use(ordersRouter({ tokens, orders, limits }));
  v1.use(adminRouter({ tokens, payments: paymentsRepository }));
  if (config.DEMO_ENABLED) {
    const demo = createDemoService({
      db,
      demo: createDemoRepository(db),
      venues,
      events,
      holds,
      poolSize: config.DB_POOL_MAX,
      logger,
    });
    v1.use(demoRouter({ demo, limits, maxSeatsPerHold: config.MAX_SEATS_PER_HOLD }));
  }
  app.use('/v1', v1);

  // Must come last: unmatched routes, then the single place errors become responses.
  app.use(notFoundHandler);
  app.use(errorHandler);

  return { app, services: { payments, metrics } };
}
