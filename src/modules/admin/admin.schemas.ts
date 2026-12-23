import { z } from 'zod';
import { UNRESOLVED_STATUSES } from '../payments/payments.repository.js';

/**
 * `status` may name one unresolved status; without it, all three. `limit` caps the list: this is
 * an operator's to-do list, not a report, and an unbounded query is a foot-gun under an incident.
 */
export const unresolvedPaymentsQuery = z.strictObject({
  status: z.enum(UNRESOLVED_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
