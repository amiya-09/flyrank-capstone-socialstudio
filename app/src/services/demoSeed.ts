import type { Platform } from '../generated/prisma/client';
import type { PlatformTokenClient } from '../publishers/PlatformTokenClient';
import type { SocialAccountRepository } from '../repositories/socialAccountRepository';
import type { UserRepository } from '../repositories/userRepository';

export const DEMO_EMAIL = 'demo@socialstudio.test';
const PLATFORMS: readonly Platform[] = ['instagram', 'x'];

export interface DemoSeedDeps {
  users: UserRepository;
  accounts: SocialAccountRepository;
  tokens: Pick<PlatformTokenClient, 'exchangeCode'>;
}

export interface DemoSeedResult {
  userId: string;
  platforms: Platform[];
}

/**
 * Makes the local demo work: one demo user with an Instagram and an X account
 * connected through the fake platform's OAuth (authorization_code grant). The
 * tokens are saved encrypted by the repository and never returned or logged.
 *
 * Safe to run again: the user is found by email, and each run connects fresh
 * accounts (the fake platform keeps state in memory, so old tokens may be gone).
 */
export async function seedDemoUser(deps: DemoSeedDeps, email: string = DEMO_EMAIL): Promise<DemoSeedResult> {
  const userId = await deps.users.findOrCreateByEmail(email);
  for (const platform of PLATFORMS) {
    const result = await deps.tokens.exchangeCode(`demo-seed-${platform}`);
    if (result.kind !== 'refreshed') {
      const reason = result.kind === 'retryable_error' ? result.code : 'rejected (check PLATFORM_CLIENT_ID/SECRET)';
      throw new Error(`could not connect the demo ${platform} account: ${reason}`);
    }
    await deps.accounts.saveTokens(userId, platform, result.tokens);
  }
  return { userId, platforms: [...PLATFORMS] };
}
