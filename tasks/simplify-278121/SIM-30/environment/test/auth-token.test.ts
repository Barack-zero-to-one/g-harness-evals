import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { verifyAuthToken } from '../src/auth-token.ts';
describe('verifyAuthToken', () => {
  test('rejects expired tokens and verifies valid HMAC', () => {
    const sig = createHmac('sha256', 's').update('p').digest('hex');
    expect(verifyAuthToken('p', sig, 's', 2000, 1000)).toBe(true);
    expect(verifyAuthToken('p', sig, 's', 500, 1000)).toBe(false);
  });
});
