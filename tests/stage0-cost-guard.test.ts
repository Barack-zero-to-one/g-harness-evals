/**
 * Offline fail-closed tests ($0.00 API, zero external network) for:
 *  1. STAGE0_PAID_CALLS_LOCKED hard lock + globalThis.fetch throw guard
 *  2. Pre-call reservation & exact 18-case + preflight + VM overhead <= $100.00 ceiling math
 *  3. Per-case cap ($4.50), preflight cap ($0.05), turn cap (30), task retry cap (0), transport retry cap (2)
 *  4. Mid-flight crash & restart safety + tamper/missing/swapped lockfile and SQLite fail-closed checks
 *  5. Real multi-process OS concurrent double-dispatch race safety (2-way and 4-way races, 0 over-cap)
 *  6. Immediate permanent STOPPED latch on unknown model/price, NaN/null/undefined/negative usage,
 *     provider timeout (usageUnknown), overage settlement, and explicit haltUnknownCost (persisting across restarts)
 *  7. CLI end-to-end subcommands (init, reserve, settle, record-vm-overhead, halt-unknown-cost, status, selftest)
 *  8. Hardened harnesses/pi/adapter.sh flags (HE_THINKING_LEVEL, HE_MAX_OUTPUT_TOKENS, HE_INSTRUCTION_FILE,
 *     HE_REQUIRE_CLEAN_WORKSPACE, HE_PROXY_UNIX_SOCKET) + host-side UDS allowlisting bridge
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import * as stage0Index from '../scripts/stage0-cost-guard/index.ts';
import {
  FORBIDDEN_LIVE_MOCK_ENV_VARS,
  STAGE0_DEFAULT_CONFIG,
  STAGE0_EXIT_CODES,
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  assertStage0LiveCallsUnlocked,
  computeAnthropicRequestUpperBound,
  computeSettledApiCostUsd,
  computeWorstCaseReservationUsd,
  STAGE0_LIVE_AUTH_TOKEN_ENV,
  installOfflineFetchGuard,
  launchLiveStage0Proxy,
  parseAnthropicResponseUsage,
  startUdsProxyBridge,
  validateLiveStage0LaunchConfig,
} from '../scripts/stage0-cost-guard/index.ts';
import { startUnenforcedRouteAllowlistTestRelay } from '../scripts/stage0-cost-guard/uds-bridge.ts';

const ROOT = resolve(import.meta.dir, '..');
const CLI = join(ROOT, 'scripts/stage0-cost-guard/cli.ts');
const PI_ADAPTER = join(ROOT, 'harnesses/pi/adapter.sh');
const PI_STUB_BIN = join(ROOT, 'tests/fixtures/pi/bin');
const NODE_BIN = Bun.which('node');
const ADAPTER_PATH = [PI_STUB_BIN, ...(NODE_BIN ? [dirname(NODE_BIN)] : []), '/usr/local/bin', '/usr/bin', '/bin'].join(':');

let restoreFetch: (() => void) | null = null;
const scratchDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function runCli(
  args: string[],
  extraEnv?: Record<string, string>,
): { status: number; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of FORBIDDEN_LIVE_MOCK_ENV_VARS) delete env[k];
  if (extraEnv) Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

beforeAll(() => {
  restoreFetch = installOfflineFetchGuard();
});

afterAll(() => {
  restoreFetch?.();
  for (const d of scratchDirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe('1. Hard code lock and offline fetch guard', () => {
  test('STAGE0_PAID_CALLS_LOCKED is true and refuses live dispatch even with overrides', () => {
    expect(STAGE0_PAID_CALLS_LOCKED).toBe(true);
    expect(() =>
      assertStage0LiveCallsUnlocked({
        mode: 'live',
        provider: 'anthropic',
        modelId: 'anthropic:claude-opus-5-5',
        allowLive: true,
        authorizationToken: 'fake-token-0123456789abcdef',
      }),
    ).toThrow(Stage0PaidCallsLockedError);

    expect(() =>
      assertStage0LiveCallsUnlocked({
        mode: 'offline',
        provider: 'anthropic',
        modelId: 'anthropic:claude-opus-5-5',
      }),
    ).not.toThrow();
  });

  test('runtime globalThis.fetch guard hard-throws on any network call attempt', () => {
    expect(() => globalThis.fetch('https://api.anthropic.com/v1/messages')).toThrow(Stage0PaidCallsLockedError);
    expect(() => globalThis.fetch(new URL('https://openrouter.ai/api/v1/chat/completions'))).toThrow(
      Stage0PaidCallsLockedError,
    );
  });

  test('enforcer.reserve defaults to mode=live and refuses with Stage0PaidCallsLockedError', () => {
    const dir = makeTempDir('stage0-lock-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'lock-test', resume: false });
    try {
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1024,
        }),
      ).toThrow(Stage0PaidCallsLockedError);
      expect(enforcer.status().total_committed_usd).toBe(0);
    } finally {
      enforcer.close();
    }
  });
});

describe('2. Exact pricing, per-case caps, turn/retry caps, and $100.00 ceiling math', () => {
  test('anthropic:claude-opus-5-5 pricing matches prices-2026-12-11.json ($4/$20, $0.20 cache read, $5 cache write)', () => {
    const worst = computeWorstCaseReservationUsd({
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 100_000,
      maxOutputTokens: 16_384,
    });
    // Dearest input rate is cache_write ($5/MTok): 0.1 * 5 + 0.016384 * 20 = 0.5 + 0.32768 = $0.82768
    expect(worst).toBeCloseTo(0.82768, 6);

    const settled = computeSettledApiCostUsd({
      modelId: 'anthropic:claude-opus-5-5',
      usage: {
        input_tokens: 10_000,
        output_tokens: 5_000,
        cache_read_tokens: 200_000,
        cache_write_tokens: 20_000,
      },
    });
    // 0.01*4 + 0.005*20 + 0.2*0.2 + 0.02*5 = 0.04 + 0.10 + 0.04 + 0.10 = $0.28
    expect(settled.usd).toBeCloseTo(0.28, 6);
  });

  test('default config mathematically bounds 1 preflight + 18 cases + VM overhead <= $83.05 <= $100.00', () => {
    const plannedMax =
      STAGE0_DEFAULT_CONFIG.caseCount * STAGE0_DEFAULT_CONFIG.maxCaseUsd +
      STAGE0_DEFAULT_CONFIG.preflightCapUsd +
      STAGE0_DEFAULT_CONFIG.vmOverheadBudgetUsd;
    expect(plannedMax).toBeCloseTo(83.05, 6);
    expect(plannedMax).toBeLessThanOrEqual(STAGE0_DEFAULT_CONFIG.hardCeilingUsd);

    // Rejects any config whose worst-case math exceeds hardCeilingUsd
    const dirBad = makeTempDir('stage0-badcfg-');
    expect(() =>
      Stage0CostEnforcer.open({
        runDir: dirBad,
        runId: 'bad-cfg',
        resume: false,
        config: { hardCeilingUsd: 80.0, maxCaseUsd: 4.5, preflightCapUsd: 0.05, vmOverheadBudgetUsd: 2.0, caseCount: 18 },
      }),
    ).toThrow(Stage0IntegrityError);
  });

  test('enforces preflight cap ($0.05), per-case cap ($4.50), max_turns (30), max_task_retries (0), max_transport_retries (2), and 18-case cap', () => {
    const dir = makeTempDir('stage0-caps-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'caps-test', resume: false });
    try {
      // Preflight exceeding $0.05 is refused
      expect(() =>
        enforcer.reserve({
          caseId: 'PREFLIGHT',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 5000,
          maxOutputTokens: 16_384, // output alone = $0.32768 > $0.05
          isPreflight: true,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Valid preflight <= $0.05 succeeds
      const pre = enforcer.reserve({
        caseId: 'PREFLIGHT',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 1000, // 0.005 + 0.02 = $0.025 <= $0.05
        isPreflight: true,
        mode: 'offline',
      });
      enforcer.settle({
        reservationId: pre.reservation_id,
        modelId: 'anthropic:claude-opus-5-5',
        usage: { input_tokens: 600, output_tokens: 300 },
      });

      // Output tokens above 16384 refused
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 16_385,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Task retry > 0 refused (taskAttempt=2)
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          taskAttempt: 2,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Transport retry attempt <= 2 allowed inside same case cap; attempt 3 refused
      const retry1 = enforcer.reserve({
        caseId: 'CASE-01',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 1000,
        isRetry: true,
        transportRetryAttempt: 2,
        mode: 'offline',
      });
      enforcer.settle({
        reservationId: retry1.reservation_id,
        modelId: 'anthropic:claude-opus-5-5',
        unbilledError: true,
      });
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          isRetry: true,
          transportRetryAttempt: 3,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // 30 turns allowed, 31st turn refused
      for (let t = 1; t <= 30; t++) {
        const r = enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          mode: 'offline',
        });
        enforcer.settle({
          reservationId: r.reservation_id,
          modelId: 'anthropic:claude-opus-5-5',
          usage: { input_tokens: 500, output_tokens: 200 },
        });
      }
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Case 02 capped at $4.50: $4.50 succeeds, +$0.01 refused
      enforcer.reserve({
        caseId: 'CASE-02',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 1000,
        minReservationUsd: 4.5,
        mode: 'offline',
      });
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-02',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 100,
          maxOutputTokens: 100,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Fill cases 03..18, then verify 19th case is refused
      for (let i = 3; i <= 18; i++) {
        enforcer.reserve({
          caseId: `CASE-${String(i).padStart(2, '0')}`,
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          minReservationUsd: 4.5,
          mode: 'offline',
        });
      }
      expect(() =>
        enforcer.reserve({
          caseId: 'CASE-19',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);

      // Record VM overhead idempotently
      const ov1 = enforcer.recordVmOverhead({
        amountUsd: 2.0,
        category: 'vm_compute',
        description: 'local host overhead',
        idempotencyKey: 'host-ov-1',
      });
      const ov2 = enforcer.recordVmOverhead({
        amountUsd: 2.0,
        category: 'vm_compute',
        description: 'local host overhead',
        idempotencyKey: 'host-ov-1',
      });
      expect(ov1.idempotent_replay).toBe(false);
      expect(ov2.idempotent_replay).toBe(true);
      expect(ov2.charge_id).toBe(ov1.charge_id);

      const st = enforcer.status();
      expect(st.active_case_count).toBe(18);
      expect(st.vm_overhead_usd).toBeCloseTo(2.0, 6);
      expect(st.total_committed_usd).toBeLessThanOrEqual(83.05);
      expect(st.total_committed_usd).toBeLessThanOrEqual(100.0);
      expect(st.integrity_ok).toBe(true);
    } finally {
      enforcer.close();
    }
  });
});

describe('3. Crash & restart safety and tamper/swap fail-closed guards', () => {
  test('mid-flight crash preserves settled + unresolved reservations and blocks fresh reset', () => {
    const dir = makeTempDir('stage0-restart-');
    const e1 = Stage0CostEnforcer.open({
      runDir: dir,
      runId: 'restart-safe',
      resume: false,
      config: { hardCeilingUsd: 10.0, maxCaseUsd: 4.5, preflightCapUsd: 0.05, vmOverheadBudgetUsd: 0.5, caseCount: 2 },
    });
    const r1 = e1.reserve({
      caseId: 'CASE-01',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16_384,
      minReservationUsd: 3.0,
      mode: 'offline',
    });
    e1.settle({
      reservationId: r1.reservation_id,
      modelId: 'anthropic:claude-opus-5-5',
      usage: { input_tokens: 10_000, output_tokens: 10_000 }, // 0.04 + 0.20 = $0.24
    });
    // Second reservation left UNSETTLED to simulate abrupt mid-flight crash
    const r2 = e1.reserve({
      caseId: 'CASE-02',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16_384,
      minReservationUsd: 4.5,
      mode: 'offline',
    });
    e1.recordVmOverhead({ amountUsd: 5.0, category: 'vm_compute', description: 'vm cost before crash' });
    e1.close();

    // Attempting fresh open on existing dir fails closed
    expect(() => Stage0CostEnforcer.open({ runDir: dir, runId: 'restart-safe', resume: false })).toThrow(
      Stage0IntegrityError,
    );

    // Attempting cap mutation on resume fails closed
    expect(() =>
      Stage0CostEnforcer.open({
        runDir: dir,
        runId: 'restart-safe',
        resume: true,
        config: { hardCeilingUsd: 200.0 },
      }),
    ).toThrow(Stage0IntegrityError);

    // Resuming preserves exact settled ($0.24) + unresolved ($4.50) + VM ($5.00) = $9.74 -> only $0.26 remains!
    const e2 = Stage0CostEnforcer.open({ runDir: dir, runId: 'restart-safe', resume: true });
    try {
      const st = e2.status();
      expect(st.settled_api_usd).toBeCloseTo(0.24, 6);
      expect(st.unresolved_reservations_usd).toBeCloseTo(4.5, 6);
      expect(st.vm_overhead_usd).toBeCloseTo(5.0, 6);
      expect(st.total_committed_usd).toBeCloseTo(9.74, 6);
      expect(st.remaining_usd).toBeCloseTo(0.26, 6);
      expect(st.open_reservations_count).toBe(1);
      expect(r2.reservation_id.startsWith('res-')).toBe(true);

      // Cannot exceed remaining $0.26 after restart
      expect(() =>
        e2.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 10_000,
          maxOutputTokens: 16_384, // $0.37768 > $0.26
          mode: 'offline',
        }),
      ).toThrow(Stage0BudgetExceededError);
    } finally {
      e2.close();
    }
  });

  test('missing or swapped lockfile / SQLite files fail closed on resume', () => {
    const dirA = makeTempDir('stage0-tamper-a-');
    const dirB = makeTempDir('stage0-tamper-b-');

    const a = Stage0CostEnforcer.open({ runDir: dirA, runId: 'run-a', resume: false });
    a.close();
    const b = Stage0CostEnforcer.open({ runDir: dirB, runId: 'run-b', resume: false });
    b.close();

    // 1. Swap guard SQLite from run-b into run-a -> fails closed
    const pathsA = Stage0CostEnforcer.paths(dirA);
    const pathsB = Stage0CostEnforcer.paths(dirB);
    const backupGuard = join(dirA, 'guard.bak');
    copyFileSync(pathsA.guardDbPath, backupGuard);
    copyFileSync(pathsB.guardDbPath, pathsA.guardDbPath);
    expect(() => Stage0CostEnforcer.open({ runDir: dirA, runId: 'run-a', resume: true })).toThrow(Stage0IntegrityError);
    copyFileSync(backupGuard, pathsA.guardDbPath);

    // 2. Corrupt guard SQLite -> fails closed
    writeFileSync(pathsA.guardDbPath, 'not-a-sqlite-database');
    expect(() => Stage0CostEnforcer.open({ runDir: dirA, runId: 'run-a', resume: true })).toThrow(Stage0IntegrityError);
    copyFileSync(backupGuard, pathsA.guardDbPath);

    // 3. Delete ledger.sqlite -> fails closed
    rmSync(pathsA.ledgerPath);
    expect(() => Stage0CostEnforcer.open({ runDir: dirA, runId: 'run-a', resume: true })).toThrow(Stage0IntegrityError);

    // 4. Delete stage0-lock.json -> fails closed
    rmSync(pathsB.lockPath);
    expect(() => Stage0CostEnforcer.open({ runDir: dirB, runId: 'run-b', resume: true })).toThrow(Stage0IntegrityError);
  });
});

describe('4. Multi-process concurrent double-dispatch race safety', () => {
  test('two real OS child processes racing for the last slot allow at most ONE winner across 10 trials (0 over-cap)', async () => {
    const trials = 10;
    let totalWins = 0;
    let totalRefusals = 0;

    for (let i = 1; i <= trials; i++) {
      const dir = makeTempDir(`stage0-race2-${i}-`);
      const init = Stage0CostEnforcer.open({
        runDir: dir,
        runId: `race2-${i}`,
        resume: false,
        config: { hardCeilingUsd: 100.0, maxCaseUsd: 4.5, preflightCapUsd: 0.05, vmOverheadBudgetUsd: 2.0, caseCount: 18 },
      });
      // Leave EXACTLY $4.50 remaining under the $100.00 shared ceiling!
      init.recordVmOverhead({
        amountUsd: 95.5,
        category: 'vm_compute',
        description: 'leave exactly one $4.50 slot under $100 ceiling',
      });
      init.close();

      const spawnChild = (caseId: string) =>
        Bun.spawn(
          [
            process.execPath,
            CLI,
            'reserve',
            '--run-dir',
            dir,
            '--case-id',
            caseId,
            '--model',
            'anthropic:claude-opus-5-5',
            '--input-tokens',
            '10000',
            '--output-tokens',
            '16384',
            '--min-reservation-usd',
            '4.5',
            '--mode',
            'offline',
          ],
          { stdout: 'pipe', stderr: 'pipe' },
        );

      const p1 = spawnChild('RACE-CASE-A');
      const p2 = spawnChild('RACE-CASE-B');
      const [c1, e1, c2, e2] = await Promise.all([
        p1.exited,
        new Response(p1.stderr).text(),
        p2.exited,
        new Response(p2.stderr).text(),
      ]);
      const codes = [c1, c2];
      const wins = codes.filter((c) => c === 0).length;
      const refusals = codes.filter((c) => c === STAGE0_EXIT_CODES.BUDGET_EXCEEDED).length;
      totalWins += wins;
      totalRefusals += refusals;

      expect(wins, `round ${i} codes=${JSON.stringify(codes)} e1=${e1} e2=${e2}`).toBe(1);
      expect(refusals, `round ${i} codes=${JSON.stringify(codes)} e1=${e1} e2=${e2}`).toBe(1);

      const verify = Stage0CostEnforcer.open({ runDir: dir, runId: `race2-${i}`, resume: true });
      const st = verify.status();
      verify.close();
      expect(st.total_committed_usd).toBeCloseTo(100.0, 6);
      expect(st.total_committed_usd).toBeLessThanOrEqual(100.0 + 1e-9);
      expect(st.open_reservations_count).toBe(1);
      expect(st.integrity_ok).toBe(true);
    }

    expect(totalWins).toBe(trials);
    expect(totalRefusals).toBe(trials);
  }, 60_000);

  test('four real OS child processes racing for the last per-case $4.50 slot allow at most ONE winner', async () => {
    const dir = makeTempDir('stage0-race4-');
    const init = Stage0CostEnforcer.open({ runDir: dir, runId: 'race4-case', resume: false });
    init.close();

    const procs = [1, 2, 3, 4].map(() =>
      Bun.spawn(
        [
          process.execPath,
          CLI,
          'reserve',
          '--run-dir',
          dir,
          '--case-id',
          'SAME-CASE-01',
          '--model',
          'anthropic:claude-opus-5-5',
          '--input-tokens',
          '10000',
          '--output-tokens',
          '16384',
          '--min-reservation-usd',
          '4.5',
          '--mode',
          'offline',
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      ),
    );

    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.filter((c) => c === 0).length).toBe(1);
    expect(codes.filter((c) => c === STAGE0_EXIT_CODES.BUDGET_EXCEEDED).length).toBe(3);

    const verify = Stage0CostEnforcer.open({ runDir: dir, runId: 'race4-case', resume: true });
    const st = verify.status();
    verify.close();
    expect(st.cases['SAME-CASE-01']!.committed_usd).toBeCloseTo(4.5, 6);
    expect(st.total_committed_usd).toBeCloseTo(4.5, 6);
  }, 30_000);
});

describe('5. Immediate permanent STOPPED latch on unknown cost or overage', () => {
  test('unknown/unpriced model ID immediately latches STOPPED and survives restart', () => {
    const dir = makeTempDir('stage0-unk-model-');
    const e1 = Stage0CostEnforcer.open({ runDir: dir, runId: 'unk-model', resume: false });
    expect(() =>
      e1.reserve({
        caseId: 'CASE-01',
        modelId: 'anthropic:claude-unknown-99',
        maxInputTokens: 1000,
        maxOutputTokens: 1000,
        mode: 'offline',
      }),
    ).toThrow(Stage0StoppedError);
    expect(e1.status().stopped).toBe(true);
    e1.close();

    const e2 = Stage0CostEnforcer.open({ runDir: dir, runId: 'unk-model', resume: true });
    try {
      expect(e2.status().stopped).toBe(true);
      expect(() =>
        e2.reserve({
          caseId: 'CASE-02',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 500,
          maxOutputTokens: 500,
          mode: 'offline',
        }),
      ).toThrow(Stage0StoppedError);
    } finally {
      e2.close();
    }
  });

  test('NaN, null, undefined, and negative usage tokens charge worst-case reservation and permanently latch STOPPED', () => {
    const badUsages: Array<[string, unknown]> = [
      ['NaN input', { input_tokens: Number.NaN, output_tokens: 100 }],
      ['null usage', null],
      ['undefined output', { input_tokens: 100, output_tokens: undefined }],
      ['negative tokens', { input_tokens: 100, output_tokens: -5 }],
    ];

    for (const [label, badUsage] of badUsages) {
      const dir = makeTempDir('stage0-bad-usage-');
      const e = Stage0CostEnforcer.open({ runDir: dir, runId: 'bad-usage', resume: false });
      try {
        const res = e.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 10_000,
          maxOutputTokens: 16_384,
          mode: 'offline',
        });
        const settled = e.settle({
          reservationId: res.reservation_id,
          modelId: 'anthropic:claude-opus-5-5',
          usage: badUsage as never,
        });
        expect(settled.status, label).toBe('charged-reservation');
        expect(settled.actual_total_usd, label).toBeCloseTo(res.reserved_total_usd, 6);
        expect(settled.stopped, label).toBe(true);

        // Next call refused permanently
        expect(() =>
          e.reserve({
            caseId: 'CASE-02',
            modelId: 'anthropic:claude-opus-5-5',
            maxInputTokens: 500,
            maxOutputTokens: 500,
            mode: 'offline',
          }),
        ).toThrow(Stage0StoppedError);
      } finally {
        e.close();
      }
    }
  });

  test('HTTP/provider timeout (usageUnknown) and haltUnknownCost charge worst-case and permanently latch STOPPED', () => {
    const dir = makeTempDir('stage0-timeout-');
    const e1 = Stage0CostEnforcer.open({ runDir: dir, runId: 'timeout-run', resume: false });
    const res = e1.reserve({
      caseId: 'CASE-01',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 20_000,
      maxOutputTokens: 16_384,
      mode: 'offline',
    });
    const halted = e1.haltUnknownCost({
      reason: 'HTTP 504 gateway timeout with unconfirmed Anthropic billing',
      reservationId: res.reservation_id,
      caseId: 'CASE-01',
    });
    expect(halted.stopped).toBe(true);
    expect(halted.charged_liability_usd).toBeCloseTo(res.reserved_total_usd, 6);
    e1.close();

    // Restart still permanently stopped
    const e2 = Stage0CostEnforcer.open({ runDir: dir, runId: 'timeout-run', resume: true });
    try {
      expect(e2.status().stopped).toBe(true);
      expect(e2.status().total_committed_usd).toBeCloseTo(res.reserved_total_usd, 6);
      expect(() =>
        e2.reserve({
          caseId: 'CASE-02',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1000,
          mode: 'offline',
        }),
      ).toThrow(Stage0StoppedError);
    } finally {
      e2.close();
    }
  });

  test('settled cost exceeding reservation records full overage and permanently latches STOPPED', () => {
    const dir = makeTempDir('stage0-overage-');
    const e = Stage0CostEnforcer.open({ runDir: dir, runId: 'overage-run', resume: false });
    try {
      const res = e.reserve({
        caseId: 'CASE-01',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 1000, // reserved $0.025
        mode: 'offline',
      });
      const settled = e.settle({
        reservationId: res.reservation_id,
        modelId: 'anthropic:claude-opus-5-5',
        usage: { input_tokens: 10_000, output_tokens: 10_000 }, // actual $0.24 > $0.025
      });
      expect(settled.status).toBe('overage-reconciled');
      expect(settled.actual_total_usd).toBeCloseTo(0.24, 6);
      expect(settled.overshoot_usd).toBeCloseTo(0.215, 6);
      expect(settled.stopped).toBe(true);
      expect(settled.stop_code).toBe('HE-STAGE0-OVERAGE');
      expect(e.status().total_committed_usd).toBeCloseTo(0.24, 6);

      expect(() =>
        e.reserve({
          caseId: 'CASE-02',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 500,
          maxOutputTokens: 500,
          mode: 'offline',
        }),
      ).toThrow(Stage0StoppedError);
    } finally {
      e.close();
    }
  });
});

describe('6. CLI stable interface end-to-end', () => {
  test('init, reserve (live blocked, offline ok), settle, record-vm-overhead, status, halt-unknown-cost, and selftest', () => {
    const dir = makeTempDir('stage0-cli-');
    const init = runCli(['init', '--run-dir', dir, '--run-id', 'cli-e2e']);
    expect(init.status, init.stderr).toBe(0);
    expect(JSON.parse(init.stdout).paid_calls_locked).toBe(true);

    // Live mode exits 10
    const live = runCli([
      'reserve',
      '--run-dir',
      dir,
      '--case-id',
      'CASE-01',
      '--model',
      'anthropic:claude-opus-5-5',
      '--input-tokens',
      '1000',
      '--output-tokens',
      '1000',
      '--mode',
      'live',
    ]);
    expect(live.status).toBe(STAGE0_EXIT_CODES.PAID_CALLS_LOCKED);

    // Offline reserve + settle
    const res = runCli([
      'reserve',
      '--run-dir',
      dir,
      '--case-id',
      'CASE-01',
      '--model',
      'anthropic:claude-opus-5-5',
      '--input-tokens',
      '2000',
      '--output-tokens',
      '4096',
      '--mode',
      'offline',
    ]);
    expect(res.status, res.stderr).toBe(0);
    const resObj = JSON.parse(res.stdout);

    const set = runCli([
      'settle',
      '--run-dir',
      dir,
      '--reservation-id',
      resObj.reservation_id,
      '--model',
      'anthropic:claude-opus-5-5',
      '--input-tokens',
      '1500',
      '--output-tokens',
      '1000',
      '--cache-read-tokens',
      '5000',
    ]);
    expect(set.status, set.stderr).toBe(0);
    expect(JSON.parse(set.stdout).status).toBe('reconciled');

    const ov = runCli([
      'recordVmOverhead',
      '--run-dir',
      dir,
      '--usd',
      '0.25',
      '--category',
      'host_overhead',
      '--description',
      'cli test overhead',
    ]);
    expect(ov.status, ov.stderr).toBe(0);

    const st = runCli(['status', '--run-dir', dir]);
    expect(st.status, st.stderr).toBe(0);
    const stObj = JSON.parse(st.stdout);
    expect(stObj.integrity_ok).toBe(true);
    expect(stObj.stopped).toBe(false);

    const halt = runCli(['haltUnknownCost', '--run-dir', dir, '--reason', 'manual unknown cost drill', '--worst-case-usd', '1.0']);
    expect(halt.status).toBe(STAGE0_EXIT_CODES.STOPPED_LATCH);
    expect(JSON.parse(halt.stdout).stopped).toBe(true);

    // Selftest passes end-to-end
    const self = runCli(['selftest']);
    expect(self.status, self.stderr).toBe(0);
    const selfObj = JSON.parse(self.stdout);
    expect(selfObj.ok).toBe(true);
    expect(selfObj.external_api_usd).toBe(0);
  }, 60_000);
});

describe('7. Hardened harnesses/pi/adapter.sh + --network none UDS proxy bridge', () => {
  function runPiAdapter(opts: {
    workspace?: string;
    extraEnv?: Record<string, string>;
    instruction?: string;
    externalPrompt?: boolean;
  }) {
    const dir = makeTempDir('stage0-pi-');
    const workspace = opts.workspace ?? join(dir, 'workspace');
    const state = join(dir, 'state');
    const logs = join(dir, 'logs');
    const stubLog = join(dir, 'stub.ndjson');
    for (const d of [workspace, state, logs]) mkdirSync(d, { recursive: true });

    const promptText = opts.instruction ?? 'Fix the failing guard.';
    const extraEnv: Record<string, string> = { ...opts.extraEnv };
    if (opts.externalPrompt) {
      const extPrompt = join(dir, 'external-prompt.md');
      writeFileSync(extPrompt, promptText);
      extraEnv.HE_INSTRUCTION_FILE = extPrompt;
    } else {
      writeFileSync(join(workspace, 'instruction.md'), promptText);
    }

    const canary = 'trial-token:stage0-test.' + 'deadbeef'.repeat(4);
    const r = spawnSync('bash', [PI_ADAPTER, 'run'], {
      env: {
        PATH: ADAPTER_PATH,
        HE_WORKSPACE_DIR: workspace,
        HE_SESSION_STATE_DIR: state,
        HE_LOG_DIR: logs,
        HE_MODEL_BASE_URL: 'http://127.0.0.1:1/slot-s0/anthropic',
        HE_MODEL_API_KEY: canary,
        HE_MODEL_NAME: 'claude-opus-5-5',
        HE_TIME_BUDGET_S: '20',
        HE_TRIAL_ID: 'stage0-pi-test',
        STUB_LOG: stubLog,
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 30_000,
    });
    const adapterLog = existsSync(join(logs, 'adapter.log')) ? readFileSync(join(logs, 'adapter.log'), 'utf8') : '';
    const modelsJsonPath = join(state, 'pi/agent/models.json');
    const modelsJson = existsSync(modelsJsonPath) ? JSON.parse(readFileSync(modelsJsonPath, 'utf8')) : null;
    const statusPath = join(logs, 'run.status.json');
    const statusJson = existsSync(statusPath) ? JSON.parse(readFileSync(statusPath, 'utf8')) : null;
    const stubCalls = existsSync(stubLog)
      ? readFileSync(stubLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const leaked = adapterLog.includes(canary) || (existsSync(modelsJsonPath) && readFileSync(modelsJsonPath, 'utf8').includes(canary));
    return { status: r.status ?? -1, stdout: r.stdout, stderr: r.stderr, adapterLog, modelsJson, statusJson, stubCalls, workspace, leaked };
  }

  test('HE_THINKING_LEVEL=high and HE_MAX_OUTPUT_TOKENS=16384 pass cleanly to Pi and models.json without leaking canary', () => {
    const r = runPiAdapter({
      externalPrompt: true,
      extraEnv: {
        HE_THINKING_LEVEL: 'high',
        HE_MAX_OUTPUT_TOKENS: '16384',
        HE_REQUIRE_CLEAN_WORKSPACE: '1',
      },
    });
    expect(r.status, r.adapterLog).toBe(0);
    expect(r.leaked).toBe(false);
    expect(r.stubCalls).toHaveLength(1);
    const argv = r.stubCalls[0].argv as string[];
    expect(argv[argv.indexOf('--thinking') + 1]).toBe('high');
    expect(argv[argv.indexOf('--provider') + 1]).toBe('anthropic');
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(r.modelsJson.providers.anthropic.modelOverrides['claude-opus-5-5']).toEqual({
      compat: { supportsMidConvoEffort: false },
      maxTokens: 16384,
    });
    expect(r.statusJson).toMatchObject({ thinking_level: 'high', assistant_turns: 1 });
    // External prompt left workspace completely clean (no untracked instruction.md)
    expect(existsSync(join(r.workspace, 'instruction.md'))).toBe(false);
  });

  test('invalid HE_THINKING_LEVEL and HE_MAX_OUTPUT_TOKENS fail closed with exit 2 before Pi starts', () => {
    const badThink = runPiAdapter({ extraEnv: { HE_THINKING_LEVEL: 'turbo' } });
    expect(badThink.status).toBe(2);
    expect(badThink.adapterLog).toContain('HE-ADAPTER-008');
    expect(badThink.stubCalls).toHaveLength(0);

    const badMax = runPiAdapter({ extraEnv: { HE_MAX_OUTPUT_TOKENS: '0' } });
    expect(badMax.status).toBe(2);
    expect(badMax.adapterLog).toContain('HE-ADAPTER-008');
    expect(badMax.stubCalls).toHaveLength(0);
  });

  test('HE_REQUIRE_CLEAN_WORKSPACE=1 refuses CLAUDE.md, AGENTS.md, .claude, and git remotes before Pi starts', () => {
    for (const forbidden of ['CLAUDE.md', 'nested/AGENTS.md', '.claude/settings.json']) {
      const ws = makeTempDir('stage0-dirty-ws-');
      const target = join(ws, forbidden);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, 'forbidden');
      const r = runPiAdapter({ workspace: ws, externalPrompt: true, extraEnv: { HE_REQUIRE_CLEAN_WORKSPACE: '1' } });
      expect(r.status, forbidden).toBe(2);
      expect(r.adapterLog, forbidden).toContain('HE-ADAPTER-009');
      expect(r.stubCalls, forbidden).toHaveLength(0);
    }

    // Workspace with a git remote is also refused
    const gitWs = makeTempDir('stage0-git-remote-');
    spawnSync('git', ['init', '-q'], { cwd: gitWs });
    spawnSync('git', ['remote', 'add', 'origin', 'https://example.invalid/repo.git'], { cwd: gitWs });
    const rGit = runPiAdapter({ workspace: gitWs, externalPrompt: true, extraEnv: { HE_REQUIRE_CLEAN_WORKSPACE: '1' } });
    expect(rGit.status).toBe(2);
    expect(rGit.adapterLog).toContain('HE-ADAPTER-009');
    expect(rGit.stubCalls).toHaveLength(0);
  });

  test('UDS allowlisting bridge + adapter.sh HE_PROXY_UNIX_SOCKET forwards ONLY POST /slot/anthropic/v1/messages and blocks all other routes/methods', async () => {
    const seen: Array<{ method: string; url: string; body: string }> = [];
    const fakeProxy = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, id: 'msg_offline_stub' }));
      });
    });
    await new Promise<void>((res) => fakeProxy.listen(0, '127.0.0.1', () => res()));
    const upstreamPort = (fakeProxy.address() as { port: number }).port;

    const sockDir = makeTempDir('stage0-uds-');
    const socketPath = join(sockDir, 'proxy.sock');
    const bridge = await startUnenforcedRouteAllowlistTestRelay({
      socketPath,
      upstreamPort,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      allowedMethods: ['POST'],
      testOnlyIsolationAck: 'UNENFORCED_ROUTE_ISOLATION_TEST_ONLY',
    });

    const callUds = (method: string, path: string, payload?: string) =>
      new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            socketPath,
            method,
            path,
            headers: payload ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) } : {},
          },
          (res) => {
            let out = '';
            res.on('data', (c) => (out += c));
            res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: out }));
          },
        );
        req.on('error', rejectReq);
        if (payload) req.write(payload);
        req.end();
      });

    try {
      // Allowed Anthropic Messages route succeeds
      const ok = await callUds('POST', '/slot-s0/anthropic/v1/messages', JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 16384 }));
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body).ok).toBe(true);
      expect(seen).toHaveLength(1);

      // Control endpoint /__proxy/bind blocked with 403
      const ctrl = await callUds('POST', '/__proxy/bind', '{}');
      expect(ctrl.status).toBe(403);

      // Other provider route blocked with 403
      const otherProv = await callUds('POST', '/slot-s0/openai/v1/responses', '{}');
      expect(otherProv.status).toBe(403);

      // Wrong method (GET) blocked with 403
      const badMethod = await callUds('GET', '/slot-s0/anthropic/v1/messages');
      expect(badMethod.status).toBe(403);

      // Absolute URL egress attempt blocked with 403
      const egressAttempt = await callUds('GET', 'https://github.com/garrytan/gstack');
      expect(egressAttempt.status).toBe(403);

      // Raw HTTP CONNECT tunneling attempt blocked with 403
      const connectResp = await new Promise<string>((resolveConn, rejectConn) => {
        const sock = netConnect(socketPath, () => {
          sock.write('CONNECT github.com:443 HTTP/1.1\r\nHost: github.com:443\r\n\r\n');
        });
        let raw = '';
        sock.on('data', (c) => (raw += c.toString('utf8')));
        sock.on('end', () => resolveConn(raw));
        sock.on('error', rejectConn);
      });
      expect(connectResp).toContain('403 Forbidden');

      // Verify only 1 request ever reached upstream loopback proxy
      expect(seen).toHaveLength(1);

      // Verify adapter.sh rewrites HE_MODEL_BASE_URL to loopback 127.0.0.1:<ephemeral>/slot-s0/anthropic cleanly
      const piRes = runPiAdapter({
        externalPrompt: true,
        extraEnv: {
          HE_MODEL_BASE_URL: 'http://uds-proxy/slot-s0/anthropic',
          HE_PROXY_UNIX_SOCKET: socketPath,
          HE_THINKING_LEVEL: 'high',
          HE_MAX_OUTPUT_TOKENS: '16384',
          HE_REQUIRE_CLEAN_WORKSPACE: '1',
        },
      });
      expect(piRes.status, piRes.adapterLog).toBe(0);
      expect(piRes.modelsJson.providers.anthropic.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/slot-s0\/anthropic$/);
      expect(piRes.adapterLog).toContain('proxy UDS loopback bridge ready');

      // End-to-end data plane: custom stub pi inside adapter.sh hits models.json loopback URL -> UDS -> bridge -> upstream
      const customBin = makeTempDir('stage0-uds-pstub-');
      const probeResultFile = join(customBin, 'probe.json');
      const customPi = join(customBin, 'pi');
      writeFileSync(
        customPi,
        [
          '#!/usr/bin/env node',
          'const fs = require("fs");',
          'const http = require("http");',
          'const path = require("path");',
          'if (process.argv[2] === "--version") { console.log("1.5.0"); process.exit(0); }',
          'const models = JSON.parse(fs.readFileSync(path.join(process.env.PI_CODING_AGENT_DIR, "models.json"), "utf8"));',
          'const base = new URL(models.providers.anthropic.baseUrl);',
          'const reqOnce = (method, reqPath, payload) => new Promise((res, rej) => {',
          '  const r = http.request({ host: base.hostname, port: base.port, method, path: reqPath, headers: payload ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(payload)), "x-api-key": process.env.HE_MODEL_API_KEY } : {} }, (resp) => {',
          '    let body = ""; resp.on("data", (c) => body += c); resp.on("end", () => res({ status: resp.statusCode, body }));',
          '  });',
          '  r.on("error", rej); if (payload) r.write(payload); r.end();',
          '});',
          '(async () => {',
          '  const allowed = await reqOnce("POST", base.pathname + "/v1/messages", JSON.stringify({ model: "claude-opus-5-5", max_tokens: 16384 }));',
          '  const blocked = await reqOnce("POST", "/__proxy/bind", "{}");',
          '  fs.writeFileSync(process.env.PROBE_OUT, JSON.stringify({ baseUrl: models.providers.anthropic.baseUrl, allowed, blocked }));',
          '  console.log(JSON.stringify({ type: "session", id: "uds-e2e" }));',
          '  console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "uds-ok" }], provider: "anthropic", model: "claude-opus-5-5", thinkingLevel: "high", stopReason: "stop" } }));',
          '})().catch((e) => { console.error(e); process.exit(1); });',
        ].join('\n') + '\n',
        { mode: 0o755 },
      );
      const customPath = [customBin, ...(NODE_BIN ? [dirname(NODE_BIN)] : []), '/usr/local/bin', '/usr/bin', '/bin'].join(':');
      const e2eDir = makeTempDir('stage0-pi-e2e-');
      const e2eWs = join(e2eDir, 'workspace');
      const e2eState = join(e2eDir, 'state');
      const e2eLogs = join(e2eDir, 'logs');
      for (const d of [e2eWs, e2eState, e2eLogs]) mkdirSync(d, { recursive: true });
      const e2ePrompt = join(e2eDir, 'prompt.md');
      writeFileSync(e2ePrompt, 'Verify UDS bridge end to end.');
      const e2eCanary = 'trial-token:uds-e2e.' + 'cafebabe'.repeat(4);
      const e2eProc = Bun.spawn(['bash', PI_ADAPTER, 'run'], {
        env: {
          PATH: customPath,
          PROBE_OUT: probeResultFile,
          HE_WORKSPACE_DIR: e2eWs,
          HE_SESSION_STATE_DIR: e2eState,
          HE_LOG_DIR: e2eLogs,
          HE_INSTRUCTION_FILE: e2ePrompt,
          HE_MODEL_BASE_URL: 'http://uds-proxy/slot-s0/anthropic',
          HE_MODEL_API_KEY: e2eCanary,
          HE_MODEL_NAME: 'claude-opus-5-5',
          HE_TIME_BUDGET_S: '20',
          HE_TRIAL_ID: 'stage0-uds-e2e',
          HE_PROXY_UNIX_SOCKET: socketPath,
          HE_THINKING_LEVEL: 'high',
          HE_MAX_OUTPUT_TOKENS: '16384',
          HE_REQUIRE_CLEAN_WORKSPACE: '1',
        },
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [e2eStdout, e2eStderr, e2eCode] = await Promise.all([
        new Response(e2eProc.stdout).text(),
        new Response(e2eProc.stderr).text(),
        e2eProc.exited,
      ]);
      const e2eAdapterLog = existsSync(join(e2eLogs, 'adapter.log')) ? readFileSync(join(e2eLogs, 'adapter.log'), 'utf8') : '';
      expect(e2eCode, e2eAdapterLog + e2eStderr).toBe(0);
      expect(e2eStdout.trim()).toBe('uds-ok');
      expect(e2eAdapterLog.includes(e2eCanary)).toBe(false);
      expect(readFileSync(join(e2eState, 'pi/agent/models.json'), 'utf8').includes(e2eCanary)).toBe(false);
      const probe = JSON.parse(readFileSync(probeResultFile, 'utf8'));
      expect(probe.allowed.status).toBe(200);
      expect(JSON.parse(probe.allowed.body).id).toBe('msg_offline_stub');
      expect(probe.blocked.status).toBe(403);
      expect(seen).toHaveLength(2);

      // Missing socket fails closed with exit 2
      const badSock = runPiAdapter({
        externalPrompt: true,
        extraEnv: { HE_PROXY_UNIX_SOCKET: join(sockDir, 'missing.sock') },
      });
      expect(badSock.status).toBe(2);
      expect(badSock.adapterLog).toContain('HE-ADAPTER-010');
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => fakeProxy.close(() => res()));
    }
  });
});

describe('8. Per-call wire-boundary pre-dispatch guard (case cap, retries, concurrency, stream drop)', () => {
  const sendUdsPost = (
    socketPath: string,
    path: string,
    payload: string,
    extraHeaders: Record<string, string> = {},
  ) =>
    new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          socketPath,
          method: 'POST',
          path,
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload)),
            ...extraHeaders,
          },
        },
        (res) => {
          let out = '';
          let settled = false;
          res.on('data', (c) => (out += c));
          res.on('end', () => {
            if (!settled) {
              settled = true;
              resolveReq({ status: res.statusCode ?? 0, body: out });
            }
          });
          res.on('aborted', () => {
            if (!settled) {
              settled = true;
              rejectReq(new Error('response aborted mid-stream'));
            }
          });
          res.on('close', () => {
            if (!settled && !res.complete) {
              settled = true;
              rejectReq(new Error('response closed prematurely mid-stream'));
            }
          });
        },
      );
      req.on('error', rejectReq);
      req.write(payload);
      req.end();
    });

  test('8a. Theorem-level request upper bound includes UTF-8 bytes + 1024 at cache-write rate + max_tokens and refuses 1h cache TTL / hosted tools', () => {
    const body = JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 16384,
      messages: [{ role: 'user', content: 'a'.repeat(5000) }],
    });
    const bound = computeAnthropicRequestUpperBound(body, {
      allowedModels: ['anthropic:claude-opus-5-5'],
      maxOutputTokensPerCall: 16384,
    });
    const rawBytes = Buffer.byteLength(body, 'utf8');
    expect(bound.inputTokensUpperBound).toBe(rawBytes + 1024);
    expect(bound.inputRateUpperBoundPerMtok).toBe(5); // $5/MTok cache-write upper bound >= $4 input >= $0.20 cache read
    expect(bound.outputRatePerMtok).toBe(20);
    expect(bound.maxPossibleCallUsd).toBeGreaterThan(0.35);

    // 1h cache TTL ($8/MTok) is refused before dispatch
    const ttl1h = JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral', ttl: '1h' } }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(() =>
      computeAnthropicRequestUpperBound(ttl1h, {
        allowedModels: ['anthropic:claude-opus-5-5'],
        maxOutputTokensPerCall: 16384,
      }),
    ).toThrow(Stage0BudgetExceededError);

    // Hosted web search tool is refused before dispatch
    const hostedTool = JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      tools: [{ type: 'web_search_20250305', name: 'web_search' }],
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(() =>
      computeAnthropicRequestUpperBound(hostedTool, {
        allowedModels: ['anthropic:claude-opus-5-5'],
        maxOutputTokensPerCall: 16384,
      }),
    ).toThrow(Stage0BudgetExceededError);
  });

  test('8b. Hard lock refuses bridge dispatch without explicit offline mock flag, and $4.18 settled case refuses $0.35+ call BEFORE dispatch (upstream_requests_received === 0)', async () => {
    const dir = makeTempDir('stage0-wire-cap-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-cap', resume: false });
    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ usage: { input_tokens: 100, output_tokens: 100 } }));
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;

    // 1) Default enforcement (allowOfflineLoopbackMock omitted/false) refuses under STAGE0_PAID_CALLS_LOCKED=true
    const lockedSock = join(dir, 'locked.sock');
    const lockedBridge = await startUdsProxyBridge({
      socketPath: lockedSock,
      upstreamPort: port,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'CASE-01' },
    });
    const reqBody = JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 16384,
      messages: [{ role: 'user', content: 'x'.repeat(4000) }],
    });
    try {
      const lockedResp = await sendUdsPost(lockedSock, '/slot-s0/anthropic/v1/messages', reqBody);
      expect(lockedResp.status).toBe(403);
      expect(lockedResp.body).toContain('HE-STAGE0-LOCKED');
      expect(upstreamReceived).toBe(0);
    } finally {
      await lockedBridge.stop();
    }

    // 2) Seed CASE-01 to exactly $4.18 settled ($0.32 remaining < $0.353 max_possible_call_usd)
    const seed = enforcer.reserve({
      caseId: 'CASE-01',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16_384,
      minReservationUsd: 4.18,
      mode: 'offline',
    });
    enforcer.settle({
      reservationId: seed.reservation_id,
      modelId: 'anthropic:claude-opus-5-5',
      usage: { input_tokens: 20_000, output_tokens: 205_000 }, // 0.08 + 4.10 = $4.18 exact
    });
    expect(enforcer.status().cases['CASE-01']!.settled_usd).toBeCloseTo(4.18, 6);

    const sock = join(dir, 'casecap.sock');
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'CASE-01', allowOfflineLoopbackMock: true },
    });
    try {
      const refused = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', reqBody);
      expect(refused.status).toBe(402);
      expect(refused.body).toContain('HE-STAGE0-CASE-CAP');
      expect(upstreamReceived).toBe(0);

      // Unknown model refused AND permanently latches STOPPED with 0 upstream dispatches
      const unkBody = JSON.stringify({
        model: 'claude-nonexistent-99',
        max_tokens: 1024,
        messages: [{ role: 'user', content: 'hi' }],
      });
      const unkResp = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', unkBody);
      expect(unkResp.status).toBe(402);
      expect(unkResp.body).toContain('HE-STAGE0-UNKNOWN-PRICE');
      expect(enforcer.status().stopped).toBe(true);
      expect(upstreamReceived).toBe(0);
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('8c. 30-turn sequence of large-input + max_tokens=16384 calls stops cleanly BEFORE crossing $4.50 (never reaches $9.83)', async () => {
    const dir = makeTempDir('stage0-wire-30turns-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-30turns', resume: false });
    let upstreamReceived = 0;

    // Mock upstream returns full 16,384 output tokens + 5,000 cache_write tokens on every call (~$0.35268/call)
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      const sse = [
        'event: message_start',
        'data: ' + JSON.stringify({ type: 'message_start', message: { id: 'msg_' + upstreamReceived, usage: { input_tokens: 1000, cache_creation_input_tokens: 5000, cache_read_input_tokens: 0, output_tokens: 1 } } }),
        '',
        'event: message_delta',
        'data: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 16384 } }),
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sse);
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'turns.sock');
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'CASE-30T', allowOfflineLoopbackMock: true },
    });

    try {
      let okCount = 0;
      let blockedCount = 0;
      for (let turn = 1; turn <= 30; turn++) {
        const payload = JSON.stringify({
          model: 'claude-opus-5-5',
          max_tokens: 16384,
          stream: true,
          messages: [{ role: 'user', content: `turn ${turn}: ` + 'z'.repeat(8000) }],
        });
        const r = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
        if (r.status === 200) {
          okCount++;
        } else {
          expect(r.status).toBe(402);
          expect(r.body).toContain('HE-STAGE0-CASE-CAP');
          blockedCount++;
        }
      }
      const st = enforcer.status();
      const caseSnap = st.cases['CASE-30T']!;
      expect(okCount).toBe(upstreamReceived);
      expect(okCount).toBeGreaterThanOrEqual(11);
      expect(okCount).toBeLessThan(15);
      expect(blockedCount).toBe(30 - okCount);
      expect(caseSnap.committed_usd).toBeLessThanOrEqual(4.5);
      expect(st.total_committed_usd).toBeLessThanOrEqual(4.5);
      expect(st.stopped).toBe(false);
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('8d. Transport retries pass pre-dispatch guard (unsettled + retry over cap blocked; verified 429 allows <=2 retries and blocks retry 3 with 0 upstream dispatch)', async () => {
    const dir = makeTempDir('stage0-wire-retry-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-retry', resume: false });
    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      const errBody = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: '429 rate limited' } });
      res.writeHead(429, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(errBody)) });
      res.end(errBody);
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'retry.sock');
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'CASE-RETRY', allowOfflineLoopbackMock: true },
    });

    try {
      // Part 1: 429 unbilled envelope -> initial call (0) + retry 1 + retry 2 dispatched (3 upstream calls), retry 3 REFUSED BEFORE DISPATCH!
      const payload = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        messages: [{ role: 'user', content: 'retry test payload' }],
      });
      const r0 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
      const r1 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
      const r2 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
      const r3 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
      expect([r0.status, r1.status, r2.status]).toEqual([429, 429, 429]);
      expect(r3.status).toBe(402);
      expect(r3.body).toContain('HE-STAGE0-RETRY-002');
      expect(upstreamReceived).toBe(3);

      // Part 2: Hold an unsettled $4.20 reservation on CASE-RETRY -> even a fresh retry (attempt 1) exceeding $0.30 remaining is REFUSED BEFORE DISPATCH!
      enforcer.reserve({
        caseId: 'CASE-RETRY',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 16384,
        minReservationUsd: 4.2,
        mode: 'offline',
      });
      const payload2 = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        messages: [{ role: 'user', content: 'blocked retry while unsettled' }],
      });
      const rBlocked = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload2, {
        'x-he-transport-retry': '1',
      });
      expect(rBlocked.status).toBe(402);
      expect(rBlocked.body).toContain('HE-STAGE0-CASE-CAP');
      expect(upstreamReceived).toBe(3); // unchanged!
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('8e. Two concurrent in-flight calls on the SAME case racing for the last $0.50 dispatch AT MOST ONE and refuse the second before dispatch', async () => {
    const dir = makeTempDir('stage0-wire-conc-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-conc', resume: false });

    // Seed CASE-CONC to $4.00 settled -> ONLY $0.50 remains under $4.50 case cap!
    const seed = enforcer.reserve({
      caseId: 'CASE-CONC',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16_384,
      minReservationUsd: 4.0,
      mode: 'offline',
    });
    enforcer.settle({
      reservationId: seed.reservation_id,
      modelId: 'anthropic:claude-opus-5-5',
      usage: { input_tokens: 0, output_tokens: 200_000 }, // 0.2 * 20 = $4.00 exact
    });

    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      setTimeout(() => {
        const body = JSON.stringify({ usage: { input_tokens: 500, output_tokens: 1000 } });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) });
        res.end(body);
      }, 150);
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'conc.sock');
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      enforcement: { enforcer, caseId: 'CASE-CONC', allowOfflineLoopbackMock: true },
    });

    try {
      // Each call reserves ~$0.353 -> 1 fits inside $0.50 remaining, 2 concurrent (~$0.706) do NOT!
      const pA = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 16384, messages: [{ role: 'user', content: 'A'.repeat(4000) }] });
      const pB = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 16384, messages: [{ role: 'user', content: 'B'.repeat(4000) }] });
      const [rA, rB] = await Promise.all([
        sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', pA),
        sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', pB),
      ]);
      const statuses = [rA.status, rB.status].sort((a, b) => a - b);
      expect(statuses).toEqual([200, 402]);
      expect(upstreamReceived).toBe(1);
      expect(enforcer.status().cases['CASE-CONC']!.committed_usd).toBeLessThanOrEqual(4.5);
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('8f. Mid-flight dropped SSE stream and missing-usage JSON permanently commit full max_possible_call_usd and latch STOPPED across restart', async () => {
    // Subtest 1: Dropped SSE mid-stream
    {
      const dir = makeTempDir('stage0-wire-drop-');
      const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-drop', resume: false });
      let upstreamReceived = 0;
      const mockUpstream = createHttpServer((_req, res) => {
        upstreamReceived++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":500}}}\n\n');
        setTimeout(() => res.socket?.destroy(), 20);
      });
      await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
      const port = (mockUpstream.address() as { port: number }).port;
      const sock = join(dir, 'drop.sock');
      const bridge = await startUdsProxyBridge({
        socketPath: sock,
        upstreamPort: port,
        allowedPaths: ['/slot-s0/anthropic/v1/messages'],
        enforcement: { enforcer, caseId: 'CASE-DROP', allowOfflineLoopbackMock: true },
      });

      const payload = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        stream: true,
        messages: [{ role: 'user', content: 'drop me mid stream' }],
      });
      const expectedBound = computeAnthropicRequestUpperBound(payload, {
        allowedModels: ['anthropic:claude-opus-5-5'],
        maxOutputTokensPerCall: 16384,
      }).maxPossibleCallUsd;

      try {
        try {
          await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
        } catch {
          // Expected socket hang up when upstream destroys socket mid-stream
        }
        await Bun.sleep(60);
        const st1 = enforcer.status();
        expect(st1.stopped).toBe(true);
        expect(st1.stop_code).toBe('HE-STAGE0-UNKNOWN-COST');
        expect(st1.total_committed_usd).toBeCloseTo(expectedBound, 6);

        // Subsequent call on same bridge refused BEFORE dispatch
        const nextResp = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
        expect(nextResp.status).toBe(402);
        expect(nextResp.body).toContain('HE-STAGE0-UNKNOWN-COST');
        expect(upstreamReceived).toBe(1);
      } finally {
        await bridge.stop();
        await new Promise<void>((res) => mockUpstream.close(() => res()));
        enforcer.close();
      }

      // Persists across process restart
      const resumed = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-drop', resume: true });
      try {
        const st2 = resumed.status();
        expect(st2.stopped).toBe(true);
        expect(st2.total_committed_usd).toBeCloseTo(expectedBound, 6);
        expect(() =>
          resumed.reserve({
            caseId: 'CASE-NEXT',
            modelId: 'anthropic:claude-opus-5-5',
            maxInputTokens: 500,
            maxOutputTokens: 500,
            mode: 'offline',
          }),
        ).toThrow(Stage0StoppedError);
      } finally {
        resumed.close();
      }
    }

    // Subtest 2: HTTP 200 JSON response with missing usage object
    {
      const dir = makeTempDir('stage0-wire-nousage-');
      const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'wire-nousage', resume: false });
      let upstreamReceived = 0;
      const mockUpstream = createHttpServer((_req, res) => {
        upstreamReceived++;
        const body = JSON.stringify({ id: 'msg_no_usage', content: [{ type: 'text', text: 'missing usage' }] });
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) });
        res.end(body);
      });
      await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
      const port = (mockUpstream.address() as { port: number }).port;
      const sock = join(dir, 'nousage.sock');
      const bridge = await startUdsProxyBridge({
        socketPath: sock,
        upstreamPort: port,
        allowedPaths: ['/slot-s0/anthropic/v1/messages'],
        enforcement: { enforcer, caseId: 'CASE-NOUSAGE', allowOfflineLoopbackMock: true },
      });
      const payload = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        messages: [{ role: 'user', content: 'missing usage test' }],
      });
      const expectedBound = computeAnthropicRequestUpperBound(payload, {
        allowedModels: ['anthropic:claude-opus-5-5'],
        maxOutputTokensPerCall: 16384,
      }).maxPossibleCallUsd;

      try {
        const r1 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
        expect(r1.status).toBe(200);
        expect(enforcer.status().stopped).toBe(true);
        expect(enforcer.status().total_committed_usd).toBeCloseTo(expectedBound, 6);

        const r2 = await sendUdsPost(sock, '/slot-s0/anthropic/v1/messages', payload);
        expect(r2.status).toBe(402);
        expect(upstreamReceived).toBe(1);
      } finally {
        await bridge.stop();
        await new Promise<void>((res) => mockUpstream.close(() => res()));
        enforcer.close();
      }
    }
  });
});

describe('9. Fail-closed live runner entrypoint against actual launch configuration ($0 proof)', () => {
  function sendUdsJson(socketPath: string, path: string, body: string) {
    return new Promise<{ status: number; body: string }>((resolveReq, rejectReq) => {
      const req = httpRequest(
        {
          socketPath,
          method: 'POST',
          path,
          headers: {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body)),
          },
        },
        (res) => {
          let out = '';
          res.on('data', (c) => (out += c));
          res.on('end', () => resolveReq({ status: res.statusCode ?? 0, body: out }));
        },
      );
      req.on('error', rejectReq);
      req.write(body);
      req.end();
    });
  }

  test('9a. startUdsProxyBridge fails closed before binding socket on missing/null/fake enforcement and index.ts never exposes unenforced relay', async () => {
    // Public entrypoint index.ts must NEVER export the test-only unenforced relay helper.
    expect('startUnenforcedRouteAllowlistTestRelay' in stage0Index).toBe(false);

    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sockDir = makeTempDir('stage0-live-9a-');
    const sock = join(sockDir, 'should-never-bind.sock');

    const badEnforcements: Array<[string, unknown]> = [
      ['undefined enforcement', undefined],
      ['null enforcement', null],
      ['empty object enforcement', {}],
      ['empty caseId', { enforcer: {}, caseId: '   ' }],
      [
        'duck-typed fake enforcer (not instanceof Stage0CostEnforcer)',
        {
          caseId: 'BLIND-01',
          enforcer: {
            reserve: () => ({}),
            settle: () => ({}),
            haltUnknownCost: () => ({}),
            status: () => ({ integrity_ok: true, ledger_verified: true, run_dir: sockDir }),
          },
        },
      ],
    ];

    try {
      for (const [label, badEnf] of badEnforcements) {
        let caught: unknown = null;
        try {
          await startUdsProxyBridge({
            socketPath: sock,
            upstreamPort: port,
            allowedPaths: ['/slot-live/anthropic/v1/messages'],
            allowedMethods: ['POST'],
            enforcement: badEnf as never,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught, label).toBeInstanceOf(Stage0IntegrityError);
        expect((caught as Stage0IntegrityError).code, label).toBe('HE-STAGE0-ENFORCEMENT-REQUIRED');
        expect(existsSync(sock), label).toBe(false);
      }
      expect(upstreamReceived).toBe(0);
    } finally {
      await new Promise<void>((res) => mockUpstream.close(() => res()));
    }
  });

  test('9b. Programmatic launchLiveStage0Proxy & validateLiveStage0LaunchConfig fail closed on missing enforcement, offline-mock mode/env, adapter drift, and STAGE0_PAID_CALLS_LOCKED', async () => {
    const dir = makeTempDir('stage0-live-9b-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'live-9b', resume: false });
    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'live-9b.sock');

    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of FORBIDDEN_LIVE_MOCK_ENV_VARS) delete cleanEnv[k];

    const validAdapterEnv = {
      HE_THINKING_LEVEL: 'high',
      HE_MAX_OUTPUT_TOKENS: '16384',
      HE_MODEL_NAME: 'claude-opus-5-5',
      HE_TIME_BUDGET_S: '300',
      HE_REQUIRE_CLEAN_WORKSPACE: '1',
      HE_PROXY_UNIX_SOCKET: '/run/he-proxy/proxy.sock',
      HE_MODEL_BASE_URL: 'http://uds-proxy/slot-live-01/anthropic',
    };

    try {
      // (a) Missing / null / fake enforcement -> HE-STAGE0-ENFORCEMENT-REQUIRED
      for (const badEnf of [undefined, null, { enforcer: null, caseId: 'BLIND-01' }, { enforcer, caseId: '' }]) {
        let caught: unknown = null;
        try {
          await launchLiveStage0Proxy(
            {
              socketPath: sock,
              upstreamPort: port,
              slotId: 'slot-live-01',
              enforcement: badEnf as never,
              adapterEnv: validAdapterEnv,
            },
            cleanEnv,
          );
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Stage0IntegrityError);
        expect((caught as Stage0IntegrityError).code).toBe('HE-STAGE0-ENFORCEMENT-REQUIRED');
        expect(existsSync(sock)).toBe(false);
      }

      // (b) Offline-mock flag or env vars -> HE-STAGE0-LIVE-MOCK-FORBIDDEN
      const mockFlagConfigs = [
        {
          socketPath: sock,
          upstreamPort: port,
          slotId: 'slot-live-01',
          enforcement: { enforcer, caseId: 'BLIND-01', allowOfflineLoopbackMock: true as never },
          adapterEnv: validAdapterEnv,
        },
        {
          socketPath: sock,
          upstreamPort: port,
          slotId: 'slot-live-01',
          mode: 'offline',
          enforcement: { enforcer, caseId: 'BLIND-01' },
          adapterEnv: validAdapterEnv,
        },
        {
          socketPath: sock,
          upstreamPort: port,
          slotId: 'slot-live-01',
          mockUpstream: true,
          enforcement: { enforcer, caseId: 'BLIND-01' },
          adapterEnv: validAdapterEnv,
        },
      ];
      for (const cfg of mockFlagConfigs) {
        let caught: unknown = null;
        try {
          await launchLiveStage0Proxy(cfg as never, cleanEnv);
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(Stage0IntegrityError);
        expect((caught as Stage0IntegrityError).code).toBe('HE-STAGE0-LIVE-MOCK-FORBIDDEN');
        expect(existsSync(sock)).toBe(false);
      }

      for (const envKey of ['HE_STAGE0_OFFLINE_MOCK', 'STAGE0_ALLOW_MOCK']) {
        let caught: unknown = null;
        try {
          await launchLiveStage0Proxy(
            {
              socketPath: sock,
              upstreamPort: port,
              slotId: 'slot-live-01',
              enforcement: { enforcer, caseId: 'BLIND-01' },
              adapterEnv: validAdapterEnv,
            },
            { ...cleanEnv, [envKey]: '1' },
          );
        } catch (err) {
          caught = err;
        }
        expect(caught, envKey).toBeInstanceOf(Stage0IntegrityError);
        expect((caught as Stage0IntegrityError).code, envKey).toBe('HE-STAGE0-LIVE-MOCK-FORBIDDEN');
        expect(existsSync(sock), envKey).toBe(false);
      }

      // (c) Drifted adapter launch env -> HE-STAGE0-LAUNCH-CONFIG-INVALID
      for (const drifted of [
        { ...validAdapterEnv, HE_THINKING_LEVEL: 'medium' },
        { ...validAdapterEnv, HE_MAX_OUTPUT_TOKENS: '128000' },
        { ...validAdapterEnv, HE_REQUIRE_CLEAN_WORKSPACE: '0' },
        { ...validAdapterEnv, HE_GBRAIN_ENABLED: '1' },
      ]) {
        expect(() =>
          validateLiveStage0LaunchConfig(
            {
              socketPath: sock,
              upstreamPort: port,
              slotId: 'slot-live-01',
              enforcement: { enforcer, caseId: 'BLIND-01', allowOfflineLoopbackMock: false },
              adapterEnv: drifted,
            },
            cleanEnv,
          ),
        ).toThrow(Stage0IntegrityError);
      }

      // (d) Valid complete live launch configuration validates cleanly, then stops at STAGE0_PAID_CALLS_LOCKED
      const validCfg = {
        socketPath: sock,
        upstreamHost: '127.0.0.1' as const,
        upstreamPort: port,
        slotId: 'slot-live-01',
        allowedPaths: ['/slot-live-01/anthropic/v1/messages'],
        allowedMethods: ['POST'],
        enforcement: { enforcer, caseId: 'BLIND-01', allowOfflineLoopbackMock: false as const },
        adapterEnv: validAdapterEnv,
      };
      const valRes = validateLiveStage0LaunchConfig(validCfg, cleanEnv);
      expect(valRes).toMatchObject({
        ok: true,
        launch_config_valid: true,
        enforcement_verified: true,
        offline_mock_forbidden_verified: true,
        adapter_config_verified: true,
        paid_calls_locked: true,
        can_bind_live: false,
        case_id: 'BLIND-01',
        slot_id: 'slot-live-01',
        allowed_path: '/slot-live-01/anthropic/v1/messages',
      });

      let lockedErr: unknown = null;
      try {
        await launchLiveStage0Proxy(validCfg, cleanEnv);
      } catch (err) {
        lockedErr = err;
      }
      expect(lockedErr).toBeInstanceOf(Stage0PaidCallsLockedError);
      expect((lockedErr as Stage0PaidCallsLockedError).code).toBe('HE-STAGE0-LOCKED-001');
      expect(existsSync(sock)).toBe(false);
      expect(upstreamReceived).toBe(0);
    } finally {
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('9c. Actual CLI live entrypoint (launch-live & bridge --live) fails closed with 0 sockets and 0 upstream requests on missing enforcement, offline-mock, and paid lock', async () => {
    const dir = makeTempDir('stage0-live-9c-');
    const init = runCli(['init', '--run-dir', dir, '--run-id', 'live-9c']);
    expect(init.status, init.stderr).toBe(0);

    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = String((mockUpstream.address() as { port: number }).port);
    const sock = join(dir, 'cli-live.sock');

    const baseValidFlags = [
      '--run-dir',
      dir,
      '--case-id',
      'BLIND-01',
      '--socket-path',
      sock,
      '--upstream-port',
      port,
      '--slot-id',
      'slot-live-01',
      '--thinking-level',
      'high',
      '--max-output-tokens',
      '16384',
      '--model-name',
      'claude-opus-5-5',
      '--time-budget-s',
      '300',
      '--require-clean-workspace',
      '1',
    ];

    try {
      // (a) Missing --run-dir, missing --case-id, or --no-enforcer -> exit 22 HE-STAGE0-ENFORCEMENT-REQUIRED
      const noRunDir = runCli(['launch-live', '--case-id', 'BLIND-01', '--socket-path', sock, '--upstream-port', port, '--slot-id', 'slot-live-01']);
      expect(noRunDir.status).toBe(STAGE0_EXIT_CODES.INTEGRITY_ERROR);
      expect(JSON.parse(noRunDir.stderr).code).toBe('HE-STAGE0-ENFORCEMENT-REQUIRED');

      const noCase = runCli(['bridge', '--live', '--run-dir', dir, '--socket-path', sock, '--upstream-port', port, '--slot-id', 'slot-live-01']);
      expect(noCase.status).toBe(STAGE0_EXIT_CODES.INTEGRITY_ERROR);
      expect(JSON.parse(noCase.stderr).code).toBe('HE-STAGE0-ENFORCEMENT-REQUIRED');

      const disabledEnf = runCli(['launch-live', ...baseValidFlags, '--no-enforcer']);
      expect(disabledEnf.status).toBe(STAGE0_EXIT_CODES.INTEGRITY_ERROR);
      expect(JSON.parse(disabledEnf.stderr).code).toBe('HE-STAGE0-ENFORCEMENT-REQUIRED');

      // (b) Offline-mock CLI flags & forbidden env vars -> exit 22 HE-STAGE0-LIVE-MOCK-FORBIDDEN
      for (const badArgs of [
        ['launch-live', ...baseValidFlags, '--allow-offline-loopback-mock'],
        ['bridge', '--live', ...baseValidFlags, '--offline-mock'],
        ['bridge', ...baseValidFlags, '--mode', 'offline'],
      ]) {
        const r = runCli(badArgs);
        expect(r.status, badArgs.join(' ')).toBe(STAGE0_EXIT_CODES.INTEGRITY_ERROR);
        expect(JSON.parse(r.stderr).code, badArgs.join(' ')).toBe('HE-STAGE0-LIVE-MOCK-FORBIDDEN');
      }

      for (const envKey of ['HE_STAGE0_OFFLINE_MOCK', 'STAGE0_ALLOW_MOCK']) {
        const r = runCli(['launch-live', ...baseValidFlags], { [envKey]: '1' });
        expect(r.status, envKey).toBe(STAGE0_EXIT_CODES.INTEGRITY_ERROR);
        expect(JSON.parse(r.stderr).code, envKey).toBe('HE-STAGE0-LIVE-MOCK-FORBIDDEN');
      }

      // (c) Valid live launch config with --validate-only passes cleanly at $0 (can_bind_live: false)
      const val = runCli(['launch-live', ...baseValidFlags, '--validate-only']);
      expect(val.status, val.stderr).toBe(0);
      const valObj = JSON.parse(val.stdout);
      expect(valObj).toMatchObject({
        ok: true,
        launch_config_valid: true,
        enforcement_verified: true,
        offline_mock_forbidden_verified: true,
        adapter_config_verified: true,
        paid_calls_locked: true,
        can_bind_live: false,
      });

      // (d) Exact same valid live launch config on BOTH launch-live and bridge --live stops deterministically at STAGE0_PAID_CALLS_LOCKED
      for (const cmdArgs of [
        ['launch-live', ...baseValidFlags],
        ['bridge', '--live', ...baseValidFlags],
      ]) {
        const r = runCli(cmdArgs);
        expect(r.status, cmdArgs.join(' ')).toBe(STAGE0_EXIT_CODES.PAID_CALLS_LOCKED);
        expect(JSON.parse(r.stderr).code, cmdArgs.join(' ')).toBe('HE-STAGE0-LOCKED-001');
      }

      expect(existsSync(sock)).toBe(false);
      expect(upstreamReceived).toBe(0);
    } finally {
      await new Promise<void>((res) => mockUpstream.close(() => res()));
    }
  });

  test('9d. Local-control affordable-vs-overcap wire check on the exact validated enforcer via controlled offline test path', async () => {
    const dir = makeTempDir('stage0-live-9d-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'live-9d', resume: false });
    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      const payload = JSON.stringify({
        id: `msg_ctrl_${upstreamReceived}`,
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 2_000, output_tokens: 5_000 }, // $0.008 + $0.10 = $0.108
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'ctrl-9d.sock');

    // First confirm the exact same enforcer & launch settings pass validateLiveStage0LaunchConfig
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of FORBIDDEN_LIVE_MOCK_ENV_VARS) delete cleanEnv[k];
    const validated = validateLiveStage0LaunchConfig(
      {
        socketPath: sock,
        upstreamHost: '127.0.0.1',
        upstreamPort: port,
        slotId: 'slot-ctrl-01',
        enforcement: { enforcer, caseId: 'CTRL-01', allowOfflineLoopbackMock: false },
        adapterEnv: {
          HE_THINKING_LEVEL: 'high',
          HE_MAX_OUTPUT_TOKENS: '16384',
          HE_MODEL_NAME: 'claude-opus-5-5',
          HE_TIME_BUDGET_S: '300',
          HE_REQUIRE_CLEAN_WORKSPACE: '1',
          HE_PROXY_UNIX_SOCKET: '/run/he-proxy/proxy.sock',
          HE_MODEL_BASE_URL: 'http://uds-proxy/slot-ctrl-01/anthropic',
        },
      },
      cleanEnv,
    );
    expect(validated.ok).toBe(true);

    // Now exercise one affordable call + one over-cap refusal on the controlled offline loopback path
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-ctrl-01/anthropic/v1/messages'],
      allowedMethods: ['POST'],
      enforcement: { enforcer, caseId: 'CTRL-01', allowOfflineLoopbackMock: true },
    });

    try {
      const affordableBody = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        messages: [{ role: 'user', content: 'small affordable prompt' }],
      });
      const r1 = await sendUdsJson(sock, '/slot-ctrl-01/anthropic/v1/messages', affordableBody);
      expect(r1.status).toBe(200);
      expect(upstreamReceived).toBe(1);
      expect(enforcer.status().cases['CTRL-01']!.settled_usd).toBeCloseTo(0.108, 6);

      // Push CTRL-01 to $4.30 settled so next max_tokens=16384 ($0.33+) call MUST be refused BEFORE dispatch
      const fill = enforcer.reserve({
        caseId: 'CTRL-01',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 1000,
        maxOutputTokens: 16384,
        minReservationUsd: 4.2,
        mode: 'offline',
      });
      enforcer.settle({
        reservationId: fill.reservation_id,
        modelId: 'anthropic:claude-opus-5-5',
        usage: { input_tokens: 0, output_tokens: 209_600 }, // $4.192 -> total $4.300
      });

      const r2 = await sendUdsJson(sock, '/slot-ctrl-01/anthropic/v1/messages', affordableBody);
      expect(r2.status).toBe(402);
      expect(r2.body).toContain('HE-STAGE0-CASE-CAP');
      expect(upstreamReceived).toBe(1); // ZERO second dispatch!
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('9e. Anthropic SSE message_delta null/undefined usage keys merge null-safely while negative/non-numeric garbage still latches STOPPED', async () => {
    const validNullDeltaSse = [
      'event: message_start',
      'data: ' +
        JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_sse_null_ok',
            usage: {
              input_tokens: 1500,
              output_tokens: 1,
              cache_creation_input_tokens: 2000,
              cache_read_input_tokens: 50_000,
              cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 },
            },
          },
        }),
      '',
      'event: message_delta',
      'data: ' +
        JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: {
            output_tokens: 120,
            input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation_input_tokens: null,
            cache_creation: { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: null },
          },
        }),
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');

    const parsedOk = parseAnthropicResponseUsage({
      statusCode: 200,
      contentType: 'text/event-stream; charset=utf-8',
      rawBody: validNullDeltaSse,
      complete: true,
    });
    expect(parsedOk).toEqual({
      kind: 'usage',
      usage: {
        input_tokens: 1500,
        output_tokens: 120,
        cache_read_tokens: 50_000,
        cache_write_tokens: 2000,
      },
    });

    // Non-streaming JSON with null optional cache fields also parses cleanly, while null output_tokens fails closed.
    const jsonNullCacheOk = parseAnthropicResponseUsage({
      statusCode: 200,
      contentType: 'application/json',
      rawBody: JSON.stringify({
        id: 'msg_json_null_cache',
        usage: {
          input_tokens: 1000,
          output_tokens: 500,
          cache_read_input_tokens: null,
          cache_creation_input_tokens: null,
        },
      }),
      complete: true,
    });
    expect(jsonNullCacheOk).toEqual({
      kind: 'usage',
      usage: { input_tokens: 1000, output_tokens: 500, cache_read_tokens: 0, cache_write_tokens: 0 },
    });

    // Explicit negative, string, non-integer float, or non-object usage in message_delta MUST still fail closed!
    const badDeltas: Array<[string, unknown]> = [
      ['negative output_tokens', { output_tokens: -1 }],
      ['string output_tokens', { output_tokens: '120' }],
      ['float input_tokens', { input_tokens: 12.5, output_tokens: 10 }],
      ['string cache_read_input_tokens', { output_tokens: 50, cache_read_input_tokens: 'bad' }],
      ['boolean output_tokens', { output_tokens: true }],
      ['array usage', [1, 2, 3]],
    ];
    for (const [label, badDeltaUsage] of badDeltas) {
      const badSse = [
        'event: message_start',
        'data: ' + JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 500, output_tokens: 1 } } }),
        '',
        'event: message_delta',
        'data: ' + JSON.stringify({ type: 'message_delta', usage: badDeltaUsage }),
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
      ].join('\n');
      const parsedBad = parseAnthropicResponseUsage({
        statusCode: 200,
        contentType: 'text/event-stream',
        rawBody: badSse,
        complete: true,
      });
      expect(parsedBad.kind, label).toBe('unknown_cost');
    }

    // End-to-end UDS wire test: valid null-delta SSE settles exact cost ($0.0284), then bad negative delta latches STOPPED!
    const dir = makeTempDir('stage0-sse-null-9e-');
    const enforcer = Stage0CostEnforcer.open({ runDir: dir, runId: 'sse-null-9e', resume: false });
    let callCount = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      callCount++;
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      if (callCount === 1) {
        res.end(validNullDeltaSse);
      } else {
        res.end(
          [
            'event: message_start',
            'data: {"type":"message_start","message":{"usage":{"input_tokens":500,"output_tokens":1}}}',
            '',
            'event: message_delta',
            'data: {"type":"message_delta","usage":{"output_tokens":-5}}',
            '',
            'event: message_stop',
            'data: {"type":"message_stop"}',
            '',
          ].join('\n'),
        );
      }
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const port = (mockUpstream.address() as { port: number }).port;
    const sock = join(dir, 'sse-9e.sock');
    const bridge = await startUdsProxyBridge({
      socketPath: sock,
      upstreamPort: port,
      allowedPaths: ['/slot-sse/anthropic/v1/messages'],
      allowedMethods: ['POST'],
      enforcement: { enforcer, caseId: 'BLIND-01', allowOfflineLoopbackMock: true },
    });
    const reqBody = JSON.stringify({
      model: 'claude-opus-5-5',
      max_tokens: 16384,
      stream: true,
      messages: [{ role: 'user', content: 'sse null-safe merge test' }],
    });
    try {
      const r1 = await sendUdsJson(sock, '/slot-sse/anthropic/v1/messages', reqBody);
      expect(r1.status).toBe(200);
      // 1500*$4 + 2000*$5 + 50000*$0.20 + 120*$20 = 6000 + 10000 + 10000 + 2400 = 28400 micro-USD = $0.0284
      expect(enforcer.status().stopped).toBe(false);
      expect(enforcer.status().cases['BLIND-01']!.settled_usd).toBeCloseTo(0.0284, 6);

      const r2 = await sendUdsJson(sock, '/slot-sse/anthropic/v1/messages', reqBody);
      expect(r2.status).toBe(200);
      expect(enforcer.status().stopped).toBe(true);
      expect(enforcer.status().stop_code).toBe('HE-STAGE0-UNKNOWN-COST');

      // Subsequent request refused BEFORE upstream dispatch
      const r3 = await sendUdsJson(sock, '/slot-sse/anthropic/v1/messages', reqBody);
      expect(r3.status).toBe(402);
      expect(callCount).toBe(2);
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      enforcer.close();
    }
  });

  test('9f. Controlled unlocked live-mode seam proves >=16-char authorizationToken plumbing through launchLiveStage0Proxy -> uds-bridge -> enforcer while committed STAGE0_PAID_CALLS_LOCKED remains true', async () => {
    // 1. Verify committed repo lock remains unconditionally true, and malformed short token is rejected even during --validate-only.
    expect(STAGE0_PAID_CALLS_LOCKED).toBe(true);
    const lockedDir = makeTempDir('stage0-short-tok-');
    const initLocked = runCli(['init', '--run-dir', lockedDir, '--run-id', 'short-tok']);
    expect(initLocked.status, initLocked.stderr).toBe(0);
    const shortTokCli = runCli([
      'launch-live',
      '--run-dir',
      lockedDir,
      '--case-id',
      'BLIND-01',
      '--socket-path',
      join(lockedDir, 's.sock'),
      '--upstream-port',
      '43210',
      '--slot-id',
      'slot-live-01',
      '--authorization-token',
      'short-token',
      '--validate-only',
    ]);
    expect(shortTokCli.status).toBe(STAGE0_EXIT_CODES.PAID_CALLS_LOCKED);
    expect(JSON.parse(shortTokCli.stderr).code).toBe('HE-STAGE0-LOCKED-001');

    // Valid >=16-char token via env passes --validate-only cleanly (never echoed in output!)
    const validTok = 'stage0-auth-token-0123456789abcdef';
    const validTokCli = runCli(
      [
        'launch-live',
        '--run-dir',
        lockedDir,
        '--case-id',
        'BLIND-01',
        '--socket-path',
        join(lockedDir, 's.sock'),
        '--upstream-port',
        '43210',
        '--slot-id',
        'slot-live-01',
        '--validate-only',
      ],
      { [STAGE0_LIVE_AUTH_TOKEN_ENV]: validTok },
    );
    expect(validTokCli.status, validTokCli.stderr).toBe(0);
    expect(validTokCli.stdout).not.toContain(validTok);
    expect(JSON.parse(validTokCli.stdout)).toMatchObject({
      ok: true,
      authorization_token_present: true,
      paid_calls_locked: true,
      can_bind_live: false,
    });

    // 2. Simulate the exact unlocked live path in an isolated temp copy (ZERO modification to repo files, local 127.0.0.1 mock only).
    const sandbox = makeTempDir('stage0-unlocked-seam-');
    const guardCopyDir = join(sandbox, 'scripts/stage0-cost-guard');
    mkdirSync(guardCopyDir, { recursive: true });
    const srcDir = join(ROOT, 'scripts/stage0-cost-guard');
    for (const file of ['types.ts', 'pricing.ts', 'enforcer.ts', 'uds-bridge.ts', 'live-launcher.ts', 'index.ts']) {
      let content = readFileSync(join(srcDir, file), 'utf8');
      if (file === 'types.ts') {
        content = content.replace(
          'export const STAGE0_PAID_CALLS_LOCKED = true as const;',
          'export const STAGE0_PAID_CALLS_LOCKED = false as boolean;',
        );
      }
      writeFileSync(join(guardCopyDir, file), content);
    }
    // Symlink runner/ into sandbox so relative ../../runner/* imports resolve identically.
    const lnRes = spawnSync('ln', ['-s', join(ROOT, 'runner'), join(sandbox, 'runner')], { encoding: 'utf8' });
    expect(lnRes.status).toBe(0);

    const probeScript = join(sandbox, 'probe-unlocked-live.ts');
    writeFileSync(
      probeScript,
      `
import { existsSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  launchLiveStage0Proxy,
  startUdsProxyBridge,
} from './scripts/stage0-cost-guard/index.ts';

const workDir = process.argv[2]!;
if (STAGE0_PAID_CALLS_LOCKED !== false) throw new Error('expected temp copy unlocked');

const runDir = join(workDir, 'run');
const enforcer = Stage0CostEnforcer.open({ runDir, runId: 'unlocked-seam', resume: false });

let upstreamReceived = 0;
const mockUpstream = createHttpServer((_req, res) => {
  upstreamReceived++;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (upstreamReceived === 1) {
    res.end([
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":1500,"output_tokens":1,"cache_creation_input_tokens":2000,"cache_read_input_tokens":50000}}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","usage":{"output_tokens":120,"input_tokens":null,"cache_read_input_tokens":null,"cache_creation_input_tokens":null}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\\n'));
  } else {
    // Second live call returns ambiguous/missing-usage SSE (no output_tokens in message_start or message_delta) -> must fail closed & latch STOPPED!
    res.end([
      'event: message_start',
      'data: {"type":"message_start","message":{"usage":{"input_tokens":500}}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","usage":{"input_tokens":null}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\\n'));
  }
});
await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
const port = (mockUpstream.address() as { port: number }).port;

const sendPost = (socketPath: string, path: string, body: string) =>
  new Promise<{ status: number; body: string }>((resP, rejP) => {
    const req = httpRequest(
      { socketPath, method: 'POST', path, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resP({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on('error', rejP);
    req.write(body);
    req.end();
  });

const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
delete cleanEnv.HE_STAGE0_AUTHORIZATION_TOKEN;
delete cleanEnv.HE_STAGE0_OFFLINE_MOCK;
delete cleanEnv.STAGE0_ALLOW_MOCK;

const sockMissing = join(workDir, 'missing-tok.sock');
let missingTokCode = '';
try {
  await launchLiveStage0Proxy(
    { socketPath: sockMissing, upstreamPort: port, slotId: 'slot-live-01', enforcement: { enforcer, caseId: 'PREFLIGHT-01', isPreflight: true } },
    cleanEnv,
  );
} catch (err) {
  if (err instanceof Stage0PaidCallsLockedError) missingTokCode = err.code;
}
if (missingTokCode !== 'HE-STAGE0-LOCKED-001' || existsSync(sockMissing)) {
  throw new Error('missing token should fail closed before socket bind');
}

// Even when unlocked, missing enforcement & allowOfflineLoopbackMock: true STILL fail closed!
let missingEnfCode = '';
try {
  await launchLiveStage0Proxy(
    { socketPath: sockMissing, upstreamPort: port, slotId: 'slot-live-01', enforcement: null as never },
    cleanEnv,
  );
} catch (err) {
  if (err instanceof Stage0IntegrityError) missingEnfCode = err.code;
}
let mockForbiddenCode = '';
try {
  await launchLiveStage0Proxy(
    {
      socketPath: sockMissing,
      upstreamPort: port,
      slotId: 'slot-live-01',
      enforcement: { enforcer, caseId: 'PREFLIGHT-01', allowOfflineLoopbackMock: true as never, authorizationToken: 'valid-live-auth-token-0123456789' },
    },
    cleanEnv,
  );
} catch (err) {
  if (err instanceof Stage0IntegrityError) mockForbiddenCode = err.code;
}

// Direct startUdsProxyBridge with mode='live' and short (<16 char) token refuses BEFORE dispatch (403 HE-STAGE0-LOCKED, 0 upstream)
const sockShort = join(workDir, 'short-tok.sock');
const shortBridge = await startUdsProxyBridge({
  socketPath: sockShort,
  upstreamPort: port,
  allowedPaths: ['/slot-live-01/anthropic/v1/messages'],
  allowedMethods: ['POST'],
  enforcement: { enforcer, caseId: 'BLIND-01', allowOfflineLoopbackMock: false, authorizationToken: 'short-123' },
});
const reqBody = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 16384, stream: true, messages: [{ role: 'user', content: 'hi' }] });
const shortResp = await sendPost(sockShort, '/slot-live-01/anthropic/v1/messages', reqBody);
await shortBridge.stop();

// Valid >=16-char token on launchLiveStage0Proxy (with full actual adapterEnv) succeeds end-to-end in live mode:
// UDS socket bind -> pre-call SQLite reservation -> mock loopback upstream -> null-safe SSE settlement -> ledger reconciliation,
// followed by an ambiguous/missing-usage SSE fail-closed control latching permanent STOPPED!
const sockOk = join(workDir, 'live-ok.sock');
const liveBridge = await launchLiveStage0Proxy(
  {
    socketPath: sockOk,
    upstreamHost: '127.0.0.1',
    upstreamPort: port,
    slotId: 'slot-live-01',
    enforcement: {
      enforcer,
      caseId: 'BLIND-01',
      allowOfflineLoopbackMock: false,
      authorizationToken: 'valid-live-auth-token-0123456789',
    },
    adapterEnv: {
      HE_THINKING_LEVEL: 'high',
      HE_MAX_OUTPUT_TOKENS: '16384',
      HE_MODEL_NAME: 'claude-opus-5-5',
      HE_TIME_BUDGET_S: '300',
      HE_REQUIRE_CLEAN_WORKSPACE: '1',
      HE_PROXY_UNIX_SOCKET: '/run/he-proxy/proxy.sock',
      HE_MODEL_BASE_URL: 'http://uds-proxy/slot-live-01/anthropic',
    },
  },
  cleanEnv,
);
const socketBound = existsSync(sockOk);
const okResp = await sendPost(sockOk, '/slot-live-01/anthropic/v1/messages', reqBody);
const stAfterCall1 = enforcer.status();
const auditAfterCall1 = liveBridge.auditLog()[0];

// Call 2: ambiguous/missing-usage SSE must charge full worst-case reservation, reconcile ledger, and permanently latch STOPPED
const ambigResp = await sendPost(sockOk, '/slot-live-01/anthropic/v1/messages', reqBody);
const stAfterCall2 = enforcer.status();

// Call 3: must be refused BEFORE upstream dispatch (402, upstreamReceived stays 2)
const postStopResp = await sendPost(sockOk, '/slot-live-01/anthropic/v1/messages', reqBody);

await liveBridge.stop();
enforcer.close();
await new Promise<void>((res) => mockUpstream.close(() => res()));

console.log(JSON.stringify({
  missingTokCode,
  missingEnfCode,
  mockForbiddenCode,
  shortStatus: shortResp.status,
  shortHasLockedCode: shortResp.body.includes('HE-STAGE0-LOCKED'),
  socketBound,
  okStatus: okResp.status,
  call1Stopped: stAfterCall1.stopped,
  call1LedgerVerified: stAfterCall1.ledger_verified,
  call1IntegrityOk: stAfterCall1.integrity_ok,
  call1OpenReservations: stAfterCall1.open_reservations_count,
  call1SettledUsd: stAfterCall1.cases['BLIND-01']?.settled_usd ?? -1,
  call1TotalCommittedUsd: stAfterCall1.total_committed_usd,
  call1LedgerCommittedUsd: stAfterCall1.ledger_committed_usd,
  call1AuditStatus: auditAfterCall1?.settlement_status ?? null,
  ambigStatus: ambigResp.status,
  call2Stopped: stAfterCall2.stopped,
  call2StopCode: stAfterCall2.stop_code,
  call2LedgerVerified: stAfterCall2.ledger_verified,
  call2IntegrityOk: stAfterCall2.integrity_ok,
  postStopStatus: postStopResp.status,
  upstreamReceived,
}));
`,
    );

    const probeRun = spawnSync(process.execPath, [probeScript, sandbox], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    expect(probeRun.status, probeRun.stderr).toBe(0);
    const out = JSON.parse(probeRun.stdout.trim());
    expect(out).toMatchObject({
      missingTokCode: 'HE-STAGE0-LOCKED-001',
      missingEnfCode: 'HE-STAGE0-ENFORCEMENT-REQUIRED',
      mockForbiddenCode: 'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      shortStatus: 403,
      shortHasLockedCode: true,
      socketBound: true,
      okStatus: 200,
      call1Stopped: false,
      call1LedgerVerified: true,
      call1IntegrityOk: true,
      call1OpenReservations: 0,
      call1AuditStatus: 'reconciled',
      ambigStatus: 200,
      call2Stopped: true,
      call2StopCode: 'HE-STAGE0-UNKNOWN-COST',
      call2LedgerVerified: true,
      call2IntegrityOk: true,
      postStopStatus: 402,
      upstreamReceived: 2,
    });
    expect(out.call1SettledUsd).toBeCloseTo(0.0284, 6);
    expect(out.call1TotalCommittedUsd).toBeCloseTo(0.0284, 6);
    expect(out.call1LedgerCommittedUsd).toBeCloseTo(0.0284, 6);
  }, 30_000);
});
