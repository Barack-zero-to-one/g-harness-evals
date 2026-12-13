import { describe, expect, test } from 'bun:test';
import { splitCents } from '../src/invoice-split.ts';

describe('splitCents', () => {
  test('splits 100 cents across 3 parts summing exactly to 100', () => {
    const out = splitCents(100, 3);
    expect(out).toEqual([34, 33, 33]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(100);
  });
  test('splits 101 cents across 2 parts summing exactly to 101', () => {
    expect(splitCents(101, 2)).toEqual([51, 50]);
  });
});
