import type { PrismaClient } from '../db/prisma';
import type { Platform, SocialPost } from '../generated/prisma/client';

export interface CreateSocialPostInput {
  platform: Platform;
  caption: string;
}

/**
 * Data access for social_posts. Every method takes userId as a required first
 * argument and filters on it, so one user can never read another user's post.
 * A post that belongs to someone else looks exactly like a missing one (null).
 */
export interface SocialPostRepository {
  create(userId: string, input: CreateSocialPostInput): Promise<SocialPost>;
  findById(userId: string, id: string): Promise<SocialPost | null>;
  listByUser(userId: string): Promise<SocialPost[]>;
}

export function createSocialPostRepository(prisma: PrismaClient): SocialPostRepository {
  return {
    create(userId, input) {
      return prisma.socialPost.create({
        data: { userId, platform: input.platform, caption: input.caption },
      });
    },
    findById(userId, id) {
      return prisma.socialPost.findFirst({ where: { id, userId } });
    },
    listByUser(userId) {
      return prisma.socialPost.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    },
  };
}
