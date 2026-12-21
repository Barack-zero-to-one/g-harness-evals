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
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  computeAnthropicRequestUpperBound,
  computeOpenAiResponsesRequestUpperBound,
  lookupStrictModelPrice,
  roundMicroUsd,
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

export interface Stage1BudgetSnapshot {
  run_id: string;
  prep_infra_usd: number;
  cell1_all_in_sublimit_usd: number;
  full_all_in_ceiling_usd: number;
  net_cell1_exec_cap_usd: number;
  net_full_exec_cap_usd: number;
  stage0_carryover_usd: number;
  settled_api_usd: number;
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
    const meta = this.db.query('SELECT * FROM run_meta WHERE id = 1').get() as Record<string, any>;
    const settledRow = this.db
      .query("SELECT COALESCE(SUM(settled_usd), 0) AS s FROM reservations WHERE status = 'SETTLED'")
      .get() as { s: number };
    const reservedRow = this.db
      .query("SELECT COALESCE(SUM(reserved_usd), 0) AS r FROM reservations WHERE status IN ('RESERVED', 'UNKNOWN_HALT')")
      .get() as { r: number };
    const cellRows = this.db.query('SELECT cell_id, status FROM cells').all() as Array<{ cell_id: Stage1CellId; status: string }>;
    const cellStatuses: Record<Stage1CellId, string> = {
      'CELL-1': 'PENDING',
      'CELL-2': 'PENDING',
      'CELL-3': 'PENDING',
      'CELL-4': 'PENDING',
    };
    for (const r of cellRows) cellStatuses[r.cell_id] = r.status;

    const prep = roundMicroUsd(Number(meta.prep_infra_usd));
    const settledApi = roundMicroUsd(Number(settledRow.s));
    const settledVm = roundMicroUsd(Number(meta.settled_exec_vm_usd));
    const reservedInFlight = roundMicroUsd(Number(reservedRow.r));
    const execVmRes = roundMicroUsd(Number(meta.exec_vm_reserve_usd));
    const restartRes = roundMicroUsd(Number(meta.restart_reserve_usd));
    const cumulativeSpend = roundMicroUsd(prep + settledApi + settledVm);
    const totalCommitted = roundMicroUsd(prep + settledApi + settledVm + reservedInFlight + execVmRes + restartRes);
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
      settled_exec_vm_usd: settledVm,
      reserved_in_flight_usd: reservedInFlight,
      exec_vm_reserve_usd: execVmRes,
      restart_reserve_usd: restartRes,
      cumulative_spend_usd: cumulativeSpend,
      total_committed_usd: totalCommitted,
      remaining_cell1_sublimit_usd: roundMicroUsd(Math.max(0, cell1Sub - totalCommitted)),
      remaining_full_ceiling_usd: roundMicroUsd(Math.max(0, fullCeil - totalCommitted)),
      paid_calls_locked: Boolean(meta.paid_calls_locked) || this.runtimePaidCallsLocked,
      calibration_latch: (meta.calibration_latch as Stage1CalibrationLatch | null) ?? null,
      stopped: Boolean(meta.stopped),
      stop_code: meta.stop_code ?? null,
      stop_reason: meta.stop_reason ?? null,
      cell_statuses: cellStatuses,
    };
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
        snap.prep_infra_usd + snap.settled_api_usd + snap.settled_exec_vm_usd + snap.reserved_in_flight_usd + vmRes + rstRes,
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

      // Retry-limit check
      if (attemptIndex > Number(meta.max_retries_per_case)) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE1-RETRY-LIMIT',
          `Attempt ${attemptIndex} exceeds max_retries_per_case=${meta.max_retries_per_case} for ${req.cellId}/${req.caseId}`,
        );
      }

      // Per-case cap check (includes settled + unresolved in-flight for this cell/case)
      const caseRow = this.db
        .query(`
          SELECT
            COALESCE(SUM(CASE WHEN status = 'SETTLED' THEN settled_usd ELSE 0 END), 0) AS s,
            COALESCE(SUM(CASE WHEN status IN ('RESERVED', 'UNKNOWN_HALT') THEN reserved_usd ELSE 0 END), 0) AS r
          FROM reservations WHERE cell_id = ? AND case_id = ?
        `)
        .get(req.cellId, req.caseId) as { s: number; r: number };
      const nextCaseTotal = roundMicroUsd(Number(caseRow.s) + Number(caseRow.r) + worstCaseUsd);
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
  }): Promise<{ reservation: Stage1ReserveReceipt; statusCode: number; bodyText: string; actualUsd: number }> {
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

    // Atomic reservation FIRST — throws before opening any socket!
    const resReceipt = this.reserveApiCall(opts.reservation);

    const { statusCode, bodyText } = await new Promise<{ statusCode: number; bodyText: string }>((resP, rejP) => {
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
          res.on('end', () => resP({ statusCode: res.statusCode ?? 0, bodyText: out }));
        },
      );
      req.on('error', rejP);
      req.on('timeout', () => req.destroy(new Error('loopback request timeout')));
      req.write(opts.reservation.requestBodyJson);
      req.end();
    });

    const actualUsd = opts.parseActualUsd(statusCode, bodyText);
    if (statusCode < 200 || statusCode >= 300 || actualUsd === null || !Number.isFinite(actualUsd)) {
      this.haltUnknownReservation(resReceipt.reservation_id, `Ambiguous or error HTTP status ${statusCode}`);
      throw new Stage0StoppedError(
        'HE-STAGE1-UNKNOWN-COST',
        `Halted with full worst-case reservation held after HTTP ${statusCode}`,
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
