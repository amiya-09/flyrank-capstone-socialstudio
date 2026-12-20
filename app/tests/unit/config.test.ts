import { loadConfig, loadServerConfig, loadWorkerConfig } from '../../src/config';

const URL = 'postgresql://user:s3cret-pw@localhost:5432/db';
const KEY = 'MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY='; // 32 bytes, test-only
const BASE = { DATABASE_URL: URL, TOKEN_ENCRYPTION_KEY: KEY };

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig(BASE)).toEqual({
      PORT: 4000,
      LOG_LEVEL: 'info',
      DATABASE_URL: URL,
      PLATFORM_BASE_URL: 'http://localhost:4010',
      PUBLISH_TIMEOUT_MS: 10000,
      TOKEN_ENCRYPTION_KEY: KEY,
    });
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({ TOKEN_ENCRYPTION_KEY: KEY })).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-postgres URL and a bad PORT', () => {
    expect(() => loadConfig({ ...BASE, DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ ...BASE, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects a bad PLATFORM_BASE_URL and PUBLISH_TIMEOUT_MS', () => {
    expect(() => loadConfig({ ...BASE, PLATFORM_BASE_URL: 'ftp://x' })).toThrow(/PLATFORM_BASE_URL/);
    expect(() => loadConfig({ ...BASE, PUBLISH_TIMEOUT_MS: '5' })).toThrow(/PUBLISH_TIMEOUT_MS/);
  });

  it('requires a 32-byte base64 TOKEN_ENCRYPTION_KEY, and never echoes it', () => {
    expect(() => loadConfig({ DATABASE_URL: URL })).toThrow(/TOKEN_ENCRYPTION_KEY/);
    const short = 'c2hvcnQta2V5LTE2Ynl0ZXM='; // 16 bytes
    try {
      loadConfig({ DATABASE_URL: URL, TOKEN_ENCRYPTION_KEY: short });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).toMatch(/TOKEN_ENCRYPTION_KEY/);
      expect((err as Error).message).not.toContain(short);
    }
  });

  it('never puts values in the error message', () => {
    try {
      loadConfig({ ...BASE, PORT: '99999' });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).not.toContain('s3cret-pw');
      expect((err as Error).message).not.toContain('99999');
    }
  });
});

describe('loadWorkerConfig', () => {
  const WORKER = { ...BASE, PLATFORM_CLIENT_ID: 'cid', PLATFORM_CLIENT_SECRET: 'csecret' };

  it('applies worker defaults on top of the base config', () => {
    expect(loadWorkerConfig(WORKER)).toMatchObject({
      PLATFORM_CLIENT_ID: 'cid',
      WORKER_POLL_INTERVAL_MS: 1000,
      WORKER_BATCH_SIZE: 10,
      WORKER_LEASE_MS: 120000,
      WORKER_MAX_ATTEMPTS: 8,
      RETRY_BASE_DELAY_MS: 2000,
      RETRY_MAX_DELAY_MS: 300000,
    });
  });

  it('requires platform client credentials, without echoing values', () => {
    expect(() => loadWorkerConfig(BASE)).toThrow(/PLATFORM_CLIENT_ID.*PLATFORM_CLIENT_SECRET/);
  });

  it('rejects a lease that is not longer than the publish timeout', () => {
    expect(() => loadWorkerConfig({ ...WORKER, WORKER_LEASE_MS: '10000', PUBLISH_TIMEOUT_MS: '10000' })).toThrow(
      /WORKER_LEASE_MS/,
    );
  });
});

describe('loadServerConfig', () => {
  const SECRET = 'test-webhook-secret-not-real';

  it('requires WEBHOOK_SECRET and defaults the tolerance to 300 s', () => {
    expect(loadServerConfig({ ...BASE, WEBHOOK_SECRET: SECRET })).toMatchObject({
      WEBHOOK_SECRET: SECRET,
      WEBHOOK_TOLERANCE_SECONDS: 300,
    });
    expect(() => loadServerConfig(BASE)).toThrow(/WEBHOOK_SECRET/);
  });

  it('rejects a short secret without echoing it', () => {
    try {
      loadServerConfig({ ...BASE, WEBHOOK_SECRET: 'tooshort' });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).toMatch(/WEBHOOK_SECRET/);
      expect((err as Error).message).not.toContain('tooshort');
    }
  });

  it('does not require WEBHOOK_SECRET for the base config (the worker does not need it)', () => {
    expect(() => loadConfig(BASE)).not.toThrow();
  });
});
