import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../../http/middleware/authenticate.js';
import type { TokenService } from '../auth/tokens.js';
import { UNRESOLVED_STATUSES, type PaymentsRepository } from '../payments/payments.repository.js';

/**
 * `status` may name one unresolved status; without it, all three. `limit` caps the list: this is
 * an operator's to-do list, not a report, and an unbounded query is a foot-gun under an incident.
 */
const unresolvedQuery = z.strictObject({
  status: z.enum(UNRESOLVED_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

/**
 * Admin views (PRD §3, decided in Phase 9): only what an operator needs to act on. ADR-014 leaves
 * payments the reconciler cannot settle (`unknown` for a long time, refunds that keep failing,
 * anomalies) for a human; this is where that human finds them.
 */
export function adminRouter(deps: { tokens: TokenService; payments: PaymentsRepository }): Router {
  const router = Router();
  router.use('/admin', authenticate(deps.tokens), requireRole('admin'));

  router.get('/admin/payments', async (req, res) => {
    const { status, limit } = unresolvedQuery.parse(req.query);
    const items = await deps.payments.listUnresolvedForAdmin({
      statuses: status ? [status] : UNRESOLVED_STATUSES,
      limit,
    });
    res.json({ items });
  });

  return router;
}
