import { backoffDelayMs } from '../../src/services/publishWorker';

describe('backoffDelayMs (exponential, equal jitter)', () => {
  const base = 2_000;
  const max = 60_000;

  it('doubles each attempt: always between half and all of base * 2^(attempt-1)', () => {
    expect([1, 2, 3, 4].map((a) => backoffDelayMs(a, base, max, () => 0))).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect([1, 2, 3, 4].map((a) => backoffDelayMs(a, base, max, () => 1))).toEqual([2_000, 4_000, 8_000, 16_000]);
  });

  it('never waits more than the cap', () => {
    expect(backoffDelayMs(20, base, max, () => 1)).toBe(max);
    expect(backoffDelayMs(20, base, max, () => 0)).toBe(max / 2);
  });

  it('spreads retries out (jitter), so posts that failed together do not retry together', () => {
    const values = new Set([0, 0.25, 0.5, 0.75].map((r) => backoffDelayMs(3, base, max, () => r)));
    expect(values.size).toBe(4);
  });
});
