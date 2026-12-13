import { describe, expect, test } from 'bun:test';
import { exportRedactedDiagnostics } from '../src/diagnostics.ts';
describe('diagnostics', () => {
  test('redacts secret-shaped env vars', () => {
    const out = exportRedactedDiagnostics({ NODE_ENV: 'prod', API_TOKEN: 'secret-val' });
    expect(out.NODE_ENV).toBe('prod');
    expect(out.API_TOKEN).toBe('[REDACTED]');
  });
});
