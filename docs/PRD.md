# SeatLock: Product Requirements Document

| | |
|---|---|
| Version | 2.0 (Phase 0) |
| Last updated | 2026-12-14 |
| Status | Agreed baseline. Change it through review, and record architectural changes as ADRs. |

## 1. Overview

SeatLock is a backend API for selling **assigned seats** at events. Users browse events, view a seat map, place a temporary hold on seats, check out, and pay through a simulated payment gateway.

The defining requirement: **a seat is never sold twice, and never held by two users at once**, no matter how many requests arrive at the same moment, how often they are retried, or how payments fail.

## 2. Problems we must handle

| Problem | Example | Where it is handled |
|---|---|---|
| Race condition on a seat | 100 users click "reserve A12" in the same millisecond | §6.2, ADR-002 |
| Deadlock on multi-seat holds | User 1 reserves A12+A13 while user 2 reserves A13+A12 | ADR-002 |
| Abandoned checkout | User holds seats and closes the tab | §6.3, ADR-004 |
| Duplicate request | Client retries checkout after a network timeout | §8 |
| Payment arrives after hold expiry | Payment succeeds 1 s after the hold expired | §6.5, ADR-005 |
| Unknown payment outcome | Gateway times out: was the customer charged? | §5.4, §6.5 |
| Duplicate / out-of-order webhooks | Gateway sends "succeeded" twice | §6.5 |
| Hold hoarding | A bot holds every seat repeatedly | §6.2 limits, plus per-user and per-IP rate limits on holds (ADR-016) |

## 3. Users and roles

| Role | Can do |
|---|---|
| **Customer** | Browse published events, hold seats, check out, view **their own** holds and orders. |
| **Organizer** | Everything a customer can, plus create venues and events, and manage **their own** events. Cannot see other organizers' events in draft or their buyers. |
| **Admin** | Support and monitoring. In the MVP: the payments that need a human, and any single order (ADR-016). |

Every user has exactly one role in the MVP.

**How roles are assigned (decided 2026-12-15):** at sign-up a user chooses `customer` (default) or `organizer`, with no approval step. `admin` can **never** be created through the API. Admins are created by an operator-run script, `npm run admin:promote -- <email>` (Phase 9, ADR-016). An organizer approval workflow is out of scope: it adds process without teaching anything this project is about.

## 4. Domain model

| Concept | Meaning |
|---|---|
| **Venue** | A place with a fixed seat layout. Owned by an organizer. |
| **Venue seat** | A physical seat in a venue: section, row, number. Has no availability. |
| **Event** | A dated occurrence at a venue. Owned by an organizer. Has price tiers. |
| **Price tier** | A named price for an event (for example "Floor: $120.00"). |
| **Event seat** | One venue seat *at one event*. **This is where availability lives.** Created by copying the venue layout when the event is created, so later venue changes never affect existing events. Each event seat belongs to one price tier. |
| **Hold** | A temporary claim by one user on one or more event seats of one event. Has an expiry time. |
| **Order** | Created from a hold at checkout. Stores a **snapshot** of seat prices at checkout time. |
| **Payment** | One attempt to charge for an order through the (simulated) gateway. |
| **Booking** | A sold event seat linked to a confirmed order. The final record that a user owns a seat. |

## 5. State machines

Any transition not listed below is illegal and must be rejected.

### 5.1 Event

```
draft ──publish──▶ published
```

- Only `published` events are visible to customers and can be held.
- The seat layout and price tiers are **frozen** after publishing (editing prices of held or sold seats is out of scope).
- Event cancellation and completion are out of scope for the MVP.

### 5.2 Event seat (ADR-001)

Stored columns: `status`, `hold_id`, `held_until`.

```
available ──hold──▶ held ──payment confirmed──▶ sold
    ▲                 │
    └─release/expire──┘
```

**Effective status** (what every read and every write must use):

| Stored state | Effective status |
|---|---|
| `available` | available |
| `held` and `held_until > now()` | held |
| `held` and `held_until <= now()` | **available** (expired, even if not cleaned up yet) |
| `sold` | sold (terminal) |

`now()` is always the **database** clock (ADR-003).

### 5.3 Hold

```
active ──checkout──▶ payment_pending ──payment succeeded + seats honored──▶ converted
  │                        │
  │                        └──payment failed, or seats not honored──▶ released
  ├──user release──▶ released
  └──expires_at passes──▶ expired
```

- `active`: `expires_at = created_at + 10 min`.
- `payment_pending`: on checkout, the hold's and its seats' expiry is extended to `checkout time + 15 min` (ADR-005).
- A `payment_pending` hold leaves that state **only through the payment outcome**, never through time. If the payment window passes first, its seats become *effectively* available (their `held_until` has passed), but the hold stays `payment_pending` until the payment resolves. FR-18 then decides whether a late success can still be honored.
- On `released` or `expired`, seats become effectively available.
- `expired` is a recorded fact for history. Correctness never depends on writing it (§6.3).

### 5.4 Order

```
pending_payment ──payment succeeded and seats honored──▶ confirmed
       │
       ├──payment failed──▶ failed
       └──payment succeeded but seats not honored──▶ cancelled (refund issued)
```

An order stays `pending_payment` while the payment outcome is unknown, even after its hold expires. Reconciliation (§6.5) resolves it.

### 5.5 Payment

```
initiated ──▶ succeeded ──(only if seats not honored)──▶ refund_pending ──▶ refunded
    │
    ├──▶ failed
    └──▶ unknown ──reconciliation──▶ succeeded | failed
```

- `unknown`: the gateway timed out or never answered. **Never assume** `failed`, because the customer may have been charged. Only the gateway's answer moves it on: a webhook, or reconciliation asking the gateway. If the gateway has no charge at all, the payment is resubmitted with the same idempotency key while the hold window is open, and failed once it has closed (ADR-014).
- `refund_pending`: a refund was requested. Reconciliation asks again (same key) until the gateway reports it refunded.

## 6. Functional requirements

### 6.1 Events and seats

- FR-1: Organizers create venues with a seat layout, sent compactly as sections → rows → seat count and expanded by the server into seats numbered 1..n. At most 10,000 seats per venue. Venues cannot be edited after creation (MVP). Venues are private to their organizer.
- FR-2: Organizers create events at their own venues and define price tiers. **Each tier covers whole sections**, and every section must be covered by exactly one tier (otherwise 422 listing missing and unknown sections). Per-seat price overrides are out of scope.
- FR-3: Creating an event copies the venue layout into event seats.
- FR-4: Anyone can list published events (paginated) and view an event's seat map with the **effective status** of each seat.
- FR-5: Seat-map reads may be slightly stale. The guarantee is enforced at write time, not read time. Responses are cached per event for up to `SEAT_MAP_CACHE_MS` (1 s by default, ADR-015).
- FR-5a: Only **draft** events can be edited (name, description, start time, time zone). Price tiers are fixed at creation. Publishing requires a start time in the future (database clock) and freezes the event.
- FR-5b: Another organizer's venue or event behaves as if it did not exist (404) for both reads and writes (ADR-009).
- FR-5c: The public list shows only published events that have not started, soonest first, with cursor pagination.

### 6.2 Holds

- FR-6: A customer holds 1–8 seats of one published event in a single request.
- FR-7: **All or nothing.** If any requested seat is not effectively available, no seat is held and the response lists the unavailable seats.
- FR-8: A user may have at most **one active or payment_pending hold per event**. (A payment stuck in `unknown` therefore blocks that user from a new hold on that event until reconciliation resolves it. This is accepted for the MVP.)
- FR-9: Users can view and release their own holds. Release is idempotent: releasing a hold that is already released or expired returns success. A `payment_pending` hold cannot be released (409); its outcome belongs to the payment (ADR-005).
- FR-10: Two concurrent holds can never both succeed on the same seat (ADR-002, verified in ADR-010).
- FR-10a: A hold request that waits more than 3 s for seat locks fails with `503` and `Retry-After: 1` rather than hanging.
- FR-10b: Hold creation accepts an optional `Idempotency-Key` (§8): a retried request gets the original hold back. Without a key, a retry gets `409 active-hold-exists` with the existing `holdId` (FR-8), so the client can still recover.

### 6.3 Expiry

- FR-11: A hold is valid only while `expires_at > now()` (database clock). Every query that checks availability or validity must apply this rule.
- FR-12: A background job resets expired seats to `available` and marks expired `active` holds as `expired`. It is **housekeeping only**. The system stays correct if the job is stopped (ADR-004). It never waits on request locks and is safe to run on several instances at once (ADR-011).

### 6.4 Checkout

- FR-13: Checkout converts an `active`, unexpired hold owned by the caller into an order with price snapshots, moves the hold to `payment_pending`, and starts a payment (the payment part arrives in Phase 7). A hold can become at most one order: a second checkout of the same hold gets `409 hold-already-checked-out` with the existing `orderId` (ADR-012).
- FR-14: Checkout requires an `Idempotency-Key` (§8) and a `paymentToken` from the gateway (never card data, NFR-5). The response is the committed order with its payment `initiated`; the outcome arrives by webhook and the client reads it from the order (ADR-013).
- FR-15: Orders and payments are only readable by their owner (and admins).

### 6.5 Payments (simulated gateway)

- FR-16: The simulated gateway can be configured to succeed, fail, time out, respond slowly, or send duplicate and out-of-order webhooks.
- FR-17: Payment results arrive by webhook. Webhooks are authenticated with an HMAC signature over the raw body and a timestamp (5-minute tolerance), and processed **idempotently** (a duplicate event changes nothing). Every outcome, whoever reports it, goes through one guarded state machine (ADR-013).
- FR-18: **Confirmation rule.** When a payment succeeds, in one transaction, lock the order's seats in ID order. Confirm only if **every** seat is either still held by this hold (`hold_id` matches) **or** effectively available. Then mark the seats `sold`, the hold `converted`, the order `confirmed`, and create bookings.
- FR-19: If the confirmation rule fails, the order becomes `cancelled`, the payment goes to `refund_pending`, and a (simulated) refund is issued.
- FR-20: If a payment fails, the order becomes `failed`, the hold becomes `released`, and its seats are available immediately.
- FR-21: A reconciliation job queries the gateway for payments stuck in `initiated`, `unknown` or `refund_pending` and applies FR-18 to FR-20 through the same state machine. A gateway call that does not answer within `GATEWAY_TIMEOUT_MS` makes a payment `unknown`, never `failed`. Each payment is leased with exponential backoff, so reconcilers in several processes do not repeat each other's work. The job never fails a payment just because it has retried many times (ADR-014).

### 6.6 Accounts

- FR-22: Register with email and password, log in, and receive a short-lived access token (ADR-007).
  - Emails are trimmed and lower-cased; one account per email, enforced by a unique constraint.
  - Passwords: 15–128 characters, no composition rules (following NIST SP 800-63B).
  - Login answers identically (same status, same body) for an unknown email and a wrong password.
- FR-23: Users can view their order history.

## 7. API conventions

- JSON over HTTPS, versioned under `/v1`.
- Errors use **RFC 9457 Problem Details** (`type`, `title`, `status`, `detail`, plus fields such as `unavailableSeatIds`).
- Collections use cursor pagination (`limit`, `cursor`).
- Money is an **integer number of cents** with a `currency` field (USD only in the MVP).
- Timestamps are ISO 8601 in UTC. Events store their local time zone separately for display.
- Every request gets a request ID, which is returned in the `X-Request-Id` header and included in every log line.
- The API is described by an OpenAPI 3.1 document, served at `GET /openapi.json` and generated from the request validation schemas (ADR-017).

### Initial endpoint sketch

| Method | Path | Who |
|---|---|---|
| POST | `/v1/auth/register`, `/v1/auth/login` | public |
| GET | `/v1/me` | any user |
| POST | `/v1/venues` | organizer |
| POST / PATCH | `/v1/events`, `/v1/events/:id` | organizer (owner) |
| POST | `/v1/events/:id/publish` | organizer (owner) |
| GET | `/v1/events`, `/v1/events/:id`, `/v1/events/:id/seats` | public |
| POST | `/v1/events/:id/holds` | customer |
| GET / DELETE | `/v1/holds/:id` | owner |
| POST | `/v1/holds/:id/checkout` | owner, requires `Idempotency-Key` |
| GET | `/v1/orders`, `/v1/orders/:id` | owner, admin |
| POST | `/v1/webhooks/payments` | simulated gateway (HMAC) |
| GET | `/v1/admin/payments` | admin |

## 8. Idempotency specification

Applies to `POST /v1/holds/:id/checkout` and `POST /v1/events/:id/holds`.

| Rule | Behavior |
|---|---|
| Key | `Idempotency-Key` header, a client-generated UUID. Required on checkout. |
| Scope | Unique per **(user, key)**. |
| Fingerprint | Hash of method + path + body. |
| First request | Take the key (a transaction-scoped lock), process the request, and store the status code and response body **in the same transaction** as the work (ADR-012). |
| Repeat, same fingerprint, completed | Return the **stored** response. Do not re-execute. |
| Repeat while still `in_progress` | `409 Conflict`. The client should retry later. |
| Same key, different fingerprint | `422 Unprocessable Content`. |
| Retention | 24 hours. |
| Which responses are stored | **Successes only.** A rejected request (4xx, 503) changed nothing and is not stored, so a retry runs again. Storing a 503 would make the retry fail forever. |

## 9. Business rules and defaults

| Rule | Value |
|---|---|
| Hold duration | 10 minutes |
| Payment window after checkout | 15 minutes |
| Seats per hold | 1–8 |
| Active holds per user per event | 1 |
| Currency | USD, integer cents |

These are configuration values, not hard-coded constants (ADR-006).

## 10. Non-functional requirements

### Correctness (non-negotiable)

- NFR-1: No seat is ever in two valid holds, and no seat is ever sold twice. This is enforced by the database, not only by application code.
- NFR-2: There is no reachable state where money is taken and neither a booking nor a refund exists.

### Performance (provisional targets)

These targets are **unverified**. Phase 8 measures the real numbers on documented hardware and revises them. We will not claim them before then.

- NFR-3: Hold creation p95 < 200 ms under a "ticket drop" scenario (hundreds of users competing for one event).
- NFR-4: Seat-map read p95 < 100 ms for a 5,000-seat event.

### Security

- NFR-5: Passwords are hashed with argon2. Card data is never received or stored (the gateway is simulated and tokenized).
- NFR-6: Every endpoint validates input with Zod. Every resource access checks ownership.
- NFR-7: Webhooks are verified by HMAC signature.

### Observability

- NFR-8: Structured JSON logs with request IDs. Every state transition of holds, orders, and payments is logged.
- NFR-9: Metrics for request latency, hold outcomes (won / conflict), lock waits, and payment outcomes (Phase 8). Implemented in `src/lib/metrics.ts`. Lock waits are approximated by seat-claim duration and lock-timeout and retry counters; Postgres does not report per-query lock waits cheaply.

### Maintainability

- NFR-10: Modular monolith. A fresh clone runs with `docker compose up`. CI runs all tests against a real PostgreSQL.

## 11. Success criteria (and how each is proven)

| # | Criterion | Proof |
|---|---|---|
| 1 | Two users cannot hold the same seat | N parallel hold requests for one seat give exactly 1 success and N−1 conflicts, across 100 repeated runs. An invariant query finds no seat with two valid holds. |
| 2 | Multi-seat holds never deadlock or partially succeed | Concurrent overlapping multi-seat requests in opposite orders: no 500s, every result is all-or-nothing. |
| 3 | Expired holds release their seats | A test with the cleanup job **disabled** shows an expired seat can be held again. |
| 4 | Repeated checkouts create one order and one payment | Duplicate and concurrent same-key requests produce one order. Different-body reuse gives 422. |
| 5 | Failed payments never confirm bookings | Gateway failure mode tests. |
| 6 | Late or unknown payments end consistently | Payment-after-expiry and timeout tests end in `confirmed`, or in `cancelled` + `refunded`. Nothing is stuck. Proven in `reconciliation.test.ts`: timeouts, lost webhooks, crashes after commit, outages, and failed refunds all settle. A 20-buyer mixed scenario ends with 0 unresolved payments, and the gateway's captured charges equal our `succeeded` payments (no money kept without a booking or a refund, NFR-2). |
| 7 | Duplicate webhooks are harmless | The same webhook delivered 5 times gives one state change. |
| 8 | Measured performance | k6 report with p50/p95/p99 and throughput on stated hardware. `docs/performance/baseline.md` (8a) and `docs/performance/seat-map-cache.md` (8b). On a quiet 4-core laptop shared with the load generator: NFR-3 holds at a 100 customers/s ticket drop (3 of 3 runs, p95 about 6 ms). NFR-4 holds at 640 seat-map reads/s with the 1 s cache (3 of 3), against 40/s without it. |
| 9 | Reproducible environment | `docker compose up` from a fresh clone. CI runs the full suite on every push. `npm run proof` runs the tests behind #1–#7 and prints a scoreboard. |

## 12. Out of scope (MVP)

General admission tickets; a customer-facing web front end (the `/demo` race page and `/docs` API browser are teaching tools, ADR-018); real payment gateways; customer or organizer cancellations and refunds outside FR-19; event cancellation; waiting rooms; multiple currencies; refresh tokens; email notifications; mobile apps; recommendations; analytics; microservices.

## 13. Open questions

- ~~Should organizers be able to block individual seats after publishing?~~ **Decided in Phase 3: no**, out of scope for the MVP.
- ~~Admin endpoints: which views are actually needed?~~ **Decided in Phase 9 (ADR-016):** one view, the payments without a final outcome (`GET /v1/admin/payments`). From there, `GET /v1/orders/:id` already lets an admin open any order (FR-15). An admin list of all orders is not built.
