# Phase 8b: seat-map cache, before and after

- Date: 2026-12-22
- Change: an in-process cache of the serialised seat-map response, per event, for `SEAT_MAP_CACHE_MS` (default 1 s), with single flight. The visibility check is now 1 query instead of 3. See [ADR-015](../decisions/015-seat-map-cache-and-redis.md).
- Machine: as in the [baseline](baseline.md) (i5-1035G1, 4 cores and 8 threads, 7.5 GiB, everything on one laptop).
- Raw data: `results/ab-*`. The 1-minute load average before each of these runs was 0.8–2.4, logged on screen. These files predate `run.sh` storing it; later runs record it in `<label>-db.json`.

## First, a measurement that went wrong

The first set of "after" runs showed the PEAK=100 ticket drop at **p95 1.9–2.7 s**, where the baseline had 30–164 ms. The hold path does not use the seat-map code, so this was suspicious. The machine was busy: a web browser was using about 190% CPU, and the load average was 6.7–7.7 between runs. Those runs were discarded.

After the browser was closed (load average about 1–2), the same ticket drop gave a p95 of 6–122 ms.

A quiet machine also changes the "before" number. The original `master` code, rebuilt and rerun on the quiet machine, holds NFR-4 at 40 reads per second. The baseline put that at 20, with 30 already failing. The baseline's machine state was not recorded, so it cannot be proven what was running then. But its numbers are clearly pessimistic, and the baseline report now says so.

The lesson is in the [README](README.md): the load average is now recorded before every run. All comparisons below are A/B: the same machine, the same session, the code or a single setting changed, and runs interleaved within about an hour.

## Where the seat map's time went (profiled before the fix)

These are single requests for the 5,000-seat event, timed from Node against the load database (200 samples after 20 warm-up requests).

| Step | p50 | p95 |
|---|---|---|
| Raw `pg` query, rows as objects | 10.2 ms | 16.0 ms |
| Drizzle `seatMap` (query + row mapping) | 14.9 ms | 23.3 ms |
| `findVisible`, the old visibility check (3 queries) | 2.5 ms | 4.6 ms |
| `JSON.stringify` of the 800 KB response | **0.95 ms** | 2.4 ms |
| Alternative: Postgres builds the JSON (`json_agg`, `::text`) | 18.9 ms | 29.2 ms |

Postgres executes the query in about 5 ms (`pg_stat_statements`). The rest is Node turning 5,000 rows into objects: about 5 ms in `node-pg` and about 5 ms in Drizzle. Serialising is cheap. So the baseline's guess ("JSON serialisation") was wrong in detail: the cost is turning rows into objects, not serialising them. Building the JSON in Postgres gives an identical body, but it is slower end to end and moves the work onto the shared database, so it was rejected.

## Seat map (NFR-4: p95 < 100 ms), the same quiet machine

Times in ms.

| Build | Rate | Run | Requests | p50 | p95 | p99 | Max | Dropped | NFR-4 |
|---|---|---|---|---|---|---|---|---|---|
| `master` (no cache, old visibility check) | 30/s | 1 | 1801 | 19.2 | 26.6 | 34.3 | 81.1 | 0 | pass |
| `master` (no cache, old visibility check) | 40/s | 1 | 2401 | 18.8 | 27.7 | 48.3 | 129 | 0 | pass |
| `master` (no cache, old visibility check) | 40/s | 2 | 2401 | 18.9 | 27.5 | 40.9 | 96.1 | 0 | pass |
| `master` (no cache, old visibility check) | 50/s | 1 | 3001 | 27.2 | 58.8 | 79.7 | 162 | 0 | pass |
| `master` (no cache, old visibility check) | 50/s | 2 | 3001 | 25.5 | 117 | 190 | 594 | 0 | FAIL |
| This PR, cache off | 20/s | 1 | 1201 | 16.8 | 20.5 | 23.4 | 31.1 | 0 | pass |
| This PR, cache off | 20/s | 2 | 1201 | 17.6 | 23.6 | 29.1 | 55.6 | 0 | pass |
| This PR, cache off | 20/s | 3 | 1201 | 17.5 | 23.6 | 30.7 | 46.6 | 0 | pass |
| This PR, cache off | 30/s | 1 | 1801 | 17.7 | 24.7 | 31.0 | 45.0 | 0 | pass |
| This PR, cache off | 30/s | 2 | 1801 | 17.6 | 24.2 | 31.0 | 42.9 | 0 | pass |
| This PR, cache off | 30/s | 3 | 1801 | 17.6 | 24.8 | 32.3 | 86.8 | 0 | pass |
| This PR, cache off | 40/s | 1 | 2401 | 19.9 | 46.8 | 74.3 | 119 | 0 | pass |
| This PR, cache off | 50/s | 1 | 3001 | 18.2 | 63.2 | 85.8 | 216 | 0 | pass |
| This PR, cache off | 60/s | 1 | 3346 | 2918 | 5815 | 6004 | 6503 | 255 | FAIL |
| This PR, cache off | 80/s | 1 | 3443 | 8507 | 34131 | 36975 | 37800 | 1358 | FAIL |
| This PR, cache on (1 s) | 240/s | 1 | 14401 | 1.7 | 2.9 | 13.5 | 57.8 | 0 | pass |
| This PR, cache on (1 s) | 240/s | 2 | 14401 | 1.6 | 2.7 | 12.6 | 32.8 | 0 | pass |
| This PR, cache on (1 s) | 240/s | 3 | 14400 | 1.6 | 2.7 | 12.8 | 33.5 | 0 | pass |
| This PR, cache on (1 s) | 320/s | 1 | 19200 | 1.6 | 2.9 | 13.9 | 42.4 | 0 | pass |
| This PR, cache on (1 s) | 320/s | 2 | 19201 | 1.6 | 2.8 | 14.0 | 35.6 | 0 | pass |
| This PR, cache on (1 s) | 320/s | 3 | 19200 | 1.6 | 2.8 | 13.2 | 28.2 | 0 | pass |
| This PR, cache on (1 s) | 480/s | 1 | 28801 | 1.6 | 6.3 | 18.7 | 69.6 | 0 | pass |
| This PR, cache on (1 s) | 640/s | 1 | 38401 | 1.9 | 20.0 | 114 | 632 | 0 | pass |
| This PR, cache on (1 s) | 640/s | 2 | 38401 | 2.5 | 43.3 | 103 | 1466 | 0 | pass |
| This PR, cache on (1 s) | 640/s | 3 | 38401 | 1.9 | 22.8 | 64.1 | 447 | 0 | pass |
| This PR, cache on (1 s) | 800/s | 1 | 48001 | 124 | 231 | 273 | 2807 | 0 | FAIL |

| | Highest rate that passed every run | First failure |
|---|---|---|
| `master` | 40/s (2 of 2) | 50/s (1 of 2 failed) |
| This PR, cache off | 50/s (1 of 1) | 60/s |
| This PR, cache on | **640/s (3 of 3)** | 800/s |

- **The cache raises the sustainable seat-map rate about 13-fold** (from about 50 to 640 reads per second), and at 320/s the p95 falls from "not possible" to 2.8 ms.
- **The smaller visibility check** contributes only a few ms per request.
- **At 640/s the API sits at about one core** (95–105%). Each hit still writes 800 KB to a socket, so that is the next limit.
- **The load generator is becoming a factor.** It used 35–52% CPU at 480–800/s on the same laptop, and a 640/s attempt during the busy period produced no k6 summary at all.

**The cache did what it was designed to do:**
- **Postgres built the map about once a second.** During a 640/s run it built it 75 times in 75 s. With the cache off at 50/s, it built it 3,153 times for 3,151 requests.
- **Lookups over 70 minutes of runs** (`seatlock_seat_map_cache_total`): 90.4% hits, 9.3% shared, 0.36% misses.
- **What "shared" means:** those requests arrived while a rebuild was running, and waited for it. Without single flight, each would have started its own rebuild: about 27 times more rebuilds.

## Ticket drop (NFR-3), checking for regressions

Peak 100 new customers per second; times in ms.

| Build | Run | Hold requests | p50 | p95 | p99 | Max | Won | Deadlocks | Invariants |
|---|---|---|---|---|---|---|---|---|---|
| This PR, cache off | 1 | 11980 | 3.1 | 10.9 | 23.1 | 104 | 1833 | 0 | hold |
| This PR, cache off | 2 | 11943 | 3.4 | 122 | 295 | 373 | 1810 | 0 | hold |
| This PR, cache off | 3 | 11865 | 2.8 | 5.8 | 8.4 | 31.5 | 1866 | 0 | hold |
| This PR, cache on | 1 | 11889 | 2.6 | 6.0 | 9.4 | 66.7 | 1810 | 0 | hold |
| This PR, cache on | 2 | 11867 | 2.8 | 6.0 | 9.0 | 55.4 | 1846 | 0 | hold |
| This PR, cache on | 3 | 11871 | 2.7 | 5.9 | 10.7 | 61.7 | 1869 | 0 | hold |

No regression. The hold path is unchanged, and invariants held after every run. Cache-off run 2 (p95 122 ms) is within the run-to-run spread seen in the baseline.

## Mutation tests

| Mutation | Result |
|---|---|
| No single flight | 50 concurrent cold requests rebuilt the map **50** times instead of 1 (integration test); the unit test failed too |
| Expiry measured from the end of a rebuild, not its start | The staleness test fails: a slow rebuild would serve data older than the TTL |
| Visibility checked only when rebuilding | A draft's cached map was served to an anonymous user |

## What changed for customers

- A seat map can be up to 1 s old (FR-5).
- A customer who picks a seat that was taken within that second gets a 409 and chooses again, exactly as when two people click at once.
- The guarantee itself is untouched: holds are decided under row locks (ADR-002), and the after-run invariant checks passed for every run in this report.
