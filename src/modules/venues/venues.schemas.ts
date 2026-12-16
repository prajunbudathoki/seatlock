import { z } from 'zod';

export const MAX_VENUE_SEATS = 10_000;

const label = (max: number) => z.string().trim().min(1).max(max);

/**
 * A compact layout: sections contain rows, rows have a seat count. The server expands it into
 * individual seats numbered 1..n (see expandLayout), instead of clients sending thousands of seats.
 */
export const layoutSchema = z
  .array(
    z.object({
      name: label(50),
      rows: z
        .array(z.object({ label: label(10), seats: z.number().int().min(1).max(500) }))
        .min(1)
        .max(200)
        .refine((rows) => new Set(rows.map((r) => r.label)).size === rows.length, {
          error: 'row labels must be unique within a section',
        }),
    }),
  )
  .min(1)
  .max(50)
  .refine((sections) => new Set(sections.map((s) => s.name)).size === sections.length, {
    error: 'section names must be unique',
  })
  .refine(
    (sections) =>
      sections.flatMap((s) => s.rows).reduce((total, row) => total + row.seats, 0) <=
      MAX_VENUE_SEATS,
    { error: `a venue can have at most ${MAX_VENUE_SEATS} seats` },
  );

export const createVenueBody = z.object({
  name: label(200),
  sections: layoutSchema,
});

export type Layout = z.infer<typeof layoutSchema>;
export type CreateVenueBody = z.infer<typeof createVenueBody>;
