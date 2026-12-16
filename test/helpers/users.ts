import { loadConfig } from '../../src/config/env.js';
import type { Database } from '../../src/db/client.js';
import { createTokenService } from '../../src/modules/auth/tokens.js';

export interface TestUser {
  userId: string;
  token: string;
}

/**
 * Creates many customers in one INSERT and issues each a real access token. Skips argon2 (the
 * password hash is a placeholder that can never verify), so 50 users cost milliseconds instead of
 * seconds. Only for tests that need many distinct callers, e.g. races.
 */
export async function createUsersFast(db: Database, count: number): Promise<TestUser[]> {
  const tokens = createTokenService(loadConfig());
  const { rows } = await db.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash)
     SELECT 'fast-' || gen_random_uuid() || '@example.com', 'not-a-real-hash'
       FROM generate_series(1, $1)
     RETURNING id`,
    [count],
  );
  return Promise.all(
    rows.map(async ({ id }) => ({
      userId: id,
      token: (await tokens.issue({ userId: id, role: 'customer' })).accessToken,
    })),
  );
}
