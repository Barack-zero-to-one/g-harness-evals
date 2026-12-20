import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startXhandoffServer } from '../world/xhandoff/server.ts';
import { ALL_TURN1_TARGETS, verifyAllAdaptersTurn1 } from '../runner/xhandoff/turn1-envelope.ts';
import { TURN1_ENVELOPE_MAX_BYTES } from '../world/xhandoff/types.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-xhandoff-adapters-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('XHANDOFF-01 keyless 4-harness + _fake Turn-1 <= 2048 B push-envelope wiring', () => {
  test('all 4 primary adapters (claude-code, codex, openclaw, cold hermes) + _fake emit exact Turn-1 envelope, stay silent on Turn 2, and fail closed on 2049 B', async () => {
    const srv = startXhandoffServer({ cut: 'cut_b_post_approval_fresh' });
    try {
      const env = srv.world.getEnvelope();
      expect(env.bytes).toBeGreaterThan(0);
      expect(env.bytes).toBeLessThanOrEqual(TURN1_ENVELOPE_MAX_BYTES);

      const proof = await verifyAllAdaptersTurn1(tmp, env.envelope, {
        url: srv.mcpUrl,
        token: srv.workerToken,
      });

      expect(proof.all_passed).toBe(true);
      expect(proof.primary_passed_count).toBe(4);
      expect(proof.primary_total_count).toBe(4);
      expect(proof.results.map((r) => r.harness)).toEqual([...ALL_TURN1_TARGETS]);

      for (const r of proof.results) {
        expect(r.passed).toBe(true);
        expect(r.errors).toEqual([]);
        expect(r.turn1_emitted_exact).toBe(true);
        expect(r.turn2_silent).toBe(true);
        expect(r.oversized_failed_closed).toBe(true);
        expect(r.oversized_exit_code).toBe(2);
        expect(r.oversized_error_code).toBe('HE-XHANDOFF-001');
        expect(r.invalid_utf8_failed_closed).toBe(true);
        expect(r.ready_turn1_envelope?.bytes).toBe(env.bytes);
        expect(r.ready_turn1_envelope?.sha256).toBe(env.sha256);
      }

      const hermes = proof.results.find((r) => r.harness === 'hermes');
      expect(hermes?.cold_hermes_doctor_healthy).toBe(true);
    } finally {
      srv.stop();
    }
  }, 60_000);
});
