import { randomBytes } from 'node:crypto';
import pino from 'pino';
import { createTokenCipher } from '../../src/crypto/tokenCipher';
import type { PrismaClient } from '../../src/db/prisma';
import type { Platform } from '../../src/generated/prisma/client';
import type { PublisherRegistry } from '../../src/publishers';
import type { RefreshResult } from '../../src/publishers/PlatformTokenClient';
import type { PublishRequest, PublishResult, SocialPublisher } from '../../src/publishers/SocialPublisher';
import { createPublishJobRepository } from '../../src/repositories/publishJobRepository';
import { createSocialAccountRepository } from '../../src/repositories/socialAccountRepository';
import { PublishWorker, type WorkerSettings } from '../../src/services/publishWorker';

/** A test clock the test moves by hand. */
export class TestClock {
  constructor(private t: number) {}
  now = (): Date => new Date(this.t);
  advance(ms: number): void {
    this.t += ms;
  }
}

type Script = (req: PublishRequest) => PublishResult | Promise<PublishResult>;

/**
 * An in-memory platform that behaves like the fake platform's idempotency:
 * a new Idempotency-Key creates a post; the same key again replays the same
 * post id. `createdPosts` is how many posts the "platform" really made.
 * Tests can script the next answers (429, 503, timeouts, a crash...).
 */
export class RecordingPlatform {
  readonly calls: PublishRequest[] = [];
  readonly postsByKey = new Map<string, string>();
  private readonly scripts: Script[] = [];

  get createdPosts(): number {
    return this.postsByKey.size;
  }

  /** Queue answers for the next calls, in order. */
  next(...scripts: Script[]): void {
    this.scripts.push(...scripts);
  }

  /** What the real platform does: create once per key, replay afterwards. */
  accept = (req: PublishRequest): PublishResult => {
    const existing = this.postsByKey.get(req.idempotencyKey);
    if (existing) return { kind: 'accepted', externalPostId: existing, replayed: true };
    const id = `post_${this.postsByKey.size + 1}`;
    this.postsByKey.set(req.idempotencyKey, id);
    return { kind: 'accepted', externalPostId: id, replayed: false };
  };

  publisher(platform: Platform): SocialPublisher {
    return {
      platform,
      publish: async (req) => {
        this.calls.push(req);
        const script = this.scripts.shift() ?? this.accept;
        return script(req);
      },
    };
  }

  registry(): PublisherRegistry {
    return { instagram: this.publisher('instagram'), x: this.publisher('x') };
  }
}

export class FakeTokenServer {
  readonly refreshCalls: string[] = [];
  answer: () => RefreshResult = () => ({
    kind: 'refreshed',
    tokens: {
      accessToken: `AT-refreshed-${this.refreshCalls.length}`,
      refreshToken: `RT-refreshed-${this.refreshCalls.length}`,
      accessTokenExpiresAt: new Date('2030-01-01T00:00:00Z'),
    },
  });
  refresh = async (refreshToken: string): Promise<RefreshResult> => {
    this.refreshCalls.push(refreshToken);
    return this.answer();
  };
}

export const silentLogger = pino({ level: 'silent' });

export function workerKit(prisma: PrismaClient, clock: TestClock, settings: Partial<WorkerSettings> = {}) {
  const cipher = createTokenCipher(randomBytes(32).toString('base64'));
  const accounts = createSocialAccountRepository(prisma, cipher);
  const jobs = createPublishJobRepository(prisma);
  const platform = new RecordingPlatform();
  const tokens = new FakeTokenServer();
  const makeWorker = (overrides: Partial<WorkerSettings> = {}) =>
    new PublishWorker({
      jobs,
      accounts,
      publishers: platform.registry(),
      tokens,
      logger: silentLogger,
      now: clock.now,
      random: () => 0.5,
      settings: { leaseMs: 60_000, batchSize: 10, maxAttempts: 4, retryBaseMs: 2_000, retryMaxMs: 60_000, ...settings, ...overrides },
    });
  return { accounts, jobs, platform, tokens, makeWorker };
}

export async function connectAccount(
  accounts: ReturnType<typeof createSocialAccountRepository>,
  userId: string,
  platform: Platform,
  expiresAt = new Date('2030-01-01T00:00:00Z'),
): Promise<void> {
  await accounts.saveTokens(userId, platform, {
    accessToken: `AT-${platform}-original`,
    refreshToken: `RT-${platform}-original`,
    accessTokenExpiresAt: expiresAt,
  });
}

export async function createDuePost(
  prisma: PrismaClient,
  userId: string,
  platform: Platform,
  dueAt: Date,
  overrides: { media?: Buffer | null } = {},
) {
  const media = overrides.media === undefined ? Buffer.from([0xff, 0xd8, 0xff, 0xd9]) : overrides.media;
  return prisma.socialPost.create({
    data: {
      userId,
      platform,
      caption: `hello ${platform}`,
      media: media ? new Uint8Array(media) : null,
      scheduledAt: dueAt,
      nextAttemptAt: dueAt,
    },
  });
}
