import { loadConfig } from '../../src/config/env.js';
import { createDatabase, type Database } from '../../src/db/client.js';
import { createLogger } from '../../src/lib/logger.js';

/**
 * Guard rail: tests delete data. Refuse to run against any database whose name does not end
 * in "_test", so a misconfigured DATABASE_URL can never wipe development data.
 */
export function assertTestDatabase(url: string | undefined): string {
  if (!url) throw new Error('DATABASE_URL is not set for tests (see .env.test).');
  const name = new URL(url).pathname.slice(1);
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to run tests against database "${name}": name must end in "_test".`);
  }
  return url;
}

/** @param poolMax larger pools let concurrency tests run truly in parallel (default from .env.test: 5). */
export function createTestDatabase({ poolMax }: { poolMax?: number } = {}): Database {
  const config = loadConfig();
  assertTestDatabase(config.DATABASE_URL);
  return createDatabase(
    { ...config, ...(poolMax ? { DB_POOL_MAX: poolMax } : {}) },
    createLogger(config),
  );
}

/**
 * Empties every application table (keeps the schema and the migration history, which lives in
 * the separate "drizzle" schema). Call in beforeEach so every test starts from a known state.
 */
export async function resetDatabase(db: Database): Promise<void> {
  const { rows } = await db.pool.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`,
  );
  if (rows.length === 0) return;
  const tables = rows.map((r) => `"public"."${r.tablename}"`).join(', ');
  await db.pool.query(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}
