import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireAuth } from '../../http/middleware/authenticate.js';
import { parseIdParam } from '../../http/params.js';
import type { TokenService } from '../auth/tokens.js';
import { parseIdempotencyKey, requestFingerprint, sendResult } from '../idempotency/idempotency.js';
import type { OrdersService } from './orders.service.js';

/** Checkout takes no options yet. Reject unknown fields rather than silently ignoring them. */
const checkoutBody = z.strictObject({});

export function ordersRouter(deps: { tokens: TokenService; orders: OrdersService }): Router {
  const router = Router();

  router.post('/holds/:id/checkout', authenticate(deps.tokens), async (req, res) => {
    const { userId } = requireAuth(req);
    const holdId = parseIdParam(req.params.id, 'Hold');
    // Required (FR-14): checkout is the step that leads to money moving.
    const key = parseIdempotencyKey(req.get('Idempotency-Key'), { required: true });
    const body = checkoutBody.parse(req.body ?? {});
    const fingerprint = requestFingerprint(req.method, `${req.baseUrl}${req.path}`, body);
    sendResult(res, await deps.orders.checkout(userId, holdId, { userId, key, fingerprint }));
  });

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
