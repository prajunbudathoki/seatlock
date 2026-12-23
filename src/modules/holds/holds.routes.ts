import { Router } from 'express';
import { authenticate, requireAuth } from '../../http/middleware/authenticate.js';
import type { RateLimits } from '../../http/middleware/rate-limit.js';
import { parseIdParam } from '../../http/params.js';
import type { TokenService } from '../auth/tokens.js';
import { parseIdempotencyKey, requestFingerprint, sendResult } from '../idempotency/idempotency.js';
import { createHoldBodySchema } from './holds.schemas.js';
import type { HoldsService } from './holds.service.js';

export function holdsRouter(deps: {
  tokens: TokenService;
  holds: HoldsService;
  maxSeatsPerHold: number;
  limits: RateLimits;
}): Router {
  const router = Router();
  const createHoldBody = createHoldBodySchema(deps.maxSeatsPerHold);

  // Any signed-in user may hold seats (organizers can buy tickets too, PRD §3).
  router.post(
    '/events/:id/holds',
    authenticate(deps.tokens),
    ...deps.limits.createHold,
    async (req, res) => {
      const { userId } = requireAuth(req);
      const eventId = parseIdParam(req.params.id, 'Event');
      // Optional here (PRD §8): with it, a retried request gets the original hold back.
      const key = parseIdempotencyKey(req.get('Idempotency-Key'), { required: false });
      const body = createHoldBody.parse(req.body);
      const idempotency = key
        ? {
            userId,
            key,
            fingerprint: requestFingerprint(req.method, `${req.baseUrl}${req.path}`, body),
          }
        : undefined;
      sendResult(res, await deps.holds.create(userId, eventId, body.seatIds, idempotency));
    },
  );

  router.delete('/holds/:id', authenticate(deps.tokens), async (req, res) => {
    const { userId } = requireAuth(req);
    await deps.holds.release(userId, parseIdParam(req.params.id, 'Hold'));
    res.status(204).end();
  });

  router.get('/holds/:id', authenticate(deps.tokens), async (req, res) => {
    const { userId } = requireAuth(req);
    res.json({ hold: await deps.holds.get(userId, parseIdParam(req.params.id, 'Hold')) });
  });

  return router;
}
