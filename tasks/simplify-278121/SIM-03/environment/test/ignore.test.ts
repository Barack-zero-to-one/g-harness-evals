import { describe, expect, test } from 'bun:test';
import { isIgnored } from '../src/ignore.ts';

describe('isIgnored', () => {
  test('honors nested .kestrelignore patterns relative to their directory', () => {
    const rules = { '': ['*.log'], 'packages/app': ['generated/*.ts', 'tmp/**'] };
    expect(isIgnored('debug.log', rules)).toBe(true);
    expect(isIgnored('packages/app/generated/schema.ts', rules)).toBe(true);
    expect(isIgnored('packages/app/tmp/cache/x.json', rules)).toBe(true);
    expect(isIgnored('packages/core/generated/schema.ts', rules)).toBe(false);
  });
});
