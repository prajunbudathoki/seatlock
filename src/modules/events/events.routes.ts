import { Router } from 'express';
import {
  authenticate,
  optionalAuthenticate,
  requireAuth,
  requireRole,
} from '../../http/middleware/authenticate.js';
import { parseIdParam } from '../../http/params.js';
import type { TokenService } from '../auth/tokens.js';
import { createEventBody, listEventsQuery, updateEventBody } from './events.schemas.js';
import type { EventsService } from './events.service.js';

export function eventsRouter(deps: { tokens: TokenService; events: EventsService }): Router {
  const router = Router();
  const organizerOnly = [authenticate(deps.tokens), requireRole('organizer')];

  // ── Organizer: manage own events ────────────────────────────────────────────
  router.post('/events', ...organizerOnly, async (req, res) => {
    const { userId } = requireAuth(req);
    const event = await deps.events.create(userId, createEventBody.parse(req.body));
    res.status(201).json({ event });
  });

  router.patch('/events/:id', ...organizerOnly, async (req, res) => {
    const { userId } = requireAuth(req);
    const eventId = parseIdParam(req.params.id, 'Event');
    const event = await deps.events.update(userId, eventId, updateEventBody.parse(req.body));
    res.json({ event });
  });

  router.post('/events/:id/publish', ...organizerOnly, async (req, res) => {
    const { userId } = requireAuth(req);
    const event = await deps.events.publish(userId, parseIdParam(req.params.id, 'Event'));
    res.json({ event });
  });

  router.get('/me/events', ...organizerOnly, async (req, res) => {
    const { userId } = requireAuth(req);
    res.json({ items: await deps.events.listOwned(userId) });
  });

  // ── Public: browse published events (an organizer also sees their own drafts) ─
  router.get('/events', async (req, res) => {
    const { limit, cursor } = listEventsQuery.parse(req.query);
    res.json(await deps.events.listPublished(limit, cursor));
  });

  router.get('/events/:id', optionalAuthenticate(deps.tokens), async (req, res) => {
    const eventId = parseIdParam(req.params.id, 'Event');
    res.json({ event: await deps.events.get(eventId, req.auth?.userId) });
  });

  router.get('/events/:id/seats', optionalAuthenticate(deps.tokens), async (req, res) => {
    const eventId = parseIdParam(req.params.id, 'Event');
    res.type('application/json').send(await deps.events.seatMapBody(eventId, req.auth?.userId));
  });

  return router;
}
