import type { PublishResult } from '../../src/publishers/SocialPublisher';
import { connectTestDb, createUser, truncateAll } from './helpers';
import { connectAccount, createDuePost, TestClock, workerKit } from './workerHelpers';

const prisma = connectTestDb();
const T0 = Date.parse('2026-12-20T10:00:00.000Z');
let clock: TestClock;
let kit: ReturnType<typeof workerKit>;
let userId: string;

beforeEach(async () => {
  await truncateAll(prisma);
  clock = new TestClock(T0);
  kit = workerKit(prisma, clock);
  userId = await createUser(prisma);
  await connectAccount(kit.accounts, userId, 'x');
  await connectAccount(kit.accounts, userId, 'instagram');
});
afterAll(() => prisma.$disconnect());

const row = (id: string) => prisma.socialPost.findUniqueOrThrow({ where: { id } });
const at = (ms: number) => new Date(T0 + ms);
const serverError: PublishResult = { kind: 'retryable_error', code: 'http_503', message: 'unavailable' };

describe('publishing a due post', () => {
  it('claims it, publishes with key "{id}:{revision}", and stores the platform post id', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    const summary = await kit.makeWorker().processBatch();

    expect(summary).toEqual({ claimed: 1, accepted: 1, rescheduled: 0, failed: 0, skipped: 0 });
    expect(kit.platform.calls).toHaveLength(1);
    expect(kit.platform.calls[0]).toMatchObject({
      postId: post.id,
      idempotencyKey: `${post.id}:1`,
      caption: 'hello x',
      accessToken: 'AT-x-original',
    });
    // Accepted is NOT published: that needs the verified webhook.
    expect(await row(post.id)).toMatchObject({
      status: 'publishing',
      externalPostId: 'post_1',
      attempts: 1,
      leaseExpiresAt: null,
      lastError: null,
    });
  });

  it('leaves posts scheduled for later alone until their time comes', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(60_000));
    const worker = kit.makeWorker();

    expect((await worker.processBatch()).claimed).toBe(0);
    clock.advance(60_000);
    expect((await worker.processBatch()).accepted).toBe(1);
    expect((await row(post.id)).externalPostId).toBe('post_1');
  });

  it('a second batch does not publish an accepted post again', async () => {
    await createDuePost(prisma, userId, 'x', at(0));
    const worker = kit.makeWorker();
    await worker.processBatch();
    clock.advance(10 * 60_000); // well past the lease
    expect((await worker.processBatch()).claimed).toBe(0);
    expect(kit.platform.calls).toHaveLength(1);
  });
});

describe('retries (EVIDENCE 5: retried after a timeout, still one post)', () => {
  it('a timeout after the platform created the post: the retry uses the SAME key and gets the original post', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    // The platform makes the post, but its answer never reaches us.
    kit.platform.next((req) => {
      kit.platform.accept(req);
      return { kind: 'retryable_error', code: 'timeout', message: 'no response within 10000 ms' };
    });
    const worker = kit.makeWorker();

    await worker.processBatch();
    const afterTimeout = await row(post.id);
    expect(afterTimeout).toMatchObject({ status: 'queued', attempts: 1, externalPostId: null });
    expect(afterTimeout.lastError).toMatch(/^timeout/);
    // Backoff for attempt 1 with base 2 s and random 0.5: 1 s + 0.5 * 1 s = 1.5 s.
    expect(afterTimeout.nextAttemptAt.toISOString()).toBe(at(1_500).toISOString());

    clock.advance(1_500);
    await worker.processBatch();

    expect(kit.platform.calls.map((c) => c.idempotencyKey)).toEqual([`${post.id}:1`, `${post.id}:1`]);
    expect(kit.platform.createdPosts).toBe(1);
    expect(await row(post.id)).toMatchObject({ status: 'publishing', externalPostId: 'post_1', attempts: 2 });
  });

  it('backs off exponentially between retryable errors, then gives up after maxAttempts', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    kit.platform.next(() => serverError, () => serverError, () => serverError, () => serverError);
    const worker = kit.makeWorker(); // maxAttempts 4

    const waits: number[] = [];
    for (let i = 0; i < 3; i++) {
      await worker.processBatch();
      const r = await row(post.id);
      const wait = r.nextAttemptAt.getTime() - clock.now().getTime();
      waits.push(wait);
      clock.advance(wait);
    }
    // 2 s, 4 s, 8 s bases, each 50-100% (random 0.5 -> 75%).
    expect(waits).toEqual([1_500, 3_000, 6_000]);

    await worker.processBatch();
    const final = await row(post.id);
    expect(final.status).toBe('failed');
    expect(final.attempts).toBe(4);
    expect(final.lastError).toMatch(/^gave_up after 4 attempts; last error http_503/);
  });

  it('a permanent error fails the post at once, with the reason', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    kit.platform.next(() => ({ kind: 'permanent_error', code: 'invalid_request', message: 'caption too long' }));
    await kit.makeWorker().processBatch();
    expect(await row(post.id)).toMatchObject({ status: 'failed', lastError: 'invalid_request: caption too long' });
  });
});

describe('rate limits (EVIDENCE 6: honour Retry-After and back off)', () => {
  it('on 429 the post waits exactly Retry-After, the attempt is not used up, and the platform is paused', async () => {
    const first = await createDuePost(prisma, userId, 'x', at(-3));
    const second = await createDuePost(prisma, userId, 'x', at(-2));
    const insta = await createDuePost(prisma, userId, 'instagram', at(-1));
    kit.platform.next(() => ({ kind: 'rate_limited', retryAfterSeconds: 30 }));
    const worker = kit.makeWorker();

    const summary = await worker.processBatch();
    expect(summary).toMatchObject({ claimed: 3, accepted: 1, rescheduled: 2 });

    // X was called once (the 429). The second X post was not sent at all.
    expect(kit.platform.calls.map((c) => c.postId).sort()).toEqual([first.id, insta.id].sort());
    for (const id of [first.id, second.id]) {
      const r = await row(id);
      expect(r).toMatchObject({ status: 'queued', attempts: 0 });
      expect(r.nextAttemptAt.toISOString()).toBe(at(30_000).toISOString());
      expect(r.lastError).toMatch(/^rate_limited/);
    }
    // Instagram was not affected.
    expect((await row(insta.id)).externalPostId).not.toBeNull();

    // One second early: nothing for X is claimed.
    clock.advance(29_000);
    expect((await worker.processBatch()).claimed).toBe(0);

    clock.advance(1_000);
    expect((await worker.processBatch()).accepted).toBe(2);
    expect(kit.platform.createdPosts).toBe(3);
  });

  it('while a platform is paused, newly due posts for it are not even claimed', async () => {
    await createDuePost(prisma, userId, 'x', at(0));
    kit.platform.next(() => ({ kind: 'rate_limited', retryAfterSeconds: 60 }));
    const worker = kit.makeWorker();
    await worker.processBatch();

    clock.advance(5_000);
    const late = await createDuePost(prisma, userId, 'x', at(5_000));
    expect((await worker.processBatch()).claimed).toBe(0);
    expect((await row(late.id)).status).toBe('queued');
    expect(kit.platform.calls).toHaveLength(1);
  });
});

describe('tokens', () => {
  it('on token_expired: refresh, save the rotated pair encrypted, retry with the same key', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    kit.platform.next(() => ({ kind: 'auth_expired' }));
    const worker = kit.makeWorker();

    await worker.processBatch();
    expect(kit.tokens.refreshCalls).toEqual(['RT-x-original']);
    expect(await kit.accounts.getTokens(userId, 'x')).toMatchObject({
      accessToken: 'AT-refreshed-1',
      refreshToken: 'RT-refreshed-1',
    });
    expect(await row(post.id)).toMatchObject({ status: 'queued', lastError: expect.stringMatching(/^auth_expired/) });

    await worker.processBatch();
    expect(kit.platform.calls.map((c) => [c.idempotencyKey, c.accessToken])).toEqual([
      [`${post.id}:1`, 'AT-x-original'],
      [`${post.id}:1`, 'AT-refreshed-1'],
    ]);
    expect((await row(post.id)).externalPostId).toBe('post_1');
  });

  it('refreshes first when the access token is about to expire', async () => {
    await connectAccount(kit.accounts, userId, 'x', at(30_000)); // inside the 60 s window
    await createDuePost(prisma, userId, 'x', at(0));
    await kit.makeWorker().processBatch();

    expect(kit.tokens.refreshCalls).toEqual(['RT-x-original']);
    expect(kit.platform.calls[0]?.accessToken).toBe('AT-refreshed-1');
  });

  it('a rejected refresh token fails the post with reauth_required', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    kit.platform.next(() => ({ kind: 'auth_expired' }));
    kit.tokens.answer = () => ({ kind: 'invalid_grant' });
    await kit.makeWorker().processBatch();
    expect(await row(post.id)).toMatchObject({ status: 'failed', lastError: expect.stringMatching(/^reauth_required/) });
  });

  it('no connected account, or no image: failed with a clear reason, nothing sent', async () => {
    const otherUser = await createUser(prisma);
    const noAccount = await createDuePost(prisma, otherUser, 'x', at(0));
    const noMedia = await createDuePost(prisma, userId, 'instagram', at(0), { media: null });
    await kit.makeWorker().processBatch();

    expect((await row(noAccount.id)).lastError).toMatch(/^no_connected_account/);
    expect((await row(noMedia.id)).lastError).toMatch(/^missing_media/);
    expect(kit.platform.calls).toHaveLength(0);
  });

  it("uses each post's own user's token, never another user's", async () => {
    const bob = await createUser(prisma);
    await kit.accounts.saveTokens(bob, 'x', {
      accessToken: 'AT-bob',
      refreshToken: 'RT-bob',
      accessTokenExpiresAt: new Date('2030-01-01T00:00:00Z'),
    });
    const alicePost = await createDuePost(prisma, userId, 'x', at(0));
    const bobPost = await createDuePost(prisma, bob, 'x', at(-1));
    await kit.makeWorker().processBatch();

    const tokenFor = (id: string) => kit.platform.calls.find((c) => c.postId === id)?.accessToken;
    expect(tokenFor(alicePost.id)).toBe('AT-x-original');
    expect(tokenFor(bobPost.id)).toBe('AT-bob');
  });
});

describe('durability (EVIDENCE 7: a crash mid-batch resumes without double-posting)', () => {
  it('a worker that dies mid-batch: after the lease, another worker finishes the batch with the same keys', async () => {
    const posts: { id: string }[] = [];
    for (let i = 0; i < 5; i++) posts.push(await createDuePost(prisma, userId, 'x', at(i - 10)));

    // Worker A publishes 2 posts fine. On the 3rd, the platform creates the
    // post, and then worker A "dies" (the call never returns, nothing is written).
    let release!: () => void;
    const never = new Promise<void>((resolve) => (release = resolve));
    kit.platform.next(kit.platform.accept, kit.platform.accept, async (req) => {
      kit.platform.accept(req);
      await never;
      return { kind: 'retryable_error', code: 'timeout', message: 'process was killed' };
    });
    const workerA = kit.makeWorker();
    const batchA = workerA.processBatch(); // not awaited: A is "dead"
    await waitFor(() => kit.platform.calls.length === 3);

    const statuses = async () => (await prisma.socialPost.findMany({ orderBy: { nextAttemptAt: 'asc' } })).map((p) => p.status);
    expect(await statuses()).toEqual(['publishing', 'publishing', 'publishing', 'publishing', 'publishing']);

    // Before A's lease runs out, nobody else may touch its posts.
    const workerB = kit.makeWorker();
    clock.advance(59_000);
    expect((await workerB.processBatch()).claimed).toBe(0);

    // After the lease: B claims the 3 posts that have no platform post id.
    // The 2 that A finished (external_post_id set) are NOT claimed again.
    clock.advance(2_000);
    const summary = await workerB.processBatch();
    expect(summary).toMatchObject({ claimed: 3, accepted: 3 });

    // 5 posts, 5 platform posts. The 3rd post was sent twice with the same key
    // and the platform replayed it instead of making a 6th.
    expect(kit.platform.createdPosts).toBe(5);
    const keysSent = kit.platform.calls.map((c) => c.idempotencyKey);
    expect(keysSent).toHaveLength(6);
    expect(new Set(keysSent).size).toBe(5);
    expect(keysSent.filter((k) => k === `${posts[2]!.id}:1`)).toHaveLength(2);

    const rows = await prisma.socialPost.findMany();
    expect(rows.every((r) => r.status === 'publishing' && r.externalPostId)).toBe(true);
    expect(new Set(rows.map((r) => r.externalPostId)).size).toBe(5);

    // If "dead" worker A wakes up late: its write for the 3rd post is ignored
    // (attempts moved on), and it does not start posts 4 and 5 (its lease is gone).
    release();
    const lateA = await batchA;
    expect(lateA).toMatchObject({ accepted: 2, skipped: 3 });
    expect(kit.platform.calls).toHaveLength(6);
    expect((await row(posts[2]!.id)).externalPostId).toBe('post_3');
  });

  it('two workers claiming at the same moment never get the same post', async () => {
    for (let i = 0; i < 20; i++) await createDuePost(prisma, userId, i % 2 ? 'x' : 'instagram', at(i - 100));
    const claims = await Promise.all(
      Array.from({ length: 4 }, () => kit.jobs.claimDue({ now: clock.now(), leaseMs: 60_000, limit: 10 })),
    );
    const ids = claims.flat().map((c) => c.id);
    expect(ids).toHaveLength(20);
    expect(new Set(ids).size).toBe(20);
  });

  it('stale workers cannot overwrite: every write checks the attempt it claimed', async () => {
    const post = await createDuePost(prisma, userId, 'x', at(0));
    const [claimA] = await kit.jobs.claimDue({ now: clock.now(), leaseMs: 1_000, limit: 1 });
    clock.advance(2_000);
    const [claimB] = await kit.jobs.claimDue({ now: clock.now(), leaseMs: 1_000, limit: 1 });
    expect(claimA!.attempt).toBe(1);
    expect(claimB!.attempt).toBe(2);

    expect(await kit.jobs.markFailed(claimA!, 'stale')).toBe(false);
    expect(await kit.jobs.markAccepted(claimB!, 'post_9')).toBe(true);
    expect(await row(post.id)).toMatchObject({ status: 'publishing', externalPostId: 'post_9', attempts: 2 });
  });
});

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}
