import type { PrismaClient } from '../db/prisma';
import type { Platform } from '../generated/prisma/client';
import { applyPendingWebhooks, lockExternalPostId } from './webhookEventRepository';

/** A post the worker has claimed, with everything it needs to publish it. */
export interface ClaimedPost {
  id: string;
  userId: string;
  platform: Platform;
  caption: string;
  media: Buffer | null;
  revision: number;
  /**
   * The attempt number this claim started (attempts after the increment).
   * Every later write checks it: if another worker re-claimed the post after
   * our lease ran out, attempts has moved on and our stale write changes nothing.
   */
  attempt: number;
  /** Our claim ends here. Past it, another worker may take the post over. */
  leaseExpiresAt: Date;
}

export interface ClaimOptions {
  now: Date;
  leaseMs: number;
  limit: number;
  /** Platforms that told us to slow down (429) and are still cooling off. */
  skipPlatforms?: readonly Platform[];
}

/**
 * The worker's data access. Unlike the API repositories this one works across
 * ALL users: the worker is trusted internal code, not a user request. It still
 * acts as each post's own user (it reads that user's tokens, nobody else's).
 *
 * The database is the source of truth. Every state change is a conditional
 * UPDATE, so two workers can never both own a post.
 */
export interface PublishJobRepository {
  /**
   * Atomically claims up to `limit` due posts: queued posts whose
   * next_attempt_at has come, plus posts stuck in "publishing" whose lease
   * ran out without an external_post_id (their worker died). Claiming sets
   * status = publishing, attempts + 1, and a new lease.
   */
  claimDue(options: ClaimOptions): Promise<ClaimedPost[]>;
  /**
   * The platform accepted it. Stays "publishing" until the verified webhook,
   * unless that webhook already arrived (it can beat the HTTP answer): then
   * the waiting webhook is applied in the same transaction and it is published.
   */
  markAccepted(post: ClaimedPost, externalPostId: string, now?: Date): Promise<boolean>;
  /** Back to queued, to try again at `nextAttemptAt`. */
  reschedule(
    post: ClaimedPost,
    nextAttemptAt: Date,
    lastError: string,
    options?: { refundAttempt?: boolean },
  ): Promise<boolean>;
  markFailed(post: ClaimedPost, lastError: string): Promise<boolean>;
}

interface ClaimedRow {
  id: string;
  user_id: string;
  platform: Platform;
  caption: string;
  media: Uint8Array | null;
  revision: number;
  attempts: number;
  next_attempt_at: Date;
}

export function createPublishJobRepository(prisma: PrismaClient): PublishJobRepository {
  return {
    async claimDue({ now, leaseMs, limit, skipPlatforms = [] }) {
      const leaseUntil = new Date(now.getTime() + leaseMs);
      const skip = skipPlatforms.map(String);
      // One statement: pick due rows, lock them (skipping rows another worker
      // has locked right now), and flip them to "publishing". Two workers
      // running this at the same moment get disjoint sets of posts.
      const rows = await prisma.$queryRaw<ClaimedRow[]>`
        UPDATE social_posts AS p
        SET status = 'publishing',
            attempts = p.attempts + 1,
            lease_expires_at = ${leaseUntil},
            updated_at = ${now}
        WHERE p.id IN (
          SELECT id FROM social_posts
          WHERE (
              (status = 'queued' AND next_attempt_at <= ${now})
              OR (status = 'publishing' AND external_post_id IS NULL AND lease_expires_at < ${now})
            )
            AND NOT (platform::text = ANY(${skip}::text[]))
          ORDER BY next_attempt_at, id
          LIMIT ${limit}
          FOR UPDATE SKIP LOCKED
        )
        RETURNING p.id, p.user_id, p.platform::text AS platform, p.caption, p.media, p.revision, p.attempts, p.next_attempt_at`;

      // RETURNING has no guaranteed order; hand posts out oldest-due first.
      rows.sort((a, b) => a.next_attempt_at.getTime() - b.next_attempt_at.getTime() || (a.id < b.id ? -1 : 1));
      return rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        platform: r.platform,
        caption: r.caption,
        media: r.media ? Buffer.from(r.media) : null,
        revision: r.revision,
        attempt: r.attempts,
        leaseExpiresAt: leaseUntil,
      }));
    },

    async markAccepted(post, externalPostId, now = new Date()) {
      return prisma.$transaction(async (tx) => {
        // Same lock as the webhook receiver, so a webhook that arrives at this
        // exact moment is either seen here or sees our write. Never neither.
        await lockExternalPostId(tx, externalPostId);
        const { count } = await tx.socialPost.updateMany({
          where: { id: post.id, status: 'publishing', attempts: post.attempt },
          data: { externalPostId, leaseExpiresAt: null, lastError: null },
        });
        if (count !== 1) return false;
        // The platform's verified webhook may have arrived before its HTTP answer did.
        await applyPendingWebhooks(tx, post.id, externalPostId, now);
        return true;
      });
    },

    async reschedule(post, nextAttemptAt, lastError, options = {}) {
      const { count } = await prisma.socialPost.updateMany({
        where: { id: post.id, status: 'publishing', attempts: post.attempt },
        data: {
          status: 'queued',
          nextAttemptAt,
          leaseExpiresAt: null,
          lastError,
          ...(options.refundAttempt ? { attempts: { decrement: 1 } } : {}),
        },
      });
      return count === 1;
    },

    async markFailed(post, lastError) {
      const { count } = await prisma.socialPost.updateMany({
        where: { id: post.id, status: 'publishing', attempts: post.attempt },
        data: { status: 'failed', leaseExpiresAt: null, lastError },
      });
      return count === 1;
    },
  };
}
