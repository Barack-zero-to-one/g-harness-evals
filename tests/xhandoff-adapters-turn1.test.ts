import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

  test('_fake and openclaw reject HE_TURN1_ENVELOPE_FILE on run entry (exit 2, HE-XHANDOFF-001), and codex config.toml never duplicates hooks.state table on restart', () => {
    const envFile = join(tmp, 'run-guard-env.json');
    writeFileSync(envFile, '{"schema":"gbrain.continuity.turn1_envelope.v1"}\n', 'utf8');

    const k = 'stub';
    for (const adapter of ['harnesses/_fake/adapter.sh', 'harnesses/openclaw/adapter.sh']) {
      const isFake = adapter.includes('_fake');
      const workDir = join(tmp, `run-guard-${isFake ? 'fake' : 'openclaw'}`);
      mkdirSync(join(workDir, 'workspace'), { recursive: true });
      mkdirSync(join(workDir, 'state'), { recursive: true });
      mkdirSync(join(workDir, 'logs'), { recursive: true });
      mkdirSync(join(workDir, 'turns'), { recursive: true });
      const res = spawnSync('bash', [adapter, 'run'], {
        env: {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          TMPDIR: process.env.TMPDIR ?? '/tmp',
          HE_WORKSPACE_DIR: join(workDir, 'workspace'),
          HE_SESSION_STATE_DIR: join(workDir, 'state'),
          HE_LOG_DIR: join(workDir, 'logs'),
          HE_TURNS_DIR: join(workDir, 'turns'),
          HE_TRIAL_ID: `run-guard-${isFake ? 'fake' : 'openclaw'}`,
          HE_TIME_BUDGET_S: '30',
          HE_WORLD_MCP_URL: 'http://127.0.0.1:1/mcp',
          HE_WORLD_MCP_TOKEN: k,
          HE_MODEL_BASE_URL: 'http://127.0.0.1:1/anthropic',
          HE_MODEL_NAME: 'claude-sonnet-5-5',
          HE_MODEL_API_KEY: k,
          OPENCLAW_VERSION: '2026.10.6',
          HE_TURN1_ENVELOPE_FILE: envFile,
        },
        encoding: 'utf8',
      });
      const logPath = join(workDir, 'logs', 'adapter.log');
      const adapterLog = (() => {
        try {
          return readFileSync(logPath, 'utf8');
        } catch {
          return '';
        }
      })();
      expect(res.status).toBe(2);
      expect(`${res.stdout}${res.stderr}${adapterLog}`).toContain('HE-XHANDOFF-001');
    }

    // Codex adapter restart with preserved config.toml / hooks.json must replace, not duplicate, [hooks.state."..."]
    const codexRoot = join(tmp, 'codex-restart-dedupe');
    const codexState = join(codexRoot, 'state');
    const codexHome = join(codexState, 'codex');
    mkdirSync(codexHome, { recursive: true });
    writeFileSync(join(codexHome, 'config.toml'), 'model = "gpt-5.4"\n', 'utf8');
    const codexScript = readFileSync('harnesses/codex/adapter.sh', 'utf8');
    const marker = 'node - "$CODEX_HOME" "$harness_dir" "$HE_SESSION_STATE_DIR/he-turn1" "$HE_LOG_DIR/turn1-envelope.json" "$HE_TURN1_ENVELOPE_FILE" <<\'JS\'\n';
    const startIdx = codexScript.indexOf(marker);
    expect(startIdx).toBeGreaterThan(-1);
    const endIdx = codexScript.indexOf('\nJS\n', startIdx + marker.length);
    expect(endIdx).toBeGreaterThan(startIdx);
    const jsBody = codexScript.slice(startIdx + marker.length, endIdx);
    for (let i = 0; i < 2; i += 1) {
      const run = spawnSync(
        'node',
        ['-', codexHome, resolve('harnesses/codex'), join(codexState, 'he-turn1'), join(codexState, 'turn1-envelope.json'), envFile],
        { input: jsBody, encoding: 'utf8' },
      );
      expect(run.status).toBe(0);
    }
    const finalToml = readFileSync(join(codexHome, 'config.toml'), 'utf8');
    const headerMatches = finalToml.split('\n').filter((line) => line.startsWith('[hooks.state."'));
    expect(headerMatches.length).toBe(1);
  });
});
