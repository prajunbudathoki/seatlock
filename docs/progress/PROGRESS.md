# Project Progress

Last updated: 2026-12-16

**Current phase: Phase 4 (Reservations). Not started.** Phase 3 is complete on branch `feat/events-seats`, pending PR and CI. Phase 2 is complete (PR #2, CI green).

## Phase overview

| Phase | Scope | Status |
|---|---|---|
| 0. Documentation | PRD, ADRs, progress and learning tracking | ✅ Done |
| 1. Skeleton | Tooling, Docker, migrations, test harness, CI | ✅ Done |
| 2. Auth | Users, roles, JWT, ownership checks | ✅ Done |
| 3. Events and seats | Venues, events, price tiers, seat map | ✅ Done (PR pending) |
| 4. Reservations ⭐ | Holds and concurrency (the core) | ⏳ Next |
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
- **Exit:** ✅ `docker compose up --build` brings up db → migrate (exit 0) → api (healthy), verified locally. 20 tests pass locally, including database-backed tests. ✅ CI green on GitHub: PR #1 and the merge to `master` both passed lint/typecheck/build/test (5 files, 20 tests against the Postgres service) and the Docker smoke test (`/health` returned ok).

**Verified on 2026-12-14 (local):** `npm test` 20/20 passing. Lint, format, typecheck, and build clean. Migrations re-run safely. `docker compose stop` triggers graceful shutdown (SIGTERM, about 0.2 s).

### Phase 2: Auth ✅
- [x] `users` table: unique email + check constraint that emails are normalised (`0001_create_users`)
- [x] Register (customer or organizer, never admin) and login (argon2id); JWT issue and verify (`jose`, HS256 pinned); `GET /v1/me`
- [x] `authenticate` (401 + `WWW-Authenticate`) and `requireRole` (403) middleware; `AppError` can now set response headers
- [x] Login does not reveal which emails exist (same response, dummy-hash timing)
- **Exit:** ✅ Tests for bad credentials, unknown email vs wrong password, missing, malformed, expired, tampered, `alg: none`, wrong-key, wrong issuer/audience, unknown-role tokens, wrong role, deleted account, and **concurrent duplicate sign-up** (verified to fail when the unique constraint is removed). 52/52 tests passing locally. Docker image verified: argon2 loads on Alpine, register → login → `/me` works end to end. ✅ CI green on PR #2: 52/52 tests against the Postgres service, plus the Docker smoke test (the API, which loads argon2's native binary at startup, came up healthy on Alpine).
- **Moved to Phase 3:** the "another user's resource" test. `/v1/me` is the only protected resource so far, and ownership needs owned resources (events).

### Phase 3: Events and seats ✅
- [x] Schema (`0002_create_venues_events_seats`): venues, venue_seats, events, price_tiers, event_seats; composite foreign keys for same-organizer venue and same-event tier; check constraints for publish state and hold columns
- [x] Venues: compact layout → seats (max 10,000) via one `unnest` insert; private to the organizer
- [x] Events: transactional create with `INSERT … SELECT` seat copy; draft-only edits; publish via conditional update (database clock)
- [x] Ownership in queries with 404 for non-owners (ADR-009); `optionalAuthenticate` for public reads
- [x] Seat map and seat counts via the single `effectiveSeatStatus` expression; keyset-paginated public list
- **Exit:** ✅ Cross-organizer tests (see, list, edit, publish, create on another's venue), including Phase 2's moved "another user's resource" test. ✅ Expired hold reads as available, with no cleanup job. ✅ 5,000-seat event copies every seat; 10,000-seat venue stored. ✅ Concurrent publish: exactly one wins. **Mutation-tested:** removing the ownership condition, the effective-status rule, or the draft condition each makes its test fail. 87/87 tests passing locally. ⏳ CI on the PR.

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
- Test files run sequentially (shared database). Fine at this size. The suite now takes about 19 s, mostly argon2 hashing in auth tests.
- No admin creation path yet (by design, until Phase 9).
- `/v1/me/events` is capped at 200 results, not paginated.
- Seat maps return every seat (up to 10,000) in one response. Measure the payload and latency in Phase 8 before optimising.
- Venues cannot be edited or deleted; events cannot be deleted (MVP).
- No login rate limiting yet: brute-force protection arrives with rate limits in Phase 9. argon2's cost slows guessing but does not stop it.
- Registration reveals whether an email is taken (409). An accepted trade-off for this API; fully hiding it requires an email-verification flow.
