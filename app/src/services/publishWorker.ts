import type { Logger } from 'pino';
import type { Platform } from '../generated/prisma/client';
import type { RefreshResult } from '../publishers/PlatformTokenClient';
import type { PublisherRegistry } from '../publishers';
import type { PublishResult } from '../publishers/SocialPublisher';
import type { ClaimedPost, PublishJobRepository } from '../repositories/publishJobRepository';
import type { OAuthTokens, SocialAccountRepository } from '../repositories/socialAccountRepository';

/**
 * The publish worker. It asks the database which posts are due, claims them
 * atomically, publishes each through its platform's SocialPublisher, and
 * writes the outcome back. The database is the source of truth: if the worker
 * dies at any point, the next run (this worker or another) picks up from the
 * rows, and the same platform Idempotency-Key makes the retry safe.
 *
 *   queued --claim--> publishing --accepted--> publishing + external_post_id
 *                         |                     (published only after the
 *                         |                      verified webhook, later phase)
 *                         +--429 / retryable--> queued (next_attempt_at later)
 *                         +--permanent / too many attempts--> failed
 *                         +--worker dies--> lease expires --> claimed again
 */

export interface WorkerSettings {
  /** How long a claim lasts. Must be longer than one publish call can take. */
  leaseMs: number;
  /** Posts claimed per batch. */
  batchSize: number;
  /** Publish attempts (429s not counted) before a post is marked failed. */
  maxAttempts: number;
  /** Backoff after the 1st retryable error; doubles each time. */
  retryBaseMs: number;
  /** Backoff never waits longer than this. */
  retryMaxMs: number;
  /** Wait between polls when there was nothing (or little) to do. */
  pollIntervalMs: number;
  /** Refresh the access token if it expires within this window. */
  tokenRefreshSkewMs: number;
}

export const DEFAULT_WORKER_SETTINGS: WorkerSettings = {
  leaseMs: 120_000,
  batchSize: 10,
  maxAttempts: 8,
  retryBaseMs: 2_000,
  retryMaxMs: 300_000,
  pollIntervalMs: 1_000,
  tokenRefreshSkewMs: 60_000,
};

export interface TokenRefresher {
  refresh(refreshToken: string): Promise<RefreshResult>;
}

export interface PublishWorkerDeps {
  jobs: PublishJobRepository;
  accounts: SocialAccountRepository;
  publishers: PublisherRegistry;
  tokens: TokenRefresher;
  logger: Logger;
  settings?: Partial<WorkerSettings>;
  /** Injectable clock and randomness, so tests are deterministic. */
  now?: () => Date;
  random?: () => number;
}

export type Outcome = 'accepted' | 'rescheduled' | 'failed' | 'skipped';

export interface BatchSummary {
  claimed: number;
  accepted: number;
  rescheduled: number;
  failed: number;
  /** Our write was ignored because another worker took the post over. */
  skipped: number;
}

/**
 * Exponential backoff with "equal jitter": half the delay is fixed, half is
 * random, so many posts that failed together don't all retry at the same moment.
 * attempt 1 -> 1-2 s, 2 -> 2-4 s, 3 -> 4-8 s ... (with base 2 s), capped at max.
 */
export function backoffDelayMs(attempt: number, baseMs: number, maxMs: number, random: () => number): number {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

export class PublishWorker {
  private readonly settings: WorkerSettings;
  private readonly now: () => Date;
  private readonly random: () => number;
  /** Per-platform "don't call before" times, set by a 429's Retry-After. */
  private readonly pausedUntil = new Map<Platform, number>();
  private running = false;
  private timer: NodeJS.Timeout | undefined;
  private currentTick: Promise<void> | undefined;

  constructor(private readonly deps: PublishWorkerDeps) {
    this.settings = { ...DEFAULT_WORKER_SETTINGS, ...deps.settings };
    this.now = deps.now ?? (() => new Date());
    this.random = deps.random ?? Math.random;
  }

  /** Claim and process one batch. Safe to call from many workers at once. */
  async processBatch(): Promise<BatchSummary> {
    const now = this.now();
    const claimed = await this.deps.jobs.claimDue({
      now,
      leaseMs: this.settings.leaseMs,
      limit: this.settings.batchSize,
      skipPlatforms: this.pausedPlatforms(now),
    });

    // Platforms run side by side; posts for one platform go one after another,
    // so a 429 stops the rest of that platform's batch from hammering it.
    const byPlatform = new Map<Platform, ClaimedPost[]>();
    for (const post of claimed) byPlatform.set(post.platform, [...(byPlatform.get(post.platform) ?? []), post]);

    const outcomes: Outcome[] = [];
    await Promise.all(
      [...byPlatform.values()].map(async (posts) => {
        for (const post of posts) outcomes.push(await this.processSafely(post));
      }),
    );

    const count = (o: Outcome) => outcomes.filter((x) => x === o).length;
    return {
      claimed: claimed.length,
      accepted: count('accepted'),
      rescheduled: count('rescheduled'),
      failed: count('failed'),
      skipped: count('skipped'),
    };
  }

  /** Poll until stop(). A full batch means there may be more, so go again at once. */
  start(): void {
    if (this.running) return;
    this.running = true;
    const tick = async () => {
      let full = false;
      try {
        const summary = await this.processBatch();
        full = summary.claimed === this.settings.batchSize;
        if (summary.claimed > 0) this.deps.logger.info(summary, 'batch done');
      } catch (err) {
        this.deps.logger.error({ err: { message: (err as Error).message } }, 'batch failed');
      }
      if (this.running) this.timer = setTimeout(run, full ? 0 : this.settings.pollIntervalMs);
    };
    const run = () => {
      this.currentTick = tick();
    };
    run();
  }

  /** Stop polling and wait for the batch in progress to finish its writes. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    await this.currentTick;
  }

  private pausedPlatforms(now: Date): Platform[] {
    return [...this.pausedUntil].filter(([, until]) => until > now.getTime()).map(([p]) => p);
  }

  /**
   * Any unexpected error (database down, a bug) leaves the row as it is. Its
   * lease will run out and the post will be claimed again with the same key.
   */
  private async processSafely(post: ClaimedPost): Promise<Outcome> {
    try {
      return await this.process(post);
    } catch (err) {
      this.deps.logger.error(
        { postId: post.id, platform: post.platform, err: { message: (err as Error).message } },
        'unexpected error; post will be retried after its lease expires',
      );
      return 'skipped';
    }
  }

  private async process(post: ClaimedPost): Promise<Outcome> {
    const now = this.now();

    if (now.getTime() >= post.leaseExpiresAt.getTime()) {
      // We were too slow getting to this post (a long batch, or this process
      // was paused): another worker may own it now. Don't start it.
      this.log(post, 'skipped', { reason: 'lease expired before publishing started' });
      return 'skipped';
    }

    const pausedUntil = this.pausedUntil.get(post.platform);
    if (pausedUntil !== undefined && pausedUntil > now.getTime()) {
      // Another post for this platform just got a 429 in this batch.
      return this.reschedule(post, new Date(pausedUntil), 'rate_limited: waiting for the platform cooldown', true);
    }

    if (!post.media) return this.fail(post, 'missing_media: the post has no image');

    let tokens = await this.deps.accounts.getTokens(post.userId, post.platform);
    if (!tokens) return this.fail(post, `no_connected_account: no ${post.platform} account connected`);

    if (tokens.accessTokenExpiresAt.getTime() <= now.getTime() + this.settings.tokenRefreshSkewMs) {
      const refreshed = await this.refreshTokens(post, tokens);
      if (refreshed.kind !== 'ok') return refreshed.outcome;
      tokens = refreshed.tokens;
    }

    const result = await this.deps.publishers[post.platform].publish({
      postId: post.id,
      caption: post.caption,
      mediaBase64: post.media.toString('base64'),
      // The same on every retry of this post, so the platform never makes a second one.
      idempotencyKey: `${post.id}:${post.revision}`,
      accessToken: tokens.accessToken,
    });
    return this.handleResult(post, result, tokens);
  }

  private async handleResult(post: ClaimedPost, result: PublishResult, tokens: OAuthTokens): Promise<Outcome> {
    const now = this.now();
    switch (result.kind) {
      case 'accepted': {
        const ok = await this.deps.jobs.markAccepted(post, result.externalPostId, now);
        this.log(post, ok ? 'accepted' : 'skipped', { externalPostId: result.externalPostId, replayed: result.replayed });
        return ok ? 'accepted' : 'skipped';
      }
      case 'rate_limited': {
        // Honour Retry-After for this post AND pause the whole platform.
        const until = now.getTime() + result.retryAfterSeconds * 1000;
        this.pausedUntil.set(post.platform, Math.max(until, this.pausedUntil.get(post.platform) ?? 0));
        // A 429 is the platform asking us to slow down, not the post failing,
        // so it does not use up one of the post's attempts.
        return this.reschedule(post, new Date(until), `rate_limited: retry after ${result.retryAfterSeconds}s`, true);
      }
      case 'retryable_error':
        return this.retryOrFail(post, `${result.code}: ${result.message}`);
      case 'permanent_error':
        return this.fail(post, `${result.code}: ${result.message}`);
      case 'auth_expired': {
        const refreshed = await this.refreshTokens(post, tokens);
        if (refreshed.kind !== 'ok') return refreshed.outcome;
        // Counts as an attempt, so a platform that keeps saying "expired" can't loop forever.
        return this.retryOrFail(post, 'auth_expired: token refreshed, retrying', now);
      }
    }
  }

  /**
   * Refresh, save the rotated pair (encrypted by the repository), and return it.
   * If the refresh token was already used, another worker may have rotated it a
   * moment ago: re-read the saved tokens before deciding the user must reconnect.
   */
  private async refreshTokens(
    post: ClaimedPost,
    current: OAuthTokens,
  ): Promise<{ kind: 'ok'; tokens: OAuthTokens } | { kind: 'stop'; outcome: Outcome }> {
    const result = await this.deps.tokens.refresh(current.refreshToken);
    if (result.kind === 'refreshed') {
      await this.deps.accounts.saveTokens(post.userId, post.platform, result.tokens);
      return { kind: 'ok', tokens: result.tokens };
    }
    if (result.kind === 'retryable_error') {
      return { kind: 'stop', outcome: await this.retryOrFail(post, `${result.code}: token refresh failed`) };
    }
    const latest = await this.deps.accounts.getTokens(post.userId, post.platform);
    if (latest && latest.refreshToken !== current.refreshToken) return { kind: 'ok', tokens: latest };
    return { kind: 'stop', outcome: await this.fail(post, 'reauth_required: the refresh token was rejected; reconnect the account') };
  }

  private async retryOrFail(post: ClaimedPost, reason: string, at?: Date): Promise<Outcome> {
    if (post.attempt >= this.settings.maxAttempts) {
      return this.fail(post, `gave_up after ${post.attempt} attempts; last error ${reason}`);
    }
    const delay = backoffDelayMs(post.attempt, this.settings.retryBaseMs, this.settings.retryMaxMs, this.random);
    return this.reschedule(post, at ?? new Date(this.now().getTime() + delay), reason, false);
  }

  private async reschedule(post: ClaimedPost, at: Date, reason: string, refundAttempt: boolean): Promise<Outcome> {
    const ok = await this.deps.jobs.reschedule(post, at, reason, { refundAttempt });
    this.log(post, ok ? 'rescheduled' : 'skipped', { nextAttemptAt: at.toISOString(), reason });
    return ok ? 'rescheduled' : 'skipped';
  }

  private async fail(post: ClaimedPost, reason: string): Promise<Outcome> {
    const ok = await this.deps.jobs.markFailed(post, reason);
    this.log(post, ok ? 'failed' : 'skipped', { reason });
    return ok ? 'failed' : 'skipped';
  }

  /** Post id, platform, attempt and outcome only. Never tokens, captions or images. */
  private log(post: ClaimedPost, outcome: Outcome, extra: Record<string, unknown>): void {
    const level = outcome === 'failed' ? 'warn' : 'info';
    this.deps.logger[level]({ postId: post.id, platform: post.platform, attempt: post.attempt, outcome, ...extra }, 'post processed');
  }
}
