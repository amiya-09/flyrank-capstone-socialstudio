import type { Express } from 'express';
import request from 'supertest';
import { reset, state } from '../src/state';
import { buildApp, getTokens } from './helpers';

// reset() also cancels requests held open by a timeout fault.
beforeEach(() => reset());
afterEach(() => reset());

const body = { caption: 'Hello world', media_base64: 'aGVsbG8=' };

async function setup() {
  const { app } = buildApp();
  const { access_token } = await getTokens(app);
  return { app, token: access_token };
}

function publish(app: Express, token: string, key: string, platform = 'instagram', payload: object = body) {
  return request(app)
    .post(`/v1/${platform}/posts`)
    .set('Authorization', `Bearer ${token}`)
    .set('Idempotency-Key', key)
    .send(payload);
}

function queue(app: Express, fault: object) {
  return request(app).post('/__control/faults').send(fault);
}

describe('control API', () => {
  it('POST /__control/faults queues one fault with defaults and GET lists it', async () => {
    const { app } = buildApp();
    const res = await queue(app, { type: 'rate_limit' });
    expect(res.status).toBe(201);
    expect(res.body.queued).toEqual([
      {
        id: expect.stringMatching(/^fault_[0-9a-f]+$/),
        type: 'rate_limit',
        stage: 'after_authenticate',
        remaining: 1,
        platform: null,
        retry_after_seconds: 1,
      },
    ]);

    const list = await request(app).get('/__control/faults');
    expect(list.status).toBe(200);
    expect(list.body.faults).toEqual(res.body.queued);
  });

  it('accepts a list and keeps the order; defaults per type', async () => {
    const { app } = buildApp();
    const res = await queue(app, {
      faults: [{ type: 'server_error' }, { type: 'timeout', count: 2, platform: 'x' }],
    });
    expect(res.status).toBe(201);
    expect(res.body.queued).toMatchObject([
      { type: 'server_error', stage: 'after_validate', status: 503, remaining: 1 },
      { type: 'timeout', stage: 'after_create', hang_ms: 30000, remaining: 2, platform: 'x' },
    ]);
  });

  it.each([
    [{}, 'type'],
    [{ type: 'explode' }, 'type'],
    [{ type: 'server_error', status: 418 }, 'status'],
    [{ type: 'rate_limit', count: 0 }, 'count'],
    [{ type: 'rate_limit', stage: 'before_everything' }, 'stage'],
    [{ type: 'rate_limit', platform: 'facebook' }, 'platform'],
    [{ type: 'rate_limit', surprise: true }, 'surprise'],
    [{ faults: [] }, 'faults'],
  ])('rejects invalid fault %j -> 400', async (fault, field) => {
    const { app } = buildApp();
    const res = await queue(app, fault);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
    expect(res.body.error.message).toContain(field);
    expect(state.faults).toHaveLength(0);
  });

  it('DELETE /__control/faults clears faults but keeps posts and tokens', async () => {
    const { app, token } = await setup();
    await publish(app, token, 'k1').expect(201);
    await queue(app, { type: 'rate_limit', count: 5 });

    await request(app).delete('/__control/faults').expect(204);
    expect(state.faults).toHaveLength(0);
    expect(state.posts.size).toBe(1);
    await publish(app, token, 'k2').expect(201);
  });

  it('POST /__control/reset wipes tokens, posts, keys and faults', async () => {
    const { app, token } = await setup();
    await publish(app, token, 'k1').expect(201);
    await queue(app, { type: 'rate_limit' });

    await request(app).post('/__control/reset').expect(204);
    expect(state.posts.size).toBe(0);
    expect(state.idempotency.size).toBe(0);
    expect(state.faults).toHaveLength(0);
    const res = await publish(app, token, 'k1');
    expect(res.status).toBe(401);
  });
});

describe('rate_limit fault', () => {
  it('returns 429 with Retry-After, creates nothing, then the retry with the same key succeeds', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'rate_limit', retry_after_seconds: 7 }).expect(201);

    const first = await publish(app, token, 'k1');
    expect(first.status).toBe(429);
    expect(first.headers['retry-after']).toBe('7');
    expect(first.body.error.code).toBe('rate_limited');
    expect(state.posts.size).toBe(0);
    expect(state.idempotency.size).toBe(0);

    const retry = await publish(app, token, 'k1');
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
    expect(state.posts.size).toBe(1);
  });

  it('count fires the fault N times, then it leaves the queue', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'rate_limit', count: 3 });

    const statuses = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await publish(app, token, 'k1')).status);
    expect(statuses).toEqual([429, 429, 429, 201]);
    expect(state.faults).toHaveLength(0);
  });

  it('only fires for authenticated requests (a 401 does not consume it)', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'rate_limit' });

    await publish(app, 'bad-token', 'k1').expect(401);
    expect(state.faults).toHaveLength(1);
    await publish(app, token, 'k1').expect(429);
  });
});

describe('server_error fault', () => {
  it.each([500, 502, 503, 504])('after_validate %i: nothing stored, retry creates the post', async (status) => {
    const { app, token } = await setup();
    await queue(app, { type: 'server_error', status });

    const first = await publish(app, token, 'k1');
    expect(first.status).toBe(status);
    expect(first.body.error.message).toContain(String(status));
    expect(state.posts.size).toBe(0);
    expect(state.idempotency.size).toBe(0);

    await publish(app, token, 'k1').expect(201);
    expect(state.posts.size).toBe(1);
  });

  it('after_validate does not fire for an invalid body (400 wins, fault stays queued)', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'server_error' });
    await publish(app, token, 'k1', 'x', { caption: 'x'.repeat(281), media_base64: 'aA==' }).expect(400);
    expect(state.faults).toHaveLength(1);
  });

  it('after_create: post exists but caller gets 500; retry with same key replays the same post', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'server_error', status: 500, stage: 'after_create' });

    const first = await publish(app, token, 'k1');
    expect(first.status).toBe(500);
    expect(state.posts.size).toBe(1);
    const [created] = [...state.posts.values()];

    const retry = await publish(app, token, 'k1');
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(created!.id);
    expect(state.posts.size).toBe(1);
  });
});

describe('timeout fault', () => {
  it('after_create: client times out, post exists; retry with same key replays it (no duplicate)', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'timeout', hang_ms: 60_000 });

    // The server holds the request; the client gives up after 100 ms.
    await expect(publish(app, token, 'k1').timeout(100)).rejects.toMatchObject({ timeout: 100 });
    expect(state.posts.size).toBe(1);
    const [created] = [...state.posts.values()];

    const retry = await publish(app, token, 'k1');
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(retry.body.id).toBe(created!.id);
    expect(state.posts.size).toBe(1);
  });

  it('hang_ms 0 drops the connection with no response', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'timeout', hang_ms: 0 });
    await expect(publish(app, token, 'k1')).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(state.posts.size).toBe(1);
    expect(state.hungRequests.size).toBe(0);
  });

  it('after_validate: connection dropped before anything is stored; retry creates the post', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'timeout', stage: 'after_validate', hang_ms: 0 });
    await expect(publish(app, token, 'k1')).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(state.posts.size).toBe(0);
    expect(state.idempotency.size).toBe(0);

    const retry = await publish(app, token, 'k1');
    expect(retry.status).toBe(201);
    expect(retry.headers['idempotent-replayed']).toBeUndefined();
  });

  it('reset() closes requests still being held', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'timeout', hang_ms: 60_000 });
    const pending = publish(app, token, 'k1').then(
      () => 'answered',
      (err: NodeJS.ErrnoException) => err.code,
    );
    // Wait until the server is holding the request, without sleeping blindly.
    while (state.hungRequests.size === 0) await new Promise((r) => setImmediate(r));

    await request(app).post('/__control/reset').expect(204);
    await expect(pending).resolves.toBe('ECONNRESET');
    expect(state.hungRequests.size).toBe(0);
  });
});

describe('matching rules', () => {
  it('platform filter: an x fault does not fire on instagram', async () => {
    const { app, token } = await setup();
    await queue(app, { type: 'rate_limit', platform: 'x' });

    await publish(app, token, 'ig-1', 'instagram').expect(201);
    await publish(app, token, 'x-1', 'x').expect(429);
  });

  it('faults fire in FIFO order across one request', async () => {
    const { app, token } = await setup();
    await queue(app, {
      faults: [
        { type: 'server_error', status: 502 },
        { type: 'server_error', status: 503 },
      ],
    });
    expect((await publish(app, token, 'k1')).status).toBe(502);
    expect((await publish(app, token, 'k1')).status).toBe(503);
    expect((await publish(app, token, 'k1')).status).toBe(201);
  });

  it('a replay still passes through after_authenticate, so a 429 can hit it', async () => {
    const { app, token } = await setup();
    await publish(app, token, 'k1').expect(201);
    await queue(app, { type: 'rate_limit' });
    await publish(app, token, 'k1').expect(429);
    const replay = await publish(app, token, 'k1');
    expect(replay.status).toBe(201);
    expect(replay.headers['idempotent-replayed']).toBe('true');
  });
});
