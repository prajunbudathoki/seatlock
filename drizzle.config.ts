import { defineConfig } from 'drizzle-kit';

// Used only by `drizzle-kit generate`, which diffs src/db/schema against the previous
// migration snapshot and writes a new SQL file to drizzle/. Generated SQL is committed and
// reviewed like any other code. Never use `drizzle-kit push` against a shared database.
export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './drizzle',
  strict: true,
  verbose: true,
});
