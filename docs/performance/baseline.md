# Baseline performance report (Phase 8a)

> **Correction (Phase 8b).** These runs are pessimistic. The load average was not recorded, and the machine was probably busy with other work. Rerun on a quiet machine, the same `master` code holds NFR-4 at 40 seat-map reads per second, not 20, and the ticket drop's p95 is 6–122 ms. Read this report for the method and the shape of the problem, and the [8b report](seat-map-cache.md) for the corrected A/B numbers. The analysis of where time goes still stands, except that the seat map's Node cost is mostly turning rows into objects, not `JSON.stringify` (profiled in 8b).

- Date: 2026-12-22
- Code: `feat/observability` (Phase 7 complete, plus metrics). Nothing has been optimised yet.
- Raw data: [`results/`](results/). Each `<label>.json` is a k6 summary; `<label>-db.json` holds the invariant result, the final database state and the top queries.
- How to reproduce: [README](README.md).

## Machine

| | |
|---|---|
| CPU | Intel Core i5-1035G1 (4 cores, 8 threads, 1.0 GHz base), laptop |
| Memory | 7.5 GiB |
| OS | Linux 7.0.0-44, Docker 29.4.1 (native, no VM) |
| Software | Node 26.15.1, PostgreSQL 18.7, k6 2.4.0, Prometheus 3.17.0 |
| API | One instance, production image, `DB_POOL_MAX=10` (the default), `LOG_LEVEL=info` |

k6, the API, Postgres, Prometheus and Grafana all ran on this one laptop. The load generator takes CPU away from the server it is measuring, so the absolute numbers are pessimistic. Use them to compare changes on this machine, not as production capacity.

## Results

### NFR-4: seat map of a 5,000-seat event (target p95 < 100 ms)

The response is 789 KiB of JSON. Each run is 60 s at a fixed rate after a 15 s warm-up. Times are in ms.

| Rate | Run | Requests | p50 | p95 | p99 | Max | Dropped | NFR-4 |
|---|---|---|---|---|---|---|---|---|
| 10/s | 1 | 601 | 22.8 | 29.8 | 36.3 | 54.0 | 0 | pass |
| 20/s | 1 | 1201 | 23.9 | 76.8 | 236 | 831 | 0 | pass |
| 20/s | 2 | 1201 | 33.2 | 51.8 | 86.4 | 174 | 0 | pass |
| 20/s | 3 | 1201 | 25.7 | 44.6 | 55.0 | 66.2 | 0 | pass |
| 30/s | 1 | 1800 | 22.1 | 49.8 | 75.8 | 134 | 0 | pass |
| 30/s | 2 | 1776 | 132 | 1704 | 2138 | 2589 | 25 | FAIL |
| 30/s | 3 | 1801 | 25.2 | 253 | 372 | 886 | 0 | FAIL |
| 35/s | 1 | 1899 | 4191 | 7676 | 7896 | 8645 | 201 | FAIL |
| 40/s | 1 | 2310 | 2465 | 3382 | 3562 | 3807 | 91 | FAIL |

**On this machine, NFR-4 holds up to 20 seat-map reads per second (3 of 3 runs). It is unreliable at 30 (1 of 3) and fails beyond that.** Container CPU sampled 40 s into each of the first runs:

| Rate | API | Postgres |
|---|---|---|
| 10/s | 20% | 11% |
| 20/s | 44% | 15% |
| 30/s | 80% | 32% |
| 40/s | 169% | 53% |

### NFR-3: ticket drop (target hold p95 < 200 ms)

**Setup:**
- Customers arrive on a ramp to `PEAK` new customers per second over 10 s, stay at the peak for 40 s, then ramp down over 5 s.
- Each customer wants 1–4 adjacent seats, usually near the front (the seat position is drawn from u³), and tries up to 3 times.
- A 409 "seats unavailable" is a correct answer, so it is counted as a conflict, not a failed request.

Times are in ms.

| Peak | Run | Hold requests | p50 | p95 | p99 | Max | Won | Conflicts | Gave up | Dropped | Seats held | Deadlocks | NFR-3 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 50/s | 1 | 5300 | 6.3 | 13.9 | 18.4 | 85.4 | 1361 | 3939 | 1013 | 0 | 3091 | 0 | pass |
| 100/s | 1 | 11897 | 6.3 | 120 | 224 | 296 | 1816 | 10081 | 2933 | 0 | 3855 | 0 | pass |
| 100/s | 2 | 11976 | 6.5 | 164 | 288 | 358 | 1825 | 10151 | 2924 | 0 | 3844 | 0 | pass |
| 100/s | 3 | 11916 | 6.3 | 30.2 | 46.9 | 167 | 1836 | 10080 | 2913 | 0 | 3887 | 0 | pass |
| 200/s | 1 | 23270 | 1121 | 1877 | 2418 | 2495 | 2146 | 21124 | 6504 | 849 | 4305 | 0 | FAIL |

**On this machine, NFR-3 holds at a peak of 100 new customers per second (3 of 3 runs, about 11,900 hold requests in 55 s, retries included). It fails at 200.**

At every load:
- 0 deadlocks, 0 lock timeouts, 0 unexpected responses
- invariants hold after every run

A first attempt at PEAK=200 loaded the system (Prometheus shows its pool queue at 09:51–09:52) but saved no k6 summary. The cause wasn't captured, so that run is not reported. The run above is the repeat.

"Gave up" means a customer lost all 3 attempts. That comes from how the scenario models demand (everyone wants the front), not from a fault: about 1,100 back seats were still free at the end of each PEAK=100 run.

### Funnel: hold → checkout → confirmation

| Rate | Hold p95 | Checkout p50 / p95 | Order poll p95 | Order polls | Confirmed in run | Time to confirm p50 / p95 | Dropped | Orders at end of run |
|---|---|---|---|---|---|---|---|---|
| 10/s | 12.3 ms | 9.9 / 20.6 ms | 6.1 ms | 1008 | 599 | 507 / 762 ms | 0 | 599 confirmed |
| 20/s | 18.2 ms | 9.2 / 28.0 ms | 12.1 ms | 2395 | 1171 | 508 / 778 ms | 0 | 1171 confirmed |
| 40/s | 837 ms | 379 / 852 ms | 1312 ms | 49370 | 296 | 14506 / 73537 ms | 1363 | 463 pending_payment, 565 confirmed |

Time to confirm includes the simulated gateway's 500 ms webhook interval and the 250 ms polling interval, so it is an upper bound.

At 40/s the funnel collapsed. The "orders at end of run" column comes from the database, because k6 does not count iterations it stops at the end of a run. After the load stopped, all 1,028 orders confirmed, all 1,028 payments succeeded, and the invariants held. Overload made the system slow; it never made it wrong.

## Where the time goes

**1. The API's CPU is the first limit, not Postgres.**
- **Seat map:** the API reaches 80% CPU at 30 reads per second and 169% at 40, while Postgres stays at or below 53%.
- **Per request:** the main seat-map query averages 5–9 ms (`pg_stat_statements`), yet the median request takes about 23 ms even at low load.
- **Estimate (inferred from those two numbers, not profiled):** roughly 15+ ms per request is spent in Node. That covers mapping 5,000 rows, serialising 789 KiB of JSON and sending it.
- **Why the cliff:** that work runs on one thread, so the queue grows without bound once arrivals outpace it. This is why p95 jumps from about 50 ms to seconds between 30 and 40 reads per second.

**2. Requests queue for a database connection.** The `seatlock_db_pool_connections{state="waiting"}` metric peaked as follows:

| Run | Peak requests waiting |
|---|---|
| Ticket drop, PEAK=100 | 24 |
| Seat map, 30–40/s | 36–206 |
| Funnel, 40/s | 742 |
| Ticket drop, PEAK=200 | 788 |

- **Inside a transaction, claiming seats stays fast:** the worst 1-minute p95 of `seatlock_seat_claim_duration_seconds` was 46 ms.
- **The hold request as a whole reached a p95 of 4.85 s.**
- **So under overload, most of a request's time is spent waiting for one of the 10 pooled connections**, not inside Postgres.
- **How this follows from point 1:** connections busy = throughput × how long each is held. A busy event loop stretches the time between a transaction's statements, so each connection is held longer.

**3. Row-lock contention is cheap at these rates.** In the PEAK=100 ticket drop, the seat-claim `SELECT … FOR UPDATE` averaged 0.08 ms over 9,202 calls, with 0 deadlocks and 0 retries. This agrees with ADR-010: row locks are not where a ticket drop's latency goes.

**4. Polling makes overload worse.**
- **The loop:** in the funnel, each waiting customer polls every 250 ms. When confirmations slow down, more customers wait, so polls rise: 50,944 order reads at 40/s, against 3,566 at 20/s.
- **Each poll is cheap for Postgres** (0.08 ms), **but each costs the Node thread** a JWT check, two queries and a response.
- **The simulated gateway adds to it:** it delivers webhooks one at a time, so slow responses also slow confirmations. That part is the simulation's; a real gateway delivers in parallel.

## Top queries (pg_stat_statements)

| Scenario | Top query by total time | Share of DB time |
|---|---|---|
| Seat map 30/s | Seat-map select (5,000 rows, mean 5.3 ms) | 84.5% |
| Seat map 30/s | Seat counts by status (mean 0.9 ms) | 14.6% |
| Ticket drop 100/s | `INSERT INTO holds` (mean 0.23 ms) | 36.8% |
| Ticket drop 100/s | Seat-map select (warm-up reads) | 14.6% |
| Funnel 20/s | Seat-map select (warm-up) | 14.7% |
| Funnel 20/s | Checkout order-items insert, confirmation update | 10.7%, 9.5% |

Idempotency-key queries were never among the top 12 in any scenario.

## ADR-008: the Redis conditions, first look

ADR-015 in PR 8b will make the decision. The measurements so far:

| Condition | Evidence | So far |
|---|---|---|
| Seat-map reads are a top contributor to database load, or miss their latency target | They are 84.5% of database time when they dominate, **and** NFR-4 fails beyond about 20–30 reads per second. But the time is mostly spent **in Node**, not Postgres: Postgres stays at or below 53% CPU. | Met, but the bottleneck is the API's per-request work. A cache of the *serialised response* could help, in process or in Redis. Making Postgres faster would not. PR 8b must test the in-process option before adding Redis. |
| We run multiple instances and need shared rate limits | One instance; no rate limiting yet (Phase 9) | Not met |
| Idempotency-key lookups measurably load the database | Never in the top 12 queries | Not met |

## Candidates for the PR 8b fix

1. **Seat map: the largest gap against an NFR.** It fails at 30 reads per second, and the work is in the API. Options to measure:
   - build the JSON in Postgres (`json_agg`) and pass the text straight through, skipping per-row object mapping and `JSON.stringify`
   - a short-lived in-process cache of the serialised map per event (seconds), invalidated on writes or simply by its short lifetime
   - a more compact response format (an API change, so last)
2. **Connection pool size.** It is cheap to test, but the pool is mostly a symptom of the busy event loop, so a bigger pool may only move the queue into Postgres.
3. **Polling.** Return `Retry-After` on pending orders, or offer long-polling. This is a client contract change, better suited to Phase 9.

PR 8b will choose one, with before and after numbers from these same scenarios and the same invariant checks.
