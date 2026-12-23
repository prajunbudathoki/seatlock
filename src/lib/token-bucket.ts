import { performance } from 'node:perf_hooks';

/**
 * Token-bucket rate limiting, in memory, one bucket per key (ADR-016).
 *
 * Each key has a bucket holding up to `capacity` tokens. A request takes one token; tokens flow
 * back at `capacity / windowSeconds` per second. So a client can burst up to `capacity` requests,
 * then sustain `capacity` per window, and never more. Compared with a fixed window ("5 per
 * calendar minute"), there is no boundary to exploit: 5 requests at 12:00:59 and 5 more at
 * 12:01:00 is 10 in two seconds under a fixed window, but impossible here.
 *
 * Buckets refill lazily (computed from elapsed time on each take), so there is no timer per key.
 * Memory is bounded: past `maxKeys`, the least recently used buckets are dropped. Forgetting a
 * bucket can only help the client it belonged to (it starts full again), never hurt anyone.
 */
export interface TakeResult {
  allowed: boolean;
  /** Whole tokens left after this request. */
  remaining: number;
  /** Seconds until the next token, when rejected (for Retry-After). 0 when allowed. */
  retryAfterSeconds: number;
  /** Seconds until the bucket is full again (for RateLimit-Reset). */
  resetSeconds: number;
}

export interface TokenBucketLimiter {
  readonly capacity: number;
  readonly windowSeconds: number;
  take(key: string): TakeResult;
}

interface Bucket {
  tokens: number;
  updatedAt: number; // ms
}

export function createTokenBucketLimiter(opts: {
  capacity: number;
  windowSeconds: number;
  maxKeys?: number;
  /** Milliseconds, monotonic. Injectable so tests can move time. */
  now?: () => number;
}): TokenBucketLimiter {
  const { capacity, windowSeconds, maxKeys = 100_000, now = () => performance.now() } = opts;
  const refillPerMs = capacity / (windowSeconds * 1000);
  const buckets = new Map<string, Bucket>(); // insertion order = least recently used first

  return {
    capacity,
    windowSeconds,
    take(key) {
      const t = now();
      const existing = buckets.get(key);
      const tokens = existing
        ? Math.min(capacity, existing.tokens + (t - existing.updatedAt) * refillPerMs)
        : capacity;

      const allowed = tokens >= 1;
      const left = allowed ? tokens - 1 : tokens;
      buckets.delete(key); // re-insert: most recently used goes last
      buckets.set(key, { tokens: left, updatedAt: t });
      while (buckets.size > maxKeys) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }

      return {
        allowed,
        remaining: Math.floor(left),
        retryAfterSeconds: allowed ? 0 : Math.ceil((1 - left) / refillPerMs / 1000),
        resetSeconds: Math.ceil((capacity - left) / refillPerMs / 1000),
      };
    },
  };
}
