import type { PrismaClient } from '../db/prisma';
import { Prisma, type Platform, type PostStatus } from '../generated/prisma/client';

export interface NewCampaignPost {
  id: string;
  platform: Platform;
  caption: string;
  media: Buffer;
}

export interface NewCampaign {
  id: string;
  link: string;
  scheduledAt: Date;
  createdAt: Date;
  posts: NewCampaignPost[];
}

/** The client's Idempotency-Key and the response to replay for it. */
export interface IdempotencyRecord {
  key: string;
  requestHash: string;
  responseStatus: number;
  responseBody: unknown;
}

export type CreateCampaignResult =
  | { created: true }
  /** Another request already used this key; nothing from this request was saved. */
  | { created: false; existing: StoredIdempotencyKey };

export interface StoredIdempotencyKey {
  requestHash: string;
  responseStatus: number | null;
  responseBody: unknown;
}

/** A post as the API shows it: never the image bytes. */
export interface CampaignPostView {
  id: string;
  platform: Platform;
  caption: string;
  status: PostStatus;
  scheduledAt: Date;
  nextAttemptAt: Date;
  attempts: number;
  externalPostId: string | null;
  lastError: string | null;
}

export interface CampaignView {
  id: string;
  link: string;
  scheduledAt: Date;
  createdAt: Date;
  posts: CampaignPostView[];
}

/**
 * Data access for campaigns. Every method takes userId and filters on it, so
 * another user's campaign looks exactly like a missing one.
 */
export interface CampaignRepository {
  /**
   * Saves the campaign, its posts and the idempotency key with its response in
   * ONE transaction: all of it is stored, or none of it. If the key already
   * exists (even from a request that is committing right now), the whole
   * transaction is rolled back and the existing key is returned.
   */
  createWithIdempotencyKey(
    userId: string,
    campaign: NewCampaign,
    idempotency: IdempotencyRecord,
  ): Promise<CreateCampaignResult>;
  findIdempotencyKey(userId: string, key: string): Promise<StoredIdempotencyKey | null>;
  findById(userId: string, id: string): Promise<CampaignView | null>;
}

const postViewSelect = {
  id: true,
  platform: true,
  caption: true,
  status: true,
  scheduledAt: true,
  nextAttemptAt: true,
  attempts: true,
  externalPostId: true,
  lastError: true,
} as const;

export function createCampaignRepository(prisma: PrismaClient): CampaignRepository {
  const findIdempotencyKey = (userId: string, key: string) =>
    prisma.idempotencyKey.findUnique({
      where: { userId_key: { userId, key } },
      select: { requestHash: true, responseStatus: true, responseBody: true },
    });

  return {
    findIdempotencyKey,

    async createWithIdempotencyKey(userId, campaign, idempotency) {
      try {
        await prisma.$transaction([
          // The key goes first: a concurrent request with the same key waits
          // here on the unique index until we commit or roll back.
          prisma.idempotencyKey.create({
            data: {
              userId,
              key: idempotency.key,
              requestHash: idempotency.requestHash,
              responseStatus: idempotency.responseStatus,
              responseBody: idempotency.responseBody as Prisma.InputJsonValue,
            },
          }),
          prisma.campaign.create({
            data: {
              id: campaign.id,
              userId,
              link: campaign.link,
              scheduledAt: campaign.scheduledAt,
              createdAt: campaign.createdAt,
              socialPosts: {
                create: campaign.posts.map((p) => ({
                  id: p.id,
                  userId,
                  platform: p.platform,
                  caption: p.caption,
                  media: new Uint8Array(p.media),
                  scheduledAt: campaign.scheduledAt,
                  nextAttemptAt: campaign.scheduledAt,
                  createdAt: campaign.createdAt,
                })),
              },
            },
          }),
        ]);
        return { created: true };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const existing = await findIdempotencyKey(userId, idempotency.key);
          if (existing) return { created: false, existing };
        }
        throw err;
      }
    },

    async findById(userId, id) {
      const row = await prisma.campaign.findFirst({
        where: { id, userId },
        select: {
          id: true,
          link: true,
          scheduledAt: true,
          createdAt: true,
          socialPosts: { select: postViewSelect, orderBy: { platform: 'asc' } },
        },
      });
      if (!row) return null;
      const { socialPosts, ...campaign } = row;
      return { ...campaign, posts: socialPosts };
    },
  };
}
