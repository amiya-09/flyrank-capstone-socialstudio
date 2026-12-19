import { z } from 'zod';
import type { Config } from '../config';
import type { Clock } from '../lib/clock';
import { canonicalJson, sha256Hex } from '../lib/hash';
import { randomId } from '../lib/random';
import { sleep } from '../lib/sleep';
import { AppError } from '../errors';
import { idempotencyScope, PLATFORMS, state, type FaultStage, type Platform, type Post, type StoredResponse } from '../state';
import { faultError, type FaultService } from './faults';
import type { TokenService } from './tokens';

/**
 * Publishing a post, as five separate steps:
 *
 *   authenticate -> validate -> checkIdempotency -> createPost -> respond
 *
 * The first four live here. respond() is in the route, because it writes the
 * HTTP response. Queued faults (see faults.ts) can fire at three points:
 * after authenticate, after validate, and after createPost.
 */

export { PLATFORMS };

export const CAPTION_MAX_LENGTH: Record<Platform, number> = {
  x: 280,
  instagram: 2200,
};

export function isPlatform(value: string): value is Platform {
  return (PLATFORMS as readonly string[]).includes(value);
}

export interface PublishRequest {
  platform: Platform;
  idempotencyKey: string;
  caption: string;
  mediaBase64: string;
  requestHash: string;
}

export interface PublishResult extends StoredResponse {
  replayed: boolean;
  /**
   * Set by a "timeout" fault: the work is done, but the route must not send
   * this response. It holds the connection for hangMs, then drops it.
   */
  hangMs?: number;
}

/** What checkIdempotency decided. */
export type IdempotencyDecision =
  | { kind: 'replay'; response: StoredResponse }
  | {
      kind: 'proceed';
      /** Store the final response so later retries get it replayed. */
      complete(response: StoredResponse): void;
      /** Forget the key, e.g. when createPost crashed, so a retry can run. */
      release(): void;
    };

const BodySchema = z.object({
  caption: z.string(),
  media_base64: z.string().min(1),
});

const IdempotencyKeySchema = z
  .string({ error: 'Idempotency-Key header is required' })
  .trim()
  .min(1, 'Idempotency-Key header is required')
  .max(255, 'Idempotency-Key must be at most 255 characters');

export interface PublishServiceDeps {
  config: Config;
  clock: Clock;
  tokens: TokenService;
  faults: FaultService;
  /** Called once for each NEW post (never on a replay), e.g. to send its webhook. */
  onPostCreated?: (postId: string) => void;
}

export type PublishService = ReturnType<typeof createPublishService>;

export function createPublishService({ config, clock, tokens, faults, onPostCreated }: PublishServiceDeps) {
  /**
   * Fires the first queued fault for this stage, if any. 429 and 5xx are
   * thrown; a timeout is returned so publish() can finish its work first.
   */
  function injectFault(stage: FaultStage, platform: Platform): { hangMs: number } | undefined {
    const action = faults.take(stage, platform);
    if (!action) return undefined;
    if (action.type === 'timeout') return { hangMs: action.hangMs };
    throw faultError(action);
  }

  /** Step 1. "Authorization: Bearer <token>" -> accountId, or 401. */
  function authenticate(authorizationHeader: string | undefined): { accountId: string } {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(authorizationHeader ?? '');
    if (!match?.[1]) {
      throw new AppError(401, 'invalid_token', 'Missing or malformed Authorization header');
    }
    return tokens.verifyAccessToken(match[1]);
  }

  /** Step 2. Header + body checks. Failures here are never stored as idempotency results. */
  function validate(
    platform: Platform,
    idempotencyKeyHeader: string | string[] | undefined,
    body: unknown,
  ): PublishRequest {
    const key = IdempotencyKeySchema.safeParse(
      Array.isArray(idempotencyKeyHeader) ? idempotencyKeyHeader[0] : idempotencyKeyHeader,
    );
    if (!key.success) {
      throw new AppError(400, 'invalid_request', key.error.issues[0]?.message ?? 'Invalid Idempotency-Key');
    }

    const parsed = BodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.join('.') || 'body';
      throw new AppError(400, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`);
    }

    const { caption, media_base64 } = parsed.data;
    const max = CAPTION_MAX_LENGTH[platform];
    // Count characters (code points), so an emoji counts as 1, not 2.
    const length = [...caption].length;
    if (length > max) {
      throw new AppError(
        400,
        'invalid_request',
        `caption is ${length} characters; the limit for ${platform} is ${max}`,
      );
    }

    const requestHash = sha256Hex(canonicalJson({ platform, caption, media_base64 }));
    return { platform, idempotencyKey: key.data, caption, mediaBase64: media_base64, requestHash };
  }

  /**
   * Step 3. Decide new / replay / conflict for (accountId, Idempotency-Key).
   *
   * This function is synchronous on purpose: the "processing" marker is
   * written before any await, so two concurrent requests with the same key
   * cannot both get past this point.
   */
  function checkIdempotency(accountId: string, request: PublishRequest): IdempotencyDecision {
    const scope = idempotencyScope(accountId, request.idempotencyKey);
    const existing = state.idempotency.get(scope);

    if (existing) {
      if (existing.requestHash !== request.requestHash) {
        throw new AppError(
          422,
          'idempotency_key_reuse',
          'This Idempotency-Key was already used with a different request body',
        );
      }
      if (existing.state === 'processing') {
        throw new AppError(
          409,
          'request_in_progress',
          'A request with this Idempotency-Key is still being processed',
        );
      }
      return { kind: 'replay', response: existing.response };
    }

    state.idempotency.set(scope, { state: 'processing', requestHash: request.requestHash });
    return {
      kind: 'proceed',
      complete(response) {
        state.idempotency.set(scope, { state: 'completed', requestHash: request.requestHash, response });
      },
      release() {
        state.idempotency.delete(scope);
      },
    };
  }

  /** Step 4. Store the post. PROCESSING_DELAY_MS widens the window for concurrency tests. */
  async function createPost(accountId: string, request: PublishRequest): Promise<Post> {
    if (config.PROCESSING_DELAY_MS > 0) await sleep(config.PROCESSING_DELAY_MS);
    const post: Post = {
      id: randomId('post'),
      platform: request.platform,
      caption: request.caption,
      accountId,
      idempotencyKey: request.idempotencyKey,
      createdAt: new Date(clock()).toISOString(),
      status: 'accepted',
    };
    state.posts.set(post.id, post);
    return post;
  }

  /** Runs steps 1 to 4 in order and returns what respond() should send. */
  async function publish(input: {
    platform: Platform;
    authorization: string | undefined;
    idempotencyKey: string | string[] | undefined;
    body: unknown;
  }): Promise<PublishResult> {
    const { accountId } = authenticate(input.authorization);
    // A timeout before the key is recorded: nothing is stored or created.
    const early = injectFault('after_authenticate', input.platform);
    if (early) return { status: 504, body: null, replayed: false, hangMs: early.hangMs };
    const request = validate(input.platform, input.idempotencyKey, input.body);
    const beforeKey = injectFault('after_validate', input.platform);
    if (beforeKey) return { status: 504, body: null, replayed: false, hangMs: beforeKey.hangMs };

    const decision = checkIdempotency(accountId, request);
    if (decision.kind === 'replay') return { ...decision.response, replayed: true };

    let post: Post;
    try {
      post = await createPost(accountId, request);
    } catch (err) {
      decision.release();
      throw err;
    }
    const response: StoredResponse = {
      status: 201,
      body: { id: post.id, status: post.status, created_at: post.createdAt },
    };
    decision.complete(response);
    // The post really exists now, so its webhook goes out even if a timeout
    // fault below hides the 201 from the caller.
    onPostCreated?.(post.id);

    // The post exists and its response is stored for the key, so a retry
    // with the same key replays it. The caller just never hears about it.
    const late = injectFault('after_create', input.platform);
    if (late) return { ...response, replayed: false, hangMs: late.hangMs };
    return { ...response, replayed: false };
  }

  return { authenticate, validate, checkIdempotency, createPost, publish };
}
