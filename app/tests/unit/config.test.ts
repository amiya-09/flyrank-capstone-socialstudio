import { loadConfig } from '../../src/config';

const URL = 'postgresql://user:s3cret-pw@localhost:5432/db';

describe('loadConfig', () => {
  it('applies defaults', () => {
    expect(loadConfig({ DATABASE_URL: URL })).toEqual({
      PORT: 4000,
      LOG_LEVEL: 'info',
      DATABASE_URL: URL,
      PLATFORM_BASE_URL: 'http://localhost:4010',
      PUBLISH_TIMEOUT_MS: 10000,
    });
  });

  it('requires DATABASE_URL', () => {
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-postgres URL and a bad PORT', () => {
    expect(() => loadConfig({ DATABASE_URL: 'mysql://x' })).toThrow(/DATABASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: URL, PORT: 'abc' })).toThrow(/PORT/);
  });

  it('rejects a bad PLATFORM_BASE_URL and PUBLISH_TIMEOUT_MS', () => {
    expect(() => loadConfig({ DATABASE_URL: URL, PLATFORM_BASE_URL: 'ftp://x' })).toThrow(/PLATFORM_BASE_URL/);
    expect(() => loadConfig({ DATABASE_URL: URL, PUBLISH_TIMEOUT_MS: '5' })).toThrow(/PUBLISH_TIMEOUT_MS/);
  });

  it('never puts values in the error message', () => {
    try {
      loadConfig({ DATABASE_URL: URL, PORT: '99999' });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).not.toContain('s3cret-pw');
      expect((err as Error).message).not.toContain('99999');
    }
  });
});
