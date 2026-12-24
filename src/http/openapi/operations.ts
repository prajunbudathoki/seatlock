/**
 * Every route the API serves, described once. `document.ts` turns this list into OpenAPI 3.1, and
 * the tests hold it to the truth from both sides:
 * - route parity: every Express route is listed here, and everything listed here is routed;
 * - contracts: every 2xx response below is produced by a real request and parsed with its schema.
 *
 * Request schemas are the same Zod objects the routes use to validate, so inputs cannot drift.
 */
import type { z } from 'zod';
import { unresolvedPaymentsQuery } from '../../modules/admin/admin.schemas.js';
import { loginBody, registerBody } from '../../modules/auth/auth.schemas.js';
import {
  createEventBody,
  listEventsQuery,
  updateEventBody,
} from '../../modules/events/events.schemas.js';
import { createHoldBodySchema } from '../../modules/holds/holds.schemas.js';
import { createRaceBodySchema } from '../../modules/demo/demo.schemas.js';
import { checkoutBody } from '../../modules/orders/orders.schemas.js';
import { webhookEventBody } from '../../modules/payments/webhooks.routes.js';
import { createVenueBody } from '../../modules/venues/venues.schemas.js';
import * as R from './responses.js';

export type Method = 'get' | 'post' | 'patch' | 'delete';

export interface ResponseSpec {
  description: string;
  /** Absent: no body (204). */
  schema?: z.ZodType;
  /** Response headers worth documenting, by name. */
  headers?: Record<string, string>;
}

export interface Operation {
  method: Method;
  /** Express syntax (`/v1/events/:id`); converted to `{id}` in the document. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  /** `optional`: anonymous works, a token may show more (an organizer's own drafts). */
  auth: 'none' | 'bearer' | 'optional' | 'webhook';
  /** Roles allowed, when narrower than "any signed-in user". */
  roles?: readonly ('customer' | 'organizer' | 'admin')[];
  idempotencyKey?: 'optional' | 'required';
  rateLimited?: boolean;
  query?: z.ZodObject;
  body?: z.ZodType;
  responses: Record<number, ResponseSpec>;
}

const problem = (description: string): ResponseSpec => ({ description, schema: R.Problem });
const invalid = problem('Invalid input. Validation problems list each issue in `errors`.');
const notFound = (what: string) =>
  problem(`${what} not found, or not yours (ownership is checked in the query, ADR-009)`);

/** Named request bodies, so the document shows `RegisterRequest` rather than an anonymous shape. */
export function requestSchemas(maxSeatsPerHold: number) {
  return {
    RegisterRequest: registerBody,
    LoginRequest: loginBody,
    CreateVenueRequest: createVenueBody,
    CreateEventRequest: createEventBody,
    UpdateEventRequest: updateEventBody,
    CreateHoldRequest: createHoldBodySchema(maxSeatsPerHold),
    CheckoutRequest: checkoutBody,
    WebhookEvent: webhookEventBody,
    DemoRaceRequest: createRaceBodySchema(maxSeatsPerHold),
  };
}

export type RequestSchemas = ReturnType<typeof requestSchemas>;

/** `demo`: include the race demo's routes, which exist only when DEMO_ENABLED (ADR-018). */
export function operations(req: RequestSchemas, opts: { demo: boolean }): Operation[] {
  return [...coreOperations(req), ...(opts.demo ? demoOperations(req) : [])];
}

function demoOperations(req: RequestSchemas): Operation[] {
  return [
    {
      method: 'post',
      path: '/v1/demo/events',
      tag: 'Demo',
      summary: 'Create a 40-seat demo event, published, owned by a demo organizer',
      description: 'Only when DEMO_ENABLED (ADR-018). Rate-limited per IP.',
      auth: 'none',
      rateLimited: true,
      responses: { 201: { description: 'Created', schema: R.EventResponse } },
    },
    {
      method: 'post',
      path: '/v1/demo/events/:id/race',
      tag: 'Demo',
      summary: 'Launch N simultaneous hold attempts for the same seats',
      description:
        'Creates `contenders` demo customers, then starts all their hold attempts at once on the ' +
        'server, each asking for the seats in a shuffled order. Exactly one can win. Only for ' +
        'events the demo created. Only when DEMO_ENABLED (ADR-018).',
      auth: 'none',
      rateLimited: true,
      body: req.DemoRaceRequest,
      responses: {
        200: { description: 'The race, attempt by attempt', schema: R.DemoRaceResponse },
        400: invalid,
        404: problem('Not a demo event'),
      },
    },
  ];
}

function coreOperations(req: RequestSchemas): Operation[] {
  return [
    // ── Operations ──────────────────────────────────────────────────────────────
    {
      method: 'get',
      path: '/health',
      tag: 'System',
      summary: 'Liveness and database check',
      auth: 'none',
      responses: {
        200: { description: 'Serving', schema: R.Health },
        503: { description: 'The database is unreachable', schema: R.Health },
      },
    },
    {
      method: 'get',
      path: '/openapi.json',
      tag: 'System',
      summary: 'This document',
      auth: 'none',
      responses: { 200: { description: 'OpenAPI 3.1 document', schema: R.OpenApiDocument } },
    },

    // ── Auth ────────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/auth/register',
      tag: 'Auth',
      summary: 'Create an account',
      description: 'Role is `customer` (default) or `organizer`. Admin is never granted here.',
      auth: 'none',
      rateLimited: true,
      body: req.RegisterRequest,
      responses: {
        201: { description: 'Created', schema: R.UserResponse },
        400: invalid,
        409: problem('Email already registered'),
      },
    },
    {
      method: 'post',
      path: '/v1/auth/login',
      tag: 'Auth',
      summary: 'Get an access token',
      description:
        'Rate-limited per IP and per IP + email, before the password is checked (ADR-016).',
      auth: 'none',
      rateLimited: true,
      body: req.LoginRequest,
      responses: {
        200: { description: 'Signed in', schema: R.LoginResponse },
        400: invalid,
        401: problem('Wrong email or password (the same answer for both)'),
      },
    },
    {
      method: 'get',
      path: '/v1/me',
      tag: 'Auth',
      summary: 'The current user',
      auth: 'bearer',
      responses: {
        200: { description: 'The user', schema: R.UserResponse },
        401: problem('Missing or invalid token'),
      },
    },

    // ── Venues ──────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/venues',
      tag: 'Venues',
      summary: 'Create a venue from a compact layout',
      description: 'Sections contain rows; each row has a seat count. At most 10,000 seats.',
      auth: 'bearer',
      roles: ['organizer'],
      body: req.CreateVenueRequest,
      responses: {
        201: { description: 'Created', schema: R.VenueResponse },
        400: invalid,
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
      },
    },
    {
      method: 'get',
      path: '/v1/venues',
      tag: 'Venues',
      summary: 'Your venues',
      auth: 'bearer',
      roles: ['organizer'],
      responses: {
        200: { description: 'Venues', schema: R.VenueList },
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
      },
    },
    {
      method: 'get',
      path: '/v1/venues/:id',
      tag: 'Venues',
      summary: 'One of your venues, with its layout',
      auth: 'bearer',
      roles: ['organizer'],
      responses: {
        200: { description: 'The venue', schema: R.VenueResponse },
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
        404: notFound('Venue'),
      },
    },

    // ── Events ──────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/events',
      tag: 'Events',
      summary: 'Create a draft event',
      description: 'Every section of the venue must belong to exactly one price tier.',
      auth: 'bearer',
      roles: ['organizer'],
      body: req.CreateEventRequest,
      responses: {
        201: { description: 'Created', schema: R.EventResponse },
        400: invalid,
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
        404: notFound('Venue'),
        422: problem('Price tiers do not cover the venue (`/problems/invalid-price-tiers`)'),
      },
    },
    {
      method: 'patch',
      path: '/v1/events/:id',
      tag: 'Events',
      summary: 'Edit a draft event',
      auth: 'bearer',
      roles: ['organizer'],
      body: req.UpdateEventRequest,
      responses: {
        200: { description: 'Updated', schema: R.EventResponse },
        400: invalid,
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
        404: notFound('Event'),
        409: problem('Published events are frozen (`/problems/event-published`)'),
        422: problem('The new start time has passed (`/problems/event-in-past`)'),
      },
    },
    {
      method: 'post',
      path: '/v1/events/:id/publish',
      tag: 'Events',
      summary: 'Publish an event (freezes it)',
      auth: 'bearer',
      roles: ['organizer'],
      responses: {
        200: { description: 'Published', schema: R.EventResponse },
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
        404: notFound('Event'),
        409: problem('Already published'),
        422: problem('The start time has passed (`/problems/event-in-past`)'),
      },
    },
    {
      method: 'get',
      path: '/v1/me/events',
      tag: 'Events',
      summary: 'Your events, drafts included',
      auth: 'bearer',
      roles: ['organizer'],
      responses: {
        200: { description: 'Events (at most 200)', schema: R.EventList },
        401: problem('Missing or invalid token'),
        403: problem('Not an organizer'),
      },
    },
    {
      method: 'get',
      path: '/v1/events',
      tag: 'Events',
      summary: 'Upcoming published events',
      auth: 'none',
      query: listEventsQuery,
      responses: {
        200: { description: 'One page, soonest first', schema: R.EventPage },
        400: problem('Invalid `limit` or `cursor`'),
      },
    },
    {
      method: 'get',
      path: '/v1/events/:id',
      tag: 'Events',
      summary: 'Event detail with seat counts',
      auth: 'optional',
      responses: {
        200: { description: 'The event', schema: R.EventResponse },
        404: notFound('Event (drafts are visible only to their organizer)'),
      },
    },
    {
      method: 'get',
      path: '/v1/events/:id/seats',
      tag: 'Events',
      summary: 'Seat map with effective status',
      description: 'May be up to `SEAT_MAP_CACHE_MS` (1 s) stale (FR-5, ADR-015).',
      auth: 'optional',
      responses: {
        200: { description: 'Every seat of the event', schema: R.SeatMap },
        404: notFound('Event (drafts are visible only to their organizer)'),
      },
    },

    // ── Holds ───────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/events/:id/holds',
      tag: 'Holds',
      summary: 'Hold seats for 10 minutes, all or nothing',
      description:
        'Seats are claimed under row locks in sorted order (ADR-002): of any number of ' +
        'concurrent requests for a seat, exactly one succeeds.',
      auth: 'bearer',
      idempotencyKey: 'optional',
      rateLimited: true,
      body: req.CreateHoldRequest,
      responses: {
        201: {
          description: 'Held',
          schema: R.HoldResponse,
          headers: { 'Idempotent-Replayed': 'Present (`true`) when this is a stored replay' },
        },
        400: invalid,
        401: problem('Missing or invalid token'),
        404: notFound('Event'),
        409: {
          description:
            'Some seats are held or sold (`/problems/seats-unavailable`, with ' +
            '`unavailableSeatIds`; nothing was held), you already have an open hold for this ' +
            'event, or a request with this key is in progress',
          schema: R.HoldConflictProblem,
        },
        422: problem(
          'Seats not in this event, the event has started, or the key was reused for a ' +
            'different request',
        ),
        503: problem('Seats are busy (lock timeout); retry with the same key'),
      },
    },
    {
      method: 'get',
      path: '/v1/holds/:id',
      tag: 'Holds',
      summary: 'Your hold, with seats and total',
      auth: 'bearer',
      responses: {
        200: { description: 'The hold', schema: R.HoldResponse },
        401: problem('Missing or invalid token'),
        404: notFound('Hold'),
      },
    },
    {
      method: 'delete',
      path: '/v1/holds/:id',
      tag: 'Holds',
      summary: 'Release your hold; seats are free immediately',
      auth: 'bearer',
      responses: {
        204: { description: 'Released (also when already released or expired)' },
        401: problem('Missing or invalid token'),
        404: notFound('Hold'),
        409: problem('Checkout has started for this hold'),
      },
    },

    // ── Orders ──────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/holds/:id/checkout',
      tag: 'Orders',
      summary: 'Turn your hold into an order and start the payment',
      description:
        'Simulated tokens: `sim_ok`, `sim_decline`, `sim_timeout`, `sim_timeout_decline`, ' +
        '`sim_no_webhook`. Poll the order for the outcome.',
      auth: 'bearer',
      idempotencyKey: 'required',
      rateLimited: true,
      body: req.CheckoutRequest,
      responses: {
        201: {
          description: 'Order created; payment in progress',
          schema: R.OrderResponse,
          headers: {
            Location: 'The order',
            'Idempotent-Replayed': 'Present (`true`) when this is a stored replay',
          },
        },
        400: invalid,
        401: problem('Missing or invalid token'),
        404: notFound('Hold'),
        409: problem(
          'The hold is already checked out or no longer active, or a request with this key ' +
            'is in progress',
        ),
        422: problem('The key was reused for a different request'),
        503: problem('Seats are busy (lock timeout); retry with the same key'),
      },
    },
    {
      method: 'get',
      path: '/v1/orders',
      tag: 'Orders',
      summary: 'Your orders, newest first',
      auth: 'bearer',
      responses: {
        200: { description: 'Orders (at most 100)', schema: R.OrderList },
        401: problem('Missing or invalid token'),
      },
    },
    {
      method: 'get',
      path: '/v1/orders/:id',
      tag: 'Orders',
      summary: 'One order, with items and payment status',
      description: 'The owner, or any admin.',
      auth: 'bearer',
      responses: {
        200: { description: 'The order', schema: R.OrderResponse },
        401: problem('Missing or invalid token'),
        404: notFound('Order'),
      },
    },

    // ── Payments ────────────────────────────────────────────────────────────────
    {
      method: 'post',
      path: '/v1/webhooks/payments',
      tag: 'Payments',
      summary: 'Payment outcome from the (simulated) gateway',
      description:
        'Signed with HMAC-SHA256 over the raw body and a timestamp. Duplicates and stale ' +
        'events are acknowledged and ignored (ADR-013).',
      auth: 'webhook',
      body: req.WebhookEvent,
      responses: {
        200: { description: 'Received', schema: R.WebhookAck },
        400: problem('Not provably from the gateway, or malformed'),
      },
    },

    // ── Admin ───────────────────────────────────────────────────────────────────
    {
      method: 'get',
      path: '/v1/admin/payments',
      tag: 'Admin',
      summary: 'Payments without a final outcome, oldest first',
      description: 'For an operator: payments the reconciler has not settled (ADR-014, ADR-016).',
      auth: 'bearer',
      roles: ['admin'],
      query: unresolvedPaymentsQuery,
      responses: {
        200: { description: 'Unresolved payments', schema: R.UnresolvedPaymentList },
        400: invalid,
        401: problem('Missing or invalid token'),
        403: problem('Not an admin'),
      },
    },
  ];
}
