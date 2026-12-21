# ADR-013: Payments: gateway behind an interface, outcomes by verified webhook, one place that applies them

- Status: Accepted (implements ADR-005, first half; completed by ADR-014)
- Date: 2026-12-21

## Context

Payments involve a second system, the gateway, that our transactions cannot include. A charge can succeed while our commit fails, or the reverse, and a timeout tells us nothing. NFR-2 says money must never be taken without a booking or a refund. ADR-005 set the rules (no locks during gateway calls; re-validate on confirmation; refund otherwise). This ADR decides how they are built. Timeouts, `unknown` and reconciliation are PR 7b (ADR-014).

## Decision

**1. Checkout creates the payment; the gateway is called after commit, and the client does not wait.**

- The checkout transaction inserts the payment (`initiated`, amount = order total) with the order.
- After COMMIT, `submitInBackground` sends the charge; the response is what committed (order `pending_payment`, payment `initiated`), and the client polls `GET /v1/orders/:id`.
- Why the client doesn't wait: Phase 6 stores the idempotent response inside the transaction, so a replay must equal what committed. Real payment outcomes arrive by webhook anyway.
- A crash between commit and the call leaves the payment `initiated`: reconciliation's job (7b).

**2. Our payment id is the gateway's idempotency key** (`createCharge`), and `<paymentId>:refund` for refunds. Any retry (ours, reconciliation's) can never charge or refund twice. This is Phase 6's idempotency with us as the client.

**3. Webhooks: verified, deduplicated, order-tolerant** (`webhooks.routes.ts`).

- `SeatLock-Signature: t=…,v1=hex(HMAC-SHA256(secret, "t.rawBody"))`, constant-time compare, ±5 min (`WEBHOOK_TOLERANCE_SECONDS`) against replays. The route reads the **raw** body and is mounted before `express.json()`: re-serialised JSON may not be the bytes that were signed. One generic 400 whatever was wrong.
- `payment_events (gateway_event_id PK)` is inserted in the **same transaction** as the event's effects: a redelivery conflicts and changes nothing; a rollback forgets it so the retry is processed.
- 200 for applied, ignored (stale), duplicate, or unknown payment; 5xx only for transient failures, so the gateway retries.

**4. One function applies every outcome:** `PaymentsService.applyOutcome(paymentId, outcome, event?)`. The webhook, the gateway's direct decline, and (7b) reconciliation all call it. Every step is a guarded transition (`UPDATE … WHERE status IN (allowed) RETURNING`), so applying an outcome twice, late, or out of order is a no-op.

| Outcome | From | Result |
|---|---|---|
| succeeded | initiated, unknown | FR-18 check → **confirm**, or **cancel + refund** (FR-19) |
| succeeded | failed | **refund** (we had given up; the money came anyway) |
| failed | initiated, unknown | FR-20: order failed, hold released, seats free at once |
| refunded | refund_pending | refunded |
| anything else | — | ignored |

**5. Confirmation (FR-18): lock, then decide on what is there now.** Lock the order's seats in id order (ADR-011: seats → hold → order → payment), read their latest committed versions under the lock, and confirm only if every seat is held by this order's hold (expired or not: nobody took it) or is effectively available. Then seats `sold` (hold columns cleared), bookings created, hold `converted`, order `confirmed`, payment `succeeded`. Otherwise release what is still ours, cancel, `refund_pending`, and request the refund after commit.

Because `now()` is the transaction start (Phase 6 lesson), the only possible mistake is to think a just-freed seat is still taken: an unnecessary refund, never a double sale.

**6. Database backstops.** `bookings UNIQUE (event_seat_id)`: no seat sold twice (NFR-1). `bookings (order_id, event_seat_id)` → `order_items`: a booking is one of its order's seats. `payments UNIQUE (order_id)`: one payment per order. New invariants: money taken ⇒ confirmed order with every seat booked (NFR-2); confirmed ⇒ succeeded payment and converted hold; refunds only on cancelled/failed orders; sold ⇔ booking; payment amount = order total.

**7. The simulated gateway** (`simulated-gateway.ts`) implements `PaymentGateway`. Behaviour by token, like test cards: `sim_ok`, `sim_decline`, anything else declined. Its webhooks go to an outbox: in dev/Docker a dispatcher POSTs them **signed, over real HTTP** to our endpoint (retrying failures); tests flush the outbox themselves to deliver late, twice, concurrently, or out of order. State is in memory (lost on restart): acceptable for a simulation, and the interface is where a real adapter would go.

## Evidence (`payments.test.ts`, `payments-concurrency.test.ts`)

- Same event ×5 sequentially: applied once, 4 duplicates, one `payment_events` row (PRD §11 #7). ×5 concurrently: exactly one applied.
- Late success, seats untouched (or already reset by the sweeper): confirmed. Late success, a seat taken: cancelled, the other seat freed, the new holder untouched, refund → refunded.
- Late success vs a grabber at the same instant, 20 runs (×3): exactly one gets the seat every run; both outcomes occur (Ann/Ben 14/6, 13/7, 8/12); invariants hold.
- Real server, real HTTP: `sim_ok` order confirmed ~0.5 s after checkout; `sim_decline` failed at once, its webhook ignored.

| Mutation | Result |
|---|---|
| No webhook dedupe | State still correct (guards ignored the repeats) but duplicates were reported as "ignored", not "duplicate" |
| No seat check | Ann **confirmed for a seat Ben validly held**; Ben's later payment hit `UNIQUE(event_seat_id)` → **500** (gateway would retry forever) |
| No seat check, no `UNIQUE` | **One seat sold twice** (two bookings) |

## Alternatives considered

- **Call the gateway inside the checkout transaction.** Holds locks and a connection for the gateway's latency, and a gateway success followed by a rollback is money without an order. Rejected by ADR-005.
- **Wait for the gateway before responding.** Simpler for clients, but the stored idempotent response would no longer be what the client first received.
- **Separate gateway process/container.** More realistic networking, more moving parts. The in-process outbox plus real HTTP delivery already exercises the webhook path end to end.
- **Dedupe only, no guarded transitions (or the reverse).** The mutation table shows each alone is insufficient for some failure; together they are cheap.

## Consequences

- PR 7b must route reconciliation through `applyOutcome` too: one state machine, many reporters.
- A payment stuck `initiated` (crash, lost webhook) and a refund stuck `refund_pending` have no automatic resolution until 7b. *(Resolved by ADR-014: the reconciler.)*
- The simulated gateway forgets charges on restart; in dev, reconciliation (7b) would then see "not found".

## Revisit when

- A real gateway is integrated (consider authorize/capture, ADR-005).
- Webhook volume makes per-event transactions a bottleneck (Phase 8 measures).
