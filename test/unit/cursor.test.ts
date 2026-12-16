import { describe, expect, it } from 'vitest';
import { AppError } from '../../src/http/errors.js';
import { decodeCursor, encodeCursor } from '../../src/modules/events/cursor.js';

describe('event list cursor', () => {
  it('round-trips the sort key', () => {
    const key = {
      startsAt: new Date('2027-03-01T19:30:00.123Z'),
      id: '7d3c1d8e-2f1a-4b6c-9e0d-1a2b3c4d5e6f',
    };
    expect(decodeCursor(encodeCursor(key))).toEqual(key);
  });

  it.each(['not-base64-json', Buffer.from('{"s":"yesterday","i":"x"}').toString('base64url')])(
    'rejects a tampered or invalid cursor with a 400 (%s)',
    (cursor) => {
      expect(() => decodeCursor(cursor)).toThrow(AppError);
    },
  );
});
