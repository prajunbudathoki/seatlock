import { randomUUID } from 'node:crypto';
import type { Logger } from '../../lib/logger.js';
import { startPeriodic, type PeriodicTask } from '../../lib/periodic.js';
import type {
  ChargeResult,
  GatewayCharge,
  PaymentGateway,
  WebhookEvent,
  WebhookEventType,
} from './gateway.js';
import { SIGNATURE_HEADER, signWebhook } from './webhook-signature.js';

/** How the gateway behaves for a token, like a real gateway's test cards (FR-16). */
interface Behaviour {
  outcome: 'succeeded' | 'failed';
  declineCode?: string;
  /** Answer only after `slowResponseMs`: longer than our timeout, so we see a timeout. */
  slowAnswer?: boolean;
  /** Whether a webhook is sent at all. */
  webhook: boolean;
}

const BEHAVIOURS: Record<string, Behaviour> = {
  sim_ok: { outcome: 'succeeded', webhook: true },
  sim_decline: { outcome: 'failed', declineCode: 'card_declined', webhook: true },
  // Charged, but the answer comes too late: we time out not knowing.
  sim_timeout: { outcome: 'succeeded', slowAnswer: true, webhook: true },
  sim_timeout_decline: {
    outcome: 'failed',
    declineCode: 'card_declined',
    slowAnswer: true,
    webhook: true,
  },
  // Charged and answered, but the webhook is lost: only reconciliation can learn the outcome.
  sim_no_webhook: { outcome: 'succeeded', webhook: false },
};
const INVALID_TOKEN: Behaviour = { outcome: 'failed', declineCode: 'invalid_token', webhook: true };

interface Charge {
  id: string;
  paymentId: string;
  amountCents: number;
  status: 'succeeded' | 'failed' | 'refunded';
  declineCode?: string;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/**
 * A stand-in for an external payment gateway (FR-16, ADR-013, ADR-014). Behaviour is chosen by
 * the payment token (see BEHAVIOURS); anything unknown is declined as 'invalid_token'.
 *
 * Tests can also make it misbehave, the ways a network and a remote system can:
 *   dropRequests    every call fails before reaching it (outage): nothing is recorded
 *   arrivalDelayMs  a charge request reaches it this late (after we may have given up)
 *   failRefunds     refund requests fail
 *
 * Webhooks go to an outbox. Something must deliver them: the dispatcher (dev) or a test, which can
 * deliver them late, twice, out of order, or not at all.
 *
 * State lives in memory: restarting the process forgets every charge. Fine for a simulation; a
 * real gateway is durable. SeatLock only ever talks to it through PaymentGateway.
 */
export class SimulatedGateway implements PaymentGateway {
  dropRequests = false;
  arrivalDelayMs = 0;
  failRefunds = false;
  /** How many times each method was called (the reconciliation lease experiment counts them). */
  readonly calls = { createCharge: 0, getCharge: 0, refund: 0 };

  private readonly slowResponseMs: number;
  private charges = new Map<string, Charge>();
  private refunds = new Set<string>();
  private outbox: WebhookEvent[] = [];

  constructor(options: { slowResponseMs?: number } = {}) {
    this.slowResponseMs = options.slowResponseMs ?? 30_000;
  }

  async createCharge(
    request: Parameters<PaymentGateway['createCharge']>[0],
  ): Promise<ChargeResult> {
    this.calls.createCharge += 1;
    if (this.dropRequests) throw new Error('connect ECONNREFUSED (simulated gateway outage)');
    if (this.arrivalDelayMs > 0) await sleep(this.arrivalDelayMs);

    // Idempotent: the same key returns the same charge and never charges twice.
    const existing = this.charges.get(request.idempotencyKey);
    if (existing) return this.resultOf(existing);

    const behaviour = BEHAVIOURS[request.paymentToken] ?? INVALID_TOKEN;
    const charge: Charge = {
      id: `ch_${randomUUID()}`,
      paymentId: request.paymentId,
      amountCents: request.amountCents,
      status: behaviour.outcome,
      ...(behaviour.declineCode ? { declineCode: behaviour.declineCode } : {}),
    };
    this.charges.set(request.idempotencyKey, charge);
    if (behaviour.webhook) {
      this.emit(charge.status === 'succeeded' ? 'charge.succeeded' : 'charge.failed', charge);
    }
    if (behaviour.slowAnswer) await sleep(this.slowResponseMs);
    return this.resultOf(charge);
  }

  async getCharge(idempotencyKey: string): Promise<GatewayCharge | undefined> {
    this.calls.getCharge += 1;
    if (this.dropRequests) throw new Error('connect ECONNREFUSED (simulated gateway outage)');
    await Promise.resolve();
    const charge = this.charges.get(idempotencyKey);
    return charge && { chargeId: charge.id, status: charge.status };
  }

  async refund({ chargeId, idempotencyKey }: { chargeId: string; idempotencyKey: string }) {
    this.calls.refund += 1;
    if (this.dropRequests || this.failRefunds) {
      throw new Error('refund failed (simulated gateway fault)');
    }
    await Promise.resolve();
    if (this.refunds.has(idempotencyKey)) return;
    const charge = [...this.charges.values()].find((c) => c.id === chargeId);
    if (charge?.status !== 'succeeded') {
      throw new Error(`cannot refund charge ${chargeId}: not succeeded`);
    }
    this.refunds.add(idempotencyKey);
    charge.status = 'refunded';
    this.emit('charge.refunded', charge);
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

  /**
   * One entry per charge the gateway holds money for (charged, not refunded): its view of
   * "money taken". A payment charged twice appears twice.
   */
  capturedPaymentIds(): string[] {
    return [...this.charges.values()]
      .filter((c) => c.status === 'succeeded')
      .map((c) => c.paymentId);
  }

  /** Forgets everything (tests share one gateway across a file). */
  reset(): void {
    this.charges = new Map();
    this.refunds = new Set();
    this.outbox = [];
    this.dropRequests = false;
    this.arrivalDelayMs = 0;
    this.failRefunds = false;
    this.calls.createCharge = this.calls.getCharge = this.calls.refund = 0;
  }

  private resultOf(charge: Charge): ChargeResult {
    // An accepted charge is "pending" to the caller: the outcome is the webhook's to tell.
    return charge.status === 'failed'
      ? {
          chargeId: charge.id,
          status: 'failed',
          declineCode: charge.declineCode ?? 'card_declined',
        }
      : { chargeId: charge.id, status: 'pending' };
  }

  private emit(type: WebhookEventType, charge: Charge): void {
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
}): PeriodicTask {
  const { gateway, url, secret, intervalMs, logger } = deps;
  return startPeriodic({
    name: 'webhook-dispatcher',
    intervalMs,
    logger,
    run: async () => {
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
    },
  });
}
