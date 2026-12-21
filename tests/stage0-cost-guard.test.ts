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
import {
  STAGE0_DEFAULT_CONFIG,
  STAGE0_EXIT_CODES,
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  assertStage0LiveCallsUnlocked,
  computeSettledApiCostUsd,
  computeWorstCaseReservationUsd,
  installOfflineFetchGuard,
  startUdsProxyBridge,
} from '../scripts/stage0-cost-guard/index.ts';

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

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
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
    const bridge = await startUdsProxyBridge({
      socketPath,
      upstreamPort,
      allowedPaths: ['/slot-s0/anthropic/v1/messages'],
      allowedMethods: ['POST'],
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
