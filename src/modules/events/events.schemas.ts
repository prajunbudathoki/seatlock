import { z } from 'zod';

const label = (max: number) => z.string().trim().min(1).max(max);

/** Accepts any IANA zone name and stores its canonical spelling ("america/denver" → "America/Denver"). */
const timezone = z.string().transform((value, ctx) => {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be an IANA time zone, e.g. "America/Denver"' });
    return z.NEVER;
  }
});

/** ISO 8601 with an explicit offset ("2027-03-01T19:30:00-07:00"), so the instant is unambiguous. */
const instant = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

const priceTier = z.object({
  name: label(50),
  /** Integer cents (ADR-006): 2500 = $25.00. */
  priceCents: z.number().int().min(0).max(10_000_000),
  sections: z.array(label(50)).min(1),
});

export const createEventBody = z.object({
  venueId: z.uuid(),
  name: label(200),
  description: z.string().trim().max(2000).optional(),
  startsAt: instant,
  timezone,
  priceTiers: z
    .array(priceTier)
    .min(1)
    .max(20)
    .refine((tiers) => new Set(tiers.map((t) => t.name)).size === tiers.length, {
      error: 'price tier names must be unique',
    })
    .refine(
      (tiers) => {
        const sections = tiers.flatMap((t) => t.sections);
        return new Set(sections).size === sections.length;
      },
      { error: 'each section can belong to only one price tier' },
    ),
});

/** Only event details are editable, and only while in draft. Unknown fields (e.g. priceTiers) are rejected. */
export const updateEventBody = z
  .strictObject({
    name: label(200).optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    startsAt: instant.optional(),
    timezone: timezone.optional(),
  })
  .refine((body) => Object.values(body).some((v) => v !== undefined), {
    error: 'provide at least one field to update',
  });

export const listEventsQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

export type CreateEventBody = z.infer<typeof createEventBody>;
export type UpdateEventBody = z.infer<typeof updateEventBody>;
