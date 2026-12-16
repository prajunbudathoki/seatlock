import { z } from 'zod';
import { AppError } from './errors.js';

const uuid = z.uuid();

/**
 * Validates a resource ID from the URL. A malformed ID cannot match any resource, so it is a 404
 * like any other missing resource (and never reaches Postgres, which would reject it as an error).
 */
export function parseIdParam(value: string | undefined, resource: string): string {
  const result = uuid.safeParse(value);
  if (!result.success) throw notFound(resource);
  return result.data;
}

export function notFound(resource: string): AppError {
  return new AppError(404, 'Not Found', { detail: `${resource} not found` });
}
