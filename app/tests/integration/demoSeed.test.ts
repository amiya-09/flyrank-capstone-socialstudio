import { randomBytes } from 'node:crypto';
import { createTokenCipher } from '../../src/crypto/tokenCipher';
import type { RefreshResult } from '../../src/publishers/PlatformTokenClient';
import { createSocialAccountRepository } from '../../src/repositories/socialAccountRepository';
import { createUserRepository } from '../../src/repositories/userRepository';
import { DEMO_EMAIL, seedDemoUser } from '../../src/services/demoSeed';
import { connectTestDb, truncateAll } from './helpers';

const prisma = connectTestDb();
const accounts = createSocialAccountRepository(prisma, createTokenCipher(randomBytes(32).toString('base64')));
const users = createUserRepository(prisma);
const expiresAt = new Date('2026-12-20T11:00:00.000Z');

/** Stands in for the fake platform's /oauth/token: a fresh pair per call. */
function fakeTokens() {
  const codes: string[] = [];
  let n = 0;
  return {
    codes,
    exchangeCode: async (code: string): Promise<RefreshResult> => {
      codes.push(code);
      n += 1;
      return { kind: 'refreshed', tokens: { accessToken: `AT-${n}`, refreshToken: `RT-${n}`, accessTokenExpiresAt: expiresAt } };
    },
  };
}

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

describe('seedDemoUser', () => {
  it('creates the demo user and connects an Instagram and an X account, tokens encrypted', async () => {
    const tokens = fakeTokens();
    const result = await seedDemoUser({ users, accounts, tokens });

    expect(result.platforms).toEqual(['instagram', 'x']);
    expect(tokens.codes).toEqual(['demo-seed-instagram', 'demo-seed-x']);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: result.userId } });
    expect(user.email).toBe(DEMO_EMAIL);
    expect(await accounts.getTokens(result.userId, 'instagram')).toEqual({
      accessToken: 'AT-1',
      refreshToken: 'RT-1',
      accessTokenExpiresAt: expiresAt,
    });
    expect((await accounts.getTokens(result.userId, 'x'))?.accessToken).toBe('AT-2');

    const raw = JSON.stringify(await prisma.$queryRawUnsafe('SELECT * FROM social_accounts'));
    expect(raw).not.toContain('AT-1');
    expect(raw).not.toContain('RT-2');
  });

  it('running it again keeps the same user and replaces the tokens', async () => {
    const tokens = fakeTokens();
    const first = await seedDemoUser({ users, accounts, tokens });
    const second = await seedDemoUser({ users, accounts, tokens });

    expect(second.userId).toBe(first.userId);
    expect(await prisma.user.count()).toBe(1);
    expect(await prisma.socialAccount.count()).toBe(2);
    expect((await accounts.getTokens(first.userId, 'x'))?.accessToken).toBe('AT-4');
  });

  it('stops with a clear message when the platform rejects the client credentials', async () => {
    const tokens = { exchangeCode: async (): Promise<RefreshResult> => ({ kind: 'invalid_grant' }) };
    await expect(seedDemoUser({ users, accounts, tokens })).rejects.toThrow(
      'could not connect the demo instagram account: rejected (check PLATFORM_CLIENT_ID/SECRET)',
    );
    expect(await prisma.socialAccount.count()).toBe(0);
  });
});
