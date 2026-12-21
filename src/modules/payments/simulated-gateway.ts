import { randomUUID } from 'node:crypto';
import type { Logger } from '../../lib/logger.js';
import type { ChargeResult, PaymentGateway, WebhookEvent, WebhookEventType } from './gateway.js';
import { SIGNATURE_HEADER, signWebhook } from './webhook-signature.js';

/**
 * A stand-in for an external payment gateway (FR-16, ADR-013). Behaviour is chosen by the payment
 * token, like a real gateway's test cards:
 *
 *   sim_ok       accepted; `charge.succeeded` webhook follows
 *   sim_decline  declined at once; `charge.failed` webhook follows too (real gateways send both)
 *   anything else: declined as 'invalid_token'
 *
 * Webhooks go to an outbox. Something must deliver them: the dispatcher (dev) or a test, which can
 * deliver them late, twice, out of order, or not at all.
 *
 * State lives in memory: restarting the process forgets every charge. Fine for a simulation; a
 * real gateway is durable. SeatLock only ever talks to it through PaymentGateway.
 */
export class SimulatedGateway implements PaymentGateway {
  private readonly charges = new Map<
    string,
    {
      id: string;
      paymentId: string;
      amountCents: number;
      status: 'pending' | 'succeeded' | 'failed' | 'refunded';
    }
  >();
  private readonly refunds = new Set<string>();
  private outbox: WebhookEvent[] = [];

  createCharge(request: Parameters<PaymentGateway['createCharge']>[0]): Promise<ChargeResult> {
    // Idempotent: the same key returns the same charge and never charges twice.
    const existing = this.charges.get(request.idempotencyKey);
    if (existing) return Promise.resolve(this.resultOf(existing));

    const charge = {
      id: `ch_${randomUUID()}`,
      paymentId: request.idempotencyKey,
      amountCents: request.amountCents,
      status: request.paymentToken === 'sim_ok' ? ('succeeded' as const) : ('failed' as const),
    };
    this.charges.set(request.idempotencyKey, charge);
    this.emit(charge.status === 'succeeded' ? 'charge.succeeded' : 'charge.failed', charge);
    // The caller hears "pending" for an accepted charge: the outcome is the webhook's to tell.
    return Promise.resolve(
      charge.status === 'succeeded'
        ? { chargeId: charge.id, status: 'pending' }
        : {
            chargeId: charge.id,
            status: 'failed',
            declineCode: this.declineCode(request.paymentToken),
          },
    );
  }

  refund({
    chargeId,
    idempotencyKey,
  }: {
    chargeId: string;
    idempotencyKey: string;
  }): Promise<void> {
    if (this.refunds.has(idempotencyKey)) return Promise.resolve();
    const charge = [...this.charges.values()].find((c) => c.id === chargeId);
    if (charge?.status !== 'succeeded') {
      return Promise.reject(new Error(`cannot refund charge ${chargeId}: not succeeded`));
    }
    this.refunds.add(idempotencyKey);
    charge.status = 'refunded';
    this.emit('charge.refunded', charge);
    return Promise.resolve();
  }

  /** Takes every queued webhook event, oldest first. */
  takeOutbox(): WebhookEvent[] {
    const events = this.outbox;
    this.outbox = [];
    return events;
  }

  /** Puts undelivered events back at the front of the queue (a failed delivery is retried). */
  requeue(events: WebhookEvent[]): void {
    this.outbox.unshift(...events);
  }

  /** Payments the gateway holds money for (charged, not refunded): its view of "money taken". */
  capturedPaymentIds(): string[] {
    return [...this.charges.values()]
      .filter((c) => c.status === 'succeeded')
      .map((c) => c.paymentId);
  }

  private resultOf(charge: { id: string; status: string }): ChargeResult {
    return charge.status === 'failed'
      ? { chargeId: charge.id, status: 'failed', declineCode: 'card_declined' }
      : { chargeId: charge.id, status: 'pending' };
  }

  private declineCode(token: string): string {
    return token === 'sim_decline' ? 'card_declined' : 'invalid_token';
  }

  private emit(
    type: WebhookEventType,
    charge: { id: string; paymentId: string; amountCents: number },
  ): void {
    this.outbox.push({
      id: `evt_${randomUUID()}`,
      type,
      created: Math.floor(Date.now() / 1000),
      data: { chargeId: charge.id, paymentId: charge.paymentId, amountCents: charge.amountCents },
    });
  }
}

/** Serialises and signs an event exactly as the gateway sends it. */
export function signedWebhook(
  event: WebhookEvent,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { body: string; headers: Record<string, string> } {
  const body = JSON.stringify(event);
  return {
    body,
    headers: {
      'Content-Type': 'application/json',
      [SIGNATURE_HEADER]: signWebhook(secret, body, nowSeconds),
    },
  };
}

/**
 * Delivers the simulated gateway's webhooks over real HTTP to our own endpoint (dev and Docker),
 * so signature checking and the whole webhook path run exactly as they would for a real gateway.
 * Failed deliveries go back in the queue, like a real gateway's retries.
 */
export function startWebhookDispatcher(deps: {
  gateway: SimulatedGateway;
  url: string;
  secret: string;
  intervalMs: number;
  logger: Logger;
}): { stop(): Promise<void> } {
  const { gateway, url, secret, intervalMs, logger } = deps;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let inFlight: Promise<void> | undefined;

  const deliver = async () => {
    const retry: WebhookEvent[] = [];
    for (const event of gateway.takeOutbox()) {
      const { body, headers } = signedWebhook(event, secret);
      try {
        const res = await fetch(url, { method: 'POST', body, headers });
        if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
      } catch (err) {
        logger.warn({ err, eventId: event.id }, 'webhook delivery failed, will retry');
        retry.push(event);
      }
    }
    if (retry.length > 0) gateway.requeue(retry);
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      inFlight = deliver().finally(() => {
        inFlight = undefined;
        schedule();
      });
    }, intervalMs);
    timer.unref();
  };
  schedule();

  return {
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await inFlight;
    },
  };
}
