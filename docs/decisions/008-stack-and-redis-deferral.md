# ADR-008: Core stack, and deferring Redis until measured

- Status: Accepted
- Date: 2026-12-14

## Context

The original plan included Redis for "cache and locking". The rest of the stack also needed final choices, especially the data access layer, which affects how directly we control transactions and locks.

## Decision

| Concern | Choice | Why |
|---|---|---|
| HTTP | **Express 5** | Familiar and minimal. Version 5 forwards errors from async handlers to error middleware natively. |
| Data access | **Drizzle**, with generated SQL migrations committed and reviewed | Close to SQL. Direct control of transactions, `FOR UPDATE`, and isolation. Features Drizzle cannot express (special constraints) go in hand-written SQL migrations. `drizzle-kit push` is never used against a shared database. |
| Validation | **Zod** | Request validation and config validation, with TypeScript types derived from schemas. |
| Logging | **pino** | Fast structured JSON logs. |
| Tests | **Vitest** against a **real PostgreSQL** (Docker Compose locally, a service container in GitHub Actions) | Concurrency and locking cannot be tested against mocks. |
| Load tests | **k6** | Scriptable, with percentile output. |
| Redis | **Not used in the MVP** | See below. |

**Redis deferral.** PostgreSQL alone guarantees correctness (ADR-001, ADR-002). Adding Redis for locking would create a second source of truth with its own failure modes (lock expiry while work continues, process pauses, failover). Redis may later earn a place for:

- caching seat maps,
- distributed rate limiting,
- caching idempotency responses.

Each would be added only with a measured reason.

## Alternatives considered

- **Prisma.** Great developer experience, but row locking and fine-grained transaction control require raw SQL. That hides exactly the mechanics this project exists to teach.
- **Kysely or raw `pg`.** Also good fits. Drizzle adds schema-as-code and migration generation.
- **Fastify.** Faster and has built-in schema validation. The framework is not the bottleneck or the learning focus.

## Consequences

- One stateful dependency (PostgreSQL) to run, test, and reason about.
- Rate limiting in the MVP is per-instance (in memory). That is acceptable for a single instance.

## Revisit when

Redis is reconsidered if **Phase 8 measurements** show any of:

- Seat-map reads are a top contributor to database load or exceed their latency target.
- We run multiple instances and need shared rate limits.
- Idempotency-key lookups measurably load the database.

*Evaluated in ADR-015 (Phase 8b, measured): the seat-map condition was met, and solved with a 1 s in-process response cache instead of Redis. The other two conditions are not met. Redis remains deferred.*
