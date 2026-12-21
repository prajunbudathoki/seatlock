/**
 * What SeatLock needs from a payment gateway (ADR-013). The simulated gateway implements it today;
 * a real adapter would implement the same interface.
 *
 * Every call carries an idempotency key. Calling twice with the same key must not charge (or
 * refund) twice: that is what makes retrying after a timeout safe.
 */
export interface PaymentGateway {
  createCharge(request: {
    /** Our payment id: the same key for every attempt at this payment. */
    idempotencyKey: string;
    /** Metadata the gateway echoes back in webhooks (real gateways have the same feature). */
    paymentId: string;
    amountCents: number;
    currency: 'USD';
    paymentToken: string;
  }): Promise<ChargeResult>;

  refund(request: { chargeId: string; idempotencyKey: string }): Promise<void>;

  /** What the gateway knows about the charge made with this idempotency key (reconciliation). */
  getCharge(idempotencyKey: string): Promise<GatewayCharge | undefined>;
}

/** The gateway's own record of a charge: the truth reconciliation asks for (FR-21). */
export interface GatewayCharge {
  chargeId: string;
  status: 'pending' | 'succeeded' | 'failed' | 'refunded';
}

/**
 * The gateway's immediate answer. `pending` means "accepted, the outcome follows by webhook";
 * a decline may be immediate.
 */
export type ChargeResult =
  | { chargeId: string; status: 'pending' }
  | {
      chargeId: string;
      status: 'failed';
      declineCode: string;
    };

/** Webhook events the gateway sends (FR-17). */
export const webhookEventTypes = ['charge.succeeded', 'charge.failed', 'charge.refunded'] as const;
export type WebhookEventType = (typeof webhookEventTypes)[number];

export interface WebhookEvent {
  /** The gateway's event id: the unit of webhook deduplication. */
  id: string;
  type: WebhookEventType;
  /** Unix seconds. */
  created: number;
  data: {
    chargeId: string;
    /** The idempotency key we sent: our payment id. */
    paymentId: string;
    amountCents: number;
  };
}
