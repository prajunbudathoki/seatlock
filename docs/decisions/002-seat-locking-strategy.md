# ADR-002: Seat locking: pessimistic row locks in sorted order

- Status: Accepted
- Date: 2026-12-14

## Context

The core race: two transactions both read "A12 is available", both write "held", and both succeed. We need a mechanism that makes check-and-claim atomic, supports **all-or-nothing** multi-seat holds, and does not deadlock when users request overlapping seats in different orders.

## Decision

Hold creation runs in one transaction under READ COMMITTED:

1. `SELECT … FROM event_seats WHERE event_id = $1 AND id = ANY($2) ORDER BY id FOR UPDATE`. This locks the requested rows **in ascending ID order**.
2. Check that every locked seat is effectively available (ADR-001). If any is not, roll back and return `409` listing the unavailable seats.
3. Insert the hold, then update the seats to `held` with `hold_id` and `held_until`.
4. Commit.

When every transaction that locks several seats does so in the same global order, two of them cannot each hold a lock the other needs, so they cannot deadlock. Payment confirmation (ADR-005) follows the same rule.

Not every statement can follow it, though. The cleanup job's bulk `UPDATE` (ADR-004) locks rows in whatever order PostgreSQL scans them, so a deadlock with a hold transaction is still possible. PostgreSQL detects it and aborts one side. That is why a deadlock (`40P01`) or serialization failure (`40001`) is **retried** a bounded number of times with jitter, and why a test with the cleanup job running concurrently is required.

A plain `SELECT` takes no lock. The `FOR UPDATE` is what makes this correct, and a test must prove it.

## Alternatives considered

- **Conditional atomic update** (`UPDATE … WHERE id = ANY($2) AND <effectively available> RETURNING id`, then compare the count). No separate read step, and fewer round trips. It is a strong alternative. **We will also implement it in Phase 4 and compare it** with benchmarks before choosing a final version.
- **SERIALIZABLE isolation with retries.** Correct without explicit locks, but every conflict becomes an abort and retry. Under a ticket-drop spike that means wasted work and harder-to-explain behavior. Kept as a learning comparison, not the default.
- **Optimistic locking with a version column.** Suits low contention. Ticket drops are extreme contention on a few rows, so most attempts would fail and retry.
- **Redis distributed lock.** Rejected for the MVP (ADR-008). It creates a second source of truth, and lock expiry, process pauses, and Redis failover can all break mutual exclusion unless fencing tokens are used.

## Consequences

- Contending requests **wait** briefly on row locks rather than fail fast. That suits our case, since lock holds last only milliseconds. A `lock_timeout` bounds the worst case.
- **Transactions that hold seat locks must never do slow work**, such as network calls (payment gateway) or unbounded loops.
- Correctness is provable with a concurrency test (PRD §11 #1, #2).

## Revisit when

- Phase 8 load tests show lock waits dominating latency.
- The Phase 4 benchmark shows the conditional update is clearly better.
