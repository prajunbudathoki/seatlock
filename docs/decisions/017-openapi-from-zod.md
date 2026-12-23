# ADR-017: Generate the OpenAPI document from the Zod schemas, and hold it to the running API with tests

- Status: Accepted
- Date: 2026-12-23

## Context

PRD §7 promised an OpenAPI document. An API description is only useful if it is true, and hand-written ones drift: a field gets added to a response, a route is added, a limit changes, and nobody updates the YAML. Clients then trust a document that is wrong, which is worse than having none.

SeatLock already validates every request with Zod. Zod 4 converts schemas to JSON Schema 2020-12 (`z.toJSONSchema`), the dialect OpenAPI 3.1 uses. Responses had no schemas: services return plain TypeScript objects.

## Decision

**1. Requests: the document uses the same Zod objects the routes validate with.** They are imported, not copied, so a request field or limit cannot differ between the document and the code. The hold limit is built from `MAX_SEATS_PER_HOLD`, so the document shows the configured value. Schemas are converted with `io: 'input'`: a field with a default is optional, and a transformed time zone is a string, which is what a client may send.

**2. Responses: Zod schemas written for the document** (`src/http/openapi/responses.ts`). They are strict (an undocumented field is an error), except Problem Details, which RFC 9457 lets carry extensions. They are **not** used at runtime: responses are still built by the services, with no extra parsing on the hot path.

**3. One list of operations** (`src/http/openapi/operations.ts`): method, path, auth, roles, idempotency key, rate limiting, body, query and responses, including errors. `document.ts` turns it into OpenAPI 3.1, with every named schema as a `$ref`. Rate-limited operations get their 429 response automatically. The document is built once at startup and served at `GET /openapi.json`.

**4. Tests hold the document to the running API** (`test/integration/openapi.test.ts`):
- **Validity:** the document passes the official OpenAPI 3.1 schema (`@seriousme/openapi-schema-validator`, a dev dependency).
- **Route parity:** the list of operations equals the routes Express actually serves, read from the router stack. A new route without documentation fails, and so does documentation for a route that does not exist.
- **Contracts:** one journey (organizer → event → hold → checkout → webhook → order → admin) drives every documented success response and parses each real body with its schema. A last test fails if any documented 2xx was never produced. Common errors (400, 401, 403, 404, 409 with `unavailableSeatIds`, 429) are checked too.

## Alternatives considered

- **Hand-written YAML.** Readable, and the most common approach. But nothing ties it to the code, so it drifts silently.
- **A library** (`zod-openapi`, `@asteasolutions/zod-to-openapi`). Useful once there are many routes, but Zod 4 already does the hard part (schema conversion). What is left is a builder of about 200 lines (`document.ts`) that turns the operations list into paths, parameters and responses. Owning it keeps a dependency out, and it is small enough to read.
- **Generating routes from the document (design-first).** A good fit when a contract is agreed before code exists, and for teams sharing an API across languages. Here the code came first; rewriting routing around a generator would be churn for no new guarantee.
- **Validating responses at runtime.** It would catch drift in production, but it costs every request, and a mismatch would turn a working response into a 500. Tests catch the same drift before merge.

## Consequences

- **What is caught:** a response field added, removed, renamed or made nullable fails a test until the document says the same. Mutations confirmed each of these, and that an undocumented route fails parity.
- **Response schemas are maintained by hand.** The tests keep them honest, but writing them is still work.
- **Error responses are documented by status and description,** with a shared Problem schema. Their exact `type` values are described, not enumerated.
- **The strictness is ours, not the client's.** Clients reading `additionalProperties: false` may reject a future response with a new field. Before publishing to external consumers, consider relaxing response strictness in the document while keeping it strict in tests.

## Revisit when

- External clients generate SDKs from the document: decide the compatibility policy (relax `additionalProperties`, version the API).
- The operations list grows past what one file reads comfortably: move each module's entries next to its routes, or adopt a library.
