import { createServer, type Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Database } from '../db/client.js';
import type { Logger } from './logger.js';

/**
 * Every metric SeatLock exposes (NFR-9), in one registry per app instance. There is no global
 * registry: tests build an app with its own metrics and can read them back without interference.
 *
 * Label values are always from a small fixed set (route templates, outcome names), never ids:
 * each distinct label value is a separate time series in Prometheus.
 */
export function createMetrics() {
  const registry = new Registry();
  const registers = [registry];

  return {
    registry,

    httpRequestDuration: new Histogram({
      name: 'seatlock_http_request_duration_seconds',
      help: 'HTTP request duration, by method, route template and status code',
      labelNames: ['method', 'route', 'status_code'] as const,
      // Dense around the targets: NFR-3 (hold p95 < 200 ms) and NFR-4 (seat map p95 < 100 ms).
      buckets: [0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.15, 0.2, 0.3, 0.5, 1, 2.5, 5],
      registers,
    }),

    holdAttempts: new Counter({
      name: 'seatlock_hold_attempts_total',
      help: 'Hold requests by outcome: held, conflict (seat taken), replayed, active_hold_exists, lock_timeout, rejected, error',
      labelNames: ['outcome'] as const,
      registers,
    }),

    seatClaimDuration: new Histogram({
      name: 'seatlock_seat_claim_duration_seconds',
      help: 'Time to lock and claim seats inside the hold transaction (includes row-lock waits)',
      labelNames: ['outcome'] as const,
      buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 3],
      registers,
    }),

    transactionRetries: new Counter({
      name: 'seatlock_transaction_retries_total',
      help: 'Transactions re-run after Postgres aborted them (ADR-002)',
      labelNames: ['reason'] as const,
      registers,
    }),

    lockTimeouts: new Counter({
      name: 'seatlock_lock_timeouts_total',
      help: 'Transactions that gave up waiting for a row lock (lock_timeout, answered 503)',
      registers,
    }),

    paymentOutcomes: new Counter({
      name: 'seatlock_payment_outcomes_total',
      help: 'Payment outcomes applied by applyOutcome, by outcome reported and what it did',
      labelNames: ['outcome', 'result'] as const,
      registers,
    }),

    refundsRequested: new Counter({
      name: 'seatlock_refunds_requested_total',
      help: 'Refund requests sent to the gateway (including retries by reconciliation)',
      registers,
    }),

    gatewayTimeouts: new Counter({
      name: 'seatlock_gateway_unanswered_total',
      help: 'Charge submissions with no answer (timeout or error): payment became unknown (ADR-014)',
      registers,
    }),

    rateLimited: new Counter({
      name: 'seatlock_rate_limited_total',
      help: 'Requests refused with 429, by rate-limit policy (ADR-016)',
      labelNames: ['policy'] as const,
      registers,
    }),

    seatMapCache: new Counter({
      name: 'seatlock_seat_map_cache_total',
      help: 'Seat-map cache lookups: hit, miss (this request rebuilt it), shared (waited for a rebuild)',
      labelNames: ['result'] as const,
      registers,
    }),

    reconcileActions: new Counter({
      name: 'seatlock_reconcile_actions_total',
      help: 'What the reconciler did per payment (ADR-014)',
      labelNames: ['action'] as const,
      registers,
    }),
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/**
 * Gauges read at scrape time: the connection pool, and payments that have no final outcome yet.
 * A growing `waiting` count means requests queue for a connection before they even reach
 * Postgres; a growing max reconcile attempts is ADR-014's "page a human" signal.
 */
export function registerDatabaseGauges(metrics: Metrics, db: Database): void {
  const registers = [metrics.registry];
  new Gauge({
    name: 'seatlock_db_pool_connections',
    help: 'Connection pool: total, idle, and requests waiting for a connection',
    labelNames: ['state'] as const,
    registers,
    collect() {
      this.set({ state: 'total' }, db.pool.totalCount);
      this.set({ state: 'idle' }, db.pool.idleCount);
      this.set({ state: 'waiting' }, db.pool.waitingCount);
    },
  });

  // prom-client awaits an async collect() before it answers a scrape. Both queries use the
  // partial index on unresolved payments, so they stay cheap however many payments exist.
  new Gauge({
    name: 'seatlock_payments_unresolved',
    help: 'Payments without a final outcome, by status',
    labelNames: ['status'] as const,
    registers,
    async collect() {
      const { rows } = await db.pool.query<{ status: string; n: number }>(
        `SELECT status, count(*)::int AS n FROM payments
          WHERE status IN ('initiated', 'unknown', 'refund_pending') GROUP BY status`,
      );
      for (const status of ['initiated', 'unknown', 'refund_pending']) {
        this.set({ status }, rows.find((r) => r.status === status)?.n ?? 0);
      }
    },
  });
  new Gauge({
    name: 'seatlock_payments_max_reconcile_attempts',
    help: 'Highest reconcile_attempts among unresolved payments (0 if none)',
    registers,
    async collect() {
      const { rows } = await db.pool.query<{ max: number }>(
        `SELECT coalesce(max(reconcile_attempts), 0)::int AS max FROM payments
          WHERE status IN ('initiated', 'unknown', 'refund_pending')`,
      );
      this.set(rows[0]?.max ?? 0);
    },
  });
}

/** Process metrics (CPU, memory, event loop lag, GC). Only the real server turns these on. */
export function collectProcessMetrics(metrics: Metrics): void {
  collectDefaultMetrics({ register: metrics.registry, prefix: 'seatlock_' });
}

/**
 * Records one histogram observation per request, labelled with the route TEMPLATE
 * (`/v1/holds/:id`), never the real path: ids would create a new time series per request.
 */
export function httpMetrics(metrics: Metrics) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const end = metrics.httpRequestDuration.startTimer();
    res.on('finish', () => {
      const template = (req.route as { path?: unknown } | undefined)?.path;
      const base = (res.locals.routeBase as string | undefined) ?? '';
      const route = typeof template === 'string' ? base + template : 'unmatched';
      end({ method: req.method, route, status_code: String(res.statusCode) });
    });
    next();
  };
}

/**
 * Remembers where a router is mounted (`/v1`), for the route label. Needed because Express resets
 * `req.baseUrl` when an error leaves a router, so by the time a 404 or 409 response finishes,
 * `baseUrl` is '' and the label would lose its prefix (found by metrics.test.ts). Mount it at the
 * same path as the routers: `app.use('/v1', recordRouteBase)`.
 */
export function recordRouteBase(req: Request, res: Response, next: NextFunction): void {
  res.locals.routeBase = req.baseUrl;
  next();
}

/**
 * Serves /metrics on its own port, separate from the public API: metrics reveal traffic and
 * internals, so they are reachable only where that port is (Prometheus on an internal network).
 */
export function startMetricsServer(opts: {
  metrics: Metrics;
  port: number;
  host: string;
  logger: Logger;
}): Server {
  const { metrics, port, host, logger } = opts;
  const server = createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/metrics') {
      res.writeHead(404).end();
      return;
    }
    metrics.registry.metrics().then(
      (body) => {
        res.writeHead(200, { 'Content-Type': metrics.registry.contentType }).end(body);
      },
      (err: unknown) => {
        logger.error({ err }, 'metrics collection failed');
        res.writeHead(500).end();
      },
    );
  });
  server.listen(port, host, () => {
    logger.info({ port, host }, 'metrics listening');
  });
  return server;
}

/** Name for the retry counter's `reason` label, from a SQLSTATE. */
export function retryReason(code: string | undefined): string {
  if (code === '40P01') return 'deadlock';
  if (code === '40001') return 'serialization';
  return 'other';
}
