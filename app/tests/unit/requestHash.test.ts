import { canonicalJson, requestHash } from '../../src/lib/requestHash';

describe('requestHash', () => {
  it('ignores object key order, at every level', () => {
    const a = { b: 1, a: { y: [1, { q: 1, p: 2 }], x: 'z' } };
    const b = { a: { x: 'z', y: [1, { p: 2, q: 1 }] }, b: 1 };
    expect(canonicalJson(a)).toBe(canonicalJson(b));
    expect(requestHash(a)).toBe(requestHash(b));
  });

  it('keeps array order (a different order is a different request)', () => {
    expect(requestHash({ p: ['x', 'instagram'] })).not.toBe(requestHash({ p: ['instagram', 'x'] }));
  });

  it('changes when any value changes', () => {
    expect(requestHash({ caption: 'a' })).not.toBe(requestHash({ caption: 'b' }));
  });

  it('treats a missing key and an undefined key the same', () => {
    expect(requestHash({ a: 1, b: undefined })).toBe(requestHash({ a: 1 }));
  });

  it('is a 64-character sha256 hex string', () => {
    expect(requestHash({})).toMatch(/^[0-9a-f]{64}$/);
  });
});
