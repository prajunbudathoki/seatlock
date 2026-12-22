import type { Server } from 'node:http';
import { loadConfig } from './config/env.js';
import { createDatabase } from './db/client.js';
import { createAppWithServices } from './http/app.js';
import { createLogger } from './lib/logger.js';
import { collectProcessMetrics, startMetricsServer } from './lib/metrics.js';
import { startPeriodic } from './lib/periodic.js';
import { startExpirySweeper } from './modules/holds/expiry-sweeper.js';
import { SimulatedGateway, startWebhookDispatcher } from './modules/payments/simulated-gateway.js';

const config = loadConfig();
const logger = createLogger(config);
const db = createDatabase(config, logger);
// The only gateway today is the simulation (ADR-013). It delivers its webhooks to this same
// process over real HTTP, signed, so the whole webhook path runs as it would in production.
const gateway = new SimulatedGateway();
const { app, services } = createAppWithServices({ config, logger, db, gateway });

collectProcessMetrics(services.metrics);
const metricsServer =
  config.METRICS_PORT > 0
    ? startMetricsServer({
        metrics: services.metrics,
        port: config.METRICS_PORT,
        host: config.METRICS_HOST,
        logger,
      })
    : undefined;

const server: Server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'SeatLock API listening');
});

const dispatcher =
  config.WEBHOOK_DISPATCH_INTERVAL_MS > 0
    ? startWebhookDispatcher({
        gateway,
        url: `http://127.0.0.1:${String(config.PORT)}/v1/webhooks/payments`,
        secret: config.PAYMENT_WEBHOOK_SECRET,
        intervalMs: config.WEBHOOK_DISPATCH_INTERVAL_MS,
        logger,
      })
    : undefined;

// FR-21: resolves payments stuck without an outcome (ADR-014). Unlike the sweeper, this one is
// required: without it a lost webhook or a timeout leaves a payment unresolved.
const reconciler =
  config.RECONCILE_INTERVAL_MS > 0
    ? startPeriodic({
        name: 'payment-reconciler',
        intervalMs: config.RECONCILE_INTERVAL_MS,
        logger,
        run: async () => {
          await services.payments.reconcileDue();
        },
      })
    : undefined;

// Housekeeping only (ADR-004): EXPIRY_SWEEP_INTERVAL_MS=0 turns it off without affecting correctness.
const sweeper =
  config.EXPIRY_SWEEP_INTERVAL_MS > 0
    ? startExpirySweeper({
        db,
        logger,
        intervalMs: config.EXPIRY_SWEEP_INTERVAL_MS,
        batchSize: config.EXPIRY_SWEEP_BATCH_SIZE,
        idempotencyKeyTtlSeconds: config.IDEMPOTENCY_KEY_TTL_SECONDS,
      })
    : undefined;

/**
 * Graceful shutdown. On SIGTERM (Docker stop, deploys) or SIGINT (Ctrl+C):
 *   1. stop accepting new connections,
 *   2. let in-flight requests finish, so a reservation is not cut off mid-transaction,
 *   3. close the database pool,
 *   4. exit. If that takes too long, force exit.
 */
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');

  const forceExit = setTimeout(() => {
    logger.error('graceful shutdown timed out, forcing exit');
    process.exit(1);
  }, config.SHUTDOWN_TIMEOUT_MS);
  forceExit.unref();

  metricsServer?.close();
  server.close((serverErr) => {
    // Let a sweep in progress finish before closing the pool it is using.
    // In-flight charge submissions and deliveries finish first: stopping mid-call would leave a
    // payment 'initiated' for reconciliation to sort out.
    Promise.all([
      services.payments.drain(),
      dispatcher?.stop(),
      sweeper?.stop(),
      reconciler?.stop(),
    ])
      .then(() => db.close())
      .catch((dbErr: unknown) => {
        logger.error({ err: dbErr }, 'error stopping sweeper or closing database pool');
      })
      .finally(() => {
        if (serverErr) logger.error({ err: serverErr }, 'error closing HTTP server');
        logger.info('shutdown complete');
        process.exit(serverErr ? 1 : 0);
      });
  });
  // Idle keep-alive connections would otherwise hold server.close() open until they time out.
  server.closeIdleConnections();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
