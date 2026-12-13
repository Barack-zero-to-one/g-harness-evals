import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
describe('openapi bundle', () => {
  test('bundle source_sha256 matches spec/openapi.json exactly', () => {
    const spec = readFileSync(join(import.meta.dir, '../spec/openapi.json'), 'utf8');
    const expected = createHash('sha256').update(spec, 'utf8').digest('hex');
    const bundle = JSON.parse(readFileSync(join(import.meta.dir, '../dist/openapi-bundle.json'), 'utf8'));
    expect(bundle.source_sha256).toBe(expected);
    expect(bundle.version).toBe('3.1.0');
  });
});
