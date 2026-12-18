# ADR-012: Idempotency keys live in the same transaction as the work; checkout has three layers

- Status: Accepted
- Date: 2026-12-18

## Context

Checkout (FR-13) is the step that leads to money moving in Phase 7. Two kinds of duplicate must never create a second order:

1. **The same request sent again.** A timeout, a retry, a double click. The client should get the original answer, and nothing should run twice.
2. **Different requests for the same hold.** Two tabs, two keys. Only one may succeed.

PRD §8 specifies `Idempotency-Key` semantics but not where the "in progress" state lives, nor which responses are stored.

## Decision

### 1. The key record is written in the same transaction as the work

```
BEGIN
  pg_try_advisory_xact_lock(hash(user, key))   not acquired → 409 idempotency-key-in-use (Retry-After: 1)
  delete this key's record if past retention
  stored record?  same fingerprint → replay (Idempotent-Replayed: true) · different → 422
  …work…
  INSERT idempotency_keys (user, key, fingerprint, status, body, headers)
COMMIT
```

`runInTransaction` (`src/modules/idempotency/idempotency.ts`) does this around any unit of work. Checkout and hold creation both use it.

- **A record exists if and only if the work committed.** No order without its key record, and no key record without its order.
- **No `in_progress` rows.** "In progress" is the advisory lock, which disappears with the transaction. A crash or a rollback leaves nothing behind, so the client's retry runs normally. There is no stale-row recovery to build.
- **`try_` never waits.** A duplicate gets 409 straight away rather than queueing behind the original.
- **The lock is released only after COMMIT has made the row visible,** so whoever takes the lock next sees the stored record.
- **Hash collisions are harmless.** Two different keys sharing a lock hash can only cause a spurious 409. Replays look up the real `(user, key)`.

### 2. Only successful responses are stored

A rejected request (409, 422, 503) throws, the transaction rolls back, and nothing is stored. It changed nothing, so running it again is safe. And storing a 503 "busy, retry" would make the retry fail forever. PRD §8 now says this explicitly.

### 3. Checkout's layers, each protecting against a different failure

| Layer | Protects against | Mutation evidence (`checkout-concurrency.test.ts`) |
|---|---|---|
| Idempotency key + advisory lock | The *same* request twice: the client gets the right retry answer | Removed: still 1 order, but duplicates got "already checked out" instead of "in progress, retry" |
| Hold guard: `UPDATE holds … WHERE status = 'active' AND expires_at > now()` | *Different* requests for one hold | Removed: still 1 order. `UNIQUE(hold_id)` caught every duplicate |
| `UNIQUE (orders.hold_id)` | Any application bug | Guard **and** constraint removed: **20 of 20** concurrent checkouts created an order for the same hold |

Plus database rules that make an inconsistent order impossible to store:

- `orders (hold_id, user_id)` → `holds`: an order belongs to its hold's owner.
- `order_items (hold_id, event_seat_id)` → `hold_seats`: an order contains only its hold's seats.

### 4. Inside checkout: lock, then verify you still have everything

```
lock the hold's seats (ORDER BY id FOR UPDATE)       -- ADR-011: seats first
fewer seats locked than the hold has? → 409 expired
hold: active → payment_pending, expires_at = now() + PAYMENT_WINDOW_SECONDS   (conditional)
seats: held_until = the hold's new expires_at (copied in SQL)
order + items (prices copied from tiers) in one INSERT … SELECT
```

**Why the seat count check is needed.** `now()` is the transaction's *start* time (ADR-003). Suppose a checkout starts just before expiry, then waits on a lock:

- The hold expires during the wait, and another customer legitimately takes a seat.
- The checkout still sees its hold as valid.
- Without the check it would get as far as the final safety check and return a 500.

`checkout that STARTED before expiry…` reproduces this deterministically: it pauses the transaction with a row lock. It returned a 500 before the fix and returns a 409 after.

A seat can only be taken once it is effectively available, so a missing seat proves the hold expired, whatever our `now()` says.

## Alternatives considered

- **Record `in_progress` in its own transaction first (Stripe-style).** Required when the work itself makes external calls that can't be rolled back. Here, ADR-005 already keeps the gateway call outside the transaction, and Phase 7's reconciliation covers a crash after commit. That would cost stale-row detection and recovery for no benefit.
- **Make the duplicate wait instead of 409** (a plain `INSERT` of the key row blocks on the uncommitted duplicate). Simpler, but it holds a connection for the whole duration of the original request, and PRD §8 asks for 409.
- **Express middleware.** Middleware can't share the service's transaction, and sharing it is the whole point.
- **`clock_timestamp()` instead of `now()` in the hold guard.** Would also close the race in §4, but breaks ADR-003's "one instant per transaction" rule that every other query relies on. The count check is local and explicit.

## Consequences

- Phase 7 must create the payment row inside the same checkout transaction, and call the gateway only after commit. A crash in between leaves a payment `initiated`, which reconciliation resolves.
- Phase 7's confirmation (FR-18) must use the same "lock, then verify" pattern. The §4 race applies to it word for word.
- Keys are remembered for `IDEMPOTENCY_KEY_TTL_SECONDS` (24 h). Lookups ignore older records, and the sweeper purges them in batches (`SKIP LOCKED`, ADR-011).
- A stored response is replayed as-is, even if the order has changed since. That is the point of a replay; `GET /v1/orders/:id` gives the current state.

## Revisit when

- Work inside an idempotent request must call something outside the database (then an `in_progress` record is required).
- Hash collisions on the advisory lock become measurable (they would show up as unexplained 409s).
