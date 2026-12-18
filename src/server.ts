import type { Server } from 'node:http';
import { loadConfig } from './config/env.js';
import { createDatabase } from './db/client.js';
import { createApp } from './http/app.js';
import { createLogger } from './lib/logger.js';
import { startExpirySweeper } from './modules/holds/expiry-sweeper.js';

const config = loadConfig();
const logger = createLogger(config);
const db = createDatabase(config, logger);
const app = createApp({ config, logger, db });

const server: Server = app.listen(config.PORT, () => {
  logger.info({ port: config.PORT, env: config.NODE_ENV }, 'SeatLock API listening');
});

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

  server.close((serverErr) => {
    // Let a sweep in progress finish before closing the pool it is using.
    Promise.resolve(sweeper?.stop())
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
