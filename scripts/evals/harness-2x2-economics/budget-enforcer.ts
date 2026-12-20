/**
 * Frozen budget enforcer, hard PAID_RUNS_HELD lock, and restart-safe SQLite
 * spending ledger for the 2x2 harness economics evaluation.
 *
 * Reuses runner/ledger/budget-ledger.ts (BudgetRun, BudgetExceededError,
 * ledgerStatus, verifyLedger, closeLedgers) directly so spending authority is
 * persisted in WAL synchronous=FULL SQLite and cannot be reset by restarts.
 *
 * Core accounting invariant (checked before every reservation and on resume):
 *   settled + unresolved + preflight + next_reservation <= cap
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { RunnerError } from '../../../runner/errors.ts';
import {
  BudgetExceededError,
  BudgetRun,
  closeLedgers,
  ledgerStatus,
  verifyLedger,
} from '../../../runner/ledger/budget-ledger.ts';
import {
  PAID_RUNS_HELD,
  type FrozenCaseBudget,
  type FrozenCellBudget,
  type GradedTrialRecord,
  type RawTrialArtifact,
} from './types.ts';

const FLOAT_EPS = 1e-9;

export interface LiveDispatchAttempt {
  mode: 'live' | 'offline';
  provider?: string;
  model_id?: string;
  /** Caller-supplied override attempts are refused while PAID_RUNS_HELD === true. */
  allow_live?: boolean;
  authorization_token?: string;
}

/**
 * Hard code-level paid-run lock (NC-4).
 *
 * Refuses ANY attempt to dispatch a live provider API call or cloud VM while
 * PAID_RUNS_HELD === true, regardless of caller flags or environment state.
 */
export function assertLiveDispatchAllowed(attempt: LiveDispatchAttempt): void {
  if (attempt.mode === 'offline') {
    return;
  }
  if (PAID_RUNS_HELD) {
    throw new RunnerError(
      'HE-ECON2X2-HELD-001',
      `Live paid execution refused: PAID_RUNS_HELD=true lock is active (attempted provider=${attempt.provider ?? 'unknown'}, model=${attempt.model_id ?? 'unknown'}). All paid runs remain strictly held until explicit authorization unlocks the code lock.`,
    );
  }
  if (!attempt.authorization_token || attempt.authorization_token.trim().length < 16) {
    throw new RunnerError(
      'HE-ECON2X2-HELD-001',
      'Live paid execution refused: missing valid authorization token.',
    );
  }
}

export interface BudgetLockRecord {
  schema: 'harness-2x2-budget-lock/1';
  run_id: string;
  ledger_path: string;
  preflight_ledger_path: string | null;
  cap_list_usd: number;
  cap_charged_usd: number;
  charged_settled_usd: number;
  charged_unresolved: Record<string, number>;
  created_at: string;
}

export interface BudgetAuditSnapshot {
  run_id: string;
  ledger_path: string;
  cap_list_usd: number;
  settled_list_usd: number;
  unresolved_list_usd: number;
  preflight_list_usd: number;
  committed_total_list_usd: number;
  remaining_list_usd: number;
  cap_charged_usd: number;
  settled_charged_usd: number;
  unresolved_charged_usd: number;
  committed_total_charged_usd: number;
  remaining_charged_usd: number;
  ledger_verified_ok: boolean;
}

export interface OpenBudgetEnforcerOptions {
  /** Directory holding the run's durable lock file (run-budget-lock.json). */
  runDir: string;
  /** Path to SQLite budget ledger (reuses runner/ledger/budget-ledger.ts). */
  ledgerPath: string;
  /** Optional sibling SQLite preflight ledger whose committed spend counts against cap. */
  preflightLedgerPath?: string | null;
  runId: string;
  capListUsd: number;
  capChargedUsd: number;
  /**
   * When true, resumes an existing run fail-closed: refuses missing ledger,
   * missing lock file, mismatched ledger/runId, or cap changes.
   * When false, refuses to start over an existing run directory (prevents
   * restart-spend-reset attacks).
   */
  resume: boolean;
}

function lockFilePath(runDir: string): string {
  return resolve(runDir, 'run-budget-lock.json');
}

function writeLockAtomic(path: string, record: BudgetLockRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  renameSync(tmp, path);
}

function readPreflightCommittedUsd(preflightLedgerPath: string | null, requireExists = false): number {
  if (!preflightLedgerPath) return 0;
  if (!existsSync(preflightLedgerPath)) {
    if (requireExists) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-001',
        `Restart refused: bound preflight ledger missing at ${preflightLedgerPath}; deleting a preflight ledger cannot erase prior spend.`,
      );
    }
    return 0;
  }
  const st = ledgerStatus({ ledgerPath: preflightLedgerPath });
  return st.totals.committed_usd;
}

/**
 * Restart-safe budget enforcer backed by runner/ledger/budget-ledger.ts SQLite WAL.
 *
 * Guarantees that restarting a process or worker can NEVER recreate spending
 * authority, drop unresolved reservations, ignore preflight spend, or raise caps.
 */
export class RestartSafeBudgetEnforcer {
  private readonly budgetRun: BudgetRun;
  private readonly lockPath: string;
  private lockRecord: BudgetLockRecord;

  private constructor(budgetRun: BudgetRun, lockPath: string, lockRecord: BudgetLockRecord) {
    this.budgetRun = budgetRun;
    this.lockPath = lockPath;
    this.lockRecord = lockRecord;
  }

  static open(opts: OpenBudgetEnforcerOptions): RestartSafeBudgetEnforcer {
    if (!Number.isFinite(opts.capListUsd) || opts.capListUsd <= 0) {
      throw new RunnerError('HE-ECON2X2-BUDGET-001', 'capListUsd must be a positive finite number.');
    }
    if (!Number.isFinite(opts.capChargedUsd) || opts.capChargedUsd < 0) {
      throw new RunnerError('HE-ECON2X2-BUDGET-001', 'capChargedUsd must be a non-negative finite number.');
    }

    const absLedger = resolve(opts.ledgerPath);
    const absPreflight = opts.preflightLedgerPath ? resolve(opts.preflightLedgerPath) : null;
    const lPath = lockFilePath(opts.runDir);
    const lockExists = existsSync(lPath);
    const ledgerExists = existsSync(absLedger);

    if (opts.resume) {
      if (!lockExists) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: missing budget lock file at ${lPath}. A restart cannot create fresh spending authority.`,
        );
      }
      if (!ledgerExists) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: existing SQLite ledger missing at ${absLedger}. A restart cannot recreate a fresh ledger.`,
        );
      }
      const existing = JSON.parse(readFileSync(lPath, 'utf8')) as BudgetLockRecord;
      if (existing.run_id !== opts.runId) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: run_id mismatch (recorded '${existing.run_id}', requested '${opts.runId}').`,
        );
      }
      if (resolve(existing.ledger_path) !== absLedger) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: ledger path swap blocked (recorded '${existing.ledger_path}', requested '${absLedger}').`,
        );
      }
      if (
        Math.abs(existing.cap_list_usd - opts.capListUsd) > FLOAT_EPS ||
        Math.abs(existing.cap_charged_usd - opts.capChargedUsd) > FLOAT_EPS
      ) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: cap mutation blocked (recorded list=$${existing.cap_list_usd}/charged=$${existing.cap_charged_usd}, requested list=$${opts.capListUsd}/charged=$${opts.capChargedUsd}).`,
        );
      }

      if (
        opts.preflightLedgerPath !== undefined &&
        (opts.preflightLedgerPath ? resolve(opts.preflightLedgerPath) : null) !== existing.preflight_ledger_path
      ) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart refused: preflight ledger mismatch (recorded '${String(existing.preflight_ledger_path)}', requested '${String(opts.preflightLedgerPath)}').`,
        );
      }
      const preflightUsd = readPreflightCommittedUsd(existing.preflight_ledger_path, existing.preflight_ledger_path !== null);
      const st = ledgerStatus({ ledgerPath: absLedger, runId: opts.runId });
      if (st.totals.committed_usd + preflightUsd > existing.cap_list_usd + FLOAT_EPS) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-002',
          `Restart refused: cumulative committed + preflight spend ($${(st.totals.committed_usd + preflightUsd).toFixed(4)}) already exceeds frozen cap $${existing.cap_list_usd.toFixed(4)}.`,
        );
      }

      let run: BudgetRun;
      try {
        run = BudgetRun.openLease({
          runId: opts.runId,
          leaseUsd: existing.cap_list_usd,
          ledgerPath: absLedger,
          requireExisting: true,
          newRun: false,
          allowGrow: false,
        });
      } catch (err) {
        throw new RunnerError(
          'HE-ECON2X2-BUDGET-001',
          `Restart lease resume failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      return new RestartSafeBudgetEnforcer(run, lPath, existing);
    }

    // Fresh open: refuse if runDir already has a lock file (prevents spend reset on restart!)
    if (lockExists) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-001',
        `Refusing fresh budget open in '${opts.runDir}': existing lock at ${lPath} proves a prior run exists. Pass resume=true against the original ledger; restarts cannot reset spend.`,
      );
    }
    if (ledgerExists) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-001',
        `Refusing fresh budget open over existing ledger '${absLedger}'. Pass resume=true to continue against cumulative spend.`,
      );
    }

    const preflightUsd = readPreflightCommittedUsd(absPreflight);
    if (preflightUsd > opts.capListUsd + FLOAT_EPS) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-002',
        `Preflight spend $${preflightUsd.toFixed(4)} already exceeds frozen cap $${opts.capListUsd.toFixed(4)}.`,
      );
    }

    mkdirSync(dirname(absLedger), { recursive: true });
    const run = BudgetRun.openLease({
      runId: opts.runId,
      leaseUsd: opts.capListUsd,
      ledgerPath: absLedger,
      requireExisting: false,
      newRun: false,
      allowGrow: false,
    });

    const lock: BudgetLockRecord = {
      schema: 'harness-2x2-budget-lock/1',
      run_id: opts.runId,
      ledger_path: absLedger,
      preflight_ledger_path: absPreflight,
      cap_list_usd: opts.capListUsd,
      cap_charged_usd: opts.capChargedUsd,
      charged_settled_usd: 0,
      charged_unresolved: {},
      created_at: new Date().toISOString(),
    };
    writeLockAtomic(lPath, lock);
    return new RestartSafeBudgetEnforcer(run, lPath, lock);
  }

  /**
   * Reserves worst-case list_usd and charged_usd before a call.
   * Enforces settled + unresolved + preflight + next_reservation <= cap.
   */
  reserveBeforeCall(opts: {
    description: string;
    worstCaseListUsd: number;
    worstCaseChargedUsd: number;
  }): string {
    if (!Number.isFinite(opts.worstCaseListUsd) || opts.worstCaseListUsd < 0) {
      throw new RunnerError('HE-ECON2X2-BUDGET-002', 'worstCaseListUsd must be finite and >= 0.');
    }
    if (!Number.isFinite(opts.worstCaseChargedUsd) || opts.worstCaseChargedUsd < 0) {
      throw new RunnerError('HE-ECON2X2-BUDGET-002', 'worstCaseChargedUsd must be finite and >= 0.');
    }

    const snap = this.snapshot();
    if (snap.committed_total_list_usd + opts.worstCaseListUsd > snap.cap_list_usd + FLOAT_EPS) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-002',
        `Hard halt (list_usd cap): settled($${snap.settled_list_usd.toFixed(4)}) + unresolved($${snap.unresolved_list_usd.toFixed(4)}) + preflight($${snap.preflight_list_usd.toFixed(4)}) + next($${opts.worstCaseListUsd.toFixed(4)}) = $${(snap.committed_total_list_usd + opts.worstCaseListUsd).toFixed(4)} > cap $${snap.cap_list_usd.toFixed(4)}.`,
      );
    }
    if (snap.committed_total_charged_usd + opts.worstCaseChargedUsd > snap.cap_charged_usd + FLOAT_EPS) {
      throw new RunnerError(
        'HE-ECON2X2-BUDGET-002',
        `Hard halt (charged_usd cap): settled($${snap.settled_charged_usd.toFixed(4)}) + unresolved($${snap.unresolved_charged_usd.toFixed(4)}) + next($${opts.worstCaseChargedUsd.toFixed(4)}) = $${(snap.committed_total_charged_usd + opts.worstCaseChargedUsd).toFixed(4)} > cap $${snap.cap_charged_usd.toFixed(4)}.`,
      );
    }

    let reservationId: string;
    try {
      reservationId = this.budgetRun.reserve(opts.worstCaseListUsd, opts.description);
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        throw new RunnerError('HE-ECON2X2-BUDGET-002', `Hard halt (SQLite ledger): ${err.message}`);
      }
      throw err;
    }

    this.lockRecord = {
      ...this.lockRecord,
      charged_unresolved: {
        ...this.lockRecord.charged_unresolved,
        [reservationId]: opts.worstCaseChargedUsd,
      },
    };
    writeLockAtomic(this.lockPath, this.lockRecord);
    return reservationId;
  }

  /**
   * Settles a reservation to actual metered list_usd & charged_usd.
   * Passing actual === null charges the worst-case reservation (never undercounts).
   */
  settleCall(
    reservationId: string,
    actual: { listUsd: number; chargedUsd: number; inputTokens?: number; outputTokens?: number } | null,
  ): void {
    const reservedCharged = this.lockRecord.charged_unresolved[reservationId];
    if (reservedCharged === undefined) {
      throw new RunnerError('HE-ECON2X2-BUDGET-001', `Unknown or already-settled reservation '${reservationId}'.`);
    }

    this.budgetRun.settle(
      reservationId,
      actual
        ? {
            usd: actual.listUsd,
            input_tokens: actual.inputTokens ?? null,
            output_tokens: actual.outputTokens ?? null,
          }
        : null,
    );

    const nextUnresolved = { ...this.lockRecord.charged_unresolved };
    delete nextUnresolved[reservationId];
    const settledChargedDelta = actual ? actual.chargedUsd : reservedCharged;

    this.lockRecord = {
      ...this.lockRecord,
      charged_settled_usd: this.lockRecord.charged_settled_usd + settledChargedDelta,
      charged_unresolved: nextUnresolved,
    };
    writeLockAtomic(this.lockPath, this.lockRecord);
  }

  snapshot(): BudgetAuditSnapshot {
    const state = this.budgetRun.leaseState();
    const preflightListUsd = readPreflightCommittedUsd(this.lockRecord.preflight_ledger_path, this.lockRecord.preflight_ledger_path !== null);
    const committedList = state.settled_usd + state.inflight_reserved_usd + preflightListUsd;
    const unresolvedCharged = Object.values(this.lockRecord.charged_unresolved).reduce((s, v) => s + v, 0);
    const committedCharged = this.lockRecord.charged_settled_usd + unresolvedCharged;
    const verify = verifyLedger(this.lockRecord.ledger_path);

    return {
      run_id: this.lockRecord.run_id,
      ledger_path: this.lockRecord.ledger_path,
      cap_list_usd: this.lockRecord.cap_list_usd,
      settled_list_usd: state.settled_usd,
      unresolved_list_usd: state.inflight_reserved_usd,
      preflight_list_usd: preflightListUsd,
      committed_total_list_usd: committedList,
      remaining_list_usd: Math.max(0, this.lockRecord.cap_list_usd - committedList),
      cap_charged_usd: this.lockRecord.cap_charged_usd,
      settled_charged_usd: this.lockRecord.charged_settled_usd,
      unresolved_charged_usd: unresolvedCharged,
      committed_total_charged_usd: committedCharged,
      remaining_charged_usd: Math.max(0, this.lockRecord.cap_charged_usd - committedCharged),
      ledger_verified_ok: verify.ok,
    };
  }

  close(finish = false): void {
    this.budgetRun.close({ finish });
    closeLedgers();
  }
}

/**
 * Offline audit verifying a single trial stayed within its frozen per-case budget.
 */
export function auditTrialBudgetBounds(
  trial: Pick<RawTrialArtifact, 'trial_id' | 'spend' | 'wall_s' | 'retries'>,
  cap: FrozenCaseBudget,
): string[] {
  const violations: string[] = [];
  if (trial.spend.total_list_usd > cap.max_list_usd + FLOAT_EPS) {
    violations.push(
      `trial ${trial.trial_id}: total_list_usd $${trial.spend.total_list_usd.toFixed(4)} > cap $${cap.max_list_usd.toFixed(4)}`,
    );
  }
  if (trial.spend.total_charged_usd > cap.max_charged_usd + FLOAT_EPS) {
    violations.push(
      `trial ${trial.trial_id}: total_charged_usd $${trial.spend.total_charged_usd.toFixed(4)} > cap $${cap.max_charged_usd.toFixed(4)}`,
    );
  }
  if (trial.spend.input_tokens > cap.max_input_tokens) {
    violations.push(
      `trial ${trial.trial_id}: input_tokens ${trial.spend.input_tokens} > cap ${cap.max_input_tokens}`,
    );
  }
  if (trial.spend.output_tokens > cap.max_output_tokens) {
    violations.push(
      `trial ${trial.trial_id}: output_tokens ${trial.spend.output_tokens} > cap ${cap.max_output_tokens}`,
    );
  }
  if (trial.spend.total_tokens > cap.max_total_tokens) {
    violations.push(
      `trial ${trial.trial_id}: total_tokens ${trial.spend.total_tokens} > cap ${cap.max_total_tokens}`,
    );
  }
  if (trial.wall_s > cap.max_wall_s + FLOAT_EPS) {
    violations.push(
      `trial ${trial.trial_id}: wall_s ${trial.wall_s} > cap ${cap.max_wall_s}`,
    );
  }
  if (trial.retries.total > cap.max_retries) {
    violations.push(
      `trial ${trial.trial_id}: retries ${trial.retries.total} > cap ${cap.max_retries}`,
    );
  }
  return violations;
}

/**
 * Offline audit verifying all trials in a cell stay within the frozen cell cap.
 */
export function auditCellBudgetBounds(
  cellId: string,
  trials: readonly GradedTrialRecord[],
  cap: FrozenCellBudget,
): string[] {
  const violations: string[] = [];
  const totalList = trials.reduce((s, t) => s + t.spend.total_list_usd, 0);
  const totalCharged = trials.reduce((s, t) => s + t.spend.total_charged_usd, 0);
  const totalTokens = trials.reduce((s, t) => s + t.spend.total_tokens, 0);
  const totalWall = trials.reduce((s, t) => s + t.wall_s, 0);

  if (totalList > cap.max_cell_list_usd + FLOAT_EPS) {
    violations.push(
      `cell ${cellId}: cell list_usd $${totalList.toFixed(4)} > cap $${cap.max_cell_list_usd.toFixed(4)}`,
    );
  }
  if (totalCharged > cap.max_cell_charged_usd + FLOAT_EPS) {
    violations.push(
      `cell ${cellId}: cell charged_usd $${totalCharged.toFixed(4)} > cap $${cap.max_cell_charged_usd.toFixed(4)}`,
    );
  }
  if (totalTokens > cap.max_cell_tokens) {
    violations.push(`cell ${cellId}: cell total_tokens ${totalTokens} > cap ${cap.max_cell_tokens}`);
  }
  if (totalWall > cap.max_cell_wall_s + FLOAT_EPS) {
    violations.push(`cell ${cellId}: cell wall_s ${totalWall.toFixed(2)} > cap ${cap.max_cell_wall_s}`);
  }
  return violations;
}
