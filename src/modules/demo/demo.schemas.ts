import { z } from 'zod';

export const MAX_RACE_CONTENDERS = 100;

export function createRaceBodySchema(maxSeats: number) {
  return z.strictObject({
    seatIds: z
      .array(z.uuid())
      .min(1)
      .max(maxSeats, { error: `at most ${maxSeats} seats per hold` })
      .refine((ids) => new Set(ids).size === ids.length, { error: 'seat ids must be unique' }),
    contenders: z.number().int().min(2).max(MAX_RACE_CONTENDERS).default(20),
  });
}
