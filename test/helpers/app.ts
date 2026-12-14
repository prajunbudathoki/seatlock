import type { Express } from 'express';
import type { Database } from '../../src/db/client.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/lib/logger.js';

const silentLogger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });

/** The real application, wired to the given database, with logging silenced. */
export function buildTestApp(db: Database): Express {
  return createApp({ logger: silentLogger, db });
}

export { silentLogger };
