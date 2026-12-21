# ADR-004: Expiry cleanup is housekeeping, not correctness

- Status: Accepted (refined by [ADR-011](011-lock-order-and-expiry-sweeper.md): batched `SKIP LOCKED` statements; frees expired seats of `payment_pending` holds but never changes their status)
- Date: 2026-12-14

## Context

Expired holds must release their seats. If release depended on a job running on time, any delay, crash, or deploy would block seats that should be free.

## Decision

- **Correctness** comes from read-time validity (ADR-001). An expired seat is available the instant `held_until` passes, with no job involved.
- A **cleanup job** periodically:
  - resets expired `held` seats to `available` and clears `hold_id` and `held_until`
  - marks expired `active` holds as `expired`
- It runs **in-process** on an interval (about 30 s) for the MVP. Each run is a single idempotent conditional `UPDATE`, so running it on several instances at once, or twice in a row, is harmless.
- It never touches `payment_pending` holds. Those are resolved by the payment outcome (ADR-005).

## Alternatives considered

- **pg-boss (PostgreSQL-backed job queue).** Durable scheduling, retries, and single-run guarantees. More than this job needs today. It is the likely choice once we have jobs that must not run twice or must retry (payment reconciliation may qualify).
- **BullMQ.** Requires Redis (ADR-008).
- **A separate worker process.** Cleaner separation, more deployment complexity. Not needed yet.

## Consequences

- The job can be stopped entirely without breaking correctness. A test must prove this (PRD §11 #3).
- Raw `status` columns may be briefly stale. Anyone reading the table directly (dashboards, ad hoc SQL) must use effective availability.

## Revisit when

- We add a job that is not idempotent, or must retry, or must run exactly once (then adopt pg-boss).
  - *Note (ADR-014): payment reconciliation does retry, which this trigger names. But it is idempotent end to end, so the retry schedule is a single lease column (`next_reconcile_at`), and we judged pg-boss still unnecessary. See ADR-014, Alternatives.*
