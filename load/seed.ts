/**
 * Prepares the load-test database: one published 5,000-seat event and N customers with valid
 * access tokens, written to load/.data/seed.json for the k6 scripts.
 *
 *   npm run load:seed                     (defaults match docker-compose.yml)
 *   LOAD_CUSTOMERS=6000 npm run load:seed
 *
 * Why a seed script instead of signing up inside the k6 test: registering hashes a password with
 * argon2 (deliberately slow, ADR-007). Doing that during the test would measure password hashing,
 * not seat claiming. Here users get a placeholder hash that can never verify (nobody can log in
 * as them), and tokens are minted with the API's own token service and secret.
 *
 * It WIPES the target database, so it refuses to run unless the database name ends in `_load`.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createDatabase } from '../src/db/client.js';
import { runMigrations } from '../src/db/migrator.js';
import { createLogger } from '../src/lib/logger.js';
import { createTokenService } from '../src/modules/auth/tokens.js';
import { createEventsRepository } from '../src/modules/events/events.repository.js';
import { expandLayout } from '../src/modules/venues/layout.js';
import { createVenuesRepository } from '../src/modules/venues/venues.repository.js';

const DATABASE_URL =
  process.env.LOAD_DATABASE_URL ?? 'postgres://seatlock:seatlock@localhost:5434/seatlock_load';
// The secret the API container verifies tokens with (docker-compose.yml, local only).
const JWT_SECRET = process.env.JWT_SECRET ?? 'local-docker-secret-not-for-real-use-0123456789';
const CUSTOMERS = Number(process.env.LOAD_CUSTOMERS ?? 5000);

const dbName = new URL(DATABASE_URL).pathname.slice(1);
if (!dbName.endsWith('_load')) {
  throw new Error(`refusing to wipe "${dbName}": the load database name must end in _load`);
}

const logger = createLogger({ LOG_LEVEL: 'warn', NODE_ENV: 'development' });

// Create the database if this volume predates docker/postgres/init/02-*.sql.
const admin = createDatabase(
  {
    DATABASE_URL: DATABASE_URL.replace(/\/[^/]+$/, '/postgres'),
    DB_POOL_MAX: 1,
    DB_CONNECTION_TIMEOUT_MS: 5000,
  },
  logger,
);
const exists = await admin.pool.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
if (exists.rowCount === 0) await admin.pool.query(`CREATE DATABASE ${dbName} OWNER seatlock`);
await admin.close();

await runMigrations(DATABASE_URL);
const db = createDatabase({ DATABASE_URL, DB_POOL_MAX: 4, DB_CONNECTION_TIMEOUT_MS: 5000 }, logger);
try {
  await db.pool.query(
    `TRUNCATE users, venues, venue_seats, events, price_tiers, event_seats, holds, hold_seats,
              orders, order_items, payments, payment_events, bookings, idempotency_keys CASCADE`,
  );
  // Per-query statistics for the report (needs shared_preload_libraries, see docker-compose.yml).
  await db.pool.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');

  const {
    rows: [organizer],
  } = await db.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash, role)
     VALUES ('load-organizer@example.com', 'not-a-real-hash', 'organizer') RETURNING id`,
  );
  if (!organizer) throw new Error('no organizer');

  // 5,000 seats: 1,000 on the Floor (the seats everyone wants), 2,000 Lower, 2,000 Upper.
  const rows = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({ label: `${prefix}${i + 1}`, seats: 50 }));
  const venue = await createVenuesRepository(db).create(
    organizer.id,
    'Load Test Arena',
    expandLayout([
      { name: 'Floor', rows: rows('F', 20) },
      { name: 'Lower', rows: rows('L', 40) },
      { name: 'Upper', rows: rows('U', 40) },
    ]),
  );
  const events = createEventsRepository(db);
  const eventId = await events.createDraft(
    organizer.id,
    {
      venueId: venue.id,
      name: 'Ticket Drop',
      startsAt: new Date(Date.now() + 30 * 86_400_000),
      timezone: 'UTC',
      priceTiers: [
        { name: 'Floor', priceCents: 15_000, sections: ['Floor'] },
        { name: 'Lower', priceCents: 9_000, sections: ['Lower'] },
        { name: 'Upper', priceCents: 5_000, sections: ['Upper'] },
      ],
    },
    new Map([
      ['Floor', 'Floor'],
      ['Lower', 'Lower'],
      ['Upper', 'Upper'],
    ]),
  );
  await events.publish(organizer.id, eventId);
  // Layout order: front rows first. The k6 scripts use the position to model "everyone wants
  // the front".
  const seatIds = (await events.seatMap(eventId)).map((s) => s.id);

  const { rows: users } = await db.pool.query<{ id: string }>(
    `INSERT INTO users (email, password_hash)
     SELECT 'load-' || g || '@example.com', 'not-a-real-hash' FROM generate_series(1, $1) g
     RETURNING id`,
    [CUSTOMERS],
  );
  const tokens = createTokenService({
    JWT_SECRET,
    JWT_TTL_SECONDS: 4 * 3600,
    JWT_ISSUER: 'seatlock',
    JWT_AUDIENCE: 'seatlock-api',
  });
  const customers = await Promise.all(
    users.map(async ({ id }) => (await tokens.issue({ userId: id, role: 'customer' })).accessToken),
  );

  // Fresh statistics for the run: planner stats first, then zero the counters the report reads
  // (per-query timings, and this database's deadlock count), so the seed itself is not in them.
  await db.pool.query('ANALYZE');
  await db.pool.query('SELECT pg_stat_statements_reset()');
  await db.pool.query('SELECT pg_stat_reset()');

  mkdirSync('load/.data', { recursive: true });
  writeFileSync('load/.data/seed.json', JSON.stringify({ eventId, seatIds, customers }));
  console.log(
    `Seeded ${dbName}: event ${eventId}, ${seatIds.length} seats, ${customers.length} customers → load/.data/seed.json`,
  );
} finally {
  await db.close();
}
