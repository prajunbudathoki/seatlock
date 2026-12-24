# Architecture Overview

Last updated: 2026-12-16 (end of Phase 4)

## Shape

A **modular monolith**: one deployable Node.js process, one PostgreSQL database, with code grouped by feature module. PostgreSQL is the single source of truth (ADR-008).

```
            ┌──────────────────── API process ────────────────────┐
HTTP ──────▶│ request logger → JSON parser → routes → 404 → errors │──▶ PostgreSQL
            │                                (modules/*)          │     (pg pool)
            └──────────────────────────────────────────────────────┘
```

## Source layout

```
src/
  server.ts              Process entry: config → logger → db → app → listen; graceful shutdown
  config/env.ts          Environment variables, validated with Zod at startup
  lib/logger.ts          pino logger (JSON in production, pretty in development)
  lib/periodic.ts        startPeriodic: one loop for every background job (no overlap, errors logged, stop() waits)
  lib/token-bucket.ts    In-process token-bucket limiter (ADR-016)
  lib/metrics.ts         Prometheus metrics (one registry per app), HTTP metrics middleware, /metrics server
  db/
    client.ts            pg connection pool + Drizzle instance; Transaction type
    errors.ts            Recognise Postgres errors (unique 23505, deadlock 40P01, serialization 40001, lock timeout 55P03)
    retry.ts             Re-run a whole transaction on deadlock / serialization failure, with jittered backoff
    invariants.ts        The core guarantees as queries that must return no rows (npm run check:invariants)
    schema/              Drizzle table definitions (source for generated migrations)
    migrator.ts          Applies pending migrations
    migrate.ts           CLI entry for migrations
  http/
    app.ts               createApp(deps): builds the Express app without listening
    errors.ts            AppError and the RFC 9457 problem format
    middleware/          Request ID + logging, error handler, 404 handler, authenticate/requireRole, rate limits
    openapi/             Response schemas, the list of operations, and the OpenAPI 3.1 builder (ADR-017)
  modules/
    health/              GET /health
    users/               users repository (the only code that touches the users table)
    auth/                password hashing, tokens, auth service, /v1/auth/* and /v1/me routes
    venues/              layout validation and expansion, venues repository and routes
    events/              event create/edit/publish, public listing (cursor), seat map
    seats/               effectiveSeatStatus: the single definition of seat availability
    holds/               seat claiming (row locks; conditional update as the measured alternative), holds API
    admin/               GET /v1/admin/payments (admins only)
    demo/                Race demo API, only when DEMO_ENABLED (ADR-018)
public/                  Static pages: docs/ (Swagger UI) and demo/ (race demo), plain HTML/CSS/JS
drizzle/                 Generated SQL migrations (committed, reviewed)
test/
  unit/                  No database needed
  integration/           Real HTTP stack against the real test database
  helpers/               Test app, test database, reset helpers
```

Each feature becomes a folder under `src/modules/`. The pattern, established by `auth/`:

| Layer | File | Responsibility |
|---|---|---|
| Routes | `*.routes.ts` | Parse input with Zod, call the service, shape the HTTP response. No business rules. |
| Schemas | `*.schemas.ts` | Zod request schemas, including normalisation (e.g. lower-casing emails). |
| Service | `*.service.ts` | Business rules. Translates domain errors into `AppError`s. |
| Repository | `*.repository.ts` | All SQL for one table/aggregate. Translates constraint violations into domain errors. |

Each is a factory (`createXService(deps)`) that receives its dependencies; `createApp` wires them together.

## Key mechanics

### Request lifecycle

1. **Request logger** (`pino-http`): assigns a request ID (reusing a safe `X-Request-Id` from the caller), returns it in the response header, and gives the request a child logger `req.log` that stamps the ID on every log line.
2. **HTTP metrics**: one latency observation per request, labelled with the route *template* (`/v1/holds/:id`), never the real path. `recordRouteBase` (mounted at `/v1`) remembers the mount prefix, because Express resets `req.baseUrl` when an error leaves a router.
3. **JSON body parser**: 100 kb limit. Malformed JSON becomes a `400 /problems/malformed-json`.
4. **Routes**: `/health` (unversioned, operational) and `/v1/*` (the API).
5. **404 handler**: unmatched routes become an `AppError(404)`.
6. **Error handler**: the *only* place errors become responses. `AppError` is shown to the client; `ZodError` becomes a 400 with per-field errors; anything else is treated as a bug, logged with its stack, and returned as a generic 500 with no internal details. Every error response includes `requestId`.

Express 5 forwards errors thrown in `async` handlers to the error handler automatically.

### Dependency wiring

`createApp({ logger, db })` receives its dependencies instead of importing global singletons. `server.ts` passes real ones; tests pass a test database and a silent logger. This is all the "dependency injection" we need. No framework.

### Database access

- A single `pg.Pool` per process. `connectionTimeoutMillis` makes requests fail fast when the database is down or the pool is exhausted, instead of hanging.
- The pool has an `'error'` listener. Without it, a dropped idle connection would crash the process.

### Migrations

- Schema is defined in `src/db/schema`. `drizzle-kit generate` writes SQL into `drizzle/`, which is committed and reviewed.
- Migrations run as **their own step** (`migrate` service in Compose, `npm run db:migrate` locally), before the API starts, never inside the API on boot. With several API instances, boot-time migrations would race each other.
- Migrations are idempotent. Applied migrations are tracked in `drizzle.__drizzle_migrations`.

### Authentication and authorization (ADR-007)

- **Register:** validate and normalise the body → hash the password (argon2id) → `INSERT`. Duplicate emails are rejected by the `users_email_unique` constraint, not by a prior lookup. A test proves that 10 concurrent sign-ups with one email produce exactly one account, and that the same test fails when the constraint is removed.
- **Login:** look up by email → verify the hash (or a dummy hash when the email is unknown, so timing does not reveal which emails exist) → issue a JWT.
- **Tokens:** HS256 via `jose`, with `sub` (user ID), `role`, `iss`, `aud`, `iat`, `exp`. Verification pins the algorithm (blocking `alg: none` and algorithm-confusion forgeries) and checks issuer, audience, and expiry. The payload is readable by anyone; only its integrity is protected.
- **`authenticate`** middleware: verifies `Authorization: Bearer <token>` and sets `req.auth = { userId, role }`. Failures are 401 with `WWW-Authenticate` (RFC 6750).
- **`requireRole(...)`**: 403 if the caller's role is not allowed. **Ownership** checks (is this *your* event?) belong in services, starting in Phase 3. A role check alone is never enough for a specific resource.
- **Clock note:** token expiry is checked with the API server's clock, not the database's (ADR-003 covers booking rules). Acceptable: we issue and verify our own tokens, and a few seconds of skew is irrelevant to a one-hour token.

### Venues, events, and seats (Phase 3)

```
venues ─┬─< venue_seats            (physical layout, no availability)
        └─< events ─┬─< price_tiers
                    └─< event_seats  (copied labels + status/hold_id/held_until)
```

- **Event creation is one transaction:** insert the event, insert its tiers, then copy every venue seat with a single `INSERT … SELECT` joined to `unnest(sections[], tier_ids[])` to attach tiers. Thousands of rows never travel through Node.
- **Bulk inserts use array parameters + `unnest`**, so a statement has a fixed number of parameters whatever its size (Postgres allows at most 65,535). In Drizzle the array must be wrapped in `sql.param(...)`; a bare array is spread into `($1, $2, …)`.
- **Ownership lives in the `WHERE` clause** (ADR-009), backed by composite foreign keys: `events(venue_id, organizer_id) → venues(id, organizer_id)` and `event_seats(event_id, price_tier_id) → price_tiers(event_id, id)`.
- **Edit and publish are conditional updates**: `UPDATE … WHERE id AND organizer_id AND status = 'draft' [AND starts_at > now()]`. Under concurrency, Postgres makes the second updater wait for the first, then re-checks the `WHERE` against the new row version, so only one publish wins. This is the same "check and write in one statement" idea that Phase 4 compares with row locks.
- **Effective seat status** is one SQL expression (`src/modules/seats/effective-status.ts`) used by every read: a `held` seat whose `held_until <= now()` reads as `available`.
- **Public listing** uses keyset pagination on `(starts_at, id)`, served by the partial index `events_published_listing_idx`.
- **Optional authentication** (`optionalAuthenticate`) on public reads lets an organizer see their own drafts. A token that is present but invalid is still a 401.

**Drizzle pitfall (found by a test):** in single-table selects, Drizzle writes columns **without the table name**. A correlated subquery like `(SELECT count(*) FROM venue_seats WHERE venue_id = ${venues.id})` renders as `WHERE "venue_id" = "id"`, and `"id"` silently resolves to `venue_seats.id`. Use joins, or write table-qualified SQL by hand. Watch for this in Phase 4, where `event_seats` and `holds` both have a `status` column.

### Seat holds (Phase 4)

One transaction per hold request (`holds.service.ts`):

```
SET LOCAL lock_timeout = '3s'
event published and not started?                         → 404 / 422
mark MY expired 'active' holds for this event 'expired'  (the FR-8 index cannot see the clock)
INSERT hold                                              → unique index: one open hold per user per event → 409
claimSeats(tx, …)                                        → unknown seats 422 / unavailable 409
INSERT hold_seats                                        (history + basis of the invariant check)
COMMIT
```

Any rejection throws inside the transaction, so the hold row rolls back too. The whole transaction re-runs on deadlock or serialization failure (`withTransactionRetry`, 3 attempts).

**`claimWithRowLocks`** (production, ADR-002 / ADR-010):

```sql
SELECT id, <effective status> FROM event_seats
 WHERE event_id = $1 AND id IN (...) ORDER BY id FOR UPDATE;   -- lock in a global order
-- all available? then:
UPDATE event_seats SET status = 'held', hold_id = $h, held_until = $exp WHERE ...;
```

A concurrent request for any of the same seats blocks on the `FOR UPDATE` until the first commits, then sees the row's new committed version (`held`) and gets 409.

**Schema** (`0003_create_holds`): `holds`, `hold_seats(hold_id, event_seat_id, event_id)`. Composite foreign keys make the database reject any hold, hold seat, or seat reference that crosses events. The FR-8 partial unique index is `holds_one_open_per_user_event`.

**Proof** (`test/integration/holds-concurrency.test.ts`, every strategy): 50-user race for one seat with exactly one winner (`RACE_RUNS` runs; 100 verified), opposite-order pairs, random crowds, and the invariant checker after every run. `test/integration/holds-naive.test.ts` keeps the deliberately broken check-then-act version (in `test/support/`) to show it double-booking.

### Release and expiry (Phase 5, ADR-004 / ADR-011)

**Expiry needs no code path at all.** A hold stops blocking its seats the instant `held_until <= now()`, because every availability check uses effective status (ADR-001). Phase 5 adds only release and tidying.

**Release** (`DELETE /v1/holds/:id`, `holds.service.ts#release`):

```
effective status: not mine → 404 · released/expired → 204 (idempotent) · payment_pending → 409
BEGIN; SET LOCAL lock_timeout = '3s'
SELECT id FROM event_seats WHERE hold_id = $h ORDER BY id FOR UPDATE   -- seats first (ADR-011)
UPDATE holds SET status = 'released' WHERE id = $h AND user_id = $u AND status = 'active' AND expires_at > now()
UPDATE event_seats SET status = 'available', hold_id = NULL, held_until = NULL WHERE hold_id = $h
COMMIT
```

If the hold changed between the first read and the `UPDATE` (it expired, or checkout started), the `UPDATE` matches nothing and a re-read decides between 204 and 409.

**Lock order across transactions:** seats in ID order, then the hold row. Anything that changes a hold together with its seats (release now; checkout and confirmation later) follows it. Hold creation's one exception is described in ADR-011.

**Expiry sweeper** (`expiry-sweeper.ts`, started in `server.ts`): every `EXPIRY_SWEEP_INTERVAL_MS` (`0` = off), batches of `EXPIRY_SWEEP_BATCH_SIZE`, each one short statement `WITH … ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED UPDATE …`: seats first, then holds. It skips locked rows instead of waiting, so it never delays a request and several instances can sweep at once. It frees expired seats of `payment_pending` holds but leaves their status to the payment. Partial indexes from `0004_expiry_indexes` keep its scans and release's `WHERE hold_id = $1` cheap.

**Migration note:** drizzle-kit emitted `0003` with a unique constraint *after* the foreign key that references it. Postgres rejected it, so the file was reordered by hand (with a comment). Always run a generated migration before committing it.

### Checkout, orders, and idempotency (Phase 6, ADR-012)

`POST /v1/holds/:id/checkout` (`orders.service.ts`), one transaction through `runInTransaction`:

```
SET LOCAL lock_timeout = '3s'
idempotency: try advisory lock(user, key) → 409 in progress · stored? → replay / 422
my hold, effectively active?                       → 404 / 409
SELECT … FROM event_seats WHERE hold_id = $h ORDER BY id FOR UPDATE   -- seats first (ADR-011)
locked < hold's seats?                             → 409 expired (now() is the tx START time)
UPDATE holds SET status = 'payment_pending', expires_at = now() + window WHERE … 'active' AND expires_at > now()
UPDATE event_seats SET held_until = (SELECT expires_at FROM holds WHERE id = $h) WHERE hold_id = $h
INSERT orders + order_items (tier name and price copied) in one statement
INSERT idempotency_keys (status, body, headers)
COMMIT
```

**Idempotency** (`modules/idempotency`) wraps a unit of work, not an HTTP route, because the key record must commit with the work. Records exist only for committed successes; "in progress" is a transaction-scoped advisory lock, so a crash leaves nothing to clean up. The route computes the fingerprint (method + path + validated body, keys sorted), and `sendResult` replays stored status, body and headers with `Idempotent-Replayed: true`. Hold creation uses the same runner with an optional key.

**Schema** (`0005`, hand-reordered like `0003`): `orders` with `UNIQUE(hold_id)` and composite foreign keys to `holds (id, user_id)` and `holds (id, event_id)`; `order_items` keyed by `(order_id, event_seat_id)` with a foreign key to `hold_seats (hold_id, event_seat_id)`, so an order can only contain its hold's seats; `idempotency_keys` keyed by `(user_id, key)`.

**Timestamps never travel through JavaScript.** A seat's `held_until` is copied from its hold row in SQL (`heldUntilOfHold`). A JS `Date` has milliseconds, `timestamptz` microseconds: the round trip made seats expire up to 1 ms before their hold, which the `a held seat expires exactly when its hold does` invariant caught in Phase 6.

### Payments (Phase 7a, ADR-013)

```
checkout tx: … + INSERT payments ('initiated')          COMMIT → 201 (order pending_payment)
after commit: gateway.createCharge(idempotencyKey = payment.id)    no transaction, no locks
   declined → applyOutcome(failed)          accepted → wait for webhook
POST /v1/webhooks/payments (raw body, HMAC, ±5 min) → applyOutcome(outcome, event)
```

`applyOutcome` (`payments.service.ts`) is the only place payment outcomes change state. One transaction: record the event (`payment_events` PK = dedupe), then guarded transitions:

- **succeeded:** lock the order's seats (id order) → all still ours or effectively free? → seats `sold` + bookings, hold `converted`, order `confirmed`, payment `succeeded`. Otherwise release, order `cancelled`, payment `refund_pending`, and request the refund **after commit**.
- **failed:** lock the hold's seats → hold `released`, seats free, order `failed`, payment `failed`.
- **refunded:** `refund_pending` → `refunded`.

Lock order everywhere: seats → hold → order → payment (ADR-011). Backstops: `bookings UNIQUE(event_seat_id)`, `payments UNIQUE(order_id)`, bookings must be order items.

### Payment uncertainty and reconciliation (Phase 7b, ADR-014)

```
createCharge, no answer in GATEWAY_TIMEOUT_MS   → initiated → unknown   (never failed: money may have moved)
reconciler, every RECONCILE_INTERVAL_MS:
  claim tx: due payments (initiated | unknown | refund_pending, next_reconcile_at <= now())
            FOR UPDATE SKIP LOCKED → attempts + 1, next_reconcile_at = now() + backoff   COMMIT
  per payment, no tx, no locks: gateway.getCharge(payment.id) → applyOutcome / resubmit / refund again
```

- The **lease** (`next_reconcile_at`) is what stops two reconcilers working on the same payment. It is committed before the gateway call, so no lock is held across the network. Backoff runs from `RECONCILE_AFTER_SECONDS` and doubles up to `RECONCILE_MAX_BACKOFF_SECONDS`. A new payment is not due until `RECONCILE_AFTER_SECONDS` have passed, which gives the webhook a chance first. The partial index `payments_reconcile_due_idx` covers the claim.
- **Not found at the gateway:** while the hold window is open, resubmit (same idempotency key, so never a second charge); once it has closed, fail. `refund_pending` asks for the refund again with the same key. Contradictions (refunded without being asked, refund pending with no charge) are logged as anomalies and left alone.
- Everything goes through `applyOutcome`, so a reconciler racing a webhook is just two reporters of the same outcome.

**Background jobs** all run on `startPeriodic` (`src/lib/periodic.ts`): the expiry sweeper, the webhook dispatcher and the reconciler. Each run is scheduled after the previous one ends, so there is no overlap within one process, and shutdown waits for a run in progress.

**Simulated gateway** (`simulated-gateway.ts`): `PaymentGateway` implementation, behaviour by token (`sim_ok`, `sim_decline`, `sim_timeout`, `sim_timeout_decline`, `sim_no_webhook`). It is idempotent by key, answers `getCharge`, and has test switches for faults (`dropRequests`, `arrivalDelayMs`, `failRefunds`) and counters (`calls`, `capturedPaymentIds`). In `server.ts` a dispatcher delivers its outbox over real HTTP, signed, to this process; tests drain the outbox themselves. `createAppWithServices` exposes `payments.drain()` so shutdown and tests can wait for background submissions.

### Observability and load testing (Phase 8)

**Metrics** (`src/lib/metrics.ts`, NFR-9):
- **Registry:** each app gets its own (`createMetrics()`, passed in like any other dependency). Tests read their own counts without interference.
- **Where they are recorded:** in the services, not the routes. Hold outcomes and seat-claim time (row-lock waits included) in `holds.service.ts`. Payment outcomes, refunds, unanswered charges and reconciler actions in `payments.service.ts`. Transaction retries and lock timeouts in `runInTransaction`, through a generic `onRetry` callback on `withTransactionRetry`.
- **Gauges read at scrape time:** pool connections (total, idle, waiting), unresolved payments, and the highest reconcile attempt count.
- **Where they are served:** a separate port (`METRICS_PORT`, default 9464, host `METRICS_HOST`, default loopback). In Docker it binds `0.0.0.0` but is not published, so only Prometheus on the compose network can reach it.

**Seat-map cache** (`src/modules/events/seat-map-cache.ts`, ADR-015): `GET /v1/events/:id/seats` checks visibility on every request (`isVisible`, one query), then serves the event's serialised body from an in-process cache for up to `SEAT_MAP_CACHE_MS` (1 s). Single flight means one rebuild per expiry, however many requests are waiting. The expiry is measured from the start of the rebuild, and at most 100 events are kept (LRU). FR-5 allows the staleness; holds still decide under row locks.

**Local observability:** `docker compose --profile observability up` adds Prometheus (scraping every 5 s) and Grafana, with a pre-built dashboard (`docker/grafana/dashboards/seatlock.json`). Both are bound to 127.0.0.1.

**Load tests:** k6 scenarios in `load/`, run against the compose stack on a separate `seatlock_load` database, with `pg_stat_statements` enabled in the `db` service. See [docs/performance](../performance/README.md) and the [baseline report](../performance/baseline.md).

### Rate limits and admin (Phase 9a, ADR-016)

**Rate limits** (`src/http/middleware/rate-limit.ts`): route middleware, not global. Login, register, hold creation and checkout each get a chain of token-bucket policies, keyed by IP, IP + email, or user id. A refusal is a 429 Problem Details with `Retry-After` and `RateLimit-*` headers, logged and counted. Buckets live in process (one instance, ADR-008), so a restart resets them. The client IP is the socket address unless `TRUST_PROXY_HOPS` declares proxies. Tests and load tests run with `RATE_LIMITS_ENABLED=false`.

**Admin:** created only by `npm run admin:promote -- <email>` (`scripts/promote-admin.ts`). `GET /v1/admin/payments` lists payments without a final outcome, from `listUnresolvedForAdmin`, an explicit admin query (ADR-009). From there, `GET /v1/orders/:id` lets an admin open any order.

### API contract (Phase 9b, ADR-017)

`GET /openapi.json` serves an OpenAPI 3.1 document built at startup by `src/http/openapi/document.ts` from:
- **`operations.ts`:** one entry per route (method, path, auth, roles, idempotency key, rate limiting, body, query, responses).
- **The request Zod schemas:** the same objects the routes validate with.
- **`responses.ts`:** strict response schemas, used only by the document and the tests.

`test/integration/openapi.test.ts` checks the document's validity, its route parity with the Express router stack, and every documented success response against a real request. `npm run proof` (`scripts/proof.ts`) runs the tests behind PRD §11 and prints a scoreboard. [Failure modes](failure-modes.md) maps every failure to its protection and its test.

### Docs page and race demo (ADR-018)

**`/docs`:** Swagger UI, served from the `swagger-ui-dist` package, reading `/openapi.json`.

**`/demo`** (only when `DEMO_ENABLED`) calls two routes:
- `POST /v1/demo/events` creates a 40-seat demo event.
- `POST /v1/demo/events/:id/race` creates N demo customers and starts all their `holds.create` calls at once, in-process, with shuffled seat orders.

The race runs on the server because browsers cap connections per site, so a browser-side race would mostly be sequential. Races only run on events owned by a demo account, and every demo route is rate-limited per IP.

### Health check

`GET /health` runs `SELECT 1`. It returns 200 when the database answers and 503 when it does not, so Docker or a load balancer stops routing traffic to an instance that cannot serve it.

### Graceful shutdown

On `SIGTERM` or `SIGINT`: stop accepting connections, let in-flight requests finish, close the metrics server, wait for background work in progress (payment submissions, a sweep, a dispatcher or reconciler run), close the pool, exit. A timer forces exit after `SHUTDOWN_TIMEOUT_MS`. This matters from Phase 4 on: killing a process mid-reservation must not be the normal way to stop it.

## Testing strategy

- **Real PostgreSQL, never mocks**, for anything touching data. Concurrency guarantees (Phase 4) can only be proven against the real database.
- The test database must be named `*_test`. Helpers refuse anything else, so tests can never wipe development data.
- Vitest's global setup migrates the test database once per run. `resetDatabase()` truncates all tables between tests.
- Test files run **sequentially** because they share one database. Revisit (for example, one schema per worker) if the suite gets slow.

## Environments

| | Database | How |
|---|---|---|
| Docker stack | `seatlock` in the `db` container | `docker compose up --build` |
| Local dev | `seatlock` on `localhost:5434` | `.env` + `npm run dev` |
| Tests | `seatlock_test` on `localhost:5434` | `.env.test` + `npm test` |
| Load tests | `seatlock_load` (wiped by `load/seed.ts`) | `SEATLOCK_DB=seatlock_load docker compose up`, then `load/run.sh` |
| CI | `seatlock_test` in a GitHub Actions service container (port 5434) | `.github/workflows/ci.yml` |

CI runs two jobs: (1) lint, format check, typecheck, build, and tests; (2) a Docker Compose smoke test that boots the full stack from scratch and waits for `/health`.
