import { Router } from 'express';
import type { RateLimits } from '../../http/middleware/rate-limit.js';
import { parseIdParam } from '../../http/params.js';
import { createRaceBodySchema } from './demo.schemas.js';
import type { DemoService } from './demo.service.js';

/**
 * Mounted only when DEMO_ENABLED (ADR-018). No sign-in: the demo makes its own accounts. Every
 * route is rate-limited per IP, and races only run on events the demo created.
 */
export function demoRouter(deps: {
  demo: DemoService;
  limits: RateLimits;
  maxSeatsPerHold: number;
}): Router {
  const router = Router();
  const raceBody = createRaceBodySchema(deps.maxSeatsPerHold);

  router.post('/demo/events', ...deps.limits.demo, async (_req, res) => {
    res.status(201).json({ event: await deps.demo.createEvent() });
  });

  router.post('/demo/events/:id/race', ...deps.limits.demo, async (req, res) => {
    const eventId = parseIdParam(req.params.id, 'Demo event');
    const { seatIds, contenders } = raceBody.parse(req.body);
    res.json({ race: await deps.demo.race(eventId, seatIds, contenders) });
  });

  return router;
}
