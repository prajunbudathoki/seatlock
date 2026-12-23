import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../../http/middleware/authenticate.js';
import type { RateLimits } from '../../http/middleware/rate-limit.js';
import { parseIdParam } from '../../http/params.js';
import type { TokenService } from '../auth/tokens.js';
import { parseIdempotencyKey, requestFingerprint, sendResult } from '../idempotency/idempotency.js';
import type { OrdersService } from './orders.service.js';

/**
 * A payment token from the gateway's client-side SDK (simulated: `sim_ok`, `sim_decline`). Never
 * card data (NFR-5). Unknown fields are rejected rather than silently ignored.
 */
const checkoutBody = z.strictObject({ paymentToken: z.string().min(1).max(200) });

export function ordersRouter(deps: {
  tokens: TokenService;
  orders: OrdersService;
  limits: RateLimits;
}): Router {
  const router = Router();

  router.post(
    '/holds/:id/checkout',
    authenticate(deps.tokens),
    ...deps.limits.checkout,
    async (req, res) => {
      const { userId } = requireAuth(req);
      const holdId = parseIdParam(req.params.id, 'Hold');
      // Required (FR-14): checkout is the step that leads to money moving.
      const key = parseIdempotencyKey(req.get('Idempotency-Key'), { required: true });
      const body = checkoutBody.parse(req.body ?? {});
      const fingerprint = requestFingerprint(req.method, `${req.baseUrl}${req.path}`, body);
      sendResult(
        res,
        await deps.orders.checkout(userId, holdId, body.paymentToken, { userId, key, fingerprint }),
      );
    },
  );

  router.get('/orders', authenticate(deps.tokens), async (req, res) => {
    const { userId } = requireAuth(req);
    res.json({ orders: await deps.orders.listOwned(userId) });
  });

  router.get('/orders/:id', authenticate(deps.tokens), async (req, res) => {
    const { userId, role } = requireAuth(req);
    const orderId = parseIdParam(req.params.id, 'Order');
    res.json({ order: await deps.orders.get(orderId, { userId, isAdmin: role === 'admin' }) });
  });

  return router;
}
