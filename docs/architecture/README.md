# Architecture Overview

Last updated: 2026-12-14 (end of Phase 1)

## Shape

A **modular monolith**: one deployable Node.js process, one PostgreSQL database, with code grouped by feature module. PostgreSQL is the single source of truth (ADR-008).

```
            ┌──────────────────── API process ────────────────────┐
HTTP ──────▶│ request logger → JSON parser → routes → 404 → errors │──▶ PostgreSQL
            │                                (modules/*)          │     (pg pool)
            └──────────────────────────────────────────────────────┘
```

## Source layout

```
src/
  server.ts              Process entry: config → logger → db → app → listen; graceful shutdown
  config/env.ts          Environment variables, validated with Zod at startup
  lib/logger.ts          pino logger (JSON in production, pretty in development)
  db/
    client.ts            pg connection pool + Drizzle instance
    schema/              Drizzle table definitions (source for generated migrations)
    migrator.ts          Applies pending migrations
    migrate.ts           CLI entry for migrations
  http/
    app.ts               createApp(deps): builds the Express app without listening
    errors.ts            AppError and the RFC 9457 problem format
    middleware/          Request ID + logging, error handler, 404 handler
  modules/
    health/              GET /health
drizzle/                 Generated SQL migrations (committed, reviewed)
test/
  unit/                  No database needed
  integration/           Real HTTP stack against the real test database
  helpers/               Test app, test database, reset helpers
```

Each feature (auth, events, holds, orders, payments) becomes a folder under `src/modules/` with its routes, validation schemas, and data access.

## Key mechanics

### Request lifecycle

1. **Request logger** (`pino-http`): assigns a request ID (reusing a safe `X-Request-Id` from the caller), returns it in the response header, and gives the request a child logger `req.log` that stamps the ID on every log line.
2. **JSON body parser**: 100 kb limit. Malformed JSON becomes a `400 /problems/malformed-json`.
3. **Routes**: `/health` (unversioned, operational) and `/v1/*` (the API).
4. **404 handler**: unmatched routes become an `AppError(404)`.
5. **Error handler**: the *only* place errors become responses. `AppError` is shown to the client; `ZodError` becomes a 400 with per-field errors; anything else is treated as a bug, logged with its stack, and returned as a generic 500 with no internal details. Every error response includes `requestId`.

Express 5 forwards errors thrown in `async` handlers to the error handler automatically.

### Dependency wiring

`createApp({ logger, db })` receives its dependencies instead of importing global singletons. `server.ts` passes real ones; tests pass a test database and a silent logger. This is all the "dependency injection" we need. No framework.

### Database access

- A single `pg.Pool` per process. `connectionTimeoutMillis` makes requests fail fast when the database is down or the pool is exhausted, instead of hanging.
- The pool has an `'error'` listener. Without it, a dropped idle connection would crash the process.

### Migrations

- Schema is defined in `src/db/schema`. `drizzle-kit generate` writes SQL into `drizzle/`, which is committed and reviewed.
- Migrations run as **their own step** (`migrate` service in Compose, `npm run db:migrate` locally), before the API starts, never inside the API on boot. With several API instances, boot-time migrations would race each other.
- Migrations are idempotent. Applied migrations are tracked in `drizzle.__drizzle_migrations`.

### Health check

`GET /health` runs `SELECT 1`. It returns 200 when the database answers and 503 when it does not, so Docker or a load balancer stops routing traffic to an instance that cannot serve it.

### Graceful shutdown

On `SIGTERM` or `SIGINT`: stop accepting connections, let in-flight requests finish, close the pool, exit. A timer forces exit after `SHUTDOWN_TIMEOUT_MS`. This matters from Phase 4 on: killing a process mid-reservation must not be the normal way to stop it.

## Testing strategy

- **Real PostgreSQL, never mocks**, for anything touching data. Concurrency guarantees (Phase 4) can only be proven against the real database.
- The test database must be named `*_test`. Helpers refuse anything else, so tests can never wipe development data.
- Vitest's global setup migrates the test database once per run. `resetDatabase()` truncates all tables between tests.
- Test files run **sequentially** because they share one database. Revisit (for example, one schema per worker) if the suite gets slow.

## Environments

| | Database | How |
|---|---|---|
| Docker stack | `seatlock` in the `db` container | `docker compose up --build` |
| Local dev | `seatlock` on `localhost:5434` | `.env` + `npm run dev` |
| Tests | `seatlock_test` on `localhost:5434` | `.env.test` + `npm test` |
| CI | `seatlock_test` in a GitHub Actions service container (port 5434) | `.github/workflows/ci.yml` |

CI runs two jobs: (1) lint, format check, typecheck, build, and tests; (2) a Docker Compose smoke test that boots the full stack from scratch and waits for `/health`.
