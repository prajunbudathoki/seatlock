# ADR-006: Business limits are configuration; money is integer cents

- Status: Accepted
- Date: 2026-12-14

## Context

The system needs concrete limits to be testable and to resist hold-hoarding, and a safe money representation.

## Decision

- Defaults: hold 10 min, payment window 15 min, 1–8 seats per hold, one active or payment_pending hold per user per event.
- These are **validated configuration** (environment variables parsed with Zod at startup), not constants scattered in code. Tests can shorten them.
- Money is stored and transmitted as **integer cents** plus a currency code (USD only). Never floating point.
- Orders store a **price snapshot** per seat at checkout, so later price changes never alter existing orders.

## Alternatives considered

- **Floats or JS numbers for decimals.** Rejected: binary floating point cannot represent 0.10 exactly, which causes rounding errors.
- **PostgreSQL `numeric` with decimal strings.** Valid. Integer cents are simpler for a single currency.

## Consequences

- Per-user limits reduce, but do not eliminate, abuse. Bots with many accounts still need rate limiting (Phase 9).

## Revisit when

- We support multiple currencies (minor units differ per currency).
