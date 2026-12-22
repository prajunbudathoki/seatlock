/**
 * Runs after every load test (load/run.sh): a load test that double-books has failed, whatever its
 * latency. Checks the invariants, prints what the run did, and the most expensive queries from
 * pg_stat_statements. Writes them to docs/performance/results/<label>-db.json. Exits 1 if any
 * invariant is violated.
 *
 *   tsx load/after-run.ts <label>
 */
import { writeFileSync } from 'node:fs';
import { createDatabase } from '../src/db/client.js';
import { findInvariantViolations } from '../src/db/invariants.js';
import { createLogger } from '../src/lib/logger.js';

const label = process.argv[2] ?? 'unlabelled';
const DATABASE_URL =
  process.env.LOAD_DATABASE_URL ?? 'postgres://seatlock:seatlock@localhost:5434/seatlock_load';
const db = createDatabase(
  { DATABASE_URL, DB_POOL_MAX: 2, DB_CONNECTION_TIMEOUT_MS: 5000 },
  createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'development' }),
);

try {
  const tally = async (sql: string) => (await db.pool.query<Record<string, unknown>>(sql)).rows;
  const outcome = {
    seats: await tally(
      `SELECT CASE WHEN status = 'held' AND held_until <= now() THEN 'held (expired)' ELSE status::text END AS status,
              count(*)::int AS n FROM event_seats GROUP BY 1 ORDER BY 1`,
    ),
    holds: await tally(`SELECT status, count(*)::int AS n FROM holds GROUP BY 1 ORDER BY 1`),
    orders: await tally(`SELECT status, count(*)::int AS n FROM orders GROUP BY 1 ORDER BY 1`),
    payments: await tally(`SELECT status, count(*)::int AS n FROM payments GROUP BY 1 ORDER BY 1`),
    deadlocks: (
      await tally(
        `SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()`,
      )
    )[0],
  };

  // Top queries by total time spent in Postgres. ADR-008's first Redis condition asks whether
  // seat-map reads are a top contributor to database load: this is where that is answered.
  const topQueries = await tally(
    `SELECT calls::int,
            round(total_exec_time::numeric, 1)::float AS total_ms,
            round(mean_exec_time::numeric, 3)::float AS mean_ms,
            round((100 * total_exec_time / nullif(sum(total_exec_time) OVER (), 0))::numeric, 1)::float AS pct,
            rows::int,
            left(regexp_replace(query, '\\s+', ' ', 'g'), 160) AS query
       FROM pg_stat_statements
      WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      ORDER BY total_exec_time DESC
      LIMIT 12`,
  );

  // After the statistics, so its own queries are not in them.
  const violations = await findInvariantViolations(db);

  console.log(`\n== ${label}: database after the run ==`);
  for (const [name, rows] of Object.entries(outcome))
    console.log(name.padEnd(10), JSON.stringify(rows));
  console.log('\ntop queries by total time:');
  for (const q of topQueries as {
    calls: number;
    total_ms: number;
    mean_ms: number;
    pct: number;
    query: string;
  }[]) {
    console.log(
      `${String(q.pct).padStart(5)}%  ${String(q.calls).padStart(7)} calls  mean ${String(q.mean_ms).padStart(8)} ms  ${q.query}`,
    );
  }
  console.log(
    violations.length === 0
      ? '\nAll invariants hold.'
      : `\n${violations.length} INVARIANT VIOLATION(S): ${JSON.stringify(violations)}`,
  );

  writeFileSync(
    `docs/performance/results/${label}-db.json`,
    `${JSON.stringify({ label, loadAverageBefore: process.env.LOAD_AVG_BEFORE ?? null, violations, outcome, topQueries }, null, 2)}\n`,
  );
  if (violations.length > 0) process.exitCode = 1;
} finally {
  await db.close();
}
