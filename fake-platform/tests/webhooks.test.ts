import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApp, type App } from '../src/app';
import { loadConfig, type Config } from '../src/config';
import { createLogger } from '../src/logger';
import { signWebhook, verifyWebhook } from '../src/lib/signature';
import { reset, state } from '../src/state';
import { getTokens, testConfig } from './helpers';

const SECRET = 'whsec_test_0123456789abcdef';

interface Received {
  headers: IncomingHttpHeaders;
  rawBody: string;
  at: number;
}

/**
 * A real HTTP receiver on a random local port. It answers with the next status
 * in `statuses` (then 200), or verifies the signature when status is "verify".
 */
async function startReceiver() {
  const received: Received[] = [];
  const statuses: Array<number | 'verify' | 'hang'> = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (raw += c));
    req.on('end', () => {
      received.push({ headers: req.headers, rawBody: raw, at: Date.now() });
      const next = statuses.shift() ?? 200;
      if (next === 'hang') return; // never answer: the sender must time out
      let status: number = next === 'verify' ? 0 : next;
      if (next === 'verify') {
        status = verify({ headers: req.headers, rawBody: raw, at: 0 }).ok ? 200 : 400;
      }
      res.statusCode = status;
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/webhooks/platform`,
    received,
    statuses,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function verify(r: Received, secret = SECRET) {
  return verifyWebhook({
    secret,
    rawBody: r.rawBody,
    timestampHeader: r.headers['x-webhook-timestamp'] as string | undefined,
    signatureHeader: r.headers['x-webhook-signature'] as string | undefined,
    nowSeconds: Math.floor(Date.now() / 1000),
  });
}

const realClock = { now: () => Date.now(), advanceSeconds: () => undefined };

function build(overrides: Partial<Config>, logger = createLogger('silent')): App {
  return createApp({ config: testConfig(overrides), clock: realClock.now, logger });
}

async function publish(app: App, key = 'k1', caption = 'hello') {
  const { access_token } = await getTokens(app);
  return request(app)
    .post('/v1/x/posts')
    .set('Authorization', `Bearer ${access_token}`)
    .set('Idempotency-Key', key)
    .send({ caption, media_base64: 'aGVsbG8=' });
}

let receiver: Awaited<ReturnType<typeof startReceiver>>;

beforeEach(async () => {
  reset();
  receiver = await startReceiver();
});

afterEach(async () => {
  await receiver.close();
});

describe('signature helpers', () => {
  const body = '{"event":"post.published","post_id":"post_1"}';
  const now = 1_800_000_000;

  it('signs "<timestamp>.<body>" with HMAC-SHA256 as v1=<hex>', () => {
    expect(signWebhook(SECRET, now, body)).toMatch(/^v1=[0-9a-f]{64}$/);
    expect(signWebhook(SECRET, now, body)).not.toBe(signWebhook(SECRET, now + 1, body));
  });

  it('accepts inside the 300 s tolerance and rejects outside it', () => {
    const sig = signWebhook(SECRET, now, body);
    const check = (nowSeconds: number) =>
      verifyWebhook({ secret: SECRET, rawBody: body, timestampHeader: String(now), signatureHeader: sig, nowSeconds });
    expect(check(now + 300)).toEqual({ ok: true });
    expect(check(now + 301)).toEqual({ ok: false, reason: 'stale_timestamp' });
  });

  it('rejects a non-numeric timestamp and missing headers', () => {
    const base = { secret: SECRET, rawBody: body, nowSeconds: now };
    expect(verifyWebhook({ ...base, timestampHeader: 'abc', signatureHeader: 'v1=x' })).toEqual({
      ok: false,
      reason: 'bad_timestamp',
    });
    expect(verifyWebhook({ ...base, timestampHeader: undefined, signatureHeader: 'v1=x' })).toEqual({
      ok: false,
      reason: 'missing_header',
    });
  });
});

describe('delivery after publish', () => {
  it('sends one signed webhook whose body is only { event, post_id }', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const res = await publish(app);
    expect(res.status).toBe(201);
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(1);
    const hit = receiver.received[0]!;
    expect(JSON.parse(hit.rawBody)).toEqual({ event: 'post.published', post_id: res.body.id });
    expect(hit.headers['content-type']).toBe('application/json');
    expect(hit.headers['x-webhook-id']).toMatch(/^whd_/);
    expect(hit.headers['x-webhook-timestamp']).toMatch(/^\d+$/);
    expect(verify(hit)).toEqual({ ok: true });
    // A different secret must not verify it.
    expect(verify(hit, 'some-other-secret-value')).toEqual({ ok: false, reason: 'bad_signature' });

    const [delivery] = app.webhooks.list();
    expect(delivery).toMatchObject({ postId: res.body.id, status: 'delivered' });
    expect(delivery!.attempts).toHaveLength(1);
    expect(delivery!.attempts[0]).toMatchObject({ statusCode: 200 });
  });

  it('a replayed publish (same Idempotency-Key) sends no second webhook', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const { access_token } = await getTokens(app);
    const send = () =>
      request(app)
        .post('/v1/x/posts')
        .set('Authorization', `Bearer ${access_token}`)
        .set('Idempotency-Key', 'same')
        .send({ caption: 'hi', media_base64: 'aGVsbG8=' });
    expect((await send()).status).toBe(201);
    const replay = await send();
    expect(replay.headers['idempotent-replayed']).toBe('true');
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(1);
    expect(app.webhooks.list()).toHaveLength(1);
  });

  it('retries a 500, keeping the same X-Webhook-Id; every attempt is validly signed', async () => {
    receiver.statuses.push(500);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    await publish(app);
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(2);
    const [a, b] = receiver.received;
    expect(a!.headers['x-webhook-id']).toBe(b!.headers['x-webhook-id']);
    expect(a!.rawBody).toBe(b!.rawBody);
    expect(verify(a!)).toEqual({ ok: true });
    expect(verify(b!)).toEqual({ ok: true });
    const [delivery] = app.webhooks.list();
    expect(delivery!.status).toBe('delivered');
    expect(delivery!.attempts.map((x) => x.statusCode)).toEqual([500, 200]);
  });

  it('retries 408 and 429 as well', async () => {
    receiver.statuses.push(408, 429);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    await publish(app);
    await app.webhooks.whenIdle();
    expect(app.webhooks.list()[0]!.attempts.map((x) => x.statusCode)).toEqual([408, 429, 200]);
  });

  it('waits base * 2^(attempt-1) between attempts', async () => {
    receiver.statuses.push(503, 503);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET, WEBHOOK_RETRY_BASE_MS: 60 });
    await publish(app);
    await app.webhooks.whenIdle();

    const at = receiver.received.map((r) => r.at);
    expect(at).toHaveLength(3);
    // 60 ms then 120 ms (a few ms of timer slack allowed).
    expect(at[1]! - at[0]!).toBeGreaterThanOrEqual(55);
    expect(at[2]! - at[1]!).toBeGreaterThanOrEqual(115);
  });

  it('gives up after WEBHOOK_MAX_ATTEMPTS and marks the delivery failed', async () => {
    receiver.statuses.push(503, 503, 503, 503);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET, WEBHOOK_MAX_ATTEMPTS: 3 });
    await publish(app);
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(3);
    expect(app.webhooks.list()[0]).toMatchObject({ status: 'failed' });
  });

  it('does not retry a 400 (the receiver rejected it; retrying will not help)', async () => {
    receiver.statuses.push(400);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    await publish(app);
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(1);
    expect(app.webhooks.list()[0]).toMatchObject({ status: 'failed', attempts: [{ statusCode: 400 }] });
  });

  it('retries network errors (nothing listening) up to the limit', async () => {
    const url = receiver.url;
    await receiver.close();
    const app = build({ WEBHOOK_URL: url, WEBHOOK_SECRET: SECRET, WEBHOOK_MAX_ATTEMPTS: 2 });
    await publish(app);
    await app.webhooks.whenIdle();

    const [delivery] = app.webhooks.list();
    expect(delivery!.status).toBe('failed');
    expect(delivery!.attempts.map((x) => x.error)).toEqual(['network_error', 'network_error']);
    receiver = await startReceiver(); // so afterEach has something to close
  });

  it('times out a receiver that never answers, then retries', async () => {
    receiver.statuses.push('hang');
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET, WEBHOOK_TIMEOUT_MS: 100 });
    await publish(app);
    await app.webhooks.whenIdle();

    const [delivery] = app.webhooks.list();
    expect(delivery!.attempts[0]).toMatchObject({ error: 'timeout' });
    expect(delivery!.attempts[1]).toMatchObject({ statusCode: 200 });
    expect(delivery!.status).toBe('delivered');
  });

  it('the 201 does not wait for the webhook', async () => {
    receiver.statuses.push('hang');
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET, WEBHOOK_TIMEOUT_MS: 500, WEBHOOK_MAX_ATTEMPTS: 1 });
    const started = Date.now();
    const res = await publish(app);
    expect(res.status).toBe(201);
    expect(Date.now() - started).toBeLessThan(400);
    expect(app.webhooks.list()[0]!.status).toBe('pending');
    await app.webhooks.whenIdle();
  });

  it('still sends the webhook when a timeout fault hides the 201 (the post exists)', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const fault = await request(app).post('/__control/faults').send({ type: 'timeout', hang_ms: 50 });
    expect(fault.status).toBe(201);
    await expect(publish(app)).rejects.toThrow(); // connection closed with no reply
    await app.webhooks.whenIdle();

    expect(state.posts.size).toBe(1);
    const [postId] = [...state.posts.keys()];
    expect(receiver.received).toHaveLength(1);
    expect(JSON.parse(receiver.received[0]!.rawBody)).toEqual({ event: 'post.published', post_id: postId });
  });

  it('sends nothing when WEBHOOK_URL is not set', async () => {
    const app = build({});
    expect((await publish(app)).status).toBe(201);
    await app.webhooks.whenIdle();
    expect(receiver.received).toHaveLength(0);
    expect(app.webhooks.list()).toHaveLength(0);
  });
});

describe('control endpoints', () => {
  it('POST /__control/webhooks/trigger sends a real signed webhook for an existing post', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const post = await publish(app);
    await app.webhooks.whenIdle();

    const res = await request(app).post('/__control/webhooks/trigger').send({ post_id: post.body.id });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: expect.stringMatching(/^whd_/), postId: post.body.id });
    await app.webhooks.whenIdle();

    expect(receiver.received).toHaveLength(2);
    expect(verify(receiver.received[1]!)).toEqual({ ok: true });
    // A new delivery has a new id, so the receiver can tell it apart from the first.
    expect(receiver.received[1]!.headers['x-webhook-id']).toBe(res.body.id);
    expect(receiver.received[0]!.headers['x-webhook-id']).not.toBe(res.body.id);
  });

  it('trigger for an unknown post -> 404', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const res = await request(app).post('/__control/webhooks/trigger').send({ post_id: 'post_nope' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  it.each([
    ['bad_signature', 'bad_signature'],
    ['wrong_secret', 'bad_signature'],
    ['stale_timestamp', 'stale_timestamp'],
    ['missing_signature', 'missing_header'],
    ['tampered_body', 'bad_signature'],
  ] as const)('forge mode %s fails verification (%s) and the receiver answers 400', async (mode, reason) => {
    receiver.statuses.push('verify');
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const res = await request(app).post('/__control/webhooks/forge').send({ post_id: 'post_abc', mode });

    expect(res.status).toBe(200);
    expect(res.body.mode).toBe(mode);
    expect(res.body.receiver).toEqual({ statusCode: 400 });
    expect(receiver.received).toHaveLength(1); // forged webhooks are never retried
    expect(verify(receiver.received[0]!)).toEqual({ ok: false, reason });
    expect(app.webhooks.list()).toHaveLength(0); // and leave no delivery record
  });

  it('forge with an unknown mode -> 400 invalid_request', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const res = await request(app).post('/__control/webhooks/forge').send({ post_id: 'p', mode: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  it('trigger and forge -> 409 webhooks_disabled when WEBHOOK_URL is not set', async () => {
    const app = build({});
    const t = await request(app).post('/__control/webhooks/trigger').send({ post_id: 'p' });
    const f = await request(app).post('/__control/webhooks/forge').send({ post_id: 'p', mode: 'bad_signature' });
    expect([t.status, f.status]).toEqual([409, 409]);
    expect(t.body.error.code).toBe('webhooks_disabled');
  });

  it('GET /__control/webhooks/deliveries lists deliveries, and reset() clears them', async () => {
    receiver.statuses.push(500);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    const post = await publish(app);
    await app.webhooks.whenIdle();

    const res = await request(app).get('/__control/webhooks/deliveries');
    expect(res.status).toBe(200);
    expect(res.body.deliveries).toHaveLength(1);
    expect(res.body.deliveries[0]).toMatchObject({
      postId: post.body.id,
      event: 'post.published',
      status: 'delivered',
      attempts: [{ statusCode: 500 }, { statusCode: 200 }],
    });

    reset();
    expect(state.webhookDeliveries.size).toBe(0);
  });

  it('POST /__control/reset also clears webhook deliveries', async () => {
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET });
    await publish(app);
    await app.webhooks.whenIdle();
    expect((await request(app).get('/__control/webhooks/deliveries')).body.deliveries).toHaveLength(1);

    expect((await request(app).post('/__control/reset')).status).toBe(204);
    expect((await request(app).get('/__control/webhooks/deliveries')).body.deliveries).toHaveLength(0);
  });
});

describe('config and secrets', () => {
  const base = { CLIENT_ID: 'c', CLIENT_SECRET: 's' };

  it('requires WEBHOOK_SECRET when WEBHOOK_URL is set, without printing values', () => {
    expect(() => loadConfig({ ...base, WEBHOOK_URL: 'http://localhost:3000/hook' })).toThrow(
      /WEBHOOK_SECRET: WEBHOOK_SECRET is required/,
    );
    const shortSecret = 'too-short';
    let message = '';
    try {
      loadConfig({ ...base, WEBHOOK_URL: 'http://localhost:3000/hook', WEBHOOK_SECRET: shortSecret });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/WEBHOOK_SECRET/);
    expect(message).not.toContain(shortSecret);
  });

  it('rejects a WEBHOOK_URL that is not a URL', () => {
    expect(() => loadConfig({ ...base, WEBHOOK_URL: 'not a url', WEBHOOK_SECRET: SECRET })).toThrow(/WEBHOOK_URL/);
  });

  it('empty WEBHOOK_URL means webhooks are off; numeric settings have defaults', () => {
    const config = loadConfig({ ...base, WEBHOOK_URL: '', WEBHOOK_SECRET: '' });
    expect(config.WEBHOOK_URL).toBeUndefined();
    expect(config).toMatchObject({ WEBHOOK_MAX_ATTEMPTS: 5, WEBHOOK_RETRY_BASE_MS: 500, WEBHOOK_TIMEOUT_MS: 5000 });
  });

  it('never writes the webhook secret or a signature to the log', async () => {
    const lines: string[] = [];
    const logger = createLogger('debug', { write: (line: string) => void lines.push(line) });
    receiver.statuses.push(500);
    const app = build({ WEBHOOK_URL: receiver.url, WEBHOOK_SECRET: SECRET }, logger);
    const post = await publish(app);
    await app.webhooks.whenIdle();
    await request(app).post('/__control/webhooks/forge').send({ post_id: post.body.id, mode: 'stale_timestamp' });

    const log = lines.join('');
    expect(log).toContain('webhook delivered'); // the delivery log really ran
    expect(log).not.toContain(SECRET);
    for (const r of receiver.received) {
      expect(log).not.toContain(r.headers['x-webhook-signature'] as string);
    }
  });
});
