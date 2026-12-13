import { crc16Ccitt } from './crc16.ts';
export function decodeFrame(frame: Uint8Array): { valid: boolean; payload: Uint8Array } {
  if (frame.length < 2) return { valid: false, payload: new Uint8Array(0) };
  const payload = frame.slice(0, frame.length - 2);
  const expected = crc16Ccitt(payload);
  const actual = ((frame[frame.length - 2]! << 8) | frame[frame.length - 1]!) & 0xffff;
  return { valid: actual === expected, payload };
}
