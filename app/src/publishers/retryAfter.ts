/**
 * Reads an HTTP Retry-After header, which is either a number of seconds
 * ("120") or an HTTP date ("Wed, 21 Oct 2026 07:28:00 GMT").
 *
 * Returns whole seconds to wait (never negative), or `fallbackSeconds` when
 * the header is missing or cannot be read. Waiting too long is safe; hammering
 * a platform that asked us to slow down is not, so the fallback is generous.
 */
export const DEFAULT_RETRY_AFTER_SECONDS = 60;

export function parseRetryAfter(
  header: string | null | undefined,
  now: Date = new Date(),
  fallbackSeconds: number = DEFAULT_RETRY_AFTER_SECONDS,
): number {
  if (header === null || header === undefined) return fallbackSeconds;
  const value = header.trim();
  if (value === '') return fallbackSeconds;

  if (/^\d+$/.test(value)) return Number(value);

  // Only accept something that looks like a date, so "abc" or "-5" fall back.
  if (/[a-z]/i.test(value)) {
    const at = Date.parse(value);
    if (!Number.isNaN(at)) return Math.max(0, Math.ceil((at - now.getTime()) / 1000));
  }
  return fallbackSeconds;
}
