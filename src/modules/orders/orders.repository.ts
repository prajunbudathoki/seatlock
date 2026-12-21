import { and, asc, desc, eq, sql } from 'drizzle-orm';
import type { Database, Executor, Transaction } from '../../db/client.js';
import {
  eventSeats,
  holds,
  orderItems,
  orders,
  payments,
  type OrderStatus,
  type PaymentStatus,
} from '../../db/schema/index.js';

export interface OrderDetail {
  id: string;
  holdId: string;
  eventId: string;
  status: OrderStatus;
  totalCents: number;
  currency: 'USD';
  /** While the order awaits payment: when the payment window (and the seats' hold) ends. */
  paymentDueBy: Date | null;
  createdAt: Date;
  /** The order's payment (PRD §5.5). The client polls this order to learn the outcome. */
  payment: { id: string; status: PaymentStatus } | null;
  items: {
    eventSeatId: string;
    section: string;
    row: string;
    number: number;
    tierName: string;
    priceCents: number;
  }[];
}

export type OrderSummary = Omit<OrderDetail, 'items' | 'payment'> & { seatCount: number };

const orderColumns = {
  id: orders.id,
  holdId: orders.holdId,
  eventId: orders.eventId,
  status: orders.status,
  totalCents: orders.totalCents,
  createdAt: orders.createdAt,
  paymentDueBy: sql<Date | null>`CASE WHEN ${orders.status} = 'pending_payment'
    THEN ${holds.expiresAt} END`.mapWith(holds.expiresAt),
};

/** Who may read which orders (FR-15): the owner, or an admin (any order). */
export type OrderReader = { userId: string; isAdmin: boolean };

export function createOrdersRepository(db: Database) {
  return {
    /**
     * Turns a checked-out hold into an order in ONE statement: the items are the hold's seats with
     * their tier's name and price copied in (a snapshot), and the total is their sum. The order's
     * user and event come from the hold row itself, so they cannot disagree with it (and the
     * composite foreign keys would reject it if they did).
     */
    async insertFromHold(tx: Transaction, holdId: string): Promise<string> {
      const { rows } = await tx.execute<{ order_id: string }>(sql`
        WITH items AS (
          SELECT hs.hold_id, hs.event_seat_id, pt.name AS tier_name, pt.price_cents
            FROM hold_seats hs
            JOIN event_seats s ON s.id = hs.event_seat_id
            JOIN price_tiers pt ON pt.id = s.price_tier_id
           WHERE hs.hold_id = ${holdId}
        ), new_order AS (
          INSERT INTO orders (user_id, event_id, hold_id, total_cents)
          SELECT h.user_id, h.event_id, h.id, (SELECT coalesce(sum(price_cents), 0) FROM items)
            FROM holds h
           WHERE h.id = ${holdId}
          RETURNING id
        )
        INSERT INTO order_items (order_id, hold_id, event_seat_id, tier_name, price_cents)
        SELECT new_order.id, items.hold_id, items.event_seat_id, items.tier_name, items.price_cents
          FROM new_order CROSS JOIN items
        RETURNING order_id`);
      const orderId = rows[0]?.order_id;
      if (!orderId) throw new Error(`hold ${holdId} produced no order items`);
      return orderId;
    },

    async totalOf(tx: Transaction, orderId: string): Promise<number> {
      const [order] = await tx
        .select({ totalCents: orders.totalCents })
        .from(orders)
        .where(eq(orders.id, orderId));
      if (!order) throw new Error(`order ${orderId} not found`);
      return order.totalCents;
    },

    async findIdByHold(holdId: string, exec: Executor = db.orm): Promise<string | undefined> {
      const [order] = await exec
        .select({ id: orders.id })
        .from(orders)
        .where(eq(orders.holdId, holdId));
      return order?.id;
    },

    /** Ownership in the query (ADR-009): someone else's order is "not found", unless admin. */
    async find(
      orderId: string,
      reader: OrderReader,
      exec: Executor = db.orm,
    ): Promise<OrderDetail | undefined> {
      const [order] = await exec
        .select({ ...orderColumns, paymentId: payments.id, paymentStatus: payments.status })
        .from(orders)
        .innerJoin(holds, eq(holds.id, orders.holdId))
        .leftJoin(payments, eq(payments.orderId, orders.id))
        .where(
          reader.isAdmin
            ? eq(orders.id, orderId)
            : and(eq(orders.id, orderId), eq(orders.userId, reader.userId)),
        );
      if (!order) return undefined;

      const items = await exec
        .select({
          eventSeatId: orderItems.eventSeatId,
          section: eventSeats.section,
          row: eventSeats.row,
          number: eventSeats.number,
          tierName: orderItems.tierName,
          priceCents: orderItems.priceCents,
        })
        .from(orderItems)
        .innerJoin(eventSeats, eq(eventSeats.id, orderItems.eventSeatId))
        .where(eq(orderItems.orderId, orderId))
        .orderBy(asc(eventSeats.position));

      const { paymentId, paymentStatus, ...rest } = order;
      return {
        ...rest,
        currency: 'USD',
        payment: paymentId && paymentStatus ? { id: paymentId, status: paymentStatus } : null,
        items,
      };
    },

    /** The caller's orders, newest first. Capped; pagination comes when someone needs it. */
    async listOwned(userId: string, limit: number): Promise<OrderSummary[]> {
      const rows = await db.orm
        .select({
          ...orderColumns,
          seatCount: sql<number>`(SELECT count(*)::int FROM ${orderItems}
            WHERE ${orderItems.orderId} = ${orders.id})`,
        })
        .from(orders)
        .innerJoin(holds, eq(holds.id, orders.holdId))
        .where(eq(orders.userId, userId))
        .orderBy(desc(orders.createdAt), desc(orders.id))
        .limit(limit);
      return rows.map((r) => ({ ...r, currency: 'USD' as const }));
    },
  };
}

export type OrdersRepository = ReturnType<typeof createOrdersRepository>;
