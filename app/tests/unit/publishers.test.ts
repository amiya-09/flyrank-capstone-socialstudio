import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { createLogger } from '../../src/logger';
import { HttpSocialPublisher } from '../../src/publishers/HttpSocialPublisher';
import { InstagramPublisher } from '../../src/publishers/InstagramPublisher';
import { XPublisher } from '../../src/publishers/XPublisher';
import { createPublishers } from '../../src/publishers';
import type { PlatformName, PublishRequest } from '../../src/publishers/SocialPublisher';

/**
 * A tiny local HTTP server that answers the way the fake platform does.
 * Each test sets `reply` to choose the answer. The app stays independent of
 * /fake-platform (no shared code), as CLAUDE.md requires.
 */
interface Received {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}
type Reply = (res: ServerResponse) => void;

let server: Server;
let baseUrl: string;
let reply: Reply;
let received: Received[];
const openSockets = new Set<import('node:net').Socket>();

function json(status: number, body: unknown, headers: Record<string, string> = {}): Reply {
  return (res) => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify(body));
  };
}
const errorReply = (status: number, code: string, headers: Record<string, string> = {}) =>
  json(status, { error: { code, message: `${code} message` } }, headers);

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: JSON.parse(raw || 'null') });
      reply(res);
    });
  });
  server.on('connection', (s) => {
    openSockets.add(s);
    s.on('close', () => openSockets.delete(s));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const s of openSockets) s.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  received = [];
  reply = json(201, { id: 'post_abc', status: 'accepted', created_at: '2026-12-19T12:00:00.000Z' });
});

function captureLogs() {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  return { logger: createLogger('info', sink), output: () => lines.join('') };
}

function publisherFor(platform: PlatformName, overrides: { timeoutMs?: number; baseUrl?: string } = {}) {
  const { logger, output } = captureLogs();
  const options = {
    baseUrl: overrides.baseUrl ?? baseUrl,
    timeoutMs: overrides.timeoutMs ?? 2000,
    logger,
    now: () => new Date('2026-12-19T12:00:00Z'),
  };
  const publisher = platform === 'instagram' ? new InstagramPublisher(options) : new XPublisher(options);
  return { publisher, logs: output };
}

const TOKEN = 'secret-access-token-123';
function request(overrides: Partial<PublishRequest> = {}): PublishRequest {
  return {
    postId: 'sp_1',
    caption: 'Hello from our blog',
    mediaBase64: 'aW1hZ2UtYnl0ZXM=',
    idempotencyKey: 'sp_1:1',
    accessToken: TOKEN,
    ...overrides,
  };
}

describe.each<PlatformName>(['instagram', 'x'])('%s publisher', (platform) => {
  it('sends the right request and maps 201 to accepted', async () => {
    const { publisher } = publisherFor(platform);
    expect(publisher.platform).toBe(platform);

    const result = await publisher.publish(request());

    expect(result).toEqual({ kind: 'accepted', externalPostId: 'post_abc', replayed: false });
    expect(received).toHaveLength(1);
    const sent = received[0]!;
    expect(sent.method).toBe('POST');
    expect(sent.url).toBe(`/v1/${platform}/posts`);
    expect(sent.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(sent.headers['idempotency-key']).toBe('sp_1:1');
    expect(sent.headers['content-type']).toBe('application/json');
    expect(sent.body).toEqual({ caption: 'Hello from our blog', media_base64: 'aW1hZ2UtYnl0ZXM=' });
  });

  it('reports a replay when the platform says Idempotent-Replayed', async () => {
    reply = json(201, { id: 'post_abc', status: 'accepted' }, { 'Idempotent-Replayed': 'true' });
    const { publisher } = publisherFor(platform);
    expect(await publisher.publish(request())).toEqual({ kind: 'accepted', externalPostId: 'post_abc', replayed: true });
  });

  it('sends the same key on every retry of the same post', async () => {
    reply = errorReply(503, 'service_unavailable');
    const { publisher } = publisherFor(platform);
    await publisher.publish(request());
    reply = json(201, { id: 'post_abc' });
    await publisher.publish(request());
    expect(received.map((r) => r.headers['idempotency-key'])).toEqual(['sp_1:1', 'sp_1:1']);
  });
});

describe('maps platform answers to results', () => {
  const cases: Array<[string, Reply, unknown]> = [
    ['429 with seconds', errorReply(429, 'rate_limited', { 'Retry-After': '7' }), { kind: 'rate_limited', retryAfterSeconds: 7 }],
    [
      '429 with a date',
      errorReply(429, 'rate_limited', { 'Retry-After': 'Sat, 19 Dec 2026 12:00:30 GMT' }),
      { kind: 'rate_limited', retryAfterSeconds: 30 },
    ],
    ['429 with no header (safe default)', errorReply(429, 'rate_limited'), { kind: 'rate_limited', retryAfterSeconds: 60 }],
    ['401 token_expired', errorReply(401, 'token_expired'), { kind: 'auth_expired' }],
    ['401 invalid_token', errorReply(401, 'invalid_token'), { kind: 'permanent_error', code: 'invalid_token', message: 'invalid_token message' }],
    ['409 in progress', errorReply(409, 'request_in_progress'), { kind: 'retryable_error', code: 'request_in_progress', message: 'request_in_progress message' }],
    ['500', errorReply(500, 'internal_error'), { kind: 'retryable_error', code: 'internal_error', message: 'internal_error message' }],
    ['503', errorReply(503, 'service_unavailable'), { kind: 'retryable_error', code: 'service_unavailable', message: 'service_unavailable message' }],
    ['502 with a non-JSON body', (res) => { res.writeHead(502); res.end('<html>bad gateway</html>'); }, { kind: 'retryable_error', code: 'http_502', message: 'platform returned HTTP 502' }],
    ['400 invalid_request', errorReply(400, 'invalid_request'), { kind: 'permanent_error', code: 'invalid_request', message: 'invalid_request message' }],
    ['404 not_found', errorReply(404, 'not_found'), { kind: 'permanent_error', code: 'not_found', message: 'not_found message' }],
    ['422 key reuse', errorReply(422, 'idempotency_key_reuse'), { kind: 'permanent_error', code: 'idempotency_key_reuse', message: 'idempotency_key_reuse message' }],
    ['201 without a post id', json(201, { status: 'accepted' }), { kind: 'retryable_error', code: 'invalid_response', message: 'platform returned 201 without a post id' }],
  ];

  it.each(cases)('%s', async (_name, r, expected) => {
    reply = r;
    const { publisher } = publisherFor('x');
    expect(await publisher.publish(request())).toEqual(expected);
  });
});

describe('when no response arrives', () => {
  it('a hanging platform becomes a retryable timeout', async () => {
    reply = () => undefined; // never answer
    const { publisher } = publisherFor('instagram', { timeoutMs: 150 });
    const started = Date.now();
    const result = await publisher.publish(request());
    expect(result).toEqual({ kind: 'retryable_error', code: 'timeout', message: 'no response within 150 ms' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('headers sent but the body never finishes also times out', async () => {
    reply = (res) => {
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.write('{"id":');
    };
    const { publisher } = publisherFor('x', { timeoutMs: 150 });
    expect(await publisher.publish(request())).toMatchObject({ kind: 'retryable_error', code: 'timeout' });
  });

  it('a dropped connection is retryable', async () => {
    reply = (res) => res.socket?.destroy();
    const { publisher } = publisherFor('x');
    expect(await publisher.publish(request())).toMatchObject({ kind: 'retryable_error', code: 'network_error' });
  });

  it('a refused connection is retryable', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));

    const { publisher } = publisherFor('x', { baseUrl: `http://127.0.0.1:${port}` });
    expect(await publisher.publish(request())).toEqual({
      kind: 'retryable_error',
      code: 'network_error',
      message: 'request failed (ECONNREFUSED)',
    });
  });
});

describe('caption limits', () => {
  it('rejects an over-long caption without calling the platform', async () => {
    const { publisher } = publisherFor('x');
    const result = await publisher.publish(request({ caption: 'a'.repeat(281) }));
    expect(result).toEqual({ kind: 'permanent_error', code: 'caption_too_long', message: 'caption is 281 characters; the limit for x is 280' });
    expect(received).toHaveLength(0);
  });

  it('uses each platform own limit, counted in code points', async () => {
    const emoji280 = '😀'.repeat(280); // 560 UTF-16 units, 280 code points
    expect(await publisherFor('x').publisher.publish(request({ caption: emoji280 }))).toMatchObject({ kind: 'accepted' });
    expect(await publisherFor('instagram').publisher.publish(request({ caption: 'a'.repeat(2200) }))).toMatchObject({ kind: 'accepted' });
    expect(await publisherFor('instagram').publisher.publish(request({ caption: 'a'.repeat(2201) }))).toMatchObject({
      kind: 'permanent_error',
      code: 'caption_too_long',
    });
  });
});

describe('logging', () => {
  it('never logs the token, caption or image', async () => {
    const caption = 'UNIQUE-CAPTION-TEXT';
    const media = 'UNIQUE-MEDIA-BYTES';
    for (const r of [json(201, { id: 'post_abc' }), errorReply(503, 'service_unavailable'), errorReply(401, 'token_expired')]) {
      reply = r;
      const { publisher, logs } = publisherFor('instagram');
      await publisher.publish(request({ caption, mediaBase64: media }));
      const out = logs();
      expect(out).toContain('"postId":"sp_1"');
      expect(out).not.toContain(TOKEN);
      expect(out).not.toContain(caption);
      expect(out).not.toContain(media);
    }
  });
});

describe('createPublishers', () => {
  it('builds one publisher per platform from one shared base', () => {
    const publishers = createPublishers({ baseUrl, timeoutMs: 1000, logger: createLogger('silent') });
    expect(publishers.instagram).toBeInstanceOf(InstagramPublisher);
    expect(publishers.x).toBeInstanceOf(XPublisher);
    expect(publishers.instagram).toBeInstanceOf(HttpSocialPublisher);
    expect(publishers.x.platform).toBe('x');
  });

  it('tolerates a trailing slash in the base URL', async () => {
    const { publisher } = publisherFor('x', { baseUrl: `${baseUrl}/` });
    await publisher.publish(request());
    expect(received[0]!.url).toBe('/v1/x/posts');
  });
});
