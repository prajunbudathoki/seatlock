import { describe, expect, it } from 'vitest';
import { createSeatMapCache, type CacheResult } from '../../src/modules/events/seat-map-cache.js';

/** A cache with a clock the test moves by hand, and a log of hit/miss/shared. */
function setup(opts: { ttlMs: number; maxEntries?: number }) {
  let clock = 0;
  const results: CacheResult[] = [];
  const cache = createSeatMapCache({
    ...opts,
    now: () => clock,
    onResult: (r) => results.push(r),
  });
  return {
    cache,
    results,
    advance: (ms: number) => (clock += ms),
  };
}

/** A build function that counts calls and can be held open until released. */
function builder(label = 'body') {
  let calls = 0;
  let release: (() => void) | undefined;
  const build = () => {
    calls += 1;
    const n = calls;
    return new Promise<Buffer>((resolve) => {
      release = () => {
        resolve(Buffer.from(`${label}-${n}`));
      };
    });
  };
  return {
    build,
    calls: () => calls,
    release: () => release?.(),
    instant: () => {
      calls += 1;
      return Promise.resolve(Buffer.from(`${label}-${calls}`));
    },
  };
}

describe('seat-map cache', () => {
  it('serves the same bytes until the entry expires, then rebuilds', async () => {
    const { cache, results, advance } = setup({ ttlMs: 1000 });
    const b = builder();
    expect(String(await cache.get('e1', b.instant))).toBe('body-1');
    advance(999);
    expect(String(await cache.get('e1', b.instant))).toBe('body-1');
    advance(1);
    expect(String(await cache.get('e1', b.instant))).toBe('body-2');
    expect(results).toEqual(['miss', 'hit', 'miss']);
  });

  it('single flight: concurrent requests on a cold entry share ONE rebuild', async () => {
    const { cache, results } = setup({ ttlMs: 1000 });
    const b = builder();
    const waiting = Array.from({ length: 50 }, () => cache.get('e1', b.build));
    b.release();
    const bodies = await Promise.all(waiting);
    expect(b.calls()).toBe(1);
    expect(new Set(bodies.map(String))).toEqual(new Set(['body-1']));
    expect(results.filter((r) => r === 'miss')).toHaveLength(1);
    expect(results.filter((r) => r === 'shared')).toHaveLength(49);
  });

  it('measures staleness from when the snapshot was taken, not when it finished', async () => {
    const { cache, advance } = setup({ ttlMs: 1000 });
    const b = builder();
    const first = cache.get('e1', b.build);
    advance(800); // a slow rebuild: the data it reads is from t=0
    b.release();
    await first;
    advance(200); // t=1000: the snapshot is 1000 ms old, so it must not be served
    expect(String(await cache.get('e1', b.instant))).toBe('body-2');
  });

  it('does not cache a failed rebuild; the next request tries again', async () => {
    const { cache } = setup({ ttlMs: 1000 });
    await expect(cache.get('e1', () => Promise.reject(new Error('db down')))).rejects.toThrow(
      'db down',
    );
    expect(String(await cache.get('e1', () => Promise.resolve(Buffer.from('ok'))))).toBe('ok');
  });

  it('keeps entries per event and evicts the least recently used past maxEntries', async () => {
    const { cache } = setup({ ttlMs: 10_000, maxEntries: 2 });
    const b = builder();
    await cache.get('a', b.instant); // body-1
    await cache.get('b', b.instant); // body-2
    await cache.get('a', b.instant); // hit: 'a' is now the most recently used
    await cache.get('c', b.instant); // body-3, evicts 'b'
    expect(String(await cache.get('a', b.instant))).toBe('body-1');
    expect(String(await cache.get('b', b.instant))).toBe('body-4'); // rebuilt
  });

  it('ttlMs 0 turns caching off', async () => {
    const { cache, results } = setup({ ttlMs: 0 });
    const b = builder();
    await cache.get('e1', b.instant);
    await cache.get('e1', b.instant);
    expect(b.calls()).toBe(2);
    expect(results).toEqual([]);
  });
});
