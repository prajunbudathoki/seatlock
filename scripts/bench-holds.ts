/**
 * Compares seat-claim strategies under contention (ADR-002 → ADR-010).
 *
 *   npm run bench:holds          (needs `docker compose up -d db`; uses the *_test database)
 *
 * Calls the hold service directly (no HTTP) so only the database strategy is measured.
 * Strategies alternate round by round so warm-up and caching do not favour either one.
 * Numbers are machine-specific: compare strategies with each other, not with other machines.
 */
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../src/config/env.js';
import { createDatabase } from '../src/db/client.js';
import { createLogger } from '../src/lib/logger.js';
import { createEventsRepository } from '../src/modules/events/events.repository.js';
import {
  claimWithConditionalUpdate,
  claimWithRowLocks,
  type SeatClaim,
} from '../src/modules/holds/claim-seats.js';
import { createHoldsRepository } from '../src/modules/holds/holds.repository.js';
import { createHoldsService } from '../src/modules/holds/holds.service.js';
import { expandLayout } from '../src/modules/venues/layout.js';
import { createVenuesRepository } from '../src/modules/venues/venues.repository.js';

process.loadEnvFile('.env.test');
const config = loadConfig();
if (!new URL(config.DATABASE_URL).pathname.endsWith('_test')) {
  throw new Error('bench must run against a *_test database');
}
const logger = createLogger({ LOG_LEVEL: 'silent', NODE_ENV: 'test' });
const db = createDatabase({ ...config, DB_POOL_MAX: 25 }, logger);

const USERS = 50;
const ROUNDS = Number(process.env.BENCH_ROUNDS ?? 30);

const strategies: Record<string, SeatClaim> = {
  'row locks': claimWithRowLocks,
  'conditional update': claimWithConditionalUpdate,
};

interface Scenario {
  name: string;
  /** Seat ids each user asks for in one round. */
  wants: (seatIds: string[]) => string[][];
}

const pick = (ids: string[], n: number) => [...ids].sort(() => Math.random() - 0.5).slice(0, n);

const scenarios: Scenario[] = [
  {
    name: 'hot seat: 50 users, same 1 seat',
    wants: (ids) => Array.from({ length: USERS }, () => [ids[0] ?? '']),
  },
  {
    name: 'crowd: 50 users, 2-4 of 20 seats',
    wants: (ids) =>
      Array.from({ length: USERS }, () =>
        pick(ids.slice(0, 20), 2 + Math.floor(Math.random() * 3)),
      ),
  },
  {
    name: 'spread: 50 users, 2 disjoint seats each',
    wants: (ids) =>
      Array.from({ length: USERS }, (_, i) => [ids[i * 2] ?? '', ids[i * 2 + 1] ?? '']),
  },
];

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? NaN;
}

async function main() {
  // ── Fixture: an organizer, a 200-seat published event, 50 customers ─────────
  await db.pool.query(
    'TRUNCATE users, venues, venue_seats, events, price_tiers, event_seats, holds, hold_seats CASCADE',
  );
  const {
    rows: [organizer],
  } = await db.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role) VALUES ('bench-org@example.com', 'x', 'organizer') RETURNING id`,
  );
  if (!organizer) throw new Error('no organizer');
  const venue = await createVenuesRepository(db).create(
    organizer.id,
    'Bench Hall',
    expandLayout([
      {
        name: 'Floor',
        rows: Array.from({ length: 4 }, (_, i) => ({ label: `R${i + 1}`, seats: 50 })),
      },
    ]),
  );
  const events = createEventsRepository(db);
  const eventId = await events.createDraft(
    organizer.id,
    {
      venueId: venue.id,
      name: 'Bench',
      startsAt: new Date(Date.now() + 86_400_000),
      timezone: 'UTC',
      priceTiers: [{ name: 'GA', priceCents: 1000, sections: ['Floor'] }],
    },
    new Map([['Floor', 'GA']]),
  );
  await events.publish(organizer.id, eventId);
  const seatIds = (await events.seatMap(eventId)).map((s) => s.id);
  const { rows: users } = await db.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash) SELECT 'bench-' || g || '@example.com', 'x' FROM generate_series(1, $1) g RETURNING id`,
    [USERS],
  );

  const services = Object.fromEntries(
    Object.entries(strategies).map(([name, claimSeats]) => [
      name,
      createHoldsService({ db, holds: createHoldsRepository(db), claimSeats, config, logger }),
    ]),
  );

  const reset = async () => {
    await db.pool.query(
      `UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE event_id = $1`,
      [eventId],
    );
    await db.pool.query('DELETE FROM hold_seats');
    await db.pool.query('DELETE FROM holds');
  };
  const deadlocks = async () =>
    Number(
      (
        await db.pool.query<{ d: string }>(
          `SELECT deadlocks AS d FROM pg_stat_database WHERE datname = current_database()`,
        )
      ).rows[0]?.d,
    );

  console.log(`\n${USERS} concurrent users, ${ROUNDS} rounds per scenario per strategy, pool 25\n`);
  console.log(
    'scenario                                  strategy             p50 ms  p95 ms  p99 ms  round ms  won/round  deadlocks',
  );

  for (const scenario of scenarios) {
    const latencies: Record<string, number[]> = {};
    const roundTimes: Record<string, number[]> = {};
    const wins: Record<string, number> = {};
    const deadlockCount: Record<string, number> = {};

    for (let round = 0; round <= ROUNDS; round++) {
      const order = round % 2 === 0 ? Object.keys(services) : Object.keys(services).reverse();
      for (const name of order) {
        const service = services[name];
        if (!service) continue;
        await reset();
        const wants = scenario.wants(seatIds);
        const before = await deadlocks();
        const start = performance.now();
        const results = await Promise.all(
          users.map(async (u, i) => {
            const t0 = performance.now();
            const ok = await service.create(u.id, eventId, wants[i] ?? []).then(
              () => true,
              () => false,
            );
            return { ok, ms: performance.now() - t0 };
          }),
        );
        const roundMs = performance.now() - start;
        if (round === 0) continue; // warm-up round, not measured
        (latencies[name] ??= []).push(...results.map((r) => r.ms));
        (roundTimes[name] ??= []).push(roundMs);
        wins[name] = (wins[name] ?? 0) + results.filter((r) => r.ok).length;
        deadlockCount[name] = (deadlockCount[name] ?? 0) + (await deadlocks()) - before;
      }
    }

    for (const name of Object.keys(services)) {
      const sorted = (latencies[name] ?? []).sort((a, b) => a - b);
      const rounds = (roundTimes[name] ?? []).sort((a, b) => a - b);
      console.log(
        `${scenario.name.padEnd(42)}${name.padEnd(21)}` +
          `${percentile(sorted, 50).toFixed(1).padStart(6)}  ${percentile(sorted, 95).toFixed(1).padStart(6)}  ` +
          `${percentile(sorted, 99).toFixed(1).padStart(6)}  ${percentile(rounds, 50).toFixed(1).padStart(8)}  ` +
          `${((wins[name] ?? 0) / ROUNDS).toFixed(1).padStart(9)}  ${String(deadlockCount[name] ?? 0).padStart(9)}`,
      );
    }
  }
  await db.close();
}

await main();
