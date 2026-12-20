import { z } from 'zod';

export interface TokenClientOptions {
  /** Our fake platform. Never a real one. */
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  timeoutMs: number;
  fetchFn?: typeof fetch;
  now?: () => Date;
}

export interface RefreshedTokens {
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: Date;
}

export type RefreshResult =
  | { kind: 'refreshed'; tokens: RefreshedTokens }
  /** The refresh token is unknown or already used: the user must reconnect. */
  | { kind: 'invalid_grant' }
  /** Network trouble or 5xx: try again later. */
  | { kind: 'retryable_error'; code: string };

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

/**
 * Swaps a refresh token for a new access + refresh token pair at
 * POST /oauth/token. The platform rotates refresh tokens: the old one stops
 * working the moment this succeeds, so the caller must save the new pair.
 *
 * Never logs or returns token values in errors.
 */
export class PlatformTokenClient {
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(private readonly options: TokenClientOptions) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/oauth/token`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async refresh(refreshToken: string): Promise<RefreshResult> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      text = await response.text();
    } catch {
      return { kind: 'retryable_error', code: 'token_refresh_network_error' };
    }

    if (response.status === 200) {
      const parsed = TokenResponseSchema.safeParse(safeJson(text));
      if (!parsed.success) return { kind: 'retryable_error', code: 'token_refresh_invalid_response' };
      return {
        kind: 'refreshed',
        tokens: {
          accessToken: parsed.data.access_token,
          refreshToken: parsed.data.refresh_token,
          accessTokenExpiresAt: new Date(this.now().getTime() + parsed.data.expires_in * 1000),
        },
      };
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      return { kind: 'retryable_error', code: `token_refresh_http_${response.status}` };
    }
    // 400 invalid_grant, 401 invalid_client: retrying the same thing cannot help.
    return { kind: 'invalid_grant' };
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
