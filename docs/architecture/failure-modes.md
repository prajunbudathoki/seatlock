# Failure modes

What goes wrong in a ticketing system, what SeatLock does about it, and the test that proves it. Every row's test is a real file in `test/`. `npm run proof` runs the ones behind the core guarantees.

The one rule underneath all of it: **PostgreSQL decides.** Seat ownership is protected by row locks and constraints (ADR-001, ADR-002), and time by the database clock (ADR-003). Caches, jobs, rate limits and the gateway can fail without ever causing a double booking.

## Seats

| Failure | What happens | What protects us | Proven by |
|---|---|---|---|
| Two customers request the same seat at the same instant | Exactly one gets 201, everyone else gets 409 with `unavailableSeatIds`. Nothing partial is held. | `SELECT … FOR UPDATE` on the seat rows, then re-check, in one transaction (ADR-002) | `holds-concurrency.test.ts`: 50 users, one seat, one winner, 100 runs (`npm run proof`). `holds-naive.test.ts` shows the unprotected version letting 20 of 20 win. |
| Two multi-seat requests overlap in opposite orders (`{A12, A13}` vs `{A13, A12}`) | No deadlock error reaches the customer; each request gets all its seats or none. | Locks are always taken in seat-id order (ADR-002, ADR-011); a deadlock Postgres does detect is retried (`db/retry.ts`). | `holds-concurrency.test.ts` (opposite orders, random crowds) |
| A seat stays locked too long (heavy contention) | 503 `/problems/lock-timeout`; the client retries. Nothing is written. | `SET LOCAL lock_timeout = '3s'` in hold and checkout transactions (FR-10a), so a request never waits forever | `metrics.test.ts` (lock timeout) |
| A customer abandons a hold | The seat is available the moment `expires_at` passes, with no job involved. | Availability is computed from the database clock at read time (ADR-001, ADR-003, ADR-004) | `expiry-sweeper.test.ts` ("with no sweeper running, an expired seat can be held by someone else") |
| The expiry sweeper and a customer touch the same seat | Neither waits on the other; never a double booking or a deadlock. | The sweeper only tidies stored rows, in batches, with `SKIP LOCKED` (ADR-011) | `expiry-concurrency.test.ts` (sweeper flat out against 50 grabbing customers) |
| The seat map is slightly out of date | A customer may see a seat as free that was just taken (at most 1 s per instance). Their hold then gets 409. | FR-5 allows stale reads; the hold decides under row locks (ADR-015) | `seat-map-cache.test.ts` |
| Someone requests another user's hold or order | 404, the same as a hold that does not exist | Ownership is part of the query, not a check after it (ADR-009) | `holds.test.ts`, `checkout.test.ts` ("404 for anyone else") |

## Checkout

| Failure | What happens | What protects us | Proven by |
|---|---|---|---|
| A double-click, or a client retrying after a timeout | One order. The retry gets the original response, marked `Idempotent-Replayed: true`. | The idempotency record is written in the same transaction as the order (ADR-012) | `checkout-concurrency.test.ts` (20 simultaneous requests, same key: 1 order) |
| 20 simultaneous checkouts of one hold with different keys | One order; the rest get 409 `/problems/hold-already-checked-out`, with the order's id | The hold's status guard, backed by `UNIQUE(hold_id)` on orders (ADR-012) | `checkout-concurrency.test.ts` (different keys: 1 order) |
| The same key reused for a different request | 422; nothing changes | The request fingerprint is stored with the key | `idempotency.test.ts` |
| Checkout started just before the hold expired, while someone takes the seat | 409, never a 500; nobody is charged for a seat they cannot have | Checkout re-validates the hold under lock (ADR-005) | `checkout-concurrency.test.ts` |

## Payments

| Failure | What happens | What protects us | Proven by |
|---|---|---|---|
| The card is declined | The order fails and its seats are free at once | One guarded `applyOutcome` for every outcome (ADR-013, FR-20) | `payments.test.ts` (FR-20) |
| The gateway does not answer in time | The payment is `unknown`, never `failed`; the seats stay held. The reconciler asks the gateway and applies the answer. | A timeout is not a failure (ADR-014) | `reconciliation.test.ts` ("a timeout is unknown, not failed"). Recording it as `failed` made 9 of 16 of those tests fail. |
| The webhook never arrives | The reconciler finds the charge and confirms (or fails) the order | A leased reconciler with exponential backoff (ADR-014) | `reconciliation.test.ts` ("the webhook is lost") |
| The same webhook arrives 5 times, or 5 at once | One state change | Each event id is recorded in the same transaction as its effect; transitions are guarded (ADR-013) | `payments.test.ts` (PRD §11 #7) |
| Webhooks arrive out of order (failure after success) | The stale event changes nothing | Guarded state transitions | `payments.test.ts` |
| A forged or replayed webhook | 400; nothing changes | HMAC-SHA256 over the raw body and a timestamp, compared in constant time (ADR-013) | `payments.test.ts` ("rejects anything not signed by the gateway") |
| Payment succeeds after the hold expired and someone else took a seat | The order is cancelled and the payment refunded; the new holder keeps the seat | Late payments are re-validated under lock (ADR-005, FR-19) | `payments.test.ts`, `payments-concurrency.test.ts` (late payment racing a customer: one gets the seat, the other is refunded, every run) |
| The API crashes after committing the order, before calling the gateway | The payment is left `initiated`; the reconciler resubmits it with the same idempotency key, so the customer is charged at most once | Gateway calls happen after commit with a stable key (ADR-013, ADR-014) | `reconciliation.test.ts` ("a crash between commit and the gateway call") |
| A refund request fails | The payment stays `refund_pending` and the reconciler retries | Refunds are confirmed by webhook or by asking the gateway, never assumed (ADR-014) | `reconciliation.test.ts` ("refunds that do not complete") |
| The gateway keeps saying `pending` | Retried with backoff, never failed automatically; listed for an operator in `GET /v1/admin/payments` | Giving up automatically could keep money without a seat (ADR-014 §5, ADR-016) | `reconciliation.test.ts` ("comes back later"), `admin.test.ts` |
| Everything at once: dropped, duplicated and reordered webhooks, expiries, grabbers | Every payment settles. The gateway's captured charges equal our succeeded payments. | All of the above | `reconciliation.test.ts` ("everything at once"), with a ledger check |

## Infrastructure and abuse

| Failure | What happens | What protects us | Proven by |
|---|---|---|---|
| The database is unreachable | `/health` answers 503, so a load balancer stops routing here; requests fail with a 500 Problem Details. No half-written state, because every change is one transaction. | Transactions; health check | `health.test.ts` |
| The process is stopped (deploy, `SIGTERM`) | It stops accepting connections, finishes in-flight requests and background runs, closes the pool, then exits. A hard crash instead rolls back open transactions, and unanswered payments are reconciled. | Graceful shutdown in `server.ts`; reconciliation for the rest | Shutdown is **not** covered by an automated test. Crash recovery is (`reconciliation.test.ts`). |
| Password guessing | 429 after 5 attempts per IP + email per minute; the account owner can still log in from their own IP | Token-bucket rate limits before the password check (ADR-016) | `rate-limits.test.ts` (victim-lockout and spoofing tests) |
| A bot churning holds | 429 per user (20/min) and per IP (60/min), on top of one open hold per user per event and at most 8 seats per hold | ADR-016, ADR-006 | `rate-limits.test.ts` |
| A client forging `X-Forwarded-For` | Ignored, unless `TRUST_PROXY_HOPS` declares a proxy | ADR-016 | `rate-limits.test.ts` |
| Several API instances | Sweepers split work with `SKIP LOCKED`; reconcilers with leases. Seat safety does not depend on the number of instances. | ADR-011, ADR-014 | `expiry-sweeper.test.ts`, `reconciliation.test.ts` ("two reconcilers at once") |

## Known gaps

These are recorded in [PROGRESS.md](../progress/PROGRESS.md#known-limitations).
- **Per-instance state:** rate limits and the seat-map cache are per instance, and reset when it restarts.
- **Tokens:** a JWT cannot be revoked before it expires.
- **Botnets:** an attacker with many IPs can still guess passwords slowly. General flood protection belongs at the edge.
- **Stuck payments:** a payment stuck at the gateway is listed for an operator, but resolving it is still manual.
