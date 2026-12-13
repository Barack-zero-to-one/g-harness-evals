import { describe, expect, test } from 'bun:test';
import { computeTaxCents } from '../src/tax.ts';
describe('computeTaxCents', () => {
  test('rounds basis-point tax cleanly to nearest cent', () => {
    expect(computeTaxCents(199, 825)).toBe(16);
    expect(computeTaxCents(100, 750)).toBe(8);
  });
});
