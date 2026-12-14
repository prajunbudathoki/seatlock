# ADR-001: Seat hold data model: stored status with timestamp-derived validity

- Status: Accepted
- Date: 2026-12-14

## Context

Every event seat must be in exactly one of: available, held by one hold, or sold. Holds expire after a fixed time. We need a representation that:

1. Gives concurrent requests a single place to contend on (so locking is simple).
2. Treats an expired hold as available **immediately**, without waiting for any cleanup job.
3. Lets the database itself enforce "never sold twice".

Availability belongs to the **event seat**, not the venue seat: the same physical seat is sold separately for every event.

## Decision

Each `event_seats` row stores:

- `status`: `available | held | sold`
- `hold_id`: the hold currently holding the seat (null unless `held`)
- `held_until`: when that hold stops being valid (null unless `held`)

**Effective availability** is derived:

```
available  ⇔  status = 'available'
           OR (status = 'held' AND held_until <= now())
```

All reads and writes use effective availability, never the raw `status` alone. A separate `holds` table records the hold's owner, state, and history. A `bookings` table with a **unique constraint on `event_seat_id`** is the final safety net against double sale.

Event seats are **copied** from the venue layout when the event is created.

## Alternatives considered

- **Derive everything from a `holds` / `hold_seats` table** with a uniqueness rule on "currently valid" holds. Rejected: validity depends on `now()`, and PostgreSQL only allows immutable expressions in partial index predicates, so "unique among unexpired holds" cannot be a simple partial unique index. Enforcing it would need an exclusion constraint on time ranges, which is much harder to reason about for a first version.
- **Stored status only, with expiry applied by a cleanup job.** Rejected: between job runs, expired holds would wrongly block seats. Correctness would depend on a background process.
- **Event seats that reference venue seats live** instead of copying. Rejected: changing a venue layout would silently change published events.

## Consequences

- One row per seat per event is the unit of locking. This makes ADR-002 straightforward.
- **Every query must apply the effective-availability rule.** Forgetting it in one place is a bug. Mitigation: define it once (a single repository function and/or SQL view) and never hand-write the condition elsewhere.
- Row count grows as seats × events. That is fine at the scale we target.

## Revisit when

- We add general admission (counter-based inventory needs a different model).
- The effective-availability rule turns out to be duplicated or forgotten in practice.
