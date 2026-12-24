# SeatLock

An event ticketing API whose core guarantee is that **a seat is never sold twice and never held by two people at once**, even when hundreds of requests for the same seat arrive at the same moment, are retried, or meet failing payments.

> **Status:** All MVP phases (0–9) complete: seat holds under concurrency, expiry, idempotent checkout, simulated payments with reconciliation, observability and load testing, rate limits, and a tested API contract. See [progress](docs/progress/PROGRESS.md) and its known limitations.

## Verify it yourself

You need Docker with Compose and Node.js 24+. About five minutes, most of it the tests:

```sh
git clone https://github.com/prajunbudathoki/seatlock.git && cd seatlock
npm ci
docker compose up -d db      # Postgres, with the seatlock_test database
npm run proof
```

`npm run proof` runs the tests behind each success criterion in the [PRD](docs/PRD.md#11-success-criteria-and-how-each-is-proven) against the real database, with race tests repeated 100 times, and prints a scoreboard:

```
✅ §11 #1    Two users cannot hold the same seat
✅ §11 #2    Multi-seat holds never deadlock or partially succeed
✅ §11 #3    Expired holds release their seats, with no cleanup job
✅ §11 #4    Repeated checkouts create one order and one payment
✅ §11 #5    Failed payments never confirm bookings
✅ §11 #6    Late or unknown payments end consistently; no money kept without a seat
✅ §11 #7    Duplicate webhooks are harmless
✅ ADR-016   Abuse is limited without locking victims out
✅ API docs  The OpenAPI document matches the running API

All guarantees hold. 82 tests in 128 s.
```

It takes about two minutes on a 4-core laptop; `RACE_RUNS=20 npm run proof` takes about one. `PROOF_VERBOSE=1` lists the tests behind each line. Break something (remove the `.for('update')` in [claim-seats.ts](src/modules/holds/claim-seats.ts)) and four lines turn red.

## See it in a browser

```sh
docker compose up --build -d       # Postgres + migrations + API on localhost:3000
```

- **Race demo: http://localhost:3000/demo/**
  1. Create a demo event and click a seat (or several).
  2. Choose up to 100 contenders and press **Race!**.
  3. The API launches every hold attempt at the same moment. Exactly one wins, and a timeline shows the attempts really overlapped. Remove the `.for('update')` in [claim-seats.ts](src/modules/holds/claim-seats.ts), rebuild, and watch several "winners" appear.

  The demo is on only in this local stack (`DEMO_ENABLED`, [ADR-018](docs/decisions/018-docs-page-and-race-demo.md)).
- **API docs: http://localhost:3000/docs/** shows Swagger UI on the live [OpenAPI 3.1 document](http://localhost:3000/openapi.json), which is generated from the same Zod schemas that validate requests.
  1. Register with `POST /v1/auth/register` and log in with `POST /v1/auth/login`.
  2. Press **Authorize** and paste the access token.
  3. Call any endpoint from the page.
- **Live metrics:** with `--profile observability`, Grafana at http://localhost:3001 and Prometheus at http://localhost:9090 (see [performance testing](docs/performance/README.md)).

Stop everything with `docker compose down`. Your data stays in the Docker volume.

## How it works

- **Seats** are claimed with `SELECT … FOR UPDATE` in seat-id order inside one transaction: of any number of simultaneous requests for a seat, one wins, and multi-seat requests never deadlock ([ADR-002](docs/decisions/002-seat-locking-strategy.md)).
- **Holds expire by the database clock**, at read time. A background sweeper only tidies rows; correctness never waits for it ([ADR-003](docs/decisions/003-database-clock.md), [ADR-004](docs/decisions/004-expiry-cleanup-job.md)).
- **Checkout is idempotent**: the key and the order are written in the same transaction, with `UNIQUE(hold_id)` as a backstop ([ADR-012](docs/decisions/012-idempotency-and-checkout.md)).
- **Payments are uncertain**, so a timeout becomes `unknown`, not `failed`. A leased reconciler asks the gateway, and every outcome goes through one guarded function, so duplicate and out-of-order webhooks are harmless ([ADR-013](docs/decisions/013-payments-gateway-and-webhooks.md), [ADR-014](docs/decisions/014-payment-reconciliation.md)).
- **Everything else is allowed to fail.** The seat-map cache, rate limits, jobs and the gateway can all misbehave without a double booking. Every way it can go wrong, with the test that proves it: [failure modes](docs/architecture/failure-modes.md).

## Documentation

- [Product requirements](docs/PRD.md): domain model, state machines, rules, success criteria
- [Architecture overview](docs/architecture/README.md) · [Failure modes](docs/architecture/failure-modes.md)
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

## API

The full contract, with request and response schemas and every error, is served at `GET /openapi.json`. In short:

| Method | Path | Auth | |
|---|---|---|---|
| GET | `/health` | none | Liveness and database check |
| GET | `/openapi.json` | none | The OpenAPI 3.1 document |
| GET | `/docs/` | none | Interactive API docs (Swagger UI) |
| GET, POST | `/demo/`, `/v1/demo/*` | none | Race demo, only when `DEMO_ENABLED` (local stack) |
| POST | `/v1/auth/register` | none | `{ email, password, role? }`, role is `customer` (default) or `organizer` |
| POST | `/v1/auth/login` | none | Returns `{ accessToken, tokenType, expiresIn }` |
| GET | `/v1/me` | Bearer | The current user |
| POST, GET | `/v1/venues` | organizer | Create a venue (`sections → rows → seats`); list yours |
| GET | `/v1/venues/:id` | organizer | One of your venues, with its layout |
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
npm run proof                                                # the guarantees, as a scoreboard
npm test                                                     # everything (about 2 minutes)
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
| `npm run proof` | Run the tests behind each PRD success criterion and print a scoreboard |
| `npm run lint` / `typecheck` / `format` | Code quality checks |
| `npm run build` / `start` | Compile to `dist/` and run it |
| `npm run db:generate` | Create a migration from schema changes in `src/db/schema` |
| `npm run db:migrate` | Apply pending migrations to the database in `.env` |
| `npm run admin:promote -- <email>` | Make an existing user an admin (database in `.env`); they must log in again |
| `npm run check:invariants` | Check the database in `.env` for double-booking (read-only) |
| `npm run bench:holds` | Benchmark seat-claim strategies (uses the test database) |
| `npm run load:seed` / `load/run.sh` | Load-test seed and runner (k6 in Docker, see [docs/performance](docs/performance/README.md)) |
