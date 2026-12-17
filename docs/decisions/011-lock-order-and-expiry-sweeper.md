# ADR-011: One lock order across transactions, and a SKIP LOCKED expiry sweeper

- Status: Accepted (refines ADR-004)
- Date: 2026-12-17

## Context

Phase 5 adds two writers that touch the same rows as hold creation:

- **Release** (`DELETE /v1/holds/:id`) changes a live hold *and* its seats in one transaction.
- **The expiry sweeper** (ADR-004) resets expired seats and marks expired holds, while customers are taking those same seats over through effective availability (ADR-001).

ADR-002 solved deadlocks *within* one claim (seats locked in ID order). Once several kinds of transaction lock rows in two tables, they also need to agree with each other, or two of them can each hold what the other needs.

ADR-004 also described the job as "a single conditional `UPDATE`" that "never touches `payment_pending` holds". Implementing it showed both needed sharpening.

## Decision

**1. Lock order: seats (in ID order) first, then the hold row.**
Any transaction that changes an existing hold together with its seats locks the seats first (`SELECT … WHERE hold_id = $1 ORDER BY id FOR UPDATE`), then updates the hold. Release does this today. Checkout and payment confirmation (Phases 6 and 7) must do the same.

**2. The sweeper never waits and never holds two tables at once.** Each batch is one statement, in its own transaction:

```sql
WITH expired AS (
  SELECT id FROM event_seats
   WHERE status = 'held' AND held_until <= now()
   ORDER BY id LIMIT $1
   FOR UPDATE SKIP LOCKED
)
UPDATE event_seats s SET status = 'available', hold_id = NULL, held_until = NULL
  FROM expired WHERE s.id = expired.id
```

It runs the seats statement until a batch comes back short, then the same shape for `holds` (`status = 'active' AND expires_at <= now()`).

- `SKIP LOCKED`: a row some request has locked is skipped, not waited for, and picked up on the next run. The sweeper never delays a customer and cannot sit in a wait cycle.
- `ORDER BY id`: if it ever does wait (the `SKIP LOCKED` removed by mistake), it waits in the same order as everyone else.
- Batching (`EXPIRY_SWEEP_BATCH_SIZE`, default 500) keeps each transaction short however much has expired.
- Postgres re-checks the `WHERE` after locking a row, so a seat re-held a moment ago (new `held_until`) is left alone.

**3. `payment_pending`: the sweeper frees expired *seats*, never changes the hold's *status*.** Once `held_until` has passed, the seat is already effectively available (FR-11) and may already be someone else's. Resetting its stored status only records that. The hold's status is decided by the payment outcome (ADR-005, FR-18/19). This replaces ADR-004's "never touches `payment_pending` holds", which was about the hold status.

**4. Scheduling.** In-process, `setTimeout` after each run (never overlapping), every `EXPIRY_SWEEP_INTERVAL_MS` (default 30 s, `0` turns it off). Errors are logged, never thrown. Graceful shutdown waits for a run in progress before closing the pool. It is started in `server.ts`, not `createApp`, so tests and scripts never start a background timer by accident.

## Evidence

`test/integration/expiry-concurrency.test.ts`: 40 seats, each held by an already-expired hold. 50 customers each grab 1–3 random seats while the sweeper loops in batches of 3, competing for the same rows. 10 runs. Deadlocks are counted from `pg_stat_database.deadlocks`.

| Sweeper variant | Runs of the test | Deadlocks |
|---|---|---|
| `ORDER BY id` + `SKIP LOCKED` (shipped) | 3 | 0, 0, 0 |
| `ORDER BY id`, no `SKIP LOCKED` | 1 | 0 |
| `SKIP LOCKED`, no `ORDER BY` | 1 | 0 |
| neither | 3 | 1, 0, 1 |

Every variant kept correctness (no double booking, invariants held, no 5xx). A deadlock aborts one transaction, and the request path retries it. What a deadlock costs is latency, plus a sweeper error log.

Either guard alone was enough in these runs. We keep both because they protect against different things. `ORDER BY` stops cycles. `SKIP LOCKED` also keeps the sweeper from ever stalling a customer's request behind it, and lets several app instances split the work (`concurrent sweepers … without double counting` test).

These numbers come from a handful of runs on one laptop. They show the failure exists and the guards remove it in this test. They are not a deadlock rate.

## Alternatives considered

- **One plain `UPDATE … WHERE held_until <= now()`** (ADR-004's original wording). Simple, but one statement locks every expired row: after a big event's holds expire it is one long transaction, and it waits behind (and in front of) customer requests.
- **Advisory lock so only one instance sweeps.** Works, but `SKIP LOCKED` already makes concurrent sweepers safe and lets them share the load. One mechanism fewer.
- **pg-boss / a separate worker.** Still not needed (ADR-004): the job is idempotent and losing a run costs nothing.

## Consequences

- Phase 6/7 code that changes a hold and its seats must lock seats first. Review for this.
- **Known exception, accepted:** hold creation locks hold rows *before* seats. It expires the user's own stale holds (FR-8), then inserts the new hold, then claims seats. Other users can't conflict with this: the new hold row is invisible until commit, and the stale rows belong to this user. The one cycle we can construct needs the **same user** to release a hold in the same millisecond it expires *and* create a new hold on its seats. Postgres would detect that deadlock, and `withTransactionRetry` retries it. Removing it would mean restructuring creation; not worth it today.
- Raw rows can be up to one interval (plus skipped rows) stale. Readers must use effective status (unchanged from ADR-004).

## Revisit when

- A transaction is added that locks hold rows of *other* users before seats.
- Phase 8 load tests show the sweeper's batches competing with requests (lock waits, latency during sweeps).
- We need a job that must run exactly once or retry (pg-boss, per ADR-004).
