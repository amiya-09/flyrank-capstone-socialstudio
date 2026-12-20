import { createHmac } from 'node:crypto';
import { signWebhookBody, verifyWebhookSignature } from '../../src/lib/webhookSignature';

const SECRET = 'unit-test-webhook-secret-0123456789';
const NOW = 1_800_000_000;
const BODY = Buffer.from(JSON.stringify({ event: 'post.published', post_id: 'post_abc' }));

function check(overrides: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}) {
  return verifyWebhookSignature({
    secret: SECRET,
    rawBody: BODY,
    timestampHeader: String(NOW),
    signatureHeader: signWebhookBody(SECRET, NOW, BODY),
    nowSeconds: NOW,
    ...overrides,
  });
}

describe('verifyWebhookSignature', () => {
  it('matches the platform format: "v1=" + hex HMAC-SHA256 of "<timestamp>.<body>"', () => {
    const expected = createHmac('sha256', SECRET).update(`${NOW}.${BODY.toString()}`).digest('hex');
    expect(signWebhookBody(SECRET, NOW, BODY)).toBe(`v1=${expected}`);
  });

  it('accepts a correctly signed, fresh webhook', () => {
    expect(check()).toEqual({ ok: true });
  });

  it('accepts a timestamp exactly at the tolerance edge, rejects one second past it', () => {
    const ts = NOW - 300;
    const signed = { timestampHeader: String(ts), signatureHeader: signWebhookBody(SECRET, ts, BODY) };
    expect(check(signed)).toEqual({ ok: true });
    const old = NOW - 301;
    expect(check({ timestampHeader: String(old), signatureHeader: signWebhookBody(SECRET, old, BODY) })).toEqual({
      ok: false,
      reason: 'stale_timestamp',
    });
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(check({ signatureHeader: signWebhookBody('some-other-secret-value', NOW, BODY) })).toEqual({
      ok: false,
      reason: 'bad_signature',
    });
  });

  it('rejects a body changed after signing (tampered post id)', () => {
    const tampered = Buffer.from(JSON.stringify({ event: 'post.published', post_id: 'post_abc_tampered' }));
    expect(check({ rawBody: tampered })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects an old, correctly signed webhook (replay), and one from the future', () => {
    for (const ts of [NOW - 3600, NOW + 3600]) {
      expect(check({ timestampHeader: String(ts), signatureHeader: signWebhookBody(SECRET, ts, BODY) })).toEqual({
        ok: false,
        reason: 'stale_timestamp',
      });
    }
  });

  it('rejects an edited timestamp header (the timestamp is part of the signed text)', () => {
    expect(check({ timestampHeader: String(NOW + 1) })).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects missing headers and a non-numeric timestamp', () => {
    expect(check({ signatureHeader: undefined })).toEqual({ ok: false, reason: 'missing_header' });
    expect(check({ timestampHeader: undefined })).toEqual({ ok: false, reason: 'missing_header' });
    expect(check({ timestampHeader: '12abc' })).toEqual({ ok: false, reason: 'bad_timestamp' });
  });

  it('rejects a zeroed signature, a wrong length and a wrong version prefix', () => {
    expect(check({ signatureHeader: `v1=${'0'.repeat(64)}` })).toEqual({ ok: false, reason: 'bad_signature' });
    expect(check({ signatureHeader: 'v1=abc' })).toEqual({ ok: false, reason: 'bad_signature' });
    const good = signWebhookBody(SECRET, NOW, BODY);
    expect(check({ signatureHeader: good.replace('v1=', 'v2=') })).toEqual({ ok: false, reason: 'bad_signature' });
  });
});
