import { runMigrations } from '../src/db/migrator.js';
import { assertTestDatabase } from './helpers/database.js';

/** Runs once before the whole test suite: bring the test database schema up to date. */
export default async function setup(): Promise<void> {
  const url = assertTestDatabase(process.env.DATABASE_URL);
  await runMigrations(url);
}
