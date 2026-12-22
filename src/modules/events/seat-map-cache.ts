import { performance } from 'node:perf_hooks';

/**
 * A tiny in-process cache for seat-map responses (FR-5, ADR-015).
 *
 * Why it exists: building a 5,000-seat map costs ~15 ms of the API's single thread (parsing and
 * mapping rows, not the query), and a ticket drop makes thousands of people ask for the same
 * map at once. The PRD allows seat maps to be slightly stale (FR-5): no-double-booking is decided
 * when a hold is written, under row locks, never by what a customer saw on the map.
 *
 * Three rules:
 *   1. It stores the response BYTES, so a hit costs nothing but a write to the socket.
 *   2. Single flight: while one request rebuilds an entry, everyone else asking for that event
 *      waits for the same rebuild. Without this, an expiry under load sends N identical queries
 *      at once (a cache stampede): the exact moment the cache was meant to prevent.
 *   3. Staleness is bounded from when the snapshot was TAKEN: the expiry is measured from the start
 *      of the rebuild, not its end, so a slow rebuild never serves data older than `ttlMs`.
 *
 * Bounded: at most `maxEntries` events, least recently used evicted first. A failed rebuild is
 * not cached; the next request tries again.
 */
export type CacheResult = 'hit' | 'miss' | 'shared';

export interface SeatMapCache {
  get(eventId: string, build: () => Promise<Buffer>): Promise<Buffer>;
}

interface Entry {
  body: Buffer;
  expiresAt: number;
}

export function createSeatMapCache(opts: {
  ttlMs: number;
  maxEntries?: number;
  onResult?: (result: CacheResult) => void;
  /** Milliseconds, monotonic. Injectable so tests can move time. */
  now?: () => number;
}): SeatMapCache {
  const { ttlMs, maxEntries = 100, onResult, now = () => performance.now() } = opts;
  const entries = new Map<string, Entry>(); // Map keeps insertion order: oldest first
  const inFlight = new Map<string, Promise<Buffer>>();

  return {
    async get(eventId, build) {
      if (ttlMs <= 0) return build();

      const entry = entries.get(eventId);
      if (entry && entry.expiresAt > now()) {
        // Re-insert to mark it most recently used.
        entries.delete(eventId);
        entries.set(eventId, entry);
        onResult?.('hit');
        return entry.body;
      }

      const pending = inFlight.get(eventId);
      if (pending) {
        onResult?.('shared');
        return pending;
      }

      onResult?.('miss');
      const startedAt = now();
      const rebuild = build()
        .then((body) => {
          entries.delete(eventId);
          entries.set(eventId, { body, expiresAt: startedAt + ttlMs });
          while (entries.size > maxEntries) {
            const oldest = entries.keys().next().value;
            if (oldest === undefined) break;
            entries.delete(oldest);
          }
          return body;
        })
        .finally(() => inFlight.delete(eventId));
      inFlight.set(eventId, rebuild);
      return rebuild;
    },
  };
}
