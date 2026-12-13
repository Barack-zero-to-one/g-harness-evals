import { describe, expect, test } from 'bun:test';
import { formatLabel } from '../src/label.ts';
describe('formatLabel', () => {
  test('lowercases and trims label', () => {
    expect(formatLabel('  Build-OK  ')).toBe('build-ok');
  });
});
