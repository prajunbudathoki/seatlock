import { and, eq, inArray, sql } from 'drizzle-orm';
import type { Database, Executor, Transaction } from '../../db/client.js';
import {
  holds,
  orders,
  paymentEvents,
  payments,
  type HoldStatus,
  type OrderStatus,
  type PaymentStatus,
} from '../../db/schema/index.js';

export interface PaymentContext {
  id: string;
  status: PaymentStatus;
  amountCents: number;
  paymentToken: string;
  gatewayChargeId: string | null;
  orderId: string;
  holdId: string;
}

export interface LockedSeat {
  id: string;
  status: 'available' | 'held' | 'sold';
  holdId: string | null;
  /** By this transaction's now(): not sold, and not held by a hold that is still valid. */
  effectivelyAvailable: boolean;
}

/** A payment reconciliation has claimed (leased) and must resolve. */
export interface DuePayment {
  id: string;
  status: 'initiated' | 'unknown' | 'refund_pending';
  attempts: number;
  /** Whether the hold's payment window is still open (a fresh charge may still be started). */
  windowOpen: boolean;
}

/** A payment that has no final outcome yet, with what an operator needs to look into it. */
export interface UnresolvedPayment {
  id: string;
  orderId: string;
  userId: string;
  orderStatus: OrderStatus;
  status: PaymentStatus;
  amountCents: number;
  currency: string;
  gatewayChargeId: string | null;
  reconcileAttempts: number;
  nextReconcileAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export const UNRESOLVED_STATUSES = ['initiated', 'unknown', 'refund_pending'] as const;
export type UnresolvedStatus = (typeof UNRESOLVED_STATUSES)[number];

export function createPaymentsRepository(
  db: Database,
  config: { reconcileAfterSeconds: number; maxBackoffSeconds: number },
) {
  return {
    async insert(
      tx: Transaction,
      {
        orderId,
        amountCents,
        paymentToken,
      }: { orderId: string; amountCents: number; paymentToken: string },
    ): Promise<string> {
      const [payment] = await tx
        .insert(payments)
        .values({
          orderId,
          amountCents,
          paymentToken,
          // The normal path (direct answer, webhook) gets the first chance (ADR-014).
          nextReconcileAt: sql`now() + make_interval(secs => ${config.reconcileAfterSeconds})`,
        })
        .returning({ id: payments.id });
      if (!payment) throw new Error('INSERT ... RETURNING returned no row');
      return payment.id;
    },

    async find(paymentId: string, exec: Executor = db.orm): Promise<PaymentContext | undefined> {
      const [payment] = await exec
        .select({
          id: payments.id,
          status: payments.status,
          amountCents: payments.amountCents,
          paymentToken: payments.paymentToken,
          gatewayChargeId: payments.gatewayChargeId,
          orderId: payments.orderId,
          holdId: orders.holdId,
        })
        .from(payments)
        .innerJoin(orders, eq(orders.id, payments.orderId))
        .where(eq(payments.id, paymentId));
      return payment;
    },

    /**
     * Remembers a webhook event, or reports that it was already processed. Runs in the same
     * transaction as the event's effects: if they roll back, so does this row, and the gateway's
     * redelivery is processed normally. A concurrent duplicate waits on the primary key until the
     * first commits, then conflicts.
     */
    async recordEvent(
      tx: Transaction,
      event: { id: string; paymentId: string; type: string },
    ): Promise<boolean> {
      const inserted = await tx
        .insert(paymentEvents)
        .values({
          gatewayEventId: event.id,
          paymentId: event.paymentId,
          type: event.type,
          outcome: 'pending',
        })
        .onConflictDoNothing()
        .returning({ id: paymentEvents.gatewayEventId });
      return inserted.length > 0;
    },

    async setEventOutcome(tx: Transaction, eventId: string, outcome: string): Promise<void> {
      await tx
        .update(paymentEvents)
        .set({ outcome })
        .where(eq(paymentEvents.gatewayEventId, eventId));
    },

    /**
     * Locks the order's seats in id order (ADR-011: seats first) and returns their LATEST committed
     * state, read under the lock: what FR-18's confirmation rule is decided on.
     */
    async lockSeatsOfOrder(tx: Transaction, orderId: string): Promise<LockedSeat[]> {
      const { rows } = await tx.execute<{
        id: string;
        status: LockedSeat['status'];
        hold_id: string | null;
        effectively_available: boolean;
      }>(sql`
        SELECT s.id, s.status, s.hold_id,
               (s.status = 'available' OR (s.status = 'held' AND s.held_until <= now()))
                 AS effectively_available
          FROM event_seats s
         WHERE s.id IN (SELECT event_seat_id FROM order_items WHERE order_id = ${orderId})
         ORDER BY s.id
           FOR UPDATE OF s`);
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        holdId: r.hold_id,
        effectivelyAvailable: r.effectively_available,
      }));
    },

    async countItems(tx: Transaction, orderId: string): Promise<number> {
      const { rows } = await tx.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM order_items WHERE order_id = ${orderId}`,
      );
      return rows[0]?.n ?? 0;
    },

    // Guarded transitions: each changes a row only if it is still in a state it may leave, and
    // reports whether it did. A webhook that arrives late or twice therefore changes nothing.

    async transitionHold(tx: Transaction, holdId: string, from: HoldStatus, to: HoldStatus) {
      const changed = await tx
        .update(holds)
        .set({ status: to })
        .where(and(eq(holds.id, holdId), eq(holds.status, from)))
        .returning({ id: holds.id });
      return changed.length > 0;
    },

    async transitionOrder(tx: Transaction, orderId: string, from: OrderStatus, to: OrderStatus) {
      const changed = await tx
        .update(orders)
        .set({ status: to })
        .where(and(eq(orders.id, orderId), eq(orders.status, from)))
        .returning({ id: orders.id });
      return changed.length > 0;
    },

    async transitionPayment(
      tx: Executor,
      paymentId: string,
      from: PaymentStatus[],
      to: PaymentStatus,
      gatewayChargeId?: string,
    ) {
      const changed = await tx
        .update(payments)
        .set({ status: to, ...(gatewayChargeId ? { gatewayChargeId } : {}) })
        .where(and(eq(payments.id, paymentId), inArray(payments.status, from)))
        .returning({ id: payments.id });
      return changed.length > 0;
    },

    /**
     * Leases a batch of unresolved payments that are due (ADR-014). A row lock cannot be held
     * across a call to the gateway (ADR-005), so instead of keeping the lock we move each
     * payment's next_reconcile_at forward, with exponential backoff, and commit. Other instances
     * then skip these payments until the lease runs out; SKIP LOCKED keeps two concurrent claims
     * from waiting on each other or taking the same rows.
     */
    async claimDue(batchSize: number): Promise<DuePayment[]> {
      const { rows } = await db.orm.execute<{
        id: string;
        status: DuePayment['status'];
        attempts: number;
        window_open: boolean | null;
      }>(sql`
        WITH due AS (
          SELECT id FROM payments
           WHERE status IN ('initiated', 'unknown', 'refund_pending') AND next_reconcile_at <= now()
           ORDER BY next_reconcile_at
           LIMIT ${batchSize}
           FOR UPDATE SKIP LOCKED
        )
        UPDATE payments p
           SET reconcile_attempts = p.reconcile_attempts + 1,
               next_reconcile_at = now() + make_interval(secs => least(
                 ${config.maxBackoffSeconds}::float8,
                 ${config.reconcileAfterSeconds}::float8 * power(2, p.reconcile_attempts)))
          FROM due
         WHERE p.id = due.id
        RETURNING p.id, p.status, p.reconcile_attempts AS attempts,
                  (SELECT h.expires_at > now() FROM orders o JOIN holds h ON h.id = o.hold_id
                    WHERE o.id = p.order_id) AS window_open`);
      return rows.map((r) => ({
        id: r.id,
        status: r.status,
        attempts: r.attempts,
        windowOpen: r.window_open ?? false,
      }));
    },

    /** Records the gateway's charge id the first time we learn it. */
    /**
     * ADMIN: payments still without a final outcome, across ALL users, oldest first (the most
     * overdue). An explicit admin method (ADR-009): the owner-scoped queries are not loosened.
     */
    async listUnresolvedForAdmin(opts: {
      statuses: readonly UnresolvedStatus[];
      limit: number;
    }): Promise<UnresolvedPayment[]> {
      return db.orm
        .select({
          id: payments.id,
          orderId: payments.orderId,
          userId: orders.userId,
          orderStatus: orders.status,
          status: payments.status,
          amountCents: payments.amountCents,
          currency: payments.currency,
          gatewayChargeId: payments.gatewayChargeId,
          reconcileAttempts: payments.reconcileAttempts,
          nextReconcileAt: payments.nextReconcileAt,
          createdAt: payments.createdAt,
          updatedAt: payments.updatedAt,
        })
        .from(payments)
        .innerJoin(orders, eq(orders.id, payments.orderId))
        .where(inArray(payments.status, [...opts.statuses]))
        .orderBy(payments.createdAt, payments.id)
        .limit(opts.limit);
    },

    async setChargeId(paymentId: string, chargeId: string): Promise<void> {
      await db.orm
        .update(payments)
        .set({ gatewayChargeId: chargeId })
        .where(and(eq(payments.id, paymentId), sql`${payments.gatewayChargeId} IS NULL`));
    },

    /** The order's seats become sold, and each gets a booking: the final record of ownership. */
    async sellSeats(tx: Transaction, orderId: string): Promise<number> {
      const { rows } = await tx.execute<{ id: string }>(sql`
        WITH sold AS (
          UPDATE event_seats s SET status = 'sold', hold_id = NULL, held_until = NULL
            FROM order_items i
           WHERE i.order_id = ${orderId} AND s.id = i.event_seat_id
          RETURNING s.id, s.event_id
        )
        INSERT INTO bookings (order_id, event_seat_id, user_id, event_id)
        SELECT ${orderId}, sold.id, o.user_id, sold.event_id
          FROM sold CROSS JOIN orders o
         WHERE o.id = ${orderId}
        RETURNING id`);
      return rows.length;
    },
  };
}

export type PaymentsRepository = ReturnType<typeof createPaymentsRepository>;
