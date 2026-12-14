# Project Progress

Last updated: 2026-12-14

**Current phase: Phase 2 (Auth). Not started.** Phase 1 complete locally; CI must go green on GitHub to fully close it.

## Phase overview

| Phase | Scope | Status |
|---|---|---|
| 0. Documentation | PRD, ADRs, progress and learning tracking | ✅ Done |
| 1. Skeleton | Tooling, Docker, migrations, test harness, CI | ✅ Done (CI pending first run) |
| 2. Auth | Users, roles, JWT, ownership checks | ⏳ Next |
| 3. Events and seats | Venues, events, price tiers, seat map | ⬜ |
| 4. Reservations ⭐ | Holds and concurrency (the core) | ⬜ |
| 5. Expiry | Read-time validity, release, cleanup job | ⬜ |
| 6. Checkout | Idempotency, orders | ⬜ |
| 7. Payments | Simulated gateway, confirmation, refunds, reconciliation | ⬜ |
| 8. Observability and load | Metrics, k6, performance report | ⬜ |
| 9. Showcase | Rate limits, OpenAPI, README proof, architecture docs | ⬜ |

## Phase details and exit criteria

### Phase 0: Documentation ✅
- [x] Rename `Agents.md` to `AGENTS.md` and align it with the decisions
- [x] `docs/PRD.md` v2: domain model, state machines, rules, idempotency spec, success criteria
- [x] ADR-001 to ADR-008
- [x] Progress and learning tracking files
- **Exit:** every invariant has a named enforcement mechanism (PRD §5, §11 and the ADRs).

### Phase 1: Skeleton ✅
- [x] Git repository, Node/TypeScript (strict), ESLint (strict type-checked) and Prettier
- [x] Express 5 app: config validated with Zod, pino logging with request IDs, RFC 9457 error handler, `GET /health` (checks the database), graceful shutdown
- [x] Drizzle setup with a first committed migration (`0000_baseline`: database time zone = UTC)
- [x] Docker Compose: `db` (Postgres 18, also creates `seatlock_test`), one-shot `migrate`, `api` with a healthcheck
- [x] Vitest against a real PostgreSQL: global migration, `resetDatabase()`, `_test` name guard
- [x] GitHub Actions: lint, format, typecheck, build, test with a Postgres service, plus a Docker Compose smoke test
- [x] `docs/architecture/README.md` and root `README.md`
- **Exit:** ✅ `docker compose up --build` brings up db → migrate (exit 0) → api (healthy), verified locally. 20 tests pass locally, including database-backed tests. ⏳ CI green on GitHub (after first push).

**Verified on 2026-12-14 (local):** `npm test` 20/20 passing. Lint, format, typecheck, and build clean. Migrations re-run safely. `docker compose stop` triggers graceful shutdown (SIGTERM, about 0.2 s).

### Phase 2: Auth
- [ ] Register and login (argon2id), JWT issue and verify, `GET /v1/me`
- [ ] Role middleware and an ownership-check pattern
- **Exit:** tests for bad credentials, missing, expired or tampered tokens, wrong role, and another user's resource.

### Phase 3: Events and seats
- [ ] Venues with seat layout; events with price tiers; seats copied from the layout on event creation
- [ ] Publish (freezes the layout and prices); public listing (cursor pagination); seat map with effective status
- **Exit:** organizer-ownership tests pass; the seat map reflects effective status (an expired hold shows as available).

### Phase 4: Reservations ⭐
- [ ] **Naive implementation plus a concurrency test that proves double booking happens**
- [ ] ADR-002 implementation: sorted `FOR UPDATE`, all-or-nothing, per-user limits, deadlock retry
- [ ] Opposite-order multi-seat test; test with the cleanup job running concurrently
- [ ] Alternative: conditional `UPDATE`, benchmarked against the locking version
- [ ] Invariant-check script
- **Exit:** 100-way race gives exactly 1 winner across 100 runs; no 500s or partial holds; invariants hold.

### Phase 5: Expiry
- [ ] Release endpoint; cleanup job (ADR-004)
- **Exit:** with the job disabled, an expired seat can be held again; the job is safe to run concurrently.

### Phase 6: Checkout and idempotency
- [ ] Idempotency-key storage and middleware (PRD §8); orders with price snapshots; hold moves to `payment_pending` with extended expiry
- **Exit:** duplicate and concurrent same-key requests produce one order; a different body gives 422; a key in progress gives 409.

### Phase 7: Payments
- [ ] Simulated gateway with configurable failure modes; HMAC-signed webhooks
- [ ] Confirmation rule (FR-18), refunds (FR-19), failure handling (FR-20), reconciliation (FR-21)
- **Exit:** every scenario in PRD §11 #5–7 has a passing test; no reachable state has money without a booking or a refund.

### Phase 8: Observability and load
- [ ] Metrics endpoint plus a dashboard; k6 ticket-drop scenario
- [ ] Performance report on stated hardware; one bottleneck fixed, with before and after numbers
- **Exit:** a measured report exists; ADR-008's Redis revisit conditions have been evaluated.

### Phase 9: Showcase
- [ ] Rate limiting; OpenAPI document; README with a one-command proof of the guarantees; failure-mode table
- **Exit:** a stranger can run and verify the guarantees in about 15 minutes.

## Known limitations

- JWTs cannot be revoked before expiry (ADR-007).
- A payment stuck in `unknown` blocks that user from a new hold on that event until reconciliation (PRD FR-8).
- Performance targets in the PRD are provisional and unmeasured.
- TypeScript is pinned to 6.0.x: typescript-eslint does not yet support TypeScript 7 (`typescript <6.1.0`).
- `npm audit` reports moderate advisories in drizzle-kit's dev-only dependency chain (an old esbuild dev-server issue). We never run that dev server, and the suggested fix would downgrade drizzle-kit. Re-check when drizzle-kit updates.
- Test files run sequentially (shared database). Fine at this size.
