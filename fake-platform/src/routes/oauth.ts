import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../errors';
import type { TokenService } from '../services/tokens';

const Credentials = {
  client_id: z.string().optional(),
  client_secret: z.string().optional(),
};

const AuthCodeGrant = z.object({
  grant_type: z.literal('authorization_code'),
  code: z.string().min(1, 'code is required'),
  ...Credentials,
});

const RefreshGrant = z.object({
  grant_type: z.literal('refresh_token'),
  refresh_token: z.string().min(1, 'refresh_token is required'),
  ...Credentials,
});

/** POST /oauth/token. Accepts JSON or x-www-form-urlencoded (parsed in app.ts). */
export function oauthRouter(tokens: TokenService): Router {
  const router = Router();

  router.post('/oauth/token', (req, res) => {
    const body: Record<string, unknown> = req.body ?? {};
    const grantType = body.grant_type;

    let result;
    if (grantType === 'authorization_code') {
      result = tokens.exchangeAuthorizationCode(parse(AuthCodeGrant, body));
    } else if (grantType === 'refresh_token') {
      result = tokens.refresh(parse(RefreshGrant, body));
    } else if (grantType === undefined || grantType === '') {
      throw new AppError(400, 'invalid_request', 'grant_type is required');
    } else {
      throw new AppError(400, 'unsupported_grant_type', 'grant_type is not supported');
    }

    // OAuth responses carrying tokens must not be cached (RFC 6749 section 5.1).
    res.set('Cache-Control', 'no-store').status(200).json(result);
  });

  return router;
}

function parse<T extends z.ZodType>(schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new AppError(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'Invalid request');
  }
  return parsed.data;
}
