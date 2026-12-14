import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppError } from '../../src/http/errors.js';
import { errorHandler } from '../../src/http/middleware/error-handler.js';
import { requestLogger } from '../../src/http/middleware/request-logger.js';
import { silentLogger } from '../helpers/app.js';

/** A tiny app with one route that throws whatever we give it, then the real error handler. */
function appThrowing(error: unknown) {
  const app = express();
  app.use(requestLogger(silentLogger));
  app.get('/boom', () => {
    throw error;
  });
  app.use(errorHandler);
  return app;
}

describe('errorHandler', () => {
  it('renders an AppError as RFC 9457 problem details, including extensions', async () => {
    const error = new AppError(409, 'Seat unavailable', {
      type: '/problems/seat-unavailable',
      detail: 'One or more seats are already held.',
      extensions: { unavailableSeatIds: ['a12'] },
    });

    const res = await request(appThrowing(error)).get('/boom');

    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.body).toMatchObject({
      type: '/problems/seat-unavailable',
      title: 'Seat unavailable',
      status: 409,
      detail: 'One or more seats are already held.',
      unavailableSeatIds: ['a12'],
    });
    expect(res.body.requestId).toEqual(res.headers['x-request-id']);
  });

  it('turns a Zod validation error into a 400 listing each invalid field', async () => {
    const result = z.object({ seatIds: z.array(z.string()).min(1) }).safeParse({ seatIds: [] });
    if (result.success) throw new Error('expected validation to fail');

    const res = await request(appThrowing(result.error)).get('/boom');

    expect(res.status).toBe(400);
    expect(res.body.type).toBe('/problems/validation-error');
    expect(res.body.errors).toEqual([{ path: 'seatIds', message: expect.any(String) }]);
  });

  it('hides the details of unexpected errors behind a generic 500', async () => {
    const res = await request(appThrowing(new Error('connection string postgres://secret'))).get(
      '/boom',
    );

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ title: 'Internal Server Error', status: 500 });
    expect(JSON.stringify(res.body)).not.toContain('secret');
  });

  it('forwards errors thrown from async handlers (Express 5 behaviour)', async () => {
    const app = express();
    app.use(requestLogger(silentLogger));
    app.get('/async', async () => {
      await Promise.resolve();
      throw new AppError(422, 'Unprocessable');
    });
    app.use(errorHandler);

    const res = await request(app).get('/async');
    expect(res.status).toBe(422);
  });
});
