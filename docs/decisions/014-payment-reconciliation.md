# ADR-014: Payment uncertainty: timeouts become `unknown`, and a leased reconciler asks the gateway

- Status: Accepted (implements ADR-005, second half; completes ADR-013)
- Date: 2026-12-21

## Context

ADR-013 assumed two things: that the gateway answers, and that its webhook arrives. Neither is guaranteed:

- **A timeout tells us nothing.** The charge may have succeeded, failed, or never reached the gateway. If we record it as `failed`, we free the seats and tell the customer it failed, but the gateway may have kept the money. That breaks NFR-2.
- **Webhooks get lost**, and a process can crash between COMMIT and the gateway call. Either way the payment stays `initiated` with nothing left to move it.
- **Refund requests fail too.** A payment can sit in `refund_pending` while the customer waits for their money.

Every one of these needs something that comes back later and asks the gateway what really happened. That something runs in the background, makes external calls, and runs in more than one process. So we have to decide how it avoids doing the same work twice, how it backs off, and what it does when the gateway itself is down.

## Decision

**1. No answer means `unknown`, never `failed`.** `submit` wraps `createCharge` in `GATEWAY_TIMEOUT_MS` (default 10 s). On a timeout or any error it moves `initiated → unknown` and logs a warning. The seats stay held by the order, and the customer sees "payment pending". Only a definite answer moves a payment to a final state: a webhook, a direct decline, or `getCharge`.

**2. The gateway can be asked.** `PaymentGateway.getCharge(idempotencyKey)` returns the charge (`pending | succeeded | failed | refunded`) or `undefined` if it never received one. Our payment id is the key (ADR-013 §2), so we can always look a payment up.

**3. A reconciler resolves anything not final** (`PaymentsService.reconcileDue`, run every `RECONCILE_INTERVAL_MS` by `startPeriodic`). Every answer goes through `applyOutcome`, so there is still one state machine.

| Our status | Gateway says | Action |
|---|---|---|
| initiated / unknown | succeeded | `applyOutcome(succeeded)`: confirm, or cancel and refund (FR-18/19) |
| initiated / unknown | failed | `applyOutcome(failed)`: seats freed |
| initiated / unknown | pending | wait (lease, below) |
| initiated / unknown | refunded | **anomaly**: we never asked; logged at error level, left for a human |
| initiated / unknown | not found, hold window **open** | **resubmit with the same key** |
| initiated / unknown | not found, hold window **closed** | `applyOutcome(failed)`: the gateway never had it, so failing is safe |
| refund_pending | refunded | `applyOutcome(refunded)` |
| refund_pending | any other status | request the refund again (same `<id>:refund` key, so never twice) |
| refund_pending | not found | **anomaly**: nothing to refund; logged at error level, left for a human |

We only conclude "never charged" once the hold window has closed. An open window means a resubmit can still succeed. A closed window means even a success would end in a refund, and the gateway's own answer ("not found") is what lets us fail safely. If a request we thought was lost turns up after that, the `succeeded` arrives from `failed`, and ADR-013's row "succeeded from failed → refund" handles it.

**4. A lease in the row, not a lock held across the call.** Two columns on `payments`: `next_reconcile_at` and `reconcile_attempts`. One statement claims a batch:

```sql
WITH due AS (SELECT id FROM payments
             WHERE status IN ('initiated','unknown','refund_pending') AND next_reconcile_at <= now()
             ORDER BY next_reconcile_at LIMIT $batch FOR UPDATE SKIP LOCKED)
UPDATE payments p SET reconcile_attempts = p.reconcile_attempts + 1,
       next_reconcile_at = now() + least(max, after * 2^attempts) seconds
FROM due WHERE p.id = due.id RETURNING …
```

The statement commits **before** the gateway is called. `SKIP LOCKED` only keeps two reconcilers apart for the length of that one statement. The pushed-forward `next_reconcile_at` keeps them apart for the whole gateway call and after it. Nobody holds a row lock while waiting on the network (ADR-005), and a reconciler that crashes simply lets its lease run out. Backoff is exponential: `RECONCILE_AFTER_SECONDS` (60 s) doubling up to `RECONCILE_MAX_BACKOFF_SECONDS` (1 h). A new payment starts with `next_reconcile_at = now() + RECONCILE_AFTER_SECONDS`, so the reconciler gives the webhook a chance first.

**5. The reconciler never gives up by itself.** There is no attempt limit that turns a payment `failed`, because only the gateway's answer can make that safe. A payment the gateway keeps reporting as `pending` is retried hourly. `reconcile_attempts` is there for monitoring.

**6. One loop helper for every background job** (`src/lib/periodic.ts`, `startPeriodic`). Each run is scheduled after the previous one finishes, so runs never overlap. Errors are logged, never thrown. The timer is `unref`'d, and `stop()` waits for a run in progress. The expiry sweeper, the webhook dispatcher and the reconciler all use it.

**7. A ledger check across both systems.** In tests, the set of payments the gateway kept money for (`capturedPaymentIds`, one entry per charge, so a double charge shows up) must equal our set of `succeeded` payments. That is NFR-2 checked from the outside, not by our own invariants.

## Evidence (`reconciliation.test.ts`, 16 tests)

- Timeout → `unknown`, seats still held → the webhook confirms. Timeout **and** the webhook lost → the reconciler confirms. A decline that timed out and whose webhook was lost → the reconciler fails it and the seats are freed.
- Gateway down while reconciling → `{error: 1}`. The next run immediately afterwards does nothing (leased), and the payment shows attempts = 1 and a later `next_reconcile_at`. It resolves once the gateway is back.
- Crash after commit (status set back to `initiated`), `sim_no_webhook`, or an outage during checkout → resubmitted with the same key → confirmed, one charge at the gateway.
- Never charged and window closed → `failed-never-charged`, seat available, `createCharge` called once. The original request arriving after reconciliation resubmitted → 2 calls, **1** charge, confirmed. The original arriving after reconciliation gave up → failed + refunded.
- A refund request that failed → `refund-requested` → refunded. A refund whose webhook was lost → `refunded`.
- Reconciler racing the webhook, 10 runs: confirmed exactly once each time. Two reconcilers at once over 10 payments: 10 handled, 10 `getCharge` calls (no overlap).
- Everything at once: 20 buyers, mixed tokens, expiries, seat grabbers, and webhooks shuffled, duplicated and dropped → 0 unresolved, no `pending_payment` orders, ledger check passes, invariants hold (one run's outcome: 10 confirmed, 8 failed, 2 cancelled + refunded).
- Real server, `RECONCILE_AFTER_SECONDS=1`: a `sim_no_webhook` order was confirmed by the reconciler (`tally: {"confirmed-or-refunded": 1}`) within 4 s. A `sim_timeout` checkout logged `GatewayTimeout … payment unknown`, and its webhook confirmed it.

| Mutation | Result |
|---|---|
| M1: a timeout records `failed` | 9 of 16 tests fail. With the webhook also lost: our payment and order `failed`, 0 bookings, reconciler run `{}` (nothing to look at), and the **gateway kept the money**. This is exactly the NFR-2 breach in the Context. |
| M2: resubmit with a fresh idempotency key | **Double charge**: `capturedPaymentIds` held the same payment twice |
| M3: no lease (claim leaves `next_reconcile_at` unchanged) | Two reconcilers made 19 `getCharge` calls for 10 payments; the final state was still correct |

M3 shows the lease is about efficiency, not correctness: every step after the claim is idempotent (same-key gateway calls, guarded transitions). M1 and M2 are the two rules that keep money safe.

## Alternatives considered

- **pg-boss or another job queue.** ADR-004 said to adopt one when a job "must not run twice, or must retry". Reconciliation retries, but it is safe to run twice (M3), and the retry schedule is just one column. A queue would add a dependency and a second copy of state ("is there a job for this payment?") that can disagree with the payment row itself. Here the row *is* the queue.
- **Hold `FOR UPDATE` across the gateway call.** Simple exclusion, but it holds a connection and a lock for the gateway's latency, which ADR-005 rejects. It would also block the webhook for the same payment.
- **Treat a timeout as failed and refund if money appears.** It works only if the money's arrival is ever noticed. M1 shows that with a lost webhook nothing notices it.
- **Retry the charge inline instead of `unknown`.** It hides the uncertainty from the state, and keeps the request path busy for many timeouts. With the same key it is safe, but it is the reconciler's job.
- **Give up after N attempts.** It turns "we don't know" into "failed", which is M1 again, just later.

## Consequences

- Customers can see "payment pending" for as long as the gateway is unreachable. That is the honest state.
- A payment stuck `pending` at the gateway is retried hourly forever. An alert on `reconcile_attempts` (Phase 8) is the human escalation.
- Anomalies are logged, not repaired. A human looks at them.
- The simulated gateway is in memory. After a dev restart it reports "not found" for old charges, so the reconciler resubmits them (window open) or fails them (window closed). This is correct behaviour for what it is told, and it only happens in the simulation.

## Revisit when

- A real gateway is integrated: its status API, rate limits and webhook guarantees replace the simulation's.
- Phase 8 shows the claim query or the batch size matters at load.
- We add a job that is **not** idempotent. Then ADR-004's pg-boss trigger really applies.
