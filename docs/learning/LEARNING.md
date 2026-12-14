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
| Unknown outcomes and reconciliation | 🟡 | ADR-005, FR-21 | A timeout is not a failure. |
| Idempotency keys | 🟡 | PRD §8 | Phase 6. |
| Webhook idempotency | 🟡 | FR-17 | Phase 7. |
| State machines | 🟡 | PRD §5 | |

## Revisit list

- Write a second locking approach yourself before reading the Phase 4 implementation of the conditional `UPDATE`.
- Why can't "unique among unexpired holds" be a partial unique index? (ADR-001)

## Session log

- **2026-12-14: Phase 0 design review.** Covered race conditions, row locking, the payment-after-expiry race, read-time expiry, and modeling availability per event. Decisions recorded in ADR-001 to ADR-008.
