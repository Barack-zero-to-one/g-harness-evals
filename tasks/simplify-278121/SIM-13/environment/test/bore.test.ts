import { describe, expect, test } from 'bun:test';
import { boreRadiusMm } from '../src/bore.ts';
describe('boreRadiusMm', () => {
  test('computes half of diameter', () => {
    expect(boreRadiusMm(24)).toBe(12);
  });
});
