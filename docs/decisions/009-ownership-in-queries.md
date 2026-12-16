# ADR-009: Ownership is enforced inside queries; non-owners get 404

- Status: Accepted
- Date: 2026-12-16

## Context

Role checks (`requireRole('organizer')`) let *every* organizer through. Most resources from Phase 3 on (venues, events, and later holds and orders) belong to one user, and only that user may see or change them. We need a pattern that is hard to forget, safe under concurrency, and consistent across modules.

## Decision

1. **Ownership is a condition in the query itself**, never a separate check in a handler:
   `UPDATE events SET … WHERE id = $1 AND organizer_id = $me AND status = 'draft'`.
   A request for someone else's resource simply matches no row.
2. **Non-owners get 404, exactly like a nonexistent resource.** The API never confirms that another user's draft, hold, or order exists.
3. **State conditions go in the same statement.** "Only drafts can be edited" and "only future events can be published" are part of the `WHERE`. Check and change happen atomically, so concurrent requests cannot both succeed (test: five concurrent publishes give one 200 and four 409s).
4. When a conditional update matches nothing, a follow-up read (`ownedState`) only **explains** why (404, 409, or 422). It never decides. If that read is stale because of a race, the worst case is a slightly wrong error message, never a wrong change.
5. **The schema backs this up** where a relationship crosses ownership: composite foreign keys guarantee an event's venue belongs to the event's organizer, and a seat's price tier belongs to the seat's event.

## Alternatives considered

- **Fetch, then check ownership in code, then update.** Easy to forget on a new endpoint. A 403 reveals that the resource exists. It needs a transaction or lock to be safe against concurrent changes between the check and the update.
- **403 for non-owners.** More "honest" about why, but leaks existence (for example, of unpublished events). 404 is the common choice for private resources.
- **PostgreSQL row-level security.** Enforces ownership even for hand-written SQL. Requires per-request database roles or session settings, which adds complexity we do not need at this size.

## Consequences

- Every repository method that touches an owned resource takes the caller's ID as an argument. It is visible in the signature, and a reviewer can spot a missing one.
- Mutation tests prove it: removing `organizer_id` from the edit query makes the cross-organizer test fail (another organizer renamed the event).
- Some error paths need a second query to explain the failure. That only happens on the unhappy path.

## Revisit when

- An admin role needs to act on others' resources (Phase 9): add explicit admin-scoped methods rather than loosening the owner-scoped ones.
