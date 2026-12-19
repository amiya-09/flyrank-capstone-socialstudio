import { createIdempotencyKeyRepository } from '../../src/repositories/idempotencyKeyRepository';
import { connectTestDb, createUser, truncateAll } from './helpers';

const prisma = connectTestDb();
const repo = createIdempotencyKeyRepository(prisma);

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

describe('idempotency_keys', () => {
  it('the database rejects a second row for the same (user_id, key)', async () => {
    const userId = await createUser(prisma);
    await prisma.idempotencyKey.create({ data: { userId, key: 'k1', requestHash: 'h1' } });

    await expect(
      prisma.idempotencyKey.create({ data: { userId, key: 'k1', requestHash: 'h2' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('reserve() returns the existing row instead of a second insert', async () => {
    const userId = await createUser(prisma);
    const first = await repo.reserve(userId, 'k1', 'hash-a');
    const second = await repo.reserve(userId, 'k1', 'hash-b');

    expect(first.reserved).toBe(true);
    expect(second.reserved).toBe(false);
    if (second.reserved) throw new Error('unreachable');
    // The stored hash is the first request's, so the service can spot a different body.
    expect(second.existing.requestHash).toBe('hash-a');
    expect(await prisma.idempotencyKey.count()).toBe(1);
  });

  it('concurrent reserve() calls with the same key: exactly one wins', async () => {
    const userId = await createUser(prisma);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => repo.reserve(userId, 'race', 'h')),
    );
    expect(results.filter((r) => r.reserved)).toHaveLength(1);
    expect(await prisma.idempotencyKey.count()).toBe(1);
  });

  it('two different users can use the same key', async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    expect((await repo.reserve(alice, 'shared', 'h')).reserved).toBe(true);
    expect((await repo.reserve(bob, 'shared', 'h')).reserved).toBe(true);
  });

  it('saveResponse() stores the status and body; another user cannot see the key', async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    await repo.reserve(alice, 'k1', 'h');
    await repo.saveResponse(alice, 'k1', 201, { id: 'abc' });

    const row = await repo.find(alice, 'k1');
    expect(row?.responseStatus).toBe(201);
    expect(row?.responseBody).toEqual({ id: 'abc' });
    expect(await repo.find(bob, 'k1')).toBeNull();
  });
});
