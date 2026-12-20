import { PlatformTokenClient } from '../../src/publishers/PlatformTokenClient';

const NOW = new Date('2026-12-20T10:00:00.000Z');

function client(respond: (body: Record<string, unknown>) => Response | Promise<Response>) {
  const sent: Record<string, unknown>[] = [];
  const fetchFn = (async (_url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    return respond(body);
  }) as unknown as typeof fetch;
  const c = new PlatformTokenClient({
    baseUrl: 'http://platform.test/',
    clientId: 'cid',
    clientSecret: 'csecret',
    timeoutMs: 1_000,
    fetchFn,
    now: () => NOW,
  });
  return { c, sent };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('PlatformTokenClient.refresh', () => {
  it('sends the refresh grant with client credentials and returns the rotated pair', async () => {
    const { c, sent } = client(() =>
      json(200, { access_token: 'AT2', refresh_token: 'RT2', token_type: 'Bearer', expires_in: 3600 }),
    );
    const result = await c.refresh('RT1');

    expect(sent).toEqual([{ grant_type: 'refresh_token', refresh_token: 'RT1', client_id: 'cid', client_secret: 'csecret' }]);
    expect(result).toEqual({
      kind: 'refreshed',
      tokens: { accessToken: 'AT2', refreshToken: 'RT2', accessTokenExpiresAt: new Date('2026-12-20T11:00:00.000Z') },
    });
  });

  it('400 invalid_grant and 401 invalid_client mean the user must reconnect', async () => {
    expect(await client(() => json(400, { error: { code: 'invalid_grant', message: 'x' } })).c.refresh('RT')).toEqual({
      kind: 'invalid_grant',
    });
    expect(await client(() => json(401, { error: { code: 'invalid_client', message: 'x' } })).c.refresh('RT')).toEqual({
      kind: 'invalid_grant',
    });
  });

  it('5xx, 429, a bad body or a network error are retryable, and never echo the token', async () => {
    const results = [
      await client(() => json(503, {})).c.refresh('RT-secret'),
      await client(() => json(429, {})).c.refresh('RT-secret'),
      await client(() => json(200, { nope: true })).c.refresh('RT-secret'),
      await client(() => {
        throw new TypeError('fetch failed');
      }).c.refresh('RT-secret'),
    ];
    for (const r of results) expect(r.kind).toBe('retryable_error');
    expect(JSON.stringify(results)).not.toContain('RT-secret');
  });
});

describe('PlatformTokenClient.exchangeCode', () => {
  it('sends the authorization_code grant with client credentials and returns the first pair', async () => {
    const { c, sent } = client(() =>
      json(200, { access_token: 'AT1', refresh_token: 'RT1', token_type: 'Bearer', expires_in: 600 }),
    );
    const result = await c.exchangeCode('code-123');

    expect(sent).toEqual([{ grant_type: 'authorization_code', code: 'code-123', client_id: 'cid', client_secret: 'csecret' }]);
    expect(result).toEqual({
      kind: 'refreshed',
      tokens: { accessToken: 'AT1', refreshToken: 'RT1', accessTokenExpiresAt: new Date('2026-12-20T10:10:00.000Z') },
    });
  });

  it('401 invalid_client is a rejection; 503 is retryable with its own error code', async () => {
    expect(await client(() => json(401, {})).c.exchangeCode('c')).toEqual({ kind: 'invalid_grant' });
    expect(await client(() => json(503, {})).c.exchangeCode('c')).toEqual({
      kind: 'retryable_error',
      code: 'token_exchange_http_503',
    });
  });
});
