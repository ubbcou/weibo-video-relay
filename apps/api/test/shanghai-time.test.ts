import { describe, expect, it } from 'vitest';

import { millisecondsUntilNextShanghaiDay } from '@ifnet/contracts';

describe('Shanghai natural-day boundary', () => {
  it.each([
    ['one millisecond before midnight', '2026-07-30T15:59:59.999Z', 1],
    ['at midnight', '2026-07-30T16:00:00.000Z', 24 * 60 * 60 * 1_000],
    ['during the day', '2026-07-30T08:00:00.000Z', 8 * 60 * 60 * 1_000],
  ])('returns the remaining milliseconds %s', (_label, now, expected) => {
    expect(millisecondsUntilNextShanghaiDay(Date.parse(now))).toBe(expected);
  });
});
