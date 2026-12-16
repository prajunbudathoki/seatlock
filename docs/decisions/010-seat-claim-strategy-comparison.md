# ADR-010: Keep row locks for claiming seats, after measuring the alternative

- Status: Accepted (confirms ADR-002)
- Date: 2026-12-16

## Context

ADR-002 chose pessimistic row locks (`SELECT … ORDER BY id FOR UPDATE`, check, `UPDATE`) and named a conditional `UPDATE … WHERE <effectively available> RETURNING id` as a strong alternative, to be compared in Phase 4 before settling.

Both are implemented behind one `SeatClaim` signature (`src/modules/holds/claim-seats.ts`). Every hold test, functional and concurrency, runs against both.

## Evidence

**Correctness: identical.**

| Check | Row locks | Conditional update |
|---|---|---|
| 50 users race for one seat, 100 consecutive runs (5,000 requests) | 1 winner every run | 1 winner every run |
| Opposite-order multi-seat pairs, 25 runs | 0 deadlocks, no partial holds | 0 deadlocks, no partial holds |
| Random overlapping crowds | no double-booking | no double-booking |
| Invariant checker after every run | 0 violations | 0 violations |
| Mutation: remove the guard (`FOR UPDATE` / availability `WHERE`) | 22 of 50 "won" | 50 of 50 "won" |

**Performance** (`npm run bench:holds`): service called directly, 50 concurrent users, pool 25, 30 measured rounds per cell, strategies alternated per round. Two full runs, median round time in ms:

| Scenario | Row locks | Conditional update |
|---|---|---|
| Hot seat: 50 users, 1 seat | 90.0 / 65.6 | 106.4 / 78.0 |
| Crowd: 50 users, 2–4 of 20 seats | 107.5 / 67.1 | 126.5 / 80.2 |
| Spread: 50 users, disjoint seats | 109.0 / 118.2 | 116.9 / 112.2 |

Machine: Intel i5-1035G1 laptop (8 threads), Postgres 18 in local Docker. These are relative comparisons only, **not** production throughput claims. Run-to-run variance is large (compare the two runs), and tail percentiles were noisier still.

**Why row locks win under contention.** The round trips fall on different requests:

- Row locks: a **winner** runs 2 statements (lock+read, update). A **loser** learns it lost from the first and stops.
- Conditional update: a **winner** runs 1 statement. A **loser** runs 2 (the update that matched too few rows, then a read to find out which seats were taken, for the 409 body).

In a ticket rush almost every request loses (49 of 50 in the hot-seat case), so row locks did less total work. With no contention the two were within noise of each other. Either way, the claim is one or two of about seven statements in the hold transaction, so the difference is modest.

## Decision

Keep **row locks** as the production strategy (`claimWithRowLocks`, the default in `createApp`). Reasons, in order:

1. Measurably better in the scenario this system exists for (many people, few seats); no measurable loss elsewhere.
2. The failure reason (unknown versus unavailable seats) comes from the same read that took the locks, with no extra query.
3. Easier to reason about and explain: "lock, check, write" maps directly onto the invariant.

`claimWithConditionalUpdate` stays in the codebase, covered by the same tests, as a documented alternative and a learning reference.

## Consequences

- Locking order matters, and is guaranteed by `ORDER BY id`. Experiment: locking seats one at a time in request order produced **91 deadlocks in 25 rounds**. Retries hid them (tests still passed). With retries disabled, the result was 500 errors. Sorted locking gave 0.
- Without `ORDER BY`, the current query plan (primary-key index scan) happened to lock in ID order anyway. The explicit ordering protects against plan changes.

## Revisit when

- Phase 8 load tests (over HTTP, more realistic traffic) disagree with these numbers.
- The hold transaction is restructured (for example, fewer statements), changing the share of time the claim takes.
