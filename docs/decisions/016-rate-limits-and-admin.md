# ADR-016: In-process token-bucket rate limits on the abusable endpoints; a minimal, operator-created admin

- Status: Accepted
- Date: 2026-12-23

## Context

Two gaps were left open for Phase 9.

**1. Abuse.** Every rule so far protects correctness: no double booking, no double charge. Nothing stops one client from doing far too much:
- **Password guessing.** `POST /v1/auth/login` answers as fast as argon2 allows, for ever.
- **Hold hoarding** (PRD §2). The per-hold and per-user seat limits (§6.2) cap how much one user holds *at a time*. But a bot can release and re-hold in a loop, or spread across many accounts from one machine, and keep a drop's best seats out of reach.
- **Checkout hammering.** Every checkout opens a transaction, takes row locks and may call the gateway.

**2. Admin.** PRD §3 promised an `admin` role that is never granted through the API, and §13 left open which admin views are actually needed. ADR-014 leaves payments the reconciler cannot settle (`unknown` for too long, refunds that keep failing) "for a human", but that human had no way to find them except SQL.

## Decision

### Rate limits

**1. A token bucket per key, in process** (`src/lib/token-bucket.ts`). Each key gets a bucket of `capacity` tokens that refills continuously at `capacity` per window (one minute). A request takes one token, or is refused if none is left.
- **Refill is lazy.** Tokens are computed from the elapsed time when the key is next seen, so there are no timers.
- **Memory is bounded.** At most 100,000 keys; the least recently used is evicted first. Evicting a key resets its budget, which is generous, never wrongly strict.

**2. Limits only where abuse costs something**, each with its own key (`src/http/middleware/rate-limit.ts`). Defaults per minute, all configurable (ADR-006):

| Policy | Key | Default | Protects against |
|---|---|---|---|
| `auth-ip` | client IP | 30 | one IP cycling through many emails (credential stuffing), mass sign-ups |
| `login` | client IP + email | 5 | guessing one account's password |
| `holds-user` | user id | 20 | one account hoarding by hold/release loops |
| `holds-ip` | client IP | 60 | many accounts on one machine |
| `checkout-user` | user id | 20 | checkout floods |

- **The login key includes the IP on purpose.** Keyed by email alone, anyone could lock a victim out of their own account by failing five logins for them. With IP + email the attacker exhausts only their own budget. A test proves the victim can still log in from their own IP.
- **The limiter runs before the credentials check**, so a correct password counts too. Otherwise a 401 vs 429 difference would tell an attacker when they had guessed right.
- **Holds check the IP first, then the user**, so a request refused by the IP limit does not use up the user's budget.

**3. Refusals are 429 Problem Details** (`/problems/rate-limited`, with the `policy` that refused) plus `Retry-After` and `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers. Allowed responses carry the same headers for the tightest policy that applied. Every refusal is logged and counted in `seatlock_rate_limited_total{policy}`.

**4. The client IP is the socket address unless `TRUST_PROXY_HOPS` says otherwise** (default 0). Trusting `X-Forwarded-For` without a proxy in front would let any client choose a new IP per request and walk straight through the IP limits. Behind one proxy, set it to 1.

**5. Load tests and the test suite turn limits off** (`RATE_LIMITS_ENABLED=false`). A load test from one machine is exactly what a limit exists to stop; measuring it would measure the limiter.

### Admin

**6. Admin is granted only by an operator:** `npm run admin:promote -- <email>` on a machine with database access. No route can grant it. The promoted user must log in again: their current token still carries the old role until it expires (ADR-007).

**7. One admin view: the payments that need a human.** `GET /v1/admin/payments?status=initiated|unknown|refund_pending&limit=` lists payments without a final outcome, across all users, oldest first, capped at 200. It is backed by an explicit admin method, `listUnresolvedForAdmin`; the owner-scoped queries are not loosened (ADR-009). From an item, the admin opens the order with the existing `GET /v1/orders/:id`, which has allowed admins since Phase 6 (FR-15) but was unreachable while no admin could exist. An admin *list* of all orders is not built: nothing in the MVP needs it.

## Alternatives considered

- **Fixed window** (count per calendar minute). Simplest, but a client can send the full limit at 12:00:59 and again at 12:01:00: double the limit in two seconds. A unit test shows the token bucket has no such boundary.
- **Sliding log** (store every request time). Exact, but memory grows with traffic. The token bucket stores two numbers per key.
- **Redis-backed limits** (shared across instances). Needed only once there are several API instances: with N instances an in-process limit is really N times the limit. SeatLock runs one instance (ADR-008, ADR-015), so Redis would add a network hop and a dependency for nothing. A limiter is also a place where Redis is safe to add later: losing it means limits reset, never a double booking.
- **A library** (`express-rate-limit`). Fine in production. But the algorithm is small, and owning it is the point of this project: we can test its maths with a fake clock.
- **Limiting every endpoint.** Public reads (the seat map) are cached (ADR-015) and cheap. A general flood is better stopped at the edge (load balancer, CDN, WAF), before it costs this process anything.
- **CAPTCHA or account lockout.** Lockout by account is exactly the victim-lockout attack above. CAPTCHA needs a front end.
- **A full admin API** (users, events, orders). No current need. Every admin route is another surface that must not leak data.

## Consequences

- One script or one machine can no longer guess passwords or churn holds at full speed. A real attacker with many IPs (a botnet) still can, more slowly. That needs edge defences, which are out of scope.
- **Shared IPs are a real cost.** A campus or office behind one NAT address shares the `auth-ip` and `holds-ip` budgets. The IP limits are deliberately looser than the per-user ones for this reason.
- **Restarting the API resets every bucket.** That is acceptable for abuse limits; nothing about correctness depends on them.
- `TRUST_PROXY_HOPS` must match the deployment. Too low, and every user behind the proxy shares one IP. Too high, and clients can forge their IP.
- An operator can see stuck payments through the API, but still resolves them by hand. There is no admin action to force an outcome.

## Revisit when

- The API runs as more than one instance: move the buckets to a shared store (Redis is the obvious choice), or make the limits per-instance on purpose.
- Logs show legitimate users being refused (`seatlock_rate_limited_total` rising outside a drop), or a NAT'd group complaining: loosen the IP limits or key them differently.
- Support needs more than the stuck-payment list: add admin views one by one, each with an explicit admin query.
