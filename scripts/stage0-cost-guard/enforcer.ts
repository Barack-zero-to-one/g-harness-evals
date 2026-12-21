/**
 * Shared $100.00 hard-ceiling fail-closed cost enforcer for single-baseline evaluation.
 *
 * Durability and concurrency guarantees:
 * - Reuses runner/ledger/budget-ledger.ts (BudgetRun, verifyLedger, ledgerStatus)
 *   for WAL synchronous=FULL SQLite lease accounting.
 * - Serializes every reservation, settlement, overhead charge, and permanent
 *   STOPPED latch through a single SQLite WAL synchronous=FULL guard database
 *   under BEGIN IMMEDIATE transactions (lock order: stage0-guard.sqlite -> ledger.sqlite),
 *   preventing multi-process double-dispatch races and lost updates.
 * - Anchors immutable run bounds in stage0-lock.json created once with O_CREAT|O_EXCL;
 *   a restart cannot reset spend, mutate caps, or swap/delete SQLite or lock files.
 * - Enforces STAGE0_PAID_CALLS_LOCKED = true + runtime globalThis.fetch throw guard
 *   so zero billable calls can fire while the code lock is active.
 */

import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BudgetExceededError,
  BudgetRun,
  closeLedgers,
  ledgerStatus,
  verifyLedger,
} from '../../runner/ledger/budget-ledger.ts';
import {
  assertFiniteNonNegInt,
  assertFiniteNonNegUsd,
  ceilMicroUsd,
  computeSettledApiCostUsd,
  computeWorstCaseReservationUsd,
  getPricingTableIdentity,
  lookupStrictModelPrice,
  roundMicroUsd,
} from './pricing.ts';
import {
  STAGE0_DEFAULT_CONFIG,
  classifyAuthenticatedProviderPolicyRefusal,
  STAGE0_LOCK_SCHEMA,
  STAGE0_PAID_CALLS_LOCKED,
  STAGE0_STATUS_SCHEMA,
  Stage0BudgetExceededError,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  type CaseBudgetSnapshot,
  type EnforcerStatus,
  type HaltUnknownCostInput,
  type HaltUnknownCostResult,
  type LiveDispatchCheck,
  type OpenEnforcerOptions,
  type OverheadCategory,
  type RecordVmOverheadInput,
  type RecordVmOverheadResult,
  type RecoverStage0PolicyRefusalInput,
  type RecoverStage0PolicyRefusalResult,
  type ReserveInput,
  type ReserveResult,
  type SettleInput,
  type SettleResult,
  type Stage0EnforcerConfig,
  type Stage0LockRecord,
  type TerminatedCaseSnapshot,
} from './types.ts';

const FLOAT_EPS = 1e-9;
const BUSY_TIMEOUT_MS = 15_000;
const FETCH_GUARD_SYMBOL = Symbol.for('stage0-cost-guard.offline-fetch-guard');

const VALID_OVERHEAD_CATEGORIES = new Set<OverheadCategory>([
  'vm_compute',
  'host_overhead',
  'provider_fee',
  'retry_overhead',
  'other',
]);

/**
 * Installs an unconditional globalThis.fetch throw guard while
 * STAGE0_PAID_CALLS_LOCKED === true so no offline test, CLI, or wrapper path
 * can issue an accidental network request. Returns an idempotent restore callback.
 */
export function installOfflineFetchGuard(): () => void {
  if (!STAGE0_PAID_CALLS_LOCKED) {
    return () => {};
  }
  const current = globalThis.fetch as unknown as Record<symbol, unknown> | undefined;
  if (current && current[FETCH_GUARD_SYMBOL] === true) {
    return () => {};
  }
  const prevFetch = globalThis.fetch;
  const guarded = ((input?: unknown) => {
    const target =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input && typeof input === 'object' && 'url' in input
            ? String((input as { url: unknown }).url)
            : 'unknown';
    throw new Stage0PaidCallsLockedError(
      `Forbidden network fetch attempted while STAGE0_PAID_CALLS_LOCKED=true (target=${target}).`,
    );
  }) as unknown as typeof fetch;
  (guarded as unknown as Record<symbol, unknown>)[FETCH_GUARD_SYMBOL] = true;
  globalThis.fetch = guarded;
  return () => {
    if (globalThis.fetch === guarded) {
      globalThis.fetch = prevFetch;
    }
  };
}

/**
 * Hard code-level paid-call lock. Refuses any live dispatch while
 * STAGE0_PAID_CALLS_LOCKED === true regardless of caller flags or tokens.
 */
export function assertStage0LiveCallsUnlocked(check: LiveDispatchCheck): void {
  if (check.mode === 'offline') {
    return;
  }
  if (STAGE0_PAID_CALLS_LOCKED) {
    throw new Stage0PaidCallsLockedError(
      `Live paid execution refused: STAGE0_PAID_CALLS_LOCKED=true is active (provider=${check.provider ?? 'unknown'}, model=${check.modelId ?? 'unknown'}). Zero billable calls are permitted until the code lock is explicitly lifted.`,
    );
  }
  if (!check.authorizationToken || check.authorizationToken.trim().length < 16) {
    throw new Stage0PaidCallsLockedError('Live paid execution refused: missing valid authorization token.');
  }
}

interface MetaRow {
  id: number;
  run_id: string;
  guard_db_path: string;
  ledger_path: string;
  hard_ceiling_usd: number;
  max_case_usd: number;
  preflight_cap_usd: number;
  vm_overhead_budget_usd: number;
  case_count: number;
  max_turns_per_case: number;
  max_wall_seconds_per_case: number;
  max_output_tokens_per_call: number;
  max_task_retries: number;
  max_transport_retries_per_call: number;
  allowed_models_json: string;
  wire_effort: string;
  pricing_table_file: string;
  pricing_table_sha256: string;
  stopped: number;
  stop_code: string | null;
  stop_reason: string | null;
  stopped_at: string | null;
  stop_trigger_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ReservationRow {
  id: string;
  ledger_entry_id: string | null;
  case_id: string;
  is_preflight: number;
  is_retry: number;
  model_id: string;
  reserved_api_usd: number;
  reserved_vm_usd: number;
  reserved_total_usd: number;
  actual_api_usd: number | null;
  actual_vm_usd: number | null;
  actual_total_usd: number | null;
  status: 'reserved' | 'reconciled' | 'charged-reservation' | 'overage-reconciled' | 'unbilled-zero';
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  description: string;
  created_at: string;
  settled_at: string | null;
}

function nowIso(): string {
  return new Date().toISOString();
}

function writeLockExclusive(lockPath: string, record: Stage0LockRecord): void {
  const bytes = Buffer.from(JSON.stringify(record, null, 2) + '\n', 'utf8');
  let fd: number;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (err) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LOCK-001',
      `Refusing fresh init: lock file already exists at ${lockPath} (${err instanceof Error ? err.message : String(err)}). Use resume=true; restarts cannot create spending authority.`,
    );
  }
  try {
    writeSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readLockStrict(lockPath: string): Stage0LockRecord {
  if (!existsSync(lockPath)) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-INTEGRITY-001',
      `Resume refused: missing immutable lock file ${lockPath}. A deleted or swapped lock file fails closed.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (err) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-INTEGRITY-001',
      `Resume refused: unreadable lock file ${lockPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Stage0IntegrityError('HE-STAGE0-INTEGRITY-001', `Resume refused: invalid lock record in ${lockPath}`);
  }
  const rec = parsed as Stage0LockRecord;
  if (rec.schema !== STAGE0_LOCK_SCHEMA) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-INTEGRITY-001',
      `Resume refused: unexpected lock schema ${String((rec as { schema?: unknown }).schema)} (expected ${STAGE0_LOCK_SCHEMA})`,
    );
  }
  return rec;
}

function openGuardDb(dbPath: string, isFresh: boolean): Database {
  const db = new Database(dbPath, { create: isFresh, strict: false });
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
  if (isFresh) {
    db.exec('PRAGMA journal_mode = WAL');
  }
  db.exec('PRAGMA synchronous = FULL');
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

function initSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      run_id TEXT NOT NULL,
      guard_db_path TEXT NOT NULL,
      ledger_path TEXT NOT NULL,
      hard_ceiling_usd REAL NOT NULL,
      max_case_usd REAL NOT NULL,
      preflight_cap_usd REAL NOT NULL,
      vm_overhead_budget_usd REAL NOT NULL,
      case_count INTEGER NOT NULL,
      max_turns_per_case INTEGER NOT NULL,
      max_wall_seconds_per_case INTEGER NOT NULL,
      max_output_tokens_per_call INTEGER NOT NULL,
      max_task_retries INTEGER NOT NULL,
      max_transport_retries_per_call INTEGER NOT NULL,
      allowed_models_json TEXT NOT NULL,
      wire_effort TEXT NOT NULL,
      pricing_table_file TEXT NOT NULL,
      pricing_table_sha256 TEXT NOT NULL,
      stopped INTEGER NOT NULL DEFAULT 0 CHECK (stopped IN (0, 1)),
      stop_code TEXT,
      stop_reason TEXT,
      stopped_at TEXT,
      stop_trigger_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reservations (
      id TEXT PRIMARY KEY,
      ledger_entry_id TEXT,
      case_id TEXT NOT NULL,
      is_preflight INTEGER NOT NULL CHECK (is_preflight IN (0, 1)),
      is_retry INTEGER NOT NULL CHECK (is_retry IN (0, 1)),
      model_id TEXT NOT NULL,
      reserved_api_usd REAL NOT NULL,
      reserved_vm_usd REAL NOT NULL,
      reserved_total_usd REAL NOT NULL,
      actual_api_usd REAL,
      actual_vm_usd REAL,
      actual_total_usd REAL,
      status TEXT NOT NULL CHECK (status IN ('reserved','reconciled','charged-reservation','overage-reconciled','unbilled-zero')),
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      cache_write_tokens INTEGER,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL,
      settled_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_reservations_case ON reservations (case_id);
    CREATE INDEX IF NOT EXISTS idx_reservations_status ON reservations (status);

    CREATE TABLE IF NOT EXISTS overhead_charges (
      id TEXT PRIMARY KEY,
      idempotency_key TEXT UNIQUE,
      case_id TEXT,
      category TEXT NOT NULL,
      amount_usd REAL NOT NULL,
      description TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS unknown_liabilities (
      id TEXT PRIMARY KEY,
      reservation_id TEXT,
      case_id TEXT,
      amount_usd REAL NOT NULL,
      code TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  ensurePolicyRefusalTables(db);
}

function ensurePolicyRefusalTables(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS policy_refusal_charges (
      id TEXT PRIMARY KEY,
      reservation_id TEXT NOT NULL UNIQUE,
      case_id TEXT NOT NULL,
      model_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      amount_usd REAL NOT NULL,
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_policy_refusal_charges_case ON policy_refusal_charges (case_id);

    CREATE TABLE IF NOT EXISTS terminated_cases (
      case_id TEXT PRIMARY KEY,
      reason_code TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      reservation_id TEXT NOT NULL,
      conservative_charge_usd REAL NOT NULL,
      reason TEXT NOT NULL,
      terminated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS recovery_audit (
      recovery_token TEXT PRIMARY KEY,
      reservation_id TEXT NOT NULL UNIQUE,
      case_id TEXT NOT NULL,
      original_stop_code TEXT NOT NULL,
      original_stop_reason TEXT NOT NULL,
      policy_code TEXT NOT NULL,
      conservative_refusal_charge_usd REAL NOT NULL,
      evidence_path TEXT NOT NULL,
      evidence_sha256 TEXT NOT NULL,
      recovered_at TEXT NOT NULL
    );
  `);
}

function validateConfig(cfg: Stage0EnforcerConfig): void {
  if (!Number.isFinite(cfg.hardCeilingUsd) || cfg.hardCeilingUsd <= 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `hardCeilingUsd must be > 0 (got ${String(cfg.hardCeilingUsd)})`);
  }
  if (!Number.isFinite(cfg.maxCaseUsd) || cfg.maxCaseUsd <= 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `maxCaseUsd must be > 0 (got ${String(cfg.maxCaseUsd)})`);
  }
  if (!Number.isFinite(cfg.preflightCapUsd) || cfg.preflightCapUsd <= 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `preflightCapUsd must be > 0 (got ${String(cfg.preflightCapUsd)})`);
  }
  if (!Number.isFinite(cfg.vmOverheadBudgetUsd) || cfg.vmOverheadBudgetUsd < 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `vmOverheadBudgetUsd must be >= 0 (got ${String(cfg.vmOverheadBudgetUsd)})`);
  }
  if (!Number.isInteger(cfg.caseCount) || cfg.caseCount < 1) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `caseCount must be integer >= 1 (got ${String(cfg.caseCount)})`);
  }
  if (!Number.isInteger(cfg.maxTurnsPerCase) || cfg.maxTurnsPerCase < 1) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `maxTurnsPerCase must be integer >= 1`);
  }
  if (!Number.isInteger(cfg.maxOutputTokensPerCall) || cfg.maxOutputTokensPerCall < 1) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `maxOutputTokensPerCall must be integer >= 1`);
  }
  if (!Number.isInteger(cfg.maxTaskRetries) || cfg.maxTaskRetries < 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `maxTaskRetries must be integer >= 0`);
  }
  if (!Number.isInteger(cfg.maxTransportRetriesPerCall) || cfg.maxTransportRetriesPerCall < 0) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', `maxTransportRetriesPerCall must be integer >= 0`);
  }
  const plannedMaxUsd = cfg.caseCount * cfg.maxCaseUsd + cfg.preflightCapUsd + cfg.vmOverheadBudgetUsd;
  if (plannedMaxUsd > cfg.hardCeilingUsd + FLOAT_EPS) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-CONFIG-002',
      `Planned mathematical ceiling ($${plannedMaxUsd.toFixed(4)} = ${cfg.caseCount} x $${cfg.maxCaseUsd.toFixed(2)} + $${cfg.preflightCapUsd.toFixed(2)} preflight + $${cfg.vmOverheadBudgetUsd.toFixed(2)} VM) exceeds hardCeilingUsd ($${cfg.hardCeilingUsd.toFixed(2)}).`,
    );
  }
  if (!cfg.allowedModels.length) {
    throw new Stage0IntegrityError('HE-STAGE0-CONFIG-001', 'allowedModels must include at least one priced provider:model');
  }
  for (const modelId of cfg.allowedModels) {
    // Throws Stage0StoppedError (HE-STAGE0-UNKNOWN-PRICE) if missing from prices-2026-12-11.json.
    lookupStrictModelPrice(modelId);
  }
}

export class Stage0CostEnforcer {
  private closed = false;

  private constructor(
    readonly runDir: string,
    readonly runId: string,
    readonly lockPath: string,
    readonly guardDbPath: string,
    readonly ledgerPath: string,
    private readonly db: Database,
    private readonly budgetRun: BudgetRun,
  ) {}

  static paths(runDir: string): { runDir: string; lockPath: string; guardDbPath: string; ledgerPath: string } {
    const abs = resolve(runDir);
    return {
      runDir: abs,
      lockPath: join(abs, 'stage0-lock.json'),
      guardDbPath: join(abs, 'stage0-guard.sqlite'),
      ledgerPath: join(abs, 'ledger.sqlite'),
    };
  }

  /**
   * Open a fresh or resumed Stage-0 cost enforcer.
   * - Fresh (resume=false): refuses if lock, guard DB, or ledger already exists.
   * - Resume (resume=true): verifies lock + guard DB + ledger integrity, blocks
   *   path/DB swaps and cap mutations, and preserves all open reservations and STOPPED latch.
   */
  static open(opts: OpenEnforcerOptions): Stage0CostEnforcer {
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(opts.runId)) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-CONFIG-001',
        `invalid runId ${JSON.stringify(opts.runId)}: must match /^[A-Za-z0-9._:-]{1,128}$/`,
      );
    }
    const { runDir, lockPath, guardDbPath, ledgerPath } = Stage0CostEnforcer.paths(opts.runDir);
    const pricingId = getPricingTableIdentity();

    if (opts.resume) {
      const lock = readLockStrict(lockPath);
      if (lock.run_id !== opts.runId) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: runId mismatch (lock has ${JSON.stringify(lock.run_id)}, requested ${JSON.stringify(opts.runId)}).`,
        );
      }
      if (resolve(lock.guard_db_path) !== guardDbPath || resolve(lock.ledger_path) !== ledgerPath) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: database path swap detected (lock points to ${lock.guard_db_path} / ${lock.ledger_path}).`,
        );
      }
      if (!existsSync(guardDbPath)) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: missing guard SQLite database ${guardDbPath}. Deleting SQLite cannot recreate spending authority.`,
        );
      }
      if (!existsSync(ledgerPath)) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: missing ledger SQLite database ${ledgerPath}. Deleting SQLite cannot recreate spending authority.`,
        );
      }
      if (lock.pricing_table_sha256 !== pricingId.sha256) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: pricing table sha256 drift (lock=${lock.pricing_table_sha256}, current=${pricingId.sha256}).`,
        );
      }

      // If caller passed config overrides on resume, refuse any cap mutation.
      if (opts.config) {
        if (
          opts.config.hardCeilingUsd !== undefined &&
          Math.abs(opts.config.hardCeilingUsd - lock.hard_ceiling_usd) > FLOAT_EPS
        ) {
          throw new Stage0IntegrityError(
            'HE-STAGE0-INTEGRITY-001',
            `Resume refused: hardCeilingUsd mutation blocked (locked=${lock.hard_ceiling_usd}, requested=${opts.config.hardCeilingUsd}).`,
          );
        }
        if (
          opts.config.maxCaseUsd !== undefined &&
          Math.abs(opts.config.maxCaseUsd - lock.max_case_usd) > FLOAT_EPS
        ) {
          throw new Stage0IntegrityError(
            'HE-STAGE0-INTEGRITY-001',
            `Resume refused: maxCaseUsd mutation blocked (locked=${lock.max_case_usd}, requested=${opts.config.maxCaseUsd}).`,
          );
        }
      }

      // verifyLedger opens SQLite read-only without busy_timeout; retry only transient SQLITE_BUSY during concurrent process opens.
      let ledgerCheck = verifyLedger(ledgerPath);
      for (
        let attempt = 0;
        !ledgerCheck.ok &&
        attempt < 20 &&
        ledgerCheck.problems.every((p) => /SQLITE_BUSY|database is locked/i.test(p));
        attempt++
      ) {
        Bun.sleepSync(25);
        ledgerCheck = verifyLedger(ledgerPath);
      }
      if (!ledgerCheck.ok) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: ledger verification failed (${ledgerCheck.problems.join('; ')}).`,
        );
      }

      let db: Database;
      try {
        db = openGuardDb(guardDbPath, false);
        const qc = db.query('PRAGMA quick_check').get() as { quick_check?: string } | null;
        if (!qc || qc.quick_check !== 'ok') {
          db.close();
          throw new Stage0IntegrityError(
            'HE-STAGE0-INTEGRITY-001',
            `Resume refused: guard SQLite integrity check failed (${String(qc?.quick_check)})`,
          );
        }
      } catch (err) {
        if (err instanceof Stage0IntegrityError) throw err;
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: guard SQLite corrupted or unreadable (${err instanceof Error ? err.message : String(err)}).`,
        );
      }

      const meta = db.query('SELECT * FROM meta WHERE id = 1').get() as MetaRow | null;
      if (!meta) {
        db.close();
        throw new Stage0IntegrityError('HE-STAGE0-INTEGRITY-001', 'Resume refused: guard SQLite missing meta row (possible DB swap).');
      }
      if (
        meta.run_id !== lock.run_id ||
        resolve(meta.guard_db_path) !== guardDbPath ||
        resolve(meta.ledger_path) !== ledgerPath ||
        Math.abs(meta.hard_ceiling_usd - lock.hard_ceiling_usd) > FLOAT_EPS ||
        Math.abs(meta.max_case_usd - lock.max_case_usd) > FLOAT_EPS ||
        Math.abs(meta.preflight_cap_usd - lock.preflight_cap_usd) > FLOAT_EPS ||
        meta.pricing_table_sha256 !== lock.pricing_table_sha256 ||
        meta.created_at !== lock.created_at
      ) {
        db.close();
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          'Resume refused: stage0-lock.json and stage0-guard.sqlite metadata diverge (swapped or tampered database).',
        );
      }

      let budgetRun: BudgetRun;
      try {
        budgetRun = BudgetRun.openLease({
          runId: opts.runId,
          leaseUsd: lock.hard_ceiling_usd,
          ledgerPath,
          maxOutputTokens: lock.max_output_tokens_per_call,
          requireExisting: true,
          newRun: false,
          allowGrow: false,
          runner: 'lease',
        });
      } catch (err) {
        db.close();
        throw new Stage0IntegrityError(
          'HE-STAGE0-INTEGRITY-001',
          `Resume refused: budget ledger lease verification failed (${err instanceof Error ? err.message : String(err)}).`,
        );
      }

      ensurePolicyRefusalTables(db);
      return new Stage0CostEnforcer(runDir, opts.runId, lockPath, guardDbPath, ledgerPath, db, budgetRun);
    }

    // Fresh open: fail closed if ANY state file already exists in runDir.
    if (existsSync(lockPath) || existsSync(guardDbPath) || existsSync(ledgerPath)) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LOCK-001',
        `Refusing fresh init in ${runDir}: prior lock or SQLite state already exists. Pass resume=true against the original run; restarts cannot reset spend.`,
      );
    }

    const cfg: Stage0EnforcerConfig = {
      ...STAGE0_DEFAULT_CONFIG,
      ...opts.config,
      allowedModels: opts.config?.allowedModels ? [...opts.config.allowedModels] : [...STAGE0_DEFAULT_CONFIG.allowedModels],
    };
    validateConfig(cfg);

    mkdirSync(runDir, { recursive: true });
    const createdAt = nowIso();
    const lock: Stage0LockRecord = {
      schema: STAGE0_LOCK_SCHEMA,
      run_id: opts.runId,
      guard_db_path: guardDbPath,
      ledger_path: ledgerPath,
      hard_ceiling_usd: cfg.hardCeilingUsd,
      max_case_usd: cfg.maxCaseUsd,
      preflight_cap_usd: cfg.preflightCapUsd,
      vm_overhead_budget_usd: cfg.vmOverheadBudgetUsd,
      case_count: cfg.caseCount,
      max_turns_per_case: cfg.maxTurnsPerCase,
      max_wall_seconds_per_case: cfg.maxWallSecondsPerCase,
      max_output_tokens_per_call: cfg.maxOutputTokensPerCall,
      max_task_retries: cfg.maxTaskRetries,
      max_transport_retries_per_call: cfg.maxTransportRetriesPerCall,
      allowed_models: [...cfg.allowedModels],
      wire_effort: cfg.wireEffort,
      pricing_table_file: pricingId.file,
      pricing_table_sha256: pricingId.sha256,
      created_at: createdAt,
    };

    // Write immutable lock exclusively first (O_CREAT | O_EXCL) so concurrent fresh inits race safely.
    writeLockExclusive(lockPath, lock);

    const budgetRun = BudgetRun.openLease({
      runId: opts.runId,
      leaseUsd: cfg.hardCeilingUsd,
      ledgerPath,
      maxOutputTokens: cfg.maxOutputTokensPerCall,
      requireExisting: false,
      newRun: false,
      allowGrow: false,
      runner: 'lease',
    });

    const db = openGuardDb(guardDbPath, true);
    initSchema(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.query(`
        INSERT INTO meta (
          id, run_id, guard_db_path, ledger_path, hard_ceiling_usd, max_case_usd,
          preflight_cap_usd, vm_overhead_budget_usd, case_count, max_turns_per_case,
          max_wall_seconds_per_case, max_output_tokens_per_call, max_task_retries,
          max_transport_retries_per_call, allowed_models_json, wire_effort,
          pricing_table_file, pricing_table_sha256, stopped, stop_code, stop_reason,
          stopped_at, stop_trigger_id, created_at, updated_at
        ) VALUES (
          1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, NULL, NULL, ?, ?
        )
      `).run(
        lock.run_id,
        lock.guard_db_path,
        lock.ledger_path,
        lock.hard_ceiling_usd,
        lock.max_case_usd,
        lock.preflight_cap_usd,
        lock.vm_overhead_budget_usd,
        lock.case_count,
        lock.max_turns_per_case,
        lock.max_wall_seconds_per_case,
        lock.max_output_tokens_per_call,
        lock.max_task_retries,
        lock.max_transport_retries_per_call,
        JSON.stringify(lock.allowed_models),
        lock.wire_effort,
        lock.pricing_table_file,
        lock.pricing_table_sha256,
        createdAt,
        createdAt,
      );
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      db.close();
      throw err;
    }

    return new Stage0CostEnforcer(runDir, opts.runId, lockPath, guardDbPath, ledgerPath, db, budgetRun);
  }

  close(): void {
    if (!this.closed) {
      this.closed = true;
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      closeLedgers();
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new Stage0IntegrityError('HE-STAGE0-CLOSED', 'Stage0CostEnforcer instance is already closed');
    }
  }

  private getMeta(): MetaRow {
    const meta = this.db.query('SELECT * FROM meta WHERE id = 1').get() as MetaRow | null;
    if (!meta) {
      throw new Stage0IntegrityError('HE-STAGE0-INTEGRITY-001', 'guard database missing meta row');
    }
    return meta;
  }

  private computeTotalsTx(): {
    settledApiUsd: number;
    conservativeRefusalChargeUsd: number;
    unresolvedApiUsd: number;
    settledResVmUsd: number;
    unresolvedResVmUsd: number;
    directVmOverheadUsd: number;
    unknownLiabilityUsd: number;
    totalCommittedUsd: number;
    openReservationsCount: number;
    totalReservationsCount: number;
  } {
    const resAgg = this.db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN status != 'reserved' THEN actual_api_usd ELSE 0 END), 0) AS settled_api,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_api_usd ELSE 0 END), 0) AS unresolved_api,
        COALESCE(SUM(CASE WHEN status != 'reserved' THEN actual_vm_usd ELSE 0 END), 0) AS settled_vm,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_vm_usd ELSE 0 END), 0) AS unresolved_vm,
        SUM(CASE WHEN status = 'reserved' THEN 1 ELSE 0 END) AS open_cnt,
        COUNT(*) AS total_cnt
      FROM reservations
    `).get() as {
      settled_api: number;
      unresolved_api: number;
      settled_vm: number;
      unresolved_vm: number;
      open_cnt: number | null;
      total_cnt: number;
    };

    const refAgg = this.db.query('SELECT COALESCE(SUM(amount_usd), 0) AS ref_usd FROM policy_refusal_charges').get() as { ref_usd: number };
    const ovAgg = this.db.query('SELECT COALESCE(SUM(amount_usd), 0) AS ov FROM overhead_charges').get() as { ov: number };
    const unkAgg = this.db.query('SELECT COALESCE(SUM(amount_usd), 0) AS unk FROM unknown_liabilities').get() as { unk: number };

    const settledApiUsd = roundMicroUsd(resAgg.settled_api);
    const conservativeRefusalChargeUsd = roundMicroUsd(refAgg.ref_usd);
    const unresolvedApiUsd = roundMicroUsd(resAgg.unresolved_api);
    const settledResVmUsd = roundMicroUsd(resAgg.settled_vm);
    const unresolvedResVmUsd = roundMicroUsd(resAgg.unresolved_vm);
    const directVmOverheadUsd = roundMicroUsd(ovAgg.ov);
    const unknownLiabilityUsd = roundMicroUsd(unkAgg.unk);

    const totalCommittedUsd = roundMicroUsd(
      settledApiUsd +
        conservativeRefusalChargeUsd +
        unresolvedApiUsd +
        settledResVmUsd +
        unresolvedResVmUsd +
        directVmOverheadUsd +
        unknownLiabilityUsd,
    );

    return {
      settledApiUsd,
      conservativeRefusalChargeUsd,
      unresolvedApiUsd,
      settledResVmUsd,
      unresolvedResVmUsd,
      directVmOverheadUsd,
      unknownLiabilityUsd,
      totalCommittedUsd,
      openReservationsCount: Number(resAgg.open_cnt ?? 0),
      totalReservationsCount: Number(resAgg.total_cnt ?? 0),
    };
  }

  private computeCaseTotalsTx(caseId: string): {
    turnsCount: number;
    retriesCount: number;
    settledUsd: number;
    conservativeRefusalChargeUsd: number;
    unresolvedUsd: number;
    overheadUsd: number;
    unknownLiabilityUsd: number;
    committedUsd: number;
    hasPreflight: boolean;
  } {
    const r = this.db.query(`
      SELECT
        COALESCE(SUM(CASE WHEN is_retry = 0 THEN 1 ELSE 0 END), 0) AS turns_cnt,
        COALESCE(SUM(CASE WHEN is_retry = 1 THEN 1 ELSE 0 END), 0) AS retries_cnt,
        COALESCE(SUM(CASE WHEN status != 'reserved' THEN actual_total_usd ELSE 0 END), 0) AS settled_usd,
        COALESCE(SUM(CASE WHEN status = 'reserved' THEN reserved_total_usd ELSE 0 END), 0) AS unresolved_usd,
        COALESCE(MAX(is_preflight), 0) AS has_preflight
      FROM reservations
      WHERE case_id = ?
    `).get(caseId) as {
      turns_cnt: number;
      retries_cnt: number;
      settled_usd: number;
      unresolved_usd: number;
      has_preflight: number;
    };

    const ref = this.db
      .query('SELECT COALESCE(SUM(amount_usd), 0) AS ref_usd FROM policy_refusal_charges WHERE case_id = ?')
      .get(caseId) as { ref_usd: number };
    const ov = this.db.query('SELECT COALESCE(SUM(amount_usd), 0) AS ov FROM overhead_charges WHERE case_id = ?').get(caseId) as { ov: number };
    const unk = this.db.query('SELECT COALESCE(SUM(amount_usd), 0) AS unk FROM unknown_liabilities WHERE case_id = ?').get(caseId) as { unk: number };

    const settledUsd = roundMicroUsd(r.settled_usd);
    const conservativeRefusalChargeUsd = roundMicroUsd(ref.ref_usd);
    const unresolvedUsd = roundMicroUsd(r.unresolved_usd);
    const overheadUsd = roundMicroUsd(ov.ov);
    const unknownLiabilityUsd = roundMicroUsd(unk.unk);
    const committedUsd = roundMicroUsd(
      settledUsd + conservativeRefusalChargeUsd + unresolvedUsd + overheadUsd + unknownLiabilityUsd,
    );

    return {
      turnsCount: Number(r.turns_cnt),
      retriesCount: Number(r.retries_cnt),
      settledUsd,
      conservativeRefusalChargeUsd,
      unresolvedUsd,
      overheadUsd,
      unknownLiabilityUsd,
      committedUsd,
      hasPreflight: r.has_preflight === 1,
    };
  }

  private latchStoppedTx(code: string, reason: string, triggerId: string | null): string {
    const at = nowIso();
    this.db.query(`
      UPDATE meta
      SET stopped = 1,
          stop_code = COALESCE(stop_code, ?),
          stop_reason = COALESCE(stop_reason, ?),
          stopped_at = COALESCE(stopped_at, ?),
          stop_trigger_id = COALESCE(stop_trigger_id, ?),
          updated_at = ?
      WHERE id = 1
    `).run(code, reason, at, triggerId, at);
    return at;
  }

  private withImmediateTx<T>(fn: () => T): T {
    this.assertOpen();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback error if already rolled back or committed
      }
      throw err;
    }
  }

  /**
   * Atomically reserve worst-case API + optional VM cost BEFORE dispatching a call.
   * Serialized across concurrent OS processes via SQLite WAL BEGIN IMMEDIATE.
   */
  reserve(input: ReserveInput): ReserveResult {
    this.assertOpen();

    // Enforce unconditional paid-calls lock on live dispatch attempts.
    const mode = input.mode ?? 'live';
    const provider = input.modelId.includes(':') ? input.modelId.split(':', 1)[0] : 'unknown';
    assertStage0LiveCallsUnlocked({
      mode,
      provider,
      modelId: input.modelId,
      authorizationToken: input.authorizationToken,
    });

    if (!input.caseId || !/^[A-Za-z0-9._:/-]{1,128}$/.test(input.caseId)) {
      throw new Stage0IntegrityError('HE-STAGE0-CASE-ID', `invalid caseId ${JSON.stringify(input.caseId)}`);
    }

    const isPreflight = Boolean(input.isPreflight);
    const isRetry = Boolean(input.isRetry);
    const taskAttempt = input.taskAttempt ?? 1;
    const transportRetryAttempt = input.transportRetryAttempt ?? (isRetry ? 1 : 0);

    let pendingLatchError: Stage0StoppedError | null = null;
    const result = this.withImmediateTx<ReserveResult | null>(() => {
      const meta = this.getMeta();
      if (meta.stopped === 1) {
        throw new Stage0StoppedError(
          meta.stop_code ?? 'HE-STAGE0-STOPPED',
          `Run ${meta.run_id} is permanently STOPPED (${meta.stop_code ?? 'STOPPED'}): ${meta.stop_reason ?? 'halted'}. No further reservations are permitted.`,
        );
      }

      const terminatedCase = this.db
        .query('SELECT reason_code, policy_code, reservation_id FROM terminated_cases WHERE case_id = ?')
        .get(input.caseId) as { reason_code: string; policy_code: string; reservation_id: string } | null;
      if (terminatedCase) {
        throw new Stage0BudgetExceededError(
          terminatedCase.reason_code || 'HE-STAGE0-CASE-POLICY-REFUSED',
          `Case ${input.caseId} is permanently terminated after authenticated provider policy refusal (${terminatedCase.policy_code}, reservation=${terminatedCase.reservation_id}); retries and alternate attempts are forbidden.`,
        );
      }

      // Check model price strictly first; unknown/unpriced model IMMEDIATELY latches STOPPED.
      const maxOutputTokens = input.maxOutputTokens ?? meta.max_output_tokens_per_call;
      let reservedApiUsd: number;
      let reservedVmUsd: number;
      try {
        lookupStrictModelPrice(input.modelId);
        assertFiniteNonNegInt('maxInputTokens', input.maxInputTokens);
        assertFiniteNonNegInt('maxOutputTokens', maxOutputTokens);
        reservedApiUsd = computeWorstCaseReservationUsd({
          modelId: input.modelId,
          maxInputTokens: input.maxInputTokens,
          maxOutputTokens,
        });
        if (input.minReservationUsd !== undefined) {
          const minUsd = ceilMicroUsd(assertFiniteNonNegUsd('minReservationUsd', input.minReservationUsd));
          if (minUsd > reservedApiUsd) {
            reservedApiUsd = minUsd;
          }
        }
        reservedVmUsd =
          input.vmOverheadUsd === undefined
            ? 0
            : ceilMicroUsd(assertFiniteNonNegUsd('vmOverheadUsd', input.vmOverheadUsd));
      } catch (err) {
        const stopCode = err instanceof Stage0StoppedError ? err.code : 'HE-STAGE0-UNKNOWN-COST';
        const stopMsg = err instanceof Error ? err.message : String(err);
        this.latchStoppedTx(stopCode, stopMsg, null);
        pendingLatchError = new Stage0StoppedError(
          stopCode,
          `Immediate permanent STOP latched on unknown/invalid cost during reserve: ${stopMsg}`,
        );
        return null;
      }

      const allowedModels = JSON.parse(meta.allowed_models_json) as string[];
      if (!allowedModels.includes(input.modelId)) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-MODEL-REFUSED',
          `Model ${input.modelId} is not in allowlisted models [${allowedModels.join(', ')}]`,
        );
      }

      if (maxOutputTokens > meta.max_output_tokens_per_call) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-OUTPUT-CAP',
          `Requested maxOutputTokens=${maxOutputTokens} exceeds locked per-call cap ${meta.max_output_tokens_per_call}`,
        );
      }

      if (!Number.isInteger(taskAttempt) || taskAttempt < 1 || taskAttempt > 1 + meta.max_task_retries) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-RETRY-001',
          `taskAttempt=${taskAttempt} refused (max_task_retries=${meta.max_task_retries})`,
        );
      }
      if (
        !Number.isInteger(transportRetryAttempt) ||
        transportRetryAttempt < 0 ||
        transportRetryAttempt > meta.max_transport_retries_per_call
      ) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-RETRY-002',
          `transportRetryAttempt=${transportRetryAttempt} exceeds max_transport_retries_per_call=${meta.max_transport_retries_per_call}`,
        );
      }

      const reservedTotalUsd = ceilMicroUsd(reservedApiUsd + reservedVmUsd);

      // Enforce distinct non-preflight case count bound (e.g., <= 18 cases).
      if (!isPreflight) {
        const existingCase = this.db
          .query('SELECT 1 FROM reservations WHERE case_id = ? AND is_preflight = 0 LIMIT 1')
          .get(input.caseId);
        if (!existingCase) {
          const distinctCases = this.db
            .query('SELECT COUNT(DISTINCT case_id) AS cnt FROM reservations WHERE is_preflight = 0')
            .get() as { cnt: number };
          if (distinctCases.cnt >= meta.case_count) {
            throw new Stage0BudgetExceededError(
              'HE-STAGE0-CASE-COUNT',
              `Refusing new case ${input.caseId}: already at locked case_count limit (${meta.case_count}).`,
            );
          }
        }
      }

      const caseAgg = this.computeCaseTotalsTx(input.caseId);
      if (!isRetry && caseAgg.turnsCount >= meta.max_turns_per_case) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-TURNS-001',
          `Case ${input.caseId} reached max_turns_per_case (${meta.max_turns_per_case}).`,
        );
      }

      const caseCapUsd = isPreflight ? meta.preflight_cap_usd : meta.max_case_usd;
      if (caseAgg.committedUsd + reservedTotalUsd > caseCapUsd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-CASE-CAP',
          `Case ${input.caseId}: reserving $${reservedTotalUsd.toFixed(6)} would reach $${(caseAgg.committedUsd + reservedTotalUsd).toFixed(6)}, exceeding case cap $${caseCapUsd.toFixed(2)}.`,
        );
      }

      const totals = this.computeTotalsTx();
      const ledgerState = this.budgetRun.leaseState();
      const effectiveCommitted = Math.max(totals.totalCommittedUsd, roundMicroUsd(ledgerState.committed_usd));
      if (effectiveCommitted + reservedTotalUsd > meta.hard_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-CEILING',
          `Shared ceiling refused: reserving $${reservedTotalUsd.toFixed(6)} would reach $${(effectiveCommitted + reservedTotalUsd).toFixed(6)}, over hard ceiling $${meta.hard_ceiling_usd.toFixed(2)}.`,
        );
      }

      const reservationId = `res-${randomUUID()}`;
      const desc = input.description ?? `${input.caseId} ${input.modelId}${isPreflight ? ' [preflight]' : ''}${isRetry ? ' [retry]' : ''}`;

      let ledgerEntryId: string | null = null;
      if (reservedTotalUsd > 0) {
        try {
          ledgerEntryId = this.budgetRun.reserve(reservedTotalUsd, desc);
        } catch (err) {
          if (err instanceof BudgetExceededError) {
            throw new Stage0BudgetExceededError('HE-STAGE0-CEILING', err.message);
          }
          throw err;
        }
      }

      const ts = nowIso();
      this.db.query(`
        INSERT INTO reservations (
          id, ledger_entry_id, case_id, is_preflight, is_retry, model_id,
          reserved_api_usd, reserved_vm_usd, reserved_total_usd,
          actual_api_usd, actual_vm_usd, actual_total_usd,
          status, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          description, created_at, settled_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, 'reserved', NULL, NULL, NULL, NULL, ?, ?, NULL)
      `).run(
        reservationId,
        ledgerEntryId,
        input.caseId,
        isPreflight ? 1 : 0,
        isRetry ? 1 : 0,
        input.modelId,
        reservedApiUsd,
        reservedVmUsd,
        reservedTotalUsd,
        desc,
        ts,
      );

      const newCaseCommitted = roundMicroUsd(caseAgg.committedUsd + reservedTotalUsd);
      const newTotalCommitted = roundMicroUsd(totals.totalCommittedUsd + reservedTotalUsd);

      return {
        reservation_id: reservationId,
        ledger_entry_id: ledgerEntryId,
        case_id: input.caseId,
        is_preflight: isPreflight,
        is_retry: isRetry,
        model_id: input.modelId,
        reserved_api_usd: reservedApiUsd,
        reserved_vm_usd: reservedVmUsd,
        reserved_total_usd: reservedTotalUsd,
        case_committed_usd: newCaseCommitted,
        case_cap_usd: caseCapUsd,
        case_remaining_usd: roundMicroUsd(Math.max(0, caseCapUsd - newCaseCommitted)),
        total_committed_usd: newTotalCommitted,
        hard_ceiling_usd: meta.hard_ceiling_usd,
        total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - newTotalCommitted)),
        status: 'reserved',
      };
    });

    if (pendingLatchError) {
      throw pendingLatchError;
    }
    return result!;
  }

  /**
   * Reconcile a reservation after call completion, timeout, or provider error.
   * - Valid usage within bounds: settles exact price-table USD.
   * - Unknown usage / NaN / null / missing / negative tokens / model mismatch:
   *   charges worst-case reservation (never undercounts) AND permanently latches STOPPED.
   * - Settled cost exceeding reservation or cap: records full overage AND permanently latches STOPPED.
   */
  settle(input: SettleInput): SettleResult {
    return this.withImmediateTx(() => {
      const meta = this.getMeta();
      const row = this.db.query('SELECT * FROM reservations WHERE id = ?').get(input.reservationId) as ReservationRow | null;
      if (!row) {
        throw new Stage0IntegrityError('HE-STAGE0-SETTLE-001', `Unknown reservation_id ${JSON.stringify(input.reservationId)}`);
      }
      if (row.status !== 'reserved') {
        throw new Stage0IntegrityError(
          'HE-STAGE0-SETTLE-001',
          `Reservation ${input.reservationId} is already settled (status=${row.status})`,
        );
      }

      const settledAt = nowIso();
      let actualVmUsd = row.reserved_vm_usd;
      let vmInvalidReason: string | null = null;
      if (input.actualVmUsd !== undefined) {
        if (typeof input.actualVmUsd !== 'number' || !Number.isFinite(input.actualVmUsd) || input.actualVmUsd < 0) {
          vmInvalidReason = `invalid actualVmUsd=${String(input.actualVmUsd)}`;
        } else {
          actualVmUsd = ceilMicroUsd(input.actualVmUsd);
        }
      }

      const reportedUsd =
        typeof input.reportedCostUsd === 'number' && Number.isFinite(input.reportedCostUsd) && input.reportedCostUsd >= 0
          ? ceilMicroUsd(input.reportedCostUsd)
          : 0;

      // Case 1: Verified unbilled provider refusal (e.g., 4xx before provider billing).
      if (input.unbilledError && !input.usageUnknown && !vmInvalidReason && input.modelId === row.model_id) {
        const actualApiUsd = 0;
        const actualTotalUsd = ceilMicroUsd(actualApiUsd + actualVmUsd);
        this.db.query(`
          UPDATE reservations
          SET actual_api_usd = ?, actual_vm_usd = ?, actual_total_usd = ?,
              status = 'unbilled-zero', input_tokens = 0, output_tokens = 0,
              cache_read_tokens = 0, cache_write_tokens = 0, settled_at = ?
          WHERE id = ?
        `).run(actualApiUsd, actualVmUsd, actualTotalUsd, settledAt, row.id);

        if (row.ledger_entry_id) {
          this.budgetRun.settle(row.ledger_entry_id, {
            usd: actualTotalUsd,
            input_tokens: 0,
            output_tokens: 0,
          });
        }

        const totals = this.computeTotalsTx();
        const updatedMeta = this.getMeta();
        return {
          reservation_id: row.id,
          case_id: row.case_id,
          status: 'unbilled-zero',
          reserved_total_usd: row.reserved_total_usd,
          actual_api_usd: actualApiUsd,
          actual_vm_usd: actualVmUsd,
          actual_total_usd: actualTotalUsd,
          overshoot_usd: 0,
          stopped: updatedMeta.stopped === 1,
          stop_code: updatedMeta.stop_code,
          stop_reason: updatedMeta.stop_reason,
          total_committed_usd: totals.totalCommittedUsd,
          total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
        };
      }

      // Case 1b: Authenticated terminal provider policy refusal -> permanently charge full reservation into conservative_refusal_charge_usd, terminate ONLY this case, do NOT trip global STOPPED.
      if (
        input.policyRefusal &&
        !input.usageUnknown &&
        !input.unbilledError &&
        !vmInvalidReason &&
        input.modelId === row.model_id &&
        input.policyRefusal.policyCode.trim().length > 0 &&
        input.policyRefusal.reason.trim().length > 0
      ) {
        const conservativeChargeUsd = roundMicroUsd(row.reserved_api_usd);
        const actualVmOnlyUsd = roundMicroUsd(actualVmUsd);

        this.db.query(`
          UPDATE reservations
          SET actual_api_usd = 0, actual_vm_usd = ?, actual_total_usd = ?,
              status = 'charged-reservation', settled_at = ?
          WHERE id = ?
        `).run(actualVmOnlyUsd, actualVmOnlyUsd, settledAt, row.id);

        this.db.query(`
          INSERT INTO policy_refusal_charges (
            id, reservation_id, case_id, model_id, provider, policy_code, amount_usd, reason, source, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          `prc-${randomUUID()}`,
          row.id,
          row.case_id,
          row.model_id,
          input.policyRefusal.provider,
          input.policyRefusal.policyCode.trim(),
          conservativeChargeUsd,
          input.policyRefusal.reason.trim().slice(0, 400),
          input.policyRefusal.source.trim(),
          settledAt,
        );

        this.db.query(`
          INSERT OR IGNORE INTO terminated_cases (
            case_id, reason_code, policy_code, reservation_id, conservative_charge_usd, reason, terminated_at
          ) VALUES (?, 'HE-STAGE0-CASE-POLICY-REFUSED', ?, ?, ?, ?, ?)
        `).run(
          row.case_id,
          input.policyRefusal.policyCode.trim(),
          row.id,
          conservativeChargeUsd,
          input.policyRefusal.reason.trim().slice(0, 400),
          settledAt,
        );

        if (row.ledger_entry_id) {
          this.budgetRun.settle(row.ledger_entry_id, null);
        }

        const totals = this.computeTotalsTx();
        if (totals.totalCommittedUsd > meta.hard_ceiling_usd + FLOAT_EPS) {
          this.latchStoppedTx(
            'HE-STAGE0-OVERAGE',
            `Conservative policy refusal charge on ${row.id} pushed total to $${totals.totalCommittedUsd.toFixed(6)} > ceiling $${meta.hard_ceiling_usd.toFixed(2)}`,
            row.id,
          );
        }

        const updatedMeta = this.getMeta();
        return {
          reservation_id: row.id,
          case_id: row.case_id,
          status: 'policy-refusal-conservative-charge',
          reserved_total_usd: row.reserved_total_usd,
          actual_api_usd: 0,
          conservative_refusal_charge_usd: conservativeChargeUsd,
          actual_vm_usd: actualVmOnlyUsd,
          actual_total_usd: actualVmOnlyUsd,
          overshoot_usd: 0,
          case_terminated: true,
          stopped: updatedMeta.stopped === 1,
          stop_code: updatedMeta.stop_code,
          stop_reason: updatedMeta.stop_reason,
          total_committed_usd: totals.totalCommittedUsd,
          total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
        };
      }

      // Case 2: Model mismatch, invalid VM cost, explicit usageUnknown, or invalid/unpriced usage -> worst-case + permanent STOP.
      let unknownReason: string | null = null;
      if (input.modelId !== row.model_id) {
        unknownReason = `settlement model mismatch (reserved=${row.model_id}, settled=${input.modelId})`;
      } else if (vmInvalidReason) {
        unknownReason = vmInvalidReason;
      } else if (input.usageUnknown) {
        unknownReason = input.reason ?? 'provider timeout or unconfirmed usage on settlement';
      }

      let measured: ReturnType<typeof computeSettledApiCostUsd> | null = null;
      if (!unknownReason) {
        try {
          measured = computeSettledApiCostUsd({ modelId: input.modelId, usage: input.usage });
        } catch (err) {
          unknownReason = err instanceof Error ? err.message : String(err);
        }
      }

      if (unknownReason || !measured) {
        const worstApiUsd = Math.max(row.reserved_api_usd, reportedUsd);
        const worstVmUsd = Math.max(row.reserved_vm_usd, vmInvalidReason ? row.reserved_vm_usd : actualVmUsd);
        const worstTotalUsd = ceilMicroUsd(worstApiUsd + worstVmUsd);
        const overshoot = Math.max(0, roundMicroUsd(worstTotalUsd - row.reserved_total_usd));

        this.db.query(`
          UPDATE reservations
          SET actual_api_usd = ?, actual_vm_usd = ?, actual_total_usd = ?,
              status = 'charged-reservation', settled_at = ?
          WHERE id = ?
        `).run(worstApiUsd, worstVmUsd, worstTotalUsd, settledAt, row.id);

        if (row.ledger_entry_id) {
          if (worstTotalUsd > row.reserved_total_usd + FLOAT_EPS) {
            this.budgetRun.settle(row.ledger_entry_id, {
              usd: worstTotalUsd,
              input_tokens: 0,
              output_tokens: 0,
              unfinished: true,
            });
          } else {
            this.budgetRun.settle(row.ledger_entry_id, null);
          }
        }

        const stopCode = 'HE-STAGE0-UNKNOWN-COST';
        const stopReason = `Unknown or invalid settlement cost on ${row.id}: ${unknownReason}`;
        this.latchStoppedTx(stopCode, stopReason, row.id);

        const totals = this.computeTotalsTx();
        const updatedMeta = this.getMeta();
        return {
          reservation_id: row.id,
          case_id: row.case_id,
          status: 'charged-reservation',
          reserved_total_usd: row.reserved_total_usd,
          actual_api_usd: worstApiUsd,
          actual_vm_usd: worstVmUsd,
          actual_total_usd: worstTotalUsd,
          overshoot_usd: overshoot,
          stopped: true,
          stop_code: updatedMeta.stop_code,
          stop_reason: updatedMeta.stop_reason,
          total_committed_usd: totals.totalCommittedUsd,
          total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
        };
      }

      // Case 3: Valid measured usage -> check reservation, case cap, and shared ceiling for overage.
      const actualApiUsd = measured.usd;
      const actualTotalUsd = ceilMicroUsd(actualApiUsd + actualVmUsd);
      const overshoot = Math.max(0, roundMicroUsd(actualTotalUsd - row.reserved_total_usd));

      const beforeTotals = this.computeTotalsTx();
      const beforeCase = this.computeCaseTotalsTx(row.case_id);
      const caseCapUsd = row.is_preflight === 1 ? meta.preflight_cap_usd : meta.max_case_usd;

      const caseAfter = roundMicroUsd(beforeCase.committedUsd - row.reserved_total_usd + actualTotalUsd);
      const totalAfter = roundMicroUsd(beforeTotals.totalCommittedUsd - row.reserved_total_usd + actualTotalUsd);

      const exceedsReservation = actualTotalUsd > row.reserved_total_usd + FLOAT_EPS;
      const exceedsCaseCap = caseAfter > caseCapUsd + FLOAT_EPS;
      const exceedsCeiling = totalAfter > meta.hard_ceiling_usd + FLOAT_EPS;
      const isOverage = exceedsReservation || exceedsCaseCap || exceedsCeiling;

      const finalStatus = isOverage ? 'overage-reconciled' : 'reconciled';
      this.db.query(`
        UPDATE reservations
        SET actual_api_usd = ?, actual_vm_usd = ?, actual_total_usd = ?,
            status = ?, input_tokens = ?, output_tokens = ?,
            cache_read_tokens = ?, cache_write_tokens = ?, settled_at = ?
        WHERE id = ?
      `).run(
        actualApiUsd,
        actualVmUsd,
        actualTotalUsd,
        finalStatus,
        measured.input_tokens,
        measured.output_tokens,
        measured.cache_read_tokens,
        measured.cache_write_tokens,
        settledAt,
        row.id,
      );

      if (row.ledger_entry_id) {
        this.budgetRun.settle(row.ledger_entry_id, {
          usd: actualTotalUsd,
          input_tokens: measured.input_tokens,
          output_tokens: measured.output_tokens,
        });
      }

      if (isOverage) {
        const reasons: string[] = [];
        if (exceedsReservation) {
          reasons.push(`settled $${actualTotalUsd.toFixed(6)} > reserved $${row.reserved_total_usd.toFixed(6)}`);
        }
        if (exceedsCaseCap) {
          reasons.push(`case ${row.case_id} reached $${caseAfter.toFixed(6)} > cap $${caseCapUsd.toFixed(2)}`);
        }
        if (exceedsCeiling) {
          reasons.push(`total reached $${totalAfter.toFixed(6)} > ceiling $${meta.hard_ceiling_usd.toFixed(2)}`);
        }
        this.latchStoppedTx('HE-STAGE0-OVERAGE', `Overage halt on ${row.id}: ${reasons.join('; ')}`, row.id);
      }

      const totals = this.computeTotalsTx();
      const updatedMeta = this.getMeta();
      return {
        reservation_id: row.id,
        case_id: row.case_id,
        status: finalStatus,
        reserved_total_usd: row.reserved_total_usd,
        actual_api_usd: actualApiUsd,
        actual_vm_usd: actualVmUsd,
        actual_total_usd: actualTotalUsd,
        overshoot_usd: overshoot,
        stopped: updatedMeta.stopped === 1,
        stop_code: updatedMeta.stop_code,
        stop_reason: updatedMeta.stop_reason,
        total_committed_usd: totals.totalCommittedUsd,
        total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
      };
    });
  }

  /**
   * Account explicit VM, host, retry, or provider overhead under the shared $100.00 ceiling.
   * Idempotent by idempotencyKey. Invalid/NaN/negative amounts or ceiling overage permanently latch STOPPED.
   */
  recordVmOverhead(input: RecordVmOverheadInput): RecordVmOverheadResult {
    if (!VALID_OVERHEAD_CATEGORIES.has(input.category)) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-OVERHEAD-001',
        `invalid overhead category ${JSON.stringify(input.category)}`,
      );
    }

    let pendingLatchError: Stage0StoppedError | null = null;
    const result = this.withImmediateTx<RecordVmOverheadResult | null>(() => {
      const meta = this.getMeta();

      if (input.idempotencyKey) {
        const existing = this.db
          .query('SELECT id, category, case_id, amount_usd FROM overhead_charges WHERE idempotency_key = ?')
          .get(input.idempotencyKey) as {
          id: string;
          category: OverheadCategory;
          case_id: string | null;
          amount_usd: number;
        } | null;
        if (existing) {
          const totals = this.computeTotalsTx();
          return {
            charge_id: existing.id,
            idempotent_replay: true,
            category: existing.category,
            case_id: existing.case_id,
            amount_usd: existing.amount_usd,
            stopped: meta.stopped === 1,
            stop_code: meta.stop_code,
            total_committed_usd: totals.totalCommittedUsd,
            total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
          };
        }
      }

      let amountUsd: number;
      try {
        amountUsd = ceilMicroUsd(assertFiniteNonNegUsd('amountUsd', input.amountUsd));
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.latchStoppedTx('HE-STAGE0-UNKNOWN-COST', `Invalid VM/overhead charge: ${msg}`, null);
        pendingLatchError = new Stage0StoppedError('HE-STAGE0-UNKNOWN-COST', `Invalid VM/overhead charge latched STOP: ${msg}`);
        return null;
      }

      const chargeId = `ovh-${randomUUID()}`;
      const caseId = input.caseId ?? null;
      const desc = input.description.trim() || input.category;
      const ts = nowIso();

      this.db.query(`
        INSERT INTO overhead_charges (id, idempotency_key, case_id, category, amount_usd, description, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(chargeId, input.idempotencyKey ?? null, caseId, input.category, amountUsd, desc, ts);

      const totals = this.computeTotalsTx();
      let breached = totals.totalCommittedUsd > meta.hard_ceiling_usd + FLOAT_EPS;
      let breachMsg = breached
        ? `VM/overhead charge $${amountUsd.toFixed(6)} pushed total to $${totals.totalCommittedUsd.toFixed(6)} > ceiling $${meta.hard_ceiling_usd.toFixed(2)}`
        : '';

      if (caseId) {
        const caseAgg = this.computeCaseTotalsTx(caseId);
        const caseCap = caseAgg.hasPreflight ? meta.preflight_cap_usd : meta.max_case_usd;
        if (caseAgg.committedUsd > caseCap + FLOAT_EPS) {
          breached = true;
          breachMsg = `VM/overhead charge pushed case ${caseId} to $${caseAgg.committedUsd.toFixed(6)} > cap $${caseCap.toFixed(2)}`;
        }
      }

      // Mirror into ledger.sqlite when within remaining lease; on overage latch STOPPED so no further spend can occur.
      if (amountUsd > 0 && !breached) {
        try {
          const entryId = this.budgetRun.reserve(amountUsd, `overhead:${input.category} ${desc}`);
          this.budgetRun.settle(entryId, { usd: amountUsd, input_tokens: 0, output_tokens: 0 });
        } catch (err) {
          if (err instanceof BudgetExceededError) {
            breached = true;
            breachMsg = err.message;
          } else {
            throw err;
          }
        }
      }

      if (breached) {
        this.latchStoppedTx('HE-STAGE0-OVERAGE', breachMsg, chargeId);
      }

      const updatedMeta = this.getMeta();
      return {
        charge_id: chargeId,
        idempotent_replay: false,
        category: input.category,
        case_id: caseId,
        amount_usd: amountUsd,
        stopped: updatedMeta.stopped === 1,
        stop_code: updatedMeta.stop_code,
        total_committed_usd: totals.totalCommittedUsd,
        total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
      };
    });

    if (pendingLatchError) {
      throw pendingLatchError;
    }
    return result!;
  }

  /**
   * Immediately account worst-case unconfirmed exposure and permanently latch STOPPED.
   * Survives process restarts; only a new run ID in a new directory can start fresh.
   */
  haltUnknownCost(input: HaltUnknownCostInput): HaltUnknownCostResult {
    return this.withImmediateTx(() => {
      const meta = this.getMeta();
      const code = input.code?.trim() || 'HE-STAGE0-UNKNOWN-COST';
      const reason = input.reason.trim() || 'unknown cost halt';
      const extraUsd =
        input.worstCaseUsd !== undefined && Number.isFinite(input.worstCaseUsd) && input.worstCaseUsd > 0
          ? ceilMicroUsd(input.worstCaseUsd)
          : 0;

      let chargedLiabilityUsd = 0;
      const reservationId = input.reservationId ?? null;

      if (reservationId) {
        const row = this.db.query('SELECT * FROM reservations WHERE id = ?').get(reservationId) as ReservationRow | null;
        if (row && row.status === 'reserved') {
          const chargeTotal = Math.max(row.reserved_total_usd, extraUsd);
          const chargeApi = Math.max(row.reserved_api_usd, roundMicroUsd(chargeTotal - row.reserved_vm_usd));
          this.db.query(`
            UPDATE reservations
            SET actual_api_usd = ?, actual_vm_usd = ?, actual_total_usd = ?,
                status = 'charged-reservation', settled_at = ?
            WHERE id = ?
          `).run(chargeApi, row.reserved_vm_usd, chargeTotal, nowIso(), row.id);
          if (row.ledger_entry_id) {
            if (chargeTotal > row.reserved_total_usd + FLOAT_EPS) {
              this.budgetRun.settle(row.ledger_entry_id, {
                usd: chargeTotal,
                input_tokens: 0,
                output_tokens: 0,
                unfinished: true,
              });
            } else {
              this.budgetRun.settle(row.ledger_entry_id, null);
            }
          }
          chargedLiabilityUsd = chargeTotal;
        } else if (extraUsd > 0) {
          this.db.query(`
            INSERT INTO unknown_liabilities (id, reservation_id, case_id, amount_usd, code, reason, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
          `).run(`unk-${randomUUID()}`, reservationId, input.caseId ?? null, extraUsd, code, reason, nowIso());
          chargedLiabilityUsd = extraUsd;
        }
      } else if (extraUsd > 0) {
        this.db.query(`
          INSERT INTO unknown_liabilities (id, reservation_id, case_id, amount_usd, code, reason, created_at)
          VALUES (?, NULL, ?, ?, ?, ?, ?)
        `).run(`unk-${randomUUID()}`, input.caseId ?? null, extraUsd, code, reason, nowIso());
        chargedLiabilityUsd = extraUsd;
      }

      const stoppedAt = this.latchStoppedTx(code, reason, reservationId);
      const totals = this.computeTotalsTx();
      const updatedMeta = this.getMeta();

      return {
        stopped: true,
        stop_code: updatedMeta.stop_code ?? code,
        stop_reason: updatedMeta.stop_reason ?? reason,
        stopped_at: updatedMeta.stopped_at ?? stoppedAt,
        charged_liability_usd: chargedLiabilityUsd,
        reservation_id: reservationId,
        total_committed_usd: totals.totalCommittedUsd,
        total_remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - totals.totalCommittedUsd)),
      };
    });
  }

  /**
   * Validate all fail-closed preconditions for single-use audited recovery of a
   * Stage-0 guard database stopped specifically by an authenticated provider policy refusal.
   */
  validatePolicyRefusalRecoveryPreconditions(input: RecoverStage0PolicyRefusalInput): {
    meta: MetaRow;
    row: ReservationRow;
    policyCode: string;
    provider: 'openai' | 'anthropic';
    conservativeChargeUsd: number;
  } {
    this.assertOpen();
    const token = input.recoveryToken?.trim() ?? '';
    if (!token || token.length < 8 || !/^[A-Za-z0-9._:-]{8,128}$/.test(token)) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-INVALID',
        'recoveryToken must be 8..128 chars matching /^[A-Za-z0-9._:-]+$/',
      );
    }
    if (!/^[0-9a-fA-F]{64}$/.test(input.evidenceSha256?.trim() ?? '')) {
      throw new Stage0IntegrityError('HE-STAGE0-RECOVERY-INVALID', 'evidenceSha256 must be a valid 64-hex SHA-256');
    }
    const meta = this.getMeta();
    if (meta.stopped !== 1) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-NOT-STOPPED',
        `Refusing recovery: Stage-0 enforcer ${meta.run_id} is not in STOPPED state`,
      );
    }
    if (meta.stop_code !== 'HE-STAGE0-UNKNOWN-COST') {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-WRONG-CODE',
        `Refusing recovery: Stage-0 stop_code must be HE-STAGE0-UNKNOWN-COST (got ${String(meta.stop_code)})`,
      );
    }
    const classified = classifyAuthenticatedProviderPolicyRefusal({
      kind: 'stop_reason',
      stopReason: meta.stop_reason ?? '',
    });
    if (!classified) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-NOT-POLICY-REFUSAL',
        `Refusing recovery: Stage-0 stop_reason does not match an authenticated provider policy refusal`,
      );
    }
    const existingToken = this.db
      .query('SELECT recovery_token, reservation_id FROM recovery_audit WHERE recovery_token = ? OR reservation_id = ?')
      .get(token, input.reservationId) as { recovery_token: string; reservation_id: string } | null;
    if (existingToken) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-ALREADY-USED',
        `Single-use recovery latch triggered: recovery_token or reservation_id (${existingToken.reservation_id}) already recovered`,
      );
    }
    const row = this.db.query('SELECT * FROM reservations WHERE id = ?').get(input.reservationId) as ReservationRow | null;
    if (!row) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-RESERVATION-MISSING',
        `Refusing recovery: reservation_id ${JSON.stringify(input.reservationId)} not found in Stage-0 guard DB`,
      );
    }
    if (row.case_id !== input.caseId) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-CASE-MISMATCH',
        `Refusing recovery: reservation ${row.id} belongs to case ${row.case_id}, not ${input.caseId}`,
      );
    }
    if (meta.stop_trigger_id && meta.stop_trigger_id !== row.id) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-TRIGGER-MISMATCH',
        `Refusing recovery: stop_trigger_id is ${meta.stop_trigger_id}, not ${row.id}`,
      );
    }
    if (row.status !== 'charged-reservation' && row.status !== 'reserved') {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-RESERVATION-STATE',
        `Refusing recovery: reservation ${row.id} has non-recoverable status ${row.status}`,
      );
    }
    const conservativeChargeUsd = roundMicroUsd(
      Math.max(row.reserved_api_usd, row.status === 'charged-reservation' ? (row.actual_api_usd ?? 0) : 0),
    );
    if (!Number.isFinite(conservativeChargeUsd) || conservativeChargeUsd <= 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-ZERO-AMOUNT',
        `Refusing recovery: reservation ${row.id} has non-positive reserved_api_usd (${String(row.reserved_api_usd)})`,
      );
    }
    const existingCharge = this.db
      .query('SELECT id FROM policy_refusal_charges WHERE reservation_id = ?')
      .get(row.id);
    if (existingCharge) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-RECOVERY-ALREADY-USED',
        `Refusing recovery: reservation ${row.id} already recorded in policy_refusal_charges`,
      );
    }
    return {
      meta,
      row,
      policyCode: classified.policy_code,
      provider: classified.provider,
      conservativeChargeUsd,
    };
  }

  /**
   * Single-use audited recovery of a Stage-0 guard database halted by an
   * authenticated provider policy refusal. Permanently reclassifies the full
   * reservation into conservative_refusal_charge_usd (distinct from confirmed
   * settled_api_usd), terminates ONLY the affected case, records an immutable
   * unique audit latch, clears stopped=0, and NEVER unlocks STAGE0_PAID_CALLS_LOCKED.
   */
  recoverStoppedPolicyRefusal(input: RecoverStage0PolicyRefusalInput): RecoverStage0PolicyRefusalResult {
    return this.withImmediateTx(() => {
      const { meta, row, policyCode, provider, conservativeChargeUsd } =
        this.validatePolicyRefusalRecoveryPreconditions(input);
      const beforeTotals = this.computeTotalsTx();
      const recoveredAt = nowIso();
      const token = input.recoveryToken.trim();
      const actualVmUsd = roundMicroUsd(row.actual_vm_usd ?? row.reserved_vm_usd);
      const originalStopCode = meta.stop_code!;
      const originalStopReason = meta.stop_reason ?? '';

      this.db.query(`
        UPDATE reservations
        SET actual_api_usd = 0, actual_vm_usd = ?, actual_total_usd = ?,
            status = 'charged-reservation', settled_at = COALESCE(settled_at, ?)
        WHERE id = ?
      `).run(actualVmUsd, actualVmUsd, recoveredAt, row.id);

      if (row.status === 'reserved' && row.ledger_entry_id) {
        this.budgetRun.settle(row.ledger_entry_id, null);
      }

      this.db.query(`
        INSERT INTO policy_refusal_charges (
          id, reservation_id, case_id, model_id, provider, policy_code, amount_usd, reason, source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'audited_single_use_recovery', ?)
      `).run(
        `prc-${randomUUID()}`,
        row.id,
        row.case_id,
        row.model_id,
        provider,
        policyCode,
        conservativeChargeUsd,
        originalStopReason.slice(0, 400),
        recoveredAt,
      );

      this.db.query(`
        INSERT OR IGNORE INTO terminated_cases (
          case_id, reason_code, policy_code, reservation_id, conservative_charge_usd, reason, terminated_at
        ) VALUES (?, 'HE-STAGE0-CASE-POLICY-REFUSED', ?, ?, ?, ?, ?)
      `).run(row.case_id, policyCode, row.id, conservativeChargeUsd, originalStopReason.slice(0, 400), recoveredAt);

      this.db.query(`
        INSERT INTO recovery_audit (
          recovery_token, reservation_id, case_id, original_stop_code, original_stop_reason,
          policy_code, conservative_refusal_charge_usd, evidence_path, evidence_sha256, recovered_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        token,
        row.id,
        row.case_id,
        originalStopCode,
        originalStopReason,
        policyCode,
        conservativeChargeUsd,
        input.evidencePath,
        input.evidenceSha256.toLowerCase(),
        recoveredAt,
      );

      const totals = this.computeTotalsTx();
      const netConversionDelta = roundMicroUsd(totals.totalCommittedUsd - beforeTotals.totalCommittedUsd);
      if (Math.abs(netConversionDelta) > FLOAT_EPS) {
        throw new Stage0IntegrityError(
          'HE-STAGE0-RECOVERY-DOUBLE-COUNT',
          `Zero-double-count invariant violated on Stage-0 recovery: net_conversion_committed_delta_usd=${netConversionDelta.toFixed(6)}`,
        );
      }
      if (totals.totalCommittedUsd > meta.hard_ceiling_usd + FLOAT_EPS) {
        throw new Stage0BudgetExceededError(
          'HE-STAGE0-CEILING',
          `Refusing recovery: reconciled total ($${totals.totalCommittedUsd.toFixed(6)}) exceeds ceiling ($${meta.hard_ceiling_usd.toFixed(2)})`,
        );
      }

      this.db.query(`
        UPDATE meta
        SET stopped = 0, stop_code = NULL, stop_reason = NULL, stopped_at = NULL, stop_trigger_id = NULL, updated_at = ?
        WHERE id = 1
      `).run(recoveredAt);

      return {
        run_id: meta.run_id,
        case_id: row.case_id,
        reservation_id: row.id,
        recovery_token: token,
        original_stop_code: originalStopCode,
        original_stop_reason: originalStopReason,
        policy_code: policyCode,
        conservative_refusal_charge_usd: conservativeChargeUsd,
        settled_api_usd: totals.settledApiUsd,
        total_committed_before_usd: beforeTotals.totalCommittedUsd,
        total_committed_usd: totals.totalCommittedUsd,
        net_conversion_committed_delta_usd: netConversionDelta,
        evidence_path: input.evidencePath,
        evidence_sha256: input.evidenceSha256.toLowerCase(),
        stopped: false,
        paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
        recovered_at: recoveredAt,
      };
    });
  }

  /**
   * Read a complete, deterministic JSON snapshot of budget state, open reservations,
   * per-case ceilings, permanent STOPPED latch, and ledger integrity.
   */
  status(): EnforcerStatus {
    this.assertOpen();
    const meta = this.getMeta();
    const totals = this.computeTotalsTx();
    const ledgerCheck = verifyLedger(this.ledgerPath);
    const ledgerSt = ledgerStatus({ ledgerPath: this.ledgerPath, runId: this.runId });
    const ledgerCommittedUsd = roundMicroUsd(ledgerSt.totals.committed_usd);

    const caseRows = this.db.query(`
      SELECT DISTINCT case_id FROM (
        SELECT case_id FROM reservations
        UNION
        SELECT case_id FROM overhead_charges WHERE case_id IS NOT NULL
        UNION
        SELECT case_id FROM unknown_liabilities WHERE case_id IS NOT NULL
      ) ORDER BY case_id
    `).all() as Array<{ case_id: string }>;

    const termRows = this.db
      .query('SELECT case_id, reason_code, policy_code, reservation_id, conservative_charge_usd, reason, terminated_at FROM terminated_cases ORDER BY case_id')
      .all() as TerminatedCaseSnapshot[];
    const terminatedCases: Record<string, TerminatedCaseSnapshot> = {};
    for (const tr of termRows) {
      terminatedCases[tr.case_id] = {
        ...tr,
        conservative_charge_usd: roundMicroUsd(tr.conservative_charge_usd),
      };
    }

    const cases: Record<string, CaseBudgetSnapshot> = {};
    let activeCaseCount = 0;
    for (const { case_id } of caseRows) {
      const c = this.computeCaseTotalsTx(case_id);
      if (!c.hasPreflight) activeCaseCount++;
      const capUsd = c.hasPreflight ? meta.preflight_cap_usd : meta.max_case_usd;
      cases[case_id] = {
        case_id,
        is_preflight: c.hasPreflight,
        cap_usd: capUsd,
        turns_count: c.turnsCount,
        retries_count: c.retriesCount,
        settled_usd: c.settledUsd,
        conservative_refusal_charge_usd: c.conservativeRefusalChargeUsd,
        unresolved_usd: c.unresolvedUsd,
        overhead_usd: c.overheadUsd,
        unknown_liability_usd: c.unknownLiabilityUsd,
        committed_usd: c.committedUsd,
        remaining_usd: roundMicroUsd(Math.max(0, capUsd - c.committedUsd)),
        ...(terminatedCases[case_id] ? { terminated_policy_refusal: true } : {}),
      };
    }

    const effectiveCommitted = Math.max(totals.totalCommittedUsd, ledgerCommittedUsd);
    const integrityOk =
      ledgerCheck.ok &&
      existsSync(this.lockPath) &&
      totals.totalCommittedUsd + FLOAT_EPS >= ledgerCommittedUsd;

    return {
      schema: STAGE0_STATUS_SCHEMA,
      run_id: meta.run_id,
      run_dir: this.runDir,
      paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
      stopped: meta.stopped === 1,
      stop_code: meta.stop_code,
      stop_reason: meta.stop_reason,
      stopped_at: meta.stopped_at,
      hard_ceiling_usd: meta.hard_ceiling_usd,
      max_case_usd: meta.max_case_usd,
      preflight_cap_usd: meta.preflight_cap_usd,
      vm_overhead_budget_usd: meta.vm_overhead_budget_usd,
      case_count_limit: meta.case_count,
      active_case_count: activeCaseCount,
      max_turns_per_case: meta.max_turns_per_case,
      max_output_tokens_per_call: meta.max_output_tokens_per_call,
      max_task_retries: meta.max_task_retries,
      max_transport_retries_per_call: meta.max_transport_retries_per_call,
      allowed_models: JSON.parse(meta.allowed_models_json) as string[],
      wire_effort: meta.wire_effort,
      settled_api_usd: totals.settledApiUsd,
      conservative_refusal_charge_usd: totals.conservativeRefusalChargeUsd,
      unresolved_reservations_usd: roundMicroUsd(totals.unresolvedApiUsd + totals.unresolvedResVmUsd),
      vm_overhead_usd: roundMicroUsd(totals.settledResVmUsd + totals.directVmOverheadUsd),
      unknown_cost_liability_usd: totals.unknownLiabilityUsd,
      total_committed_usd: effectiveCommitted,
      ledger_committed_usd: ledgerCommittedUsd,
      remaining_usd: roundMicroUsd(Math.max(0, meta.hard_ceiling_usd - effectiveCommitted)),
      open_reservations_count: totals.openReservationsCount,
      total_reservations_count: totals.totalReservationsCount,
      cases,
      terminated_cases: terminatedCases,
      pricing_table_file: meta.pricing_table_file,
      pricing_table_sha256: meta.pricing_table_sha256,
      ledger_verified: ledgerCheck.ok,
      integrity_ok: integrityOk,
    };
  }
}
