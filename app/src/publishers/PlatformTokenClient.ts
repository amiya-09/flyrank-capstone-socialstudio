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
 * Gets access + refresh token pairs from POST /oauth/token: by rotating a
 * refresh token (the worker) or by exchanging an authorization code (the demo
 * seed). The platform rotates refresh tokens: the old one stops working the
 * moment a refresh succeeds, so the caller must save the new pair.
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

  /** Rotate a refresh token. The caller must save the new pair. */
  refresh(refreshToken: string): Promise<RefreshResult> {
    return this.requestTokens({ grant_type: 'refresh_token', refresh_token: refreshToken }, 'token_refresh');
  }

  /**
   * Swap an authorization code for the first token pair of a newly connected
   * account (grant_type=authorization_code). Used by the demo seed script;
   * the fake platform accepts any non-empty code.
   */
  exchangeCode(code: string): Promise<RefreshResult> {
    return this.requestTokens({ grant_type: 'authorization_code', code }, 'token_exchange');
  }

  private async requestTokens(grant: Record<string, string>, codePrefix: string): Promise<RefreshResult> {
    let response: Response;
    let text: string;
    try {
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          ...grant,
          client_id: this.options.clientId,
          client_secret: this.options.clientSecret,
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      text = await response.text();
    } catch {
      return { kind: 'retryable_error', code: `${codePrefix}_network_error` };
    }

    if (response.status === 200) {
      const parsed = TokenResponseSchema.safeParse(safeJson(text));
      if (!parsed.success) return { kind: 'retryable_error', code: `${codePrefix}_invalid_response` };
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
      return { kind: 'retryable_error', code: `${codePrefix}_http_${response.status}` };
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
