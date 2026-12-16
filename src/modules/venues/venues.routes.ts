import { Router } from 'express';
import { authenticate, requireAuth, requireRole } from '../../http/middleware/authenticate.js';
import { notFound, parseIdParam } from '../../http/params.js';
import type { TokenService } from '../auth/tokens.js';
import { expandLayout } from './layout.js';
import { createVenueBody } from './venues.schemas.js';
import type { VenuesRepository } from './venues.repository.js';

/** Venues are private to the organizer who created them. */
export function venuesRouter(deps: { tokens: TokenService; venues: VenuesRepository }): Router {
  const router = Router();
  router.use('/venues', authenticate(deps.tokens), requireRole('organizer'));

  router.post('/venues', async (req, res) => {
    const { userId } = requireAuth(req);
    const body = createVenueBody.parse(req.body);
    const venue = await deps.venues.create(userId, body.name, expandLayout(body.sections));
    res.status(201).json({ venue });
  });

  router.get('/venues', async (req, res) => {
    const { userId } = requireAuth(req);
    res.json({ items: await deps.venues.listOwned(userId) });
  });

  router.get('/venues/:id', async (req, res) => {
    const { userId } = requireAuth(req);
    const venue = await deps.venues.findOwned(userId, parseIdParam(req.params.id, 'Venue'));
    if (!venue) throw notFound('Venue');
    res.json({ venue });
  });

  return router;
}
