import type { PlatformName } from '../publishers/SocialPublisher';

/**
 * The caption rules each platform has.
 *
 * This is the only place these numbers live, like PLATFORM_IMAGE_SPECS for
 * image sizes. The caption composer and, later, each platform adapter read
 * from here.
 *
 * Length is counted in Unicode code points ([...text].length), the same way
 * our fake platform counts, so a caption we approve is never rejected there.
 */
export interface PlatformCaptionSpec {
  /** Most characters (code points) allowed in the whole caption. */
  maxLength: number;
  /** Most hashtags we put on one post. Extra ones are dropped. */
  maxHashtags: number;
  /**
   * How the blog link appears. Instagram caption links are not clickable,
   * so Instagram says "Link in bio." instead of pasting the URL.
   */
  linkStyle: 'url' | 'link_in_bio';
}

export const PLATFORM_CAPTION_SPECS: Readonly<Record<PlatformName, PlatformCaptionSpec>> =
  Object.freeze({
    instagram: Object.freeze({ maxLength: 2200, maxHashtags: 5, linkStyle: 'link_in_bio' }),
    x: Object.freeze({ maxLength: 280, maxHashtags: 2, linkStyle: 'url' }),
  });

/** The line Instagram gets in place of the URL. */
export const LINK_IN_BIO_TEXT = 'Link in bio.';
