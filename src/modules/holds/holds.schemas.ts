import { z } from 'zod';

export function createHoldBodySchema(maxSeats: number) {
  return z.object({
    seatIds: z
      .array(z.uuid())
      .min(1)
      .max(maxSeats, { error: `at most ${maxSeats} seats per hold` })
      .refine((ids) => new Set(ids).size === ids.length, { error: 'seat ids must be unique' }),
  });
}
