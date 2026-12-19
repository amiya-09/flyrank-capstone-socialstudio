import request from 'supertest';
import { reset, state } from '../src/state';
import { buildApp, CLIENT_ID, CLIENT_SECRET, getTokens, TTL_SECONDS } from './helpers';

beforeEach(() => reset());

describe('POST /oauth/token', () => {
  it('authorization_code grant returns a Bearer token pair for a new account', async () => {
    const { app } = buildApp();
    const res = await request(app).post('/oauth/token').send({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code: 'abc',
    });

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toEqual({
      access_token: expect.any(String),
      refresh_token: expect.any(String),
      token_type: 'Bearer',
      expires_in: TTL_SECONDS,
    });
    expect(res.body.access_token).not.toBe(res.body.refresh_token);

    // A second exchange creates a different account.
    const second = await getTokens(app);
    const a = state.accessTokens.get(res.body.access_token)!.accountId;
    const b = state.accessTokens.get(second.access_token)!.accountId;
    expect(a).not.toBe(b);
  });

  it('accepts application/x-www-form-urlencoded', async () => {
    const { app } = buildApp();
    const res = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'authorization_code', client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: 'abc' });
    expect(res.status).toBe(200);
    expect(res.body.token_type).toBe('Bearer');
  });

  it('rejects an empty code with 400 invalid_request', async () => {
    const { app } = buildApp();
    const res = await request(app).post('/oauth/token').send({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      code: '',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_request');
  });

  it('refresh_token grant rotates: new pair, same account, old refresh token rejected', async () => {
    const { app } = buildApp();
    const first = await getTokens(app);

    const refreshed = await request(app).post('/oauth/token').send({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: first.refresh_token,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.access_token).not.toBe(first.access_token);
    expect(refreshed.body.refresh_token).not.toBe(first.refresh_token);
    expect(state.accessTokens.get(refreshed.body.access_token)!.accountId).toBe(
      state.accessTokens.get(first.access_token)!.accountId,
    );

    const reused = await request(app).post('/oauth/token').send({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: first.refresh_token,
    });
    expect(reused.status).toBe(400);
    expect(reused.body).toEqual({ error: { code: 'invalid_grant', message: expect.any(String) } });
  });

  it('unknown refresh token -> 400 invalid_grant', async () => {
    const { app } = buildApp();
    const res = await request(app).post('/oauth/token').send({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: 'not-a-real-token',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('invalid_grant');
  });

  it.each([
    ['wrong secret', { client_id: CLIENT_ID, client_secret: 'wrong' }],
    ['wrong client id', { client_id: 'wrong', client_secret: CLIENT_SECRET }],
    ['missing credentials', {}],
  ])('bad client credentials (%s) -> 401 invalid_client', async (_label, creds) => {
    const { app } = buildApp();
    const res = await request(app)
      .post('/oauth/token')
      .send({ grant_type: 'authorization_code', code: 'abc', ...creds });
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: { code: 'invalid_client', message: expect.any(String) } });
    expect(state.accessTokens.size).toBe(0);
  });

  it('unsupported grant_type -> 400 unsupported_grant_type', async () => {
    const { app } = buildApp();
    const res = await request(app)
      .post('/oauth/token')
      .send({ grant_type: 'password', client_id: CLIENT_ID, client_secret: CLIENT_SECRET });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('unsupported_grant_type');
  });
});
