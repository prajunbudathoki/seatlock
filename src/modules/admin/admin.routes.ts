import { Router } from 'express';
import { authenticate, requireRole } from '../../http/middleware/authenticate.js';
import type { TokenService } from '../auth/tokens.js';
import { UNRESOLVED_STATUSES, type PaymentsRepository } from '../payments/payments.repository.js';
import { unresolvedPaymentsQuery } from './admin.schemas.js';

/**
 * Admin views (PRD §3, decided in Phase 9): only what an operator needs to act on. ADR-014 leaves
 * payments the reconciler cannot settle (`unknown` for a long time, refunds that keep failing,
 * anomalies) for a human; this is where that human finds them.
 */
export function adminRouter(deps: { tokens: TokenService; payments: PaymentsRepository }): Router {
  const router = Router();
  router.use('/admin', authenticate(deps.tokens), requireRole('admin'));

  router.get('/admin/payments', async (req, res) => {
    const { status, limit } = unresolvedPaymentsQuery.parse(req.query);
    const items = await deps.payments.listUnresolvedForAdmin({
      statuses: status ? [status] : UNRESOLVED_STATUSES,
      limit,
    });
    res.json({ items });
  });

  return router;
}
