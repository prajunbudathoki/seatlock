import { z } from 'zod';

/** Trim and lower-case BEFORE validating, so " Ann@X.com " and "ann@x.com" are one account. */
const email = z.string().trim().toLowerCase().max(254).pipe(z.email());

export const registerBody = z.object({
  email,
  // Length is what makes passwords strong. NIST SP 800-63B recommends at least 15 characters
  // for single-factor passwords and no composition rules ("one digit, one symbol...").
  // The upper bound stops someone making us hash megabytes.
  password: z.string().min(15).max(128),
  // Self-service sign-up can choose customer or organizer. Never admin (PRD §3).
  role: z.enum(['customer', 'organizer']).default('customer'),
});

export const loginBody = z.object({
  email,
  // No length rules at login: rules belong to sign-up, and a precise message here would leak
  // information. Only an upper bound, for the same hashing-cost reason as above.
  password: z.string().min(1).max(128),
});

export type RegisterBody = z.infer<typeof registerBody>;
export type LoginBody = z.infer<typeof loginBody>;
