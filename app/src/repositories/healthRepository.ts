import type { PrismaClient } from '../db/prisma';

export interface HealthRepository {
  /** Resolves if the database answers a trivial query, rejects otherwise. */
  ping(): Promise<void>;
}

export function createHealthRepository(prisma: PrismaClient): HealthRepository {
  return {
    async ping() {
      await prisma.$queryRaw`SELECT 1`;
    },
  };
}
