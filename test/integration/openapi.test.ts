/**
 * The OpenAPI document (Phase 9b) is only worth reading if it is true. Three checks:
 * 1. it is a valid OpenAPI 3.1 document;
 * 2. route parity: it lists exactly the routes Express serves, no more, no fewer;
 * 3. contracts: every documented success response is produced by a real request here and parses
 *    with its documented schema (strict: an undocumented field fails), plus the common errors.
 */
import { randomUUID } from 'node:crypto';
import { Validator } from '@seriousme/openapi-schema-validator';
import type { Express } from 'express';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { buildOpenApiDocument, toOpenApiPath } from '../../src/http/openapi/document.js';
import {
  operations,
  requestSchemas,
  type ResponseSpec,
} from '../../src/http/openapi/operations.js';
import { Problem } from '../../src/http/openapi/responses.js';
import { createUsersRepository } from '../../src/modules/users/users.repository.js';
import { buildPaymentsTestApp, registerAndLogin, TEST_PASSWORD } from '../helpers/app.js';
import { createTestDatabase, resetDatabase } from '../helpers/database.js';
import { createPublishedEvent, createVenue } from '../helpers/fixtures.js';
import { postWebhook } from '../helpers/payments.js';

const config = loadConfig();
const db = createTestDatabase();
const { app, gateway, payments } = buildPaymentsTestApp(db);
const ops = operations(requestSchemas(config.MAX_SEATS_PER_HOLD), { demo: false });
const bearer = { type: 'bearer' } as const;

beforeAll(() => resetDatabase(db));
afterAll(async () => {
  await payments.drain();
  await db.close();
});

/** Every (method, path) Express serves, read from the router stack (Express 5 keeps `rawPath`). */
function expressRoutes(application: Express): string[] {
  interface Layer {
    rawPath?: string;
    route?: { path: string; methods: Record<string, boolean> };
    handle: { stack?: Layer[] };
  }
  const found: string[] = [];
  const walk = (stack: Layer[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) {
          found.push(`${method} ${prefix}${layer.route.path}`);
        }
      } else if (layer.handle.stack) {
        const mount = layer.rawPath && layer.rawPath !== '/' ? layer.rawPath : '';
        walk(layer.handle.stack, prefix + mount);
      }
    }
  };
  walk((application as unknown as { router: { stack: Layer[] } }).router.stack, '');
  return found.sort();
}

describe('the document', () => {
  it('is valid OpenAPI 3.1 (checked against the official schema)', async () => {
    const document = buildOpenApiDocument({ maxSeatsPerHold: config.MAX_SEATS_PER_HOLD });
    const validator = new Validator();
    const result = await validator.validate(structuredClone(document));
    expect(result.errors).toBeUndefined();
    expect(result.valid).toBe(true);
    expect(validator.version).toBe('3.1');
  });

  it('is served at /openapi.json, built with the running configuration', async () => {
    const res = await request(app).get('/openapi.json').expect(200);
    expect(res.body).toEqual(
      JSON.parse(
        JSON.stringify(buildOpenApiDocument({ maxSeatsPerHold: config.MAX_SEATS_PER_HOLD })),
      ),
    );
    // The hold limit in the document is the configured one, not a copy.
    expect(res.body.components.schemas.CreateHoldRequest.properties.seatIds.maxItems).toBe(
      config.MAX_SEATS_PER_HOLD,
    );
  });

  it('lists exactly the routes Express serves', () => {
    const documented = ops.map((op) => `${op.method} ${op.path}`).sort();
    expect(documented).toEqual(expressRoutes(app));
  });

  it('with the demo enabled, lists exactly those routes too (ADR-018)', () => {
    const { app: demoApp } = buildPaymentsTestApp(db, { config: { DEMO_ENABLED: true } });
    const documented = operations(requestSchemas(config.MAX_SEATS_PER_HOLD), { demo: true })
      .map((op) => `${op.method} ${op.path}`)
      .sort();
    expect(documented).toEqual(expressRoutes(demoApp));
    expect(documented).toContain('post /v1/demo/events/:id/race');
  });

  it('converts Express path parameters', () => {
    expect(toOpenApiPath('/v1/events/:id/seats')).toBe('/v1/events/{id}/seats');
  });
});

describe('contracts: real responses match the documented schemas', () => {
  const covered = new Set<string>();

  /** Asserts the response is documented for this operation and parses with its schema. */
  function contract(key: string, res: Response): Response {
    const op = ops.find((o) => `${o.method} ${o.path}` === key);
    if (!op) throw new Error(`no documented operation ${key}`);
    // 429 is added to every rate-limited operation by the document builder.
    const spec: ResponseSpec | undefined =
      op.responses[res.status] ??
      (op.rateLimited && res.status === 429 ? { description: '', schema: Problem } : undefined);
    expect(spec, `${key} answered ${String(res.status)}, which is not documented`).toBeDefined();
    if (spec?.schema) {
      const parsed = spec.schema.safeParse(res.body);
      expect(parsed.error?.issues, `${key} ${String(res.status)} body`).toBeUndefined();
    } else if (res.status === 204) {
      expect(res.text).toBe('');
    }
    if (res.status >= 400 && key !== 'get /health') {
      expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    }
    covered.add(`${key} ${String(res.status)}`);
    return res;
  }

  it('the whole journey, organizer to confirmed order to admin view', async () => {
    contract('get /health', await request(app).get('/health'));
    contract('get /openapi.json', await request(app).get('/openapi.json'));

    // Auth
    const email = `contract-${randomUUID()}@example.com`;
    contract(
      'post /v1/auth/register',
      await request(app).post('/v1/auth/register').send({ email, password: TEST_PASSWORD }),
    );
    const login = contract(
      'post /v1/auth/login',
      await request(app).post('/v1/auth/login').send({ email, password: TEST_PASSWORD }),
    );
    const token = login.body.accessToken as string;
    contract('get /v1/me', await request(app).get('/v1/me').auth(token, bearer));

    // Venues and events
    const organizer = await registerAndLogin(app, 'organizer');
    const asOrganizer = (r: request.Test) => r.auth(organizer.token, bearer);
    const venue = contract(
      'post /v1/venues',
      await asOrganizer(request(app).post('/v1/venues')).send({
        name: 'Contract Hall',
        sections: [{ name: 'Floor', rows: [{ label: 'A', seats: 4 }] }],
      }),
    ).body.venue as { id: string };
    contract('get /v1/venues', await asOrganizer(request(app).get('/v1/venues')));
    contract('get /v1/venues/:id', await asOrganizer(request(app).get(`/v1/venues/${venue.id}`)));

    const draft = contract(
      'post /v1/events',
      await asOrganizer(request(app).post('/v1/events')).send({
        venueId: venue.id,
        name: 'Contract Night',
        startsAt: '2030-06-01T19:30:00-06:00',
        timezone: 'America/Denver',
        priceTiers: [{ name: 'Floor', priceCents: 5000, sections: ['Floor'] }],
      }),
    ).body.event as { id: string };
    contract(
      'patch /v1/events/:id',
      await asOrganizer(request(app).patch(`/v1/events/${draft.id}`)).send({ description: 'Hi' }),
    );
    contract(
      'post /v1/events/:id/publish',
      await asOrganizer(request(app).post(`/v1/events/${draft.id}/publish`)),
    );
    contract('get /v1/me/events', await asOrganizer(request(app).get('/v1/me/events')));
    contract('get /v1/events', await request(app).get('/v1/events?limit=5'));
    contract('get /v1/events/:id', await request(app).get(`/v1/events/${draft.id}`));
    const map = contract(
      'get /v1/events/:id/seats',
      await request(app).get(`/v1/events/${draft.id}/seats`),
    );
    const [s1, s2] = (map.body.seats as { id: string }[]).map((s) => s.id) as [string, string];

    // Holds: one released, one checked out
    const released = contract(
      'post /v1/events/:id/holds',
      await request(app)
        .post(`/v1/events/${draft.id}/holds`)
        .auth(token, bearer)
        .send({ seatIds: [s1] }),
    ).body.hold as { id: string };
    contract(
      'delete /v1/holds/:id',
      await request(app).delete(`/v1/holds/${released.id}`).auth(token, bearer),
    );
    const hold = contract(
      'post /v1/events/:id/holds',
      await request(app)
        .post(`/v1/events/${draft.id}/holds`)
        .auth(token, bearer)
        .send({ seatIds: [s2] }),
    ).body.hold as { id: string };
    contract(
      'get /v1/holds/:id',
      await request(app).get(`/v1/holds/${hold.id}`).auth(token, bearer),
    );

    // Checkout, payment by webhook, orders
    const order = contract(
      'post /v1/holds/:id/checkout',
      await request(app)
        .post(`/v1/holds/${hold.id}/checkout`)
        .auth(token, bearer)
        .set('Idempotency-Key', randomUUID())
        .send({ paymentToken: 'sim_ok' }),
    ).body.order as { id: string };
    await payments.drain();
    for (const event of gateway.takeOutbox()) {
      contract('post /v1/webhooks/payments', await postWebhook(app, event));
    }
    contract('get /v1/orders', await request(app).get('/v1/orders').auth(token, bearer));
    const confirmed = contract(
      'get /v1/orders/:id',
      await request(app).get(`/v1/orders/${order.id}`).auth(token, bearer),
    );
    expect(confirmed.body.order.status).toBe('confirmed');

    // Admin
    const admin = await registerAndLogin(app);
    await createUsersRepository(db).promoteToAdmin(admin.email);
    const adminLogin = await request(app)
      .post('/v1/auth/login')
      .send({ email: admin.email, password: TEST_PASSWORD });
    contract(
      'get /v1/admin/payments',
      await request(app)
        .get('/v1/admin/payments')
        .auth(adminLogin.body.accessToken as string, bearer),
    );
  });

  it('the common errors are documented Problem Details', async () => {
    const organizer = await registerAndLogin(app, 'organizer');
    const customer = await registerAndLogin(app);
    const other = await registerAndLogin(app);
    const venue = await createVenue(app, organizer.token);
    const eventId = await createPublishedEvent(app, organizer.token, venue.id);
    const map = await request(app).get(`/v1/events/${eventId}/seats`);
    const seat = map.body.seats[0].id as string;

    contract('post /v1/auth/register', await request(app).post('/v1/auth/register').send({}));
    contract(
      'post /v1/auth/login',
      await request(app).post('/v1/auth/login').send({ email: customer.email, password: 'wrong' }),
    );
    contract('get /v1/me', await request(app).get('/v1/me'));
    contract('get /v1/venues', await request(app).get('/v1/venues').auth(customer.token, bearer));
    contract('get /v1/events/:id', await request(app).get(`/v1/events/${randomUUID()}`));
    await request(app)
      .post(`/v1/events/${eventId}/holds`)
      .auth(customer.token, bearer)
      .send({ seatIds: [seat] })
      .expect(201);
    const conflict = contract(
      'post /v1/events/:id/holds',
      await request(app)
        .post(`/v1/events/${eventId}/holds`)
        .auth(other.token, bearer)
        .send({ seatIds: [seat] }),
    );
    expect(conflict.body.unavailableSeatIds).toEqual([seat]);
  });

  it('a rate-limited request is a documented 429 with Retry-After', async () => {
    const { app: limited } = buildPaymentsTestApp(db, {
      config: { RATE_LIMITS_ENABLED: true, RATE_LIMIT_LOGIN_PER_MIN: 1 },
    });
    const body = { email: 'nobody@example.com', password: 'wrong' };
    await request(limited).post('/v1/auth/login').send(body).expect(401);
    const res = contract(
      'post /v1/auth/login',
      await request(limited).post('/v1/auth/login').send(body),
    );
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('every documented success response was produced above', () => {
    const successes = ops.flatMap((op) =>
      Object.keys(op.responses)
        .filter((status) => status.startsWith('2'))
        .map((status) => `${op.method} ${op.path} ${status}`),
    );
    expect(successes.filter((s) => !covered.has(s))).toEqual([]);
  });
});
