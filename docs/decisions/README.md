# Architecture Decision Records

An ADR records one significant decision: the problem, what we chose, what we rejected, and what it costs us. ADRs are not rewritten when a decision changes. Write a new ADR that **supersedes** the old one, and update the old one's status.

| ADR | Title | Status |
|---|---|---|
| [001](001-seat-hold-data-model.md) | Seat hold data model: stored status with timestamp-derived validity | Accepted |
| [002](002-seat-locking-strategy.md) | Seat locking: pessimistic row locks in sorted order | Accepted |
| [003](003-database-clock.md) | The database clock decides all time-based rules | Accepted |
| [004](004-expiry-cleanup-job.md) | Expiry cleanup is housekeeping, not correctness | Accepted (refined by 011) |
| [005](005-checkout-and-late-payments.md) | Checkout extends holds; late payments are re-validated or refunded | Accepted |
| [006](006-business-defaults.md) | Business limits are configuration; money is integer cents | Accepted |
| [007](007-authentication.md) | Authentication: argon2 passwords and short-lived JWTs | Accepted |
| [008](008-stack-and-redis-deferral.md) | Core stack, and deferring Redis until measured | Accepted (conditions evaluated in 015) |
| [009](009-ownership-in-queries.md) | Ownership is enforced inside queries; non-owners get 404 | Accepted |
| [010](010-seat-claim-strategy-comparison.md) | Keep row locks for claiming seats, after measuring the alternative | Accepted (confirms 002) |
| [011](011-lock-order-and-expiry-sweeper.md) | One lock order across transactions, and a SKIP LOCKED expiry sweeper | Accepted (refines 004) |
| [012](012-idempotency-and-checkout.md) | Idempotency keys live in the same transaction as the work; checkout has three layers | Accepted |
| [013](013-payments-gateway-and-webhooks.md) | Payments: gateway behind an interface, outcomes by verified webhook, one place that applies them | Accepted (completed by 014) |
| [014](014-payment-reconciliation.md) | Payment uncertainty: timeouts become `unknown`, and a leased reconciler asks the gateway | Accepted |
| [015](015-seat-map-cache-and-redis.md) | Cache seat-map responses in process for 1 second; Redis still not needed | Accepted (evaluates 008) |
| [016](016-rate-limits-and-admin.md) | In-process token-bucket rate limits on the abusable endpoints; a minimal, operator-created admin | Accepted |
| [017](017-openapi-from-zod.md) | Generate the OpenAPI document from the Zod schemas, and hold it to the running API with tests | Accepted |
| [018](018-docs-page-and-race-demo.md) | Serve interactive API docs, and a race demo that runs the race on the server, off by default | Accepted |

## Template

```markdown
# ADR-NNN: Title

- Status: Proposed | Accepted | Superseded by ADR-XXX
- Date: YYYY-MM-DD

## Context
What problem forces a decision?

## Decision
What we chose.

## Alternatives considered
What else we looked at and why we rejected it.

## Consequences
What gets easier, what gets harder, what we must now be careful about.

## Revisit when
The concrete signal that should make us reconsider.
```
