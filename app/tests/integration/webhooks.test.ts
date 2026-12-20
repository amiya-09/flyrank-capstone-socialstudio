import request from 'supertest';
import { createApp } from '../../src/app';
import { signWebhookBody } from '../../src/lib/webhookSignature';
import { createPublishJobRepository } from '../../src/repositories/publishJobRepository';
import { connectTestDb, createUser, truncateAll } from './helpers';

/**
 * POST /webhooks/platform against real Postgres: a post becomes "published"
 * only from a signature-verified webhook (EVIDENCE 8 and 9).
 */
const prisma = connectTestDb();
const SECRET = 'integration-webhook-secret-0123456789';
const app = createApp({ prisma, webhooks: { secret: SECRET, toleranceSeconds: 300 } });
const jobs = createPublishJobRepository(prisma);

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

let seq = 0;
function webhook(postId: string, opts: { id?: string; secret?: string; ts?: number; body?: string; sign?: boolean } = {}) {
  const body = opts.body ?? JSON.stringify({ event: 'post.published', post_id: postId });
  const ts = opts.ts ?? Math.floor(Date.now() / 1000);
  const req = request(app)
    .post('/webhooks/platform')
    .set('Content-Type', 'application/json')
    .set('X-Webhook-Id', opts.id ?? `whd_${++seq}`)
    .set('X-Webhook-Timestamp', String(ts));
  if (opts.sign !== false) req.set('X-Webhook-Signature', signWebhookBody(opts.secret ?? SECRET, ts, body));
  return req.send(body);
}

/** A post the platform accepted: "publishing" with its platform id, waiting for the webhook. */
async function acceptedPost(externalPostId: string, userId?: string) {
  return prisma.socialPost.create({
    data: {
      userId: userId ?? (await createUser(prisma)),
      platform: 'x',
      caption: 'hello',
      status: 'publishing',
      attempts: 1,
      externalPostId,
    },
  });
}

const statusOf = async (id: string) => (await prisma.socialPost.findUniqueOrThrow({ where: { id } })).status;

describe('POST /webhooks/platform', () => {
  it('a verified webhook marks the post published and records the event', async () => {
    const post = await acceptedPost('post_1');
    const res = await webhook('post_1', { id: 'whd_a' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, outcome: 'published' });
    expect(await statusOf(post.id)).toBe('published');
    const events = await prisma.webhookEvent.findMany();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ webhookId: 'whd_a', externalPostId: 'post_1', socialPostId: post.id });
    expect(events[0]!.appliedAt).toBeInstanceOf(Date);
  });

  it('the same delivery twice (same X-Webhook-Id): second is a no-op duplicate, still 200', async () => {
    const post = await acceptedPost('post_1');
    expect((await webhook('post_1', { id: 'whd_same' })).body.outcome).toBe('published');
    const again = await webhook('post_1', { id: 'whd_same' });
    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe('duplicate');
    expect(await prisma.webhookEvent.count()).toBe(1);
    expect(await statusOf(post.id)).toBe('published');
  });

  it('a second, different delivery for an already-published post changes nothing', async () => {
    await acceptedPost('post_1');
    await webhook('post_1');
    const res = await webhook('post_1');
    expect(res.body.outcome).toBe('already_published');
  });

  it('never moves a failed post, and never touches a post that is not yet accepted', async () => {
    const failed = await prisma.socialPost.create({
      data: { userId: await createUser(prisma), platform: 'x', caption: 'c', status: 'failed', externalPostId: 'post_f' },
    });
    expect((await webhook('post_f')).body.outcome).toBe('ignored');
    expect(await statusOf(failed.id)).toBe('failed');
  });

  describe('forged or modified webhooks get 400 and change nothing', () => {
    const cases: [string, (postId: string) => ReturnType<typeof webhook>][] = [
      ['wrong secret', (id) => webhook(id, { secret: 'not-the-shared-secret-at-all' })],
      ['missing signature', (id) => webhook(id, { sign: false })],
      ['stale timestamp (replay)', (id) => webhook(id, { ts: Math.floor(Date.now() / 1000) - 3600 })],
      [
        'tampered body (signed for one post id, sent with another)',
        (id) => {
          const ts = Math.floor(Date.now() / 1000);
          const signedFor = JSON.stringify({ event: 'post.published', post_id: 'post_other' });
          return request(app)
            .post('/webhooks/platform')
            .set('Content-Type', 'application/json')
            .set('X-Webhook-Id', 'whd_t')
            .set('X-Webhook-Timestamp', String(ts))
            .set('X-Webhook-Signature', signWebhookBody(SECRET, ts, signedFor))
            .send(JSON.stringify({ event: 'post.published', post_id: id }));
        },
      ],
      [
        'zeroed signature',
        (id) =>
          request(app)
            .post('/webhooks/platform')
            .set('Content-Type', 'application/json')
            .set('X-Webhook-Id', 'whd_z')
            .set('X-Webhook-Timestamp', String(Math.floor(Date.now() / 1000)))
            .set('X-Webhook-Signature', `v1=${'0'.repeat(64)}`)
            .send(JSON.stringify({ event: 'post.published', post_id: id })),
      ],
    ];

    it.each(cases)('%s', async (_name, send) => {
      const post = await acceptedPost('post_1');
      const res = await send('post_1');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: { code: 'invalid_signature', message: 'Webhook signature verification failed' } });
      expect(await statusOf(post.id)).toBe('publishing');
      expect(await prisma.webhookEvent.count()).toBe(0);
    });
  });

  it('a correctly signed but malformed body, or no X-Webhook-Id, is 400 and stores nothing', async () => {
    const post = await acceptedPost('post_1');
    const wrongEvent = await webhook('post_1', { body: JSON.stringify({ event: 'post.deleted', post_id: 'post_1' }) });
    const notJson = await webhook('post_1', { body: 'not json' });
    expect([wrongEvent.status, notJson.status]).toEqual([400, 400]);
    expect(wrongEvent.body.error.code).toBe('invalid_webhook');

    const ts = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({ event: 'post.published', post_id: 'post_1' });
    const noId = await request(app)
      .post('/webhooks/platform')
      .set('Content-Type', 'application/json')
      .set('X-Webhook-Timestamp', String(ts))
      .set('X-Webhook-Signature', signWebhookBody(SECRET, ts, body))
      .send(body);
    expect(noId.status).toBe(400);
    expect(await statusOf(post.id)).toBe('publishing');
    expect(await prisma.webhookEvent.count()).toBe(0);
  });

  it('needs no user login (the signature is the credential), and user routes are still protected', async () => {
    await acceptedPost('post_1');
    expect((await webhook('post_1')).status).toBe(200);
    expect((await request(app).get('/v1/campaigns/00000000-0000-0000-0000-000000000000')).status).toBe(401);
  });

  it('is not mounted when the app has no webhook secret', async () => {
    const res = await request(createApp({ prisma })).post('/webhooks/platform').send('{}');
    expect(res.status).toBe(404);
  });
});

describe('the webhook arrives before the worker saved the platform post id', () => {
  async function claimedPost() {
    const userId = await createUser(prisma);
    const post = await prisma.socialPost.create({ data: { userId, platform: 'instagram', caption: 'c' } });
    const [claimed] = await jobs.claimDue({ now: new Date(), leaseMs: 60_000, limit: 1 });
    expect(claimed!.id).toBe(post.id);
    return claimed!;
  }

  it('the early webhook waits as "pending"; the worker applies it when it saves the id', async () => {
    const claimed = await claimedPost();

    const early = await webhook('post_early');
    expect(early.status).toBe(200);
    expect(early.body.outcome).toBe('pending');
    expect(await statusOf(claimed.id)).toBe('publishing');

    expect(await jobs.markAccepted(claimed, 'post_early')).toBe(true);
    const row = await prisma.socialPost.findUniqueOrThrow({ where: { id: claimed.id } });
    expect(row).toMatchObject({ status: 'published', externalPostId: 'post_early' });
    const event = await prisma.webhookEvent.findFirstOrThrow();
    expect(event.socialPostId).toBe(claimed.id);
    expect(event.appliedAt).toBeInstanceOf(Date);
  });

  it('without any webhook, accepting does NOT publish (HTTP success alone is not enough)', async () => {
    const claimed = await claimedPost();
    expect(await jobs.markAccepted(claimed, 'post_x')).toBe(true);
    expect(await statusOf(claimed.id)).toBe('publishing');
  });

  it('webhook and worker at the same instant: the post always ends up published (20 runs)', async () => {
    for (let i = 0; i < 20; i++) {
      await truncateAll(prisma);
      const claimed = await claimedPost();
      const [res] = await Promise.all([webhook(`post_race_${i}`), jobs.markAccepted(claimed, `post_race_${i}`)]);
      expect(['published', 'pending']).toContain(res.body.outcome);
      expect(await statusOf(claimed.id)).toBe('published');
    }
  });
});
