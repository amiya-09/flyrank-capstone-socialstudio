import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Locks and unlocks OAuth tokens before they touch the database.
 *
 * AES-256-GCM: a 32-byte key, a fresh random 12-byte IV for every encryption
 * (so the same token never encrypts to the same text twice), and a 16-byte
 * auth tag that makes any change to the stored value fail on decrypt.
 *
 * Stored format (one string): "v1:<iv>:<tag>:<ciphertext>", each part base64.
 * "v1" is the key version, so a new key can be introduced later without
 * guessing which key locked an old row.
 *
 * "context" is bound to the ciphertext as additional authenticated data (AAD).
 * It names where the value lives (for example "social_accounts:<user>:x:access"),
 * so an encrypted token copied into another user's row, or from the refresh
 * column into the access column, fails to decrypt.
 *
 * No error message ever includes a token, a key, or the stored value.
 */
export interface TokenCipher {
  encrypt(plaintext: string, context: string): string;
  decrypt(stored: string, context: string): string;
}

const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class TokenDecryptionError extends Error {
  constructor() {
    super('stored token could not be decrypted (wrong key, wrong context, or tampered value)');
    this.name = 'TokenDecryptionError';
  }
}

/**
 * True when the value is canonical base64 for exactly 32 bytes.
 * Node's base64 decoder skips invalid characters, so we re-encode and compare.
 */
export function isValidEncryptionKey(keyBase64: string): boolean {
  const key = Buffer.from(keyBase64, 'base64');
  return key.length === KEY_BYTES && key.toString('base64') === keyBase64;
}

export function createTokenCipher(keyBase64: string): TokenCipher {
  if (!isValidEncryptionKey(keyBase64)) {
    throw new Error(`token encryption key must be ${KEY_BYTES} bytes, base64-encoded`);
  }
  const key = Buffer.from(keyBase64, 'base64');

  return {
    encrypt(plaintext, context) {
      if (plaintext.length === 0) throw new Error('refusing to encrypt an empty token');
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(context, 'utf8'));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return [VERSION, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
    },

    decrypt(stored, context) {
      const parts = stored.split(':');
      const [version, ivB64, tagB64, ciphertextB64] = parts;
      if (
        parts.length !== 4 ||
        version !== VERSION ||
        ivB64 === undefined ||
        tagB64 === undefined ||
        ciphertextB64 === undefined
      ) {
        throw new TokenDecryptionError();
      }
      const iv = Buffer.from(ivB64, 'base64');
      const tag = Buffer.from(tagB64, 'base64');
      const ciphertext = Buffer.from(ciphertextB64, 'base64');
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES || ciphertext.length === 0) {
        throw new TokenDecryptionError();
      }
      try {
        const decipher = createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(context, 'utf8'));
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch {
        // Node's own message is generic, but we replace it so callers see one error type.
        throw new TokenDecryptionError();
      }
    },
  };
}
