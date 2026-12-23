# Performance testing

How SeatLock is load-tested, and how to reproduce the numbers. Results: [baseline report](baseline.md) (8a) and the [seat-map cache before/after](seat-map-cache.md) (8b).

## What runs where

Everything runs in Docker Compose on one machine:

- the API (the production image),
- Postgres with `pg_stat_statements`,
- Prometheus and Grafana (optional),
- k6.

The API uses a separate database, `seatlock_load`, which is wiped before every run. Dev and test data are never touched.

| Piece | Where | What it is for |
|---|---|---|
| `load/seed.ts` | Node, on the host | Wipes `seatlock_load` and creates one published 5,000-seat event plus N customers with valid tokens. Writes them to `load/.data/seed.json` (gitignored). |
| `load/seat-map.js` | k6 | NFR-4: seat-map reads at a fixed rate |
| `load/ticket-drop.js` | k6 | NFR-3: a crowd competing for the front rows of one event |
| `load/funnel.js` | k6 | Hold → checkout → poll until confirmed |
| `load/after-run.ts` | Node, on the host | Checks invariants, tallies what the run did, and lists the most expensive queries (`pg_stat_statements`) |
| `load/run.sh` | shell | Runs seed → scenario → after-run, and writes `docs/performance/results/<label>.json` and `<label>-db.json` |

## Running it

```sh
# 1. The stack on the load database. Add --profile observability for Prometheus + Grafana.
SEATLOCK_DB=seatlock_load RATE_LIMITS_ENABLED=false docker compose --profile observability up -d --build

# 2. One run. The label names the result files.
load/run.sh seat-map    my-seat-map-run    -e RATE=20
load/run.sh ticket-drop my-drop-run        -e PEAK=100
load/run.sh funnel      my-funnel-run      -e RATE=10

# More customers for big drops (PEAK=200 needs about 9,500):
LOAD_CUSTOMERS=10000 load/run.sh ticket-drop my-big-drop -e PEAK=200

# 3. Watch it live: Grafana on http://localhost:3001 (dashboard "SeatLock"), Prometheus on :9090.
# 4. Back to normal development:
docker compose --profile observability down && docker compose up -d db
```

The first time on an existing Docker volume, `migrate` fails because `seatlock_load` doesn't exist yet. Run `npm run load:seed` once, then `up` again. New volumes get the database from `docker/postgres/init/02-create-load-database.sql`.

A k6 exit code of 99 means a threshold failed. That is a result, not a crash: `run.sh` still runs the after-run checks.

## How the numbers are kept honest

- **Requests arrive on a clock** (`constant-arrival-rate`, `ramping-arrival-rate`), not from a fixed number of looping users. Looping users wait for each slow response before sending the next request, so a slow server receives *less* load and the tail looks better than it is (coordinated omission). When k6 cannot keep up with the target rate, it reports `dropped_iterations`. The report includes them.
- **Warm-up is excluded.** Each run starts with 15 s of seat-map reads at 10/s, which claim nothing. Reported numbers come only from sub-metrics tagged `{scenario:main}`.
- **No password hashing during the test.** Customers are created by the seed with tokens from the API's own token service. Signing up during the test would mean measuring argon2 (ADR-007).
- **Correctness under load is part of the result.** After every run, `after-run.ts` checks the database invariants (no seat held twice, none sold twice, money matches bookings). Every run in the report passed.
- **Repeat the runs near a limit.** One run near saturation proves little. The report shows 3 runs wherever the result was close to a threshold.
- **Check the machine is quiet, and record it.** `run.sh` prints the load average before each run and stores it in `<label>-db.json`. A browser using two cores once turned a 6 ms p95 into 2 s. Compare only runs taken under the same conditions, interleaved (A/B), not against numbers from another day.
- **Name the machine, and its limits.** k6, the API, Postgres and Prometheus share one laptop, so the load generator competes with the server for CPU. Numbers are for comparing changes on this machine, not a capacity promise for production hardware.

## Metrics

The API exposes Prometheus metrics on its own port (`METRICS_PORT`, default 9464). In Docker it is reachable only on the compose network. The metric definitions are in `src/lib/metrics.ts`:

- **HTTP:** a latency histogram by method, route template and status.
- **Holds:** attempts by outcome (`held`, `conflict`, `replayed`, `active_hold_exists`, `lock_timeout`, `rejected`, `error`), and seat-claim time by outcome. Claim time includes waiting for row locks.
- **Transactions:** retries (deadlock, serialization) and lock timeouts.
- **Payments:** outcomes and reconciler actions, plus gauges for unresolved payments and the highest reconcile attempt count (ADR-014's alert signal).
- **Connection pool:** total, idle and waiting connections.
- **Process:** Node process metrics with the `seatlock_` prefix (CPU, memory, event-loop lag, GC).
