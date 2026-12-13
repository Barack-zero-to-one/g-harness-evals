import { describe, expect, test } from 'bun:test';
import { contentAddress } from '../src/cache-shards.ts';

describe('contentAddress', () => {
  test('uses 2-char hex prefix of sha256 digest as bucket', () => {
    const a = contentAddress('hello-kestrel');
    expect(a.digest.length).toBe(64);
    expect(a.bucket).toBe(a.digest.slice(0, 2));
  });
});
