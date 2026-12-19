import type { PrismaClient } from '../db/prisma';
import { Prisma, type IdempotencyKey } from '../generated/prisma/client';

export type ReserveResult =
  | { reserved: true; record: IdempotencyKey }
  /** A row for (userId, key) already exists; the caller decides replay / 409 / 422. */
  | { reserved: false; existing: IdempotencyKey };

/**
 * Data access for idempotency_keys. The database's unique (user_id, key)
 * index is what makes reserve() safe under concurrency: two requests with the
 * same key cannot both insert, whatever the timing.
 */
export interface IdempotencyKeyRepository {
  reserve(userId: string, key: string, requestHash: string): Promise<ReserveResult>;
  find(userId: string, key: string): Promise<IdempotencyKey | null>;
  saveResponse(userId: string, key: string, status: number, body: unknown): Promise<void>;
}

export function createIdempotencyKeyRepository(prisma: PrismaClient): IdempotencyKeyRepository {
  const find = (userId: string, key: string) =>
    prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });

  return {
    find,
    async reserve(userId, key, requestHash) {
      try {
        const record = await prisma.idempotencyKey.create({ data: { userId, key, requestHash } });
        return { reserved: true, record };
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          const existing = await find(userId, key);
          if (existing) return { reserved: false, existing };
        }
        throw err;
      }
    },
    async saveResponse(userId, key, status, body) {
      await prisma.idempotencyKey.update({
        where: { userId_key: { userId, key } },
        data: { responseStatus: status, responseBody: body as Prisma.InputJsonValue },
      });
    },
  };
}
