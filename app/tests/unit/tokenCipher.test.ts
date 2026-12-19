import { randomBytes } from 'node:crypto';
import { createTokenCipher, isValidEncryptionKey, TokenDecryptionError } from '../../src/crypto/tokenCipher';

const KEY = randomBytes(32).toString('base64');
const OTHER_KEY = randomBytes(32).toString('base64');
const TOKEN = 'at_9f8e7d6c5b4a-secret-token-value';
const CTX = 'social_accounts:user-1:x:access';

const cipher = createTokenCipher(KEY);

/** Replace one base64 part of "v1:iv:tag:ct" with a copy that has its first byte flipped. */
function flipByte(stored: string, partIndex: number): string {
  const parts = stored.split(':');
  const bytes = Buffer.from(parts[partIndex] ?? '', 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  parts[partIndex] = bytes.toString('base64');
  return parts.join(':');
}

describe('tokenCipher', () => {
  it('decrypts back to the original token', () => {
    expect(cipher.decrypt(cipher.encrypt(TOKEN, CTX), CTX)).toBe(TOKEN);
  });

  it('handles unicode tokens', () => {
    expect(cipher.decrypt(cipher.encrypt('tök€n-🔐', CTX), CTX)).toBe('tök€n-🔐');
  });

  it('stores "v1:<iv>:<tag>:<ciphertext>" with a 12-byte IV and 16-byte tag, and no plaintext', () => {
    const stored = cipher.encrypt(TOKEN, CTX);
    const [version = '', iv = '', tag = '', ct = ''] = stored.split(':');
    expect(version).toBe('v1');
    expect(Buffer.from(iv, 'base64')).toHaveLength(12);
    expect(Buffer.from(tag, 'base64')).toHaveLength(16);
    expect(Buffer.from(ct, 'base64').length).toBeGreaterThan(0);
    expect(stored).not.toContain(TOKEN);
    expect(stored).not.toContain(Buffer.from(TOKEN).toString('base64'));
  });

  it('uses a fresh random IV every time: same token, different output', () => {
    const outputs = new Set(Array.from({ length: 50 }, () => cipher.encrypt(TOKEN, CTX)));
    const ivs = new Set([...outputs].map((s) => s.split(':')[1]));
    expect(outputs.size).toBe(50);
    expect(ivs.size).toBe(50);
  });

  it.each([
    ['IV', 1],
    ['auth tag', 2],
    ['ciphertext', 3],
  ])('rejects a value whose %s was changed', (_name, part) => {
    const stored = cipher.encrypt(TOKEN, CTX);
    expect(() => cipher.decrypt(flipByte(stored, part), CTX)).toThrow(TokenDecryptionError);
  });

  it('rejects the wrong key', () => {
    const stored = cipher.encrypt(TOKEN, CTX);
    expect(() => createTokenCipher(OTHER_KEY).decrypt(stored, CTX)).toThrow(TokenDecryptionError);
  });

  it('rejects the wrong context (value copied to another row or column)', () => {
    const stored = cipher.encrypt(TOKEN, CTX);
    expect(() => cipher.decrypt(stored, 'social_accounts:user-2:x:access')).toThrow(TokenDecryptionError);
    expect(() => cipher.decrypt(stored, 'social_accounts:user-1:x:refresh')).toThrow(TokenDecryptionError);
  });

  it.each(['', 'plain-token', 'v2:a:b:c', 'v1:a:b', 'v1:::', 'v1:AAAA:AAAA:AAAA'])(
    'rejects malformed stored value %p',
    (bad) => {
      expect(() => cipher.decrypt(bad, CTX)).toThrow(TokenDecryptionError);
    },
  );

  it('error messages never contain the token, key or stored value', () => {
    const stored = cipher.encrypt(TOKEN, CTX);
    try {
      createTokenCipher(OTHER_KEY).decrypt(stored, CTX);
      throw new Error('should have thrown');
    } catch (err) {
      const message = (err as Error).message;
      expect(message).not.toContain(TOKEN);
      expect(message).not.toContain(KEY);
      expect(message).not.toContain(OTHER_KEY);
      expect(message).not.toContain(stored);
    }
  });

  it('refuses to encrypt an empty token', () => {
    expect(() => cipher.encrypt('', CTX)).toThrow(/empty/);
  });

  describe('key validation', () => {
    it('accepts 32 bytes of base64', () => {
      expect(isValidEncryptionKey(KEY)).toBe(true);
    });

    it.each([
      ['16 bytes', randomBytes(16).toString('base64')],
      ['64 bytes', randomBytes(64).toString('base64')],
      ['empty', ''],
      ['not base64', 'not a key at all, just some text!!!!!!!!!!!!'],
      ['hex instead of base64', randomBytes(32).toString('hex')],
    ])('rejects %s', (_name, key) => {
      expect(isValidEncryptionKey(key)).toBe(false);
      expect(() => createTokenCipher(key)).toThrow(/32 bytes/);
    });

    it('the key error does not echo the key', () => {
      const bad = randomBytes(16).toString('base64');
      expect(() => createTokenCipher(bad)).toThrow(expect.objectContaining({ message: expect.not.stringContaining(bad) }));
    });
  });
});
