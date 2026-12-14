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
| Fail-fast configuration | 🟡 | `src/config/env.ts` | Validate the environment once at startup; never print values (they may be secrets). |
| Centralized error handling and RFC 9457 | 🟡 | `src/http/middleware/error-handler.ts` | Expected errors (`AppError`) are shown; unknown errors are bugs, logged and hidden behind a 500. |
| Request IDs and structured logging | 🟡 | `src/http/middleware/request-logger.ts` | One ID per request, in the response header and every log line, which makes requests traceable. |
| Connection pooling and fail-fast timeouts | 🟡 | `src/db/client.ts` | Pool `'error'` listener prevents crashes; connection timeout prevents hanging requests. |
| Migrations as a separate deploy step | 🟡 | `src/db/migrate.ts`, `docker-compose.yml` | Running them on boot would race when there are several instances. |
| Graceful shutdown | 🟡 | `src/server.ts` | Finish in-flight requests on SIGTERM; matters once requests hold transactions. |
| Testing against a real database | 🟡 | `test/helpers/database.ts`, `vitest.config.ts` | Real Postgres in tests and CI; `_test` guard; sequential files because the database is shared. |
| Dependency injection without a framework | 🟡 | `src/http/app.ts` | `createApp({ logger, db })` lets tests swap in a test database or an unreachable one. |

## Revisit list

- Phase 1 walkthrough: be able to explain why the error handler must be registered last, and what happens to a request when the database is down (trace it through `/health`).
- Write a second locking approach yourself before reading the Phase 4 implementation of the conditional `UPDATE`.
- Why can't "unique among unexpired holds" be a partial unique index? (ADR-001)

## Session log

- **2026-12-14: Phase 0 design review.** Covered race conditions, row locking, the payment-after-expiry race, read-time expiry, and modeling availability per event. Decisions recorded in ADR-001 to ADR-008.
- **2026-12-14: Phase 1 skeleton.** Built the project foundation: config validation, error format, request IDs, pool, migrations, health, graceful shutdown, real-database tests, Docker, CI.
