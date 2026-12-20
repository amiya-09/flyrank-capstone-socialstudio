import sharp from 'sharp';
import request from 'supertest';
import { createApp } from '../../src/app';
import { connectTestDb, createUser, truncateAll } from './helpers';

const prisma = connectTestDb();
const app = createApp({ prisma });

let imageBase64: string;
beforeAll(async () => {
  const png = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#3366cc' } })
    .png()
    .toBuffer();
  imageBase64 = png.toString('base64');
});
beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

function body(overrides: Record<string, unknown> = {}) {
  return {
    captions: {
      shared: { hook: 'Five ways to ship faster', link: 'https://blog.example.com/ship-faster', hashtags: ['dev', 'shipping'] },
      platforms: { instagram: { body: 'A longer story for Instagram.' } },
    },
    image_base64: imageBase64,
    ...overrides,
  };
}

function post(userId: string, key: string | undefined, payload: unknown) {
  const req = request(app).post('/v1/campaigns').set('X-User-Id', userId);
  if (key !== undefined) req.set('Idempotency-Key', key);
  return req.send(payload as object);
}

const counts = async () => ({
  campaigns: await prisma.campaign.count(),
  posts: await prisma.socialPost.count(),
  keys: await prisma.idempotencyKey.count(),
});

describe('POST /v1/campaigns', () => {
  it('creates one queued post per platform, with platform captions and resized images', async () => {
    const userId = await createUser(prisma);
    const res = await post(userId, 'key-1', body());

    expect(res.status).toBe(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(res.body.posts.map((p: { platform: string }) => p.platform).sort()).toEqual(['instagram', 'x']);
    for (const p of res.body.posts) {
      expect(p).toMatchObject({ status: 'queued', attempts: 0, external_post_id: null, last_error: null });
      expect(p).not.toHaveProperty('media');
    }
    const x = res.body.posts.find((p: { platform: string }) => p.platform === 'x');
    expect(x.caption).toContain('https://blog.example.com/ship-faster');

    const rows = await prisma.socialPost.findMany({ where: { campaignId: res.body.id } });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.userId).toBe(userId);
      const meta = await sharp(Buffer.from(row.media!)).metadata();
      expect([meta.width, meta.height]).toEqual(row.platform === 'x' ? [1600, 900] : [1080, 1080]);
    }
  });

  it('stores scheduled_at, and the worker may first try at that time', async () => {
    const userId = await createUser(prisma);
    const res = await post(userId, 'k', body({ scheduled_at: '2030-01-02T09:00:00+05:30' }));
    expect(res.status).toBe(201);
    expect(res.body.scheduled_at).toBe('2030-01-02T03:30:00.000Z');
    const rows = await prisma.socialPost.findMany();
    for (const row of rows) {
      expect(row.scheduledAt.toISOString()).toBe('2030-01-02T03:30:00.000Z');
      expect(row.nextAttemptAt.toISOString()).toBe('2030-01-02T03:30:00.000Z');
    }
  });

  it('only makes posts for the platforms asked for', async () => {
    const userId = await createUser(prisma);
    const res = await post(userId, 'k', body({ platforms: ['x'] }));
    expect(res.status).toBe(201);
    expect(res.body.posts).toHaveLength(1);
    expect(res.body.posts[0].platform).toBe('x');
  });

  describe('idempotency (client -> our API)', () => {
    it('same key + same body: the first response again, and nothing new is saved', async () => {
      const userId = await createUser(prisma);
      const first = await post(userId, 'key-1', body());
      const second = await post(userId, 'key-1', body());

      expect(second.status).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.body).toEqual(first.body);
      expect(await counts()).toEqual({ campaigns: 1, posts: 2, keys: 1 });
    });

    it('same body with keys in a different order counts as the same request', async () => {
      const userId = await createUser(prisma);
      const first = await post(userId, 'key-1', body());
      const { captions, image_base64 } = body();
      const reordered = { image_base64, captions: { platforms: captions.platforms, shared: captions.shared } };
      const second = await post(userId, 'key-1', reordered);

      expect(second.status).toBe(201);
      expect(second.body.id).toBe(first.body.id);
    });

    it('same key + different body: 422 idempotency_key_reuse, nothing new is saved', async () => {
      const userId = await createUser(prisma);
      await post(userId, 'key-1', body());
      const res = await post(userId, 'key-1', body({ platforms: ['x'] }));

      expect(res.status).toBe(422);
      expect(res.body).toEqual({ error: { code: 'idempotency_key_reuse', message: expect.any(String) } });
      expect(await counts()).toEqual({ campaigns: 1, posts: 2, keys: 1 });
    });

    it('10 requests with the same key at the same time create exactly one campaign', async () => {
      const userId = await createUser(prisma);
      const results = await Promise.all(Array.from({ length: 10 }, () => post(userId, 'race', body())));

      expect(results.map((r) => r.status)).toEqual(Array(10).fill(201));
      expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
      expect(results.filter((r) => r.headers['idempotent-replayed'] !== 'true')).toHaveLength(1);
      expect(await counts()).toEqual({ campaigns: 1, posts: 2, keys: 1 });
    });

    it('keys belong to one user: the same key from another user is a new campaign', async () => {
      const alice = await createUser(prisma);
      const bob = await createUser(prisma);
      const a = await post(alice, 'shared-key', body());
      const b = await post(bob, 'shared-key', body());

      expect(b.status).toBe(201);
      expect(b.headers['idempotent-replayed']).toBeUndefined();
      expect(b.body.id).not.toBe(a.body.id);
      expect(await counts()).toEqual({ campaigns: 2, posts: 4, keys: 2 });
    });

    it('a request that fails validation is not stored, so it can be fixed and resent with the same key', async () => {
      const userId = await createUser(prisma);
      const bad = await post(userId, 'key-1', body({ image_base64: 'bm90IGFuIGltYWdl' })); // "not an image"
      expect(bad.status).toBe(400);
      expect(bad.body.error.code).toBe('invalid_image');
      expect(await counts()).toEqual({ campaigns: 0, posts: 0, keys: 0 });

      const good = await post(userId, 'key-1', body());
      expect(good.status).toBe(201);
      expect(good.headers['idempotent-replayed']).toBeUndefined();
    });
  });

  describe('rejects bad requests', () => {
    it('401 without X-User-Id, with a malformed one, or with an unknown user', async () => {
      const noHeader = await request(app).post('/v1/campaigns').set('Idempotency-Key', 'k').send(body());
      const malformed = await post('not-a-uuid', 'k', body());
      const unknown = await post('00000000-0000-4000-8000-000000000000', 'k', body());
      for (const res of [noHeader, malformed, unknown]) {
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('unauthenticated');
      }
    });

    it('400 missing_idempotency_key', async () => {
      const userId = await createUser(prisma);
      const res = await post(userId, undefined, body());
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('missing_idempotency_key');
    });

    it('400 invalid_request for a bad body (unknown field, bad base64, repeated platform, bad date)', async () => {
      const userId = await createUser(prisma);
      for (const bad of [
        body({ surprise: true }),
        body({ image_base64: 'data:image/png;base64,AAAA' }),
        body({ platforms: ['x', 'x'] }),
        body({ platforms: ['tiktok'] }),
        body({ scheduled_at: 'tomorrow' }),
        body({ captions: { shared: { hook: '', link: 'https://a.b' } } }),
      ]) {
        const res = await post(userId, 'k', bad);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('invalid_request');
      }
      expect(await counts()).toEqual({ campaigns: 0, posts: 0, keys: 0 });
    });
  });
});

describe('GET /v1/campaigns/:id', () => {
  it('returns the campaign and each post status to its owner', async () => {
    const userId = await createUser(prisma);
    const created = await post(userId, 'k', body());
    const res = await request(app).get(`/v1/campaigns/${created.body.id}`).set('X-User-Id', userId);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(created.body);
  });

  it("returns 404 for another user's campaign, a missing one, or a malformed id", async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    const created = await post(alice, 'k', body());

    for (const [user, id] of [
      [bob, created.body.id],
      [alice, '00000000-0000-4000-8000-000000000000'],
      [alice, 'nope'],
    ]) {
      const res = await request(app).get(`/v1/campaigns/${id}`).set('X-User-Id', user);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
  });
});
