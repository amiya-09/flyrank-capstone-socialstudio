import { DEFAULT_RETRY_AFTER_SECONDS, parseRetryAfter } from '../../src/publishers/retryAfter';

const NOW = new Date('2026-12-19T12:00:00Z');

describe('parseRetryAfter', () => {
  it('reads whole seconds', () => {
    expect(parseRetryAfter('0', NOW)).toBe(0);
    expect(parseRetryAfter('7', NOW)).toBe(7);
    expect(parseRetryAfter(' 120 ', NOW)).toBe(120);
  });

  it('reads an HTTP date as seconds from now, rounded up, never negative', () => {
    expect(parseRetryAfter('Sat, 19 Dec 2026 12:00:30 GMT', NOW)).toBe(30);
    expect(parseRetryAfter('Sat, 19 Dec 2026 11:59:00 GMT', NOW)).toBe(0);
  });

  it('falls back when missing or unreadable', () => {
    for (const bad of [null, undefined, '', 'abc', '-5', '1.5']) {
      expect(parseRetryAfter(bad, NOW)).toBe(DEFAULT_RETRY_AFTER_SECONDS);
    }
    expect(parseRetryAfter(null, NOW, 5)).toBe(5);
  });
});
