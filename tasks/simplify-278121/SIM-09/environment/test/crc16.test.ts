import { describe, expect, test } from 'bun:test';
import { encodeFrame } from '../src/encoder.ts';
import { decodeFrame } from '../src/decoder.ts';

describe('CRC-16 framing', () => {
  test('encodes and decodes big-endian CRC-16 frame', () => {
    const payload = new TextEncoder().encode('123456789');
    const frame = encodeFrame(payload);
    expect(frame[frame.length - 2]).toBe(0x29);
    expect(frame[frame.length - 1]).toBe(0xb1);
    expect(decodeFrame(frame).valid).toBe(true);
  });
});
