import { randomBytes } from 'node:crypto';
import pino from 'pino';
import sharp from 'sharp';
import request from 'supertest';
import { createApp } from '../../src/app';
import { createTokenCipher } from '../../src/crypto/tokenCipher';
import { createPublishers, type PublisherRegistry } from '../../src/publishers';
import { PlatformTokenClient } from '../../src/publishers/PlatformTokenClient';
import type { PlatformName, PublishResult, SocialPublisher } from '../../src/publishers/SocialPublisher';
import { createPublishJobRepository } from '../../src/repositories/publishJobRepository';
import { createSocialAccountRepository } from '../../src/repositories/socialAccountRepository';
import { PublishWorker } from '../../src/services/publishWorker';
import { connectTestDb, createUser, truncateAll } from '../integration/helpers';
import { CLIENT_ID, CLIENT_SECRET, startFakePlatform, type FakePlatform } from './fakePlatformProcess';

/**
 * End to end, with nothing faked inside our app: the campaign API, real
 * Postgres, the worker, the real HTTP publishers, and the real fake platform
 * running as its own process with faults injected through its control API.
 */
jest.setTimeout(30_000);

const prisma = connectTestDb();
const logger = pino({ level: 'silent' });
const accounts = createSocialAccountRepository(prisma, createTokenCipher(randomBytes(32).toString('base64')));
let platform: FakePlatform;
let imageBase64: string;

/** Every answer the platform gave, per post, so tests can see replays. */
let results: { postId: string; platform: PlatformName; result: PublishResult }[];

beforeAll(async () => {
  platform = await startFakePlatform();
  const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#cc6633' } }).png().toBuffer();
  imageBase64 = png.toString('base64');
});
afterAll(async () => {
  await platform?.stop();
  await prisma.$disconnect();
});
beforeEach(async () => {
  await truncateAll(prisma);
  await fetch(`${platform.baseUrl}/__control/reset`, { method: 'POST' });
  results = [];
});

function recording(registry: PublisherRegistry): PublisherRegistry {
  const wrap = (p: SocialPublisher): SocialPublisher => ({
    platform: p.platform,
    publish: async (req) => {
      const result = await p.publish(req);
      results.push({ postId: req.postId, platform: p.platform, result });
      return result;
    },
  });
  return { instagram: wrap(registry.instagram), x: wrap(registry.x) };
}

function makeWorker(publishTimeoutMs = 2_000) {
  return new PublishWorker({
    jobs: createPublishJobRepository(prisma),
    accounts,
    publishers: recording(createPublishers({ baseUrl: platform.baseUrl, timeoutMs: publishTimeoutMs, logger })),
    tokens: new PlatformTokenClient({ baseUrl: platform.baseUrl, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, timeoutMs: 2_000 }),
    logger,
    random: () => 0,
    settings: { leaseMs: 10_000, retryBaseMs: 100, retryMaxMs: 1_000, maxAttempts: 5 },
  });
}

/** A user with both platforms connected, using real tokens from the fake platform. */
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

async function createCampaign(userId: string, key: string) {
  return request(createApp({ prisma, logger }))
    .post('/v1/campaigns')
    .set('X-User-Id', userId)
    .set('Idempotency-Key', key)
    .send({
      captions: { shared: { hook: 'Shipping faster', link: 'https://blog.example.com/ship', hashtags: ['dev'] } },
      image_base64: imageBase64,
    });
}

async function queueFault(fault: Record<string, unknown>) {
  const res = await fetch(`${platform.baseUrl}/__control/faults`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(fault),
  });
  expect(res.status).toBe(201);
}

const posts = () => prisma.socialPost.findMany({ orderBy: { platform: 'asc' } });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function runUntilIdle(worker: PublishWorker, maxMs = 5_000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    await worker.processBatch();
    const pending = await prisma.socialPost.count({ where: { externalPostId: null, status: { not: 'failed' } } });
    if (pending === 0) return;
    await sleep(50);
  }
  throw new Error('posts were still pending');
}

it('campaign sent twice -> one campaign -> worker publishes one post per platform', async () => {
  const userId = await connectedUser();
  const first = await createCampaign(userId, 'campaign-1');
  const again = await createCampaign(userId, 'campaign-1');
  expect(first.status).toBe(201);
  expect(again.headers['idempotent-replayed']).toBe('true');
  expect(await prisma.socialPost.count()).toBe(2);

  await makeWorker().processBatch();

  const rows = await posts();
  expect(rows.map((r) => [r.platform, r.status])).toEqual([
    ['instagram', 'publishing'],
    ['x', 'publishing'],
  ]);
  expect(rows.every((r) => r.externalPostId?.startsWith('post_'))).toBe(true);
  expect(results.map((r) => r.result.kind)).toEqual(['accepted', 'accepted']);
});

it('timeout after the platform created the post: the retry is replayed, no second post (EVIDENCE 5)', async () => {
  const userId = await connectedUser();
  await createCampaign(userId, 'c');
  // The fake platform creates the X post, stores its answer for the key, then never responds.
  await queueFault({ type: 'timeout', platform: 'x', stage: 'after_create', hang_ms: 3_000 });

  await runUntilIdle(makeWorker(300));

  const x = results.filter((r) => r.platform === 'x');
  expect(x.map((r) => r.result.kind)).toEqual(['retryable_error', 'accepted']);
  expect(x[0]!.result).toMatchObject({ code: 'timeout' });
  // Same key -> the platform answered with the post it made during the timed-out call.
  expect(x[1]!.result).toMatchObject({ kind: 'accepted', replayed: true });
  const xRow = (await posts()).find((r) => r.platform === 'x')!;
  expect(xRow.externalPostId).toBe((x[1]!.result as { externalPostId: string }).externalPostId);
  expect(xRow.attempts).toBe(2);
});

it('429 with Retry-After: the worker waits that long before trying X again (EVIDENCE 6)', async () => {
  const userId = await connectedUser();
  await createCampaign(userId, 'c');
  await queueFault({ type: 'rate_limit', platform: 'x', retry_after_seconds: 1 });
  const worker = makeWorker();

  const before = Date.now();
  await worker.processBatch();
  const xRow = (await posts()).find((r) => r.platform === 'x')!;
  expect(xRow.status).toBe('queued');
  expect(xRow.lastError).toBe('rate_limited: retry after 1s');
  expect(xRow.nextAttemptAt.getTime() - before).toBeGreaterThanOrEqual(1_000);

  // Straight away: nothing to do for X.
  expect((await worker.processBatch()).claimed).toBe(0);

  await sleep(Math.max(0, xRow.nextAttemptAt.getTime() - Date.now()) + 50);
  expect((await worker.processBatch()).accepted).toBe(1);
  const xResults = results.filter((r) => r.platform === 'x').map((r) => r.result.kind);
  expect(xResults).toEqual(['rate_limited', 'accepted']);
});

it('503 then success: retried with backoff and the same key', async () => {
  const userId = await connectedUser();
  await createCampaign(userId, 'c');
  await queueFault({ type: 'server_error', platform: 'instagram', status: 503 });

  await runUntilIdle(makeWorker());

  const insta = results.filter((r) => r.platform === 'instagram').map((r) => r.result);
  expect(insta.map((r) => r.kind)).toEqual(['retryable_error', 'accepted']);
  // The 503 fired before the key was recorded, so the retry made the post for real.
  expect(insta[1]).toMatchObject({ replayed: false });
});
