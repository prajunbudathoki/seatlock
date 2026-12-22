import type { Config } from '../../config/env.js';
import type { Database, Transaction } from '../../db/client.js';
import type { Logger } from '../../lib/logger.js';
import { createMetrics, type Metrics } from '../../lib/metrics.js';
import type { HoldsRepository } from '../holds/holds.repository.js';
import { runInTransaction } from '../idempotency/idempotency.js';
import type { PaymentGateway } from './gateway.js';
import type { DuePayment, PaymentContext, PaymentsRepository } from './payments.repository.js';

class GatewayTimeout extends Error {
  override name = 'GatewayTimeout';
}

/** Gives up waiting after `ms`. Giving up is NOT the gateway saying no (ADR-014). */
async function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new GatewayTimeout(`${what}: no answer within ${String(ms)} ms`));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What reconciling one payment did (logged, and counted by tests). */
export type ReconcileAction =
  | 'confirmed-or-refunded'
  | 'failed'
  | 'refunded'
  | 'refund-requested'
  | 'resubmitted'
  | 'failed-never-charged'
  | 'still-pending'
  | 'anomaly'
  | 'error';

/** What the gateway told us about a payment, by webhook or by its direct answer. */
export type PaymentOutcome =
  | { kind: 'succeeded'; chargeId: string }
  /** chargeId is null when the gateway never heard of the payment (reconciliation). */
  | { kind: 'failed'; chargeId: string | null }
  | { kind: 'refunded'; chargeId: string };

export type ApplyResult = 'applied' | 'ignored' | 'duplicate' | 'unknown-payment';

/** Applied this outcome (`applied`) or not (`ignored`), and whether money must go back. */
interface Decision {
  result: 'applied' | 'ignored';
  refund?: { chargeId: string };
  note: string;
}

const UNRESOLVED = ['initiated', 'unknown'] as const;

export function createPaymentsService(deps: {
  db: Database;
  payments: PaymentsRepository;
  holds: HoldsRepository;
  gateway: PaymentGateway;
  config: Pick<Config, 'GATEWAY_TIMEOUT_MS' | 'RECONCILE_BATCH_SIZE'>;
  logger: Logger;
  metrics?: Metrics;
}) {
  const { db, payments, holds, gateway, config, logger } = deps;
  const metrics = deps.metrics ?? createMetrics();
  const inFlight = new Set<Promise<void>>();

  /**
   * FR-18 + FR-19. Money arrived. Lock the order's seats (ADR-011: seats first), then decide on
   * their state as it is NOW, under the lock: every seat must still be held by this order's hold
   * (even if the hold has expired: nobody took it), or be effectively available. If so, sell;
   * otherwise give the money back. Never both, never neither (NFR-2).
   */
  async function succeeded(
    tx: Transaction,
    p: PaymentContext,
    chargeId: string,
  ): Promise<Decision> {
    if (p.status === 'failed') {
      // We had given up on this payment (and released the seats), yet the money was taken.
      await payments.transitionPayment(tx, p.id, ['failed'], 'refund_pending', chargeId);
      return { result: 'applied', refund: { chargeId }, note: 'success after failure: refunding' };
    }
    if (p.status !== 'initiated' && p.status !== 'unknown') {
      return { result: 'ignored', note: `payment already ${p.status}` };
    }

    const seats = await payments.lockSeatsOfOrder(tx, p.orderId);
    const honorable =
      seats.length === (await payments.countItems(tx, p.orderId)) &&
      seats.every((s) => (s.status === 'held' && s.holdId === p.holdId) || s.effectivelyAvailable);

    if (honorable) {
      // Hold → order → payment (ADR-011). The first guard tells us whether someone else (a
      // concurrent webhook, reconciliation) resolved this payment while we waited for the seats.
      if (!(await payments.transitionHold(tx, p.holdId, 'payment_pending', 'converted'))) {
        return { result: 'ignored', note: 'resolved concurrently' };
      }
      await mustChange(
        payments.transitionOrder(tx, p.orderId, 'pending_payment', 'confirmed'),
        'order',
      );
      await mustChange(
        payments.transitionPayment(tx, p.id, [...UNRESOLVED], 'succeeded', chargeId),
        'payment',
      );
      const sold = await payments.sellSeats(tx, p.orderId);
      if (sold !== seats.length)
        throw new Error(`sold ${String(sold)} of ${String(seats.length)} seats`);
      return { result: 'applied', note: 'confirmed' };
    }

    // FR-19: the hold ran out and at least one seat went to someone else. Release what is still
    // ours, cancel the order, and refund.
    if (!(await payments.transitionHold(tx, p.holdId, 'payment_pending', 'released'))) {
      return { result: 'ignored', note: 'resolved concurrently' };
    }
    await holds.freeSeatsOfHold(tx, p.holdId);
    await mustChange(
      payments.transitionOrder(tx, p.orderId, 'pending_payment', 'cancelled'),
      'order',
    );
    await mustChange(
      payments.transitionPayment(tx, p.id, [...UNRESOLVED], 'refund_pending', chargeId),
      'payment',
    );
    return { result: 'applied', refund: { chargeId }, note: 'seats not honored: refunding' };
  }

  /** FR-20: no money was taken. The hold is released and its seats are free at once. */
  async function failed(
    tx: Transaction,
    p: PaymentContext,
    chargeId: string | null,
  ): Promise<Decision> {
    if (p.status !== 'initiated' && p.status !== 'unknown') {
      return { result: 'ignored', note: `payment already ${p.status}` };
    }
    await holds.lockSeatsOfHold(tx, p.holdId); // seats first (ADR-011)
    if (!(await payments.transitionHold(tx, p.holdId, 'payment_pending', 'released'))) {
      return { result: 'ignored', note: 'resolved concurrently' };
    }
    await holds.freeSeatsOfHold(tx, p.holdId);
    await mustChange(payments.transitionOrder(tx, p.orderId, 'pending_payment', 'failed'), 'order');
    await mustChange(
      payments.transitionPayment(tx, p.id, [...UNRESOLVED], 'failed', chargeId ?? undefined),
      'payment',
    );
    return { result: 'applied', note: 'failed' };
  }

  async function refunded(tx: Transaction, p: PaymentContext): Promise<Decision> {
    const changed = await payments.transitionPayment(tx, p.id, ['refund_pending'], 'refunded');
    return changed
      ? { result: 'applied', note: 'refunded' }
      : { result: 'ignored', note: `payment ${p.status}, not refund_pending` };
  }

  async function reconcileOne(due: DuePayment): Promise<ReconcileAction> {
    const charge = await withTimeout(
      gateway.getCharge(due.id),
      config.GATEWAY_TIMEOUT_MS,
      'getCharge',
    );
    const log = { paymentId: due.id, status: due.status, attempts: due.attempts, charge };

    if (due.status === 'refund_pending') {
      if (!charge) {
        logger.error(log, 'refund pending but the gateway has no charge');
        return 'anomaly';
      }
      if (charge.status === 'refunded') {
        await service.applyOutcome(due.id, { kind: 'refunded', chargeId: charge.chargeId });
        return 'refunded';
      }
      // The refund request was lost or failed: ask again, same key, so it cannot refund twice.
      await service.requestRefund(due.id, charge.chargeId);
      return 'refund-requested';
    }

    // initiated or unknown: did the charge happen?
    if (!charge) {
      if (due.windowOpen) {
        // Never reached the gateway (crash after commit, outage). The customer still means to
        // pay and the seats are still theirs: try again.
        await service.submit(due.id);
        return 'resubmitted';
      }
      // Never charged, and too late to start: fail it and free the seats. If the original
      // request still lands later, its success is refunded (success-after-failure, ADR-013).
      await service.applyOutcome(due.id, { kind: 'failed', chargeId: null });
      return 'failed-never-charged';
    }
    switch (charge.status) {
      case 'succeeded':
        await service.applyOutcome(due.id, { kind: 'succeeded', chargeId: charge.chargeId });
        return 'confirmed-or-refunded';
      case 'failed':
        await service.applyOutcome(due.id, { kind: 'failed', chargeId: charge.chargeId });
        return 'failed';
      case 'pending':
        return 'still-pending';
      case 'refunded':
        logger.error(log, 'gateway refunded a payment we never asked to refund');
        return 'anomaly';
    }
  }

  const service = {
    /**
     * The ONE place a payment's outcome changes state, whoever reports it: a webhook, the
     * gateway's direct answer, or reconciliation. Every step is a guarded transition, so
     * applying the same outcome twice, or a stale one, changes nothing.
     */
    async applyOutcome(
      paymentId: string,
      outcome: PaymentOutcome,
      event?: { id: string; type: string },
    ): Promise<ApplyResult> {
      const result = await runInTransaction(
        db,
        undefined,
        { logger, keyTtlSeconds: 0, metrics },
        async (tx) => {
          const p = await payments.find(paymentId, tx);
          if (!p) return { status: 200, body: { result: 'unknown-payment' as const } };
          if (event && !(await payments.recordEvent(tx, { ...event, paymentId }))) {
            return { status: 200, body: { result: 'duplicate' as const } };
          }
          if (p.gatewayChargeId && outcome.chargeId && p.gatewayChargeId !== outcome.chargeId) {
            logger.error({ paymentId, outcome, known: p.gatewayChargeId }, 'charge id mismatch');
            if (event) await payments.setEventOutcome(tx, event.id, 'ignored');
            return { status: 200, body: { result: 'ignored' as const } };
          }

          const decision =
            outcome.kind === 'succeeded'
              ? await succeeded(tx, p, outcome.chargeId)
              : outcome.kind === 'failed'
                ? await failed(tx, p, outcome.chargeId)
                : await refunded(tx, p);

          if (event) await payments.setEventOutcome(tx, event.id, decision.result);
          logger.info(
            { paymentId, orderId: p.orderId, outcome: outcome.kind, from: p.status, ...decision },
            'payment outcome',
          );
          return { status: 200, body: { result: decision.result, refund: decision.refund } };
        },
      );

      const body = result.body as { result: ApplyResult; refund?: { chargeId: string } };
      metrics.paymentOutcomes.inc({ outcome: outcome.kind, result: body.result });
      // After commit, never inside the transaction (ADR-005). If this fails the payment stays
      // refund_pending, and reconciliation retries it with the same key.
      if (body.refund) await service.requestRefund(paymentId, body.refund.chargeId);
      return body.result;
    },

    async requestRefund(paymentId: string, chargeId: string): Promise<void> {
      metrics.refundsRequested.inc();
      try {
        await gateway.refund({ chargeId, idempotencyKey: `${paymentId}:refund` });
      } catch (err) {
        logger.error({ err, paymentId }, 'refund request failed; payment stays refund_pending');
      }
    },

    /**
     * Sends the charge to the gateway. Called after checkout has committed, so no transaction or
     * lock is held while we wait on another system (ADR-005). The payment id is the gateway's
     * idempotency key: calling this again for the same payment can never charge twice.
     */
    async submit(paymentId: string): Promise<void> {
      const p = await payments.find(paymentId);
      // 'unknown' too: reconciliation resubmits payments the gateway never received. Same key,
      // so if it did receive the first attempt after all, this cannot charge twice.
      if (p?.status !== 'initiated' && p?.status !== 'unknown') return;

      let result;
      try {
        result = await withTimeout(
          gateway.createCharge({
            idempotencyKey: p.id,
            paymentId: p.id,
            amountCents: p.amountCents,
            currency: 'USD',
            paymentToken: p.paymentToken,
          }),
          config.GATEWAY_TIMEOUT_MS,
          'createCharge',
        );
      } catch (err) {
        // A timeout or a network error: the charge may or may not have happened. Never 'failed'
        // (the customer may have been charged): 'unknown', for reconciliation to find out.
        metrics.gatewayTimeouts.inc();
        await payments.transitionPayment(db.orm, paymentId, ['initiated'], 'unknown');
        logger.warn({ err, paymentId }, 'gateway did not answer: payment unknown');
        return;
      }

      if (result.status === 'failed') {
        logger.info({ paymentId, declineCode: result.declineCode }, 'charge declined');
        await service.applyOutcome(paymentId, { kind: 'failed', chargeId: result.chargeId });
      } else {
        await payments.setChargeId(paymentId, result.chargeId);
      }
    },

    /**
     * FR-21. Resolves payments still waiting for an outcome by asking the gateway what really
     * happened, then applying that through the same applyOutcome as a webhook (ADR-014).
     * Leased in batches, so several instances can run this at once.
     */
    async reconcileDue(): Promise<Record<string, number>> {
      const tally: Record<string, number> = {};
      for (const due of await payments.claimDue(config.RECONCILE_BATCH_SIZE)) {
        let action: ReconcileAction;
        try {
          action = await reconcileOne(due);
        } catch (err) {
          // The gateway may be down: the lease has already moved on, with backoff.
          logger.warn({ err, paymentId: due.id, attempts: due.attempts }, 'reconcile failed');
          action = 'error';
        }
        tally[action] = (tally[action] ?? 0) + 1;
        metrics.reconcileActions.inc({ action });
      }
      if (Object.keys(tally).length > 0) logger.info({ tally }, 'reconciliation');
      return tally;
    },

    /**
     * submit() without making the client wait for the gateway. Errors are logged, never thrown:
     * a payment left 'initiated' is found by reconciliation.
     */
    submitInBackground(paymentId: string): void {
      const task = service
        .submit(paymentId)
        .catch((err: unknown) => {
          logger.error({ err, paymentId }, 'charge submission failed; payment stays initiated');
        })
        .finally(() => inFlight.delete(task));
      inFlight.add(task);
    },

    /** Waits for background submissions (graceful shutdown, and tests). */
    async drain(): Promise<void> {
      while (inFlight.size > 0) await Promise.all(inFlight);
    },
  };
  return service;
}

/** A transition that must succeed because an earlier guard in the same transaction did. */
async function mustChange(change: Promise<boolean>, what: string): Promise<void> {
  if (!(await change)) throw new Error(`invariant violated: ${what} was not in the expected state`);
}

export type PaymentsService = ReturnType<typeof createPaymentsService>;
