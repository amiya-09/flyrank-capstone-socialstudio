import sharp from 'sharp';
import { AppError } from '../errors';
import type { PlatformName } from '../publishers/SocialPublisher';
import { PLATFORM_IMAGE_SPECS, PLATFORMS } from '../media/platformImageSpecs';

/** Largest original we accept. */
export const MAX_SOURCE_IMAGE_BYTES = 10 * 1024 * 1024;

/** Formats a blog image is realistically in. Anything else is rejected. */
const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp']);

const JPEG_QUALITY = 85;

export interface ImageVariant {
  platform: PlatformName;
  width: number;
  height: number;
  format: 'jpeg';
  data: Buffer;
}

/**
 * Checks the original before any resizing: size limit first (cheap), then
 * that it really decodes as one of the accepted formats.
 */
async function assertUsableImage(source: Buffer): Promise<void> {
  if (source.length === 0) {
    throw new AppError(400, 'invalid_image', 'Image is empty');
  }
  if (source.length > MAX_SOURCE_IMAGE_BYTES) {
    throw new AppError(413, 'image_too_large', 'Image is larger than 10 MB');
  }
  let format: string | undefined;
  try {
    format = (await sharp(source).metadata()).format;
  } catch {
    throw new AppError(400, 'invalid_image', 'File is not a readable image');
  }
  if (!format || !ACCEPTED_FORMATS.has(format)) {
    throw new AppError(400, 'invalid_image', 'Image must be JPEG, PNG or WebP');
  }
}

/** Makes the variant for one platform. Expects an already-checked source. */
async function renderVariant(source: Buffer, platform: PlatformName): Promise<ImageVariant> {
  const spec = PLATFORM_IMAGE_SPECS[platform];
  let data: Buffer;
  try {
    data = await sharp(source)
      .rotate() // apply the phone's EXIF orientation, so the photo is upright
      .flatten({ background: '#ffffff' }) // JPEG has no transparency
      .resize(spec.width, spec.height, { fit: 'cover', position: 'centre' })
      .jpeg({ quality: JPEG_QUALITY }) // metadata (EXIF, GPS) is dropped by default
      .toBuffer();
  } catch {
    // e.g. a truncated file whose header still reads fine
    throw new AppError(400, 'invalid_image', 'File is not a readable image');
  }
  return { platform, width: spec.width, height: spec.height, format: spec.format, data };
}

/**
 * Turns one original image into one variant per platform
 * (Instagram 1080x1080, X 1600x900), cropped to fill without stretching.
 */
export async function createImageVariants(
  source: Buffer,
  platforms: readonly PlatformName[] = PLATFORMS,
): Promise<ImageVariant[]> {
  await assertUsableImage(source);
  return Promise.all(platforms.map((p) => renderVariant(source, p)));
}
