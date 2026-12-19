/**
 * The adapter boundary between our app and a social platform.
 *
 * The worker only ever talks to this interface. Each platform (Instagram, X)
 * has its own implementation (InstagramPublisher, XPublisher), which knows
 * that platform's URL and caption rules. Nothing outside an implementation
 * should know platform-specific details. createPublishers() in ./index.ts
 * builds one of each.
 */

export type PlatformName = 'instagram' | 'x';

export interface PublishRequest {
  /** Our social_posts.id, for logs and tracing. */
  postId: string;
  caption: string;
  /** The already-resized image for this platform, base64-encoded. */
  mediaBase64: string;
  /**
   * Sent as the platform's Idempotency-Key header. Always
   * "{social_posts.id}:{revision}", identical on every retry of the same post.
   */
  idempotencyKey: string;
  /** Decrypted just before the call. Never log it. */
  accessToken: string;
}

/**
 * What happened, as a value instead of an exception, so the worker has to
 * handle every case. "accepted" does NOT mean published: the post becomes
 * published only after a signature-verified delivery webhook.
 */
export type PublishResult =
  | { kind: 'accepted'; externalPostId: string; replayed: boolean }
  /** 429: wait at least retryAfterSeconds before trying again. */
  | { kind: 'rate_limited'; retryAfterSeconds: number }
  /** Timeout, 5xx, network error, or 409 in progress: retry later with the same key. */
  | { kind: 'retryable_error'; code: string; message: string }
  /** Retrying cannot help (validation error, revoked token, 422 key reuse). */
  | { kind: 'permanent_error'; code: string; message: string }
  /** 401 token_expired: refresh the token, then retry with the same key. */
  | { kind: 'auth_expired' };

export interface SocialPublisher {
  readonly platform: PlatformName;
  publish(request: PublishRequest): Promise<PublishResult>;
}
