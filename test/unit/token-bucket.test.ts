import { describe, expect, it } from 'vitest';
import { createTokenBucketLimiter } from '../../src/lib/token-bucket.js';

function setup(capacity: number, windowSeconds: number, maxKeys?: number) {
  let clock = 0;
  const limiter = createTokenBucketLimiter({
    capacity,
    windowSeconds,
    now: () => clock,
    ...(maxKeys === undefined ? {} : { maxKeys }),
  });
  return { limiter, advanceSeconds: (s: number) => (clock += s * 1000) };
}

describe('token bucket', () => {
  it('allows a burst of `capacity`, then refuses, with the wait until the next token', () => {
    const { limiter } = setup(5, 60); // 5 per minute: one token every 12 s
    const results = Array.from({ length: 6 }, () => limiter.take('k'));
    expect(results.map((r) => r.allowed)).toEqual([true, true, true, true, true, false]);
    expect(results.map((r) => r.remaining)).toEqual([4, 3, 2, 1, 0, 0]);
    expect(results[5]?.retryAfterSeconds).toBe(12);
  });

  it('refills continuously: one token per window/capacity', () => {
    const { limiter, advanceSeconds } = setup(5, 60);
    for (let i = 0; i < 5; i++) limiter.take('k');
    advanceSeconds(11);
    expect(limiter.take('k').allowed).toBe(false);
    advanceSeconds(1); // 12 s since emptying (the refused take does not cost a token)
    expect(limiter.take('k').allowed).toBe(true);
    expect(limiter.take('k').allowed).toBe(false);
  });

  it('has no window boundary to exploit (unlike a fixed "per calendar minute" window)', () => {
    const { limiter, advanceSeconds } = setup(5, 60);
    advanceSeconds(59);
    const late = Array.from({ length: 5 }, () => limiter.take('k').allowed);
    advanceSeconds(1); // a fixed window would reset here and allow 5 more
    const early = Array.from({ length: 5 }, () => limiter.take('k').allowed);
    expect(late.every(Boolean)).toBe(true);
    expect(early.filter(Boolean)).toHaveLength(0);
  });

  it('never stores more than `capacity` tokens, however long the client was idle', () => {
    const { limiter, advanceSeconds } = setup(3, 60);
    limiter.take('k');
    advanceSeconds(3600);
    expect(Array.from({ length: 4 }, () => limiter.take('k').allowed)).toEqual([
      true,
      true,
      true,
      false,
    ]);
  });

  it('keeps one bucket per key', () => {
    const { limiter } = setup(1, 60);
    expect(limiter.take('ann').allowed).toBe(true);
    expect(limiter.take('ann').allowed).toBe(false);
    expect(limiter.take('ben').allowed).toBe(true);
  });

  it('reports when the bucket is full again (RateLimit-Reset)', () => {
    const { limiter } = setup(5, 60);
    limiter.take('k');
    limiter.take('k');
    expect(limiter.take('k').resetSeconds).toBe(36); // 3 tokens short, 12 s each
  });

  it('bounds memory: past maxKeys the least recently used bucket is forgotten (starts full)', () => {
    const { limiter } = setup(1, 60, 2);
    limiter.take('a');
    limiter.take('b');
    limiter.take('c'); // evicts 'a'
    expect(limiter.take('a').allowed).toBe(true); // forgotten: full again
    expect(limiter.take('c').allowed).toBe(false); // still tracked
  });
});
