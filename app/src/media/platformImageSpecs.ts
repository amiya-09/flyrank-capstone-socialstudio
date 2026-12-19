import type { PlatformName } from '../publishers/SocialPublisher';

/**
 * The image size and format each platform expects.
 *
 * This is the only place these numbers live. The resizer and, later, each
 * platform adapter read from here, so a size is never hard-coded twice.
 */
export interface PlatformImageSpec {
  width: number;
  height: number;
  format: 'jpeg';
}

export const PLATFORM_IMAGE_SPECS: Readonly<Record<PlatformName, PlatformImageSpec>> = Object.freeze({
  instagram: Object.freeze({ width: 1080, height: 1080, format: 'jpeg' }),
  x: Object.freeze({ width: 1600, height: 900, format: 'jpeg' }),
});

export const PLATFORMS = Object.keys(PLATFORM_IMAGE_SPECS) as PlatformName[];
