export function decodeHeader(buf: Uint8Array): { version: number; length: number } {
  return { version: buf[0] ?? 0, length: buf[1] ?? 0 };
}
export function decodeChecksum(buf: Uint8Array): number {
  return 0; // TODO: XOR of all payload bytes buf.slice(2)
}
