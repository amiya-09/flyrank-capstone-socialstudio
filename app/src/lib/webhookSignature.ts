import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Checks a delivery webhook's signature (our own copy: the app and the fake
 * platform share no code). The platform signs Stripe-style:
 *
 *   signed text = "<X-Webhook-Timestamp>.<raw body>"
 *   header      = "v1=" + hex(HMAC-SHA256(WEBHOOK_SECRET, signed text))
 *
 * The timestamp is inside the signed text, so an old real webhook cannot be
 * made to look fresh by editing its timestamp header, and the tolerance window
 * stops it being replayed later. Comparison is constant-time.
 */

export type SignatureFailure = 'missing_header' | 'bad_timestamp' | 'stale_timestamp' | 'bad_signature';
export type SignatureCheck = { ok: true } | { ok: false; reason: SignatureFailure };

export const DEFAULT_TOLERANCE_SECONDS = 300;

export function signWebhookBody(secret: string, timestamp: number, rawBody: Buffer | string): string {
  const mac = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
  return `v1=${mac}`;
}

export function verifyWebhookSignature(input: {
  secret: string;
  rawBody: Buffer;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  nowSeconds: number;
  toleranceSeconds?: number;
}): SignatureCheck {
  const { secret, rawBody, timestampHeader, signatureHeader, nowSeconds } = input;
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (!timestampHeader || !signatureHeader) return { ok: false, reason: 'missing_header' };

  if (!/^\d{1,12}$/.test(timestampHeader)) return { ok: false, reason: 'bad_timestamp' };
  const timestamp = Number(timestampHeader);
  // Too old (a replay) or too far in the future (a forged clock): both rejected.
  if (Math.abs(nowSeconds - timestamp) > tolerance) return { ok: false, reason: 'stale_timestamp' };

  const expected = Buffer.from(signWebhookBody(secret, timestamp, rawBody));
  const given = Buffer.from(signatureHeader);
  // timingSafeEqual needs equal lengths; a different length is a bad signature anyway.
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return { ok: false, reason: 'bad_signature' };
  }
  return { ok: true };
}
