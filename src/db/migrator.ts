import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

/** Directory holding the generated SQL migrations, relative to the working directory. */
export const MIGRATIONS_FOLDER = 'drizzle';

/**
 * Applies every migration that has not been applied yet, in order.
 * Drizzle records applied migrations in the `drizzle.__drizzle_migrations` table,
 * so running this twice is safe.
 */
export async function runMigrations(databaseUrl: string): Promise<void> {
  // A dedicated single connection: migrations should not share the app's pool.
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.end();
  }
}
