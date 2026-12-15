import { readFileSync } from 'node:fs';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../../src/db/client.js';
import { buildTestApp, silentLogger } from '../helpers/app.js';
import { createTestDatabase } from '../helpers/database.js';

describe('GET /health', () => {
  const db = createTestDatabase();
  afterAll(async () => {
    await db.close();
  });

  it('reports healthy when the database answers', async () => {
    const res = await request(buildTestApp(db)).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'ok' } });
  });

  it('has applied every migration, including the baseline (database timezone = UTC)', async () => {
    // Check the database-level setting the migration writes, not the session value: the Postgres
    // image may already default to UTC, which would make a session check pass even without it.
    const { rows } = await db.pool.query<{ setconfig: string[] }>(
      `SELECT s.setconfig
         FROM pg_db_role_setting s
         JOIN pg_database d ON d.oid = s.setdatabase
        WHERE d.datname = current_database() AND s.setrole = 0`,
    );
    expect(rows[0]?.setconfig).toContain('TimeZone=UTC');

    // Every migration in the journal has been applied: no more, no fewer.
    const journal = JSON.parse(readFileSync('drizzle/meta/_journal.json', 'utf8')) as {
      entries: unknown[];
    };
    const applied = await db.pool.query('SELECT 1 FROM drizzle.__drizzle_migrations');
    expect(applied.rowCount).toBe(journal.entries.length);
  });

  it('reports 503 when the database is unreachable', async () => {
    // Nothing listens on port 1, so connecting fails immediately.
    const deadDb = createDatabase(
      {
        DATABASE_URL: 'postgres://seatlock:seatlock@127.0.0.1:1/seatlock_test',
        DB_POOL_MAX: 1,
        DB_CONNECTION_TIMEOUT_MS: 500,
      },
      silentLogger,
    );
    try {
      const res = await request(buildTestApp(deadDb)).get('/health');

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ status: 'unavailable', checks: { database: 'unreachable' } });
    } finally {
      await deadDb.close();
    }
  });
});
