import request from 'supertest';
import { reset, state } from '../src/state';
import { buildApp, getTokens, TTL_SECONDS } from './helpers';

beforeEach(() => reset());

const body = { caption: 'Hello world', media_base64: 'aGVsbG8=' };

describe('POST /v1/:platform/posts', () => {
  it('creates a post and returns 201 { id, status, created_at }', async () => {
    const { app } = buildApp();
    const { access_token } = await getTokens(app);

    const res = await request(app)
      .post('/v1/instagram/posts')
      .set('Authorization', `Bearer ${access_token}`)
      .set('Idempotency-Key', 'key-1')
      .send(body);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.stringMatching(/^post_[0-9a-f]+$/),
      status: 'accepted',
      created_at: '2026-01-01T00:00:00.000Z',
    });
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(state.posts.size).toBe(1);
    const stored = state.posts.get(res.body.id)!;
    expect(stored).toMatchObject({ platform: 'instagram', caption: 'Hello world', idempotencyKey: 'key-1' });
  });

  it('unknown platform -> 404', async () => {
    const { app } = buildApp();
    const { access_token } = await getTokens(app);
    const res = await request(app)
      .post('/v1/facebook/posts')
      .set('Authorization', `Bearer ${access_token}`)
      .set('Idempotency-Key', 'k')
      .send(body);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('not_found');
  });

  describe('authentication', () => {
    it('missing token -> 401', async () => {
      const { app } = buildApp();
      const res = await request(app).post('/v1/x/posts').set('Idempotency-Key', 'k').send(body);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('invalid_token');
    });

    it('unknown token -> 401', async () => {
      const { app } = buildApp();
      const res = await request(app)
        .post('/v1/x/posts')
        .set('Authorization', 'Bearer nope')
        .set('Idempotency-Key', 'k')
        .send(body);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('invalid_token');
    });

    it('expired token -> 401 token_expired', async () => {
      const { app, clock } = buildApp();
      const { access_token } = await getTokens(app);
      clock.advanceSeconds(TTL_SECONDS);

      const res = await request(app)
        .post('/v1/x/posts')
        .set('Authorization', `Bearer ${access_token}`)
        .set('Idempotency-Key', 'k')
        .send(body);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: { code: 'token_expired', message: expect.any(String) } });
      expect(state.posts.size).toBe(0);
    });
  });

  describe('validation', () => {
    it('missing Idempotency-Key -> 400', async () => {
      const { app } = buildApp();
      const { access_token } = await getTokens(app);
      const res = await request(app)
        .post('/v1/x/posts')
        .set('Authorization', `Bearer ${access_token}`)
        .send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_request');
      expect(state.posts.size).toBe(0);
    });

    it.each([
      ['x', 280],
      ['instagram', 2200],
    ])('%s: caption at the limit (%i) is accepted, one over is 400', async (platform, limit) => {
      const { app } = buildApp();
      const { access_token } = await getTokens(app);
      const send = (caption: string, key: string) =>
        request(app)
          .post(`/v1/${platform}/posts`)
          .set('Authorization', `Bearer ${access_token}`)
          .set('Idempotency-Key', key)
          .send({ caption, media_base64: 'aGVsbG8=' });

      const ok = await send('a'.repeat(limit), 'at-limit');
      expect(ok.status).toBe(201);

      const tooLong = await send('a'.repeat(limit + 1), 'over-limit');
      expect(tooLong.status).toBe(400);
      expect(tooLong.body.error.code).toBe('invalid_request');
      expect(state.posts.size).toBe(1);
    });

    it('a failed validation is not stored: the same key works once the body is fixed', async () => {
      const { app } = buildApp();
      const { access_token } = await getTokens(app);
      const bad = await request(app)
        .post('/v1/x/posts')
        .set('Authorization', `Bearer ${access_token}`)
        .set('Idempotency-Key', 'reuse-me')
        .send({ caption: 'a'.repeat(281), media_base64: 'aGVsbG8=' });
      expect(bad.status).toBe(400);
      expect(state.idempotency.size).toBe(0);

      const good = await request(app)
        .post('/v1/x/posts')
        .set('Authorization', `Bearer ${access_token}`)
        .set('Idempotency-Key', 'reuse-me')
        .send(body);
      expect(good.status).toBe(201);
    });
  });

  describe('idempotency', () => {
    it('same key + same body replays the stored response with Idempotent-Replayed: true', async () => {
      const { app } = buildApp();
      const { access_token } = await getTokens(app);
      const send = () =>
        request(app)
          .post('/v1/x/posts')
          .set('Authorization', `Bearer ${access_token}`)
          .set('Idempotency-Key', 'same-key')
          .send(body);

      const first = await send();
      const second = await send();

      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.body).toEqual(first.body);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(state.posts.size).toBe(1);
    });

    it('same key + different body -> 422 idempotency_key_reuse', async () => {
      const { app } = buildApp();
      const { access_token } = await getTokens(app);
      const send = (caption: string) =>
        request(app)
          .post('/v1/x/posts')
          .set('Authorization', `Bearer ${access_token}`)
          .set('Idempotency-Key', 'k')
          .send({ caption, media_base64: 'aGVsbG8=' });

      expect((await send('first')).status).toBe(201);
      const reuse = await send('different');
      expect(reuse.status).toBe(422);
      expect(reuse.body).toEqual({ error: { code: 'idempotency_key_reuse', message: expect.any(String) } });
      expect(state.posts.size).toBe(1);
    });

    it('keys are scoped per account: two accounts can use the same key', async () => {
      const { app } = buildApp();
      const a = await getTokens(app);
      const b = await getTokens(app);
      for (const t of [a, b]) {
        const res = await request(app)
          .post('/v1/x/posts')
          .set('Authorization', `Bearer ${t.access_token}`)
          .set('Idempotency-Key', 'shared')
          .send(body);
        expect(res.status).toBe(201);
      }
      expect(state.posts.size).toBe(2);
    });

    it('two concurrent requests with the same key -> exactly one 201 and one 409, one post', async () => {
      const { app } = buildApp({ PROCESSING_DELAY_MS: 200 });
      const { access_token } = await getTokens(app);
      const send = () =>
        request(app)
          .post('/v1/instagram/posts')
          .set('Authorization', `Bearer ${access_token}`)
          .set('Idempotency-Key', 'concurrent')
          .send(body);

      const results = await Promise.all([send(), send()]);
      const statuses = results.map((r) => r.status).sort();

      expect(statuses).toEqual([201, 409]);
      const conflict = results.find((r) => r.status === 409)!;
      expect(conflict.body.error.code).toBe('request_in_progress');
      expect(state.posts.size).toBe(1);

      // Once the first finishes, a retry is a normal replay.
      const retry = await send();
      expect(retry.status).toBe(201);
      expect(retry.headers['idempotent-replayed']).toBe('true');
      expect(state.posts.size).toBe(1);
    });
  });

  it('malformed JSON -> 400 with the standard error body', async () => {
    const { app } = buildApp();
    const { access_token } = await getTokens(app);
    const res = await request(app)
      .post('/v1/x/posts')
      .set('Authorization', `Bearer ${access_token}`)
      .set('Idempotency-Key', 'k')
      .set('Content-Type', 'application/json')
      .send('{"caption":');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: { code: 'invalid_request', message: expect.any(String) } });
  });
});
