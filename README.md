# SeatLock

An event ticketing API whose core guarantee is that **a seat is never sold twice and never held by two people at once**, even when hundreds of requests for the same seat arrive at the same moment, are retried, or meet failing payments.

> **Status:** Phases 0–7 complete. Phase 8 (observability and load testing): metrics, k6 scenarios and a baseline merged; a measured seat-map cache and the Redis decision (ADR-015) in PR 8b. Phase 9 (showcase) in progress: rate limits and a minimal admin (PR 9a). Features arrive phase by phase. See [progress](docs/progress/PROGRESS.md).

## Documentation

- [Product requirements](docs/PRD.md): domain model, state machines, rules, success criteria
- [Architecture overview](docs/architecture/README.md)
- [Architecture decision records](docs/decisions/README.md)
- [Performance testing](docs/performance/README.md) · [Baseline report](docs/performance/baseline.md) · [Seat-map cache before/after](docs/performance/seat-map-cache.md)
- [Progress](docs/progress/PROGRESS.md) · [Learning log](docs/learning/LEARNING.md)

## Stack

TypeScript · Node.js 26 · Express 5 · PostgreSQL 18 · Drizzle · Zod · pino · Vitest · Docker · GitHub Actions

## Running it

Requirements: Docker with Compose. Node.js 24+ for local development.

**Whole stack in Docker** (Postgres, migrations, API on port 3000):

```sh
docker compose up --build
curl localhost:3000/health   # {"status":"ok","checks":{"database":"ok"}}
```

**Local development** (API on your machine, Postgres in Docker on port 5434):

```sh
cp .env.example .env
npm install
docker compose up -d db
npm run db:migrate
npm run dev
```

**Tests** run against a real Postgres (the `seatlock_test` database, created automatically by the `db` container):

```sh
docker compose up -d db
npm test
```

## API so far

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/health` | none | Liveness and database check |
| POST | `/v1/auth/register` | none | `{ email, password, role? }`, role is `customer` (default) or `organizer` |
| POST | `/v1/auth/login` | none | Returns `{ accessToken, tokenType, expiresIn }` |
| GET | `/v1/me` | Bearer | The current user |
| POST, GET | `/v1/venues`, `/v1/venues/:id` | organizer | Create and view your venues (`sections → rows → seats`) |
| POST | `/v1/events` | organizer | Create a draft event with price tiers per section |
| PATCH | `/v1/events/:id` | organizer (owner) | Edit a draft |
| POST | `/v1/events/:id/publish` | organizer (owner) | Publish (freezes the event) |
| GET | `/v1/me/events` | organizer | Your events, drafts included |
| GET | `/v1/events` | none | Upcoming published events (`?limit=&cursor=`) |
| GET | `/v1/events/:id`, `/v1/events/:id/seats` | optional | Event detail with seat counts; seat map with effective status |
| POST | `/v1/events/:id/holds` | Bearer | Hold 1–8 seats for 10 minutes, all or nothing (409 lists unavailable seats) |
| GET | `/v1/holds/:id` | Bearer (owner) | Your hold, with seats and total |
| DELETE | `/v1/holds/:id` | Bearer (owner) | Release your hold; seats are free immediately. Idempotent (204); 409 once checkout has started |
| POST | `/v1/holds/:id/checkout` | Bearer (owner), `Idempotency-Key` required | Body `{"paymentToken": "sim_ok"}`. Other simulated tokens: `sim_decline`, `sim_timeout` (charged, but the answer comes too late), `sim_timeout_decline`, `sim_no_webhook` (charged, webhook never sent; the reconciler finds it). Turns your hold into an order and starts the payment; seats are kept for the payment window (15 min). Poll the order for the outcome |
| POST | `/v1/webhooks/payments` | HMAC signature (`SeatLock-Signature`) | Payment outcomes from the (simulated) gateway |
| GET | `/v1/orders`, `/v1/orders/:id` | Bearer (owner, or admin for one order) | Your orders, with the prices you were charged |
| GET | `/v1/admin/payments` | Bearer (admin) | Payments without a final outcome, oldest first (`?status=initiated\|unknown\|refund_pending&limit=`) |

Login, registration, hold creation and checkout are rate-limited per IP and per user (429 with `Retry-After`; [ADR-016](docs/decisions/016-rate-limits-and-admin.md)). Admins are created by an operator, never through the API: `npm run admin:promote -- <email>`, then log in again.

`POST /v1/events/:id/holds` and checkout accept an `Idempotency-Key` header (a UUID). Send the same key when retrying and you get the original response back, marked `Idempotent-Replayed: true`, instead of a duplicate.

## Proof that seats are never double-booked

```sh
docker compose up -d db
npm test                                                     # includes the race tests below
RACE_RUNS=100 npx vitest run test/integration/holds-concurrency.test.ts
npm run bench:holds                                          # row locks vs conditional update
```

- **The broken version first:** `test/integration/holds-naive.test.ts` shows a plain check-then-write reservation letting 20 of 20 users "win" the same seat. It does that even inside a transaction.
- **The real version:** 50 users race for one seat, with exactly one winner, 100 runs in a row. Opposite-order multi-seat requests never deadlock and never partially succeed. An invariant checker (`npm run check:invariants`) confirms no seat is promised to two holds.
- **Expiry does not depend on a job:** with no sweeper running, an expired seat can be held by the next customer (`expiry-sweeper.test.ts`). The sweeper only tidies stored rows. It runs flat out against 50 grabbing customers with 0 deadlocks (`expiry-concurrency.test.ts`). Removing both its `ORDER BY` and `SKIP LOCKED` brings deadlocks back.
- **One hold, one order:** 20 simultaneous checkouts of one hold, with the same key or with 20 different keys, create exactly one order (`checkout-concurrency.test.ts`). With the hold guard and `UNIQUE(hold_id)` removed, 20 of 20 created an order.
- **Payments never leave money without a seat:** a late payment is honored only if its seats are still its own or free; otherwise the order is cancelled and refunded (`payments.test.ts`). A late payment racing another customer for the seat: exactly one gets it, every run, and the loser is refunded (`payments-concurrency.test.ts`). The same webhook 5 times changes state once.
- **Uncertainty is resolved, not guessed:** a gateway timeout leaves the payment `unknown` (never `failed`), and a background reconciler asks the gateway what happened. Timeouts, lost webhooks, crashes after commit, outages and failed refunds all settle (`reconciliation.test.ts`). In a 20-buyer scenario with webhooks dropped, duplicated and shuffled, every payment resolves, and the gateway's captured charges equal our succeeded payments. Treating a timeout as `failed` made 9 of 16 of those tests fail, and left the gateway holding money for an order we had failed.
- **Under load, too:** k6 ticket drops of up to 200 new customers per second (23,000 hold requests competing for the front rows of one 5,000-seat event) gave 0 deadlocks, 0 errors, and invariants held after every run. Overloaded runs got slow, never wrong ([baseline report](docs/performance/baseline.md)). A 1 s seat-map cache with single flight took the 5,000-seat map from 40 to 640 reads per second within NFR-4, measured A/B ([before/after](docs/performance/seat-map-cache.md), [ADR-015](docs/decisions/015-seat-map-cache-and-redis.md)).
- Why and how: [ADR-002](docs/decisions/002-seat-locking-strategy.md), [ADR-010](docs/decisions/010-seat-claim-strategy-comparison.md), [ADR-011](docs/decisions/011-lock-order-and-expiry-sweeper.md), [ADR-012](docs/decisions/012-idempotency-and-checkout.md), [ADR-013](docs/decisions/013-payments-gateway-and-webhooks.md), [ADR-014](docs/decisions/014-payment-reconciliation.md).

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Start the API with reload on change |
| `npm test` | Run all tests (migrates the test database first) |
| `npm run lint` / `typecheck` / `format` | Code quality checks |
| `npm run build` / `start` | Compile to `dist/` and run it |
| `npm run db:generate` | Create a migration from schema changes in `src/db/schema` |
| `npm run db:migrate` | Apply pending migrations to the database in `.env` |
| `npm run admin:promote -- <email>` | Make an existing user an admin (database in `.env`); they must log in again |
| `npm run check:invariants` | Check the database in `.env` for double-booking (read-only) |
| `npm run bench:holds` | Benchmark seat-claim strategies (uses the test database) |
| `npm run load:seed` / `load/run.sh` | Load-test seed and runner (k6 in Docker, see [docs/performance](docs/performance/README.md)) |
