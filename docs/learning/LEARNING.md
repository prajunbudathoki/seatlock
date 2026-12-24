# Learning Progress

Tracks engineering concepts as we meet them: where they live in the code, what is understood, and what to revisit. Updated at the end of each phase.

Legend: 🟢 understood and applied · 🟡 understood in theory, not yet implemented · 🔴 needs revisiting

## Concepts

| Concept | Status | Where in SeatLock | Notes |
|---|---|---|---|
| Pessimistic row locking (lock, wait, re-check) | 🟡 | ADR-002, Phase 4 | Explained correctly in the design review: B waits for A's lock, then sees the updated status. |
| `SELECT` vs `SELECT … FOR UPDATE` | 🟡 | ADR-002 | A plain `SELECT` takes no lock. Read-then-write without `FOR UPDATE` is still a race. Phase 4 will prove this with a failing test. |
| Deadlocks and lock ordering | 🟡 | ADR-002 | Opposite-order multi-seat holds can deadlock. Fix: lock in sorted order, plus retry on `40P01`. |
| Atomic conditional update | 🟡 | ADR-002 (alternative) | Check and write in one statement. Compared with locking in Phase 4. |
| Isolation levels (Read Committed vs Serializable) | 🟡 | ADR-002 | To be explored hands-on in Phase 4. |
| Database constraints as the last line of defense | 🟡 | ADR-001 (unique booking per seat) | |
| Modeling availability per event, not per venue | 🟢 | ADR-001, PRD §4 | Identified independently in the design review. |
| Stored state vs derived state | 🟡 | ADR-001 | Stored `held` status plus timestamp-derived validity, resolving the conflict between "status says held" and "the timestamp says expired". |
| Read-time expiry vs cleanup jobs | 🟢 | ADR-004 | Identified independently: validity comes from the timestamp, not the job. |
| Clock skew and the database clock | 🟡 | ADR-003 | `now()` is the transaction start time. |
| Re-validating under lock at confirmation time | 🟢 | ADR-005, FR-18 | Proposed independently in the design review. |
| Compensating actions (refunds) | 🟡 | ADR-005, FR-19 | Gap found in review: "don't confirm" is not enough once money is taken. |
| Unknown outcomes and reconciliation | 🟢 | ADR-014, `submit`, `reconcileOne` | A timeout is not a failure. Mutation: recording it as `failed` failed 9/16 tests, and with the webhook also lost, the gateway kept money for a failed order and nothing was left to notice. |
| Idempotency keys | 🟡 | PRD §8 | Phase 6. |
| Webhook idempotency | 🟡 | FR-17 | Phase 7. |
| State machines | 🟡 | PRD §5 | |
| Fail-fast configuration | 🟡 | `src/config/env.ts` | Validate the environment once at startup; never print values (they may be secrets). |
| Centralized error handling and RFC 9457 | 🟡 | `src/http/middleware/error-handler.ts` | Expected errors (`AppError`) are shown; unknown errors are bugs, logged and hidden behind a 500. |
| Request IDs and structured logging | 🟡 | `src/http/middleware/request-logger.ts` | One ID per request, in the response header and every log line, which makes requests traceable. |
| Connection pooling and fail-fast timeouts | 🟡 | `src/db/client.ts` | Pool `'error'` listener prevents crashes; connection timeout prevents hanging requests. |
| Migrations as a separate deploy step | 🟡 | `src/db/migrate.ts`, `docker-compose.yml` | Running them on boot would race when there are several instances. |
| Graceful shutdown | 🟡 | `src/server.ts` | Finish in-flight requests on SIGTERM; matters once requests hold transactions. |
| Testing against a real database | 🟡 | `test/helpers/database.ts`, `vitest.config.ts` | Real Postgres in tests and CI; `_test` guard; sequential files because the database is shared. |
| Dependency injection without a framework | 🟡 | `src/http/app.ts` | `createApp({ logger, db })` lets tests swap in a test database or an unreachable one. |
| Database constraints decide races (check-then-act is unsafe) | 🟡 | `users_email_unique`, `users.repository.ts` | Concurrent sign-up test: 10 parallel requests, 1 account. Proven: without the constraint, all 10 succeeded. The same idea protects seats in Phase 4. |
| Password hashing (argon2id, salts, cost) | 🟡 | `src/modules/auth/password.ts` | The salt lives inside the hash string. Slowness is the point, and also a throughput cost. |
| User enumeration and timing attacks | 🟡 | `auth.service.ts` (`verifyAgainstDummy`) | Same answer and similar time for an unknown email and a wrong password. |
| JWT structure and verification | 🟡 | `src/modules/auth/tokens.ts` | Payload is readable by anyone; the signature gives integrity, not secrecy. Pin the algorithm; check `iss`, `aud`, `exp`. |
| 401 vs 403 | 🟡 | `authenticate.ts` | 401 = we don't know who you are; 403 = we know, and you can't do this. |
| Layered modules (routes / service / repository) | 🟡 | `src/modules/auth`, `src/modules/users` | Each layer translates errors for the one above (pg 23505 → EmailTakenError → 409). |
| Ownership in the query (authorization in `WHERE`) | 🟡 | ADR-009, `events.repository.ts` | 404 for non-owners. Mutation test: drop `organizer_id` and another organizer renames your event. |
| Conditional (compare-and-set) updates | 🟡 | `updateDraft`, `publish` | Check and change in one statement; the second concurrent updater re-checks the `WHERE` after waiting. 5 concurrent publishes give 1 winner. Phase 4 compares this with `FOR UPDATE`. |
| Composite foreign keys for cross-table invariants | 🟡 | `events_venue_same_organizer_fk`, `event_seats_tier_same_event_fk` | The database rejects an event at someone else's venue even if app code had a bug. |
| Set-based SQL (`INSERT … SELECT`, `unnest`) | 🟡 | `venues.repository.ts`, `events.repository.ts` | Move data inside Postgres; fixed parameter count regardless of size (65,535 limit). `sql.param()` in Drizzle. |
| Keyset vs offset pagination | 🟡 | `events/cursor.ts` | `(starts_at, id) > (cursor)` with a tie-breaker; opaque cursor; partial index. |
| Derived (effective) state defined once | 🟡 | `seats/effective-status.ts` | Expired hold reads as available with no job. Mutation test: using the raw column fails. |
| ORM-generated SQL can be subtly wrong | 🟡 | `venues.repository.ts` `listOwned` | Unqualified columns in a correlated subquery resolved to the wrong table: seat count 0, no error. Inspect generated SQL with `.toSQL()`. |
| Check-then-act races (and why a transaction alone doesn't help) | 🟢 | `test/support/naive-hold.ts` | Seen happen: 20/20 "winners". READ COMMITTED + plain `SELECT` = no lock. A cold pool hid the race (1 winner), the way production races hide on quiet machines. |
| Pessimistic locking (`SELECT … FOR UPDATE`) | 🟢 | `claimWithRowLocks` | Waiters block, then see the committed new version. Mutation: without it, 22/50 won. |
| Lock ordering and deadlocks | 🟢 | `ORDER BY id`, ADR-010 | Measured with `pg_stat_database.deadlocks`: per-seat locking in request order gave 91 deadlocks; sorted gave 0. The plan's index scan happened to sort anyway, so `ORDER BY` is insurance against plan changes. |
| Retries as a safety net, not a fix | 🟢 | `src/db/retry.ts` | Retry the whole transaction, with jitter. Retries hid 91 deadlocks behind green tests; without them, 500s. Count what the safety net catches. |
| Conditional update vs row locks: who pays the extra round trip | 🟢 | `claimWithConditionalUpdate`, ADR-010 | Losers pay an extra query with conditional updates; under contention most requests lose, so row locks were about 15% faster. Expected the opposite; measured, then explained. |
| Partial unique indexes and their limits | 🟡 | `holds_one_open_per_user_event` | Enforces FR-8 under concurrency, but cannot use `now()`, so stale holds must be expired first. |
| Invariants as executable queries | 🟢 | `src/db/invariants.ts` | Checked after every race run. Found exactly the 19 stolen seats in the naive demo. |
| Testing concurrency properly | 🟢 | `holds-concurrency.test.ts` | Real database, real parallelism (pool 25), repeated runs, invariant check, mutation tests to prove the test can fail. A timed-out test's leftovers polluted the next test. |
| Benchmarking honestly | 🟡 | `scripts/bench-holds.ts` | Warm-up round, alternated order, two full runs, variance reported, machine stated, relative claims only. |
| Reviewing generated migrations | 🟢 | `drizzle/0003_create_holds.sql` | drizzle-kit ordered a foreign key before the unique constraint it needs; caught by running it before commit. |
| `FOR UPDATE SKIP LOCKED` (work-queue locking) | 🟡 | `expiry-sweeper.ts`, ADR-011 | Take the rows nobody else is using; never wait. Lets background work stay out of requests' way and lets several workers split a queue. |
| Lock order *across* different transactions | 🟡 | ADR-011, `holds.service.ts#release` | Sorting within one query isn't enough once two kinds of transaction lock two tables. Rule: seats in ID order, then the hold. Known exception documented, not hidden. |
| Two guards, one failure | 🟢 | ADR-011 evidence | Without `ORDER BY` *and* `SKIP LOCKED`, deadlocks in 2 of 3 runs; either alone gave 0. Keep both: they protect against different things. One run with 0 deadlocks proves nothing; repeat. |
| Batching long-running maintenance | 🟡 | `sweepExpiredHolds` | Many short transactions instead of one long one: short lock times, bounded work per statement. |
| Idempotent DELETE | 🟡 | `DELETE /v1/holds/:id` | Releasing twice, or releasing an expired hold, is 204: the client's goal ("not holding this") is met. A state where release would be wrong (`payment_pending`) is 409, not 204. |
| Background jobs inside the app process | 🟡 | `startExpirySweeper`, `server.ts` | `setTimeout` chain, not `setInterval` (no overlap); `unref`; log, don't crash; shutdown waits for the run. Started in `server.ts` so tests never get a hidden timer. |
| Idempotency keys stored with the work | 🟡 | `modules/idempotency`, ADR-012 | Record and work commit together, so a crash leaves nothing half-done and no stuck "in progress" row. Only successes are stored. |
| Advisory locks (`pg_try_advisory_xact_lock`) | 🟡 | `claimKey` | A lock on an idea (user+key), not a row. `try_` answers at once; `xact` releases at commit, after the row is visible. |
| Defense in depth, measured | 🟢 | ADR-012 mutation table | Each layer removed alone: still one order (but wrong retry answers, or caught by the constraint). Both removed: 20/20 orders. Know what each layer is FOR. |
| Lock, then verify you still have everything | 🟢 | `orders.service.ts` checkout | `now()` is the transaction START time. After a lock wait the world may have moved on; count what you locked. Reproduced deterministically by pausing a transaction with a row lock. |
| Time precision across boundaries | 🟢 | `heldUntilOfHold` | JS `Date` = ms, `timestamptz` = µs. A round trip through JS made seats expire up to 1 ms early. Keep timestamps inside SQL. Found by writing an invariant, not by a test of the feature. |
| Price snapshots | 🟡 | `order_items` | Copy what the customer agreed to pay; never recompute a receipt from live data. |
| Deterministic race reproduction | 🟢 | `checkout that STARTED before expiry` | Random timing found 0 of 40; a deliberate pause found it every time. Use random races to explore, deterministic ones to pin a bug. |
| Two systems, no shared transaction | 🟡 | ADR-005, ADR-013 | Never hold locks while calling the gateway; commit first, call after, and design for a crash in between (reconciliation). |
| Idempotency keys as a CLIENT | 🟢 | `submit`, `requestRefund` | Our payment id is the gateway's key: any retry can never charge twice. Same idea as Phase 6, other side of the wire. |
| Webhook authentication (HMAC over raw body + timestamp) | 🟡 | `webhook-signature.ts` | Sign the exact bytes; constant-time compare; timestamp stops replays; one generic error. Route must come before the JSON parser. |
| At-most-once event processing | 🟢 | `payment_events`, `applyOutcome` | Dedupe row in the same transaction as the effect. Mutation: without it, guarded transitions still kept state correct. Dedupe = cheap and explicit; guards = safe. |
| One state machine, many reporters | 🟡 | `applyOutcome` | Webhook, direct answer, reconciliation: all go through one guarded function, so order and repetition don't matter. |
| Compensating actions in practice | 🟡 | FR-19 path | Can't un-take money inside our transaction: decide (cancel) in the transaction, refund after commit, confirm the refund by webhook. |
| Backstops reveal their cost | 🟢 | `UNIQUE(event_seat_id)` mutation | Without the seat check, the constraint still prevented a double sale, but as a 500 with money stranded. A backstop is a last line, not the design. |
| Leases for work that spans an external call | 🟢 | `claimDue`, `next_reconcile_at` | `SKIP LOCKED` only protects for one statement; the lease (a future timestamp, committed before the call) protects for the whole gateway call, with no lock held. A crashed worker's lease just runs out. Mutation: without it, 19 gateway calls instead of 10, still correct: a lease is efficiency when everything else is idempotent. |
| Exponential backoff in SQL | 🟡 | `claimDue` | `least(max, base * 2^attempts)` computed in the claim itself, so the schedule lives in the row. No separate retry queue to disagree with it. |
| "Not found" needs a deadline | 🟡 | `reconcileOne` | Gateway has no charge: resubmit (same key) while the hold window is open; fail only after it closes. Even then a late arrival is caught, since success after failure is refunded. |
| Never give up automatically | 🟡 | ADR-014 §5 | An attempt limit that marks `failed` is the M1 bug again, just later. Escalate to a human (monitoring) instead. |
| Ledger check across systems | 🟢 | `ledgerCheck` in `reconciliation.test.ts` | Compare what the gateway kept with what we think succeeded, one entry per charge. It caught M2 (a new key on resubmit = a double charge), which our own invariants could not see. |
| Fault injection in a fake dependency | 🟡 | `SimulatedGateway` switches | `dropRequests`, `arrivalDelayMs`, `failRefunds`, and call counters make outages, slow answers and late arrivals reproducible in tests. The fake is only useful if it can fail the way the real thing does. |
| Metrics and label cardinality | 🟡 | `src/lib/metrics.ts` | Each distinct label value is a separate time series: label by route template and outcome, never by id. A test asserts no id appears in the output. |
| Counters, gauges, histograms | 🟡 | `createMetrics` | Counters only go up (use `rate()`); gauges are read at scrape time (`collect()`); histograms give percentiles at query time via buckets, so put the buckets near the targets. |
| Coordinated omission | 🟡 | `load/lib.js`, arrival-rate executors | Looping users wait for slow responses, so a slow server gets less load and the tail looks better than it is. Send requests on a clock; report `dropped_iterations` when the generator can't keep up. |
| Queueing near saturation | 🟢 | Seat map at 30/s: p95 50 ms, 1,704 ms, 253 ms across 3 runs | Below capacity, latency is flat; near it, small bursts create queues that drain slowly, so runs vary wildly; past it, the queue grows without bound (p95 in seconds). One passing run near the limit proves nothing. |
| Find which resource is saturated before optimising | 🟢 | Baseline report, "Where the time goes" | The seat map was 84.5% of DB time, but Postgres sat at ≤53% CPU while Node hit 169%. Making the query faster or caching in Redis wouldn't fix CPU spent serialising JSON in Node. A share of DB time is not the same as DB load. |
| Little's law and pool waits | 🟡 | `seatlock_db_pool_connections{state="waiting"}` peaked at 788 | Connections busy = throughput × time each is held. A busy event loop stretches the time between a transaction's statements, so each connection is held longer and requests queue for the pool, not in Postgres. Seat claim stayed ≤46 ms while the hold request reached 4.85 s. |
| Correctness under load | 🟢 | `load/after-run.ts` | Invariants after every run. Overloaded runs got slow, never wrong: the 463 orders pending when the 40/s funnel ended all confirmed afterwards. |
| Feedback loops in clients | 🟡 | Funnel at 40/s: 50,944 polls | Slower confirmations → more customers waiting → more polls → slower everything. Back-off hints (`Retry-After`) or push break the loop. |
| Trust the database, not the load generator | 🟢 | Funnel 40/s: k6 said 0 unconfirmed, the DB said 463 pending | k6 does not count iterations it stops at the end of a run. Cross-check outcomes against the system of record. |
| Profile before you fix | 🟢 | 8b profile table | The baseline guessed "JSON serialisation". The profile said `JSON.stringify` takes 1 ms; turning 5,000 rows into objects takes about 10 ms. The fix (cache the bytes) skips both, but a different fix (a faster serialiser) would have done nothing. |
| Caching with an allowed staleness | 🟡 | `seat-map-cache.ts`, FR-5, ADR-015 | Cache only what the spec allows to be stale, and keep the guarantee where writes happen (row locks). Authorization stays per request, before the cache. |
| Cache stampede and single flight | 🟢 | `inFlight` map | When an entry expires under load, every waiting request would rebuild it at once. Share the in-flight promise. Mutation: 50 rebuilds instead of 1; in production, 9.3% of lookups were "shared". |
| Bound staleness from the snapshot time | 🟡 | `expiresAt: startedAt + ttlMs` | Data is as old as the moment it was read, not the moment the rebuild finished. |
| In-process cache vs Redis | 🟡 | ADR-015 | A remote cache adds a network hop plus a service and its failure modes. Use it when instances must share state. Per-read staleness doesn't need sharing. |
| A/B on the same machine, and a quiet machine | 🟢 | 8b report, "a measurement that went wrong" | A browser using two cores made an unchanged code path look 20× slower, and probably made the whole baseline pessimistic. Record the load average; compare interleaved runs, never against another day's numbers. |
| Find the next limit after a fix | 🟡 | 640/s, API at one core | Every fix moves the bottleneck. With the cache, the limit is writing 800 KB per response on one thread, and the load generator starts to matter too. |
| Token bucket vs fixed window | 🟢 | `src/lib/token-bucket.ts`, unit test "no window boundary" | A fixed window lets a client send the full limit at :59 and again at :00. A bucket refills continuously, so the burst is capped at `capacity`, with two numbers stored per key and lazy refill (no timers). |
| Choosing a rate-limit key | 🟢 | `login` policy, victim-lockout test | The key decides who pays for whose behaviour. By email alone, an attacker locks the victim out; by IP alone, one NAT'd campus shares a budget. IP + email for login, plus a looser IP-only limit against stuffing. Mutation: keying by email alone failed the victim test. |
| Limit before the expensive or revealing step | 🟡 | middleware order in `auth.routes.ts` | The limiter runs before argon2 and before the credentials check, so a correct password counts too and a 429 says nothing about whether the guess was right. |
| Trusting proxy headers | 🟢 | `TRUST_PROXY_HOPS`, spoofing test | `X-Forwarded-For` is written by the client unless a proxy you control overwrites it. Trust exactly as many hops as you have. Mutation: `trust proxy: true` let one client pick a new IP per request. |
| Least privilege for operators | 🟡 | `admin:promote`, `listUnresolvedForAdmin` | The role is granted outside the API, and admin queries are separate, explicit methods, so the owner-scoped ones are never loosened. A role lives in the JWT, so promotion takes effect at the next login. |
| Code-first API contracts | 🟢 | `src/http/openapi/`, ADR-017 | Generate the document from the schemas that validate requests, so inputs cannot drift. Responses need their own schemas, held to reality by tests. A hand-written spec has nothing to keep it true. |
| Contract tests and coverage of the contract | 🟢 | `openapi.test.ts` | Parse every real response with its documented schema, strictly, and fail if a documented response was never produced. Mutations: an extra field, a renamed field, a wrong nullability and an undocumented route each failed. |
| Input vs output schemas | 🟡 | `io: 'input'` in `document.ts` | A field with a default is optional to send but always present after parsing; a transform changes the type. Document what the client sends, not what the server sees. |
| Evidence that can fail | 🟢 | `scripts/proof.ts` | A scoreboard must go red when the guarantee breaks, and a renamed test must show "NOT FOUND", not pass. Removing the row lock turned four criteria red. |
| Where concurrency actually happens | 🟢 | `demo.service.ts`, ADR-018 | 50 fetches from a browser are not 50 concurrent requests: HTTP/1.1 allows 6 connections per site. Concurrency at the database is also capped by the pool (10): the rest queue for a connection. A demo of a race must create the race where it can really happen. |
| Does the test still test the race? | 🟢 | `holds-release.test.ts` (`grabberWins > 0`), `expiry-concurrency.test.ts` | A race test that never overlaps passes vacuously. Assert that both sides actually did work. |

## Revisit list

- Post-MVP demo: without the row lock, why was the first race's result correct (1 winner) and every later race wrong (5 winners)? What does that say about tests that run a race only once?
- Post-MVP demo: in the timeline, the losers finish one after another, not all at once. Which two queues are they waiting in (the row lock and the pool)? How would the picture change with `DB_POOL_MAX=50`?

- Phase 9b: a teammate adds `refundedAt` to the order response. Which test fails first, and what exactly must they change to make it pass? Would a client reading the old document break?
- Phase 9b: why are request schemas converted with `io: 'input'`? What would the document claim about `role` on registration with `io: 'output'`, and why would that be wrong for a client?
- Phase 9b: pick one row of `failure-modes.md` and explain, statement by statement, why the protection works.

- Phase 9a: an attacker fails five logins for `ann@example.com` from their laptop. Narrate what happens to the attacker's sixth attempt and to Ann's login from home, through `rateLimit` and the bucket. Then do the same with the login key set to the email alone.
- Phase 9a: why does the API ignore `X-Forwarded-For` by default? Deploy behind one proxy with `TRUST_PROXY_HOPS=0`: what goes wrong? With 2?
- Phase 9a: with three API instances behind a load balancer, what is the real login limit? What would change if the buckets moved to Redis, and could losing Redis ever cause a double booking?

- Phase 8b: walk through 50 requests arriving within 2 ms of an expired seat-map entry: which one builds, what the other 49 await, and what happens if the build throws.
- Phase 8b: why must the visibility check stay outside the cache? Construct the leak the mutation found.
- Phase 8b: the baseline said NFR-4 failed at 30/s; the A/B said `master` holds at 40/s. Which number would you put on a CV, and why?

- Phase 8a: why does the seat-map p95 jump from about 50 ms to several seconds between 30 and 40 requests per second, instead of rising smoothly? Use the API CPU numbers and a single-threaded event loop to explain it.
- Phase 8a: during the PEAK=200 drop, seat claiming took ≤46 ms but the hold request took up to 4.85 s. Where did the rest go? Would raising `DB_POOL_MAX` from 10 to 50 fix it? What would you measure to find out?
- Phase 8a: ADR-008 says to consider Redis when seat-map reads are a top database cost. They are, at 84.5%. Why is "add Redis" still not the obvious answer?

- Phase 7b walkthrough: Ann's `createCharge` times out, but the gateway did charge her, and the webhook is lost. Narrate what each part of the system believes over the next few minutes (`submit`, the lease, `claimDue`, `getCharge`, `applyOutcome`), and what Ann sees at each step. Then do the same with M1 applied, and point to the exact moment the money is stranded.
- Phase 7b: two reconcilers start at the same instant. Why does each get different payments, and why would they still end up correct if the lease were removed? What does the lease buy, then?
- Phase 7b: why is it safe to fail a payment the gateway has never heard of *only* once the hold window has closed? What could go wrong if we failed it while the window was still open?

- Phase 7a walkthrough: Ann's hold expired; her success webhook and Ben's hold request arrive together. Narrate both orders (who locks the seat first) through `lockSeatsOfOrder` and `claimWithRowLocks`, and say what each customer ends up with, including Ann's money.
- Phase 7a: why must the webhook route be mounted before `express.json()`? What exactly would break, and would tests notice?

- Phase 6 walkthrough: Ann sends the same checkout twice, 1 ms apart. Narrate both transactions through `claimKey`: which one gets the advisory lock, what the other sees, and what Ann's retry a second later gets. Then: why is it safe that the lock is released at COMMIT?
- Phase 6: why does removing the hold guard still give one order? What exactly happens to the second transaction, statement by statement, until the unique violation?

- Phase 5 walkthrough: a seat's hold has just expired. A customer is claiming it while the sweeper's batch reaches the same row. Narrate both orders (customer first, sweeper first) and explain why the seat never ends up `available` under a live hold. Hint: what does Postgres do with the sweeper's `WHERE` after the row lock is released?
- Phase 5: why did removing only `SKIP LOCKED` still give 0 deadlocks? What would the sweeper do to customer latency in that version?

- Phase 4 walkthrough: with two users requesting {A12, A13} and {A13, A12}, narrate both transactions statement by statement under `claimWithRowLocks`, and then under the "lock one seat at a time" experiment. Where exactly does the deadlock form, and how does Postgres resolve it?
- Phase 3 walkthrough: explain why five concurrent `POST /publish` calls yield exactly one 200 without any explicit lock (what does the second `UPDATE` do while the first is uncommitted?). This is the bridge to Phase 4.
- Phase 2 walkthrough: trace a register request from `auth.routes.ts` to the `INSERT` and back, including what happens when two arrive at once. Then explain why `requireRole` alone will not be enough to protect an organizer's event in Phase 3.
- Phase 1 walkthrough: be able to explain why the error handler must be registered last, and what happens to a request when the database is down (trace it through `/health`).
- Write a second locking approach yourself before reading the Phase 4 implementation of the conditional `UPDATE`.
- Why can't "unique among unexpired holds" be a partial unique index? (ADR-001)

## Session log

- **2026-12-24: Post-MVP docs page and race demo.**
  - Swagger UI at `/docs`, and a race demo at `/demo` that runs N hold attempts at once on the server and draws a timeline.
  - A mutation probe showed that the first race in a process can miss a broken lock (the pool was still warming up), so the test races five times.

- **2026-12-23: Phase 9b contract and proof.**
  - Generated the OpenAPI document from the request schemas, wrote strict response schemas, and tested validity, route parity and contracts.
  - Built `npm run proof` as a scoreboard over the existing tests, and checked it goes red when the row lock is removed.
  - Wrote the failure-mode table. Writing it caught documented error statuses that did not match the code (publishing a past event is 422, not 409).

- **2026-12-23: Phase 9a rate limits and admin.**
  - Wrote a token bucket with a fake clock to test its maths, and five limits on the endpoints that cost something when abused.
  - The login key (IP + email) came from the victim-lockout attack; mutation tests confirmed both it and the proxy-trust default matter.
  - Admin is created by an operator script and has one view: payments that need a human (ADR-016).

- **2026-12-22: Phase 8b seat-map cache.**
  - Profiled the seat map: turning rows into objects, not serialising, was the cost.
  - Added an in-process 1 s cache of the response bytes, with single flight and a per-request visibility check.
  - A busy browser corrupted a set of runs. That led to an A/B method on a quiet machine with the load average recorded, and a correction to the baseline.
  - Result: NFR-4 went from 40 to 640 reads per second. Redis is still not needed (ADR-015).

- **2026-12-22: Phase 8a observability and baseline.**
  - Built Prometheus metrics (a per-app registry, scraped on an internal port) and opt-in Grafana.
  - Wrote k6 scenarios with arrival-rate executors, plus a seed script and after-run invariant checks.
  - Baseline: NFR-3 holds at 100 customers/s and NFR-4 at 20 reads/s on this laptop. The limit is Node's CPU and the connection-pool queue, not Postgres or row locks.
  - The metrics tests caught route labels losing their prefix on error responses.

- **2026-12-21: Phase 7b uncertainty.** Timeouts become `unknown`; a leased reconciler (`next_reconcile_at`, `SKIP LOCKED`, exponential backoff) asks the gateway and applies the answer through `applyOutcome`. A ledger check compares the gateway's charges with ours. Mutations: a timeout recorded as `failed` stranded money; a new key on resubmit charged twice; no lease only wasted calls.

- **2026-12-21: Phase 7a payments.** Gateway behind an interface, payments submitted after commit with an idempotency key, HMAC webhooks with in-transaction dedupe, FR-18/19/20 through one guarded `applyOutcome`. Mutations showed dedupe vs guards vs the booking constraint each catch something different; removing two of them sold a seat twice.

- **2026-12-18: Phase 6 checkout and idempotency.** Orders with price snapshots, idempotency keys in the same transaction, three-layer protection measured by mutation. Found two real bugs: microseconds lost through JS `Date` (since Phase 4), and a 500 when checkout waited across its hold's expiry.

- **2026-12-17: Phase 5 expiry.** Release with seats-first lock order; batched `SKIP LOCKED` sweeper; proved correctness with the sweeper off and deadlock-freedom with it flat out; mutation tests showed which guard does what (ADR-011).

- **2026-12-14: Phase 0 design review.** Covered race conditions, row locking, the payment-after-expiry race, read-time expiry, and modeling availability per event. Decisions recorded in ADR-001 to ADR-008.
- **2026-12-16: Phase 4 seat holds.** Broke it first (naive: 20/20 winners), fixed with sorted row locks, proved with 100×50-user races and an invariant checker, measured deadlocks, compared against conditional updates (ADR-010).
- **2026-12-16: Phase 3 venues, events, and seats.** Ownership in queries, composite foreign keys, conditional updates, effective status, keyset pagination. Mutation-tested three guards, and caught a silent Drizzle SQL bug through a failing test.
- **2026-12-15: Phase 2 auth.** Users, argon2id, JWTs, auth middleware. First concurrency test (duplicate sign-ups), verified by removing the constraint and watching it fail.
- **2026-12-14: Phase 1 skeleton.** Built the project foundation: config validation, error format, request IDs, pool, migrations, health, graceful shutdown, real-database tests, Docker, CI.
