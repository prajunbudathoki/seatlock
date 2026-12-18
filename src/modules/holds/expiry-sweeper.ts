import type { Database } from '../../db/client.js';
import type { Logger } from '../../lib/logger.js';

/**
 * Expiry housekeeping (ADR-004, ADR-011). Correctness never depends on this: an expired hold
 * stops blocking its seats the instant held_until passes (ADR-001). This only makes the stored
 * rows say what is already effectively true, so direct SQL readers are not misled and stale
 * 'active' holds stop occupying the FR-8 slot.
 *
 * Each batch is ONE statement (its own short transaction):
 *
 *   WITH expired AS (SELECT id ... ORDER BY id LIMIT n FOR UPDATE SKIP LOCKED)
 *   UPDATE ... FROM expired WHERE id = expired.id
 *
 * SKIP LOCKED: rows another transaction has locked (a hold being created, a release in progress)
 * are skipped instead of waited for. The sweeper therefore never waits on a customer request, so
 * it can never be part of a deadlock and never slows a request down. Skipped rows are picked up by
 * the next run. It also lets several app instances sweep at once: each takes different rows.
 *
 * After locking a row, Postgres re-checks the WHERE against the row's latest version, so a seat
 * that was re-held a moment ago (held_until now in the future) is not freed.
 */
const FREE_EXPIRED_SEATS = `
  WITH expired AS (
    SELECT id FROM event_seats
     WHERE status = 'held' AND held_until <= now()
     ORDER BY id
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )
  UPDATE event_seats s
     SET status = 'available', hold_id = NULL, held_until = NULL
    FROM expired
   WHERE s.id = expired.id`;

/** Only 'active' holds: 'payment_pending' holds are resolved by their payment outcome (PRD §5.3). */
const EXPIRE_ACTIVE_HOLDS = `
  WITH expired AS (
    SELECT id FROM holds
     WHERE status = 'active' AND expires_at <= now()
     ORDER BY id
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )
  UPDATE holds h
     SET status = 'expired', updated_at = now()
    FROM expired
   WHERE h.id = expired.id`;

/** Idempotency records past retention (PRD §8). Same batched SKIP LOCKED shape. */
const PURGE_OLD_IDEMPOTENCY_KEYS = `
  WITH old AS (
    SELECT user_id, key FROM idempotency_keys
     WHERE created_at <= now() - make_interval(secs => $2)
     ORDER BY created_at
     LIMIT $1
     FOR UPDATE SKIP LOCKED
  )
  DELETE FROM idempotency_keys k
   USING old
   WHERE k.user_id = old.user_id AND k.key = old.key`;

export interface SweepResult {
  seatsFreed: number;
  holdsExpired: number;
}

async function drain(
  db: Database,
  sql: string,
  batchSize: number,
  extraParams: unknown[] = [],
): Promise<number> {
  let total = 0;
  for (;;) {
    const { rowCount } = await db.pool.query(sql, [batchSize, ...extraParams]);
    total += rowCount ?? 0;
    if ((rowCount ?? 0) < batchSize) return total;
  }
}

/** One full sweep: seats first, then holds (the ADR-011 order), in batches until nothing is left. */
export async function sweepExpiredHolds(
  db: Database,
  { batchSize }: { batchSize: number },
): Promise<SweepResult> {
  const seatsFreed = await drain(db, FREE_EXPIRED_SEATS, batchSize);
  const holdsExpired = await drain(db, EXPIRE_ACTIVE_HOLDS, batchSize);
  return { seatsFreed, holdsExpired };
}

/**
 * Forgets completed Idempotency-Keys older than the retention period. Correctness does not depend
 * on this either: a lookup already ignores records past retention (modules/idempotency).
 */
export async function purgeExpiredIdempotencyKeys(
  db: Database,
  { batchSize, ttlSeconds }: { batchSize: number; ttlSeconds: number },
): Promise<number> {
  return drain(db, PURGE_OLD_IDEMPOTENCY_KEYS, batchSize, [ttlSeconds]);
}

export interface ExpirySweeper {
  /** Stops scheduling and waits for a sweep in progress to finish (for graceful shutdown). */
  stop(): Promise<void>;
}

/**
 * Runs sweepExpiredHolds every `intervalMs`. Uses setTimeout after each run (not setInterval), so
 * a slow sweep is never overlapped by the next one. Errors are logged, never thrown: a failed
 * sweep must not crash the API, and the next run will try again.
 */
export function startExpirySweeper(deps: {
  db: Database;
  logger: Logger;
  intervalMs: number;
  batchSize: number;
  idempotencyKeyTtlSeconds: number;
}): ExpirySweeper {
  const { db, logger, intervalMs, batchSize, idempotencyKeyTtlSeconds } = deps;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;

  const run = async () => {
    try {
      const result = await sweepExpiredHolds(db, { batchSize });
      const keysPurged = await purgeExpiredIdempotencyKeys(db, {
        batchSize,
        ttlSeconds: idempotencyKeyTtlSeconds,
      });
      if (result.seatsFreed > 0 || result.holdsExpired > 0 || keysPurged > 0) {
        logger.info({ ...result, keysPurged }, 'expiry sweep');
      }
    } catch (err) {
      logger.error({ err }, 'expiry sweep failed');
    }
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = run().finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, intervalMs);
    // Do not keep the process alive just for housekeeping.
    timer.unref();
  };

  schedule();
  logger.info({ intervalMs, batchSize }, 'expiry sweeper started');

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
