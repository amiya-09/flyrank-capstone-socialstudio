/**
 * All server state, kept in memory. This module is the data layer:
 * services read and write these maps, and tests call reset() between cases.
 */

export const PLATFORMS = ['instagram', 'x'] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface AccessTokenRecord {
  accountId: string;
  /** Epoch milliseconds. */
  expiresAt: number;
}

export interface RefreshTokenRecord {
  accountId: string;
}

export interface Post {
  id: string;
  platform: Platform;
  caption: string;
  accountId: string;
  idempotencyKey: string;
  createdAt: string;
  status: 'accepted';
}

export interface StoredResponse {
  status: number;
  body: unknown;
}

export type IdempotencyRecord =
  | { state: 'processing'; requestHash: string }
  | { state: 'completed'; requestHash: string; response: StoredResponse };

export type WebhookEvent = 'post.published';

export interface WebhookAttempt {
  /** ISO time the attempt started. */
  at: string;
  /** Receiver's HTTP status, if it answered. */
  statusCode?: number;
  /** Network error or timeout, if it did not. */
  error?: string;
}

export interface WebhookDelivery {
  /** Sent as X-Webhook-Id. The same on every retry, so the receiver can drop duplicates. */
  id: string;
  postId: string;
  event: WebhookEvent;
  status: 'pending' | 'delivered' | 'failed';
  attempts: WebhookAttempt[];
}
export type FaultStage = 'after_authenticate' | 'after_validate' | 'after_create';

export type FaultAction =
  | { type: 'rate_limit'; retryAfterSeconds: number }
  | { type: 'server_error'; status: 500 | 502 | 503 | 504 }
  | { type: 'timeout'; hangMs: number };

/** A queued fault. It fires `remaining` more times, then leaves the queue. */
export type Fault = FaultAction & {
  id: string;
  stage: FaultStage;
  /** Only fire for this platform; undefined = any platform. */
  platform?: Platform;
  remaining: number;
};

export const state = {
  accessTokens: new Map<string, AccessTokenRecord>(),
  refreshTokens: new Map<string, RefreshTokenRecord>(),
  posts: new Map<string, Post>(),
  /** Keyed by idempotencyScope(accountId, key). */
  idempotency: new Map<string, IdempotencyRecord>(),
  webhookDeliveries: new Map<string, WebhookDelivery>(),
  /** Pending faults, in the order they were queued (FIFO). */
  faults: [] as Fault[],
  /** Responses held open by a "timeout" fault, so reset() can close them. */
  hungRequests: new Set<{ cancel(): void }>(),
};

/** Keys are scoped per account, so two accounts can use the same key safely. */
export function idempotencyScope(accountId: string, key: string): string {
  // accountId never contains ":", so this cannot collide.
  return `${accountId}:${key}`;
}

export function reset(): void {
  state.accessTokens.clear();
  state.refreshTokens.clear();
  state.posts.clear();
  state.idempotency.clear();
  state.webhookDeliveries.clear();
  state.faults.length = 0;
  for (const hung of state.hungRequests) hung.cancel();
  state.hungRequests.clear();
}
