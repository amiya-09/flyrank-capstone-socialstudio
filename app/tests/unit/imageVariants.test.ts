import sharp from 'sharp';
import { AppError } from '../../src/errors';
import { PLATFORM_IMAGE_SPECS } from '../../src/media/platformImageSpecs';
import { createImageVariants, MAX_SOURCE_IMAGE_BYTES } from '../../src/services/imageVariants';

type RGB = { r: number; g: number; b: number };
const RED: RGB = { r: 255, g: 0, b: 0 };
const GREEN: RGB = { r: 0, g: 255, b: 0 };
const BLUE: RGB = { r: 0, g: 0, b: 255 };

function solid(width: number, height: number, color: RGB, format: 'jpeg' | 'png' = 'jpeg') {
  return sharp({ create: { width, height, channels: 3, background: color } })[format]().toBuffer();
}

/** Side-by-side colour blocks, left to right, each `blockWidth` wide. */
async function stripes(blockWidth: number, height: number, colors: RGB[]) {
  const blocks = await Promise.all(colors.map((c) => solid(blockWidth, height, c, 'png')));
  return sharp({
    create: { width: blockWidth * colors.length, height, channels: 3, background: RED },
  })
    .composite(blocks.map((input, i) => ({ input, left: i * blockWidth, top: 0 })))
    .png();
}

async function pixel(image: Buffer, x: number, y: number): Promise<RGB> {
  const { data, info } = await sharp(image).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return { r: data[i]!, g: data[i + 1]!, b: data[i + 2]! };
}

/** JPEG is lossy, so compare colours loosely. */
function expectColor(actual: RGB, expected: RGB) {
  for (const ch of ['r', 'g', 'b'] as const) {
    expect(Math.abs(actual[ch] - expected[ch])).toBeLessThan(40);
  }
}

async function expectRejected(promise: Promise<unknown>, status: number, code: string) {
  await expect(promise).rejects.toBeInstanceOf(AppError);
  await expect(promise).rejects.toMatchObject({ status, code });
}

describe('platform image specs', () => {
  it('Instagram is 1080x1080 and X is 1600x900, both JPEG', () => {
    expect(PLATFORM_IMAGE_SPECS).toEqual({
      instagram: { width: 1080, height: 1080, format: 'jpeg' },
      x: { width: 1600, height: 900, format: 'jpeg' },
    });
  });
});

describe('createImageVariants', () => {
  const sources: Array<[string, () => Promise<Buffer>]> = [
    ['large landscape JPEG (4000x3000)', () => solid(4000, 3000, BLUE)],
    ['tall portrait JPEG (800x1200)', () => solid(800, 1200, BLUE)],
    ['tiny square PNG (200x200), scaled up', () => solid(200, 200, BLUE, 'png')],
    [
      'WebP (1200x630)',
      () => sharp({ create: { width: 1200, height: 630, channels: 3, background: BLUE } }).webp().toBuffer(),
    ],
  ];

  it.each(sources)('%s -> Instagram 1080x1080 and X 1600x900 JPEGs', async (_name, make) => {
    const variants = await createImageVariants(await make());

    expect(variants.map((v) => v.platform)).toEqual(['instagram', 'x']);
    for (const variant of variants) {
      // Open the real output bytes, not just the reported numbers.
      const meta = await sharp(variant.data).metadata();
      const spec = PLATFORM_IMAGE_SPECS[variant.platform];
      expect({ width: meta.width, height: meta.height, format: meta.format }).toEqual({
        width: spec.width,
        height: spec.height,
        format: 'jpeg',
      });
      expect({ width: variant.width, height: variant.height }).toEqual({
        width: spec.width,
        height: spec.height,
      });
    }
  });

  it('can make a variant for a single platform', async () => {
    const variants = await createImageVariants(await solid(500, 500, BLUE), ['x']);
    expect(variants).toHaveLength(1);
    const meta = await sharp(variants[0]!.data).metadata();
    expect([meta.width, meta.height]).toEqual([1600, 900]);
  });

  it('crops the edges to fill the box instead of stretching (keeps the centre)', async () => {
    // 3000x1000: red | green | blue. A centre crop to a square is all green.
    // Stretching would squeeze red and blue into the square's edges.
    const source = await (await stripes(1000, 1000, [RED, GREEN, BLUE])).toBuffer();
    const [instagram] = await createImageVariants(source, ['instagram']);
    const data = instagram!.data;

    expectColor(await pixel(data, 5, 540), GREEN);
    expectColor(await pixel(data, 540, 540), GREEN);
    expectColor(await pixel(data, 1074, 540), GREEN);
  });

  it('turns phone photos upright using the EXIF orientation', async () => {
    // Stored as 400x200, left red / right blue, with "rotate 90° clockwise".
    // Shown upright it is 200x400 with red on top and blue at the bottom.
    const source = await (await stripes(200, 200, [RED, BLUE])).jpeg().withMetadata({ orientation: 6 }).toBuffer();
    const [instagram] = await createImageVariants(source, ['instagram']);
    const data = instagram!.data;

    expectColor(await pixel(data, 540, 20), RED);
    expectColor(await pixel(data, 540, 1060), BLUE);
  });

  it('fills a transparent background with white', async () => {
    const transparent = await sharp({
      create: { width: 300, height: 300, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
    })
      .png()
      .toBuffer();
    const [instagram] = await createImageVariants(transparent, ['instagram']);

    expectColor(await pixel(instagram!.data, 540, 540), { r: 255, g: 255, b: 255 });
  });

  it('strips hidden metadata such as EXIF (GPS, camera, orientation)', async () => {
    const source = await sharp({ create: { width: 600, height: 400, channels: 3, background: BLUE } })
      .jpeg()
      .withExif({ IFD0: { Make: 'TestPhone', Model: 'GPS-Cam' } })
      .toBuffer();
    expect((await sharp(source).metadata()).exif).toBeDefined();

    for (const variant of await createImageVariants(source)) {
      const meta = await sharp(variant.data).metadata();
      expect(meta.exif).toBeUndefined();
      expect(meta.orientation).toBeUndefined();
    }
  });

  describe('input checks', () => {
    it('rejects a file that is not an image', async () => {
      await expectRejected(
        createImageVariants(Buffer.from('this is just text renamed to photo.jpg')),
        400,
        'invalid_image',
      );
    });

    it('rejects an empty file', async () => {
      await expectRejected(createImageVariants(Buffer.alloc(0)), 400, 'invalid_image');
    });

    it('rejects a format we do not accept (GIF)', async () => {
      const gif = await sharp({ create: { width: 50, height: 50, channels: 3, background: BLUE } })
        .gif()
        .toBuffer();
      await expectRejected(createImageVariants(gif), 400, 'invalid_image');
    });

    it('rejects a truncated image whose header still looks fine', async () => {
      const full = await solid(2000, 2000, BLUE);
      await expectRejected(createImageVariants(full.subarray(0, 400)), 400, 'invalid_image');
    });

    it('rejects a file over 10 MB without trying to decode it', async () => {
      const tooBig = Buffer.alloc(MAX_SOURCE_IMAGE_BYTES + 1);
      await expectRejected(createImageVariants(tooBig), 413, 'image_too_large');
    });

    it('accepts a file of exactly 10 MB if it is a real image', async () => {
      const image = await solid(100, 100, BLUE);
      // Pad a real JPEG to the limit: decoders ignore bytes after the end marker.
      const padded = Buffer.concat([image, Buffer.alloc(MAX_SOURCE_IMAGE_BYTES - image.length)]);
      expect(padded.length).toBe(MAX_SOURCE_IMAGE_BYTES);
      await expect(createImageVariants(padded)).resolves.toHaveLength(2);
    });
  });
});
