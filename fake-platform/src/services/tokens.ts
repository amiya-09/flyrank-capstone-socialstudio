import { createHash, timingSafeEqual } from 'node:crypto';
import type { Config } from '../config';
import type { Clock } from '../lib/clock';
import { randomId, randomToken } from '../lib/random';
import { AppError } from '../errors';
import { state } from '../state';

export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
}

export interface ClientCredentials {
  client_id?: string;
  client_secret?: string;
}

export interface TokenServiceDeps {
  config: Config;
  clock: Clock;
}

export type TokenService = ReturnType<typeof createTokenService>;

export function createTokenService({ config, clock }: TokenServiceDeps) {
  function issuePair(accountId: string): TokenResponse {
    const accessToken = randomToken();
    const refreshToken = randomToken();
    state.accessTokens.set(accessToken, {
      accountId,
      expiresAt: clock() + config.TOKEN_TTL_SECONDS * 1000,
    });
    state.refreshTokens.set(refreshToken, { accountId });
    return {
      access_token: accessToken,
      refresh_token: refreshToken,
      token_type: 'Bearer',
      expires_in: config.TOKEN_TTL_SECONDS,
    };
  }

  function assertClient({ client_id, client_secret }: ClientCredentials): void {
    const ok =
      safeEqual(client_id ?? '', config.CLIENT_ID) &&
      safeEqual(client_secret ?? '', config.CLIENT_SECRET);
    if (!ok) throw new AppError(401, 'invalid_client', 'Client authentication failed');
  }

  return {
    /** grant_type=authorization_code: any non-empty code gives a brand-new account. */
    exchangeAuthorizationCode(input: ClientCredentials & { code: string }): TokenResponse {
      assertClient(input);
      return issuePair(randomId('acct'));
    },

    /**
     * grant_type=refresh_token with rotation: the old refresh token is deleted
     * and a new pair is issued for the same account. No await between the
     * lookup and the delete, so one refresh token can only be used once.
     */
    refresh(input: ClientCredentials & { refresh_token: string }): TokenResponse {
      assertClient(input);
      const record = state.refreshTokens.get(input.refresh_token);
      if (!record) {
        throw new AppError(400, 'invalid_grant', 'Refresh token is invalid or already used');
      }
      state.refreshTokens.delete(input.refresh_token);
      return issuePair(record.accountId);
    },

    /** Checks an access token and returns the account it belongs to. */
    verifyAccessToken(token: string): { accountId: string } {
      const record = state.accessTokens.get(token);
      if (!record) throw new AppError(401, 'invalid_token', 'Access token is invalid');
      if (clock() >= record.expiresAt) {
        throw new AppError(401, 'token_expired', 'Access token has expired');
      }
      return { accountId: record.accountId };
    },
  };
}

/** Constant-time string comparison. Hashing first makes lengths equal. */
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}
