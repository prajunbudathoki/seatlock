import { z } from 'zod';

/**
 * All configuration comes from environment variables and is validated once, at startup.
 * If anything is missing or malformed the process refuses to start, instead of failing
 * later in the middle of a request.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** How long to wait for a free connection before failing (ms). */
  DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(100).default(5000),

  /** HMAC key for signing access tokens. 32+ characters so it cannot be brute-forced. */
  JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3600),
  JWT_ISSUER: z.string().default('seatlock'),
  JWT_AUDIENCE: z.string().default('seatlock-api'),

  /** Business limits (ADR-006). Configuration, so tests and operators can change them. */
  HOLD_TTL_SECONDS: z.coerce.number().int().min(10).max(3600).default(600),
  MAX_SEATS_PER_HOLD: z.coerce.number().int().min(1).max(50).default(8),
  /** After checkout, the hold and its seats are extended by this much (ADR-005, PRD §9: 15 min). */
  PAYMENT_WINDOW_SECONDS: z.coerce.number().int().min(10).max(7200).default(900),
  /** How long a completed Idempotency-Key is remembered (PRD §8: 24 h). */
  IDEMPOTENCY_KEY_TTL_SECONDS: z.coerce.number().int().min(60).default(86_400),

  /**
   * Payments (ADR-013). The webhook secret is shared with the gateway, which signs every webhook
   * with it (HMAC-SHA256). 32+ characters, like JWT_SECRET.
   */
  PAYMENT_WEBHOOK_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** Reject webhooks whose signed timestamp is further than this from now (replay protection). */
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),
  /** How long we wait for the gateway's answer. Past it, the payment is `unknown` (ADR-014). */
  GATEWAY_TIMEOUT_MS: z.coerce.number().int().min(1).default(10_000),
  /** Reconciliation (FR-21, ADR-014). Interval 0 disables it (payments can then stay stuck). */
  RECONCILE_INTERVAL_MS: z.coerce.number().int().min(0).default(15_000),
  /** A payment is first reconciled this long after it was created (must exceed the timeout). */
  RECONCILE_AFTER_SECONDS: z.coerce.number().int().min(1).default(60),
  RECONCILE_MAX_BACKOFF_SECONDS: z.coerce.number().int().min(1).default(3600),
  RECONCILE_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(50),
  /** How often the simulated gateway delivers queued webhooks (dev/docker). 0 = never. */
  WEBHOOK_DISPATCH_INTERVAL_MS: z.coerce.number().int().min(0).default(500),

  /** Expiry sweeper (ADR-004, ADR-011). 0 disables it: correctness never depends on it. */
  EXPIRY_SWEEP_INTERVAL_MS: z.coerce.number().int().min(0).default(30_000),
  EXPIRY_SWEEP_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(500),

  /**
   * How long a seat-map response may be reused (ms), per event, per API instance (FR-5, ADR-015).
   * 0 disables the cache. Seats are never double-booked either way: holds decide under row locks.
   */
  SEAT_MAP_CACHE_MS: z.coerce.number().int().min(0).max(60_000).default(1000),

  /**
   * Rate limits (ADR-016): token buckets in memory, per instance, requests per minute per key.
   * Off in tests and load tests (every k6 user shares one IP), on everywhere else.
   */
  RATE_LIMITS_ENABLED: z.stringbool().default(true),
  RATE_LIMIT_LOGIN_PER_MIN: z.coerce.number().int().min(1).default(5),
  RATE_LIMIT_AUTH_IP_PER_MIN: z.coerce.number().int().min(1).default(30),
  RATE_LIMIT_HOLDS_USER_PER_MIN: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_HOLDS_IP_PER_MIN: z.coerce.number().int().min(1).default(60),
  RATE_LIMIT_CHECKOUT_USER_PER_MIN: z.coerce.number().int().min(1).default(20),
  RATE_LIMIT_DEMO_IP_PER_MIN: z.coerce.number().int().min(1).default(20),
  /**
   * How many reverse proxies in front of the API may set X-Forwarded-For. 0 (default) ignores the
   * header: the client IP is the socket's. Set it to exactly the number of proxies you run;
   * more lets clients forge their IP and dodge per-IP limits.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),

  /**
   * The race demo (ADR-018): `/demo` and `/v1/demo/*`. Off by default: it creates users and holds
   * on request. The local Docker stack turns it on. Never enable it on a real deployment.
   */
  DEMO_ENABLED: z.stringbool().default(false),

  /**
   * Prometheus metrics (NFR-9) on their own port, never the public one. 0 disables. The host
   * defaults to loopback; in Docker it is 0.0.0.0 on the internal network, and the port is not
   * published to the host.
   */
  METRICS_PORT: z.coerce.number().int().min(0).max(65535).default(9464),
  METRICS_HOST: z.string().default('127.0.0.1'),

  /** How long graceful shutdown may take before the process is forced to exit (ms). */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).default(10_000),
});

export type Config = z.infer<typeof envSchema>;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = envSchema.safeParse(env);
  if (!result.success) {
    // Print every problem at once, but never print the values: they may be secrets.
    const problems = result.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new ConfigError(`Invalid environment configuration:\n${problems}`);
  }
  return result.data;
}
