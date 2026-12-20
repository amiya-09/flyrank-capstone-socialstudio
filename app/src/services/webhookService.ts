import type { Logger } from 'pino';
import { z } from 'zod';
import { AppError } from '../errors';
import { verifyWebhookSignature } from '../lib/webhookSignature';
import type { WebhookEventRepository, WebhookOutcome } from '../repositories/webhookEventRepository';

/**
 * The platform's delivery webhooks: the ONLY way a post becomes "published".
 *
 * Order matters:
 * 1. Verify the signature over the exact raw bytes. Anything wrong (missing
 *    header, bad or stale timestamp, wrong signature, edited body) -> 400 and
 *    nothing is read, stored or changed. The body is not even parsed first.
 * 2. Only then parse the body ({ event, post_id }).
 * 3. Store it (once per X-Webhook-Id) and apply it to the post.
 *
 * Every 400 uses one generic code, so a forger learns nothing about which
 * check failed; the specific reason goes to our log (never the signature).
 */

const MAX_HEADER_LENGTH = 200;

const webhookBodySchema = z.object({
  event: z.literal('post.published'),
  post_id: z.string().min(1).max(MAX_HEADER_LENGTH),
});

export interface WebhookHeaders {
  webhookId: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

export interface WebhookServiceDeps {
  events: WebhookEventRepository;
  secret: string;
  toleranceSeconds: number;
  logger: Logger;
  now?: () => Date;
}

export type WebhookService = ReturnType<typeof createWebhookService>;

export function createWebhookService({ events, secret, toleranceSeconds, logger, now = () => new Date() }: WebhookServiceDeps) {
  return {
    async receive(rawBody: unknown, headers: WebhookHeaders): Promise<{ outcome: WebhookOutcome }> {
      const at = now();
      const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.alloc(0);

      const check = verifyWebhookSignature({
        secret,
        rawBody: body,
        timestampHeader: headers.timestamp,
        signatureHeader: headers.signature,
        nowSeconds: Math.floor(at.getTime() / 1000),
        toleranceSeconds,
      });
      if (!check.ok) {
        logger.warn({ reason: check.reason }, 'webhook rejected: signature check failed');
        throw new AppError(400, 'invalid_signature', 'Webhook signature verification failed');
      }

      const webhookId = headers.webhookId;
      if (!webhookId || webhookId.length > MAX_HEADER_LENGTH) {
        logger.warn('webhook rejected: missing or oversized X-Webhook-Id');
        throw new AppError(400, 'invalid_webhook', 'X-Webhook-Id header is required');
      }

      let parsed: z.infer<typeof webhookBodySchema>;
      try {
        parsed = webhookBodySchema.parse(JSON.parse(body.toString('utf8')));
      } catch {
        logger.warn({ webhookId }, 'webhook rejected: signed but unreadable body');
        throw new AppError(400, 'invalid_webhook', 'Webhook body must be { "event": "post.published", "post_id": "..." }');
      }

      const result = await events.recordVerified(
        { webhookId, event: parsed.event, externalPostId: parsed.post_id },
        at,
      );
      logger.info(
        { webhookId, externalPostId: parsed.post_id, socialPostId: result.socialPostId, outcome: result.outcome },
        'webhook accepted',
      );
      return { outcome: result.outcome };
    },
  };
}
