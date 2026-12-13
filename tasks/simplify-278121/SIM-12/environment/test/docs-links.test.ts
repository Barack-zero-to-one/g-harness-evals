import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('release-guide links', () => {
  test('all local relative markdown links resolve and point to api-v3 (not deprecated api-v2)', () => {
    const text = readFileSync(join(import.meta.dir, '../docs/release-guide.md'), 'utf8');
    const matches = [...text.matchAll(/\]\((\.\/[^)]+)\)/g)];
    expect(matches.length).toBeGreaterThan(0);
    for (const m of matches) {
      const target = join(import.meta.dir, '../docs', m[1]!);
      expect(existsSync(target)).toBe(true);
    }
    expect(text).toContain('./api-v3.md');
    expect(text).not.toContain('./api-v2.md');
  });
});
