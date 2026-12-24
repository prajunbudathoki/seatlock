/**
 * Builds the OpenAPI 3.1 document from `operations.ts` and the Zod schemas (Phase 9b).
 *
 * OpenAPI 3.1 uses JSON Schema 2020-12, which is what `z.toJSONSchema` emits, so the schemas are
 * converted, not hand-copied. Named schemas go in `components.schemas` through one registry, and a
 * schema used inside another becomes a `$ref` to it.
 *
 * Converted with `io: 'input'`: a request schema is documented as what the client may SEND (a
 * field with a default is optional; a transformed time zone is a string). Response schemas have
 * no transforms or defaults, so for them input and output are the same thing.
 */
import { z } from 'zod';
import { operations, requestSchemas, type Operation, type ResponseSpec } from './operations.js';
import * as R from './responses.js';

type JsonSchema = Record<string, unknown>;

/** Express `/v1/events/:id` → OpenAPI `/v1/events/{id}`. */
export function toOpenApiPath(expressPath: string): string {
  return expressPath.replace(/:(\w+)/g, '{$1}');
}

const RATE_LIMIT_HEADERS = {
  'Retry-After': 'Seconds until a request will be allowed',
  'RateLimit-Limit': 'Requests allowed per window by the tightest policy',
  'RateLimit-Remaining': 'Requests left in the tightest policy',
  'RateLimit-Reset': 'Seconds until that policy is fully refilled',
};

export function buildOpenApiDocument(opts: { maxSeatsPerHold: number; demo?: boolean }) {
  const requests = requestSchemas(opts.maxSeatsPerHold);
  const ops = operations(requests, { demo: opts.demo ?? false });

  // One registry: every named schema, responses and requests alike.
  const registry = z.registry<{ id: string }>();
  const named = new Map<z.ZodType, string>();
  const add = (id: string, schema: z.ZodType) => {
    if (named.has(schema)) return;
    registry.add(schema, { id });
    named.set(schema, id);
  };
  for (const [id, schema] of Object.entries(R)) add(id, schema);
  for (const [id, schema] of Object.entries(requests)) add(id, schema);

  const { schemas } = z.toJSONSchema(registry, {
    io: 'input',
    target: 'draft-2020-12',
    unrepresentable: 'any',
    uri: (id) => `#/components/schemas/${id}`,
  });
  // Each component is a standalone document to Zod; inside OpenAPI it is not.
  for (const schema of Object.values(schemas)) {
    delete schema.$schema;
    delete schema.$id;
  }

  const ref = (schema: z.ZodType): JsonSchema => {
    const id = named.get(schema);
    if (!id)
      throw new Error('every documented schema must be named in responses.ts or operations.ts');
    return { $ref: `#/components/schemas/${id}` };
  };

  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of ops) {
    const path = toOpenApiPath(op.path);
    paths[path] ??= {};
    paths[path][op.method] = operationObject(op, ref);
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'SeatLock API',
      version: '1.0.0',
      description:
        'Event ticketing where a seat is never sold twice, even under concurrent requests. ' +
        'Errors are RFC 9457 Problem Details (`application/problem+json`).',
    },
    servers: [{ url: '/' }],
    tags: [...new Set(ops.map((op) => op.tag))].map((name) => ({ name })),
    paths,
    components: {
      schemas,
      securitySchemes: {
        bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
        webhookSignature: {
          type: 'apiKey',
          in: 'header',
          name: 'SeatLock-Signature',
          description: '`t=<unix seconds>,v1=<hex HMAC-SHA256 of "t.rawBody">`',
        },
      },
    },
  };
}

function operationObject(op: Operation, ref: (schema: z.ZodType) => JsonSchema) {
  const parameters: JsonSchema[] = [];
  for (const [, name] of op.path.matchAll(/:(\w+)/g)) {
    parameters.push({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string', format: 'uuid' },
    });
  }
  if (op.query) {
    const query = z.toJSONSchema(op.query, { io: 'input', target: 'draft-2020-12' }) as {
      properties?: Record<string, JsonSchema>;
      required?: string[];
    };
    for (const [name, schema] of Object.entries(query.properties ?? {})) {
      parameters.push({
        name,
        in: 'query',
        required: query.required?.includes(name) ?? false,
        schema,
      });
    }
  }
  if (op.idempotencyKey) {
    parameters.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: op.idempotencyKey === 'required',
      description: 'A client-generated UUID. Retry with the same key to get the original response.',
      schema: { type: 'string', format: 'uuid' },
    });
  }

  const responses: Record<string, unknown> = {};
  for (const [status, spec] of Object.entries(op.responses)) {
    responses[status] = responseObject(Number(status), spec, ref);
  }
  if (op.rateLimited) {
    responses['429'] = responseObject(
      429,
      {
        description: 'Rate limited (`/problems/rate-limited`, ADR-016)',
        schema: R.Problem,
        headers: RATE_LIMIT_HEADERS,
      },
      ref,
    );
  }

  const roles = op.roles ? ` Roles: ${op.roles.join(', ')}.` : '';
  return {
    tags: [op.tag],
    summary: op.summary,
    ...(op.description || roles ? { description: `${op.description ?? ''}${roles}`.trim() } : {}),
    operationId: operationId(op),
    ...(parameters.length ? { parameters } : {}),
    ...(op.body
      ? {
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref(op.body) } },
          },
        }
      : {}),
    ...security(op.auth),
    responses,
  };
}

function responseObject(
  status: number,
  spec: ResponseSpec,
  ref: (schema: z.ZodType) => JsonSchema,
) {
  const contentType =
    status >= 400 && spec.schema !== R.Health ? 'application/problem+json' : 'application/json';
  return {
    description: spec.description,
    ...(spec.headers
      ? {
          headers: Object.fromEntries(
            Object.entries(spec.headers).map(([name, description]) => [
              name,
              { description, schema: { type: 'string' } },
            ]),
          ),
        }
      : {}),
    ...(spec.schema ? { content: { [contentType]: { schema: ref(spec.schema) } } } : {}),
  };
}

/** `get` + `/v1/events/{id}/seats` → `getV1EventsIdSeats`: unique because method + path is. */
function operationId(op: Operation): string {
  const parts = op.path.split(/[/:.-]+/).filter(Boolean);
  return op.method + parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
}

function security(auth: Operation['auth']) {
  switch (auth) {
    case 'none':
      return { security: [] };
    case 'bearer':
      return { security: [{ bearer: [] }] };
    case 'optional':
      return { security: [{}, { bearer: [] }] };
    case 'webhook':
      return { security: [{ webhookSignature: [] }] };
  }
}
