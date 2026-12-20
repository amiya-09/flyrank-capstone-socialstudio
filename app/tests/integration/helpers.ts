import { randomUUID } from 'node:crypto';
import { createPrismaClient, type PrismaClient } from '../../src/db/prisma';
import { testDatabaseUrl } from '../testDb';

export function connectTestDb(): PrismaClient {
  return createPrismaClient(testDatabaseUrl());
}

export async function truncateAll(prisma: PrismaClient): Promise<void> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE webhook_events, campaigns, social_accounts, idempotency_keys, social_posts, users RESTART IDENTITY CASCADE',
  );
}

export async function createUser(prisma: PrismaClient): Promise<string> {
  const user = await prisma.user.create({ data: { email: `${randomUUID()}@example.test` } });
  return user.id;
}
