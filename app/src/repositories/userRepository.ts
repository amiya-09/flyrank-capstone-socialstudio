import type { PrismaClient } from '../db/prisma';

export interface UserRepository {
  exists(userId: string): Promise<boolean>;
}

export function createUserRepository(prisma: PrismaClient): UserRepository {
  return {
    async exists(userId) {
      const row = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
      return row !== null;
    },
  };
}
