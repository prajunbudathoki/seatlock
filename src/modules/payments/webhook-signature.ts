import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook authentication (FR-17, NFR-7), the scheme real gateways use:
 *
 *   SeatLock-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
 *
 * - Signing the RAW bytes: re-serialising parsed JSON can change them, so verification must see
 *   exactly what was sent.
 * - Including the timestamp: a captured webhook cannot be replayed later (tolerance window).
 * - Comparing in constant time: response timing reveals nothing about how much of a guess matched.
 */
export const SIGNATURE_HEADER = 'SeatLock-Signature';

function hmac(secret: string, timestamp: number, rawBody: string | Buffer): Buffer {
  return createHmac('sha256', secret)
    .update(`${String(timestamp)}.`)
    .update(rawBody)
    .digest();
}

export function signWebhook(secret: string, rawBody: string | Buffer, timestamp: number): string {
  return `t=${String(timestamp)},v1=${hmac(secret, timestamp, rawBody).toString('hex')}`;
}

export type SignatureCheck = 'valid' | 'missing' | 'malformed' | 'expired' | 'mismatch';

export function verifyWebhook(
  secret: string,
  header: string | undefined,
  rawBody: Buffer,
  { nowSeconds, toleranceSeconds }: { nowSeconds: number; toleranceSeconds: number },
): SignatureCheck {
  if (!header) return 'missing';
  const parts = new Map(
    header.split(',').map((part) => {
      const i = part.indexOf('=');
      return [part.slice(0, i).trim(), part.slice(i + 1).trim()] as const;
    }),
  );
  const t = Number(parts.get('t'));
  const v1 = parts.get('v1');
  if (!Number.isInteger(t) || !v1 || !/^[0-9a-f]{64}$/.test(v1)) return 'malformed';
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return 'expired';
  return timingSafeEqual(hmac(secret, t, rawBody), Buffer.from(v1, 'hex')) ? 'valid' : 'mismatch';
}
