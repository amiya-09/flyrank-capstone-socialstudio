import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../errors';
import { requestHash } from '../lib/requestHash';
import { PLATFORMS } from '../media/platformImageSpecs';
import type {
  CampaignRepository,
  CampaignView,
  NewCampaignPost,
  StoredIdempotencyKey,
} from '../repositories/campaignRepository';
import { captionFragmentsSchema, composeCaptions } from './captionComposer';
import { createImageVariants, MAX_SOURCE_IMAGE_BYTES } from './imageVariants';

/**
 * Turns one blog post into a campaign: one queued social_post per platform,
 * each with its own caption and resized image.
 *
 * Client -> our API idempotency lives here. The client sends an
 * Idempotency-Key; we store it, with a hash of the request and the response,
 * in the same transaction as the campaign. Then:
 * - same key, same body      -> the stored response again, nothing new saved
 * - same key, different body -> 422 idempotency_key_reuse
 * Requests that fail validation are not stored, so they can be fixed and resent
 * with the same key.
 */

/** base64 of a 10 MB image is about 13.4 MB of text. */
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_SOURCE_IMAGE_BYTES / 3) * 4;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export const createCampaignSchema = z.strictObject({
  captions: captionFragmentsSchema,
  image_base64: z
    .string()
    .min(1, 'image_base64 is required')
    .max(MAX_IMAGE_BASE64_LENGTH, 'image is larger than 10 MB')
    .refine((v) => v.length % 4 === 0 && BASE64.test(v), 'must be plain base64 (no data: prefix)'),
  platforms: z
    .array(z.enum(PLATFORMS as [string, ...string[]]))
    .min(1)
    .refine((list) => new Set(list).size === list.length, 'platforms must not repeat')
    .default([...PLATFORMS]),
  /** ISO 8601 with a time zone, e.g. "2026-12-24T09:00:00Z". Omitted = as soon as possible. */
  scheduled_at: z.iso.datetime({ offset: true }).optional(),
});

export type CreateCampaignInput = z.input<typeof createCampaignSchema>;

/** Idempotency-Key header rules: 1-255 visible ASCII characters. */
const IdempotencyKeySchema = z.string().regex(/^[\x21-\x7e]{1,255}$/);

export interface ServiceResponse {
  status: number;
  body: unknown;
  /** True when this is a stored response being returned again. */
  replayed: boolean;
}

export interface CampaignService {
  create(userId: string, idempotencyKey: string | undefined, body: unknown): Promise<ServiceResponse>;
  get(userId: string, campaignId: string): Promise<unknown>;
}

export interface CampaignServiceDeps {
  campaigns: CampaignRepository;
  now?: () => Date;
}

export function createCampaignService({ campaigns, now = () => new Date() }: CampaignServiceDeps): CampaignService {
  return {
    async create(userId, idempotencyKey, body) {
      const key = parseIdempotencyKey(idempotencyKey);
      const input = parseBody(body);
      const hash = requestHash(input);

      // Fast path: a retry of a request we already finished. No image work needed.
      const existing = await campaigns.findIdempotencyKey(userId, key);
      if (existing) return resolveExisting(existing, hash);

      const platforms = input.platforms as (typeof PLATFORMS)[number][];
      const captions = composeCaptions(input.captions, platforms);
      const variants = await createImageVariants(Buffer.from(input.image_base64, 'base64'), platforms);

      const createdAt = now();
      const scheduledAt = input.scheduled_at ? new Date(input.scheduled_at) : createdAt;
      const posts: NewCampaignPost[] = platforms.map((platform) => ({
        id: randomUUID(),
        platform,
        caption: captions.find((c) => c.platform === platform)!.text,
        media: variants.find((v) => v.platform === platform)!.data,
      }));
      const campaign = { id: randomUUID(), link: input.captions.shared.link, scheduledAt, createdAt, posts };

      // The ids are made here, so the response can be stored with the key in
      // the same transaction as the rows it describes.
      const responseBody = toCampaignJson({
        id: campaign.id,
        link: campaign.link,
        scheduledAt,
        createdAt,
        posts: posts.map((p) => ({
          id: p.id,
          platform: p.platform,
          caption: p.caption,
          status: 'queued',
          scheduledAt,
          nextAttemptAt: scheduledAt,
          attempts: 0,
          externalPostId: null,
          lastError: null,
        })),
      });

      const result = await campaigns.createWithIdempotencyKey(userId, campaign, {
        key,
        requestHash: hash,
        responseStatus: 201,
        responseBody,
      });
      if (!result.created) return resolveExisting(result.existing, hash);
      return { status: 201, body: responseBody, replayed: false };
    },

    async get(userId, campaignId) {
      const found = z.uuid().safeParse(campaignId).success ? await campaigns.findById(userId, campaignId) : null;
      if (!found) throw new AppError(404, 'not_found', 'Campaign not found');
      return toCampaignJson(found);
    },
  };
}

function parseIdempotencyKey(header: string | undefined): string {
  if (header === undefined || header === '') {
    throw new AppError(400, 'missing_idempotency_key', 'Idempotency-Key header is required');
  }
  if (!IdempotencyKeySchema.safeParse(header).success) {
    throw new AppError(400, 'invalid_idempotency_key', 'Idempotency-Key must be 1-255 visible ASCII characters');
  }
  return header;
}

function parseBody(body: unknown): z.output<typeof createCampaignSchema> {
  const parsed = createCampaignSchema.safeParse(body ?? {});
  if (!parsed.success) {
    const message = parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    throw new AppError(400, 'invalid_request', message);
  }
  return parsed.data;
}

function resolveExisting(existing: StoredIdempotencyKey, hash: string): ServiceResponse {
  if (existing.requestHash !== hash) {
    throw new AppError(422, 'idempotency_key_reuse', 'This Idempotency-Key was already used with a different request body');
  }
  if (existing.responseStatus === null) {
    // Only possible for a key reserved outside the campaign transaction.
    throw new AppError(409, 'request_in_progress', 'A request with this Idempotency-Key is still running');
  }
  return { status: existing.responseStatus, body: existing.responseBody, replayed: true };
}

/** The API's JSON shape (snake_case). Never includes image bytes. */
function toCampaignJson(c: CampaignView) {
  return {
    id: c.id,
    link: c.link,
    scheduled_at: c.scheduledAt.toISOString(),
    created_at: c.createdAt.toISOString(),
    posts: c.posts.map((p) => ({
      id: p.id,
      platform: p.platform,
      caption: p.caption,
      status: p.status,
      scheduled_at: p.scheduledAt.toISOString(),
      next_attempt_at: p.nextAttemptAt.toISOString(),
      attempts: p.attempts,
      external_post_id: p.externalPostId,
      last_error: p.lastError,
    })),
  };
}
