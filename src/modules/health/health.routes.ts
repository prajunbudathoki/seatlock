import { Router } from 'express';
import type { Database } from '../../db/client.js';

/**
 * GET /health: is this instance able to serve traffic?
 *
 * It checks the database because without it the API cannot do anything useful: a load balancer
 * or Docker healthcheck should stop sending traffic here (503) rather than let requests fail.
 * Not an RFC 9457 error on purpose: a 503 here is an expected, structured status report.
 */
export function healthRouter(db: Database): Router {
  const router = Router();

  router.get('/health', async (req, res) => {
    let database: 'ok' | 'unreachable' = 'ok';
    try {
      await db.pool.query('SELECT 1');
    } catch (err) {
      database = 'unreachable';
      req.log.warn({ err }, 'health check: database unreachable');
    }

    const healthy = database === 'ok';
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'unavailable',
      checks: { database },
    });
  });

  return router;
}
