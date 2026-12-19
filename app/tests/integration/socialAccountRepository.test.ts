import { randomBytes } from 'node:crypto';
import { createTokenCipher } from '../../src/crypto/tokenCipher';
import { createSocialAccountRepository } from '../../src/repositories/socialAccountRepository';
import { connectTestDb, createUser, truncateAll } from './helpers';

const prisma = connectTestDb();
const cipher = createTokenCipher(randomBytes(32).toString('base64'));
const repo = createSocialAccountRepository(prisma, cipher);

const tokens = {
  accessToken: 'AT-plaintext-access-token-111',
  refreshToken: 'RT-plaintext-refresh-token-222',
  accessTokenExpiresAt: new Date('2026-12-20T00:00:00.000Z'),
};

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

interface RawRow {
  access_token_encrypted: string;
  refresh_token_encrypted: string;
}

describe('social_accounts', () => {
  it('saves and reads back the original tokens', async () => {
    const userId = await createUser(prisma);
    await repo.saveTokens(userId, 'x', tokens);
    expect(await repo.getTokens(userId, 'x')).toEqual(tokens);
  });

  it('the database row holds only ciphertext, never the plain token', async () => {
    const userId = await createUser(prisma);
    await repo.saveTokens(userId, 'instagram', tokens);

    const rows = await prisma.$queryRawUnsafe<RawRow[]>(
      'SELECT access_token_encrypted, refresh_token_encrypted FROM social_accounts',
    );
    expect(rows).toHaveLength(1);
    const dump = JSON.stringify(rows);
    expect(dump).not.toContain(tokens.accessToken);
    expect(dump).not.toContain(tokens.refreshToken);
    expect(rows[0]?.access_token_encrypted).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
    expect(rows[0]?.refresh_token_encrypted).toMatch(/^v1:[^:]+:[^:]+:[^:]+$/);
  });

  it('the same token saved for two users is stored as different ciphertext (random IV)', async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    await repo.saveTokens(alice, 'x', tokens);
    await repo.saveTokens(bob, 'x', tokens);

    const rows = await prisma.$queryRawUnsafe<RawRow[]>('SELECT access_token_encrypted FROM social_accounts');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.access_token_encrypted).not.toBe(rows[1]?.access_token_encrypted);
  });

  it('saveTokens returns a summary without any token fields', async () => {
    const userId = await createUser(prisma);
    const summary = await repo.saveTokens(userId, 'x', tokens);
    expect(Object.keys(summary).sort()).toEqual(
      ['accessTokenExpiresAt', 'createdAt', 'id', 'platform', 'updatedAt', 'userId'],
    );
  });

  it('saving again replaces the tokens (one account per user per platform)', async () => {
    const userId = await createUser(prisma);
    const first = await repo.saveTokens(userId, 'x', tokens);
    const rotated = {
      accessToken: 'AT-new',
      refreshToken: 'RT-new',
      accessTokenExpiresAt: new Date('2026-12-21T00:00:00.000Z'),
    };
    const second = await repo.saveTokens(userId, 'x', rotated);

    expect(second.id).toBe(first.id);
    expect(await repo.getTokens(userId, 'x')).toEqual(rotated);
    expect(await prisma.socialAccount.count()).toBe(1);
  });

  it("user B cannot read user A's tokens (looks the same as no account)", async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    await repo.saveTokens(alice, 'x', tokens);

    expect(await repo.getTokens(bob, 'x')).toBeNull();
    expect(await repo.getTokens(alice, 'instagram')).toBeNull();
  });

  it("ciphertext copied into another user's row does not decrypt", async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    await repo.saveTokens(alice, 'x', tokens);
    await repo.saveTokens(bob, 'x', { ...tokens, accessToken: 'AT-bob', refreshToken: 'RT-bob' });

    const aliceRow = await prisma.socialAccount.findUniqueOrThrow({
      where: { userId_platform: { userId: alice, platform: 'x' } },
    });
    await prisma.socialAccount.update({
      where: { userId_platform: { userId: bob, platform: 'x' } },
      data: { accessTokenEncrypted: aliceRow.accessTokenEncrypted },
    });

    await expect(repo.getTokens(bob, 'x')).rejects.toThrow('could not be decrypted');
  });

  it('a different key cannot read stored tokens', async () => {
    const userId = await createUser(prisma);
    await repo.saveTokens(userId, 'x', tokens);
    const otherRepo = createSocialAccountRepository(prisma, createTokenCipher(randomBytes(32).toString('base64')));
    await expect(otherRepo.getTokens(userId, 'x')).rejects.toThrow('could not be decrypted');
  });
});
