# ADR-005: Checkout extends holds; late payments are re-validated or refunded

- Status: Accepted (implemented by [ADR-013](013-payments-gateway-and-webhooks.md); reconciliation in PR 7b)
- Date: 2026-12-14

## Context

Payments are slow and unreliable. A customer can start paying at minute 9 of a 10-minute hold. The payment may succeed after the hold has expired, after which another user may have taken the seat. The customer has now paid for a seat we cannot give them.

## Decision

1. **Prevent.** Checkout moves the hold to `payment_pending` and extends the hold's and its seats' expiry to `checkout time + 15 min` (the payment window). Normal payments finish well within it.
2. **Never hold locks during the gateway call.** Checkout commits the order and hold changes, then calls the gateway outside any transaction.
3. **Re-validate on confirmation.** When a success arrives (webhook or reconciliation), lock the seats in ID order (ADR-002). Confirm only if every seat is still held by this hold, **or** is effectively available. A late payment is honored if nobody took the seat.
4. **Compensate otherwise.** The order becomes `cancelled`, the payment `refund_pending`, and a simulated refund is issued. Money is never kept without a booking.
5. **Never guess.** Gateway timeouts produce payment state `unknown`, never `failed`. A reconciliation job asks the gateway for the true outcome.
6. **Webhooks are idempotent.** Each gateway event ID is processed at most once. State transitions are guarded (for example, an already-`confirmed` order ignores a second success).

## Alternatives considered

- **Reject every payment that arrives after expiry**, even if the seat is still free. Simpler, but it refunds customers for no reason.
- **Authorize, then capture.** Authorize the card, confirm the booking under lock, then capture the funds. This is how real gateways avoid most refunds. It is a strong option, but adds a payment state machine we do not need for a simulated gateway. Noted as a stretch improvement.
- **Infinite hold while paying.** Rejected: an abandoned or stuck payment would lock seats forever.

## Consequences

- A refund path must exist and be tested, even in the MVP.
- A seat can be "effectively available" while its old hold is still `payment_pending`. That is intended: the seat is free and the money question is tracked on the order and payment.
- The reconciliation job becomes a required component, not an optional one.

## Revisit when

- We integrate a real gateway (switch to authorize/capture).
