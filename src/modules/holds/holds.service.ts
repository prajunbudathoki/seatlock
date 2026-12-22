import type { Config } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import { isUniqueViolation } from '../../db/errors.js';
import { withTransactionRetry } from '../../db/retry.js';
import { AppError } from '../../http/errors.js';
import { notFound } from '../../http/params.js';
import type { Logger } from '../../lib/logger.js';
import { createMetrics, type Metrics } from '../../lib/metrics.js';
import {
  runInTransaction,
  type IdempotencyContext,
  type TransactionResult,
} from '../idempotency/idempotency.js';
import type { ClaimOutcome, SeatClaim } from './claim-seats.js';
import type { HoldDetail, HoldsRepository } from './holds.repository.js';

function cannotRelease(status: string): AppError {
  return new AppError(409, 'Hold cannot be released', {
    type: '/problems/hold-not-releasable',
    detail: `The hold is ${status.replace('_', ' ')}; only active holds can be released.`,
  });
}

function rejectionFor(outcome: Exclude<ClaimOutcome, { kind: 'claimed' }>): AppError {
  if (outcome.kind === 'unknown-seats') {
    return new AppError(422, 'Seats not found in this event', {
      type: '/problems/unknown-seats',
      extensions: { unknownSeatIds: outcome.seatIds },
    });
  }
  return new AppError(409, 'Seats unavailable', {
    type: '/problems/seats-unavailable',
    detail: 'One or more seats are already held or sold. Nothing was held.',
    extensions: { unavailableSeatIds: outcome.seatIds },
  });
}

/** The `outcome` label of a failed hold request: why it did not get its seats. */
function holdFailureOutcome(err: unknown): string {
  if (isUniqueViolation(err, 'holds_one_open_per_user_event')) return 'active_hold_exists';
  if (!(err instanceof AppError)) return 'error';
  if (err.type === '/problems/seats-unavailable') return 'conflict';
  if (err.type === '/problems/lock-timeout') return 'lock_timeout';
  return err.status >= 500 ? 'error' : 'rejected';
}

export function createHoldsService(deps: {
  db: Database;
  holds: HoldsRepository;
  claimSeats: SeatClaim;
  config: Pick<Config, 'HOLD_TTL_SECONDS' | 'IDEMPOTENCY_KEY_TTL_SECONDS'>;
  logger: Logger;
  metrics?: Metrics;
}) {
  const { db, holds, claimSeats, config, logger } = deps;
  const metrics = deps.metrics ?? createMetrics();

  return {
    /**
     * Holds all of `seatIds` for the caller, or none of them. One transaction:
     *   event open? → expire my stale holds → insert hold (FR-8 index) → claim seats → record them.
     * Any rejection throws inside the transaction, so everything rolls back, including the hold row.
     * Deadlocks and serialization failures re-run the whole transaction (ADR-002). With an
     * Idempotency-Key, a retry gets the original response instead of a 409 (FR-10b, ADR-012).
     */
    async create(
      userId: string,
      eventId: string,
      seatIds: string[],
      idempotency?: IdempotencyContext,
    ): Promise<TransactionResult> {
      try {
        const result = await runInTransaction(
          db,
          idempotency,
          { logger, keyTtlSeconds: config.IDEMPOTENCY_KEY_TTL_SECONDS, metrics },
          async (tx) => {
            const event = await holds.eventBookability(tx, eventId);
            if (!event) throw notFound('Event');
            if (event.hasStarted) {
              throw new AppError(422, 'Event has already started', {
                type: '/problems/event-started',
              });
            }

            await holds.expireOwnStaleHolds(tx, userId, eventId);
            const created = await holds.insertHold(tx, userId, eventId, config.HOLD_TTL_SECONDS);

            // Includes time spent waiting for other transactions' row locks: under contention
            // this is where a ticket drop's latency goes.
            const endClaim = metrics.seatClaimDuration.startTimer();
            const outcome = await claimSeats(tx, {
              eventId,
              seatIds,
              holdId: created.id,
            });
            endClaim({ outcome: outcome.kind });
            if (outcome.kind !== 'claimed') throw rejectionFor(outcome);

            await holds.insertHoldSeats(tx, created.id, eventId, seatIds);

            // Read the response inside the transaction: it is stored with the key, atomically.
            const hold = await holds.findOwned(userId, created.id, tx);
            if (!hold) throw new Error('hold vanished inside its own transaction');
            return {
              status: 201,
              body: { hold },
              headers: { Location: `/v1/holds/${hold.id}` },
            };
          },
        );
        metrics.holdAttempts.inc({ outcome: result.replayed ? 'replayed' : 'held' });
        return result;
      } catch (err) {
        metrics.holdAttempts.inc({ outcome: holdFailureOutcome(err) });
        if (isUniqueViolation(err, 'holds_one_open_per_user_event')) {
          // FR-8. Tell the client which hold they already have, so a retried request can recover.
          const existing = await holds.findOpenHoldId(userId, eventId);
          throw new AppError(409, 'You already have an open hold for this event', {
            type: '/problems/active-hold-exists',
            extensions: existing ? { holdId: existing } : {},
          });
        }
        throw err;
      }
    },

    /**
     * Gives the seats back now instead of at expiry (FR-9). Idempotent: releasing a hold that is
     * already released or expired succeeds, because "I no longer hold these seats" is true.
     */
    async release(userId: string, holdId: string): Promise<void> {
      const status = await holds.ownedEffectiveStatus(userId, holdId);
      if (!status) throw notFound('Hold');
      if (status === 'released' || status === 'expired') return;
      if (status !== 'active') throw cannotRelease(status);

      const released = await withTransactionRetry(
        () =>
          db.orm.transaction(async (tx) => {
            await tx.execute(`SET LOCAL lock_timeout = '3s'`);
            await holds.lockSeatsOfHold(tx, holdId); // seats first (ADR-011)...
            if (!(await holds.markReleased(tx, userId, holdId))) return false; // ...then the hold
            const freed = await holds.freeSeatsOfHold(tx, holdId);
            logger.info({ holdId, seats: freed }, 'hold released');
            return true;
          }),
        { logger },
      );
      if (released) return;

      // The hold changed between our first read and the update (it expired, or checkout
      // started). Look again to answer correctly.
      const now = await holds.ownedEffectiveStatus(userId, holdId);
      if (now === 'released' || now === 'expired') return;
      throw cannotRelease(now ?? 'unknown');
    },

    async get(userId: string, holdId: string): Promise<HoldDetail> {
      const hold = await holds.findOwned(userId, holdId);
      if (!hold) throw notFound('Hold');
      return hold;
    },
  };
}

export type HoldsService = ReturnType<typeof createHoldsService>;
