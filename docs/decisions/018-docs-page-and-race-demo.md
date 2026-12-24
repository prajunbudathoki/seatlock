# ADR-018: Serve interactive API docs, and a race demo that runs the race on the server, off by default

- Status: Accepted
- Date: 2026-12-24

## Context

SeatLock is an API without a user interface, by design. Its guarantee is easy to state and hard to *see*: proving it means reading tests or running `npm run proof`. For a portfolio, and for learning, two things were missing:
- a way to browse and call the API without writing `curl` by hand;
- a visual of the core claim: many people try to hold the same seat at the same moment, and exactly one gets it.

The tempting version of the demo is a web page that fires 50 `fetch` requests at once. It does not work. Browsers open at most 6 connections per site over HTTP/1.1, so those requests reach the server mostly one after another. A naive check-then-write would also "pass" that race, so the demo would prove nothing.

## Decision

**1. Interactive API docs at `/docs`**: Swagger UI reading the live `/openapi.json` (ADR-017).
- **Self-hosted:** its files come from the `swagger-ui-dist` package, served at `/docs/assets`, not from a CDN. The page works offline and loads nothing from another site.
- **No inline script:** a small `docs.js` starts Swagger UI.
- **Always on:** the docs describe a public contract and add no new capability.

**2. A race demo at `/demo`**, with its API at `/v1/demo/*`.
- **`POST /v1/demo/events`:** creates a published 40-seat event owned by a fresh demo organizer.
- **`POST /v1/demo/events/:id/race`** with `{ seatIds, contenders }`:
  - Creates N demo customers.
  - Launches all N hold attempts at once on the server. Each runs in its own transaction, through the same `holds.create` the route uses; only HTTP is skipped.
  - Each contender asks for the seats in a shuffled order, which provokes deadlocks if locking were wrong.
  - Returns every attempt's outcome and its start and finish times, plus a database-wide invariant check.
- **The page** (`public/demo/`, plain JavaScript, no build step) draws the seat map, the result counts and a timeline. The timeline shows every attempt was launched before the winner finished: they really overlapped.

**3. Guard rails**, because the demo creates users and holds on request:
- **Off by default** (`DEMO_ENABLED=false`). Only the local Docker stack and `.env.example` turn it on. When off, neither the routes nor the page exist (404).
- **Demo events only:** races run only on events whose organizer is a demo account (`@demo.seatlock.invalid`, a reserved domain). A real event is "not found" and untouched.
- **Rate-limited per IP** (`demo-ip`, 20/min), at most 100 contenders per race, and at most `MAX_SEATS_PER_HOLD` seats.
- **Demo accounts cannot log in:** their password hash is a real argon2 hash of a random secret that is never stored.

## Alternatives considered

- **Race from the browser.** Rejected: it would be throttled to 6 connections, and so would show a race that never happened.
- **A server-side race that sends real HTTP requests to itself.** Closer to a real client, but the process must know its own address. The hold logic tested would be identical.
- **A "naive mode" that shows double booking.** Very persuasive, but it would put deliberately broken code in `src/` and leave real invariant violations in the database, which `check:invariants` would then report. `holds-naive.test.ts` already shows it (20 of 20 "winners").
- **Swagger UI from a CDN.** No dependency, but the page would load code from another site and stop working offline.
- **A front-end framework.** Two pages and no build step do not need one.

## Consequences

- **What you see:** anyone running the local stack can watch the guarantee hold in a browser. Removing the row lock made the demo show one winner per database connection, with violations reported. The demo tests catch that too.
- **What the timings mean:** they include waiting for a database connection, not just for the row lock. The page says so, and shows the pool size.
- **What it leaves behind:** every race creates demo accounts. They pile up in a local database. That is harmless, but it is not cleaned up.
- **One new runtime dependency** (`swagger-ui-dist`), served as static files.
- **The OpenAPI document** includes the demo routes only when the demo is enabled. Route parity is tested both ways.

## Revisit when

- Anyone proposes enabling the demo on a shared or public deployment: it would need authentication, cleanup of demo data, and a much lower limit.
- The API serves HTTP/2, which lifts the browser's 6-connection cap. A browser-side race becomes possible, but is still less controlled than the server-side one.
