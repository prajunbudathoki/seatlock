import type { Database, Transaction } from '../../db/client.js';
import type { Logger } from '../../lib/logger.js';
import type { HoldsRepository } from '../holds/holds.repository.js';
import { runInTransaction } from '../idempotency/idempotency.js';
import type { PaymentGateway } from './gateway.js';
import type { PaymentContext, PaymentsRepository } from './payments.repository.js';

/** What the gateway told us about a payment, by webhook or by its direct answer. */
export type PaymentOutcome =
  | { kind: 'succeeded'; chargeId: string }
  | { kind: 'failed'; chargeId: string }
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
  logger: Logger;
}) {
  const { db, payments, holds, gateway, logger } = deps;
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
  async function failed(tx: Transaction, p: PaymentContext, chargeId: string): Promise<Decision> {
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
      payments.transitionPayment(tx, p.id, [...UNRESOLVED], 'failed', chargeId),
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

  const service = {
    /**
     * The ONE place a payment's outcome changes state, whoever reports it: a webhook, the
     * gateway's direct answer, or (PR 7b) reconciliation. Every step is a guarded transition, so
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
        { logger, keyTtlSeconds: 0 },
        async (tx) => {
          const p = await payments.find(paymentId, tx);
          if (!p) return { status: 200, body: { result: 'unknown-payment' as const } };
          if (event && !(await payments.recordEvent(tx, { ...event, paymentId }))) {
            return { status: 200, body: { result: 'duplicate' as const } };
          }
          if (p.gatewayChargeId && p.gatewayChargeId !== outcome.chargeId) {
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
      // After commit, never inside the transaction (ADR-005). If this fails the payment stays
      // refund_pending, and retrying with the same key is safe (PR 7b reconciliation does).
      if (body.refund) await service.requestRefund(paymentId, body.refund.chargeId);
      return body.result;
    },

    async requestRefund(paymentId: string, chargeId: string): Promise<void> {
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
      if (p?.status !== 'initiated') return;
      const result = await gateway.createCharge({
        idempotencyKey: p.id,
        amountCents: p.amountCents,
        currency: 'USD',
        paymentToken: p.paymentToken,
      });
      if (result.status === 'failed') {
        logger.info({ paymentId, declineCode: result.declineCode }, 'charge declined');
        await service.applyOutcome(paymentId, { kind: 'failed', chargeId: result.chargeId });
      } else {
        await payments.setChargeId(paymentId, result.chargeId);
      }
    },

    /**
     * submit() without making the client wait for the gateway. Errors are logged, never thrown:
     * a payment left 'initiated' is found by reconciliation (PR 7b).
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
