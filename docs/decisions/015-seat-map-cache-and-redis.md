# ADR-015: Cache seat-map responses in process for 1 second; Redis still not needed

- Status: Accepted (evaluates ADR-008's Redis conditions)
- Date: 2026-12-22

## Context

The baseline load test ([baseline](../performance/baseline.md), [8b report](../performance/seat-map-cache.md)) found that the seat map of a 5,000-seat event was the clearest gap against an NFR:
- **The limit:** NFR-4 failed beyond about 40–50 reads per second on a quiet laptop.
- **Where the time goes:** each request costs about 15 ms of the API's single thread, turning 5,000 rows into objects (`node-pg` parsing plus Drizzle mapping). The query itself takes about 5 ms in Postgres.
- **Why it matters in a ticket drop:** thousands of people ask for the same map at the same moment.

ADR-008 deferred Redis until a measurement showed a problem it solves. Its first condition, "seat-map reads are a top contributor to database load or exceed their latency target", is now met. So we must decide how to fix the seat map, and whether that means Redis.

FR-5 already allows seat-map reads to be slightly stale. Double-booking is prevented when a hold is written, under row locks (ADR-002), never by what a customer saw.

## Decision

**1. Cache the serialised response, in process, per event, for `SEAT_MAP_CACHE_MS` (default 1000 ms).** The rules are in `src/modules/events/seat-map-cache.ts`:

- **Store bytes, not rows.** A hit writes a `Buffer` to the socket, with no parsing, mapping or stringifying.
- **Single flight.** While one request rebuilds an entry, the others wait for the same rebuild. An expiring entry under load must not turn into N identical queries (a cache stampede).
- **Staleness is measured from the snapshot.** The expiry counts from when the rebuild *started*, so a slow rebuild never serves data older than the TTL.
- **Bounded memory.** At most 100 events (about 80 MB worst case), least recently used evicted first. Failed rebuilds are not cached.
- **The visibility check runs on every request, before the cache.** A draft's map belongs only to its organizer. That check is now one indexed query (`isVisible`) instead of three.
- **`SEAT_MAP_CACHE_MS=0` turns the cache off.** Tests run with it off, so their seat-map assertions stay exact. `seat-map-cache.test.ts` tests it with the cache on.

**2. Redis is not adopted.** ADR-008's three conditions, measured:

| Condition | Measured | Verdict |
|---|---|---|
| Seat-map reads are a top DB contributor, or miss their latency target | Yes, before this change: 84–100% of DB time in seat-map runs, and NFR-4 failed past about 50/s. But the cost was in Node, and an in-process cache removed it: 640/s passes with Postgres building the map about once a second. | Solved without Redis |
| Multiple instances need shared rate limits | One instance; no rate limiting yet | Not met (revisit in Phase 9) |
| Idempotency-key lookups load the database | Never in the top 12 queries in any scenario | Not met |

**Why the in-process cache beats Redis here:**
- **Hit cost.** A Redis hit is a network round trip carrying 800 KB; an in-process hit is a memory read.
- **No shared state is needed.** FR-5 allows each *read* to be up to 1 s stale. Several API instances can each keep their own copy without coordinating: N instances mean N rebuilds per second per event, which Postgres handles easily (about 5 ms each).
- **One less thing to run.** No new service and no new failure mode. With Redis, the seat map would also have to decide what happens when Redis is down.

## Evidence

A/B on the same quiet machine (full tables in the 8b report):

| | Highest rate that passed every run | p95 at 320/s |
|---|---|---|
| `master` | 40/s | not reachable |
| This change, cache off | 50/s | not reachable |
| This change, cache on (1 s) | **640/s** (3 of 3) | **2.8 ms** |

- **Cache lookups:** 90.4% hits, 9.3% shared (they waited for a running rebuild), 0.36% misses.
- **Ticket drop at PEAK=100:** cache on, p95 about 6 ms in 3 of 3 runs. No regression, and invariants held after every run.

| Mutation | Result |
|---|---|
| No single flight | 50 concurrent cold requests rebuilt the map 50 times instead of 1 |
| Expiry measured from the end of the rebuild | The staleness bound test fails |
| Visibility checked only when rebuilding | A cached draft map was served to an anonymous user |

## Alternatives considered

- **Build the JSON in Postgres (`json_agg`) and pass it through.** It produces an identical body, but it is slower end to end (19 ms against 15 ms) and moves the work onto the shared database.
- **Redis cache.** It adds a network hop for 800 KB on every hit, plus a service to run and its failure modes, to share state that does not need sharing (see above).
- **Invalidate on every hold or release instead of a TTL.** Fresher, but every write would have to touch the cache, and with several instances that needs a broadcast: exactly the shared state we are avoiding. Under a ticket drop it would also invalidate on almost every request, bringing back the rebuild cost. FR-5 makes the simpler TTL acceptable.
- **A smaller response format (seat ids plus a status code per seat).** It would cut bytes and the next limit (socket writes), but it is a breaking API change.
- **More API instances.** They would scale reads linearly, at the cost of more machines doing identical work. They remain the next step after caching, not instead of it.

## Consequences

- **Seat maps can be up to 1 s old per instance.** A customer may pick a seat taken within that second and get a 409. The guarantee is unchanged.
- **The new limit is about 640 reads per second on one instance on this laptop,** set by writing 800 KB per response on one thread. Next options: a compact format, compression (measure the CPU cost first), or more instances.
- **The cache lives in each process.** A restart starts cold, which single flight keeps cheap.
- **`seatlock_seat_map_cache_total{result}`** shows the hit ratio; a falling ratio under load means the TTL or the entry limit needs looking at.

## Revisit when

- Many events are hot at once (more than 100), or memory pressure shows. Raise the limit, or cache compressed bodies.
- Several instances need shared rate limits (ADR-008's second condition, Phase 9). That is a separate decision from this cache.
- Customers or the business need a fresher map than 1 s (for example, live seat selection). Then consider push updates, not a shorter TTL.
