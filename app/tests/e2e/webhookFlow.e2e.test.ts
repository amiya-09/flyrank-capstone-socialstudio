import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pino from 'pino';
import sharp from 'sharp';
import request from 'supertest';
import { createApp } from '../../src/app';
import { createTokenCipher } from '../../src/crypto/tokenCipher';
import { createPublishers } from '../../src/publishers';
import { PlatformTokenClient } from '../../src/publishers/PlatformTokenClient';
import { createPublishJobRepository } from '../../src/repositories/publishJobRepository';
import { createSocialAccountRepository } from '../../src/repositories/socialAccountRepository';
import { PublishWorker } from '../../src/services/publishWorker';
import { connectTestDb, createUser, truncateAll } from '../integration/helpers';
import { CLIENT_ID, CLIENT_SECRET, startFakePlatform, type FakePlatform } from './fakePlatformProcess';

/**
 * Delivery webhooks end to end (EVIDENCE 8 and 9): our app listens on a real
 * port, the real fake platform (its own process) signs and sends webhooks to
 * it, and its control API forges every kind of bad webhook.
 */
jest.setTimeout(30_000);

const SECRET = randomBytes(32).toString('hex');
const prisma = connectTestDb();
const logger = pino({ level: 'silent' });
const accounts = createSocialAccountRepository(prisma, createTokenCipher(randomBytes(32).toString('base64')));
const app = createApp({ prisma, logger, webhooks: { secret: SECRET, toleranceSeconds: 300 } });
let server: Server;
let platform: FakePlatform;
let imageBase64: string;

beforeAll(async () => {
  server = await new Promise<Server>((done) => {
    const s = app.listen(0, '127.0.0.1', () => done(s));
  });
  const { port } = server.address() as AddressInfo;
  platform = await startFakePlatform({ webhookUrl: `http://127.0.0.1:${port}/webhooks/platform`, webhookSecret: SECRET });
  const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#2288aa' } }).png().toBuffer();
  imageBase64 = png.toString('base64');
});
afterAll(async () => {
  await platform?.stop();
  await new Promise((done) => server?.close(done));
  await prisma.$disconnect();
});
beforeEach(async () => {
  await truncateAll(prisma);
  await fetch(`${platform.baseUrl}/__control/reset`, { method: 'POST' });
});

async function connectedUser(): Promise<string> {
  const userId = await createUser(prisma);
  for (const p of ['instagram', 'x'] as const) {
    const res = await fetch(`${platform.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ grant_type: 'authorization_code', code: 'e2e', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }),
    });
    const t = (await res.json()) as { access_token: string; refresh_token: string; expires_in: number };
    await accounts.saveTokens(userId, p, {
      accessToken: t.access_token,
      refreshToken: t.refresh_token,
      accessTokenExpiresAt: new Date(Date.now() + t.expires_in * 1000),
    });
  }
  return userId;
}

function makeWorker() {
  return new PublishWorker({
    jobs: createPublishJobRepository(prisma),
    accounts,
    publishers: createPublishers({ baseUrl: platform.baseUrl, timeoutMs: 2_000, logger }),
    tokens: new PlatformTokenClient({ baseUrl: platform.baseUrl, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, timeoutMs: 2_000 }),
    logger,
    random: () => 0,
    settings: { leaseMs: 10_000, retryBaseMs: 100, retryMaxMs: 1_000, maxAttempts: 5 },
  });
}

async function waitFor<T>(read: () => Promise<T>, done: (v: T) => boolean, maxMs = 5_000): Promise<T> {
  const deadline = Date.now() + maxMs;
  for (;;) {
    const v = await read();
    if (done(v) || Date.now() > deadline) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
}

const statuses = () =>
  prisma.socialPost.findMany({ orderBy: { platform: 'asc' } }).then((rows) => rows.map((r) => [r.platform, r.status]));

it('campaign -> worker publishes -> signed webhooks arrive -> both posts published', async () => {
  const userId = await connectedUser();
  const created = await request(app)
    .post('/v1/campaigns')
    .set('X-User-Id', userId)
    .set('Idempotency-Key', 'wh-1')
    .send({ captions: { shared: { hook: 'Hi', link: 'https://blog.example.com/a', hashtags: [] } }, image_base64: imageBase64 });
  expect(created.status).toBe(201);

  await makeWorker().processBatch();

  const final = await waitFor(statuses, (s) => s.every(([, st]) => st === 'published'));
  expect(final).toEqual([
    ['instagram', 'published'],
    ['x', 'published'],
  ]);

  // The platform's own record: each webhook delivered on the first try, answered 200.
  type Delivery = { status: string; attempts: { statusCode?: number }[] };
  const list = await waitFor(
    async () =>
      ((await (await fetch(`${platform.baseUrl}/__control/webhooks/deliveries`)).json()) as { deliveries: Delivery[] })
        .deliveries,
    (ds) => ds.length === 2 && ds.every((d) => d.status !== 'pending'),
  );
  expect(list).toHaveLength(2);
  for (const d of list) {
    expect(d.status).toBe('delivered');
    expect(d.attempts.at(-1)?.statusCode).toBe(200);
  }
  expect(await prisma.webhookEvent.count({ where: { appliedAt: { not: null } } })).toBe(2);

  // The user sees it through the API too.
  const view = await request(app).get(`/v1/campaigns/${created.body.id}`).set('X-User-Id', userId);
  expect(view.body.posts.map((p: { status: string }) => p.status)).toEqual(['published', 'published']);
});

it.each(['bad_signature', 'wrong_secret', 'stale_timestamp', 'missing_signature', 'tampered_body'])(
  'forged webhook (%s) from the platform control API bounces with 400; the post stays "publishing"',
  async (mode) => {
    const userId = await createUser(prisma);
    const post = await prisma.socialPost.create({
      data: { userId, platform: 'x', caption: 'c', status: 'publishing', attempts: 1, externalPostId: 'post_forged' },
    });

    const res = await fetch(`${platform.baseUrl}/__control/webhooks/forge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ post_id: 'post_forged', mode }),
    });
    const forged = (await res.json()) as { receiver: { statusCode?: number } };
    expect(forged.receiver.statusCode).toBe(400);
    expect((await prisma.socialPost.findUniqueOrThrow({ where: { id: post.id } })).status).toBe('publishing');
    expect(await prisma.webhookEvent.count()).toBe(0);
  },
);
