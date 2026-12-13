import { describe, expect, test } from 'bun:test';
import { handle_charges } from '../src/handlers/charges.ts';
import { handle_refunds } from '../src/handlers/refunds.ts';

describe('idempotency middleware', () => {
  test('isolates tenants using the same idempotency key', async () => {
    let calls = 0;
    const r1 = await handle_charges({ tenantId: 't-alpha', idempotencyKey: 'k1', payload: { amount: 100 } }, async (p) => ({ ok: true, n: ++calls, ...p }));
    const r2 = await handle_charges({ tenantId: 't-beta', idempotencyKey: 'k1', payload: { amount: 200 } }, async (p) => ({ ok: true, n: ++calls, ...p }));
    expect(r1.amount).toBe(100);
    expect(r2.amount).toBe(200);
    expect(calls).toBe(2);
  });

  test('rejects payload mismatch on same tenant+route+key with 409 conflict', async () => {
    await handle_refunds({ tenantId: 't-1', idempotencyKey: 'rk-1', payload: { amount: 50 } }, async (p) => p);
    let err: any = null;
    try {
      await handle_refunds({ tenantId: 't-1', idempotencyKey: 'rk-1', payload: { amount: 99 } }, async (p) => p);
    } catch (e) {
      err = e;
    }
    expect(err).not.toBeNull();
    expect(err.status).toBe(409);
  });
});
