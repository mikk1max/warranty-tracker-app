import { describe, expect, it } from 'vitest';
import { pickThreshold } from '../../functions/_shared/thresholds.ts';

const CASES: Array<[number, 30 | 7 | 1 | null]> = [
  [365, null],
  [32, null],
  [31, null],
  [30, 30],
  [29, 30],
  [15, 30],
  [8, 30],
  [7, 7],
  [6, 7],
  [2, 7],
  [1, 1],
  [0, 1],
  [-1, null],
  [-30, null],
];

describe('E3-02 pickThreshold', () => {
  it.each(CASES)('pickThreshold(%i) = %s', (days, expected) => {
    expect(pickThreshold(days)).toBe(expected);
  });
});
