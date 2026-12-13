import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
describe('runtime matrix', () => {
  test('lists Ubuntu 24.04 and Python 3.14', () => {
    const t = readFileSync(join(import.meta.dir, '../docs/runtime-matrix.md'), 'utf8');
    expect(t).toContain('24.04');
    expect(t).toContain('3.14');
  });
});
