import { z } from 'zod';
import { AppError } from '../errors';
import type { PlatformName } from '../publishers/SocialPublisher';
import { PLATFORMS } from '../media/platformImageSpecs';
import { LINK_IN_BIO_TEXT, PLATFORM_CAPTION_SPECS } from '../media/platformCaptionSpecs';

/**
 * Builds one caption per platform from fragments:
 * - shared fragments every platform gets (hook, link, hashtags)
 * - platform fragments only one platform gets (body, extra hashtags)
 *
 * Pure: no database, no network, same input gives the same output.
 */

const ELLIPSIS = '…';
const BLOCK_SEPARATOR = '\n\n';

const platformFragmentSchema = z.object({
  body: z.string().optional(),
  hashtags: z.array(z.string()).optional(),
});

export const captionFragmentsSchema = z.object({
  shared: z.object({
    /** One-line summary of the blog post. Always kept whole. */
    hook: z.string().trim().min(1, 'hook is required'),
    /** The published blog post's URL. */
    link: z.url({ protocol: /^https?$/ }),
    hashtags: z.array(z.string()).optional(),
  }),
  platforms: z
    .object({ instagram: platformFragmentSchema.optional(), x: platformFragmentSchema.optional() })
    .optional(),
});

export type CaptionFragments = z.input<typeof captionFragmentsSchema>;

export interface ComposedCaption {
  platform: PlatformName;
  text: string;
  /** Code points, the way the platform counts. */
  length: number;
  /** The hashtags that made it into the caption, without "#". */
  hashtags: string[];
  /** True when the body was shortened (or dropped) to fit. */
  truncated: boolean;
}

/** Counts characters the way our fake platform does (code points). */
export function captionLength(text: string): number {
  return [...text].length;
}

/**
 * Cleans hashtags: strips "#" and anything that is not a letter, digit or
 * underscore, drops empties, removes case-insensitive duplicates (first one
 * wins), then keeps at most `max`.
 */
export function normalizeHashtags(tags: readonly string[], max: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of tags) {
    const tag = raw.replace(/[^\p{L}\p{N}_]/gu, '');
    const key = tag.toLowerCase();
    if (tag === '' || seen.has(key)) continue;
    seen.add(key);
    result.push(tag);
  }
  return result.slice(0, max);
}

/**
 * Shortens text to at most `max` code points, ending in "…". Cuts at the last
 * space when there is one, so words are not split. Returns '' when nothing
 * useful fits.
 */
function truncateOnWord(text: string, max: number): string {
  if (max <= ELLIPSIS.length) return '';
  const chars = [...text];
  const keep = max - ELLIPSIS.length;
  let cut = chars.slice(0, keep).join('');
  // Only step back if the cut landed inside a word.
  const nextChar = chars[keep];
  const cutInsideWord = nextChar !== undefined && !/\s/.test(nextChar);
  const lastSpace = cut.search(/\s\S*$/);
  if (cutInsideWord && lastSpace > 0) cut = cut.slice(0, lastSpace);
  cut = cut.replace(/[\s,;:.\-–—]+$/u, ''); // no "word,…" or "word.…"
  return cut === '' ? '' : cut + ELLIPSIS;
}

function join(blocks: ReadonlyArray<string | undefined>): string {
  return blocks.filter((b): b is string => !!b).join(BLOCK_SEPARATOR);
}

export function composeCaption(input: CaptionFragments, platform: PlatformName): ComposedCaption {
  const parsed = captionFragmentsSchema.safeParse(input);
  if (!parsed.success) {
    const message = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new AppError(400, 'invalid_caption_input', message);
  }
  const { shared, platforms } = parsed.data;
  const own = platforms?.[platform];
  const spec = PLATFORM_CAPTION_SPECS[platform];

  // Platform tags first: they were picked for this audience, so when the cap
  // cuts, the generic shared ones go.
  const hashtags = normalizeHashtags([...(own?.hashtags ?? []), ...(shared.hashtags ?? [])], spec.maxHashtags);

  const hook = shared.hook;
  const link = spec.linkStyle === 'url' ? shared.link : LINK_IN_BIO_TEXT;
  const tagLine = hashtags.length > 0 ? hashtags.map((t) => `#${t}`).join(' ') : undefined;
  const body = own?.body?.trim() || undefined;

  const build = (b: string | undefined) => join([hook, b, link, tagLine]);

  let text = build(body);
  let truncated = false;
  if (captionLength(text) > spec.maxLength && body) {
    // Room left for the body once everything else, plus its separator, is in.
    const fixed = captionLength(build(undefined)) + BLOCK_SEPARATOR.length;
    text = build(truncateOnWord(body, spec.maxLength - fixed) || undefined);
    truncated = true;
  }

  const length = captionLength(text);
  if (length > spec.maxLength) {
    throw new AppError(
      422,
      'caption_too_long',
      `${platform} caption is ${length} characters even without the body; the limit is ${spec.maxLength}`,
    );
  }
  return { platform, text, length, hashtags, truncated };
}

/** One caption per platform, in the order given. */
export function composeCaptions(
  input: CaptionFragments,
  platforms: readonly PlatformName[] = PLATFORMS,
): ComposedCaption[] {
  return platforms.map((p) => composeCaption(input, p));
}
