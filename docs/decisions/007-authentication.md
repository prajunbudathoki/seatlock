# ADR-007: Authentication: argon2 passwords and short-lived JWTs

- Status: Accepted
- Date: 2026-12-14

## Context

We need authentication and role-based authorization (customer, organizer, admin). Auth is necessary but is **not** the learning focus, so it should be secure and simple.

## Decision

- Email and password registration. Passwords are hashed with **argon2id**.
- Login returns a **short-lived JWT access token** (around 1 hour) containing the user ID and role, sent as `Authorization: Bearer`.
- Middleware authenticates the token. Handlers check **ownership** of each resource (role alone is not enough).
- Signing secret comes from validated configuration.
- No refresh tokens in the MVP.

## Alternatives considered

- **Server-side sessions in PostgreSQL.** Revocable immediately, and also simple. Slightly less typical for a pure JSON API, and needs a session lookup on every request. A reasonable choice. JWT was chosen because it is the common expectation for stateless APIs and keeps the hot path free of an extra query.
- **Third-party identity provider.** Hides the auth flow and adds an external dependency for a local project.

## Consequences

- **Tokens cannot be revoked before expiry.** A changed role or banned user keeps access for up to one hour. This is documented as a known limitation.
- No refresh means users log in again after expiry. Acceptable for an API demo.

## Revisit when

- We need logout, revocation, or long sessions (add refresh tokens with rotation, or switch to sessions).
