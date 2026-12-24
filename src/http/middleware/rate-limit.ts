import type { Request, RequestHandler } from 'express';
import type { Config } from '../../config/env.js';
import type { Metrics } from '../../lib/metrics.js';
import { createTokenBucketLimiter, type TokenBucketLimiter } from '../../lib/token-bucket.js';
import { AppError } from '../errors.js';

/**
 * One rate-limit rule: a name (for headers, logs and metrics), a bucket per key, and how to find
 * the key in a request. A key of `undefined` means "this policy does not apply" (for example, a
 * login body without an email: validation answers that with a 400 instead).
 */
export interface RateLimitPolicy {
  name: string;
  limiter: TokenBucketLimiter;
  key: (req: Request) => string | undefined;
}

/**
 * Takes a token for this request, or answers 429 with Retry-After (RFC 9110) and Problem Details.
 * Allowed responses carry RateLimit-Limit / -Remaining / -Reset for the TIGHTEST policy on the
 * route, so a well-behaved client can slow down before it is refused.
 */
export function rateLimit(policy: RateLimitPolicy, metrics?: Metrics): RequestHandler {
  return (req, res, next) => {
    const key = policy.key(req);
    if (key === undefined) {
      next();
      return;
    }
    const result = policy.limiter.take(`${policy.name}:${key}`);
    const headers = {
      'RateLimit-Limit': String(policy.limiter.capacity),
      'RateLimit-Remaining': String(result.remaining),
      'RateLimit-Reset': String(result.resetSeconds),
    };

    if (!result.allowed) {
      metrics?.rateLimited.inc({ policy: policy.name });
      req.log.warn({ policy: policy.name }, 'rate limited');
      throw new AppError(429, 'Too many requests', {
        type: '/problems/rate-limited',
        detail: `Too many requests (${policy.name}). Retry after ${String(result.retryAfterSeconds)} s.`,
        headers: { ...headers, 'Retry-After': String(result.retryAfterSeconds) },
        extensions: { policy: policy.name },
      });
    }

    const tightest = res.locals.rateLimitRemaining as number | undefined;
    if (tightest === undefined || result.remaining < tightest) {
      res.locals.rateLimitRemaining = result.remaining;
      res.set(headers);
    }
    next();
  };
}

/** The middleware chains each limited route runs (empty when rate limiting is off). */
export interface RateLimits {
  register: RequestHandler[];
  login: RequestHandler[];
  createHold: RequestHandler[];
  checkout: RequestHandler[];
  demo: RequestHandler[];
}

export type RateLimitConfig = Pick<
  Config,
  | 'RATE_LIMITS_ENABLED'
  | 'RATE_LIMIT_LOGIN_PER_MIN'
  | 'RATE_LIMIT_AUTH_IP_PER_MIN'
  | 'RATE_LIMIT_HOLDS_USER_PER_MIN'
  | 'RATE_LIMIT_HOLDS_IP_PER_MIN'
  | 'RATE_LIMIT_CHECKOUT_USER_PER_MIN'
  | 'RATE_LIMIT_DEMO_IP_PER_MIN'
>;

/**
 * SeatLock's rate-limit policies (ADR-016). The client IP is `req.ip`, which honours
 * X-Forwarded-For only as far as TRUST_PROXY_HOPS allows: trusting it blindly would let any
 * client pick its own IP and step around every per-IP limit.
 */
export function createRateLimits(config: RateLimitConfig, metrics?: Metrics): RateLimits {
  if (!config.RATE_LIMITS_ENABLED) {
    return { register: [], login: [], createHold: [], checkout: [], demo: [] };
  }
  const perMinute = (capacity: number) => createTokenBucketLimiter({ capacity, windowSeconds: 60 });
  const policy = (name: string, capacity: number, key: RateLimitPolicy['key']) =>
    rateLimit({ name, limiter: perMinute(capacity), key }, metrics);

  // Shared by register and login: one machine cycling through many emails.
  const authIp = policy('auth-ip', config.RATE_LIMIT_AUTH_IP_PER_MIN, (req) => req.ip);
  // Password guessing against one account, from one place.
  const login = policy('login', config.RATE_LIMIT_LOGIN_PER_MIN, (req) => {
    const email = (req.body as { email?: unknown } | undefined)?.email;
    return typeof email === 'string' && req.ip
      ? `${req.ip}|${email.trim().toLowerCase()}`
      : undefined;
  });
  // Seat hoarding (PRD §2): one account cycling holds, or many accounts behind one IP.
  const holdsUser = policy(
    'holds-user',
    config.RATE_LIMIT_HOLDS_USER_PER_MIN,
    (req) => req.auth?.userId,
  );
  const holdsIp = policy('holds-ip', config.RATE_LIMIT_HOLDS_IP_PER_MIN, (req) => req.ip);
  const checkout = policy(
    'checkout-user',
    config.RATE_LIMIT_CHECKOUT_USER_PER_MIN,
    (req) => req.auth?.userId,
  );

  // The demo creates users and holds on request (ADR-018).
  const demo = policy('demo-ip', config.RATE_LIMIT_DEMO_IP_PER_MIN, (req) => req.ip);

  return {
    register: [authIp],
    login: [authIp, login],
    createHold: [holdsIp, holdsUser],
    checkout: [checkout],
    demo: [demo],
  };
}
