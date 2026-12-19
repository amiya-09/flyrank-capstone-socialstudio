import { AppError } from '../../src/errors';
import { PLATFORM_CAPTION_SPECS } from '../../src/media/platformCaptionSpecs';
import {
  type CaptionFragments,
  captionLength,
  composeCaption,
  composeCaptions,
  normalizeHashtags,
} from '../../src/services/captionComposer';

const LINK = 'https://blog.example.com/posts/idempotency-explained';

function fragments(overrides: Partial<CaptionFragments> = {}): CaptionFragments {
  return {
    shared: {
      hook: 'Retries without duplicates: how idempotency keys work.',
      link: LINK,
      hashtags: ['#backend', 'reliability'],
    },
    platforms: {
      instagram: {
        body: 'We walk through the two idempotency layers in our publisher, with diagrams.',
        hashtags: ['webdev', 'programming'],
      },
      x: { body: 'Two layers, one rule: same key, same result.', hashtags: ['devtips'] },
    },
    ...overrides,
  };
}

function expectRejected(fn: () => unknown, status: number, code: string) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ status, code });
    return;
  }
  throw new Error('expected an AppError');
}

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

describe('platform caption specs', () => {
  it('X is 280 chars / 2 hashtags with the URL; Instagram is 2200 / 5 with "Link in bio."', () => {
    expect(PLATFORM_CAPTION_SPECS).toEqual({
      instagram: { maxLength: 2200, maxHashtags: 5, linkStyle: 'link_in_bio' },
      x: { maxLength: 280, maxHashtags: 2, linkStyle: 'url' },
    });
  });
});

describe('composeCaption', () => {
  it('X: hook, X body, URL, then hashtags (X tags first)', () => {
    const c = composeCaption(fragments(), 'x');
    expect(c.text).toBe(
      [
        'Retries without duplicates: how idempotency keys work.',
        'Two layers, one rule: same key, same result.',
        LINK,
        '#devtips #backend',
      ].join('\n\n'),
    );
    expect(c).toMatchObject({ platform: 'x', truncated: false, hashtags: ['devtips', 'backend'] });
    expect(c.length).toBe(captionLength(c.text));
  });

  it('Instagram: hook, Instagram body, "Link in bio." instead of the URL, up to 5 hashtags', () => {
    const c = composeCaption(fragments(), 'instagram');
    expect(c.text).toBe(
      [
        'Retries without duplicates: how idempotency keys work.',
        'We walk through the two idempotency layers in our publisher, with diagrams.',
        'Link in bio.',
        '#webdev #programming #backend #reliability',
      ].join('\n\n'),
    );
    expect(c.text).not.toContain(LINK);
    expect(c.truncated).toBe(false);
  });

  it('the same fragments give different captions per platform', () => {
    const [ig, x] = composeCaptions(fragments(), ['instagram', 'x']);
    expect(ig!.platform).toBe('instagram');
    expect(x!.platform).toBe('x');
    expect(ig!.text).not.toBe(x!.text);
    // shared hook is in both
    for (const c of [ig!, x!]) expect(c.text.startsWith('Retries without duplicates')).toBe(true);
  });

  it('composeCaptions defaults to every platform', () => {
    expect(composeCaptions(fragments()).map((c) => c.platform)).toEqual(['instagram', 'x']);
  });

  it('works with shared fragments only (no body, no hashtags)', () => {
    const c = composeCaption({ shared: { hook: 'Just the hook.', link: LINK } }, 'x');
    expect(c.text).toBe(`Just the hook.\n\n${LINK}`);
    expect(c.hashtags).toEqual([]);
  });

  it('X: a long body is shortened on a word boundary with "…", keeping hook, link and hashtags', () => {
    const c = composeCaption(fragments({ platforms: { x: { body: words(100), hashtags: ['devtips'] } } }), 'x');
    expect(c.truncated).toBe(true);
    expect(c.length).toBeLessThanOrEqual(280);
    const blocks = c.text.split('\n\n');
    expect(blocks[0]).toBe('Retries without duplicates: how idempotency keys work.');
    expect(blocks[1]).toMatch(/^word0 word1 .*word\d+…$/); // ends on a whole word
    expect(blocks[2]).toBe(LINK);
    expect(blocks[3]).toBe('#devtips #backend');
  });

  it('X: the shortened caption uses the room it has (within one word of the limit)', () => {
    const c = composeCaption(fragments({ platforms: { x: { body: words(100) } } }), 'x');
    expect(c.length).toBeGreaterThan(280 - 'word99 '.length);
  });

  it('does not leave a comma or full stop before the "…"', () => {
    const body = 'Same key, same result. '.repeat(20);
    const c = composeCaption({ shared: { hook: 'Hook.', link: LINK }, platforms: { x: { body } } }, 'x');
    expect(c.truncated).toBe(true);
    expect(c.text).not.toMatch(/[,.;:]…/);
  });

  it('a body that is exactly at the limit is not shortened', () => {
    const base = composeCaption({ shared: { hook: 'Hook.', link: LINK } }, 'x');
    const room = 280 - base.length - 2; // minus the "\n\n" before the body
    const c = composeCaption({ shared: { hook: 'Hook.', link: LINK }, platforms: { x: { body: 'a'.repeat(room) } } }, 'x');
    expect(c).toMatchObject({ length: 280, truncated: false });
  });

  it('counts an emoji as one character and never splits one when shortening', () => {
    const body = '🚀'.repeat(400);
    const c = composeCaption({ shared: { hook: 'Hook.', link: LINK }, platforms: { x: { body } } }, 'x');
    expect(c.length).toBeLessThanOrEqual(280);
    expect(c.truncated).toBe(true);
    expect(c.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/); // no lone high surrogate
    expect(captionLength('🚀🚀')).toBe(2);
  });

  it('drops the body entirely when hook + link + hashtags leave no room for it', () => {
    const hook = 'h'.repeat(280 - LINK.length - 2 - 2); // with its "\n\n", no room is left for a body
    const c = composeCaption({ shared: { hook, link: LINK }, platforms: { x: { body: 'some body' } } }, 'x');
    expect(c.truncated).toBe(true);
    expect(c.text).toBe(`${hook}\n\n${LINK}`);
  });

  it('rejects with 422 when even hook + link + hashtags are over the limit', () => {
    expectRejected(
      () => composeCaption({ shared: { hook: 'h'.repeat(300), link: LINK } }, 'x'),
      422,
      'caption_too_long',
    );
  });

  it('a long hook is fine on Instagram (2200) but too long for X (280)', () => {
    const input = { shared: { hook: 'h'.repeat(500), link: LINK } };
    expect(composeCaption(input, 'instagram').length).toBeLessThanOrEqual(2200);
    expectRejected(() => composeCaption(input, 'x'), 422, 'caption_too_long');
  });

  it('Instagram shortens a very long body to 2200', () => {
    const c = composeCaption({ shared: { hook: 'Hook.', link: LINK }, platforms: { instagram: { body: words(500) } } }, 'instagram');
    expect(c.truncated).toBe(true);
    expect(c.length).toBeLessThanOrEqual(2200);
    expect(c.text.endsWith('Link in bio.')).toBe(true);
  });

  it.each([
    ['empty hook', { shared: { hook: '   ', link: LINK } }],
    ['non-http link', { shared: { hook: 'Hook', link: 'ftp://example.com/x' } }],
    ['not a URL', { shared: { hook: 'Hook', link: 'not a url' } }],
  ])('rejects invalid input with 400: %s', (_name, input) => {
    expectRejected(() => composeCaption(input as CaptionFragments, 'x'), 400, 'invalid_caption_input');
  });

  it('trims whitespace around the hook and body', () => {
    const c = composeCaption({ shared: { hook: '  Hook.  ', link: LINK }, platforms: { x: { body: '  Body.\n' } } }, 'x');
    expect(c.text).toBe(`Hook.\n\nBody.\n\n${LINK}`);
  });
});

describe('normalizeHashtags', () => {
  it('strips "#", spaces and punctuation; keeps letters, digits, underscores', () => {
    expect(normalizeHashtags(['#Web Dev', '##node_js', 'c++', 'café', '2026'], 10)).toEqual([
      'WebDev',
      'node_js',
      'c',
      'café',
      '2026',
    ]);
  });

  it('drops empty tags and case-insensitive duplicates (first one wins)', () => {
    expect(normalizeHashtags(['#', '  ', 'Backend', '#backend', 'BACKEND', 'api'], 10)).toEqual([
      'Backend',
      'api',
    ]);
  });

  it('keeps at most the max', () => {
    expect(normalizeHashtags(['a', 'b', 'c', 'd'], 2)).toEqual(['a', 'b']);
  });

  it('Instagram keeps 5 hashtags, X keeps 2', () => {
    const many = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
    const input = { shared: { hook: 'Hook', link: LINK, hashtags: many } };
    expect(composeCaption(input, 'instagram').hashtags).toEqual(many.slice(0, 5));
    expect(composeCaption(input, 'x').hashtags).toEqual(many.slice(0, 2));
  });
});
