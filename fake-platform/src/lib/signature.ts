import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Webhook signing, Stripe-style:
 *
 *   signed text = "<timestamp>.<raw body>"
 *   signature   = "v1=" + hex(HMAC-SHA256(secret, signed text))
 *
 * Putting the timestamp inside the signed text means an attacker cannot take
 * an old, valid webhook and change its timestamp to make it look fresh.
 */

export const SIGNATURE_VERSION = 'v1';

export function signWebhook(secret: string, timestamp: number, rawBody: string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  return `${SIGNATURE_VERSION}=${mac}`;
}

export type VerifyResult =
  | { ok: true }
  | { ok: false; reason: 'missing_header' | 'bad_timestamp' | 'stale_timestamp' | 'bad_signature' };

/**
 * What a receiver (our app) should do. It lives here so the tests can check
 * that real webhooks pass and every forged kind fails. The app keeps its own
 * copy: the two packages share no code.
 */
export function verifyWebhook(input: {
  secret: string;
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  nowSeconds: number;
  toleranceSeconds?: number;
}): VerifyResult {
  const { secret, rawBody, timestampHeader, signatureHeader, nowSeconds } = input;
  const tolerance = input.toleranceSeconds ?? 300;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_header' };

  if (!/^\d+$/.test(timestampHeader)) return { ok: false, reason: 'bad_timestamp' };
  const timestamp = Number(timestampHeader);
  if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: 'stale_timestamp' };

  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody));
  const given = Buffer.from(signatureHeader);
  // timingSafeEqual needs equal lengths; a length mismatch is a bad signature anyway.
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true };
}
