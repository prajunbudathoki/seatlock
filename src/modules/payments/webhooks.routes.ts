import express, { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../http/errors.js';
import type { Logger } from '../../lib/logger.js';
import { webhookEventTypes } from './gateway.js';
import type { PaymentOutcome, PaymentsService } from './payments.service.js';
import { SIGNATURE_HEADER, verifyWebhook } from './webhook-signature.js';

/** The (simulated) gateway's webhook body. Exported for the OpenAPI document. */
export const webhookEventBody = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(webhookEventTypes),
  created: z.number().int(),
  data: z.object({
    chargeId: z.string().min(1).max(200),
    paymentId: z.uuid(),
    amountCents: z.number().int(),
  }),
});

const KIND = {
  'charge.succeeded': 'succeeded',
  'charge.failed': 'failed',
  'charge.refunded': 'refunded',
} as const satisfies Record<z.infer<typeof webhookEventBody>['type'], PaymentOutcome['kind']>;

/**
 * POST /v1/webhooks/payments (FR-17). Must be mounted BEFORE express.json(): the signature covers
 * the raw bytes, so this route reads the body itself.
 *
 * Answers: 400 for anything not provably from the gateway; 200 once the event is applied, ignored
 * (stale), or recognised as a duplicate; 5xx only for transient failures, so the gateway retries.
 */
export function webhooksRouter(deps: {
  payments: PaymentsService;
  secret: string;
  toleranceSeconds: number;
  logger: Logger;
}): Router {
  const router = Router();

  router.post(
    '/webhooks/payments',
    express.raw({ type: 'application/json', limit: '100kb' }),
    async (req, res) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const check = verifyWebhook(deps.secret, req.get(SIGNATURE_HEADER), raw, {
        nowSeconds: Math.floor(Date.now() / 1000),
        toleranceSeconds: deps.toleranceSeconds,
      });
      if (check !== 'valid') {
        deps.logger.warn({ reason: check }, 'rejected webhook');
        // The same answer whatever was wrong: no hints for someone probing the endpoint.
        throw new AppError(400, 'Invalid webhook signature', {
          type: '/problems/invalid-webhook-signature',
        });
      }

      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new AppError(400, 'Malformed webhook body');
      }
      const event = webhookEventBody.parse(json);
      const result = await deps.payments.applyOutcome(
        event.data.paymentId,
        { kind: KIND[event.type], chargeId: event.data.chargeId },
        { id: event.id, type: event.type },
      );
      res.json({ received: true, result });
    },
  );

  return router;
}
