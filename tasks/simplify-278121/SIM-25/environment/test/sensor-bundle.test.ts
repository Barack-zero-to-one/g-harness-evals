import { describe, expect, test } from 'bun:test';
import { rawToCelsius } from '../src/sensor-bundle.ts';
describe('rawToCelsius', () => {
  test('scales 16 raw ticks to 1.0C', () => { expect(rawToCelsius(16)).toBe(1); });
});
