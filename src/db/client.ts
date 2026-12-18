import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import type { Config } from '../config/env.js';
import type { Logger } from '../lib/logger.js';
import * as schema from './schema/index.js';

/** The `tx` handle inside `db.orm.transaction(async (tx) => ...)`. */
export type Transaction = Parameters<
  Parameters<NodePgDatabase<typeof schema>['transaction']>[0]
>[0];

/** Something that can run queries: the pool-backed ORM, or an open transaction. */
export type Executor = Transaction | NodePgDatabase<typeof schema>;

export interface Database {
  /** Raw connection pool: used for health checks and shutdown. */
  pool: pg.Pool;
  /** Drizzle query builder over the same pool. */
  orm: NodePgDatabase<typeof schema>;
  close(): Promise<void>;
}

type DbConfig = Pick<Config, 'DATABASE_URL' | 'DB_POOL_MAX' | 'DB_CONNECTION_TIMEOUT_MS'>;

export function createDatabase(config: DbConfig, logger: Logger): Database {
  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DB_POOL_MAX,
    // Fail fast instead of queueing forever when the database is unreachable or the pool is exhausted.
    connectionTimeoutMillis: config.DB_CONNECTION_TIMEOUT_MS,
    idleTimeoutMillis: 30_000,
  });

  // An idle client can lose its connection (database restart, network blip). Without a listener,
  // pg emits an unhandled 'error' event and the whole process crashes.
  pool.on('error', (err) => {
    logger.error({ err }, 'idle database client error');
  });

  return {
    pool,
    orm: drizzle({ client: pool, schema }),
    close: () => pool.end(),
  };
}
