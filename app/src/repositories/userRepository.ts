import type { PrismaClient } from '../db/prisma';

export interface UserRepository {
  exists(userId: string): Promise<boolean>;
  /** The id of the user with this email, creating the user if there is none. */
  findOrCreateByEmail(email: string): Promise<string>;
}

export function createUserRepository(prisma: PrismaClient): UserRepository {
  return {
    async exists(userId) {
      const row = await prisma.user.findUnique({ where: { id: userId }, select: { id: true } });
      return row !== null;
    },
    async findOrCreateByEmail(email) {
      const row = await prisma.user.upsert({ where: { email }, create: { email }, update: {}, select: { id: true } });
      return row.id;
    },
  };
}
