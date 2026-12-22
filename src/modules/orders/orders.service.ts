import type { Config } from '../../config/env.js';
import type { Database, Transaction } from '../../db/client.js';
import type { HoldStatus } from '../../db/schema/index.js';
import { isUniqueViolation } from '../../db/errors.js';
import { AppError } from '../../http/errors.js';
import { notFound } from '../../http/params.js';
import type { Logger } from '../../lib/logger.js';
import type { Metrics } from '../../lib/metrics.js';
import type { HoldsRepository } from '../holds/holds.repository.js';
import type { PaymentsRepository } from '../payments/payments.repository.js';
import type { PaymentsService } from '../payments/payments.service.js';
import {
  runInTransaction,
  type IdempotencyContext,
  type TransactionResult,
} from '../idempotency/idempotency.js';
import type {
  OrderDetail,
  OrderReader,
  OrdersRepository,
  OrderSummary,
} from './orders.repository.js';

const LIST_LIMIT = 100;

function alreadyCheckedOut(orderId: string | undefined): AppError {
  return new AppError(409, 'Hold already checked out', {
    type: '/problems/hold-already-checked-out',
    detail: 'This hold already has an order. Use that order instead of checking out again.',
    extensions: orderId ? { orderId } : {},
  });
}

export function createOrdersService(deps: {
  db: Database;
  holds: HoldsRepository;
  orders: OrdersRepository;
  payments: PaymentsRepository;
  paymentsService: PaymentsService;
  config: Pick<Config, 'PAYMENT_WINDOW_SECONDS' | 'IDEMPOTENCY_KEY_TTL_SECONDS'>;
  logger: Logger;
  metrics?: Metrics;
}) {
  const { db, holds, orders, payments, paymentsService, config, logger, metrics } = deps;

  /** Why this hold cannot be checked out, read fresh (READ COMMITTED: latest committed state). */
  async function notCheckoutable(
    tx: Transaction,
    holdId: string,
    status: HoldStatus | undefined,
  ): Promise<AppError> {
    if (status === undefined) return notFound('Hold');
    if (status === 'payment_pending' || status === 'converted') {
      return alreadyCheckedOut(await orders.findIdByHold(holdId, tx));
    }
    return new AppError(409, 'Hold cannot be checked out', {
      type: '/problems/hold-not-checkoutable',
      detail: `The hold is ${status}; only an active, unexpired hold can be checked out.`,
      extensions: { holdStatus: status },
    });
  }

  return {
    /**
     * FR-13: an active, unexpired hold becomes an order awaiting payment.
     *
     *   lock the hold's seats (ADR-011: seats first)
     *   hold: active → payment_pending, expiry → now + payment window   (conditional UPDATE)
     *   seats: held_until → the same new expiry
     *   order + items, prices copied from the tiers
     *
     * The conditional UPDATE is the guard against a second checkout of the same hold (another
     * tab, another key): only one transaction can move the hold out of 'active'. Behind it,
     * UNIQUE(orders.hold_id) makes a second order impossible even if this code were wrong.
     * Idempotency-Key replay sits in front of both (ADR-012).
     */
    async checkout(
      userId: string,
      holdId: string,
      paymentToken: string,
      idempotency: IdempotencyContext,
    ): Promise<TransactionResult> {
      let paymentId: string | undefined;
      try {
        const result = await runInTransaction(
          db,
          idempotency,
          { logger, keyTtlSeconds: config.IDEMPOTENCY_KEY_TTL_SECONDS, metrics },
          async (tx) => {
            // A cheap unlocked read first, so another user's hold (404) or an obviously finished
            // one (409) never takes locks.
            const status = await holds.ownedEffectiveStatus(userId, holdId, tx);
            if (status !== 'active') throw await notCheckoutable(tx, holdId, status);

            // Lock, then check we still have every seat. now() is this transaction's START time
            // (ADR-003): if we waited for a lock, the hold may have expired meanwhile and another
            // customer may have taken a seat, yet the hold still looks valid to us. A missing
            // seat proves it expired (seats are only taken once effectively available).
            const locked = await holds.lockSeatsOfHold(tx, holdId);
            if (locked < (await holds.countSeatsOfHold(tx, holdId))) {
              throw await notCheckoutable(tx, holdId, 'expired');
            }
            const paymentDueBy = await holds.markPaymentPending(
              tx,
              userId,
              holdId,
              config.PAYMENT_WINDOW_SECONDS,
            );
            if (!paymentDueBy) {
              // Changed since our first read: expired, released, or checked out by a concurrent
              // request that committed first.
              const now = await holds.ownedEffectiveStatus(userId, holdId, tx);
              throw await notCheckoutable(tx, holdId, now);
            }

            // We hold every seat's lock, so nobody can have changed them. If the count still
            // differs, something upstream is broken: fail loudly, change nothing.
            const extended = await holds.extendSeatsOfHold(tx, holdId);
            if (extended !== locked) {
              throw new Error(
                `invariant violated: hold ${holdId} locked ${String(locked)} seats but extended ${String(extended)}`,
              );
            }

            const orderId = await orders.insertFromHold(tx, holdId);
            const totalCents = await orders.totalOf(tx, orderId);
            // The payment is created with the order (one payment per order, §11 #4) but the
            // gateway is only called after COMMIT (ADR-005).
            paymentId = await payments.insert(tx, {
              orderId,
              amountCents: totalCents,
              paymentToken,
            });
            const order = await orders.find(orderId, { userId, isAdmin: false }, tx);
            if (!order) throw new Error('order vanished inside its own transaction');

            logger.info({ orderId, holdId, paymentId, totalCents }, 'checkout');
            return { status: 201, body: { order }, headers: { Location: `/v1/orders/${orderId}` } };
          },
        );
        // Committed. A replay must not charge again: only the request that created the payment
        // submits it. (Even if it did, the gateway idempotency key would stop a second charge.)
        if (!result.replayed && paymentId) paymentsService.submitInBackground(paymentId);
        return result;
      } catch (err) {
        // Only reachable if the hold guard above failed: the database refuses a second order.
        if (isUniqueViolation(err, 'orders_hold_id_unique')) {
          throw alreadyCheckedOut(await orders.findIdByHold(holdId));
        }
        throw err;
      }
    },

    async get(orderId: string, reader: OrderReader): Promise<OrderDetail> {
      const order = await orders.find(orderId, reader);
      if (!order) throw notFound('Order');
      return order;
    },

    async listOwned(userId: string): Promise<OrderSummary[]> {
      return orders.listOwned(userId, LIST_LIMIT);
    },
  };
}

export type OrdersService = ReturnType<typeof createOrdersService>;
