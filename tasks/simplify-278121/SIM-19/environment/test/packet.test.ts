import { describe, expect, test } from 'bun:test';
import { decodeChecksum, decodeHeader } from '../src/packet.ts';
describe('packet', () => {
  test('preserves decodeHeader and computes XOR checksum', () => {
    const b = new Uint8Array([1, 3, 0x10, 0x20, 0x05]);
    expect(decodeHeader(b)).toEqual({ version: 1, length: 3 });
    expect(decodeChecksum(b)).toBe(0x35);
  });
});
