/**
 * Response schemas for the OpenAPI document (Phase 9b).
 *
 * The services return plain TypeScript objects; these schemas describe them as JSON, the way a
 * client receives them (dates as ISO 8601 strings). They are not used to build responses, so
 * nothing at runtime depends on them. Instead, `test/integration/openapi.test.ts` drives every
 * documented operation and parses each real response with its schema, so a field added, removed
 * or renamed in a service fails a test until the document says the same.
 *
 * Objects are strict (no undocumented fields), except Problem Details, which RFC 9457 lets carry
 * extensions such as `unavailableSeatIds`.
 */
import { z } from 'zod';
import {
  eventStatus,
  holdStatus,
  orderStatus,
  paymentStatus,
  seatStatus,
  userRole,
} from '../../db/schema/index.js';
import { UNRESOLVED_STATUSES } from '../../modules/payments/payments.repository.js';

const id = z.uuid();
const timestamp = z.iso.datetime();
/** Integer cents (ADR-006). */
const cents = z.number().int().min(0);
const currency = z.literal('USD');

export const Problem = z
  .looseObject({
    type: z.string().meta({ description: '"about:blank" or a stable "/problems/..." identifier' }),
    title: z.string(),
    status: z.number().int(),
    detail: z.string().optional(),
    requestId: z.string().optional(),
  })
  .meta({ description: 'RFC 9457 Problem Details. Domain problems add fields.' });

export const User = z.strictObject({
  id,
  email: z.email(),
  role: z.enum(userRole.enumValues),
  createdAt: timestamp,
});

export const UserResponse = z.strictObject({ user: User });

export const LoginResponse = z.strictObject({
  accessToken: z.string(),
  tokenType: z.literal('Bearer'),
  expiresIn: z.number().int().meta({ description: 'Seconds until the token expires' }),
});

const VenueLayout = z.array(
  z.strictObject({
    name: z.string(),
    rows: z.array(z.strictObject({ label: z.string(), seats: z.number().int() })),
  }),
);

export const VenueSummary = z.strictObject({
  id,
  name: z.string(),
  createdAt: timestamp,
  seatCount: z.number().int(),
});

export const Venue = VenueSummary.extend({ sections: VenueLayout });
export const VenueResponse = z.strictObject({ venue: Venue });
export const VenueList = z.strictObject({ items: z.array(VenueSummary) });

export const EventSummary = z.strictObject({
  id,
  name: z.string(),
  startsAt: timestamp,
  timezone: z.string().meta({ description: 'IANA time zone, for display' }),
  status: z.enum(eventStatus.enumValues),
  venue: z.strictObject({ id, name: z.string() }),
});

export const Event = EventSummary.extend({
  description: z.string().nullable(),
  publishedAt: timestamp.nullable(),
  createdAt: timestamp,
  priceTiers: z.array(z.strictObject({ id, name: z.string(), priceCents: cents, currency })),
  seatCounts: z.strictObject({
    available: z.number().int(),
    held: z.number().int(),
    sold: z.number().int(),
    total: z.number().int(),
  }),
});

export const EventResponse = z.strictObject({ event: Event });
export const EventList = z.strictObject({ items: z.array(EventSummary) });
export const EventPage = z.strictObject({
  items: z.array(EventSummary),
  nextCursor: z.string().nullable().meta({ description: 'Pass as `cursor` for the next page' }),
});

export const SeatMap = z.strictObject({
  eventId: id,
  seats: z.array(
    z.strictObject({
      id,
      section: z.string(),
      row: z.string(),
      number: z.number().int(),
      priceTierId: id,
      status: z.enum(seatStatus.enumValues).meta({
        description: 'Effective status: an expired hold already reads as available (FR-5)',
      }),
    }),
  ),
});

export const Hold = z.strictObject({
  id,
  eventId: id,
  status: z.enum(holdStatus.enumValues),
  expiresAt: timestamp,
  createdAt: timestamp,
  seats: z.array(
    z.strictObject({
      id,
      section: z.string(),
      row: z.string(),
      number: z.number().int(),
      priceTierId: id,
      priceCents: cents,
    }),
  ),
  totalCents: cents,
  currency,
});

export const HoldResponse = z.strictObject({ hold: Hold });

export const HoldConflictProblem = Problem.extend({
  unavailableSeatIds: z.array(id).optional(),
});

const orderFields = {
  id,
  holdId: id,
  eventId: id,
  status: z.enum(orderStatus.enumValues),
  totalCents: cents,
  currency,
  paymentDueBy: timestamp.nullable().meta({
    description: 'While the order awaits payment: when the payment window ends',
  }),
  createdAt: timestamp,
};

export const Order = z.strictObject({
  ...orderFields,
  payment: z
    .strictObject({ id, status: z.enum(paymentStatus.enumValues) })
    .nullable()
    .meta({ description: 'Poll the order until this payment reaches a final state' }),
  items: z.array(
    z.strictObject({
      eventSeatId: id,
      section: z.string(),
      row: z.string(),
      number: z.number().int(),
      tierName: z.string(),
      priceCents: cents,
    }),
  ),
});

export const OrderResponse = z.strictObject({ order: Order });
export const OrderList = z.strictObject({
  orders: z.array(z.strictObject({ ...orderFields, seatCount: z.number().int() })),
});

export const UnresolvedPaymentList = z.strictObject({
  items: z.array(
    z.strictObject({
      id,
      orderId: id,
      userId: id,
      orderStatus: z.enum(orderStatus.enumValues),
      status: z.enum(UNRESOLVED_STATUSES),
      amountCents: cents,
      currency: z.string(),
      gatewayChargeId: z.string().nullable(),
      reconcileAttempts: z.number().int(),
      nextReconcileAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    }),
  ),
});

export const WebhookAck = z.strictObject({
  received: z.literal(true),
  result: z.enum(['applied', 'ignored', 'duplicate', 'unknown-payment']),
});

export const Health = z.strictObject({
  status: z.enum(['ok', 'unavailable']),
  checks: z.strictObject({ database: z.enum(['ok', 'unreachable']) }),
});

export const DemoRaceResponse = z.strictObject({
  race: z.strictObject({
    eventId: id,
    seatIds: z.array(id),
    contenders: z.number().int(),
    poolSize: z
      .number()
      .int()
      .meta({ description: 'Database connections: at most this many attempts run SQL at once' }),
    winners: z.number().int().meta({ description: 'Always 0 or 1' }),
    conflicts: z.number().int(),
    others: z.number().int(),
    durationMs: z.number(),
    invariantViolations: z
      .number()
      .int()
      .meta({ description: 'Seats promised to two holds, database-wide: always 0' }),
    attempts: z.array(
      z.strictObject({
        contender: z.number().int(),
        status: z.number().int(),
        outcome: z
          .string()
          .meta({ description: '`held`, or the Problem Details type of the rejection' }),
        seatOrder: z.array(id),
        startedMs: z.number(),
        finishedMs: z.number(),
      }),
    ),
  }),
});

/** The document itself: only its outline is checked here; validity is tested separately. */
export const OpenApiDocument = z.looseObject({
  openapi: z.string(),
  paths: z.record(z.string(), z.unknown()),
});
