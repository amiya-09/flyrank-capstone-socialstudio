import type { Logger } from 'pino';
import { z } from 'zod';
import { PLATFORM_CAPTION_SPECS } from '../media/platformCaptionSpecs';
import { parseRetryAfter } from './retryAfter';
import type { PlatformName, PublishRequest, PublishResult, SocialPublisher } from './SocialPublisher';

export interface HttpPublisherOptions {
  /** e.g. "http://localhost:4010". Always our fake platform, never a real one. */
  baseUrl: string;
  /** Abandon a call after this many milliseconds and report it as retryable. */
  timeoutMs: number;
  logger: Logger;
  /** Injectable for tests. Defaults to the global fetch. */
  fetchFn?: typeof fetch;
  /** Injectable clock, used to read a Retry-After date. */
  now?: () => Date;
}

/** The 201 body: { id, status: "accepted", created_at }. Only id matters to us. */
const AcceptedBodySchema = z.object({ id: z.string().min(1) });
const ErrorBodySchema = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

/**
 * Everything both platform adapters share: build the request, send it once,
 * and turn the response (or the lack of one) into a PublishResult.
 *
 * It sends exactly one HTTP request per publish() call. Retrying, waiting and
 * token refresh are the worker's job, driven by the result kind.
 *
 * Never logs the access token, caption or image: only post id, platform,
 * HTTP status and the outcome.
 */
export class HttpSocialPublisher implements SocialPublisher {
  private readonly endpoint: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  constructor(
    readonly platform: PlatformName,
    private readonly options: HttpPublisherOptions,
  ) {
    this.endpoint = `${options.baseUrl.replace(/\/+$/, '')}/v1/${platform}/posts`;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  async publish(request: PublishRequest): Promise<PublishResult> {
    const result = await this.send(request);
    this.log(request, result);
    return result;
  }

  private async send(request: PublishRequest): Promise<PublishResult> {
    // Cheap local check first: a caption the platform will reject is never sent.
    const limit = PLATFORM_CAPTION_SPECS[this.platform].maxLength;
    const length = [...request.caption].length;
    if (length > limit) {
      return {
        kind: 'permanent_error',
        code: 'caption_too_long',
        message: `caption is ${length} characters; the limit for ${this.platform} is ${limit}`,
      };
    }

    let response: Response;
    let text: string;
    try {
      // The timeout signal covers both waiting for headers and reading the body.
      response = await this.fetchFn(this.endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${request.accessToken}`,
          'Idempotency-Key': request.idempotencyKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ caption: request.caption, media_base64: request.mediaBase64 }),
        signal: AbortSignal.timeout(this.options.timeoutMs),
      });
      text = await response.text();
    } catch (err) {
      return networkFailure(err, this.options.timeoutMs);
    }

    return this.interpret(response, text);
  }

  private interpret(response: Response, text: string): PublishResult {
    const { status } = response;
    const body = parseJson(text);

    if (status === 200 || status === 201) {
      const parsed = AcceptedBodySchema.safeParse(body);
      if (!parsed.success) {
        // Retrying with the same key replays the original answer, so this is safe to retry.
        return { kind: 'retryable_error', code: 'invalid_response', message: `platform returned ${status} without a post id` };
      }
      return {
        kind: 'accepted',
        externalPostId: parsed.data.id,
        replayed: response.headers.get('idempotent-replayed') === 'true',
      };
    }

    if (status === 429) {
      return { kind: 'rate_limited', retryAfterSeconds: parseRetryAfter(response.headers.get('retry-after'), this.now()) };
    }

    const error = ErrorBodySchema.safeParse(body);
    const code = error.success ? error.data.error.code : `http_${status}`;
    const message = error.success ? error.data.error.message : `platform returned HTTP ${status}`;

    if (status === 401) {
      return code === 'token_expired' ? { kind: 'auth_expired' } : { kind: 'permanent_error', code, message };
    }
    // 409 request_in_progress: the first attempt is still running on the platform.
    if (status === 409 || status === 408 || status >= 500) {
      return { kind: 'retryable_error', code, message };
    }
    // 400, 403, 404, 422 idempotency_key_reuse, anything else: retrying cannot help.
    return { kind: 'permanent_error', code, message };
  }

  private log(request: PublishRequest, result: PublishResult): void {
    const fields: Record<string, unknown> = { postId: request.postId, platform: this.platform, outcome: result.kind };
    if (result.kind === 'accepted') {
      fields.externalPostId = result.externalPostId;
      fields.replayed = result.replayed;
    } else if (result.kind === 'rate_limited') {
      fields.retryAfterSeconds = result.retryAfterSeconds;
    } else if (result.kind === 'retryable_error' || result.kind === 'permanent_error') {
      fields.code = result.code;
    }
    const level = result.kind === 'accepted' ? 'info' : 'warn';
    this.options.logger[level](fields, 'publish result');
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** No HTTP response at all. We cannot know whether the post exists, so retry with the same key. */
function networkFailure(err: unknown, timeoutMs: number): PublishResult {
  const name = (err as { name?: string } | undefined)?.name;
  if (name === 'TimeoutError' || name === 'AbortError') {
    return { kind: 'retryable_error', code: 'timeout', message: `no response within ${timeoutMs} ms` };
  }
  // Only the error's own message: it never contains our headers or body.
  const cause = (err as { cause?: { code?: string } } | undefined)?.cause?.code;
  return {
    kind: 'retryable_error',
    code: 'network_error',
    message: cause ? `request failed (${cause})` : 'request failed before a response arrived',
  };
}
