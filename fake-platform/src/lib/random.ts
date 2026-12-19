import { randomBytes } from 'node:crypto';

/** Opaque random id with a readable prefix, e.g. "post_3f9a...". */
export function randomId(prefix: string, bytes = 12): string {
  return `${prefix}_${randomBytes(bytes).toString('hex')}`;
}

/** Opaque random token. 32 bytes = 256 bits, base64url so it is header-safe. */
export function randomToken(): string {
  return randomBytes(32).toString('base64url');
}
