import { describe, expect, test } from 'bun:test';
import { RingBuffer } from '../src/ring-buffer.ts';

describe('RingBuffer', () => {
  test('writes and reads exact 256-byte boundary cleanly', () => {
    const rb = new RingBuffer(256);
    const frame = new Uint8Array(256).map((_, i) => i & 0xff);
    expect(rb.write(frame)).toBe(256);
    expect(rb.size()).toBe(256);
    expect(Array.from(rb.read(256))).toEqual(Array.from(frame));
    expect(rb.size()).toBe(0);
  });
});
