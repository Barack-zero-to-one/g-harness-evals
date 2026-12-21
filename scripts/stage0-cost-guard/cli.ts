#!/usr/bin/env bun
/**
 * Stable CLI for the Stage-0 shared $100.00 hard-ceiling cost guard.
 *
 * Subcommands:
 *   init                 Initialize a fresh run lock + SQLite guard + budget ledger
 *   reserve              Pre-call worst-case reservation (refuses live while locked)
 *   settle               Post-call usage reconciliation / unknown-cost / overage halt
 *   record-vm-overhead   Account VM/host/provider overhead (alias: recordVmOverhead)
 *   halt-unknown-cost    Permanently latch STOPPED and account worst-case liability (alias: haltUnknownCost)
 *   status               Emit full JSON status snapshot + integrity check
 *   selftest             Run $0 offline proofs (lock, fetch guard, pre-call cap, crash/restart, multi-process race, unknown cost, overage)
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  STAGE0_DEFAULT_CONFIG,
  STAGE0_EXIT_CODES,
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  installOfflineFetchGuard,
  startUdsProxyBridge,
  type OverheadCategory,
  type Stage0LockRecord,
} from './index.ts';

// Install runtime fetch throw guard unconditionally when paid calls are locked.
installOfflineFetchGuard();

interface ParsedArgs {
  cmd: string;
  flags: Record<string, string | boolean>;
  multi: Record<string, string[]>;
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const cmd = argv[0] ?? 'help';
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};
  for (let i = 1; i < argv.length; i++) {
    const tok = argv[i]!;
    if (!tok.startsWith('--')) continue;
    const eq = tok.indexOf('=');
    let key: string;
    let val: string | boolean;
    if (eq >= 0) {
      key = tok.slice(2, eq);
      val = tok.slice(eq + 1);
    } else {
      key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }
    flags[key] = val;
    if (typeof val === 'string') {
      (multi[key] ??= []).push(val);
    }
  }
  return { cmd, flags, multi };
}

function requireStr(flags: Record<string, string | boolean>, name: string): string {
  const v = flags[name];
  if (typeof v !== 'string' || !v.trim()) {
    throw new Error(`missing required option --${name}`);
  }
  return v.trim();
}

function optStr(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function optNum(flags: Record<string, string | boolean>, name: string): number | undefined {
  const raw = optStr(flags, name);
  if (raw === undefined) return undefined;
  if (raw === 'NaN') return Number.NaN;
  const n = Number(raw);
  if (!Number.isFinite(n)) return Number.NaN;
  return n;
}

function requireNum(flags: Record<string, string | boolean>, name: string): number {
  const raw = requireStr(flags, name);
  if (raw === 'NaN') return Number.NaN;
  return Number(raw);
}

function resolveRunId(runDir: string, explicit?: string): string {
  if (explicit) return explicit;
  const { lockPath } = Stage0CostEnforcer.paths(runDir);
  if (!existsSync(lockPath)) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-INTEGRITY-001',
      `Resume refused: missing immutable lock file ${lockPath}`,
    );
  }
  let parsed: Stage0LockRecord;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as Stage0LockRecord;
  } catch (err) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-INTEGRITY-001',
      `Resume refused: corrupt lock file ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed.run_id) {
    throw new Stage0IntegrityError('HE-STAGE0-INTEGRITY-001', `Resume refused: lock file missing run_id`);
  }
  return parsed.run_id;
}

function printJson(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

async function runSelftest(): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'stage0-cost-guard-selftest-'));
  const checks: Array<{ name: string; pass: boolean; detail: string }> = [];
  const assertCheck = (name: string, cond: boolean, detail: string) => {
    checks.push({ name, pass: cond, detail });
    if (!cond) {
      throw new Error(`selftest failed [${name}]: ${detail}`);
    }
  };

  try {
    // 1. Code lock + runtime globalThis.fetch throw guard
    assertCheck('paid_calls_locked_const', STAGE0_PAID_CALLS_LOCKED === true, 'STAGE0_PAID_CALLS_LOCKED === true');
    let fetchBlocked = false;
    try {
      await globalThis.fetch('https://api.anthropic.com/v1/messages');
    } catch (err) {
      fetchBlocked = err instanceof Stage0PaidCallsLockedError;
    }
    assertCheck('fetch_guard_blocks_network', fetchBlocked, 'globalThis.fetch threw Stage0PaidCallsLockedError');

    // 2. Live dispatch refusal + pre-call reservation + 18-case + preflight + VM exact math
    const dirMath = join(root, 'run-math');
    const enforcer = Stage0CostEnforcer.open({ runDir: dirMath, runId: 'selftest-math', resume: false });
    try {
      let liveRefused = false;
      try {
        enforcer.reserve({
          caseId: 'PREFLIGHT-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 500,
          maxOutputTokens: 256,
          isPreflight: true,
          mode: 'live',
        });
      } catch (err) {
        liveRefused = err instanceof Stage0PaidCallsLockedError;
      }
      assertCheck('live_reserve_refused', liveRefused, 'mode=live threw Stage0PaidCallsLockedError');

      const pre = enforcer.reserve({
        caseId: 'PREFLIGHT-01',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 500,
        maxOutputTokens: 500,
        isPreflight: true,
        mode: 'offline',
      });
      enforcer.settle({
        reservationId: pre.reservation_id,
        modelId: 'anthropic:claude-opus-5-5',
        usage: { input_tokens: 400, output_tokens: 200 },
      });

      // Reserve worst-case $4.50 across all 18 cases -> $81.00 + preflight <= $81.05
      for (let i = 1; i <= 18; i++) {
        const cid = i <= 14 ? `CASE-D${String(i).padStart(2, '0')}` : `CASE-C${String(i - 14).padStart(2, '0')}`;
        const r = enforcer.reserve({
          caseId: cid,
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 10_000,
          maxOutputTokens: 16384,
          minReservationUsd: 4.5,
          mode: 'offline',
        });
        assertCheck(`case_${cid}_capped`, r.case_committed_usd <= 4.5 + 1e-9, `committed=${r.case_committed_usd}`);
      }

      // 19th case must fail closed
      let case19Refused = false;
      try {
        enforcer.reserve({
          caseId: 'CASE-EXTRA-19',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1024,
          mode: 'offline',
        });
      } catch (err) {
        case19Refused = err instanceof Stage0BudgetExceededError;
      }
      assertCheck('case_count_bound_18', case19Refused, '19th case refused');

      // Record $2.00 host/VM overhead -> total <= $83.05 <= $100.00
      enforcer.recordVmOverhead({
        amountUsd: 2.0,
        category: 'vm_compute',
        description: 'selftest VM overhead allowance',
        idempotencyKey: 'vm-allowance-1',
      });
      const st = enforcer.status();
      assertCheck(
        'math_bound_under_100',
        st.total_committed_usd <= 83.05 + 1e-6 && st.total_committed_usd <= 100.0 && st.remaining_usd >= 16.95 - 1e-6,
        `committed=$${st.total_committed_usd.toFixed(4)}, remaining=$${st.remaining_usd.toFixed(4)}`,
      );
    } finally {
      enforcer.close();
    }

    // 3. Crash & restart safety + tamper detection
    const dirCrash = join(root, 'run-crash');
    const e1 = Stage0CostEnforcer.open({
      runDir: dirCrash,
      runId: 'selftest-crash',
      resume: false,
      config: { hardCeilingUsd: 10.0, maxCaseUsd: 4.5, preflightCapUsd: 0.05, vmOverheadBudgetUsd: 0.5, caseCount: 2 },
    });
    const inFlight = e1.reserve({
      caseId: 'CASE-01',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16384,
      minReservationUsd: 4.5,
      mode: 'offline',
    });
    // Simulate mid-flight crash: close without settling!
    e1.close();

    // Fresh open on same runDir must fail closed
    let freshResetBlocked = false;
    try {
      Stage0CostEnforcer.open({ runDir: dirCrash, runId: 'selftest-crash', resume: false });
    } catch (err) {
      freshResetBlocked = err instanceof Stage0IntegrityError;
    }
    assertCheck('restart_fresh_open_blocked', freshResetBlocked, 'fresh init refused over existing runDir');

    // Resume preserves unresolved reservation
    const e2 = Stage0CostEnforcer.open({ runDir: dirCrash, runId: 'selftest-crash', resume: true });
    try {
      const st2 = e2.status();
      assertCheck(
        'restart_preserves_unresolved',
        st2.unresolved_reservations_usd === 4.5 && st2.open_reservations_count === 1 && inFlight.reservation_id.startsWith('res-'),
        `unresolved=$${st2.unresolved_reservations_usd}`,
      );
      // Attempting to spend another $0.01 on CASE-01 must fail closed (already at $4.50)
      let secondCaseSlotBlocked = false;
      try {
        e2.reserve({
          caseId: 'CASE-01',
          modelId: 'anthropic:claude-opus-5-5',
          maxInputTokens: 1000,
          maxOutputTokens: 1024,
          mode: 'offline',
        });
      } catch (err) {
        secondCaseSlotBlocked = err instanceof Stage0BudgetExceededError;
      }
      assertCheck('restart_cannot_respend_unresolved', secondCaseSlotBlocked, 'CASE-01 blocked at $4.50 after crash');
    } finally {
      e2.close();
    }

    // Tamper check: missing lockfile fails closed
    rmSync(Stage0CostEnforcer.paths(dirCrash).lockPath);
    let missingLockBlocked = false;
    try {
      Stage0CostEnforcer.open({ runDir: dirCrash, runId: 'selftest-crash', resume: true });
    } catch (err) {
      missingLockBlocked = err instanceof Stage0IntegrityError;
    }
    assertCheck('missing_lock_fails_closed', missingLockBlocked, 'deleted stage0-lock.json failed closed');

    // 4. Multi-process concurrent race proof (5 rounds x 2 real OS child processes racing for last $4.50 slot)
    const cliPath = resolve(import.meta.dir, 'cli.ts');
    let totalWins = 0;
    let totalOverCap = 0;
    const rounds = 5;
    for (let round = 1; round <= rounds; round++) {
      const dirRace = join(root, `run-race-${round}`);
      const er = Stage0CostEnforcer.open({
        runDir: dirRace,
        runId: `selftest-race-${round}`,
        resume: false,
        config: { hardCeilingUsd: 10.0, maxCaseUsd: 4.5, preflightCapUsd: 0.05, vmOverheadBudgetUsd: 0.5, caseCount: 2 },
      });
      // Pre-consume $5.50 via VM overhead so ONLY $4.50 remains under $10.00 ceiling!
      er.recordVmOverhead({
        amountUsd: 5.5,
        category: 'vm_compute',
        description: 'pre-consume leaving exactly 1 slot',
      });
      er.close();

      const spawnRacer = (cid: string) =>
        Bun.spawn(
          [
            process.execPath,
            cliPath,
            'reserve',
            '--run-dir',
            dirRace,
            '--case-id',
            cid,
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

      const p1 = spawnRacer('RACE-A');
      const p2 = spawnRacer('RACE-B');
      const [c1, c2] = await Promise.all([p1.exited, p2.exited]);
      const wins = (c1 === 0 ? 1 : 0) + (c2 === 0 ? 1 : 0);
      totalWins += wins;

      const verify = Stage0CostEnforcer.open({ runDir: dirRace, runId: `selftest-race-${round}`, resume: true });
      const stRace = verify.status();
      verify.close();
      if (wins !== 1 || stRace.total_committed_usd > 10.0 + 1e-9) {
        totalOverCap++;
      }
    }
    assertCheck(
      'multiprocess_double_dispatch_race',
      totalWins === rounds && totalOverCap === 0,
      `rounds=${rounds}, wins=${totalWins} (expected ${rounds}), over_cap=${totalOverCap}`,
    );

    // 5. Unknown model, NaN usage, timeout, and overage permanent STOPPED latch
    const dirUnk = join(root, 'run-unknown');
    const eu = Stage0CostEnforcer.open({ runDir: dirUnk, runId: 'selftest-unknown', resume: false });
    let unkModelLatched = false;
    try {
      eu.reserve({
        caseId: 'CASE-UNK',
        modelId: 'openrouter:google/gemini-4-neon',
        maxInputTokens: 1000,
        maxOutputTokens: 1024,
        mode: 'offline',
      });
    } catch (err) {
      unkModelLatched = err instanceof Stage0StoppedError;
    }
    const stUnk = eu.status();
    eu.close();
    assertCheck('unknown_model_latches_stop', unkModelLatched && stUnk.stopped, `stop_code=${stUnk.stop_code}`);

    const dirOverage = join(root, 'run-overage');
    const eo = Stage0CostEnforcer.open({ runDir: dirOverage, runId: 'selftest-overage', resume: false });
    const rOv = eo.reserve({
      caseId: 'CASE-OV',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 1000,
      maxOutputTokens: 1000,
      mode: 'offline',
    });
    const sOv = eo.settle({
      reservationId: rOv.reservation_id,
      modelId: 'anthropic:claude-opus-5-5',
      usage: { input_tokens: 1000, output_tokens: 10_000 }, // exceeds reserved 1000 output tokens -> overage!
    });
    eo.close();

    // Verify permanent STOPPED latch persists across restart
    const eoResumed = Stage0CostEnforcer.open({ runDir: dirOverage, runId: 'selftest-overage', resume: true });
    let blockedAfterRestart = false;
    try {
      eoResumed.reserve({
        caseId: 'CASE-NEXT',
        modelId: 'anthropic:claude-opus-5-5',
        maxInputTokens: 500,
        maxOutputTokens: 500,
        mode: 'offline',
      });
    } catch (err) {
      blockedAfterRestart = err instanceof Stage0StoppedError;
    }
    eoResumed.close();
    assertCheck(
      'overage_permanent_stop_across_restart',
      sOv.stopped && sOv.status === 'overage-reconciled' && blockedAfterRestart,
      `overshoot=$${sOv.overshoot_usd.toFixed(6)}, stop_code=${sOv.stop_code}`,
    );

    // 6. Wire-boundary per-call pre-dispatch refusal on UDS bridge (0 upstream calls on over-cap)
    const dirWire = join(root, 'run-wire');
    const ew = Stage0CostEnforcer.open({ runDir: dirWire, runId: 'selftest-wire', resume: false });
    let upstreamReceived = 0;
    const mockUpstream = createHttpServer((_req, res) => {
      upstreamReceived++;
      const payload = JSON.stringify({
        id: 'msg_selftest',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 1000, output_tokens: 16384 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) });
      res.end(payload);
    });
    await new Promise<void>((res) => mockUpstream.listen(0, '127.0.0.1', () => res()));
    const mockPort = (mockUpstream.address() as { port: number }).port;
    const sockPath = join(root, 'selftest-wire.sock');

    // Seed CASE-WIRE at $4.18 settled -> only $0.32 remains under $4.50 case cap
    const seedRes = ew.reserve({
      caseId: 'CASE-WIRE',
      modelId: 'anthropic:claude-opus-5-5',
      maxInputTokens: 10_000,
      maxOutputTokens: 16_384,
      minReservationUsd: 4.18,
      mode: 'offline',
    });
    ew.settle({
      reservationId: seedRes.reservation_id,
      modelId: 'anthropic:claude-opus-5-5',
      usage: { input_tokens: 20_000, output_tokens: 205_000 }, // 0.08 + 4.10 = $4.18 exact
    });

    const bridge = await startUdsProxyBridge({
      socketPath: sockPath,
      upstreamPort: mockPort,
      allowedPaths: ['/slot-wire/anthropic/v1/messages'],
      allowedMethods: ['POST'],
      enforcement: {
        enforcer: ew,
        caseId: 'CASE-WIRE',
        allowOfflineLoopbackMock: true,
      },
    });
    try {
      const reqBody = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 16384,
        messages: [{ role: 'user', content: 'x'.repeat(4000) }],
      });
      const wireResp = await new Promise<{ status: number; body: string }>((resP, rejP) => {
        const r = httpRequest(
          {
            socketPath: sockPath,
            method: 'POST',
            path: '/slot-wire/anthropic/v1/messages',
            headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(reqBody)) },
          },
          (resp) => {
            let out = '';
            resp.on('data', (c) => (out += c));
            resp.on('end', () => resP({ status: resp.statusCode ?? 0, body: out }));
          },
        );
        r.on('error', rejP);
        r.write(reqBody);
        r.end();
      });
      assertCheck(
        'wire_per_call_pre_dispatch_refusal',
        wireResp.status === 402 && upstreamReceived === 0 && wireResp.body.includes('HE-STAGE0-CASE-CAP'),
        `status=${wireResp.status}, upstream_requests_received=${upstreamReceived}`,
      );
    } finally {
      await bridge.stop();
      await new Promise<void>((res) => mockUpstream.close(() => res()));
      ew.close();
    }

    printJson({
      ok: true,
      external_api_usd: 0,
      vm_spend_usd: 0,
      paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
      checks_passed: checks.length,
      checks,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { cmd, flags, multi } = parseArgv(process.argv.slice(2));

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printJson({
      commands: ['init', 'reserve', 'settle', 'record-vm-overhead', 'halt-unknown-cost', 'status', 'selftest'],
      paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
      defaults: STAGE0_DEFAULT_CONFIG,
      exit_codes: STAGE0_EXIT_CODES,
    });
    return;
  }

  if (cmd === 'selftest') {
    await runSelftest();
    return;
  }

  if (cmd === 'init') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = requireStr(flags, 'run-id');
    const models = multi['model'];
    const enforcer = Stage0CostEnforcer.open({
      runDir,
      runId,
      resume: false,
      config: {
        ...(optNum(flags, 'hard-ceiling-usd') !== undefined ? { hardCeilingUsd: optNum(flags, 'hard-ceiling-usd')! } : {}),
        ...(optNum(flags, 'max-case-usd') !== undefined ? { maxCaseUsd: optNum(flags, 'max-case-usd')! } : {}),
        ...(optNum(flags, 'preflight-cap-usd') !== undefined ? { preflightCapUsd: optNum(flags, 'preflight-cap-usd')! } : {}),
        ...(optNum(flags, 'vm-overhead-budget-usd') !== undefined ? { vmOverheadBudgetUsd: optNum(flags, 'vm-overhead-budget-usd')! } : {}),
        ...(optNum(flags, 'case-count') !== undefined ? { caseCount: optNum(flags, 'case-count')! } : {}),
        ...(optNum(flags, 'max-turns') !== undefined ? { maxTurnsPerCase: optNum(flags, 'max-turns')! } : {}),
        ...(optNum(flags, 'max-wall-seconds') !== undefined ? { maxWallSecondsPerCase: optNum(flags, 'max-wall-seconds')! } : {}),
        ...(optNum(flags, 'max-output-tokens') !== undefined ? { maxOutputTokensPerCall: optNum(flags, 'max-output-tokens')! } : {}),
        ...(optNum(flags, 'max-task-retries') !== undefined ? { maxTaskRetries: optNum(flags, 'max-task-retries')! } : {}),
        ...(optNum(flags, 'max-transport-retries') !== undefined ? { maxTransportRetriesPerCall: optNum(flags, 'max-transport-retries')! } : {}),
        ...(models && models.length ? { allowedModels: models } : {}),
        ...(optStr(flags, 'wire-effort') ? { wireEffort: optStr(flags, 'wire-effort') as typeof STAGE0_DEFAULT_CONFIG.wireEffort } : {}),
      },
    });
    try {
      printJson(enforcer.status());
    } finally {
      enforcer.close();
    }
    return;
  }

  if (cmd === 'reserve') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = resolveRunId(runDir, optStr(flags, 'run-id'));
    const caseId = requireStr(flags, 'case-id');
    const modelId = requireStr(flags, 'model');
    const maxInputTokens = requireNum(flags, 'input-tokens');
    const maxOutputTokens = optNum(flags, 'output-tokens');
    const vmOverheadUsd = optNum(flags, 'vm-usd');
    const minReservationUsd = optNum(flags, 'min-reservation-usd');
    const isPreflight = flags['preflight'] === true;
    const isRetry = flags['retry'] === true;
    const taskAttempt = optNum(flags, 'task-attempt');
    const transportRetryAttempt = optNum(flags, 'transport-retry-attempt');
    const mode = (optStr(flags, 'mode') ?? 'live') as 'offline' | 'live';
    if (mode !== 'offline' && mode !== 'live') {
      throw new Error(`invalid --mode ${mode}: expected offline or live`);
    }
    const enforcer = Stage0CostEnforcer.open({ runDir, runId, resume: true });
    try {
      const res = enforcer.reserve({
        caseId,
        modelId,
        maxInputTokens,
        ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
        ...(vmOverheadUsd !== undefined ? { vmOverheadUsd } : {}),
        ...(minReservationUsd !== undefined ? { minReservationUsd } : {}),
        isPreflight,
        isRetry,
        ...(taskAttempt !== undefined ? { taskAttempt } : {}),
        ...(transportRetryAttempt !== undefined ? { transportRetryAttempt } : {}),
        mode,
        description: optStr(flags, 'description'),
      });
      printJson(res);
    } finally {
      enforcer.close();
    }
    return;
  }

  if (cmd === 'settle') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = resolveRunId(runDir, optStr(flags, 'run-id'));
    const reservationId = requireStr(flags, 'reservation-id');
    const modelId = requireStr(flags, 'model');
    const usageUnknown = flags['usage-unknown'] === true;
    const unbilledError = flags['unbilled-error'] === true;
    const actualVmUsd = optNum(flags, 'vm-usd');
    const reportedCostUsd = optNum(flags, 'reported-cost-usd');
    const reason = optStr(flags, 'reason');

    let usage: { input_tokens: number; output_tokens: number; cache_read_tokens?: number; cache_write_tokens?: number } | undefined;
    if (!usageUnknown && !unbilledError) {
      const inputTokens = optNum(flags, 'input-tokens');
      const outputTokens = optNum(flags, 'output-tokens');
      const cacheReadTokens = optNum(flags, 'cache-read-tokens');
      const cacheWriteTokens = optNum(flags, 'cache-write-tokens');
      usage = {
        input_tokens: inputTokens as number,
        output_tokens: outputTokens as number,
        ...(cacheReadTokens !== undefined ? { cache_read_tokens: cacheReadTokens } : {}),
        ...(cacheWriteTokens !== undefined ? { cache_write_tokens: cacheWriteTokens } : {}),
      };
    }

    const enforcer = Stage0CostEnforcer.open({ runDir, runId, resume: true });
    try {
      const res = enforcer.settle({
        reservationId,
        modelId,
        usage,
        usageUnknown,
        unbilledError,
        ...(actualVmUsd !== undefined ? { actualVmUsd } : {}),
        ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}),
        ...(reason ? { reason } : {}),
      });
      printJson(res);
      if (res.stopped) {
        process.exitCode = STAGE0_EXIT_CODES.STOPPED_LATCH;
      }
    } finally {
      enforcer.close();
    }
    return;
  }

  if (cmd === 'record-vm-overhead' || cmd === 'recordVmOverhead') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = resolveRunId(runDir, optStr(flags, 'run-id'));
    const amountUsd = requireNum(flags, 'usd');
    const category = (optStr(flags, 'category') ?? 'vm_compute') as OverheadCategory;
    const description = requireStr(flags, 'description');
    const caseId = optStr(flags, 'case-id') ?? null;
    const idempotencyKey = optStr(flags, 'idempotency-key') ?? null;

    const enforcer = Stage0CostEnforcer.open({ runDir, runId, resume: true });
    try {
      const res = enforcer.recordVmOverhead({
        amountUsd,
        category,
        description,
        caseId,
        idempotencyKey,
      });
      printJson(res);
      if (res.stopped) {
        process.exitCode = STAGE0_EXIT_CODES.STOPPED_LATCH;
      }
    } finally {
      enforcer.close();
    }
    return;
  }

  if (cmd === 'halt-unknown-cost' || cmd === 'haltUnknownCost') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = resolveRunId(runDir, optStr(flags, 'run-id'));
    const reason = requireStr(flags, 'reason');
    const code = optStr(flags, 'code');
    const reservationId = optStr(flags, 'reservation-id') ?? null;
    const caseId = optStr(flags, 'case-id') ?? null;
    const worstCaseUsd = optNum(flags, 'worst-case-usd');

    const enforcer = Stage0CostEnforcer.open({ runDir, runId, resume: true });
    try {
      const res = enforcer.haltUnknownCost({
        reason,
        code,
        reservationId,
        caseId,
        ...(worstCaseUsd !== undefined ? { worstCaseUsd } : {}),
      });
      printJson(res);
      process.exitCode = STAGE0_EXIT_CODES.STOPPED_LATCH;
    } finally {
      enforcer.close();
    }
    return;
  }

  if (cmd === 'status') {
    const runDir = requireStr(flags, 'run-dir');
    const runId = resolveRunId(runDir, optStr(flags, 'run-id'));
    const enforcer = Stage0CostEnforcer.open({ runDir, runId, resume: true });
    try {
      const st = enforcer.status();
      printJson(st);
      if (!st.integrity_ok) {
        process.exitCode = STAGE0_EXIT_CODES.INTEGRITY_ERROR;
      }
    } finally {
      enforcer.close();
    }
    return;
  }

  throw new Error(`unknown command: ${cmd}`);
}

if (import.meta.main) {
  main().catch((err) => {
    let exitCode: number = STAGE0_EXIT_CODES.USAGE_ERROR;
    let code = 'HE-STAGE0-CLI-001';
    if (err instanceof Stage0PaidCallsLockedError) {
      exitCode = STAGE0_EXIT_CODES.PAID_CALLS_LOCKED;
      code = err.code;
    } else if (err instanceof Stage0BudgetExceededError) {
      exitCode = STAGE0_EXIT_CODES.BUDGET_EXCEEDED;
      code = err.code;
    } else if (err instanceof Stage0StoppedError) {
      exitCode = STAGE0_EXIT_CODES.STOPPED_LATCH;
      code = err.code;
    } else if (err instanceof Stage0IntegrityError) {
      exitCode = STAGE0_EXIT_CODES.INTEGRITY_ERROR;
      code = err.code;
    }
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code,
        exit_code: exitCode,
        error: err instanceof Error ? err.message : String(err),
      }) + '\n',
    );
    process.exit(exitCode);
  });
}
