import type { Config } from '../../config/env.js';
import type { Database } from '../../db/client.js';
import { isLockTimeout, isUniqueViolation } from '../../db/errors.js';
import { withTransactionRetry } from '../../db/retry.js';
import { AppError } from '../../http/errors.js';
import { notFound } from '../../http/params.js';
import type { Logger } from '../../lib/logger.js';
import type { ClaimOutcome, SeatClaim } from './claim-seats.js';
import type { HoldDetail, HoldsRepository } from './holds.repository.js';

/** Thrown inside the transaction to roll it back while carrying the reason out. */
class HoldRejected extends Error {
  override name = 'HoldRejected';
  constructor(readonly problem: AppError) {
    super(problem.message);
  }
}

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

export function createHoldsService(deps: {
  db: Database;
  holds: HoldsRepository;
  claimSeats: SeatClaim;
  config: Pick<Config, 'HOLD_TTL_SECONDS'>;
  logger: Logger;
}) {
  const { db, holds, claimSeats, config, logger } = deps;

  return {
    /**
     * Holds all of `seatIds` for the caller, or none of them. One transaction:
     *   event open? → expire my stale holds → insert hold (FR-8 index) → claim seats → record them.
     * Any rejection throws inside the transaction, so everything rolls back, including the hold row.
     * Deadlocks and serialization failures re-run the whole transaction (ADR-002).
     */
    async create(userId: string, eventId: string, seatIds: string[]): Promise<HoldDetail> {
      let holdId: string;
      try {
        holdId = await withTransactionRetry(
          () =>
            db.orm.transaction(async (tx) => {
              // Bound how long we wait behind other transactions' row locks. Normal waits are
              // milliseconds; anything this long means something is wrong, so fail visibly.
              await tx.execute(`SET LOCAL lock_timeout = '3s'`);

              const event = await holds.eventBookability(tx, eventId);
              if (!event) throw new HoldRejected(notFound('Event'));
              if (event.hasStarted) {
                throw new HoldRejected(
                  new AppError(422, 'Event has already started', {
                    type: '/problems/event-started',
                  }),
                );
              }

              await holds.expireOwnStaleHolds(tx, userId, eventId);
              const hold = await holds.insertHold(tx, userId, eventId, config.HOLD_TTL_SECONDS);

              const outcome = await claimSeats(tx, {
                eventId,
                seatIds,
                holdId: hold.id,
                expiresAt: hold.expiresAt,
              });
              if (outcome.kind !== 'claimed') throw new HoldRejected(rejectionFor(outcome));

              await holds.insertHoldSeats(tx, hold.id, eventId, seatIds);
              return hold.id;
            }),
          { logger },
        );
      } catch (err) {
        if (err instanceof HoldRejected) throw err.problem;
        if (isUniqueViolation(err, 'holds_one_open_per_user_event')) {
          // FR-8. Tell the client which hold they already have, so a retried request can recover.
          const existing = await holds.findOpenHoldId(userId, eventId);
          throw new AppError(409, 'You already have an open hold for this event', {
            type: '/problems/active-hold-exists',
            extensions: existing ? { holdId: existing } : {},
          });
        }
        if (isLockTimeout(err)) {
          throw new AppError(503, 'Seats are busy, try again', {
            type: '/problems/lock-timeout',
            headers: { 'Retry-After': '1' },
            cause: err,
          });
        }
        throw err;
      }

      const hold = await holds.findOwned(userId, holdId);
      if (!hold) throw new Error('hold vanished after creation');
      return hold;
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
