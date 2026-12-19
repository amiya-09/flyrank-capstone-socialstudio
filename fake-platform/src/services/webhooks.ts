import type { Logger } from 'pino';
import type { Config } from '../config';
import type { Clock } from '../lib/clock';
import { randomId, randomToken } from '../lib/random';
import { signWebhook } from '../lib/signature';
import { AppError } from '../errors';
import { state, type WebhookAttempt, type WebhookDelivery, type WebhookEvent } from '../state';

/**
 * Delivery webhooks: after a post is accepted, tell the app about it.
 *
 * Body: only { event, post_id }. The receiver looks up everything else itself.
 * Headers:
 *   X-Webhook-Id         same on every retry, so the receiver can drop duplicates
 *   X-Webhook-Timestamp  Unix seconds; part of the signed text (replay protection)
 *   X-Webhook-Signature  "v1=" + hex HMAC-SHA256(secret, "<timestamp>.<body>")
 *
 * Retries: network error, timeout, 5xx, 408 or 429 -> wait
 * WEBHOOK_RETRY_BASE_MS * 2^(attempt-1) and try again, up to
 * WEBHOOK_MAX_ATTEMPTS. Any other non-2xx stops: a receiver that rejected the
 * signature will not accept the same webhook later. Every attempt is signed
 * again with a fresh timestamp, so a late retry does not look like a replay.
 */

export const FORGE_MODES = [
  'bad_signature',
  'wrong_secret',
  'stale_timestamp',
  'missing_signature',
  'tampered_body',
] as const;
export type ForgeMode = (typeof FORGE_MODES)[number];

/** How old a "stale_timestamp" forgery is: well past any sane tolerance. */
const STALE_BY_SECONDS = 3600;

export interface WebhookServiceDeps {
  config: Config;
  clock: Clock;
  logger: Logger;
  /** Injected for tests; defaults to Node's global fetch. */
  fetchFn?: typeof fetch;
}

interface SendResult {
  statusCode?: number;
  error?: string;
}

export type WebhookService = ReturnType<typeof createWebhookService>;

export function createWebhookService({ config, clock, logger, fetchFn = fetch }: WebhookServiceDeps) {
  const inFlight = new Set<Promise<void>>();

  function settings(): { url: string; secret: string } {
    if (!config.WEBHOOK_URL || !config.WEBHOOK_SECRET) {
      throw new AppError(409, 'webhooks_disabled', 'Webhooks are off: set WEBHOOK_URL and WEBHOOK_SECRET');
    }
    return { url: config.WEBHOOK_URL, secret: config.WEBHOOK_SECRET };
  }

  function enabled(): boolean {
    return Boolean(config.WEBHOOK_URL && config.WEBHOOK_SECRET);
  }

  function nowSeconds(): number {
    return Math.floor(clock() / 1000);
  }

  /** One HTTP attempt. Never throws. */
  async function send(url: string, body: string, headers: Record<string, string>): Promise<SendResult> {
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(config.WEBHOOK_TIMEOUT_MS),
      });
      // Drain the body so the connection can be reused; we ignore its content.
      await res.arrayBuffer().catch(() => undefined);
      return { statusCode: res.status };
    } catch (err) {
      const name = (err as Error)?.name;
      return { error: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error' };
    }
  }

  function isSuccess(r: SendResult): boolean {
    return r.statusCode !== undefined && r.statusCode >= 200 && r.statusCode < 300;
  }

  function isRetryable(r: SendResult): boolean {
    if (r.statusCode === undefined) return true; // network error or timeout
    return r.statusCode >= 500 || r.statusCode === 408 || r.statusCode === 429;
  }

  /** Backoff before attempt n+1, after attempt n failed (n starts at 1). */
  function backoffMs(attempt: number): number {
    return config.WEBHOOK_RETRY_BASE_MS * 2 ** (attempt - 1);
  }

  function wait(ms: number): Promise<void> {
    // unref: a pending retry must not keep the process alive on shutdown.
    return new Promise((resolve) => setTimeout(resolve, ms).unref());
  }

  async function run(delivery: WebhookDelivery, url: string, secret: string): Promise<void> {
    const body = JSON.stringify({ event: delivery.event, post_id: delivery.postId });
    for (let attempt = 1; attempt <= config.WEBHOOK_MAX_ATTEMPTS; attempt++) {
      const timestamp = nowSeconds();
      const record: WebhookAttempt = { at: new Date(clock()).toISOString() };
      const result = await send(url, body, {
        'X-Webhook-Id': delivery.id,
        'X-Webhook-Timestamp': String(timestamp),
        'X-Webhook-Signature': signWebhook(secret, timestamp, body),
      });
      Object.assign(record, result);
      delivery.attempts.push(record);

      // Ids and status only: never the secret, the signature or the URL.
      const log = { deliveryId: delivery.id, postId: delivery.postId, attempt, ...result };
      if (isSuccess(result)) {
        delivery.status = 'delivered';
        logger.info(log, 'webhook delivered');
        return;
      }
      if (!isRetryable(result) || attempt === config.WEBHOOK_MAX_ATTEMPTS) {
        delivery.status = 'failed';
        logger.warn(log, 'webhook failed, giving up');
        return;
      }
      const delay = backoffMs(attempt);
      logger.info({ ...log, retryInMs: delay }, 'webhook failed, will retry');
      await wait(delay);
    }
  }

  /** Creates a delivery record and starts sending it in the background. */
  function start(postId: string, event: WebhookEvent): WebhookDelivery {
    const { url, secret } = settings();
    const delivery: WebhookDelivery = {
      id: randomId('whd'),
      postId,
      event,
      status: 'pending',
      attempts: [],
    };
    state.webhookDeliveries.set(delivery.id, delivery);
    const p = run(delivery, url, secret)
      .catch((err: unknown) => {
        delivery.status = 'failed';
        logger.error({ deliveryId: delivery.id, err: { message: (err as Error)?.message } }, 'webhook crashed');
      })
      .finally(() => inFlight.delete(p));
    inFlight.add(p);
    return delivery;
  }

  return {
    enabled,

    /** Called by publish after a NEW post is stored. No-op when webhooks are off. */
    postAccepted(postId: string): void {
      if (!enabled()) return;
      start(postId, 'post.published');
    },

    /** Control API: send a real, correctly signed webhook for an existing post. */
    trigger(postId: string): WebhookDelivery {
      settings();
      if (!state.posts.has(postId)) throw new AppError(404, 'not_found', 'Post not found');
      return start(postId, 'post.published');
    },

    /**
     * Control API: send ONE deliberately broken webhook (no retries, no
     * delivery record) and report how the receiver answered. The post does
     * not have to exist, so tests can also forge ids we never issued.
     */
    async forge(postId: string, mode: ForgeMode) {
      const { url, secret } = settings();
      const event: WebhookEvent = 'post.published';
      const body = JSON.stringify({ event, post_id: postId });
      let sentBody = body;
      let timestamp = nowSeconds();
      let signature: string | undefined;

      switch (mode) {
        case 'bad_signature':
          signature = `v1=${'0'.repeat(64)}`;
          break;
        case 'wrong_secret':
          signature = signWebhook(randomToken(), timestamp, body);
          break;
        case 'stale_timestamp':
          // Correctly signed, but old: only a timestamp check catches it.
          timestamp -= STALE_BY_SECONDS;
          signature = signWebhook(secret, timestamp, body);
          break;
        case 'missing_signature':
          signature = undefined;
          break;
        case 'tampered_body':
          // Signed for the real body, then the post id is swapped.
          signature = signWebhook(secret, timestamp, body);
          sentBody = JSON.stringify({ event, post_id: `${postId}_tampered` });
          break;
      }

      const headers: Record<string, string> = {
        'X-Webhook-Id': randomId('whd'),
        'X-Webhook-Timestamp': String(timestamp),
      };
      if (signature) headers['X-Webhook-Signature'] = signature;

      const result = await send(url, sentBody, headers);
      logger.info({ mode, postId, ...result }, 'forged webhook sent');
      return { mode, body: sentBody, headers, receiver: result };
    },

    list(): WebhookDelivery[] {
      return [...state.webhookDeliveries.values()];
    },

    /** Resolves once every background delivery (including retries) has finished. Used by tests. */
    async whenIdle(): Promise<void> {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
  };
}
