import type { PrismaClient } from '../db/prisma';
import type { Prisma } from '../generated/prisma/client';

type Tx = Prisma.TransactionClient;

export interface VerifiedWebhook {
  /** X-Webhook-Id: the same on every retry of one delivery. */
  webhookId: string;
  event: string;
  /** The platform's post id, the only thing the body carries. */
  externalPostId: string;
}

/**
 * What a verified webhook did:
 *   published          our post moved publishing -> published
 *   already_published  the post was already published (nothing changed)
 *   pending            no post has this platform id YET (the webhook beat the
 *                      worker's write); the worker applies it when it saves the id
 *   ignored            the post is in a state a webhook must not change (failed)
 *   duplicate          this X-Webhook-Id was seen before; nothing changed
 */
export type WebhookOutcome = 'published' | 'already_published' | 'pending' | 'ignored' | 'duplicate';

export interface WebhookEventRepository {
  /** Store a signature-verified webhook and apply it to its post, in one transaction. */
  recordVerified(webhook: VerifiedWebhook, now: Date): Promise<{ outcome: WebhookOutcome; socialPostId: string | null }>;
}

/** Arbitrary constant: keeps these advisory locks apart from any other use. */
const LOCK_NAMESPACE = 7301;

/**
 * Serialises everything that touches one platform post id: the webhook
 * receiver and the worker's "accepted" write. Without it, the two could run
 * at the same moment, each miss the other's row, and the webhook would be
 * stuck "pending" forever. Released automatically at commit or rollback.
 */
export async function lockExternalPostId(tx: Tx, externalPostId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NAMESPACE}::int, hashtext(${externalPostId}))`;
}

/**
 * Called by the worker, inside its transaction and under the same lock, right
 * after it saved `externalPostId` on `socialPostId`. If a verified webhook for
 * that id arrived earlier, the post becomes published now. Returns whether it did.
 */
export async function applyPendingWebhooks(
  tx: Tx,
  socialPostId: string,
  externalPostId: string,
  now: Date,
): Promise<boolean> {
  const waiting = await tx.webhookEvent.findMany({
    where: { externalPostId, appliedAt: null },
    select: { id: true },
  });
  if (waiting.length === 0) return false;
  const { count } = await tx.socialPost.updateMany({
    where: { id: socialPostId, status: 'publishing' },
    data: { status: 'published', leaseExpiresAt: null, lastError: null },
  });
  await tx.webhookEvent.updateMany({
    where: { id: { in: waiting.map((w) => w.id) } },
    data: { socialPostId, appliedAt: now },
  });
  return count === 1;
}

/**
 * Data access for webhook_events. Like the worker's repository it is not
 * scoped to a user: the caller is the platform (proven by the signature), and
 * the webhook names only the platform's post id. No user-facing API reads it.
 */
export function createWebhookEventRepository(prisma: PrismaClient): WebhookEventRepository {
  return {
    recordVerified(webhook, now) {
      return prisma.$transaction(async (tx) => {
        await lockExternalPostId(tx, webhook.externalPostId);

        // One row per X-Webhook-Id. A retry of a delivery we already stored inserts nothing.
        const { count: inserted } = await tx.webhookEvent.createMany({
          data: [{ webhookId: webhook.webhookId, event: webhook.event, externalPostId: webhook.externalPostId, receivedAt: now }],
          skipDuplicates: true,
        });
        if (inserted === 0) return { outcome: 'duplicate' as const, socialPostId: null };

        const post = await tx.socialPost.findFirst({
          where: { externalPostId: webhook.externalPostId },
          select: { id: true, status: true },
        });
        if (!post) return { outcome: 'pending' as const, socialPostId: null };

        let outcome: WebhookOutcome;
        if (post.status === 'publishing') {
          // Conditional: only a post still "publishing" can become "published".
          const { count } = await tx.socialPost.updateMany({
            where: { id: post.id, status: 'publishing' },
            data: { status: 'published', leaseExpiresAt: null, lastError: null },
          });
          outcome = count === 1 ? 'published' : 'ignored';
        } else if (post.status === 'published') {
          outcome = 'already_published';
        } else {
          outcome = 'ignored';
        }
        await tx.webhookEvent.update({
          where: { webhookId: webhook.webhookId },
          data: { socialPostId: post.id, appliedAt: now },
        });
        return { outcome, socialPostId: post.id };
      });
    },
  };
}
