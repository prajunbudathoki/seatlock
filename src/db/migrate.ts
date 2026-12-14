/**
 * CLI entry point: `npm run db:migrate` locally, `node dist/db/migrate.js` in Docker.
 * Kept separate from the server so migrations run once, as their own step, before any
 * app instance starts, instead of every instance racing to migrate on boot.
 */
import { z } from 'zod';
import { runMigrations } from './migrator.js';

const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ }).parse(process.env.DATABASE_URL);

try {
  await runMigrations(databaseUrl);
  console.log('Migrations applied.');
} catch (err) {
  console.error('Migration failed:', err);
  process.exitCode = 1;
}
