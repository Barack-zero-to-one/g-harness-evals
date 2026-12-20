// Hard $50.00 cumulative metered budget reservation gate for XHANDOFF-01.
// Reuses runner/ledger/budget-ledger.ts (BudgetRun, ledgerStatus, ledgerPaths) and
// runner/proxy/metering-proxy.ts (startLeaseProxy, parseProxyArgs) directly.
//
// Invariants enforced:
//   1. Hard cumulative ceiling: $50.00 across ALL workers, attempts, preflights, and stages.
//      - gate0-fake:    $0.00 (no paid lease allowed)
//      - gate1-4cell:  <= $10.00 stage ceiling inside $50.00 cumulative cap
//      - gate2-16cell: strictly within remaining $50.00 cumulative cap
//   2. Worst-case cost reservation BEFORE any paid API call (reserve before dispatch).
//   3. Restart spend lock: settled + unresolved + preflights <= $50.00 unmodified cap;
//      --resume passes requireExisting: true, newRun: false, allowGrow: false (and refuses
//      missing ledgers without creating any SQLite file).
//   4. Gate-0 receipt prerequisite: live slices refuse to open a lease unless a valid,
//      hash-verified passing Gate-0 receipt (gold + 7/7 NC-1..NC-7 + 4/4 Turn-1 adapters) exists.

import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RunnerError } from '../errors.ts';
import {
  BudgetExceededError,
  BudgetRun,
  closeLedgers,
  ledgerPaths,
  ledgerStatus,
  verifyLedger,
} from '../ledger/budget-ledger.ts';
import { parseProxyArgs, startLeaseProxy, type MeteringProxy } from '../proxy/metering-proxy.ts';
import { computeAdapterSha256Map, type XhandoffSlice } from './cells.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');

export const HARD_CUMULATIVE_CAP_USD = 50.0;

export const STAGE_CAPS_USD: Readonly<Record<XhandoffSlice, number>> = {
  'gate0-fake': 0.0,
  'gate1-4cell': 10.0,
  'gate2-16cell': HARD_CUMULATIVE_CAP_USD,
};

export interface Gate0ReceiptPins {
  harness_evals_sha: string;
  adapter_sha256s: Record<string, string>;
}

export function computeCurrentGate0Pins(repoRoot: string = REPO_ROOT): Gate0ReceiptPins {
  let sha = 'unknown';
  try {
    sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    sha = 'unknown';
  }
  return {
    harness_evals_sha: sha,
    adapter_sha256s: computeAdapterSha256Map(repoRoot),
  };
}

export interface Gate0Receipt {
  schema_version: 'xhandoff-gate0-receipt/v1';
  generated_at: string;
  harness_evals_sha: string;
  adapter_sha256s: Record<string, string>;
  external_api_spend_usd: 0;
  gold_cuts_passed: boolean;
  nc_passed_count: number;
  nc_total_count: number;
  adapters_turn1_passed_count: number;
  adapters_turn1_total_count: number;
  budget_gate_negative_fixtures_passed: boolean;
  overall_pass: boolean;
  body_sha256: string;
  details: Record<string, unknown>;
}

export function computeGate0ReceiptBodySha256(receipt: Omit<Gate0Receipt, 'body_sha256'>): string {
  return createHash('sha256').update(JSON.stringify(receipt), 'utf8').digest('hex');
}

export function verifyGate0Receipt(receiptPath: string | null | undefined): Gate0Receipt {
  if (!receiptPath || !receiptPath.trim()) {
    throw new RunnerError(
      'HE-XHANDOFF-GATE0-001',
      'Live XHANDOFF-01 execution requires --gate0-receipt <path> pointing to a verified passing Gate 0 receipt ($0.00 spent).',
    );
  }
  const abs = resolve(receiptPath);
  if (!existsSync(abs)) {
    throw new RunnerError(
      'HE-XHANDOFF-GATE0-001',
      `Gate 0 receipt not found at ${abs}; run 'bun run xhandoff gate0 --out <dir>' first ($0.00 spent).`,
    );
  }
  let parsed: Gate0Receipt;
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8')) as Gate0Receipt;
  } catch (err) {
    throw new RunnerError('HE-XHANDOFF-GATE0-001', `Gate 0 receipt at ${abs} is not valid JSON: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || parsed.schema_version !== 'xhandoff-gate0-receipt/v1') {
    throw new RunnerError('HE-XHANDOFF-GATE0-001', `Unsupported Gate 0 receipt schema_version: ${String(parsed?.schema_version)}`);
  }
  const { body_sha256, ...rest } = parsed;
  const expectedSha = computeGate0ReceiptBodySha256(rest);
  if (typeof body_sha256 !== 'string' || body_sha256 !== expectedSha) {
    throw new RunnerError(
      'HE-XHANDOFF-GATE0-001',
      `Gate 0 receipt digest mismatch at ${abs} (recorded ${String(body_sha256)}, expected ${expectedSha}); refusing live spend.`,
    );
  }
  const validCounts =
    Number.isInteger(parsed.nc_passed_count) &&
    Number.isInteger(parsed.nc_total_count) &&
    parsed.nc_total_count >= 9 &&
    parsed.nc_passed_count === parsed.nc_total_count &&
    Number.isInteger(parsed.adapters_turn1_passed_count) &&
    Number.isInteger(parsed.adapters_turn1_total_count) &&
    parsed.adapters_turn1_total_count >= 4 &&
    parsed.adapters_turn1_passed_count === parsed.adapters_turn1_total_count;
  if (
    parsed.overall_pass !== true ||
    parsed.gold_cuts_passed !== true ||
    !validCounts ||
    parsed.budget_gate_negative_fixtures_passed !== true ||
    parsed.external_api_spend_usd !== 0
  ) {
    throw new RunnerError(
      'HE-XHANDOFF-GATE0-001',
      `Gate 0 receipt at ${abs} did not pass all required checks (gold=${String(parsed.gold_cuts_passed)}, nc=${String(parsed.nc_passed_count)}/${String(parsed.nc_total_count)}, adapters=${String(parsed.adapters_turn1_passed_count)}/${String(parsed.adapters_turn1_total_count)}, budget_fixtures=${String(parsed.budget_gate_negative_fixtures_passed)}).`,
    );
  }
  const currentPins = computeCurrentGate0Pins();
  if (typeof parsed.harness_evals_sha !== 'string' || parsed.harness_evals_sha !== currentPins.harness_evals_sha) {
    throw new RunnerError(
      'HE-XHANDOFF-GATE0-001',
      `Gate 0 receipt commit mismatch at ${abs} (recorded ${String(parsed.harness_evals_sha)}, current HEAD ${currentPins.harness_evals_sha}); rerun Gate 0 on current HEAD.`,
    );
  }
  if (!parsed.adapter_sha256s || typeof parsed.adapter_sha256s !== 'object') {
    throw new RunnerError('HE-XHANDOFF-GATE0-001', `Gate 0 receipt at ${abs} is missing adapter_sha256s bindings.`);
  }
  for (const [harness, expectedAdapterSha] of Object.entries(currentPins.adapter_sha256s)) {
    if (parsed.adapter_sha256s[harness] !== expectedAdapterSha) {
      throw new RunnerError(
        'HE-XHANDOFF-GATE0-001',
        `Gate 0 receipt adapter_sha256 mismatch for ${harness} (recorded ${String(parsed.adapter_sha256s[harness])}, current ${expectedAdapterSha}); rerun Gate 0.`,
      );
    }
  }
  return parsed;
}

export interface CumulativeLedgerAudit {
  ledgerPath: string;
  preflightLedgerPath: string;
  ledgerExists: boolean;
  preflightExists: boolean;
  settledUsd: number;
  unresolvedUsd: number;
  preflightCommittedUsd: number;
  totalCommittedUsd: number;
  recordedProgramCapUsd: number;
  remainingUnderHardCapUsd: number;
}

export function resolveSiblingPreflightLedgerPath(ledgerPath: string): string {
  const resolved = ledgerPaths(ledgerPath).ledger;
  return join(dirname(resolved), 'preflight-ledger.sqlite');
}

function withBudgetGateLock<T>(ledgerPath: string, fn: () => T): T {
  const mainPath = ledgerPaths(ledgerPath).ledger;
  mkdirSync(dirname(mainPath), { recursive: true });
  const lockPath = `${mainPath}.xhandoff.lock`;
  let fd: number | null = null;
  const deadline = Date.now() + 10_000;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx');
      writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > 30_000) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new RunnerError('HE-XHANDOFF-BUDGET-002', `Timed out waiting for budget-gate lock ${lockPath} ($0.00 spent)`);
      }
      const waitUntil = Date.now() + 25;
      while (Date.now() < waitUntil) {
        // brief synchronous backoff
      }
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    rmSync(lockPath, { force: true });
  }
}

export function inspectCumulativeBudgetState(ledgerPath: string): CumulativeLedgerAudit {
  const mainPaths = ledgerPaths(ledgerPath);
  const mainPath = mainPaths.ledger;
  const preflightPath = resolveSiblingPreflightLedgerPath(mainPath);
  const preflightPaths = ledgerPaths(preflightPath);
  const ledgerExists = existsSync(mainPath) || existsSync(mainPaths.legacy);
  const preflightExists = existsSync(preflightPath) || existsSync(preflightPaths.legacy);

  let settledUsd = 0;
  let unresolvedUsd = 0;
  let mainCommitted = 0;
  let recordedProgramCapUsd = 0;

  if (ledgerExists) {
    const st = ledgerStatus({ ledgerPath: mainPath });
    settledUsd += st.totals.settled_usd;
    unresolvedUsd += st.totals.inflight_reserved_usd;
    mainCommitted = st.totals.committed_usd;
    recordedProgramCapUsd = st.totals.program_cap_usd ?? 0;
  }

  let preflightCommittedUsd = 0;
  if (preflightExists) {
    const pst = ledgerStatus({ ledgerPath: preflightPath });
    const openPreflightCap = pst.open_runs > 0 ? (pst.totals.program_cap_usd ?? 0) : 0;
    preflightCommittedUsd = Math.max(pst.totals.committed_usd, openPreflightCap);
    settledUsd += pst.totals.settled_usd;
    unresolvedUsd += pst.totals.inflight_reserved_usd;
  }

  const totalCommittedUsd = Number((mainCommitted + preflightCommittedUsd).toFixed(6));
  const remainingUnderHardCapUsd = Number(Math.max(0, HARD_CUMULATIVE_CAP_USD - totalCommittedUsd).toFixed(6));

  return {
    ledgerPath: mainPath,
    preflightLedgerPath: preflightPath,
    ledgerExists,
    preflightExists,
    settledUsd: Number(settledUsd.toFixed(6)),
    unresolvedUsd: Number(unresolvedUsd.toFixed(6)),
    preflightCommittedUsd: Number(preflightCommittedUsd.toFixed(6)),
    totalCommittedUsd,
    recordedProgramCapUsd: Number(recordedProgramCapUsd.toFixed(6)),
    remainingUnderHardCapUsd,
  };
}

export interface OpenXhandoffBudgetLeaseOptions {
  slice: XhandoffSlice;
  ledgerPath: string;
  runId: string;
  stageCapUsd: number;
  worstCaseReservationUsd: number;
  resume: boolean;
  gate0ReceiptPath?: string | null;
  maxOutputTokens?: number | null;
}

export interface OpenedXhandoffBudgetLease {
  lease: BudgetRun;
  auditBefore: CumulativeLedgerAudit;
  stageCapUsd: number;
  cumulativeHardCapUsd: number;
  reservedPreflightId: string | null;
}

/**
 * Sole hard $50.00 cumulative metered budget reservation gate.
 * Enforces:
 *   - Gate 0 receipt prerequisite for all live slices
 *   - Stage cap (<= $10.00 for gate1-4cell, <= $50.00 for gate2-16cell)
 *   - Hard cumulative ceiling ($50.00) across settled + unresolved + preflights + new worst-case reservation
 *   - Restart spend lock (requireExisting: true, newRun: false, allowGrow: false on resume)
 *   - Worst-case pre-reservation BEFORE any paid API call
 */
export function openXhandoffBudgetGate(opts: OpenXhandoffBudgetLeaseOptions): OpenedXhandoffBudgetLease {
  if (opts.slice === 'gate0-fake') {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-002',
      'gate0-fake must spend $0.00 and may never open a paid budget lease.',
    );
  }

  // 1. Fail-closed Gate 0 receipt check BEFORE touching any ledger or network
  verifyGate0Receipt(opts.gate0ReceiptPath);

  // 2. Validate numeric stage cap and worst-case reservation
  const maxStageCap = STAGE_CAPS_USD[opts.slice];
  if (!Number.isFinite(opts.stageCapUsd) || opts.stageCapUsd <= 0) {
    throw new RunnerError('HE-XHANDOFF-BUDGET-002', `Invalid stage cap: ${opts.stageCapUsd} (must be > $0 and <= $${maxStageCap.toFixed(2)})`);
  }
  if (opts.stageCapUsd > maxStageCap + 1e-9) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-002',
      `Requested stage cap $${opts.stageCapUsd.toFixed(2)} exceeds ${opts.slice} ceiling $${maxStageCap.toFixed(2)} (hard cumulative cap $${HARD_CUMULATIVE_CAP_USD.toFixed(2)}).`,
    );
  }
  if (opts.stageCapUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-002',
      `Requested cap $${opts.stageCapUsd.toFixed(2)} exceeds hard cumulative ceiling $${HARD_CUMULATIVE_CAP_USD.toFixed(2)}.`,
    );
  }
  if (!Number.isFinite(opts.worstCaseReservationUsd) || opts.worstCaseReservationUsd < 0) {
    throw new RunnerError('HE-XHANDOFF-BUDGET-002', `Invalid worst-case reservation: ${opts.worstCaseReservationUsd}`);
  }
  if (opts.worstCaseReservationUsd > opts.stageCapUsd + 1e-9) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-002',
      `Worst-case reservation $${opts.worstCaseReservationUsd.toFixed(4)} exceeds stage cap $${opts.stageCapUsd.toFixed(2)} ($0.00 spent).`,
    );
  }

  return withBudgetGateLock(opts.ledgerPath, () => {
    const auditBefore = inspectCumulativeBudgetState(opts.ledgerPath);

    if (opts.resume && !auditBefore.ledgerExists) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-001',
        `Restart refused: ledger ${auditBefore.ledgerPath} does not exist. A restart cannot create a fresh ledger or mint spending authority ($0.00 spent).`,
      );
    }

    if (auditBefore.recordedProgramCapUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-002',
        `Existing ledger program_cap_usd ($${auditBefore.recordedProgramCapUsd.toFixed(2)}) exceeds hard cumulative ceiling $${HARD_CUMULATIVE_CAP_USD.toFixed(2)}.`,
      );
    }

    const projectedTotal = auditBefore.totalCommittedUsd + opts.worstCaseReservationUsd;
    if (projectedTotal > HARD_CUMULATIVE_CAP_USD + 1e-9) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-002',
        `Cumulative budget exceeded: settled ($${auditBefore.settledUsd.toFixed(4)}) + unresolved ($${auditBefore.unresolvedUsd.toFixed(4)}) + worst-case reservation ($${opts.worstCaseReservationUsd.toFixed(4)}) = $${projectedTotal.toFixed(4)} > $${HARD_CUMULATIVE_CAP_USD.toFixed(2)} hard cap ($0.00 spent).`,
      );
    }

    let isTransitioningStage = false;
    let effectiveLeaseUsd = opts.stageCapUsd;

    if (!opts.resume) {
      let existingCapOnMain = 0;
      if (auditBefore.ledgerExists) {
        const existingStatus = ledgerStatus({ ledgerPath: auditBefore.ledgerPath, runId: opts.runId });
        const isSameExistingRun = Boolean(existingStatus.run);
        if (!isSameExistingRun) {
          isTransitioningStage = true;
          existingCapOnMain = auditBefore.recordedProgramCapUsd;
        }
      }
      const maxAllowedIncrementalUsd = Number(
        Math.max(0, HARD_CUMULATIVE_CAP_USD - existingCapOnMain - auditBefore.preflightCommittedUsd).toFixed(6),
      );
      effectiveLeaseUsd = Number(Math.min(opts.stageCapUsd, maxAllowedIncrementalUsd).toFixed(6));
      if (effectiveLeaseUsd <= 0 || effectiveLeaseUsd + 1e-9 < opts.worstCaseReservationUsd) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Remaining cumulative authorization ($${maxAllowedIncrementalUsd.toFixed(4)} after prior cap $${existingCapOnMain.toFixed(2)} and preflight $${auditBefore.preflightCommittedUsd.toFixed(4)}) is below worst-case reservation $${opts.worstCaseReservationUsd.toFixed(4)} under hard cap $${HARD_CUMULATIVE_CAP_USD.toFixed(2)} ($0.00 spent).`,
        );
      }
    } else {
      const existingStatus = ledgerStatus({ ledgerPath: auditBefore.ledgerPath, runId: opts.runId });
      if (!existingStatus.run) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-001',
          `Restart refused: run_id ${opts.runId} does not exist in ${auditBefore.ledgerPath} ($0.00 spent).`,
        );
      }
      effectiveLeaseUsd = existingStatus.run.budget_usd;
      if (effectiveLeaseUsd > opts.stageCapUsd + 1e-9 || effectiveLeaseUsd > maxStageCap + 1e-9) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Resumed lease budget ($${effectiveLeaseUsd.toFixed(2)}) exceeds ${opts.slice} stage cap ($${Math.min(opts.stageCapUsd, maxStageCap).toFixed(2)}) ($0.00 spent).`,
        );
      }
      if (existingStatus.run.committed_usd + opts.worstCaseReservationUsd > effectiveLeaseUsd + 1e-9) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Resumed lease remaining budget ($${(effectiveLeaseUsd - existingStatus.run.committed_usd).toFixed(4)}) is below worst-case reservation ($${opts.worstCaseReservationUsd.toFixed(4)}) ($0.00 spent).`,
        );
      }
      if (auditBefore.recordedProgramCapUsd + auditBefore.preflightCommittedUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Resumed ledger cap ($${auditBefore.recordedProgramCapUsd.toFixed(2)}) + sibling preflight ($${auditBefore.preflightCommittedUsd.toFixed(4)}) exceeds hard ceiling $${HARD_CUMULATIVE_CAP_USD.toFixed(2)}.`,
        );
      }
    }

    let lease: BudgetRun;
    try {
      lease = BudgetRun.openLease({
        runId: opts.runId,
        leaseUsd: effectiveLeaseUsd,
        ledgerPath: auditBefore.ledgerPath,
        maxOutputTokens: opts.maxOutputTokens ?? null,
        newRun: isTransitioningStage,
        allowGrow: false,
        requireExisting: opts.resume,
        runner: 'metering-proxy',
      });
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        const code = opts.resume ? 'HE-XHANDOFF-BUDGET-001' : 'HE-XHANDOFF-BUDGET-002';
        throw new RunnerError(code, `${err.message} ($0.00 spent)`);
      }
      throw err;
    }

    if (lease.programCapUsd + auditBefore.preflightCommittedUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-002',
        `Post-open combined cap ($${lease.programCapUsd.toFixed(2)} + preflight $${auditBefore.preflightCommittedUsd.toFixed(4)}) breached hard ceiling $${HARD_CUMULATIVE_CAP_USD.toFixed(2)}`,
      );
    }

    return {
      lease,
      auditBefore,
      stageCapUsd: effectiveLeaseUsd,
      cumulativeHardCapUsd: HARD_CUMULATIVE_CAP_USD,
      reservedPreflightId: null,
    };
  });
}

/**
 * Reserve worst-case cost for a single trial/call BEFORE dispatching any paid API call.
 * Checks BOTH the SQLite lease cap AND cumulative $50.00 ceiling including sibling preflight ledger.
 */
export function reserveWorstCaseBeforeCall(
  lease: BudgetRun,
  worstCaseUsd: number,
  description: string,
): string {
  const audit = inspectCumulativeBudgetState(lease.ledgerPath);
  if (audit.totalCommittedUsd + worstCaseUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-002',
      `Refusing pre-call reservation $${worstCaseUsd.toFixed(4)} for ${description}: cumulative committed ($${audit.totalCommittedUsd.toFixed(4)}) + reservation would exceed $${HARD_CUMULATIVE_CAP_USD.toFixed(2)} hard cap.`,
    );
  }
  try {
    return lease.reserve(worstCaseUsd, description);
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      throw new RunnerError('HE-XHANDOFF-BUDGET-002', err.message);
    }
    throw err;
  }
}

/**
 * Start a real MeteringProxy wired to the validated $50.00 cumulative lease ledger.
 */
/**
 * Resolve the existing run ID from a ledger on --resume when --run-id is omitted.
 * Prefers the single currently open lease; falls back to the most recently opened run.
 * Throws HE-XHANDOFF-BUDGET-001 if the ledger does not exist or holds no runs.
 */
export function resolveResumeRunId(ledgerPath: string, explicitRunId?: string | null): string {
  const mainPath = ledgerPaths(ledgerPath).ledger;
  if (!existsSync(mainPath)) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-001',
      `Restart refused: ledger ${mainPath} does not exist. A restart cannot create a fresh ledger ($0.00 spent).`,
    );
  }
  if (explicitRunId && explicitRunId.trim()) {
    const st = ledgerStatus({ ledgerPath: mainPath, runId: explicitRunId.trim() });
    if (!st.run) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-001',
        `Restart refused: --run-id ${explicitRunId.trim()} is not present in ${mainPath} ($0.00 spent).`,
      );
    }
    return explicitRunId.trim();
  }
  const db = new Database(mainPath, { readonly: true });
  let runs: Array<{ run_id: string; finished_at: string | null }> = [];
  try {
    runs = db.query('SELECT run_id, finished_at FROM runs ORDER BY rowid ASC').all() as Array<{
      run_id: string;
      finished_at: string | null;
    }>;
  } finally {
    db.close();
  }
  if (runs.length === 0) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-001',
      `Restart refused: ledger ${mainPath} has no recorded runs to resume ($0.00 spent).`,
    );
  }
  const openRuns = runs.filter((r) => r.finished_at === null);
  if (openRuns.length === 1) return openRuns[0]!.run_id;
  if (openRuns.length > 1) {
    throw new RunnerError(
      'HE-XHANDOFF-BUDGET-001',
      `Restart refused: ledger ${mainPath} has multiple open runs; pass --run-id explicitly ($0.00 spent).`,
    );
  }
  return runs[runs.length - 1]!.run_id;
}

export function startMeteredXhandoffProxy(opts: {
  ledgerPath: string;
  runId: string;
  stageCapUsd: number;
  resume: boolean;
  gate0ReceiptPath?: string;
  listen?: string;
  allowModels: string[];
  usageLog?: string;
  env?: Record<string, string | undefined>;
}): MeteringProxy {
  if (opts.gate0ReceiptPath !== undefined) {
    verifyGate0Receipt(opts.gate0ReceiptPath);
  }
  return withBudgetGateLock(opts.ledgerPath, () => {
    const audit = inspectCumulativeBudgetState(opts.ledgerPath);
    if (opts.resume && !audit.ledgerExists) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-001',
        `Refusing proxy resume: ledger ${audit.ledgerPath} does not exist ($0.00 spent).`,
      );
    }
    const existingRun = audit.ledgerExists
      ? ledgerStatus({ ledgerPath: audit.ledgerPath, runId: opts.runId }).run
      : null;
    if (opts.resume && !existingRun) {
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-001',
        `Refusing proxy resume: run_id ${opts.runId} not found in ${audit.ledgerPath} ($0.00 spent).`,
      );
    }

    let isTransitioningStage = false;
    let effectiveLeaseUsd = opts.stageCapUsd;
    if (existingRun) {
      effectiveLeaseUsd = existingRun.budget_usd;
      if (effectiveLeaseUsd > opts.stageCapUsd + 1e-9) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Refusing proxy start: existing lease budget ($${effectiveLeaseUsd.toFixed(2)}) exceeds stage cap ($${opts.stageCapUsd.toFixed(2)}).`,
        );
      }
      if (audit.recordedProgramCapUsd + audit.preflightCommittedUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Refusing proxy start: main cap ($${audit.recordedProgramCapUsd.toFixed(2)}) + preflight ($${audit.preflightCommittedUsd.toFixed(4)}) > $${HARD_CUMULATIVE_CAP_USD.toFixed(2)} hard cap.`,
        );
      }
    } else {
      if (audit.ledgerExists) isTransitioningStage = true;
      const remainingForMain = Number(
        Math.max(0, HARD_CUMULATIVE_CAP_USD - audit.recordedProgramCapUsd - audit.preflightCommittedUsd).toFixed(6),
      );
      effectiveLeaseUsd = Number(Math.min(opts.stageCapUsd, remainingForMain).toFixed(6));
      if (effectiveLeaseUsd <= 0) {
        throw new RunnerError(
          'HE-XHANDOFF-BUDGET-002',
          `Refusing proxy start: remaining cumulative budget after preflight ($${audit.preflightCommittedUsd.toFixed(4)}) and prior cap ($${audit.recordedProgramCapUsd.toFixed(2)}) is $0.00.`,
        );
      }
    }

    const argv = [
      '--listen',
      opts.listen ?? '127.0.0.1:0',
      '--budget-ledger',
      opts.ledgerPath,
      '--run-id',
      opts.runId,
      '--lease-usd',
      String(effectiveLeaseUsd),
      '--allow-models',
      opts.allowModels.join(','),
      '--refuse-hosted-tools',
    ];
    if (opts.resume) argv.push('--require-existing-ledger');
    if (isTransitioningStage && !opts.resume) argv.push('--new-run');
    if (opts.usageLog) argv.push('--usage-log', opts.usageLog);
    const parsed = parseProxyArgs(argv);
    let proxy: MeteringProxy;
    try {
      proxy = startLeaseProxy(parsed, opts.env ?? process.env);
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        const code = opts.resume ? 'HE-XHANDOFF-BUDGET-001' : 'HE-XHANDOFF-BUDGET-002';
        throw new RunnerError(code, `${err.message} ($0.00 spent)`);
      }
      throw err;
    }
    const after = inspectCumulativeBudgetState(opts.ledgerPath);
    if (after.recordedProgramCapUsd + after.preflightCommittedUsd > HARD_CUMULATIVE_CAP_USD + 1e-9) {
      proxy.stop();
      throw new RunnerError(
        'HE-XHANDOFF-BUDGET-002',
        `Refusing proxy start: post-open combined cap ($${after.recordedProgramCapUsd.toFixed(2)} + preflight $${after.preflightCommittedUsd.toFixed(4)}) > $${HARD_CUMULATIVE_CAP_USD.toFixed(2)} hard cap.`,
      );
    }
    return proxy;
  });
}

export interface BudgetGateNegativeFixtureResult {
  id: string;
  passed: boolean;
  expected_code: string;
  actual_code: string | null;
  spent_usd: number;
  detail: string;
}

/**
 * $0.00 keyless negative fixtures proving the hard $50.00 cumulative budget gate fails closed
 * with $0.00 external API spend across over-cap reservations, restart lock, missing Gate-0 receipt,
 * and live MeteringProxy over-cap refusal before upstream fetch.
 */
export async function runBudgetGateNegativeFixtures(scratchDir: string, validGate0ReceiptPath: string): Promise<{
  passed: boolean;
  external_api_spend_usd: 0;
  fixtures: BudgetGateNegativeFixtureResult[];
}> {
  const fixtures: BudgetGateNegativeFixtureResult[] = [];

  const captureError = (fn: () => void): { code: string | null; message: string } => {
    try {
      fn();
      return { code: null, message: 'unexpectedly succeeded' };
    } catch (err) {
      if (err instanceof RunnerError) return { code: err.code, message: err.message };
      if (err instanceof BudgetExceededError) return { code: 'BudgetExceededError', message: err.message };
      return { code: 'Error', message: (err as Error).message };
    }
  };

  // Fixture 1: Missing Gate-0 receipt -> HE-XHANDOFF-GATE0-001, $0 spent
  {
    const ledgerPath = join(scratchDir, 'fix1-missing-gate0.sqlite');
    const r = captureError(() =>
      openXhandoffBudgetGate({
        slice: 'gate1-4cell',
        ledgerPath,
        runId: 'xh-fix1',
        stageCapUsd: 10,
        worstCaseReservationUsd: 2.5,
        resume: false,
        gate0ReceiptPath: join(scratchDir, 'does-not-exist.json'),
      }),
    );
    const passed = r.code === 'HE-XHANDOFF-GATE0-001' && !existsSync(ledgerPath);
    fixtures.push({
      id: 'missing_gate0_receipt',
      passed,
      expected_code: 'HE-XHANDOFF-GATE0-001',
      actual_code: r.code,
      spent_usd: 0,
      detail: r.message,
    });
  }

  // Fixture 2: Over-cap $50.01 stage cap -> HE-XHANDOFF-BUDGET-002, $0 spent
  {
    const ledgerPath = join(scratchDir, 'fix2-over-50.sqlite');
    const r = captureError(() =>
      openXhandoffBudgetGate({
        slice: 'gate2-16cell',
        ledgerPath,
        runId: 'xh-fix2',
        stageCapUsd: 50.01,
        worstCaseReservationUsd: 50.01,
        resume: false,
        gate0ReceiptPath: validGate0ReceiptPath,
      }),
    );
    const passed = r.code === 'HE-XHANDOFF-BUDGET-002' && !existsSync(ledgerPath);
    fixtures.push({
      id: 'over_50_hard_cap',
      passed,
      expected_code: 'HE-XHANDOFF-BUDGET-002',
      actual_code: r.code,
      spent_usd: 0,
      detail: r.message,
    });
  }

  // Fixture 3: Gate 1 stage cap > $10.00 -> HE-XHANDOFF-BUDGET-002, $0 spent
  {
    const ledgerPath = join(scratchDir, 'fix3-gate1-over-10.sqlite');
    const r = captureError(() =>
      openXhandoffBudgetGate({
        slice: 'gate1-4cell',
        ledgerPath,
        runId: 'xh-fix3',
        stageCapUsd: 10.01,
        worstCaseReservationUsd: 5.0,
        resume: false,
        gate0ReceiptPath: validGate0ReceiptPath,
      }),
    );
    const passed = r.code === 'HE-XHANDOFF-BUDGET-002' && !existsSync(ledgerPath);
    fixtures.push({
      id: 'gate1_over_10_stage_cap',
      passed,
      expected_code: 'HE-XHANDOFF-BUDGET-002',
      actual_code: r.code,
      spent_usd: 0,
      detail: r.message,
    });
  }

  // Fixture 4: Restart with missing ledger (resume: true) -> HE-XHANDOFF-BUDGET-001, zero file created
  {
    const ledgerPath = join(scratchDir, 'fix4-missing-restart.sqlite');
    const r = captureError(() =>
      openXhandoffBudgetGate({
        slice: 'gate1-4cell',
        ledgerPath,
        runId: 'xh-fix4',
        stageCapUsd: 10,
        worstCaseReservationUsd: 2.0,
        resume: true,
        gate0ReceiptPath: validGate0ReceiptPath,
      }),
    );
    const passed = r.code === 'HE-XHANDOFF-BUDGET-001' && !existsSync(ledgerPath);
    fixtures.push({
      id: 'restart_missing_ledger_refused',
      passed,
      expected_code: 'HE-XHANDOFF-BUDGET-001',
      actual_code: r.code,
      spent_usd: 0,
      detail: r.message,
    });
  }

  // Fixture 5: Cumulative settled + unresolved + preflights + worstCase > $50.00 -> HE-XHANDOFF-BUDGET-002
  {
    const dir = join(scratchDir, 'fix5-cumulative');
    const mainLedger = join(dir, 'xhandoff.sqlite');
    const preflightLedger = resolveSiblingPreflightLedgerPath(mainLedger);
    const mainRun = BudgetRun.openLease({ runId: 'xh-g1', leaseUsd: 45, ledgerPath: mainLedger, runner: 'metering-proxy' });
    const r1 = mainRun.reserve(40, 'simulated-settled');
    mainRun.settle(r1, { usd: 40, input_tokens: 1000, output_tokens: 100 });
    mainRun.reserve(2, 'simulated-unresolved-inflight');
    const pfRun = BudgetRun.openLease({ runId: 'xh-pf', leaseUsd: 5, ledgerPath: preflightLedger, runner: 'metering-proxy' });
    const rp = pfRun.reserve(5, 'simulated-preflight');
    pfRun.settle(rp, { usd: 5, input_tokens: 500, output_tokens: 50 });

    // Total committed across main ($42) + preflight ($5) = $47.00; reserving $3.01 would reach $50.01 > $50.00
    const r = captureError(() => reserveWorstCaseBeforeCall(mainRun, 3.01, 'over-cap-next-call'));
    const verify = verifyLedger(mainLedger);
    const passed = r.code === 'HE-XHANDOFF-BUDGET-002' && verify.ok;
    fixtures.push({
      id: 'cumulative_settled_unresolved_preflights_over_50',
      passed,
      expected_code: 'HE-XHANDOFF-BUDGET-002',
      actual_code: r.code,
      spent_usd: 0,
      detail: r.message,
    });
  }

  // Fixture 6: Live MeteringProxy + BudgetRun rejects over-cap request BEFORE any upstream fetch ($0 spent, 0 upstream calls)
  {
    const ledgerPath = join(scratchDir, 'fix6-proxy-refuse.sqlite');
    const lease = BudgetRun.openLease({ runId: 'xh-proxy-neg', leaseUsd: 0.0001, ledgerPath, runner: 'metering-proxy' });
    let upstreamCalls = 0;
    const mockFetch = (async () => {
      upstreamCalls += 1;
      return new Response(JSON.stringify({ error: 'should never be called' }), { status: 500 });
    }) as unknown as typeof fetch;

    const { MeteringProxy } = await import('../proxy/metering-proxy.ts');
    const proxy = new MeteringProxy({
      hostname: '127.0.0.1',
      port: 0,
      fetchImpl: mockFetch,
      policy: {
        lease,
        env: { ANTHROPIC_API_KEY: 'synthetic-zero-spend-local-stub' },
        allowModels: ['anthropic:claude-opus-5-5'],
        usageLog: join(scratchDir, 'fix6-usage.ndjson'),
        refuseHostedTools: true,
      },
    });
    proxy.start();
    try {
      const slotToken = 'trial-token:xh-neg.deadbeef';
      proxy.bind('s1', 'trial-token:xh-neg', slotToken, ['anthropic:claude-opus-5-5']);
      const resp = await fetch(`http://127.0.0.1:${proxy.port}/s1/anthropic/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': slotToken,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-opus-5-5',
          max_tokens: 4096,
          messages: [{ role: 'user', content: 'Over-cap negative control test.' }],
        }),
      });
      const text = await resp.text();
      const st = ledgerStatus({ ledgerPath });
      const passed =
        resp.status === 402 &&
        upstreamCalls === 0 &&
        st.totals.committed_usd === 0 &&
        /over its|cap|budget/i.test(text);
      fixtures.push({
        id: 'metering_proxy_refuses_before_upstream_fetch',
        passed,
        expected_code: 'HTTP_402_ZERO_UPSTREAM_CALLS',
        actual_code: `HTTP_${resp.status}_UPSTREAM_${upstreamCalls}`,
        spent_usd: 0,
        detail: text.slice(0, 180),
      });
    } finally {
      proxy.stop();
    }
  }

  closeLedgers();
  return {
    passed: fixtures.every((f) => f.passed),
    external_api_spend_usd: 0,
    fixtures,
  };
}
