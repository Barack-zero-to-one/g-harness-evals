import { describe, expect, test } from 'bun:test';
import { chamferArea } from '../src/chamfer.ts';
describe('chamferArea', () => {
  test('computes triangle area', () => {
    expect(chamferArea(4, 6)).toBe(12);
  });
});
