import { z } from 'zod';
import { AppError } from '../../http/errors.js';

/**
 * Keyset ("cursor") pagination for the public event list.
 *
 * OFFSET pagination ("skip 40, take 20") re-scans the skipped rows on every page and shifts when
 * rows are inserted between requests, so pages repeat or skip events. A cursor instead remembers
 * the last row's sort key, (starts_at, id), and the next page continues strictly after it.
 * `id` breaks ties between events that start at the same instant.
 *
 * The cursor is opaque to clients (base64url JSON): they pass it back without interpreting it.
 */
export interface EventCursor {
  startsAt: Date;
  id: string;
}

const cursorSchema = z.object({ s: z.iso.datetime(), i: z.uuid() });

export function encodeCursor({ startsAt, id }: EventCursor): string {
  return Buffer.from(JSON.stringify({ s: startsAt.toISOString(), i: id })).toString('base64url');
}

export function decodeCursor(cursor: string): EventCursor {
  try {
    const { s, i } = cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()));
    return { startsAt: new Date(s), id: i };
  } catch {
    throw new AppError(400, 'Invalid cursor', {
      type: '/problems/invalid-cursor',
      detail: 'Use the nextCursor value from a previous response, unchanged',
    });
  }
}
