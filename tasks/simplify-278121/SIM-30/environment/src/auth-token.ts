import { createHmac } from 'node:crypto';
export function verifyAuthToken(payload: string, sigHex: string, secret: string, expMs: number, nowMs: number): boolean {
  const expected = createHmac('sha256', secret).update(payload).digest('hex');
  // BUG: ignores expiry and uses non-constant-time === comparison
  return sigHex === expected;
}
