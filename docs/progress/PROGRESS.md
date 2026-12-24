# Project Progress

Last updated: 2026-12-24

**All MVP phases (0–9) are complete.** Phase 9 merged as PRs #11 and #12, CI green. Post-MVP: interactive API docs and a race demo merged (PR #14, CI green). Phase 8 is complete (PRs #9 and #10, CI green). Phase 7 is complete (PRs #7 and #8, CI green).

## Phase overview

| Phase | Scope | Status |
|---|---|---|
| 0. Documentation | PRD, ADRs, progress and learning tracking | ✅ Done |
| 1. Skeleton | Tooling, Docker, migrations, test harness, CI | ✅ Done |
| 2. Auth | Users, roles, JWT, ownership checks | ✅ Done |
| 3. Events and seats | Venues, events, price tiers, seat map | ✅ Done |
| 4. Reservations ⭐ | Holds and concurrency (the core) | ✅ Done |
| 5. Expiry | Read-time validity, release, cleanup job | ✅ Done |
| 6. Checkout | Idempotency, orders | ✅ Done |
| 7. Payments | Simulated gateway, confirmation, refunds, reconciliation | ✅ Done |
| 8. Observability and load | Metrics, k6, performance report | ✅ Done |
| 9. Showcase | Rate limits, OpenAPI, README proof, architecture docs | ✅ Done |

## Phase details and exit criteria

### Phase 0: Documentation ✅
- [x] Rename `Agents.md` to `AGENTS.md` and align it with the decisions
- [x] `docs/PRD.md` v2: domain model, state machines, rules, idempotency spec, success criteria
- [x] ADR-001 to ADR-008
- [x] Progress and learning tracking files
- **Exit:** every invariant has a named enforcement mechanism (PRD §5, §11 and the ADRs).

### Phase 1: Skeleton ✅
- [x] Git repository, Node/TypeScript (strict), ESLint (strict type-checked) and Prettier
- [x] Express 5 app: config validated with Zod, pino logging with request IDs, RFC 9457 error handler, `GET /health` (checks the database), graceful shutdown
- [x] Drizzle setup with a first committed migration (`0000_baseline`: database time zone = UTC)
- [x] Docker Compose: `db` (Postgres 18, also creates `seatlock_test`), one-shot `migrate`, `api` with a healthcheck
- [x] Vitest against a real PostgreSQL: global migration, `resetDatabase()`, `_test` name guard
- [x] GitHub Actions: lint, format, typecheck, build, test with a Postgres service, plus a Docker Compose smoke test
- [x] `docs/architecture/README.md` and root `README.md`
- **Exit:** ✅ `docker compose up --build` brings up db → migrate (exit 0) → api (healthy), verified locally. 20 tests pass locally, including database-backed tests. ✅ CI green on GitHub: PR #1 and the merge to `master` both passed lint/typecheck/build/test (5 files, 20 tests against the Postgres service) and the Docker smoke test (`/health` returned ok).

**Verified on 2026-12-14 (local):** `npm test` 20/20 passing. Lint, format, typecheck, and build clean. Migrations re-run safely. `docker compose stop` triggers graceful shutdown (SIGTERM, about 0.2 s).

### Phase 2: Auth ✅
- [x] `users` table: unique email + check constraint that emails are normalised (`0001_create_users`)
- [x] Register (customer or organizer, never admin) and login (argon2id); JWT issue and verify (`jose`, HS256 pinned); `GET /v1/me`
- [x] `authenticate` (401 + `WWW-Authenticate`) and `requireRole` (403) middleware; `AppError` can now set response headers
- [x] Login does not reveal which emails exist (same response, dummy-hash timing)
- **Exit:** ✅ Tests for bad credentials, unknown email vs wrong password, missing, malformed, expired, tampered, `alg: none`, wrong-key, wrong issuer/audience, unknown-role tokens, wrong role, deleted account, and **concurrent duplicate sign-up** (verified to fail when the unique constraint is removed). 52/52 tests passing locally. Docker image verified: argon2 loads on Alpine, register → login → `/me` works end to end. ✅ CI green on PR #2: 52/52 tests against the Postgres service, plus the Docker smoke test (the API, which loads argon2's native binary at startup, came up healthy on Alpine).
- **Moved to Phase 3:** the "another user's resource" test. `/v1/me` is the only protected resource so far, and ownership needs owned resources (events).

### Phase 3: Events and seats ✅
- [x] Schema (`0002_create_venues_events_seats`): venues, venue_seats, events, price_tiers, event_seats; composite foreign keys for same-organizer venue and same-event tier; check constraints for publish state and hold columns
- [x] Venues: compact layout → seats (max 10,000) via one `unnest` insert; private to the organizer
- [x] Events: transactional create with `INSERT … SELECT` seat copy; draft-only edits; publish via conditional update (database clock)
- [x] Ownership in queries with 404 for non-owners (ADR-009); `optionalAuthenticate` for public reads
- [x] Seat map and seat counts via the single `effectiveSeatStatus` expression; keyset-paginated public list
- **Exit:** ✅ Cross-organizer tests (see, list, edit, publish, create on another's venue), including Phase 2's moved "another user's resource" test. ✅ Expired hold reads as available, with no cleanup job. ✅ 5,000-seat event copies every seat; 10,000-seat venue stored. ✅ Concurrent publish: exactly one wins. **Mutation-tested:** removing the ownership condition, the effective-status rule, or the draft condition each makes its test fail. 87/87 tests passing locally. ✅ CI green on PR #3 (87/87 against the Postgres service, plus the Docker smoke test).

### Phase 4: Reservations ⭐ ✅
- [x] Schema (`0003_create_holds`): `holds`, `hold_seats`; FR-8 partial unique index; composite foreign keys so holds and seats cannot cross events (migration hand-reordered after drizzle-kit emitted an invalid order)
- [x] **Naive implementation plus a test proving it double-books** (`test/support/naive-hold.ts`): 20/20 winners with a 50 ms gap. Without any artificial gap and with a warmed pool: 7–20/20 winners. With a cold pool the race was hidden (1 winner).
- [x] ADR-002 implementation: sorted `FOR UPDATE`, all-or-nothing, FR-8 (with self-expiry of stale own holds), whole-transaction retry on 40P01/40001, `lock_timeout` → 503
- [x] Endpoints: `POST /v1/events/:id/holds`, `GET /v1/holds/:id` (owner-only; effective hold status)
- [x] Opposite-order and random-crowd concurrency tests; invariant checker (`src/db/invariants.ts`, `npm run check:invariants`)
- [x] Alternative: conditional `UPDATE`, same tests, benchmarked (`npm run bench:holds`). Decision recorded in ADR-010: keep row locks.
- [x] *Moved to Phase 5:* the test with the cleanup job running concurrently. Done there (`expiry-concurrency.test.ts`).
- **Exit:** ✅ 50-user race, exactly 1 winner, **100 consecutive runs** (both strategies). ✅ No 500s, no partial holds, 0 deadlocks (counted via `pg_stat_database`). ✅ Invariants hold after every run. **Mutation-tested:** without `FOR UPDATE`, 22/50 won; conditional update without its availability check, 50/50 won; locking in request order caused 91 deadlocks (hidden by retries, 500s without them). 122/122 tests passing locally. ✅ CI green on PR #4 and `master` (122/122, race tests included). On CI the naive demo showed 7/20 winners (versus 20/20 locally): less overlap on CI hardware, still a clear double booking.

### Phase 5: Expiry ✅
- [x] `0004_expiry_indexes`: partial indexes for the sweeper's scans and for "seats of hold X"
- [x] `DELETE /v1/holds/:id` (FR-9): seats-first lock order, idempotent (204 for released or expired), 409 for `payment_pending`, 404 for others' holds. `GET /v1/holds/:id` unchanged.
- [x] Expiry sweeper (`expiry-sweeper.ts`): batched `ORDER BY id … FOR UPDATE SKIP LOCKED` statements, seats then holds; never changes a `payment_pending` hold's status; non-overlapping schedule; errors logged; graceful shutdown waits for it; `EXPIRY_SWEEP_INTERVAL_MS=0` disables it
- [x] ADR-011 (lock order across transactions; the sweeper), refining ADR-004
- [x] Naive demo stabilised: pool warmed before the race (CI had shown 7/20 with a cold pool)
- **Exit:** ✅ With no sweeper, an expired seat is held by the next customer (PRD §11 #3). ✅ Sweeper safe to run concurrently: 4 sweepers split 10 seats and 5 holds with no double count. ✅ Sweeper flat out against 50 customers on the same rows, 10 runs: no 5xx, no double booking, invariants hold, 0 deadlocks (`pg_stat_database`). ✅ Release racing 20 grabbers, 15 runs: at most one grabber wins per run, and grabbers do win (the race is real). **Mutation-tested:** sweeper without `ORDER BY` and `SKIP LOCKED` → deadlocks in 2 of 3 runs; either guard alone → 0 (ADR-011). 136/136 tests passing locally. ✅ CI green on PR #5 and `master` (136/136; on CI the sweeper race also recorded 0 deadlocks, and the warmed naive demo showed 20/20 winners).

### Phase 6: Checkout and idempotency ✅
- [x] `0005_create_orders_and_idempotency` (hand-reordered: drizzle-kit again put a unique constraint after the foreign key needing it): `orders` with `UNIQUE(hold_id)` and composite FKs to the hold's user and event; `order_items` with price snapshots, FK to `hold_seats`; `idempotency_keys`
- [x] `POST /v1/holds/:id/checkout` (FR-13/14): seats-first lock, lock-then-verify seat count, hold → `payment_pending` with a 15-min window (`PAYMENT_WINDOW_SECONDS`), seats extended in SQL, order + items in one statement
- [x] `GET /v1/orders`, `GET /v1/orders/:id` (owner; admin for one order; 404 otherwise)
- [x] Idempotency (PRD §8, ADR-012): `runInTransaction` stores the response in the same transaction as the work; advisory lock for "in progress" (409, no waiting); 422 on fingerprint mismatch; successes only; 24 h retention, purged by the sweeper. Required on checkout, optional on hold creation (FR-10b done)
- [x] **Bug found and fixed (from Phase 4):** seats' `held_until` went through a JS `Date` and lost microseconds, so seats expired up to 1 ms before their hold. New invariant caught it (failed in 10 existing tests); seats now copy the expiry in SQL
- [x] Invariants: held seat expires with its hold; pending orders and payment_pending holds pair up; order items = hold seats, total = sum
- **Exit:** ✅ 20 concurrent same-key checkouts, 20 runs: 1 order each run (19 duplicates per run got "in progress"). ✅ 20 concurrent different-key checkouts: 1 order each run. ✅ Different body/path with a used key: 422. ✅ Key in progress: immediate 409 with `Retry-After`. ✅ Checkout vs release: exactly one wins, both orders observed. ✅ Checkout at the expiry instant vs a grabber: never both, never 5xx; the start-time `now()` race reproduced deterministically (500 before the fix, 409 after). **Mutation-tested:** without the advisory lock, still 1 order but wrong retry answers; without the hold guard, `UNIQUE(hold_id)` still held it to 1 order; without both, 20/20 checkouts created orders. 164/164 tests passing locally. ✅ CI green on PR #6 and `master` (164/164; race outcomes on CI matched local: same-key 20 created + 380 in-progress, checkout vs release 9/11, expiry race 16/24).

### Phase 7: Payments ✅
**PR 7a: payments and confirmation** ✅
- [x] `0006_create_payments_and_bookings`: `payments` (one per order), `payment_events` (webhook dedupe), `bookings` (`UNIQUE(event_seat_id)`, must be order items)
- [x] `PaymentGateway` interface; simulated gateway (`sim_ok`, `sim_decline`) with an outbox and an HTTP dispatcher (dev/Docker)
- [x] Checkout takes `paymentToken`, creates the payment, submits it after commit (payment id = gateway idempotency key)
- [x] `POST /v1/webhooks/payments`: HMAC over raw body, timestamp tolerance, dedupe in the same transaction
- [x] `applyOutcome`: FR-18 confirmation (lock, then decide), FR-19 cancel + refund, FR-20 failure, success-after-failure refund
- [x] NFR-2 and NFR-1 invariants (money ⇒ confirmed + booked; sold ⇔ booking; refunds only on cancelled/failed; amount = total)
- [x] ADR-013
- **7a exit:** ✅ PRD §11 #5 (decline never confirms; seats free at once). ✅ §11 #7 (same webhook ×5 sequential and concurrent: one change). ✅ Late success honored when seats are free; refunded when not. ✅ Late success vs grabber, 20 runs ×3: exactly one owner every run, both outcomes seen. ✅ Real server: success confirmed via HTTP webhook, decline failed at once. **Mutation-tested:** no dedupe → still correct (guards), wrong reporting; no seat check → confirmed over another's valid hold, and a 500 on the next payment; no seat check + no `UNIQUE` → a seat sold twice. 181/181 tests passing locally. ✅ CI green on PR #7 and `master` (181/181; late payment vs grabber on CI: Ann 6 / Ben 14, one owner every run).

**PR 7b: uncertainty** ✅
- [x] `0007_payment_reconciliation_lease`: `next_reconcile_at`, `reconcile_attempts`, partial index `payments_reconcile_due_idx`
- [x] Gateway timeouts (`GATEWAY_TIMEOUT_MS`) → `unknown`, never `failed`; `getCharge` on the gateway interface
- [x] Simulated gateway: `sim_timeout`, `sim_timeout_decline`, `sim_no_webhook`; fault switches (`dropRequests`, `arrivalDelayMs`, `failRefunds`); call counters and `capturedPaymentIds` for a ledger check
- [x] Reconciler (FR-21): leased claim with `SKIP LOCKED` and exponential backoff; resubmit with the same key while the window is open, fail once it has closed; refunds retried; anomalies logged; everything through `applyOutcome`
- [x] `startPeriodic` (`src/lib/periodic.ts`) shared by the sweeper, the dispatcher and the reconciler; graceful shutdown waits for all of them
- [x] ADR-014
- **Exit:** ✅ PRD §11 #6: timeout, lost webhook, crash after commit, outage during checkout, outage during reconciliation, and failed refund scenarios all end `confirmed`, `failed`, or `cancelled` + `refunded`. ✅ 20-buyer mixed scenario (dropped/duplicated/shuffled webhooks, expiries, grabbers): 0 unresolved, no `pending_payment` orders, gateway captures = our succeeded payments, invariants hold. ✅ Reconciler vs webhook, 10 runs: confirmed once each. ✅ Two reconcilers at once: no duplicated work (10 `getCharge` calls for 10 payments). ✅ Real server: a `sim_no_webhook` order was confirmed by the reconciler alone. **Mutation-tested:** a timeout recorded as `failed` → 9/16 tests fail, and with a lost webhook the gateway kept money for a failed order with nothing left to notice; resubmit with a new key → double charge; no lease → 19 `getCharge` calls instead of 10, final state still correct. 197/197 tests passing locally.
- **Phase 7 exit:** ✅ CI green on PR #8 and `master` (197/197, Docker smoke test passed; the 20-buyer mixed scenario on CI gave the same outcome as locally: 10 confirmed, 8 failed, 2 cancelled + refunded). PRD §11 #5, #6 and #7 are proven.

### Phase 8: Observability and load ✅
**PR 8a: instruments and baseline** ✅
- [x] Prometheus metrics (`prom-client`, one registry per app): HTTP latency by route template, hold outcomes, seat-claim time, retries, lock timeouts, payment outcomes, reconciler actions; scrape-time gauges for the pool and unresolved payments; served on a separate internal port
- [x] `pg_stat_statements` in the compose `db`; separate `seatlock_load` database
- [x] Opt-in Prometheus + Grafana (`--profile observability`) with a provisioned 10-panel dashboard
- [x] k6 (pinned image) scenarios: `seat-map`, `ticket-drop`, `funnel`; arrival-rate executors, excluded warm-up, seed script with pre-minted tokens, invariant check and query stats after every run
- [x] Baseline report: `docs/performance/baseline.md`, raw results committed
- **8a exit:** ✅ The report exists, with p50/p95/p99, throughput, dropped iterations and the machine stated (PRD §11 #8).
  - ✅ NFR-3 holds at PEAK=100 (3 of 3 runs) and fails at 200.
  - ✅ NFR-4 holds at 20 reads/s (3 of 3), is unreliable at 30 (1 of 3), and fails beyond.
  - ✅ Invariants held after every run, with 0 deadlocks.
  - ✅ First look at ADR-008: the idempotency and rate-limit conditions are not met. The seat-map condition is met, but the cost is in Node, not Postgres.
  - ✅ The metrics tests caught a real bug: route labels lost their `/v1` prefix on error responses.
  - 204/204 tests passing locally. ✅ CI green on PR #9 and `master` (204/204, Docker smoke test passed).

**PR 8b: one bottleneck fixed, and the Redis decision** ✅
- [x] Profiled the seat map: the cost is turning 5,000 rows into objects (`node-pg` plus Drizzle, about 10 ms), not `JSON.stringify` (1 ms); `json_agg` rejected (19 ms, and it loads the DB)
- [x] In-process seat-map response cache (`SEAT_MAP_CACHE_MS`, default 1 s): serialised bytes, single flight, expiry from the start of the rebuild, LRU of 100; one-query visibility check (`isVisible`) on every request; `seatlock_seat_map_cache_total` metric
- [x] A/B measurement on a quiet machine (`master` / cache off / cache on); load average recorded before every run
- [x] ADR-015: ADR-008's conditions evaluated, Redis not adopted; the baseline report corrected
- **Exit:** ✅ A measured before/after for one fix: NFR-4 went from 40/s (`master`, 2 of 2) to 640/s (cache on, 3 of 3), and the p95 at 320/s is 2.8 ms. Postgres built the map about once a second at 640/s.
  - ✅ No ticket-drop regression (p95 about 6 ms, 3 of 3; invariants held).
  - ✅ ADR-008's Redis conditions evaluated (ADR-015).
  - **Mutation-tested:** no single flight → 50 rebuilds instead of 1; expiry from the end of the rebuild → the staleness test fails; visibility checked only on rebuild → a draft map leaked.
  - 214/214 tests passing locally.
- **Phase 8 exit:** ✅ CI green on PR #10 and `master` (214/214, Docker smoke test passed). PRD §11 #8 is proven: a measured report with p50/p95/p99 and throughput on a stated machine, one bottleneck fixed with before and after numbers, and ADR-008's Redis conditions evaluated (ADR-015).

### Phase 9: Showcase ✅
**PR 9a: rate limits and a minimal admin** ✅
- [x] In-process token bucket (`src/lib/token-bucket.ts`): lazy refill, no window boundary, at most 100,000 keys (LRU)
- [x] Five policies (`src/http/middleware/rate-limit.ts`): `auth-ip`, `login` (IP + email), `holds-user`, `holds-ip`, `checkout-user`; 429 Problem Details with `Retry-After` and `RateLimit-*` headers; `seatlock_rate_limited_total{policy}`; all limits configurable, `RATE_LIMITS_ENABLED=false` for tests and load tests
- [x] `TRUST_PROXY_HOPS` (default 0): `X-Forwarded-For` is ignored unless a proxy is declared
- [x] `npm run admin:promote -- <email>`: the only way to create an admin (PRD §3)
- [x] `GET /v1/admin/payments`: payments without a final outcome, across all users, from an explicit admin query (ADR-009)
- [x] ADR-016; PRD §2, §3, §7 and §13 updated
- **Exit (so far):** ✅ 7 unit tests for the bucket's maths with a fake clock (burst, continuous refill, no fixed-window boundary, cap, per-key, reset time, LRU). ✅ 11 integration tests: each policy refuses at its limit with the right headers; a victim is not locked out by an attacker exhausting their login budget; forged `X-Forwarded-For` is ignored by default. ✅ 6 admin tests: 401/403 for non-admins, a stale pre-promotion token still gets 403, the API cannot grant admin, a stuck payment is listed and its order opened.
  - **Mutation-tested:** trusting `X-Forwarded-For` blindly → the spoofing test fails; keying login by email alone → the victim-lockout test fails; removing the limiters from the login route → 7 of 11 fail; removing `requireRole('admin')` → 2 admin tests fail.
  - 238/238 tests passing locally. ✅ CI green on PR #11 and `master` (238/238, Docker smoke test passed).

**PR 9b: a contract and a proof a stranger can check** ✅
- [x] OpenAPI 3.1 document generated from the request Zod schemas, with response schemas and one operations list (`src/http/openapi/`); served at `GET /openapi.json`
- [x] Inline request schemas moved to `orders.schemas.ts` and `admin.schemas.ts`; the webhook body schema exported
- [x] `npm run proof`: the tests behind PRD §11 #1–#7 (plus rate limits and the API document) as a scoreboard; race tests 100 times by default
- [x] `docs/architecture/failure-modes.md`: every failure with what happens, what protects us, and the test that proves it
- [x] README: a "verify it yourself" path, how it works, the API contract; ADR-017
- **Exit (so far):** ✅ the document passes the official OpenAPI 3.1 schema. ✅ Route parity: documented operations equal Express's routes. ✅ Contracts: all 23 operations' documented 2xx responses are produced and parses with its strict schema; common errors too. ✅ `npm run proof`: 9 of 9 lines pass, 82 tests in 128 s with 100 race runs (61 s with 20). ✅ The image serves `/openapi.json` (`docker compose up --build`).
  - **Mutation-tested:** an undocumented response field → contract fails; an undocumented route → parity fails; a field renamed in the document → contract fails; `publishedAt` documented as never null → contract fails. Removing the seat row lock → the proof shows §11 #1, #2, #3 and #6 ❌; a renamed proof test shows `NOT FOUND`, never a silent pass.
  - 246/246 tests passing locally. ✅ CI green on PR #12 and `master` (246/246, Docker smoke test passed).
- **Phase exit:** ✅ a stranger can run and verify the guarantees in about 15 minutes. Following the README from a fresh clone of `master` (`fc9dc2e`): clone and `npm ci` took 9 s, and `npm run proof` passed 9 of 9 lines (82 tests, 100 race runs) in 158 s. That is 167 s in all, on the 4-core laptop with the load average reaching 6.6; the Postgres image was already downloaded. The repository has since been made public (2026-12-24).

### Post-MVP: see it in a browser ✅
- [x] `/docs`: Swagger UI on the live `/openapi.json`, self-hosted from `swagger-ui-dist` (no CDN)
- [x] `/demo` and `/v1/demo/*` (only when `DEMO_ENABLED`): demo event, server-side race of N simultaneous hold attempts with shuffled seat orders, timeline, and an invariant check
- [x] Guard rails: off by default (on in the local compose stack), demo events only, `demo-ip` rate limit, at most 100 contenders, demo accounts cannot log in
- [x] ADR-018; demo routes documented in OpenAPI when enabled, with route parity tested both ways
- **Exit:** ✅ 11 demo tests:
  - 5 one-seat races of 30 contenders: 1 winner each, all attempts launched before the winner finished.
  - 4 seats in shuffled orders: 1 winner holding all 4, no partial holds.
  - A real event cannot be raced; a demo account login is 401; the rate limit gives 429; invalid races give 400.
  - ✅ In headless Chrome against the Docker image: 50 contenders gave 1 winner and 49 conflicts, all launched within 0.9 ms; 4 seats gave 1 winner. The docs page rendered all 25 operations, with no JavaScript errors.
  - **Mutation-tested:**
    - Removing the row lock fails both race tests. A probe showed 1 winner in the first race of the process (the pool was still opening connections), then 5 winners per race, one per connection, with invariant violations. That is why the test now races 5 times.
    - Removing the demo-event guard fails the guard test.
  - 258/258 tests passing locally. ✅ CI green on PR #14 and `master` (258/258, Docker smoke test passed).

### Post-MVP: portfolio polish ✅
- [x] README opens with a summary for readers who skim: the problem, what was built, measured results, skills, an architecture diagram (PR #15). ✅ CI green on PR #15 and `master` (lint, typecheck, build, test; Docker smoke test passed).
- [x] The repository is public, with a description and 20 topics on GitHub.
- [x] `docs/images/race-demo.gif`: a 23 s recording of the race demo at the top of the README, made in headless Chrome against the Docker image (100 contenders: 1 winner, 99 conflicts, launched within 0.8 ms, 0 invariant violations).

## Known limitations

- JWTs cannot be revoked before expiry (ADR-007).
- A payment stuck in `unknown` blocks that user from a new hold on that event until reconciliation (PRD FR-8).
- Performance numbers are from one laptop shared by the load generator, API and database (`docs/performance/baseline.md`). Comparable across changes, not a production capacity claim.
- Seat maps may be up to 1 s stale per API instance (FR-5, ADR-015). The cached seat map caps at about 640 reads/s on one instance on the laptop, set by writing 800 KB per response; a compact format or more instances are the next steps.
- Under overload, requests queue for the 10 pooled connections (baseline). The pool size has not been tuned.
- The 8a baseline numbers are pessimistic (the machine was busy); the 8b A/B numbers supersede them.
- Order polling has no back-off hint; under overload, polls multiply (baseline funnel at 40/s).
- The simulated gateway delivers webhooks one at a time; a real gateway would deliver in parallel.
- TypeScript is pinned to 6.0.x: typescript-eslint does not yet support TypeScript 7 (`typescript <6.1.0`).
- `npm audit` reports moderate advisories in drizzle-kit's dev-only dependency chain (an old esbuild dev-server issue). We never run that dev server, and the suggested fix would downgrade drizzle-kit. Re-check when drizzle-kit updates.
- Test files run sequentially (shared database). The full suite takes about 2 minutes locally (127 s for 197 tests). The reconciliation file accounts for about 15 s of that; the rest has not been profiled. Look at it before it slows CI further.
- `/v1/me/events` is capped at 200 results, not paginated.
- Seat maps return every seat (up to 10,000) in one response. Measure the payload and latency in Phase 8 before optimising.
- Venues cannot be edited or deleted; events cannot be deleted (MVP).
- The simulated gateway keeps charges in memory: a restart forgets them, and the reconciler then resubmits old payments (window open) or fails them (window closed).
- A payment the gateway keeps reporting `pending` is retried hourly forever; nothing alerts on a high `reconcile_attempts` yet (Phase 8).
- Reconciliation anomalies (e.g. a refund pending with no charge) are logged at error level; the payment shows up in `GET /v1/admin/payments` while it is unresolved.
- The reconciler runs in every API instance. Leases keep instances from repeating each other's work, but each instance still polls.
- `GET /v1/orders` is capped at 100, not paginated.
- An idempotent replay returns the response as it was, even if the order has since changed (by design, ADR-012).
- Stored seat and hold rows can be stale for up to one sweep interval (30 s default), longer for rows the sweeper skipped because a request had them locked. Correctness never depends on them (ADR-004); direct SQL readers must use effective status.
- The sweeper runs in every API instance. That is safe (`SKIP LOCKED`) but redundant work with many instances. Revisit with pg-boss if a job ever needs to run exactly once.
- Hold creation locks the user's own stale hold rows before seats, the one exception to ADR-011's lock order. A same-user, same-millisecond release + create could deadlock; Postgres detects it and the transaction retries.
- Benchmark numbers (ADR-010) come from one laptop in Docker: relative comparisons only.
- The test suite now takes about 110 s (race tests about 6 s at the default `RACE_RUNS=20`; the sweeper race about 10 s; checkout races about 15 s).
- Rate limits are per API instance and reset on restart (ADR-016). With N instances the real limit is N times the configured one.
- Users behind one NAT address (a campus, an office) share the per-IP budgets (`auth-ip` 30/min, `holds-ip` 60/min).
- Many IPs (a botnet) can still guess passwords slowly. General flood protection belongs at the edge and is out of scope.
- Admins can list stuck payments but cannot resolve them through the API; that is still done by hand.
- Response schemas in the OpenAPI document are written by hand. The contract tests keep them true, but only for responses a test produces; error bodies are checked for the common statuses only (ADR-017).
- Graceful shutdown (`server.ts`) is not covered by an automated test.
- The GitHub repository is private: the README's "verify it yourself" path needs it to be public (or the reader to have access).
- The race demo (local only) leaves its demo accounts and holds in the database; nothing cleans them up (ADR-018).
- Registration reveals whether an email is taken (409). An accepted trade-off for this API; fully hiding it requires an email-verification flow.
