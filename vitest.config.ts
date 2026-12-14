import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { defineConfig } from 'vitest/config';

// Load .env.test into the environment before anything else runs. Variables that are already set
// (for example by CI) win, so the environment can always override the file.
if (existsSync('.env.test')) {
  const fileEnv = parseEnv(readFileSync('.env.test', 'utf8'));
  for (const [key, value] of Object.entries(fileEnv)) {
    process.env[key] ??= value;
  }
}

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/global-setup.ts'],
    // Integration tests share one real database. Running test files in parallel would let one
    // file's cleanup wipe another file's data mid-test. Sequential is slower but deterministic;
    // revisit (e.g. one schema per worker) if the suite gets slow.
    fileParallelism: false,
    testTimeout: 10_000,
  },
});
