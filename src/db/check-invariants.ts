/**
 * `npm run check:invariants`: checks the database in DATABASE_URL against SeatLock's core
 * guarantees (src/db/invariants.ts). Exits 1 if anything is violated. Read-only.
 */
import { loadConfig } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { createDatabase } from './client.js';
import { findInvariantViolations } from './invariants.js';

const config = loadConfig();
const db = createDatabase(config, createLogger({ ...config, LOG_LEVEL: 'silent' }));
try {
  const violations = await findInvariantViolations(db);
  if (violations.length === 0) {
    console.log('All invariants hold.');
  } else {
    console.error(`${violations.length} invariant violation(s):`);
    for (const v of violations) console.error(`  - ${v.invariant}:`, v.details);
    process.exitCode = 1;
  }
} finally {
  await db.close();
}
