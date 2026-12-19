import type { TokenCipher } from '../crypto/tokenCipher';
import type { PrismaClient } from '../db/prisma';
import type { Platform } from '../generated/prisma/client';

/** Plain tokens, only ever held in memory. */
export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
}

/** What callers get back after a save: no tokens, not even encrypted ones. */
export interface SocialAccountSummary {
  id: string;
  userId: string;
  platform: Platform;
  accessTokenExpiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Data access for social_accounts. Tokens are encrypted here on the way in and
 * decrypted here on the way out, so plain tokens never reach the database and
 * no other code reads the encrypted columns.
 *
 * Every method takes userId first and filters on it; another user's account
 * looks exactly like a missing one (null).
 */
export interface SocialAccountRepository {
  /** Insert, or replace the tokens of, the user's account on this platform. */
  saveTokens(userId: string, platform: Platform, tokens: OAuthTokens): Promise<SocialAccountSummary>;
  getTokens(userId: string, platform: Platform): Promise<OAuthTokens | null>;
}

/**
 * The AAD context ties each ciphertext to its row and column. A value copied to
 * another user, platform, or column will not decrypt.
 */
export function tokenContext(userId: string, platform: Platform, field: 'access' | 'refresh'): string {
  return `social_accounts:${userId}:${platform}:${field}`;
}

const summarySelect = {
  id: true,
  userId: true,
  platform: true,
  accessTokenExpiresAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

export function createSocialAccountRepository(
  prisma: PrismaClient,
  cipher: TokenCipher,
): SocialAccountRepository {
  return {
    saveTokens(userId, platform, tokens) {
      const data = {
        accessTokenEncrypted: cipher.encrypt(tokens.accessToken, tokenContext(userId, platform, 'access')),
        refreshTokenEncrypted: cipher.encrypt(tokens.refreshToken, tokenContext(userId, platform, 'refresh')),
        accessTokenExpiresAt: tokens.accessTokenExpiresAt,
      };
      return prisma.socialAccount.upsert({
        where: { userId_platform: { userId, platform } },
        create: { userId, platform, ...data },
        update: data,
        select: summarySelect,
      });
    },

    async getTokens(userId, platform) {
      const row = await prisma.socialAccount.findUnique({
        where: { userId_platform: { userId, platform } },
        select: { accessTokenEncrypted: true, refreshTokenEncrypted: true, accessTokenExpiresAt: true },
      });
      if (!row) return null;
      return {
        accessToken: cipher.decrypt(row.accessTokenEncrypted, tokenContext(userId, platform, 'access')),
        refreshToken: cipher.decrypt(row.refreshTokenEncrypted, tokenContext(userId, platform, 'refresh')),
        accessTokenExpiresAt: row.accessTokenExpiresAt,
      };
    },
  };
}
