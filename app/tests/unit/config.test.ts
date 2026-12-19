import { loadConfig } from '../../src/config';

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
