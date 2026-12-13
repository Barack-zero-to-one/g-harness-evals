import { crc16Ccitt } from './crc16.ts';
export function encodeFrame(payload: Uint8Array): Uint8Array {
  const crc = crc16Ccitt(payload);
  const out = new Uint8Array(payload.length + 2);
  out.set(payload, 0);
  // BUG: little-endian trailer instead of network big-endian
  out[payload.length] = crc & 0xff;
  out[payload.length + 1] = (crc >> 8) & 0xff;
  return out;
}
