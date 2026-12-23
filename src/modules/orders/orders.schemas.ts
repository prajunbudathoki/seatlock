import { z } from 'zod';

/**
 * A payment token from the gateway's client-side SDK (simulated: `sim_ok`, `sim_decline`). Never
 * card data (NFR-5). Unknown fields are rejected rather than silently ignored.
 */
export const checkoutBody = z.strictObject({ paymentToken: z.string().min(1).max(200) });
