import { describe, expect, test } from 'bun:test';
import { calibrateAdc12 } from '../src/calibration.ts';
describe('calibrateAdc12', () => {
  test('rounds scaled values and clamps strictly to [-2048, 2047]', () => {
    expect(calibrateAdc12(100, 1.006)).toBe(101);
    expect(calibrateAdc12(2048, 1.0)).toBe(2047);
    expect(calibrateAdc12(-2500, 1.0)).toBe(-2048);
  });
});
