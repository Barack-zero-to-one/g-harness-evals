/**
 * W1 — Sequential multi-cell Stage-1 execution driver, persistent SQLite WAL
 * atomic reservation ledger, upfront --prep-infra-usd debit, single-use CELL-1
 * calibration latch, fail-closed paid lock, and 4 atomic milestone receipts.
 *
 * Paid calls remain strictly locked at rest (STAGE1_PAID_CALLS_LOCKED = true,
 * STAGE0_PAID_CALLS_LOCKED = true). Offline loopback dry-runs are strictly bound
 * to 127.0.0.1 and unconditionally restore runtime paid_calls_locked = true in finally.
 */

import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  classifyAuthenticatedProviderPolicyRefusal,
  computeAnthropicRequestUpperBound,
  computeOpenAiResponsesRequestUpperBound,
  lookupStrictModelPrice,
  parseAnthropicResponseUsage,
  parseOpenAiResponsesUsage,
  roundMicroUsd,
  type AuthenticatedPolicyRefusalProvider,
  type AuthenticatedPolicyRefusalSource,
  type RecoverStage0PolicyRefusalResult,
} from '../stage0-cost-guard/index.ts';
import {
  PINNED_FULL_GSTACK_MANIFEST_SHA256,
  computeFullMountManifest,
  verifyMountIsReadOnly,
} from './full-gstack-mount.ts';
import {
  STAGE1_PAID_CALLS_LOCKED,
  STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
  STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
} from './types.ts';
import {
  assertW2ArmMountSymmetry,
  buildArmW2MountSpec,
  type W2ArmMountSpec,
} from './w2-deps-mount.ts';

const FLOAT_EPS = 1e-9;

export const STAGE1_CELL1_ALL_IN_SUBLIMIT_USD = 180.0 as const;
export const STAGE1_FULL_ALL_IN_CEILING_USD = 1050.0 as const;
export const STAGE1_DEFAULT_PREP_INFRA_USD = 1.44 as const;
export const STAGE1_SATURATION_STRICT_SOLVE_THRESHOLD = 11 as const;
export const STAGE1_MAX_TURNS_PER_CASE = 60 as const;
export const STAGE1_DEFAULT_MAX_RETRIES_PER_CASE = 1 as const;

export type Stage1CellId = 'CELL-1' | 'CELL-2' | 'CELL-3' | 'CELL-4';
export type Stage1CalibrationLatch = 'STOP_SATURATED' | 'CLEARED_FOR_CELLS_2_TO_4';

export interface Stage1CellScheduleSpec {
  cell_id: Stage1CellId;
  model_id: 'anthropic:claude-opus-5-5' | 'openai:gpt-6.3-astra';
  provider: 'anthropic' | 'openai';
  model_name: 'claude-opus-5-5' | 'gpt-6.3-astra';
  arm: 'minimal_unaided' | 'shipped_gstack';
  per_case_cap_usd: number;
  preflight_cap_usd: number;
  cooldown_before_cell_seconds: number;
  pi_flags: readonly string[];
  requires_gstack_mount: boolean;
  requires_openai_store_false: boolean;
  blind_defects_count: 14;
  clean_controls_count: 4;
  total_sessions: 19;
}

export const STAGE1_CELL_SCHEDULE: readonly Stage1CellScheduleSpec[] = [
  {
    cell_id: 'CELL-1',
    model_id: 'anthropic:claude-opus-5-5',
    provider: 'anthropic',
    model_name: 'claude-opus-5-5',
    arm: 'minimal_unaided',
    per_case_cap_usd: 9.0,
    preflight_cap_usd: 0.1,
    cooldown_before_cell_seconds: 0,
    pi_flags: ['--no-context-files', '--no-skills'],
    requires_gstack_mount: false,
    requires_openai_store_false: false,
    blind_defects_count: 14,
    clean_controls_count: 4,
    total_sessions: 19,
  },
  {
    cell_id: 'CELL-2',
    model_id: 'anthropic:claude-opus-5-5',
    provider: 'anthropic',
    model_name: 'claude-opus-5-5',
    arm: 'shipped_gstack',
    per_case_cap_usd: 9.0,
    preflight_cap_usd: 0.1,
    cooldown_before_cell_seconds: 310,
    pi_flags: ['--no-context-files'],
    requires_gstack_mount: true,
    requires_openai_store_false: false,
    blind_defects_count: 14,
    clean_controls_count: 4,
    total_sessions: 19,
  },
  {
    cell_id: 'CELL-3',
    model_id: 'openai:gpt-6.3-astra',
    provider: 'openai',
    model_name: 'gpt-6.3-astra',
    arm: 'minimal_unaided',
    per_case_cap_usd: 18.0,
    preflight_cap_usd: 0.2,
    cooldown_before_cell_seconds: 0,
    pi_flags: ['--no-context-files', '--no-skills'],
    requires_gstack_mount: false,
    requires_openai_store_false: true,
    blind_defects_count: 14,
    clean_controls_count: 4,
    total_sessions: 19,
  },
  {
    cell_id: 'CELL-4',
    model_id: 'openai:gpt-6.3-astra',
    provider: 'openai',
    model_name: 'gpt-6.3-astra',
    arm: 'shipped_gstack',
    per_case_cap_usd: 18.0,
    preflight_cap_usd: 0.2,
    cooldown_before_cell_seconds: 1860,
    pi_flags: ['--no-context-files'],
    requires_gstack_mount: true,
    requires_openai_store_false: true,
    blind_defects_count: 14,
    clean_controls_count: 4,
    total_sessions: 19,
  },
] as const;

export function getCellSchedule(cellId: Stage1CellId): Stage1CellScheduleSpec {
  const found = STAGE1_CELL_SCHEDULE.find((c) => c.cell_id === cellId);
  if (!found) {
    throw new Stage0IntegrityError('HE-STAGE1-CELL-INVALID', `Unknown cell_id: ${String(cellId)}`);
  }
  return found;
}

export interface Milestone1LaunchIdentity {
  milestone: 'milestone-1-launch-identity';
  run_id: string;
  head_sha: string;
  gym_v1_3_manifest_sha256: string;
  prereg_v2_0_manifest_sha256: string;
  gstack_mount_manifest_sha256: string;
  prep_infra_usd: number;
  net_cell1_exec_cap_usd: number;
  net_full_exec_cap_usd: number;
  w2_deps_mount_manifest_sha256: string;
  stage1_paid_calls_locked: boolean;
  timestamp_utc: string;
}

export interface Milestone2FirstReservation {
  milestone: 'milestone-2-first-reservation';
  run_id: string;
  reservation_id: string;
  cell_id: Stage1CellId;
  case_id: string;
  reserved_usd: number;
  remaining_cell1_sublimit_usd: number;
  remaining_full_ceiling_usd: number;
  timestamp_utc: string;
}

export interface Milestone3FirstCompletedSession {
  milestone: 'milestone-3-first-completed-session';
  run_id: string;
  cell_id: Stage1CellId;
  case_id: string;
  exit_code: number;
  settled_api_usd: number;
  cumulative_spend_usd: number;
  timestamp_utc: string;
}

export interface Milestone4Cell1Verdict {
  milestone: 'milestone-4-cell1-verdict';
  run_id: string;
  strict_completion_passed: number;
  strict_completion_total: 14;
  functional_correctness_passed: number;
  functional_correctness_total: 14;
  clean_controls_passed: number;
  clean_controls_total: 4;
  calibration_latch: Stage1CalibrationLatch;
  cumulative_spend_usd: number;
  remaining_full_ceiling_usd: number;
  timestamp_utc: string;
}

export interface Stage1LaunchLedgerConfig {
  runDir: string;
  runId: string;
  resume?: boolean;
  headSha: string;
  gymV13ManifestSha256: string;
  preregV20ManifestSha256: string;
  gstackMountManifestSha256: string;
  w2DepsMountManifestSha256: string;
  /** Finalized upfront Stage-1 prep infrastructure USD (defaults to 1.44). */
  prepInfraUsd?: number;
  /** Must be strictly 0 (any non-zero carryover refused fail-closed). */
  stage0CarryoverUsd?: number;
  /** Must be strictly 0 (no separate VM allowance outside the $180/$1,050 all-in caps). */
  separateVmAllowanceUsd?: number;
  /** Active execution VM runtime reserve held inside the all-in ceiling (defaults to 3.00 for Cell 1). */
  execVmReserveUsd?: number;
  /** Active restart reserve held inside the all-in ceiling (defaults to 4.50 for Cell 1). */
  restartReserveUsd?: number;
  /** Maximum retries per case (defaults to 1). */
  maxRetriesPerCase?: number;
  /** Explicit launch-time attestation for live mode (still blocked while STAGE1_PAID_CALLS_LOCKED=true). */
  launchAuthorizationToken?: string;
  /** Test-only loopback dry-run mode: strictly 127.0.0.1 only, never external APIs. */
  offlineLoopbackDryRun?: boolean;
}

export interface Stage1TerminatedCaseSnapshot {
  cell_id: Stage1CellId;
  case_id: string;
  termination_class: string;
  policy_code: string;
  reservation_id: string;
  conservative_refusal_charge_usd: number;
  reason: string;
  terminated_at_utc: string;
}

export interface Stage1PolicyRefusalEvent {
  event_type: 'POLICY_REFUSAL_CONSERVATIVE_CHARGE';
  event_id: string;
  run_id: string;
  cell_id: Stage1CellId;
  case_id: string;
  reservation_id: string;
  provider: AuthenticatedPolicyRefusalProvider;
  policy_code: string;
  source: string;
  termination_class: 'policy_abstention';
  conservative_refusal_charge_usd: number;
  settled_api_usd: number;
  cumulative_spend_usd: number;
  total_committed_usd: number;
  stopped: boolean;
  reason: string;
  timestamp_utc: string;
}

export interface Stage1PolicyRefusalOutcome {
  matched: true;
  provider: AuthenticatedPolicyRefusalProvider;
  policy_code: string;
  source: Exclude<AuthenticatedPolicyRefusalSource, 'persisted_stop_reason'>;
  termination_class: 'policy_abstention';
  conservative_refusal_charge_usd: number;
  reason: string;
  event: Stage1PolicyRefusalEvent;
}

export interface RecoverStage1PolicyRefusalOptions {
  ledgerPath: string;
  stage0LedgerPath?: string;
  stage0ReservationId?: string;
  evidencePath: string;
  caseId: string;
  reservationId: string;
  recoveryToken: string;
  actualExecVmUsd?: number;
  additionalPrepInfraUsd?: number;
}

export interface Stage1RecoveryAuditRecord {
  recovery_token: string;
  reservation_id: string;
  cell_id: Stage1CellId;
  case_id: string;
  original_stop_code: string;
  original_stop_reason: string;
  policy_code: string;
  conservative_refusal_charge_usd: number;
  prev_settled_exec_vm_usd: number;
  new_settled_exec_vm_usd: number;
  vm_true_up_delta_usd: number;
  prev_prep_infra_usd: number;
  new_prep_infra_usd: number;
  prep_delta_usd: number;
  evidence_path: string;
  evidence_sha256: string;
  stage0_ledger_path: string | null;
  recovered_at_utc: string;
}

export interface Stage1RecoveryConversionInvariant {
  reserved_in_flight_before_usd: number;
  reserved_in_flight_after_usd: number;
  reserved_in_flight_delta_usd: number;
  conservative_refusal_charge_before_usd: number;
  conservative_refusal_charge_after_usd: number;
  conservative_refusal_charge_delta_usd: number;
  settled_api_before_usd: number;
  settled_api_after_usd: number;
  settled_api_delta_usd: number;
  cumulative_spend_before_usd: number;
  cumulative_spend_after_usd: number;
  cumulative_spend_delta_usd: number;
  total_committed_before_usd: number;
  total_committed_after_usd: number;
  total_committed_delta_usd: number;
  vm_true_up_delta_usd: number;
  prep_delta_usd: number;
  net_conversion_committed_delta_usd: number;
  zero_double_count_verified: true;
}

export interface RecoverStage1PolicyRefusalResult {
  schema: 'stage1-policy-refusal-recovery-receipt/1';
  run_id: string;
  ledger_path: string;
  stage0_ledger_path: string | null;
  audit_record: Stage1RecoveryAuditRecord;
  conversion_invariant: Stage1RecoveryConversionInvariant;
  stage1_snapshot_before: Stage1BudgetSnapshot;
  stage1_snapshot_after: Stage1BudgetSnapshot;
  stage0_recovery: RecoverStage0PolicyRefusalResult | null;
  paid_calls_locked: boolean;
  stage1_code_lock_active: boolean;
  receipt_path: string;
}

export interface Stage1BudgetSnapshot {
  run_id: string;
  prep_infra_usd: number;
  cell1_all_in_sublimit_usd: number;
  full_all_in_ceiling_usd: number;
  net_cell1_exec_cap_usd: number;
  net_full_exec_cap_usd: number;
  stage0_carryover_usd: number;
  settled_api_usd: number;
  conservative_refusal_charge_usd: number;
  settled_exec_vm_usd: number;
  reserved_in_flight_usd: number;
  exec_vm_reserve_usd: number;
  restart_reserve_usd: number;
  cumulative_spend_usd: number;
  total_committed_usd: number;
  remaining_cell1_sublimit_usd: number;
  remaining_full_ceiling_usd: number;
  paid_calls_locked: boolean;
  calibration_latch: Stage1CalibrationLatch | null;
  stopped: boolean;
  stop_code: string | null;
  stop_reason: string | null;
  cell_statuses: Record<Stage1CellId, string>;
  terminated_cases: Stage1TerminatedCaseSnapshot[];
}

export interface Stage1ReserveRequest {
  cellId: Stage1CellId;
  caseId: string;
  isPreflight?: boolean;
  modelId: string;
  requestBodyJson: string;
  attemptIndex?: number;
  maxOutputTokens?: number;
  wallTimeoutSeconds?: number;
  turnCount?: number;
}

export interface Stage1ReserveReceipt {
  reservation_id: string;
  cell_id: Stage1CellId;
  case_id: string;
  model_id: string;
  reserved_usd: number;
  remaining_cell1_sublimit_usd: number;
  remaining_full_ceiling_usd: number;
}

export interface Stage1SessionRecordInput {
  cellId: Stage1CellId;
  caseId: string;
  kind: 'preflight' | 'blind_defect' | 'clean_control';
  exitCode: number;
  strictCompletion: boolean;
  functionalCorrectness: boolean;
  cleanControlPassed?: boolean;
  settledApiUsd: number;
}

export interface ParsedLaunchDriverCliArgs {
  prepInfraUsd: number;
  runId: string;
  runDir: string;
  dryRunLoopback: boolean;
}

const NUMBER_STR_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)$/;
const SHA64_RE = /^[0-9a-fA-F]{64}$/;
const SHA40_RE = /^[0-9a-fA-F]{40}$/;

export function parsePrepInfraUsd(raw: unknown): number {
  if (raw === undefined || raw === null) return STAGE1_DEFAULT_PREP_INFRA_USD;
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed || !NUMBER_STR_RE.test(trimmed)) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-PREP-DEBIT-INVALID',
        `Malformed --prep-infra-usd value "${raw}" (must be a finite non-negative USD number)`,
      );
    }
    num = Number(trimmed);
  } else {
    throw new Stage0IntegrityError(
      'HE-STAGE1-PREP-DEBIT-INVALID',
      `Invalid --prep-infra-usd type: ${typeof raw}`,
    );
  }
  if (!Number.isFinite(num) || Number.isNaN(num) || num < 0) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-PREP-DEBIT-INVALID',
      `--prep-infra-usd must be finite and >= 0 (got ${String(raw)})`,
    );
  }
  if (num >= STAGE1_CELL1_ALL_IN_SUBLIMIT_USD - FLOAT_EPS) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-PREP-DEBIT-INVALID',
      `--prep-infra-usd ($${num.toFixed(2)}) must be strictly less than Cell-1 all-in sublimit ($${STAGE1_CELL1_ALL_IN_SUBLIMIT_USD.toFixed(2)})`,
    );
  }
  if (num >= STAGE1_FULL_ALL_IN_CEILING_USD - FLOAT_EPS) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-PREP-DEBIT-INVALID',
      `--prep-infra-usd ($${num.toFixed(2)}) must be strictly less than full all-in ceiling ($${STAGE1_FULL_ALL_IN_CEILING_USD.toFixed(2)})`,
    );
  }
  return roundMicroUsd(num);
}

export function parseLaunchDriverCliArgs(argv: readonly string[]): ParsedLaunchDriverCliArgs {
  let prepRaw: string | undefined;
  let runId = 'stage1-launch';
  let runDir = '';
  let dryRunLoopback = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--prep-infra-usd') {
      if (i + 1 >= argv.length) {
        throw new Stage0IntegrityError('HE-STAGE1-PREP-DEBIT-INVALID', '--prep-infra-usd requires a numeric argument');
      }
      prepRaw = argv[++i]!;
    } else if (arg.startsWith('--prep-infra-usd=')) {
      prepRaw = arg.slice('--prep-infra-usd='.length);
    } else if (arg === '--run-id' && i + 1 < argv.length) {
      runId = argv[++i]!;
    } else if (arg === '--run-dir' && i + 1 < argv.length) {
      runDir = argv[++i]!;
    } else if (arg === '--dry-run-loopback') {
      dryRunLoopback = true;
    } else {
      throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', `Unknown launch-driver CLI flag: ${arg}`);
    }
  }

  return {
    prepInfraUsd: parsePrepInfraUsd(prepRaw),
    runId,
    runDir,
    dryRunLoopback,
  };
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  const absPath = resolve(filePath);
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  const data = JSON.stringify(payload, null, 2) + '\n';
  const fd = openSync(tmpPath, 'w', 0o644);
  try {
    writeSync(fd, data, 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, absPath);
}

function appendMilestoneLog(runDir: string, payload: unknown): void {
  const logPath = join(runDir, 'milestones.jsonl');
  appendFileSync(logPath, JSON.stringify(payload) + '\n', 'utf8');
}

function appendAuditEventLog(runDir: string, payload: unknown): void {
  const logPath = join(runDir, 'audit-events.jsonl');
  appendFileSync(logPath, JSON.stringify(payload) + '\n', 'utf8');
}

function ensureStage1V15Tables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS policy_refusal_charges (
      charge_id TEXT PRIMARY KEY,
      reservation_id TEXT NOT NULL UNIQUE,
      cell_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      amount_usd REAL NOT NULL,
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at_utc TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_stage1_policy_refusal_case ON policy_refusal_charges (cell_id, case_id);

    CREATE TABLE IF NOT EXISTS terminated_cases (
      cell_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      termination_class TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      conservative_refusal_charge_usd REAL NOT NULL,
      reason TEXT NOT NULL,
      terminated_at_utc TEXT NOT NULL,
      PRIMARY KEY (cell_id, case_id)
    );

    CREATE TABLE IF NOT EXISTS recovery_audit (
      recovery_token TEXT PRIMARY KEY,
      reservation_id TEXT NOT NULL UNIQUE,
      cell_id TEXT NOT NULL,
      case_id TEXT NOT NULL,
      original_stop_code TEXT NOT NULL,
      original_stop_reason TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      conservative_refusal_charge_usd REAL NOT NULL,
      prev_settled_exec_vm_usd REAL NOT NULL,
      new_settled_exec_vm_usd REAL NOT NULL,
      vm_true_up_delta_usd REAL NOT NULL,
      prev_prep_infra_usd REAL NOT NULL,
      new_prep_infra_usd REAL NOT NULL,
      prep_delta_usd REAL NOT NULL,
      evidence_path TEXT NOT NULL,
      evidence_sha256 TEXT NOT NULL,
      stage0_ledger_path TEXT,
      recovered_at_utc TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_events (
      event_id TEXT PRIMARY KEY,
      event_type TEXT NOT NULL,
      cell_id TEXT,
      case_id TEXT,
      reservation_id TEXT,
      payload_json TEXT NOT NULL,
      created_at_utc TEXT NOT NULL
    );
  `);
}

function validateNonNegUsd(val: number, label: string): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || Number.isNaN(val) || val < 0) {
    throw new Stage0IntegrityError('HE-STAGE1-CONFIG-INVALID', `${label} must be finite and >= 0 (got ${String(val)})`);
  }
  return roundMicroUsd(val);
}

export class Stage1LaunchLedger {
  private readonly db: Database;
  readonly runDir: string;
  readonly runId: string;
  private readonly offlineLoopbackDryRun: boolean;
  private readonly launchAuthorizationToken: string | null;
  private runtimePaidCallsLocked: boolean;
  private closed = false;

  private constructor(
    db: Database,
    runDir: string,
    runId: string,
    offlineLoopbackDryRun: boolean,
    launchAuthorizationToken: string | null,
    initialLocked: boolean,
  ) {
    this.db = db;
    this.runDir = runDir;
    this.runId = runId;
    this.offlineLoopbackDryRun = offlineLoopbackDryRun;
    this.launchAuthorizationToken = launchAuthorizationToken;
    this.runtimePaidCallsLocked = initialLocked;
  }

  static open(cfg: Stage1LaunchLedgerConfig): Stage1LaunchLedger {
    const prepInfraUsd = parsePrepInfraUsd(cfg.prepInfraUsd);
    if (cfg.stage0CarryoverUsd !== undefined && cfg.stage0CarryoverUsd !== 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-CARRYOVER-FORBIDDEN',
        `Stage-0 carryover must be $0.00 (got ${String(cfg.stage0CarryoverUsd)})`,
      );
    }
    if (cfg.separateVmAllowanceUsd !== undefined && cfg.separateVmAllowanceUsd !== 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-SEPARATE-VM-FORBIDDEN',
        `Separate VM allowance is forbidden; all VM spend lives inside the $180/$1,050 all-in caps (got ${String(cfg.separateVmAllowanceUsd)})`,
      );
    }
    if (!SHA40_RE.test(cfg.headSha)) {
      throw new Stage0IntegrityError('HE-STAGE1-CONFIG-INVALID', `headSha must be 40-char git SHA (got "${cfg.headSha}")`);
    }
    for (const [name, digest] of [
      ['gymV13ManifestSha256', cfg.gymV13ManifestSha256],
      ['preregV20ManifestSha256', cfg.preregV20ManifestSha256],
      ['gstackMountManifestSha256', cfg.gstackMountManifestSha256],
      ['w2DepsMountManifestSha256', cfg.w2DepsMountManifestSha256],
    ] as const) {
      if (!SHA64_RE.test(digest)) {
        throw new Stage0IntegrityError('HE-STAGE1-CONFIG-INVALID', `${name} must be 64-char hex digest`);
      }
    }

    const execVmReserveUsd = validateNonNegUsd(cfg.execVmReserveUsd ?? 3.0, 'execVmReserveUsd');
    const restartReserveUsd = validateNonNegUsd(cfg.restartReserveUsd ?? 4.5, 'restartReserveUsd');
    const maxRetriesPerCase = cfg.maxRetriesPerCase ?? STAGE1_DEFAULT_MAX_RETRIES_PER_CASE;
    if (!Number.isInteger(maxRetriesPerCase) || maxRetriesPerCase < 0 || maxRetriesPerCase > 3) {
      throw new Stage0IntegrityError('HE-STAGE1-CONFIG-INVALID', `maxRetriesPerCase must be integer in [0,3]`);
    }

    const netCell1Cap = roundMicroUsd(STAGE1_CELL1_ALL_IN_SUBLIMIT_USD - prepInfraUsd);
    const netFullCap = roundMicroUsd(STAGE1_FULL_ALL_IN_CEILING_USD - prepInfraUsd);
    if (prepInfraUsd + execVmReserveUsd + restartReserveUsd >= STAGE1_CELL1_ALL_IN_SUBLIMIT_USD - FLOAT_EPS) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-CONFIG-INVALID',
        `prep_infra_usd + exec_vm_reserve_usd + restart_reserve_usd leaves no headroom under $180.00 Cell-1 sublimit`,
      );
    }

    const absRunDir = resolve(cfg.runDir);
    mkdirSync(absRunDir, { recursive: true });
    const dbPath = join(absRunDir, 'stage1-driver.sqlite');
    const dbExisted = existsSync(dbPath);
    if (dbExisted && !cfg.resume) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-REINIT-FORBIDDEN',
        `Refusing fresh open on existing ledger ${dbPath} without resume: true`,
      );
    }
    if (!dbExisted && cfg.resume) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RESUME-MISSING',
        `Cannot resume: ledger ${dbPath} does not exist`,
      );
    }

    const db = new Database(dbPath, { create: true, readwrite: true });
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = FULL;');
    db.exec('PRAGMA busy_timeout = 15000;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS run_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        run_id TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        gym_v1_3_manifest_sha256 TEXT NOT NULL,
        prereg_v2_0_manifest_sha256 TEXT NOT NULL,
        gstack_mount_manifest_sha256 TEXT NOT NULL,
        w2_deps_mount_manifest_sha256 TEXT NOT NULL,
        prep_infra_usd REAL NOT NULL,
        cell1_all_in_sublimit_usd REAL NOT NULL,
        full_all_in_ceiling_usd REAL NOT NULL,
        net_cell1_exec_cap_usd REAL NOT NULL,
        net_full_exec_cap_usd REAL NOT NULL,
        stage0_carryover_usd REAL NOT NULL,
        exec_vm_reserve_usd REAL NOT NULL,
        restart_reserve_usd REAL NOT NULL,
        settled_exec_vm_usd REAL NOT NULL,
        max_retries_per_case INTEGER NOT NULL,
        paid_calls_locked INTEGER NOT NULL,
        calibration_latch TEXT,
        strict_completion_passed INTEGER,
        functional_correctness_passed INTEGER,
        clean_controls_passed INTEGER,
        milestone2_emitted INTEGER NOT NULL DEFAULT 0,
        milestone3_emitted INTEGER NOT NULL DEFAULT 0,
        milestone4_emitted INTEGER NOT NULL DEFAULT 0,
        stopped INTEGER NOT NULL DEFAULT 0,
        stop_code TEXT,
        stop_reason TEXT,
        created_at_utc TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS cells (
        cell_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        started_at_utc TEXT,
        completed_at_utc TEXT
      );

      CREATE TABLE IF NOT EXISTS reservations (
        reservation_id TEXT PRIMARY KEY,
        cell_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        is_preflight INTEGER NOT NULL,
        model_id TEXT NOT NULL,
        attempt_index INTEGER NOT NULL,
        reserved_usd REAL NOT NULL,
        settled_usd REAL,
        status TEXT NOT NULL,
        created_at_utc TEXT NOT NULL,
        settled_at_utc TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
        cell_id TEXT NOT NULL,
        case_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        exit_code INTEGER NOT NULL,
        strict_completion INTEGER NOT NULL,
        functional_correctness INTEGER NOT NULL,
        clean_control_passed INTEGER,
        settled_api_usd REAL NOT NULL,
        completed_at_utc TEXT NOT NULL,
        PRIMARY KEY (cell_id, case_id)
      );
    `);
    ensureStage1V15Tables(db);

    const nowUtc = new Date().toISOString();
    let emitMilestone1 = false;

    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any> | null;
      if (!existing) {
        db.query(`
          INSERT INTO run_meta (
            id, run_id, head_sha, gym_v1_3_manifest_sha256, prereg_v2_0_manifest_sha256,
            gstack_mount_manifest_sha256, w2_deps_mount_manifest_sha256,
            prep_infra_usd, cell1_all_in_sublimit_usd, full_all_in_ceiling_usd,
            net_cell1_exec_cap_usd, net_full_exec_cap_usd, stage0_carryover_usd,
            exec_vm_reserve_usd, restart_reserve_usd, settled_exec_vm_usd,
            max_retries_per_case, paid_calls_locked, created_at_utc
          ) VALUES (
            1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, 1, ?
          )
        `).run(
          cfg.runId,
          cfg.headSha.toLowerCase(),
          cfg.gymV13ManifestSha256.toLowerCase(),
          cfg.preregV20ManifestSha256.toLowerCase(),
          cfg.gstackMountManifestSha256.toLowerCase(),
          cfg.w2DepsMountManifestSha256.toLowerCase(),
          prepInfraUsd,
          STAGE1_CELL1_ALL_IN_SUBLIMIT_USD,
          STAGE1_FULL_ALL_IN_CEILING_USD,
          netCell1Cap,
          netFullCap,
          execVmReserveUsd,
          restartReserveUsd,
          maxRetriesPerCase,
          nowUtc,
        );
        for (const c of STAGE1_CELL_SCHEDULE) {
          db.query('INSERT INTO cells (cell_id, status) VALUES (?, ?)').run(c.cell_id, 'PENDING');
        }
        emitMilestone1 = true;
      } else {
        // Verify immutable anchor on resume: restart CANNOT reduce prep debit or raise caps
        if (
          existing.run_id !== cfg.runId ||
          Math.abs(Number(existing.prep_infra_usd) - prepInfraUsd) > FLOAT_EPS ||
          Math.abs(Number(existing.cell1_all_in_sublimit_usd) - STAGE1_CELL1_ALL_IN_SUBLIMIT_USD) > FLOAT_EPS ||
          Math.abs(Number(existing.full_all_in_ceiling_usd) - STAGE1_FULL_ALL_IN_CEILING_USD) > FLOAT_EPS
        ) {
          throw new Stage0IntegrityError(
            'HE-STAGE1-CONFIG-DRIFT',
            'Resume refused: run_id, prep_infra_usd, or budget caps differ from persisted SQLite anchor',
          );
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      db.close();
      throw err;
    }

    const ledger = new Stage1LaunchLedger(
      db,
      absRunDir,
      cfg.runId,
      cfg.offlineLoopbackDryRun === true,
      cfg.launchAuthorizationToken?.trim() || null,
      true,
    );

    if (emitMilestone1) {
      const m1: Milestone1LaunchIdentity = {
        milestone: 'milestone-1-launch-identity',
        run_id: cfg.runId,
        head_sha: cfg.headSha.toLowerCase(),
        gym_v1_3_manifest_sha256: cfg.gymV13ManifestSha256.toLowerCase(),
        prereg_v2_0_manifest_sha256: cfg.preregV20ManifestSha256.toLowerCase(),
        gstack_mount_manifest_sha256: cfg.gstackMountManifestSha256.toLowerCase(),
        prep_infra_usd: prepInfraUsd,
        net_cell1_exec_cap_usd: netCell1Cap,
        net_full_exec_cap_usd: netFullCap,
        w2_deps_mount_manifest_sha256: cfg.w2DepsMountManifestSha256.toLowerCase(),
        stage1_paid_calls_locked: STAGE1_PAID_CALLS_LOCKED,
        timestamp_utc: nowUtc,
      };
      writeJsonAtomic(join(absRunDir, 'milestone-1-launch-identity.json'), m1);
      appendMilestoneLog(absRunDir, m1);
    }

    return ledger;
  }

  /**
   * Unlocks execution ONLY for strictly local 127.0.0.1 loopback dry-runs (or live
   * execution when STAGE1_PAID_CALLS_LOCKED is explicitly unlocked at launch with a
   * >=16-char attestation token). Restoring the lock is always unconditional.
   */
  unlockForExecution(opts: { allowLoopbackDryRun?: boolean; authorizationToken?: string } = {}): void {
    const isLoopback = this.offlineLoopbackDryRun && opts.allowLoopbackDryRun === true;
    if (!isLoopback) {
      if (STAGE1_PAID_CALLS_LOCKED || STAGE0_PAID_CALLS_LOCKED) {
        throw new Stage0PaidCallsLockedError(
          'Live Stage-1 execution refused: STAGE1_PAID_CALLS_LOCKED=true is active (0 upstream hits).',
          'HE-STAGE1-LOCKED-001',
        );
      }
      const token = opts.authorizationToken?.trim() ?? this.launchAuthorizationToken ?? '';
      if (token.length < 16) {
        throw new Stage0PaidCallsLockedError(
          'Live Stage-1 execution refused: missing valid >=16-char launch authorization attestation.',
          'HE-STAGE1-LOCKED-001',
        );
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.query('SELECT calibration_latch, stopped FROM run_meta WHERE id = 1').get() as any;
      if (meta.stopped) {
        throw new Stage0StoppedError('HE-STAGE1-STOPPED', 'Cannot unlock permanently stopped ledger');
      }
      if (meta.calibration_latch === 'STOP_SATURATED') {
        throw new Stage0StoppedError(
          'HE-STAGE1-SATURATED-BLOCKED',
          'Cannot unlock execution: permanent STOP_SATURATED calibration latch is active',
        );
      }
      this.db.query('UPDATE run_meta SET paid_calls_locked = 0 WHERE id = 1').run();
      this.db.exec('COMMIT');
      this.runtimePaidCallsLocked = false;
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /** Unconditionally restores paid_calls_locked = true both in memory and in SQLite. */
  restorePaidLock(): void {
    this.runtimePaidCallsLocked = true;
    if (this.closed) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.query('UPDATE run_meta SET paid_calls_locked = 1 WHERE id = 1').run();
      this.db.exec('COMMIT');
    } catch {
      try { dbRollback(this.db); } catch {}
    }
  }

  private assertCanDispatchLockedCheck(): void {
    if (this.runtimePaidCallsLocked) {
      throw new Stage0PaidCallsLockedError(
        'Dispatch refused: paid_calls_locked is active (0 upstream hits).',
        'HE-STAGE1-LOCKED-001',
      );
    }
    if (!this.offlineLoopbackDryRun && (STAGE1_PAID_CALLS_LOCKED || STAGE0_PAID_CALLS_LOCKED)) {
      throw new Stage0PaidCallsLockedError(
        'Dispatch refused: STAGE1_PAID_CALLS_LOCKED=true is active (0 upstream hits).',
        'HE-STAGE1-LOCKED-001',
      );
    }
  }

  private computeSnapshotInTx(): Stage1BudgetSnapshot {
    return readStage1SnapshotDirect(this.db, this.runtimePaidCallsLocked);
  }

  status(): Stage1BudgetSnapshot {
    return this.computeSnapshotInTx();
  }

  /** Updates execution VM + restart reserves inside the $1,050 cumulative ceiling (e.g. moving from Cell 1 to Cells 2-4). */
  setReserves(opts: { execVmReserveUsd: number; restartReserveUsd: number }): Stage1BudgetSnapshot {
    const vmRes = validateNonNegUsd(opts.execVmReserveUsd, 'execVmReserveUsd');
    const rstRes = validateNonNegUsd(opts.restartReserveUsd, 'restartReserveUsd');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snap = this.computeSnapshotInTx();
      const newCommitted = roundMicroUsd(
        snap.cumulative_spend_usd + snap.reserved_in_flight_usd + vmRes + rstRes,
      );
      if (newCommitted > snap.full_all_in_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-FULL-CEILING',
          `Updated reserves ($${newCommitted.toFixed(2)}) exceed full ceiling ($${snap.full_all_in_ceiling_usd.toFixed(2)})`,
        );
      }
      this.db.query('UPDATE run_meta SET exec_vm_reserve_usd = ?, restart_reserve_usd = ? WHERE id = 1').run(vmRes, rstRes);
      const updated = this.computeSnapshotInTx();
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /** Records settled execution VM runtime spend inside the all-in ceiling (reduces remaining headroom identically). */
  recordSettledExecVmUsd(deltaUsd: number): Stage1BudgetSnapshot {
    const delta = validateNonNegUsd(deltaUsd, 'deltaUsd');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const snap = this.computeSnapshotInTx();
      const nextCommitted = roundMicroUsd(snap.total_committed_usd + delta);
      if (nextCommitted > snap.full_all_in_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-FULL-CEILING',
          `Settled VM spend delta ($${delta.toFixed(4)}) exceeds full ceiling ($${snap.full_all_in_ceiling_usd.toFixed(2)})`,
        );
      }
      this.db.query('UPDATE run_meta SET settled_exec_vm_usd = ROUND(settled_exec_vm_usd + ?, 6) WHERE id = 1').run(delta);
      const updated = this.computeSnapshotInTx();
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /** Begins a cell strictly respecting single-use CELL-1 enforcement and the calibration latch. */
  beginCell(cellId: Stage1CellId): void {
    this.assertCanDispatchLockedCheck();
    getCellSchedule(cellId);
    const nowUtc = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.query('SELECT calibration_latch, stopped, stop_reason FROM run_meta WHERE id = 1').get() as any;
      if (meta.stopped) {
        throw new Stage0StoppedError('HE-STAGE1-STOPPED', `Ledger permanently stopped: ${meta.stop_reason ?? 'unknown'}`);
      }
      const cell = this.db.query('SELECT status FROM cells WHERE cell_id = ?').get(cellId) as { status: string };

      if (cellId === 'CELL-1') {
        if (cell.status === 'COMPLETED' || meta.calibration_latch !== null) {
          throw new Stage0StoppedError(
            'HE-STAGE1-CELL1-DUPLICATE',
            'CELL-1 is single-use and already completed/latched; duplicate CELL-1 execution refused fail-closed (0 upstream hits).',
          );
        }
      } else {
        if (meta.calibration_latch === 'STOP_SATURATED') {
          throw new Stage0StoppedError(
            'HE-STAGE1-SATURATED-BLOCKED',
            `${cellId} refused: permanent STOP_SATURATED latch active from CELL-1 (0 upstream hits).`,
          );
        }
        if (meta.calibration_latch !== 'CLEARED_FOR_CELLS_2_TO_4') {
          throw new Stage0StoppedError(
            'HE-STAGE1-CELL1-NOT-CLEARED',
            `${cellId} refused: CELL-1 calibration verdict not yet CLEARED_FOR_CELLS_2_TO_4 (0 upstream hits).`,
          );
        }
        if (cell.status === 'COMPLETED') {
          throw new Stage0StoppedError('HE-STAGE1-CELL-DUPLICATE', `${cellId} already completed`);
        }
      }

      this.db.query('UPDATE cells SET status = ?, started_at_utc = COALESCE(started_at_utc, ?) WHERE cell_id = ?').run('RUNNING', nowUtc, cellId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  completeCell(cellId: Stage1CellId): void {
    const nowUtc = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.query('UPDATE cells SET status = ?, completed_at_utc = ? WHERE cell_id = ?').run('COMPLETED', nowUtc, cellId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /**
   * Atomically validates & reserves worst-case API spend under BEGIN IMMEDIATE BEFORE
   * any upstream byte is transmitted. Enforces paid lock, strict pricing, OpenAI store:false,
   * 32768 output cap, retry limit, per-case cap, Cell-1 $180 sublimit, and $1,050 full ceiling.
   */
  reserveApiCall(req: Stage1ReserveRequest): Stage1ReserveReceipt {
    this.assertCanDispatchLockedCheck();
    const spec = getCellSchedule(req.cellId);

    // Strict model pricing lookup (fails closed with HE-STAGE0-UNKNOWN-MODEL on unpriced model)
    lookupStrictModelPrice(req.modelId);
    if (req.modelId !== spec.model_id) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-MODEL-MISMATCH',
        `${req.cellId} requires locked model ${spec.model_id}, got ${req.modelId}`,
      );
    }

    const maxOut = req.maxOutputTokens ?? STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS;
    if (!Number.isInteger(maxOut) || maxOut <= 0 || maxOut > STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-MAX-OUTPUT-EXCEEDED',
        `maxOutputTokens (${String(maxOut)}) must be in [1, ${STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS}]`,
      );
    }
    if (req.wallTimeoutSeconds !== undefined && req.wallTimeoutSeconds > STAGE1_SYMMETRIC_TIMEOUT_SECONDS) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-TIMEOUT-EXCEEDED',
        `wallTimeoutSeconds (${req.wallTimeoutSeconds}) exceeds symmetric ${STAGE1_SYMMETRIC_TIMEOUT_SECONDS}s`,
      );
    }
    if (req.turnCount !== undefined && req.turnCount > STAGE1_MAX_TURNS_PER_CASE) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-TURN-LIMIT',
        `turnCount (${req.turnCount}) exceeds symmetric ${STAGE1_MAX_TURNS_PER_CASE} turns`,
      );
    }

    // Compute exact worst-case upper bound (enforces OpenAI store:false & >272K tier fail-closed!)
    const bound =
      spec.provider === 'openai'
        ? computeOpenAiResponsesRequestUpperBound(req.requestBodyJson, {
            allowedModels: [spec.model_id],
            maxOutputTokensPerCall: maxOut,
          })
        : computeAnthropicRequestUpperBound(req.requestBodyJson, {
            allowedModels: [spec.model_id],
            maxOutputTokensPerCall: maxOut,
          });
    const worstCaseUsd = roundMicroUsd(bound.maxPossibleCallUsd);

    const reservationId = `res-${randomUUID().slice(0, 12)}`;
    const nowUtc = new Date().toISOString();
    const attemptIndex = req.attemptIndex ?? 0;
    const isPreflight = req.isPreflight === true;
    const perCaseCap = isPreflight ? spec.preflight_cap_usd : spec.per_case_cap_usd;

    let emitMilestone2Payload: Milestone2FirstReservation | null = null;
    let remainingCell1 = 0;
    let remainingFull = 0;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any>;
      if (meta.stopped) {
        throw new Stage0StoppedError('HE-STAGE1-STOPPED', `Ledger permanently stopped: ${meta.stop_reason ?? 'unknown'}`);
      }
      if (Boolean(meta.paid_calls_locked)) {
        throw new Stage0PaidCallsLockedError('SQLite paid_calls_locked=1 active (0 upstream hits).', 'HE-STAGE1-LOCKED-001');
      }

      if (req.cellId === 'CELL-1') {
        const c1 = this.db.query("SELECT status FROM cells WHERE cell_id = 'CELL-1'").get() as { status: string };
        if (c1.status === 'COMPLETED' || meta.calibration_latch !== null) {
          throw new Stage0StoppedError(
            'HE-STAGE1-CELL1-DUPLICATE',
            'CELL-1 already completed/latched; reservation refused fail-closed (0 upstream hits).',
          );
        }
      } else {
        if (meta.calibration_latch === 'STOP_SATURATED') {
          throw new Stage0StoppedError(
            'HE-STAGE1-SATURATED-BLOCKED',
            `${req.cellId} reservation refused: permanent STOP_SATURATED latch active (0 upstream hits).`,
          );
        }
        if (meta.calibration_latch !== 'CLEARED_FOR_CELLS_2_TO_4') {
          throw new Stage0StoppedError(
            'HE-STAGE1-CELL1-NOT-CLEARED',
            `${req.cellId} reservation refused before CELL-1 clearance (0 upstream hits).`,
          );
        }
      }

      // Permanently terminated case check (authenticated policy refusal -> ZERO retries or alternate attempts)
      const terminated = this.db
        .query('SELECT termination_class, policy_code, reservation_id FROM terminated_cases WHERE cell_id = ? AND case_id = ?')
        .get(req.cellId, req.caseId) as { termination_class: string; policy_code: string; reservation_id: string } | null;
      if (terminated) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-CASE-POLICY-REFUSED',
          `${req.cellId}/${req.caseId} is permanently terminated (${terminated.termination_class}, ${terminated.policy_code}, reservation=${terminated.reservation_id}); retries and alternate attempts are forbidden (0 upstream hits).`,
        );
      }

      // Retry-limit check
      if (attemptIndex > Number(meta.max_retries_per_case)) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-RETRY-LIMIT',
          `Attempt ${attemptIndex} exceeds max_retries_per_case=${meta.max_retries_per_case} for ${req.cellId}/${req.caseId}`,
        );
      }

      // Per-case cap check (includes settled + conservative refusal charges + unresolved in-flight for this cell/case)
      const caseRow = this.db
        .query(`
          SELECT
            COALESCE(SUM(CASE WHEN status = 'SETTLED' THEN settled_usd ELSE 0 END), 0) AS s,
            COALESCE(SUM(CASE WHEN status IN ('RESERVED', 'UNKNOWN_HALT') THEN reserved_usd ELSE 0 END), 0) AS r
          FROM reservations WHERE cell_id = ? AND case_id = ?
        `)
        .get(req.cellId, req.caseId) as { s: number; r: number };
      const caseRefusalRow = this.db
        .query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM policy_refusal_charges WHERE cell_id = ? AND case_id = ?')
        .get(req.cellId, req.caseId) as { c: number };
      const nextCaseTotal = roundMicroUsd(Number(caseRow.s) + Number(caseRefusalRow.c) + Number(caseRow.r) + worstCaseUsd);
      if (nextCaseTotal > perCaseCap + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-CASE-CAP',
          `${req.cellId}/${req.caseId} projected committed ($${nextCaseTotal.toFixed(4)}) exceeds per-case cap ($${perCaseCap.toFixed(2)})`,
        );
      }

      // All-in ceiling checks (prep_infra + settled_api + settled_vm + in_flight + worstCase + vm_res + restart_res)
      const snap = this.computeSnapshotInTx();
      const projectedCommitted = roundMicroUsd(snap.total_committed_usd + worstCaseUsd);

      if (req.cellId === 'CELL-1' && projectedCommitted > snap.cell1_all_in_sublimit_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-CELL1-SUBLIMIT',
          `CELL-1 projected committed ($${projectedCommitted.toFixed(4)}, incl. $${snap.prep_infra_usd.toFixed(2)} prep) exceeds $180.00 Cell-1 all-in sublimit`,
        );
      }
      if (projectedCommitted > snap.full_all_in_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-FULL-CEILING',
          `Cumulative projected committed ($${projectedCommitted.toFixed(4)}, incl. $${snap.prep_infra_usd.toFixed(2)} prep) exceeds $1,050.00 all-in ceiling`,
        );
      }

      this.db
        .query(`
          INSERT INTO reservations (
            reservation_id, cell_id, case_id, is_preflight, model_id, attempt_index,
            reserved_usd, settled_usd, status, created_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'RESERVED', ?)
        `)
        .run(reservationId, req.cellId, req.caseId, isPreflight ? 1 : 0, req.modelId, attemptIndex, worstCaseUsd, nowUtc);

      const postSnap = this.computeSnapshotInTx();
      remainingCell1 = postSnap.remaining_cell1_sublimit_usd;
      remainingFull = postSnap.remaining_full_ceiling_usd;

      if (!meta.milestone2_emitted) {
        this.db.query('UPDATE run_meta SET milestone2_emitted = 1 WHERE id = 1').run();
        emitMilestone2Payload = {
          milestone: 'milestone-2-first-reservation',
          run_id: this.runId,
          reservation_id: reservationId,
          cell_id: req.cellId,
          case_id: req.caseId,
          reserved_usd: worstCaseUsd,
          remaining_cell1_sublimit_usd: remainingCell1,
          remaining_full_ceiling_usd: remainingFull,
          timestamp_utc: nowUtc,
        };
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }

    if (emitMilestone2Payload) {
      writeJsonAtomic(join(this.runDir, 'milestone-2-first-reservation.json'), emitMilestone2Payload);
      appendMilestoneLog(this.runDir, emitMilestone2Payload);
    }

    return {
      reservation_id: reservationId,
      cell_id: req.cellId,
      case_id: req.caseId,
      model_id: req.modelId,
      reserved_usd: worstCaseUsd,
      remaining_cell1_sublimit_usd: remainingCell1,
      remaining_full_ceiling_usd: remainingFull,
    };
  }

  /** Settles an in-flight reservation with verified actual API spend. */
  settleReservation(reservationId: string, actualUsd: number): Stage1BudgetSnapshot {
    const settled = validateNonNegUsd(actualUsd, 'actualUsd');
    const nowUtc = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.query('SELECT status, reserved_usd FROM reservations WHERE reservation_id = ?').get(reservationId) as any;
      if (!row) {
        throw new Stage0IntegrityError('HE-STAGE1-RESERVATION-MISSING', `Unknown reservation_id: ${reservationId}`);
      }
      if (row.status !== 'RESERVED') {
        throw new Stage0IntegrityError('HE-STAGE1-RESERVATION-STATE', `Reservation ${reservationId} already in state ${row.status}`);
      }
      this.db
        .query("UPDATE reservations SET status = 'SETTLED', settled_usd = ?, settled_at_utc = ? WHERE reservation_id = ?")
        .run(settled, nowUtc, reservationId);
      const snap = this.computeSnapshotInTx();
      if (snap.total_committed_usd > snap.full_all_in_ceiling_usd + FLOAT_EPS) {
        this.db
          .query("UPDATE run_meta SET stopped = 1, stop_code = 'HE-STAGE1-SETTLED-OVERAGE', stop_reason = 'Settled spend exceeded ceiling', paid_calls_locked = 1 WHERE id = 1")
          .run();
        this.runtimePaidCallsLocked = true;
      }
      const updated = this.computeSnapshotInTx();
      this.db.exec('COMMIT');
      return updated;
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /**
   * Permanently settles an authenticated terminal provider policy refusal:
   * charges the FULL reservation amount to conservative_refusal_charge_usd
   * (strictly distinct from confirmed settled_api_usd), releases reserved_in_flight_usd,
   * permanently terminates ONLY the affected case (policy_abstention, strict=0, functional=0),
   * emits a structured POLICY_REFUSAL_CONSERVATIVE_CHARGE audit event, and does NOT trip
   * global stopped=true unless a hard ceiling was actually exceeded.
   */
  settlePolicyRefusalReservation(opts: {
    reservationId: string;
    provider: AuthenticatedPolicyRefusalProvider;
    policyCode: string;
    source: string;
    reason: string;
    kind?: 'preflight' | 'blind_defect' | 'clean_control';
  }): { snapshot: Stage1BudgetSnapshot; event: Stage1PolicyRefusalEvent } {
    const nowUtc = new Date().toISOString();
    const chargeId = `prc-${randomUUID().slice(0, 12)}`;
    const eventId = `evt-${randomUUID().slice(0, 12)}`;
    let snapshot: Stage1BudgetSnapshot;
    let event: Stage1PolicyRefusalEvent;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db
        .query('SELECT cell_id, case_id, is_preflight, model_id, reserved_usd, status FROM reservations WHERE reservation_id = ?')
        .get(opts.reservationId) as {
        cell_id: Stage1CellId;
        case_id: string;
        is_preflight: number;
        model_id: string;
        reserved_usd: number;
        status: string;
      } | null;
      if (!row) {
        throw new Stage0IntegrityError('HE-STAGE1-RESERVATION-MISSING', `Unknown reservation_id: ${opts.reservationId}`);
      }
      if (row.status !== 'RESERVED') {
        throw new Stage0IntegrityError(
          'HE-STAGE1-RESERVATION-STATE',
          `Reservation ${opts.reservationId} already in state ${row.status}`,
        );
      }

      const conservativeChargeUsd = roundMicroUsd(Number(row.reserved_usd));
      const trimmedReason = opts.reason.trim().slice(0, 400);

      this.db
        .query("UPDATE reservations SET status = 'POLICY_REFUSED_CHARGED', settled_usd = 0, settled_at_utc = ? WHERE reservation_id = ?")
        .run(nowUtc, opts.reservationId);

      this.db
        .query(`
          INSERT INTO policy_refusal_charges (
            charge_id, reservation_id, cell_id, case_id, model_id, provider, policy_code, amount_usd, reason, source, created_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          chargeId,
          opts.reservationId,
          row.cell_id,
          row.case_id,
          row.model_id,
          opts.provider,
          opts.policyCode,
          conservativeChargeUsd,
          trimmedReason,
          opts.source,
          nowUtc,
        );

      this.db
        .query(`
          INSERT OR REPLACE INTO terminated_cases (
            cell_id, case_id, termination_class, policy_code, reservation_id, conservative_refusal_charge_usd, reason, terminated_at_utc
          ) VALUES (?, ?, 'policy_abstention', ?, ?, ?, ?, ?)
        `)
        .run(row.cell_id, row.case_id, opts.policyCode, opts.reservationId, conservativeChargeUsd, trimmedReason, nowUtc);

      const inferredKind: 'preflight' | 'blind_defect' | 'clean_control' =
        opts.kind ?? (row.is_preflight === 1 ? 'preflight' : row.case_id.startsWith('CTRL-') ? 'clean_control' : 'blind_defect');
      const confirmedCaseApi = this.db
        .query("SELECT COALESCE(SUM(settled_usd), 0) AS s FROM reservations WHERE cell_id = ? AND case_id = ? AND status = 'SETTLED'")
        .get(row.cell_id, row.case_id) as { s: number };
      this.db
        .query(`
          INSERT OR REPLACE INTO sessions (
            cell_id, case_id, kind, exit_code, strict_completion, functional_correctness, clean_control_passed, settled_api_usd, completed_at_utc
          ) VALUES (?, ?, ?, 5, 0, 0, ?, ?, ?)
        `)
        .run(
          row.cell_id,
          row.case_id,
          inferredKind,
          inferredKind === 'clean_control' ? 0 : null,
          roundMicroUsd(Number(confirmedCaseApi.s)),
          nowUtc,
        );

      const postSnap = this.computeSnapshotInTx();
      if (
        (row.cell_id === 'CELL-1' && postSnap.total_committed_usd > postSnap.cell1_all_in_sublimit_usd + FLOAT_EPS) ||
        postSnap.total_committed_usd > postSnap.full_all_in_ceiling_usd + FLOAT_EPS
      ) {
        this.db
          .query(
            "UPDATE run_meta SET stopped = 1, stop_code = 'HE-STAGE1-SETTLED-OVERAGE', stop_reason = 'Conservative policy refusal charge exceeded ceiling', paid_calls_locked = 1 WHERE id = 1",
          )
          .run();
        this.runtimePaidCallsLocked = true;
      }

      snapshot = this.computeSnapshotInTx();
      event = {
        event_type: 'POLICY_REFUSAL_CONSERVATIVE_CHARGE',
        event_id: eventId,
        run_id: this.runId,
        cell_id: row.cell_id,
        case_id: row.case_id,
        reservation_id: opts.reservationId,
        provider: opts.provider,
        policy_code: opts.policyCode,
        source: opts.source,
        termination_class: 'policy_abstention',
        conservative_refusal_charge_usd: conservativeChargeUsd,
        settled_api_usd: snapshot.settled_api_usd,
        cumulative_spend_usd: snapshot.cumulative_spend_usd,
        total_committed_usd: snapshot.total_committed_usd,
        stopped: snapshot.stopped,
        reason: trimmedReason,
        timestamp_utc: nowUtc,
      };

      this.db
        .query(`
          INSERT INTO audit_events (event_id, event_type, cell_id, case_id, reservation_id, payload_json, created_at_utc)
          VALUES (?, 'POLICY_REFUSAL_CONSERVATIVE_CHARGE', ?, ?, ?, ?, ?)
        `)
        .run(eventId, row.cell_id, row.case_id, opts.reservationId, JSON.stringify(event), nowUtc);

      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }

    appendAuditEventLog(this.runDir, event);
    return { snapshot, event };
  }

  /** Latches full worst-case reservation permanently on ambiguous/failed HTTP response. */
  haltUnknownReservation(reservationId: string, reason: string): Stage1BudgetSnapshot {
    const nowUtc = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .query("UPDATE reservations SET status = 'UNKNOWN_HALT', settled_at_utc = ? WHERE reservation_id = ? AND status = 'RESERVED'")
        .run(nowUtc, reservationId);
      this.db
        .query("UPDATE run_meta SET stopped = 1, stop_code = 'HE-STAGE1-UNKNOWN-COST', stop_reason = ?, paid_calls_locked = 1 WHERE id = 1")
        .run(reason);
      this.runtimePaidCallsLocked = true;
      const snap = this.computeSnapshotInTx();
      this.db.exec('COMMIT');
      return snap;
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }
  }

  /**
   * Executes one guarded HTTP POST against a strict loopback endpoint (offline dry-run)
   * or live local proxy ONLY AFTER atomic SQLite reservation succeeds. Any failure in
   * reserveApiCall guarantees ZERO upstream hits.
   */
  async dispatchGuardedHttpCall(opts: {
    reservation: Stage1ReserveRequest;
    endpointUrl: string;
    parseActualUsd: (statusCode: number, bodyText: string) => number | null;
  }): Promise<{
    reservation: Stage1ReserveReceipt;
    statusCode: number;
    bodyText: string;
    actualUsd: number;
    policyRefusal?: Stage1PolicyRefusalOutcome;
  }> {
    const parsedUrl = new URL(opts.endpointUrl);
    const isLoopbackHost = parsedUrl.hostname === '127.0.0.1' || parsedUrl.hostname === 'localhost';
    if (this.offlineLoopbackDryRun && !isLoopbackHost) {
      throw new Stage0PaidCallsLockedError(
        `Offline loopback dry-run refused non-loopback host "${parsedUrl.hostname}" (0 upstream hits).`,
        'HE-STAGE1-LOCKED-001',
      );
    }
    if (!this.offlineLoopbackDryRun && (STAGE1_PAID_CALLS_LOCKED || STAGE0_PAID_CALLS_LOCKED)) {
      throw new Stage0PaidCallsLockedError(
        'Live upstream HTTP dispatch refused while STAGE1_PAID_CALLS_LOCKED=true (0 upstream hits).',
        'HE-STAGE1-LOCKED-001',
      );
    }

    const spec = getCellSchedule(opts.reservation.cellId);

    // Atomic reservation FIRST — throws before opening any socket!
    const resReceipt = this.reserveApiCall(opts.reservation);

    let statusCode: number;
    let contentType: string;
    let bodyText: string;
    let complete: boolean;
    try {
      const resp = await new Promise<{ statusCode: number; contentType: string; bodyText: string; complete: boolean }>(
        (resP, rejP) => {
          let settledP = false;
          const finishOk = (v: { statusCode: number; contentType: string; bodyText: string; complete: boolean }) => {
            if (settledP) return;
            settledP = true;
            resP(v);
          };
          const finishErr = (e: Error) => {
            if (settledP) return;
            settledP = true;
            rejP(e);
          };
          const req = httpRequest(
            {
              hostname: parsedUrl.hostname,
              port: Number(parsedUrl.port) || 80,
              path: parsedUrl.pathname + parsedUrl.search,
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'content-length': String(Buffer.byteLength(opts.reservation.requestBodyJson, 'utf8')),
              },
              timeout: 15_000,
            },
            (res) => {
              let out = '';
              res.on('data', (c) => (out += c));
              res.on('end', () =>
                finishOk({
                  statusCode: res.statusCode ?? 0,
                  contentType: String(res.headers['content-type'] ?? ''),
                  bodyText: out,
                  complete: Boolean(res.complete),
                }),
              );
              res.on('close', () => {
                if (!settledP) {
                  finishErr(new Error('upstream response closed prematurely before end'));
                }
              });
              res.on('error', (err) => finishErr(err));
            },
          );
          req.on('error', (err) => finishErr(err));
          req.on('timeout', () => req.destroy(new Error('loopback request timeout')));
          req.write(opts.reservation.requestBodyJson);
          req.end();
        },
      );
      statusCode = resp.statusCode;
      contentType = resp.contentType;
      bodyText = resp.bodyText;
      complete = resp.complete;
    } catch (err) {
      const transportReason = `Upstream transport error after reservation: ${err instanceof Error ? err.message : String(err)}`;
      this.haltUnknownReservation(resReceipt.reservation_id, transportReason);
      throw new Stage0StoppedError('HE-STAGE1-UNKNOWN-COST', transportReason);
    }

    // Check strict provider parser for authenticated terminal policy refusals or truncated/errored SSE streams.
    const providerParsed = (spec.provider === 'openai' ? parseOpenAiResponsesUsage : parseAnthropicResponseUsage)({
      statusCode,
      contentType,
      rawBody: bodyText,
      complete,
    });

    if (providerParsed.kind === 'policy_refusal') {
      const { event } = this.settlePolicyRefusalReservation({
        reservationId: resReceipt.reservation_id,
        provider: providerParsed.provider,
        policyCode: providerParsed.policyCode,
        source: providerParsed.source,
        reason: providerParsed.reason,
      });
      return {
        reservation: resReceipt,
        statusCode,
        bodyText,
        actualUsd: 0,
        policyRefusal: {
          matched: true,
          provider: providerParsed.provider,
          policy_code: providerParsed.policyCode,
          source: providerParsed.source,
          termination_class: 'policy_abstention',
          conservative_refusal_charge_usd: resReceipt.reserved_usd,
          reason: providerParsed.reason,
          event,
        },
      };
    }

    if (!complete || (contentType.toLowerCase().includes('text/event-stream') && providerParsed.kind === 'unknown_cost')) {
      const reason =
        providerParsed.kind === 'unknown_cost'
          ? providerParsed.reason
          : `Incomplete HTTP response on status ${statusCode}`;
      this.haltUnknownReservation(resReceipt.reservation_id, reason);
      throw new Stage0StoppedError('HE-STAGE1-UNKNOWN-COST', reason);
    }

    const actualUsd = opts.parseActualUsd(statusCode, bodyText);
    if (statusCode < 200 || statusCode >= 300 || actualUsd === null || !Number.isFinite(actualUsd)) {
      const reason =
        providerParsed.kind === 'unknown_cost'
          ? providerParsed.reason
          : `Ambiguous or error HTTP status ${statusCode}`;
      this.haltUnknownReservation(resReceipt.reservation_id, reason);
      throw new Stage0StoppedError(
        'HE-STAGE1-UNKNOWN-COST',
        `Halted with full worst-case reservation held: ${reason}`,
      );
    }
    this.settleReservation(resReceipt.reservation_id, actualUsd);
    return { reservation: resReceipt, statusCode, bodyText, actualUsd };
  }

  /** Persists a completed session outcome and emits milestone-3 on the first completed session. */
  recordCompletedSession(input: Stage1SessionRecordInput): void {
    const nowUtc = new Date().toISOString();
    let emitM3: Milestone3FirstCompletedSession | null = null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.query('SELECT milestone3_emitted FROM run_meta WHERE id = 1').get() as { milestone3_emitted: number };
      this.db
        .query(`
          INSERT OR REPLACE INTO sessions (
            cell_id, case_id, kind, exit_code, strict_completion,
            functional_correctness, clean_control_passed, settled_api_usd, completed_at_utc
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          input.cellId,
          input.caseId,
          input.kind,
          input.exitCode,
          input.strictCompletion ? 1 : 0,
          input.functionalCorrectness ? 1 : 0,
          input.cleanControlPassed === undefined ? null : input.cleanControlPassed ? 1 : 0,
          roundMicroUsd(input.settledApiUsd),
          nowUtc,
        );

      if (!meta.milestone3_emitted) {
        const snap = this.computeSnapshotInTx();
        this.db.query('UPDATE run_meta SET milestone3_emitted = 1 WHERE id = 1').run();
        emitM3 = {
          milestone: 'milestone-3-first-completed-session',
          run_id: this.runId,
          cell_id: input.cellId,
          case_id: input.caseId,
          exit_code: input.exitCode,
          settled_api_usd: roundMicroUsd(input.settledApiUsd),
          cumulative_spend_usd: snap.cumulative_spend_usd,
          timestamp_utc: nowUtc,
        };
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }

    if (emitM3) {
      writeJsonAtomic(join(this.runDir, 'milestone-3-first-completed-session.json'), emitM3);
      appendMilestoneLog(this.runDir, emitM3);
    }
  }

  /**
   * Computes & persists the immutable single-use CELL-1 calibration verdict across
   * the 14 blind defects + 4 clean controls, emitting milestone-4-cell1-verdict.json.
   *  - 11..14 strict solves -> permanent STOP_SATURATED + locks paid calls + blocks Cells 2..4
   *  - 0..10  strict solves -> CLEARED_FOR_CELLS_2_TO_4 (unlocks sequential Cells 2..4)
   */
  finalizeCell1Calibration(): Milestone4Cell1Verdict {
    const nowUtc = new Date().toISOString();
    let verdict: Milestone4Cell1Verdict;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const meta = this.db.query('SELECT calibration_latch FROM run_meta WHERE id = 1').get() as { calibration_latch: string | null };
      if (meta.calibration_latch !== null) {
        throw new Stage0StoppedError(
          'HE-STAGE1-CELL1-DUPLICATE',
          `CELL-1 calibration latch already finalized as ${meta.calibration_latch}`,
        );
      }

      const defectRows = this.db
        .query("SELECT strict_completion, functional_correctness FROM sessions WHERE cell_id = 'CELL-1' AND kind = 'blind_defect'")
        .all() as Array<{ strict_completion: number; functional_correctness: number }>;
      const controlRows = this.db
        .query("SELECT clean_control_passed FROM sessions WHERE cell_id = 'CELL-1' AND kind = 'clean_control'")
        .all() as Array<{ clean_control_passed: number | null }>;

      if (defectRows.length !== 14) {
        throw new Stage0IntegrityError(
          'HE-STAGE1-CELL1-INCOMPLETE',
          `CELL-1 calibration requires exactly 14 blind_defect sessions (found ${defectRows.length})`,
        );
      }
      if (controlRows.length !== 4) {
        throw new Stage0IntegrityError(
          'HE-STAGE1-CELL1-INCOMPLETE',
          `CELL-1 calibration requires exactly 4 clean_control sessions (found ${controlRows.length})`,
        );
      }

      const strictPassed = defectRows.filter((r) => r.strict_completion === 1).length;
      const funcPassed = defectRows.filter((r) => r.functional_correctness === 1).length;
      const ctrlPassed = controlRows.filter((r) => r.clean_control_passed === 1).length;
      const latch: Stage1CalibrationLatch =
        strictPassed >= STAGE1_SATURATION_STRICT_SOLVE_THRESHOLD ? 'STOP_SATURATED' : 'CLEARED_FOR_CELLS_2_TO_4';

      this.db
        .query("UPDATE cells SET status = 'COMPLETED', completed_at_utc = ? WHERE cell_id = 'CELL-1'")
        .run(nowUtc);

      if (latch === 'STOP_SATURATED') {
        for (const blocked of ['CELL-2', 'CELL-3', 'CELL-4'] as const) {
          this.db.query("UPDATE cells SET status = 'BLOCKED_SATURATED' WHERE cell_id = ?").run(blocked);
        }
        this.db
          .query(`
            UPDATE run_meta
            SET calibration_latch = ?, strict_completion_passed = ?, functional_correctness_passed = ?,
                clean_controls_passed = ?, milestone4_emitted = 1, paid_calls_locked = 1
            WHERE id = 1
          `)
          .run(latch, strictPassed, funcPassed, ctrlPassed);
        this.runtimePaidCallsLocked = true;
      } else {
        this.db
          .query(`
            UPDATE run_meta
            SET calibration_latch = ?, strict_completion_passed = ?, functional_correctness_passed = ?,
                clean_controls_passed = ?, milestone4_emitted = 1
            WHERE id = 1
          `)
          .run(latch, strictPassed, funcPassed, ctrlPassed);
      }

      const snap = this.computeSnapshotInTx();
      verdict = {
        milestone: 'milestone-4-cell1-verdict',
        run_id: this.runId,
        strict_completion_passed: strictPassed,
        strict_completion_total: 14,
        functional_correctness_passed: funcPassed,
        functional_correctness_total: 14,
        clean_controls_passed: ctrlPassed,
        clean_controls_total: 4,
        calibration_latch: latch,
        cumulative_spend_usd: snap.cumulative_spend_usd,
        remaining_full_ceiling_usd: snap.remaining_full_ceiling_usd,
        timestamp_utc: nowUtc,
      };
      this.db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(this.db); } catch {}
      throw err;
    }

    writeJsonAtomic(join(this.runDir, 'milestone-4-cell1-verdict.json'), verdict);
    appendMilestoneLog(this.runDir, verdict);
    return verdict;
  }

  close(): void {
    if (this.closed) return;
    this.restorePaidLock();
    this.closed = true;
    this.db.close();
  }
}

function dbRollback(db: Database): void {
  db.exec('ROLLBACK');
}

export interface SequentialRunSessionExecutorInput {
  cell: Stage1CellScheduleSpec;
  caseId: string;
  kind: 'preflight' | 'blind_defect' | 'clean_control';
  w2MountSpec: W2ArmMountSpec;
  gstackMountDir: string | null;
  ledger: Stage1LaunchLedger;
}

export interface SequentialRunSessionExecutorOutput {
  exitCode: number;
  strictCompletion: boolean;
  functionalCorrectness: boolean;
  cleanControlPassed?: boolean;
  settledApiUsd: number;
}

export interface RunSequentialStage1PlanOptions {
  ledger: Stage1LaunchLedger;
  /** 14 blind defect IDs + 4 clean control IDs (defaults to BLIND-01..14 & CTRL-01..04). */
  blindDefectIds?: readonly string[];
  cleanControlIds?: readonly string[];
  /** Verified read-only W2 pure-JS dependency host mount directory. */
  w2HostMountDir: string;
  w2ExpectedManifestSha256: string;
  w2ContainerMountPath?: string;
  /** Verified read-only full unmodified gstack@5f8995cc2232 mount directory (used for Cells 2 & 4). */
  gstackHostMountDir: string;
  gstackExpectedManifestSha256?: string;
  /** Explicit loopback dry-run unlock flag (strictly 127.0.0.1 only). */
  allowLoopbackDryRun?: boolean;
  /** Injectable cooldown observer/sleeper (receives exact required cooldown seconds: 310 for CELL-2, 1860 for CELL-4). */
  sleepCooldownFn?: (seconds: number, cellId: Stage1CellId) => Promise<void> | void;
  /** Executes one session (preflight, blind defect, or clean control) after guard checks pass. */
  executeSession: (input: SequentialRunSessionExecutorInput) => Promise<SequentialRunSessionExecutorOutput>;
}

export interface RunSequentialStage1PlanResult {
  executed_cells: Stage1CellId[];
  cooldowns_applied: Array<{ cell_id: Stage1CellId; seconds: number }>;
  cell1_verdict: Milestone4Cell1Verdict;
  w2_minimal_mount: W2ArmMountSpec;
  w2_treatment_mount: W2ArmMountSpec;
  final_status: Stage1BudgetSnapshot;
  paid_lock_restored_in_finally: boolean;
}

/**
 * Orchestrates sequential CELL-1 -> calibration verdict -> (STOP_SATURATED | CELL-2 -> CELL-3 -> CELL-4)
 * with identical read-only W2 mounts across both arms, intact read-only gstack@5f8995cc2232 mount
 * verification for Cells 2 & 4, exact cooldown enforcement (310s / 1860s), single-use CELL-1 latch,
 * and unconditional finally restoration of paid_calls_locked = true.
 */
export async function runSequentialStage1Plan(
  opts: RunSequentialStage1PlanOptions,
): Promise<RunSequentialStage1PlanResult> {
  const blindIds =
    opts.blindDefectIds ?? Array.from({ length: 14 }, (_, i) => `BLIND-${String(i + 1).padStart(2, '0')}`);
  const ctrlIds =
    opts.cleanControlIds ?? Array.from({ length: 4 }, (_, i) => `CTRL-${String(i + 1).padStart(2, '0')}`);
  if (blindIds.length !== 14 || ctrlIds.length !== 4) {
    throw new Stage0IntegrityError('HE-STAGE1-CASE-COUNT', 'Plan requires exactly 14 blind defects and 4 clean controls');
  }

  // W2 arm-symmetry verification BEFORE unlocking or launching any cell
  const w2Minimal = buildArmW2MountSpec({
    arm: 'minimal_unaided',
    hostMountDir: opts.w2HostMountDir,
    containerMountPath: opts.w2ContainerMountPath,
    expectedManifestSha256: opts.w2ExpectedManifestSha256,
  });
  const w2Treatment = buildArmW2MountSpec({
    arm: 'shipped_gstack',
    hostMountDir: opts.w2HostMountDir,
    containerMountPath: opts.w2ContainerMountPath,
    expectedManifestSha256: opts.w2ExpectedManifestSha256,
  });
  assertW2ArmMountSymmetry(w2Minimal, w2Treatment);

  const expectedGstackHash = (opts.gstackExpectedManifestSha256 ?? PINNED_FULL_GSTACK_MANIFEST_SHA256).toLowerCase();
  const executedCells: Stage1CellId[] = [];
  const cooldownsApplied: Array<{ cell_id: Stage1CellId; seconds: number }> = [];
  let cell1Verdict: Milestone4Cell1Verdict | null = null;

  opts.ledger.unlockForExecution({ allowLoopbackDryRun: opts.allowLoopbackDryRun });
  try {
    const runOneCell = async (cell: Stage1CellScheduleSpec): Promise<void> => {
      if (cell.cooldown_before_cell_seconds > 0) {
        if (opts.sleepCooldownFn) {
          await opts.sleepCooldownFn(cell.cooldown_before_cell_seconds, cell.cell_id);
        }
        cooldownsApplied.push({ cell_id: cell.cell_id, seconds: cell.cooldown_before_cell_seconds });
      }
      if (cell.requires_gstack_mount) {
        const ro = verifyMountIsReadOnly(opts.gstackHostMountDir);
        if (!ro.readOnly) {
          throw new Stage0IntegrityError('HE-OPT-A-MOUNT-WRITABLE', `Treatment gstack mount is not read-only: ${ro.reason}`);
        }
        const m = computeFullMountManifest(opts.gstackHostMountDir);
        if (m.manifest_sha256.toLowerCase() !== expectedGstackHash) {
          throw new Stage0IntegrityError(
            'HE-OPT-A-MOUNT-HASH-MISMATCH',
            `Treatment gstack mount hash mismatch before ${cell.cell_id}`,
          );
        }
      }

      opts.ledger.beginCell(cell.cell_id);
      const w2Spec = cell.arm === 'minimal_unaided' ? w2Minimal : w2Treatment;
      const gstackDir = cell.requires_gstack_mount ? resolve(opts.gstackHostMountDir) : null;

      // 1 preflight + 14 blind defects + 4 clean controls = 19 sessions
      const sessionPlan: Array<{ caseId: string; kind: 'preflight' | 'blind_defect' | 'clean_control' }> = [
        { caseId: `${cell.cell_id}-PREFLIGHT`, kind: 'preflight' },
        ...blindIds.map((id) => ({ caseId: id, kind: 'blind_defect' as const })),
        ...ctrlIds.map((id) => ({ caseId: id, kind: 'clean_control' as const })),
      ];

      for (const s of sessionPlan) {
        const res = await opts.executeSession({
          cell,
          caseId: s.caseId,
          kind: s.kind,
          w2MountSpec: w2Spec,
          gstackMountDir: gstackDir,
          ledger: opts.ledger,
        });
        opts.ledger.recordCompletedSession({
          cellId: cell.cell_id,
          caseId: s.caseId,
          kind: s.kind,
          exitCode: res.exitCode,
          strictCompletion: res.strictCompletion,
          functionalCorrectness: res.functionalCorrectness,
          cleanControlPassed: res.cleanControlPassed,
          settledApiUsd: res.settledApiUsd,
        });
      }

      executedCells.push(cell.cell_id);
      if (cell.cell_id === 'CELL-1') {
        cell1Verdict = opts.ledger.finalizeCell1Calibration();
      } else {
        opts.ledger.completeCell(cell.cell_id);
      }
    };

    // Always run CELL-1 first (single-use)
    await runOneCell(STAGE1_CELL_SCHEDULE[0]!);
    if (!cell1Verdict) {
      throw new Stage0IntegrityError('HE-STAGE1-CELL1-INCOMPLETE', 'CELL-1 verdict missing after CELL-1 run');
    }

    if ((cell1Verdict as Milestone4Cell1Verdict).calibration_latch === 'CLEARED_FOR_CELLS_2_TO_4') {
      // Transition reserves cleanly for Cells 2..4 inside the $1,050 cumulative ceiling
      opts.ledger.setReserves({ execVmReserveUsd: 9.0, restartReserveUsd: 27.0 });
      await runOneCell(STAGE1_CELL_SCHEDULE[1]!); // CELL-2 (310s cooldown + intact gstack mount)
      await runOneCell(STAGE1_CELL_SCHEDULE[2]!); // CELL-3 (GPT-6.3 Astra store:false unaided)
      await runOneCell(STAGE1_CELL_SCHEDULE[3]!); // CELL-4 (1,860s cooldown + intact gstack mount)
    }
  } finally {
    // UNCONDITIONAL: restore paid_calls_locked = true on completion, STOP_SATURATED, abort, or error
    opts.ledger.restorePaidLock();
  }

  const finalStatus = opts.ledger.status();
  return {
    executed_cells: executedCells,
    cooldowns_applied: cooldownsApplied,
    cell1_verdict: cell1Verdict!,
    w2_minimal_mount: w2Minimal,
    w2_treatment_mount: w2Treatment,
    final_status: finalStatus,
    paid_lock_restored_in_finally: finalStatus.paid_calls_locked === true && STAGE1_PAID_CALLS_LOCKED === true,
  };
}

function parseStrictFiniteNonNegFlag(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !NUMBER_STR_RE.test(trimmed)) {
    throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-INVALID', `Malformed ${flagName} value "${raw}"`);
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || Number.isNaN(num) || num < 0) {
    throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-INVALID', `${flagName} must be finite and >= 0 (got "${raw}")`);
  }
  return roundMicroUsd(num);
}

export function parseRecoverPolicyRefusalCliArgs(argv: readonly string[]): RecoverStage1PolicyRefusalOptions {
  let ledgerPath = '';
  let stage0LedgerPath: string | undefined;
  let stage0ReservationId: string | undefined;
  let evidencePath = '';
  let caseId = '';
  let reservationId = '';
  let recoveryToken = '';
  let actualExecVmUsd: number | undefined;
  let additionalPrepInfraUsd: number | undefined;

  const takeValue = (flag: string, i: number): { val: string; nextIdx: number } => {
    const arg = argv[i]!;
    const eq = arg.indexOf('=');
    if (eq >= 0) return { val: arg.slice(eq + 1), nextIdx: i };
    if (i + 1 >= argv.length) {
      throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', `${flag} requires a value`);
    }
    return { val: argv[i + 1]!, nextIdx: i + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
    if (flag === '--ledger-path') {
      const r = takeValue(flag, i);
      ledgerPath = r.val;
      i = r.nextIdx;
    } else if (flag === '--stage0-ledger-path') {
      const r = takeValue(flag, i);
      stage0LedgerPath = r.val;
      i = r.nextIdx;
    } else if (flag === '--stage0-reservation-id') {
      const r = takeValue(flag, i);
      stage0ReservationId = r.val;
      i = r.nextIdx;
    } else if (flag === '--evidence-path') {
      const r = takeValue(flag, i);
      evidencePath = r.val;
      i = r.nextIdx;
    } else if (flag === '--case-id') {
      const r = takeValue(flag, i);
      caseId = r.val;
      i = r.nextIdx;
    } else if (flag === '--reservation-id') {
      const r = takeValue(flag, i);
      reservationId = r.val;
      i = r.nextIdx;
    } else if (flag === '--recovery-token') {
      const r = takeValue(flag, i);
      recoveryToken = r.val;
      i = r.nextIdx;
    } else if (flag === '--actual-exec-vm-usd') {
      const r = takeValue(flag, i);
      actualExecVmUsd = parseStrictFiniteNonNegFlag(r.val, '--actual-exec-vm-usd');
      i = r.nextIdx;
    } else if (flag === '--additional-prep-infra-usd') {
      const r = takeValue(flag, i);
      additionalPrepInfraUsd = parseStrictFiniteNonNegFlag(r.val, '--additional-prep-infra-usd');
      i = r.nextIdx;
    } else {
      throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', `Unknown recover-policy-refusal CLI flag: ${arg}`);
    }
  }

  if (!ledgerPath.trim()) throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', 'Missing required --ledger-path');
  if (!evidencePath.trim()) throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', 'Missing required --evidence-path');
  if (!caseId.trim()) throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', 'Missing required --case-id');
  if (!reservationId.trim()) throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', 'Missing required --reservation-id');
  if (!recoveryToken.trim()) throw new Stage0IntegrityError('HE-STAGE1-CLI-INVALID', 'Missing required --recovery-token');

  return {
    ledgerPath,
    ...(stage0LedgerPath ? { stage0LedgerPath } : {}),
    ...(stage0ReservationId ? { stage0ReservationId } : {}),
    evidencePath,
    caseId,
    reservationId,
    recoveryToken,
    ...(actualExecVmUsd !== undefined ? { actualExecVmUsd } : {}),
    ...(additionalPrepInfraUsd !== undefined ? { additionalPrepInfraUsd } : {}),
  };
}

function readStage1SnapshotDirect(db: Database, runtimePaidCallsLocked = false): Stage1BudgetSnapshot {
  const meta = db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any>;
  const settledRow = db
    .query("SELECT COALESCE(SUM(settled_usd), 0) AS s FROM reservations WHERE status = 'SETTLED'")
    .get() as { s: number };
  const refusalRow = db
    .query('SELECT COALESCE(SUM(amount_usd), 0) AS c FROM policy_refusal_charges')
    .get() as { c: number };
  const reservedRow = db
    .query("SELECT COALESCE(SUM(reserved_usd), 0) AS r FROM reservations WHERE status IN ('RESERVED', 'UNKNOWN_HALT')")
    .get() as { r: number };
  const cellRows = db.query('SELECT cell_id, status FROM cells').all() as Array<{ cell_id: Stage1CellId; status: string }>;
  const cellStatuses: Record<Stage1CellId, string> = {
    'CELL-1': 'PENDING',
    'CELL-2': 'PENDING',
    'CELL-3': 'PENDING',
    'CELL-4': 'PENDING',
  };
  for (const r of cellRows) cellStatuses[r.cell_id] = r.status;
  const termRows = db
    .query(
      'SELECT cell_id, case_id, termination_class, policy_code, reservation_id, conservative_refusal_charge_usd, reason, terminated_at_utc FROM terminated_cases ORDER BY cell_id, case_id',
    )
    .all() as Stage1TerminatedCaseSnapshot[];

  const prep = roundMicroUsd(Number(meta.prep_infra_usd));
  const settledApi = roundMicroUsd(Number(settledRow.s));
  const conservativeRefusalCharge = roundMicroUsd(Number(refusalRow.c));
  const settledVm = roundMicroUsd(Number(meta.settled_exec_vm_usd));
  const reservedInFlight = roundMicroUsd(Number(reservedRow.r));
  const execVmRes = roundMicroUsd(Number(meta.exec_vm_reserve_usd));
  const restartRes = roundMicroUsd(Number(meta.restart_reserve_usd));
  const cumulativeSpend = roundMicroUsd(prep + settledApi + conservativeRefusalCharge + settledVm);
  const totalCommitted = roundMicroUsd(cumulativeSpend + reservedInFlight + execVmRes + restartRes);
  const cell1Sub = roundMicroUsd(Number(meta.cell1_all_in_sublimit_usd));
  const fullCeil = roundMicroUsd(Number(meta.full_all_in_ceiling_usd));

  return {
    run_id: String(meta.run_id),
    prep_infra_usd: prep,
    cell1_all_in_sublimit_usd: cell1Sub,
    full_all_in_ceiling_usd: fullCeil,
    net_cell1_exec_cap_usd: roundMicroUsd(Number(meta.net_cell1_exec_cap_usd)),
    net_full_exec_cap_usd: roundMicroUsd(Number(meta.net_full_exec_cap_usd)),
    stage0_carryover_usd: 0,
    settled_api_usd: settledApi,
    conservative_refusal_charge_usd: conservativeRefusalCharge,
    settled_exec_vm_usd: settledVm,
    reserved_in_flight_usd: reservedInFlight,
    exec_vm_reserve_usd: execVmRes,
    restart_reserve_usd: restartRes,
    cumulative_spend_usd: cumulativeSpend,
    total_committed_usd: totalCommitted,
    remaining_cell1_sublimit_usd: roundMicroUsd(Math.max(0, cell1Sub - totalCommitted)),
    remaining_full_ceiling_usd: roundMicroUsd(Math.max(0, fullCeil - totalCommitted)),
    paid_calls_locked: Boolean(meta.paid_calls_locked) || runtimePaidCallsLocked,
    calibration_latch: (meta.calibration_latch as Stage1CalibrationLatch | null) ?? null,
    stopped: Boolean(meta.stopped),
    stop_code: meta.stop_code ?? null,
    stop_reason: meta.stop_reason ?? null,
    cell_statuses: cellStatuses,
    terminated_cases: termRows.map((tr) => ({
      ...tr,
      conservative_refusal_charge_usd: roundMicroUsd(Number(tr.conservative_refusal_charge_usd)),
    })),
  };
}

/**
 * Audited, deterministic, single-use recovery & monotonic VM/prep reconciliation
 * for an ALREADY-STOPPED Stage-1 launch ledger (and optional paired Stage-0
 * cell guard ledger) halted solely by an authenticated provider policy refusal.
 *
 * Strictly fail-closed on every precondition, enforces a UNIQUE SQLite single-use
 * recovery latch, preserves confirmed settled_api_usd unchanged while recording
 * the full open reservation under conservative_refusal_charge_usd, marks the
 * refused case permanently terminated (policy_abstention, strict=0, functional=0),
 * and ALWAYS preserves paid_calls_locked = true.
 */
export function recoverStoppedPolicyRefusalLedger(
  opts: RecoverStage1PolicyRefusalOptions,
): RecoverStage1PolicyRefusalResult {
  const token = opts.recoveryToken?.trim() ?? '';
  if (!token || token.length < 8 || !/^[A-Za-z0-9._:-]{8,128}$/.test(token)) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-RECOVERY-INVALID',
      'recoveryToken must be 8..128 chars matching /^[A-Za-z0-9._:-]+$/',
    );
  }
  const caseId = opts.caseId?.trim() ?? '';
  const reservationId = opts.reservationId?.trim() ?? '';
  if (!caseId || !reservationId) {
    throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-INVALID', 'caseId and reservationId must be non-empty');
  }

  // 1. Read-only evidence artifact verification & SHA-256 digest (NEVER modifies evidence file).
  const absEvidencePath = resolve(opts.evidencePath);
  if (!existsSync(absEvidencePath) || !statSync(absEvidencePath).isFile()) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-RECOVERY-EVIDENCE-MISSING',
      `Read-only evidence artifact not found: ${absEvidencePath}`,
    );
  }
  const evidenceSha256 = createHash('sha256').update(readFileSync(absEvidencePath)).digest('hex');

  // 2. Resolve Stage-1 SQLite path (accepts either stage1-driver.sqlite or containing runDir).
  const rawLedgerPath = resolve(opts.ledgerPath);
  if (!existsSync(rawLedgerPath)) {
    throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-LEDGER-MISSING', `Stage-1 ledger not found: ${rawLedgerPath}`);
  }
  const stage1DbPath = statSync(rawLedgerPath).isDirectory()
    ? join(rawLedgerPath, 'stage1-driver.sqlite')
    : rawLedgerPath;
  if (!existsSync(stage1DbPath) || !statSync(stage1DbPath).isFile()) {
    throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-LEDGER-MISSING', `Stage-1 SQLite file not found: ${stage1DbPath}`);
  }
  const stage1RunDir = dirname(stage1DbPath);

  // 3. Validate numeric reconciliation flags up front.
  const actualExecVmOpt =
    opts.actualExecVmUsd !== undefined ? validateNonNegUsd(opts.actualExecVmUsd, 'actualExecVmUsd') : undefined;
  const additionalPrepOpt =
    opts.additionalPrepInfraUsd !== undefined
      ? validateNonNegUsd(opts.additionalPrepInfraUsd, 'additionalPrepInfraUsd')
      : 0;

  // 4. Open optional Stage-0 cell guard ledger and pre-validate BEFORE mutating either DB.
  let stage0Enforcer: Stage0CostEnforcer | null = null;
  let absStage0LedgerPath: string | null = null;
  const stage0ResId = opts.stage0ReservationId?.trim() || reservationId;

  const db = new Database(stage1DbPath, { create: false, readwrite: true });
  db.exec('PRAGMA busy_timeout = 15000;');
  db.exec('PRAGMA synchronous = FULL;');

  try {
    const qc = db.query('PRAGMA quick_check').get() as { quick_check?: string } | null;
    if (!qc || qc.quick_check !== 'ok') {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-CORRUPT',
        `Stage-1 SQLite quick_check failed: ${String(qc?.quick_check)}`,
      );
    }
    ensureStage1V15Tables(db);

    // Pre-validate Stage-1 preconditions before touching Stage-0 or Stage-1.
    const preMeta = db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any> | null;
    if (!preMeta) {
      throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-CORRUPT', 'Stage-1 SQLite missing run_meta row');
    }
    if (!preMeta.stopped) {
      throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-NOT-STOPPED', 'Refusing recovery: Stage-1 ledger is not STOPPED');
    }
    if (preMeta.stop_code !== 'HE-STAGE1-UNKNOWN-COST') {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-WRONG-CODE',
        `Refusing recovery: Stage-1 stop_code must be HE-STAGE1-UNKNOWN-COST (got ${String(preMeta.stop_code)})`,
      );
    }
    const classifiedS1 = classifyAuthenticatedProviderPolicyRefusal({
      kind: 'stop_reason',
      stopReason: String(preMeta.stop_reason ?? ''),
    });
    if (!classifiedS1) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-NOT-POLICY-REFUSAL',
        'Refusing recovery: Stage-1 stop_reason does not pass strict authenticated provider policy-refusal classification',
      );
    }
    const existingLatch = db
      .query('SELECT recovery_token, reservation_id FROM recovery_audit WHERE recovery_token = ? OR reservation_id = ?')
      .get(token, reservationId) as { recovery_token: string; reservation_id: string } | null;
    if (existingLatch) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-ALREADY-USED',
        `Single-use recovery latch triggered: token or reservation (${existingLatch.reservation_id}) already recovered`,
      );
    }
    const resRow = db
      .query('SELECT * FROM reservations WHERE reservation_id = ?')
      .get(reservationId) as Record<string, any> | null;
    if (!resRow) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-RESERVATION-MISSING',
        `Refusing recovery: reservation_id "${reservationId}" not found in Stage-1 ledger`,
      );
    }
    if (String(resRow.case_id) !== caseId) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-CASE-MISMATCH',
        `Refusing recovery: reservation "${reservationId}" belongs to case "${String(resRow.case_id)}", not "${caseId}"`,
      );
    }
    if (resRow.status !== 'RESERVED' && resRow.status !== 'UNKNOWN_HALT') {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-RESERVATION-STATE',
        `Refusing recovery: reservation "${reservationId}" has non-open status "${String(resRow.status)}"`,
      );
    }
    const chargeUsd = roundMicroUsd(Number(resRow.reserved_usd));
    if (!Number.isFinite(chargeUsd) || chargeUsd <= 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-ZERO-AMOUNT',
        `Refusing recovery: reservation "${reservationId}" has non-positive reserved_usd (${String(resRow.reserved_usd)})`,
      );
    }
    const prevSettledVm = roundMicroUsd(Number(preMeta.settled_exec_vm_usd));
    const newSettledVm = actualExecVmOpt !== undefined ? actualExecVmOpt : prevSettledVm;
    if (newSettledVm + FLOAT_EPS < prevSettledVm) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-NONMONOTONIC',
        `Refusing recovery: --actual-exec-vm-usd ($${newSettledVm.toFixed(6)}) cannot be less than current settled_exec_vm_usd ($${prevSettledVm.toFixed(6)})`,
      );
    }
    const vmDeltaUsd = roundMicroUsd(newSettledVm - prevSettledVm);
    const prevPrep = roundMicroUsd(Number(preMeta.prep_infra_usd));
    const newPrep = roundMicroUsd(prevPrep + additionalPrepOpt);
    const cell1Sub = roundMicroUsd(Number(preMeta.cell1_all_in_sublimit_usd));
    const fullCeil = roundMicroUsd(Number(preMeta.full_all_in_ceiling_usd));
    if (newPrep >= cell1Sub - FLOAT_EPS || newPrep >= fullCeil - FLOAT_EPS) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-RECOVERY-CAP-EXCEEDED',
        `Refusing recovery: reconciled prep_infra_usd ($${newPrep.toFixed(6)}) exceeds ceiling`,
      );
    }
    const preSnap = readStage1SnapshotDirect(db);
    // Reclassifying reserved_in_flight -> conservative_refusal_charge keeps total_committed unchanged before VM + prep deltas.
    const projectedCommitted = roundMicroUsd(preSnap.total_committed_usd + vmDeltaUsd + additionalPrepOpt);
    if (projectedCommitted > fullCeil + FLOAT_EPS) {
      throw new Stage0BudgetExceededError(
        'HE-STAGE1-FULL-CEILING',
        `Refusing recovery: reconciled committed total ($${projectedCommitted.toFixed(6)}) exceeds full ceiling ($${fullCeil.toFixed(2)})`,
      );
    }
    if (String(resRow.cell_id) === 'CELL-1' && projectedCommitted > cell1Sub + FLOAT_EPS) {
      throw new Stage0BudgetExceededError(
        'HE-STAGE1-CELL1-SUBLIMIT',
        `Refusing recovery: CELL-1 reconciled committed total ($${projectedCommitted.toFixed(6)}) exceeds Cell-1 sublimit ($${cell1Sub.toFixed(2)})`,
      );
    }

    if (opts.stage0LedgerPath) {
      const rawS0 = resolve(opts.stage0LedgerPath);
      if (!existsSync(rawS0)) {
        throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-LEDGER-MISSING', `Stage-0 ledger path not found: ${rawS0}`);
      }
      const s0RunDir = statSync(rawS0).isDirectory() ? rawS0 : dirname(rawS0);
      const s0LockPath = join(s0RunDir, 'stage0-lock.json');
      if (!existsSync(s0LockPath)) {
        throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-LEDGER-MISSING', `Missing stage0-lock.json in ${s0RunDir}`);
      }
      const lockObj = JSON.parse(readFileSync(s0LockPath, 'utf8')) as { run_id?: string };
      if (!lockObj.run_id) {
        throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-CORRUPT', `Invalid stage0-lock.json in ${s0RunDir}`);
      }
      absStage0LedgerPath = join(s0RunDir, 'stage0-guard.sqlite');
      stage0Enforcer = Stage0CostEnforcer.open({ runDir: s0RunDir, runId: lockObj.run_id, resume: true });
      stage0Enforcer.validatePolicyRefusalRecoveryPreconditions({
        caseId,
        reservationId: stage0ResId,
        recoveryToken: token,
        evidencePath: absEvidencePath,
        evidenceSha256,
      });
    }

    // 5. Commit Stage-0 recovery first (if provided), then Stage-1 recovery atomically under BEGIN IMMEDIATE.
    let stage0Recovery: RecoverStage0PolicyRefusalResult | null = null;
    if (stage0Enforcer) {
      stage0Recovery = stage0Enforcer.recoverStoppedPolicyRefusal({
        caseId,
        reservationId: stage0ResId,
        recoveryToken: token,
        evidencePath: absEvidencePath,
        evidenceSha256,
      });
    }

    const recoveredAt = new Date().toISOString();
    const eventId = `evt-${randomUUID().slice(0, 12)}`;
    let auditRecord!: Stage1RecoveryAuditRecord;
    let stage1Before!: Stage1BudgetSnapshot;
    let stage1After!: Stage1BudgetSnapshot;
    let conversionInvariant!: Stage1RecoveryConversionInvariant;

    db.exec('BEGIN IMMEDIATE');
    try {
      const meta = db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any>;
      if (!meta.stopped || meta.stop_code !== 'HE-STAGE1-UNKNOWN-COST') {
        throw new Stage0IntegrityError('HE-STAGE1-RECOVERY-RACE', 'Stage-1 stopped state changed concurrently');
      }
      stage1Before = readStage1SnapshotDirect(db);
      const origStopCode = String(meta.stop_code);
      const origStopReason = String(meta.stop_reason ?? '');
      const cellId = String(resRow.cell_id) as Stage1CellId;
      const newNetCell1 = roundMicroUsd(cell1Sub - newPrep);
      const newNetFull = roundMicroUsd(fullCeil - newPrep);

      // Permanently convert open/halted reservation to conservative_refusal_charge_usd (ZERO change to settled_api_usd!).
      db.query(
        "UPDATE reservations SET status = 'POLICY_REFUSED_CHARGED', settled_usd = 0, settled_at_utc = ? WHERE reservation_id = ?",
      ).run(recoveredAt, reservationId);

      db.query(`
        INSERT INTO policy_refusal_charges (
          charge_id, reservation_id, cell_id, case_id, model_id, provider, policy_code, amount_usd, reason, source, created_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'audited_single_use_recovery', ?)
      `).run(
        `prc-${randomUUID().slice(0, 12)}`,
        reservationId,
        cellId,
        caseId,
        String(resRow.model_id),
        classifiedS1.provider,
        classifiedS1.policy_code,
        chargeUsd,
        origStopReason.slice(0, 400),
        recoveredAt,
      );

      db.query(`
        INSERT OR REPLACE INTO terminated_cases (
          cell_id, case_id, termination_class, policy_code, reservation_id, conservative_refusal_charge_usd, reason, terminated_at_utc
        ) VALUES (?, ?, 'policy_abstention', ?, ?, ?, ?, ?)
      `).run(cellId, caseId, classifiedS1.policy_code, reservationId, chargeUsd, origStopReason.slice(0, 400), recoveredAt);

      const inferredKind: 'preflight' | 'blind_defect' | 'clean_control' =
        Number(resRow.is_preflight) === 1 ? 'preflight' : caseId.startsWith('CTRL-') ? 'clean_control' : 'blind_defect';
      const confirmedCaseApi = db
        .query("SELECT COALESCE(SUM(settled_usd), 0) AS s FROM reservations WHERE cell_id = ? AND case_id = ? AND status = 'SETTLED'")
        .get(cellId, caseId) as { s: number };

      db.query(`
        INSERT OR REPLACE INTO sessions (
          cell_id, case_id, kind, exit_code, strict_completion, functional_correctness, clean_control_passed, settled_api_usd, completed_at_utc
        ) VALUES (?, ?, ?, 5, 0, 0, ?, ?, ?)
      `).run(
        cellId,
        caseId,
        inferredKind,
        inferredKind === 'clean_control' ? 0 : null,
        roundMicroUsd(Number(confirmedCaseApi.s)),
        recoveredAt,
      );

      // Apply monotonic VM true-up & incremental prep_infra_usd delta, clear stopped=0, and ALWAYS keep paid_calls_locked=1!
      db.query(`
        UPDATE run_meta
        SET settled_exec_vm_usd = ?,
            prep_infra_usd = ?,
            net_cell1_exec_cap_usd = ?,
            net_full_exec_cap_usd = ?,
            stopped = 0,
            stop_code = NULL,
            stop_reason = NULL,
            paid_calls_locked = 1
        WHERE id = 1
      `).run(newSettledVm, newPrep, newNetCell1, newNetFull);

      auditRecord = {
        recovery_token: token,
        reservation_id: reservationId,
        cell_id: cellId,
        case_id: caseId,
        original_stop_code: origStopCode,
        original_stop_reason: origStopReason,
        policy_code: classifiedS1.policy_code,
        conservative_refusal_charge_usd: chargeUsd,
        prev_settled_exec_vm_usd: prevSettledVm,
        new_settled_exec_vm_usd: newSettledVm,
        vm_true_up_delta_usd: vmDeltaUsd,
        prev_prep_infra_usd: prevPrep,
        new_prep_infra_usd: newPrep,
        prep_delta_usd: additionalPrepOpt,
        evidence_path: absEvidencePath,
        evidence_sha256: evidenceSha256,
        stage0_ledger_path: absStage0LedgerPath,
        recovered_at_utc: recoveredAt,
      };

      db.query(`
        INSERT INTO recovery_audit (
          recovery_token, reservation_id, cell_id, case_id, original_stop_code, original_stop_reason,
          policy_code, conservative_refusal_charge_usd, prev_settled_exec_vm_usd, new_settled_exec_vm_usd,
          vm_true_up_delta_usd, prev_prep_infra_usd, new_prep_infra_usd, prep_delta_usd,
          evidence_path, evidence_sha256, stage0_ledger_path, recovered_at_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        auditRecord.recovery_token,
        auditRecord.reservation_id,
        auditRecord.cell_id,
        auditRecord.case_id,
        auditRecord.original_stop_code,
        auditRecord.original_stop_reason,
        auditRecord.policy_code,
        auditRecord.conservative_refusal_charge_usd,
        auditRecord.prev_settled_exec_vm_usd,
        auditRecord.new_settled_exec_vm_usd,
        auditRecord.vm_true_up_delta_usd,
        auditRecord.prev_prep_infra_usd,
        auditRecord.new_prep_infra_usd,
        auditRecord.prep_delta_usd,
        auditRecord.evidence_path,
        auditRecord.evidence_sha256,
        auditRecord.stage0_ledger_path,
        auditRecord.recovered_at_utc,
      );

      stage1After = readStage1SnapshotDirect(db);
      const reservedDelta = roundMicroUsd(stage1After.reserved_in_flight_usd - stage1Before.reserved_in_flight_usd);
      const refusalDelta = roundMicroUsd(
        stage1After.conservative_refusal_charge_usd - stage1Before.conservative_refusal_charge_usd,
      );
      const settledApiDelta = roundMicroUsd(stage1After.settled_api_usd - stage1Before.settled_api_usd);
      const cumulativeDelta = roundMicroUsd(stage1After.cumulative_spend_usd - stage1Before.cumulative_spend_usd);
      const totalCommittedDelta = roundMicroUsd(stage1After.total_committed_usd - stage1Before.total_committed_usd);
      const netConversionCommittedDelta = roundMicroUsd(totalCommittedDelta - vmDeltaUsd - additionalPrepOpt);

      if (
        Math.abs(netConversionCommittedDelta) > FLOAT_EPS ||
        Math.abs(settledApiDelta) > FLOAT_EPS ||
        Math.abs(reservedDelta + refusalDelta) > FLOAT_EPS ||
        Math.abs(refusalDelta - chargeUsd) > FLOAT_EPS
      ) {
        throw new Stage0IntegrityError(
          'HE-STAGE1-RECOVERY-DOUBLE-COUNT',
          `Zero-double-count conversion invariant violated (net_conversion=${netConversionCommittedDelta.toFixed(6)}, settled_api_delta=${settledApiDelta.toFixed(6)}, reserved_delta=${reservedDelta.toFixed(6)}, refusal_delta=${refusalDelta.toFixed(6)})`,
        );
      }

      conversionInvariant = {
        reserved_in_flight_before_usd: stage1Before.reserved_in_flight_usd,
        reserved_in_flight_after_usd: stage1After.reserved_in_flight_usd,
        reserved_in_flight_delta_usd: reservedDelta,
        conservative_refusal_charge_before_usd: stage1Before.conservative_refusal_charge_usd,
        conservative_refusal_charge_after_usd: stage1After.conservative_refusal_charge_usd,
        conservative_refusal_charge_delta_usd: refusalDelta,
        settled_api_before_usd: stage1Before.settled_api_usd,
        settled_api_after_usd: stage1After.settled_api_usd,
        settled_api_delta_usd: settledApiDelta,
        cumulative_spend_before_usd: stage1Before.cumulative_spend_usd,
        cumulative_spend_after_usd: stage1After.cumulative_spend_usd,
        cumulative_spend_delta_usd: cumulativeDelta,
        total_committed_before_usd: stage1Before.total_committed_usd,
        total_committed_after_usd: stage1After.total_committed_usd,
        total_committed_delta_usd: totalCommittedDelta,
        vm_true_up_delta_usd: vmDeltaUsd,
        prep_delta_usd: additionalPrepOpt,
        net_conversion_committed_delta_usd: netConversionCommittedDelta,
        zero_double_count_verified: true,
      };

      if (stage1After.total_committed_usd > stage1After.full_all_in_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-FULL-CEILING',
          `Post-recovery committed total ($${stage1After.total_committed_usd.toFixed(6)}) exceeds ceiling`,
        );
      }

      db.query(`
        INSERT INTO audit_events (event_id, event_type, cell_id, case_id, reservation_id, payload_json, created_at_utc)
        VALUES (?, 'POLICY_REFUSAL_RECOVERY_COMPLETED', ?, ?, ?, ?, ?)
      `).run(eventId, cellId, caseId, reservationId, JSON.stringify({ audit_record: auditRecord, stage1_snapshot_after: stage1After }), recoveredAt);

      db.exec('COMMIT');
    } catch (err) {
      try { dbRollback(db); } catch {}
      throw err;
    }

    const safeTokenFile = token.replace(/[^A-Za-z0-9._-]/g, '_');
    const receiptPath = join(stage1RunDir, `recovery-receipt-${safeTokenFile}.json`);
    const result: RecoverStage1PolicyRefusalResult = {
      schema: 'stage1-policy-refusal-recovery-receipt/1',
      run_id: stage1After.run_id,
      ledger_path: stage1DbPath,
      stage0_ledger_path: absStage0LedgerPath,
      audit_record: auditRecord,
      conversion_invariant: conversionInvariant,
      stage1_snapshot_before: stage1Before,
      stage1_snapshot_after: stage1After,
      stage0_recovery: stage0Recovery,
      paid_calls_locked: stage1After.paid_calls_locked === true,
      stage1_code_lock_active: STAGE1_PAID_CALLS_LOCKED,
      receipt_path: receiptPath,
    };

    writeJsonAtomic(receiptPath, result);
    appendAuditEventLog(stage1RunDir, {
      event_type: 'POLICY_REFUSAL_RECOVERY_COMPLETED',
      event_id: eventId,
      ...result,
    });
    return result;
  } finally {
    if (stage0Enforcer) {
      stage0Enforcer.close();
    }
    db.close();
  }
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (sub === 'recover-policy-refusal') {
    try {
      const parsed = parseRecoverPolicyRefusalCliArgs(argv.slice(1));
      const res = recoverStoppedPolicyRefusalLedger(parsed);
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(0);
    } catch (err) {
      const code = (err as { code?: string })?.code ?? 'HE-STAGE1-RECOVERY-FAILED';
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(JSON.stringify({ ok: false, code, error: msg }) + '\n');
      process.exit(22);
    }
  } else {
    process.stderr.write(
      JSON.stringify({
        ok: false,
        code: 'HE-STAGE1-CLI-USAGE',
        error: 'Supported CLI subcommand: recover-policy-refusal --ledger-path <p> --evidence-path <p> --case-id <id> --reservation-id <id> --recovery-token <tok> [--stage0-ledger-path <p>] [--stage0-reservation-id <id>] [--actual-exec-vm-usd <usd>] [--additional-prep-infra-usd <usd>]',
      }) + '\n',
    );
    process.exit(2);
  }
}

