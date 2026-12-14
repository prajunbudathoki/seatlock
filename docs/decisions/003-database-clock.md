# ADR-003: The database clock decides all time-based rules

- Status: Accepted
- Date: 2026-12-14

## Context

Expiry decisions compare a stored timestamp with "now". With several app instances, their clocks can drift apart by seconds. A hold could then be valid on one server and expired on another.

## Decision

All time-based rules (hold validity, effective availability, payment windows, idempotency retention) are evaluated in SQL using PostgreSQL's `now()`. Expiry timestamps are written as `now() + interval`, not computed in Node.

Note: `now()` returns the **start time of the current transaction**. Our transactions are short, so this is acceptable, and it gives a consistent "now" within a transaction.

## Alternatives considered

- **App server time (`Date.now()`).** Rejected: it differs per instance, and is untestable without mocking every call site.
- **A dedicated time service.** Unnecessary at this scale.

## Consequences

- One clock, so no skew between instances.
- Tests that need "time to pass" must manipulate stored timestamps (for example, set `held_until` into the past) rather than mock Node's clock. This is simpler and closer to reality.

## Revisit when

- We introduce a component that must make time decisions without database access.
