/**
 * Paid-run budget ledger.
 *
 * A durable SQLite ledger (bun:sqlite, WAL mode, synchronous=FULL) of every
 * paid request any runner makes. Before a request leaves the process, the
 * runner reserves its worst-case cost; after the response it reconciles the
 * reservation to the provider-reported usage. A reservation that cannot be
 * reconciled (no usage in the response, a network failure after send, a
 * crash) keeps its reserved amount, so the ledger can only overstate spend.
 *
 * Two caps apply to every reservation:
 *   program cap   recorded in the ledger itself when it is created (`init`,
 *                 default $500) and changed only by an explicit `set-cap`;
 *   run budget    --budget-usd (or BRAINBENCH_BUDGET_USD) for this run.
 * A reservation that would cross either cap throws BudgetExceededError and
 * the request is never sent. A run cannot open when its budget exceeds what
 * is left of the program cap. A caller that passes no cap (neither
 * --program-cap-usd nor BRAINBENCH_PROGRAM_CAP_USD) adopts the recorded cap;
 * an explicit cap that disagrees with the recorded one is refused.
 *
 * Every reserve and settle is one `BEGIN IMMEDIATE` transaction, so
 * concurrent runners and joined workers serialize on SQLite's own lock and
 * see each other's spending. The cost of a transaction does not grow with
 * the ledger: per-run and program totals are kept in their own rows. A write
 * that fails (disk full, I/O error, a failed fsync) makes this process refuse
 * all further spending until it restarts.
 *
 * installPaidRequestGuard wraps globalThis.fetch, so every request to a paid
 * provider host is reserved, including SDK retries (each retry is a fetch)
 * and calls gbrain makes internally (write-side extraction, synthesis,
 * embeddings). Cached work that never reaches fetch costs nothing and
 * reserves nothing. Reservations count tool schemas, OpenAI `instructions`,
 * the context an OpenAI `previous_response_id` carries, and the cache-write
 * premium when a request can write the provider's prompt cache.
 *
 * Ledger path: .budget/ledger.sqlite at the repository root (gitignored), or
 * --budget-ledger / BRAINBENCH_BUDGET_LEDGER. A path ending in `.json` means
 * its sibling `.sqlite` ledger. A legacy `ledger.json` (schema 1) beside the
 * ledger migrates once, under both its old lock and the ledger's creation
 * lock: the SQLite file is written and renamed into place, the legacy file is
 * copied to `ledger.json.migrated`, and a tombstone
 * `{"schema_version": 2, "migrated_to": ...}` replaces `ledger.json`, so
 * code from before this change refuses to spend against it.
 *
 * Runbook:
 *   both files present  a real legacy ledger.json beside the SQLite ledger is
 *                       an interrupted migration. If the totals match, run
 *                       `migrate --finish`; if the legacy file has spending
 *                       the SQLite ledger lacks, stop and ask the user.
 *   cap mismatch        unset the override (flag or env) to use the recorded
 *                       cap; run `set-cap` only with the user's authorization.
 * See docs/budget-ledger.md.
 *
 * Shared runs: a wrapper that starts several worker processes (for example
 * longmemeval-batch.sh) opens ONE run with `open` and passes its id to every
 * worker as --budget-run-id (or BRAINBENCH_BUDGET_RUN_ID). Each worker joins
 * that run instead of opening its own, so --budget-usd caps the workers
 * together, across restarted batches too. A joined worker's summary covers
 * only its own requests; only the opener closes the run.
 *
 *   bun runner/ledger/budget-ledger.ts init --budget-ledger <path> [--program-cap-usd <n>] [--reason <text>]
 *   bun runner/ledger/budget-ledger.ts status [--budget-ledger <path>] [--budget-run-id <id>]
 *   bun runner/ledger/budget-ledger.ts verify --budget-ledger <path>
 *   bun runner/ledger/budget-ledger.ts set-cap --budget-ledger <path> --program-cap-usd <n> --reason <text>
 *   bun runner/ledger/budget-ledger.ts migrate --finish --budget-ledger <path>
 *   bun runner/ledger/budget-ledger.ts open --runner <name> --budget-usd <n> [--estimate-usd <n>]
 *   bun runner/ledger/budget-ledger.ts close --budget-run-id <id>
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { countTokens as countO200kTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { countTokens as countCl100kTokens } from 'gpt-tokenizer/encoding/cl100k_base';
import { ANTHROPIC_CACHE_WRITE_1H_MULT, canonicalLookup, ownRow, priceOnDate, type ModelPricing } from '../pricing/model-pricing.ts';
import { lookupEmbeddingPrice } from '../pricing/embedding-pricing.ts';

export const DEFAULT_PROGRAM_CAP_USD = 500;
export const DEFAULT_LEDGER_PATH = resolve(import.meta.dir, '../../.budget/ledger.sqlite');
const CLI = 'bun runner/ledger/budget-ledger.ts';
const LEDGER_FORMAT = 'brainbench-budget-ledger';
const SCHEMA_VERSION = 2;
/** How long a writer waits for another process's transaction before refusing. */
const BUSY_TIMEOUT_MS = 20_000;
const LOCK_WAIT_MS = 60_000;
const LOCK_STALE_MS = 30_000;
/** Status hints at compaction above this size (TODOS.md: ledger compaction). */
const COMPACTION_HINT_BYTES = 100 * 1024 * 1024;

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** A caller mistake (settling an unknown or settled reservation); never a durability failure. */
class LedgerUsageError extends Error {}

export interface LedgerEntry {
  id: string;
  run_id: string;
  description: string;
  reserved_usd: number;
  /** Provider-reported cost; null while open. */
  actual_usd: number | null;
  status: 'reserved' | 'reconciled' | 'charged-reservation';
  input_tokens: number | null;
  output_tokens: number | null;
  created_at: string;
  settled_at: string | null;
  /** Process that made the request, when several processes share one run. */
  participant?: string;
}

export interface LedgerRun {
  run_id: string;
  runner: string;
  budget_usd: number;
  estimate_usd: number | null;
  started_at: string;
  finished_at: string | null;
}

/** The pre-SQLite ledger.json (schema 1); read only to migrate it or by `status` before migration. */
export interface LegacyLedgerFile {
  schema_version: 1;
  program_cap_usd: number;
  runs: LedgerRun[];
  entries: LedgerEntry[];
}

/** A full read of the ledger: its recorded program cap, runs and entries. */
export interface LedgerSnapshot {
  program_cap_usd: number | null;
  runs: LedgerRun[];
  entries: LedgerEntry[];
}

/** Spend that counts against a cap: settled actual cost, or the full reservation while unsettled. */
const committed = (e: LedgerEntry) => e.actual_usd ?? e.reserved_usd;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const usd = (n: number) => `$${n.toFixed(2)}`;
const now = () => new Date().toISOString();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Test seams for crash, fault and interleaving tests. Production code never
 * sets them. `beforeCommit` runs inside every write transaction;
 * `afterCapCheck` runs inside `reserve` between the cap check and the write;
 * `migrationStep` runs after each durable migration step.
 */
export const ledgerTestHooks: {
  beforeCommit?: () => void;
  afterCapCheck?: () => void;
  migrationStep?: (step: 'ledger-written' | 'ledger-renamed' | 'legacy-copied' | 'tombstoned') => void;
} = {};

// ─── Paths, files and locks ─────────────────────────────────────────

export interface LedgerPaths {
  /** The SQLite ledger. */
  ledger: string;
  /** Where a pre-SQLite ledger.json would be. */
  legacy: string;
  /** True when the caller named the `.json` path and was mapped to its `.sqlite` sibling. */
  remapped: boolean;
}

export function ledgerPaths(path: string): LedgerPaths {
  const abs = resolve(path);
  if (abs.endsWith('.json')) return { ledger: `${abs.slice(0, -'.json'.length)}.sqlite`, legacy: abs, remapped: true };
  return { ledger: abs, legacy: `${abs.replace(/\.sqlite$/, '')}.json`, remapped: false };
}

const whoami = () => { try { return `${userInfo().username}@${hostname()}`; } catch { return `unknown@${hostname()}`; } };

/** Flush a file, or a directory's entries, to disk. Windows only flushes a file opened for writing, and can't flush a directory. */
function fsyncPath(path: string): void {
  const windows = process.platform === 'win32';
  if (windows && statSync(path).isDirectory()) return;
  const fd = openSync(path, windows ? 'r+' : 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeFileDurably(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
  const fd = openSync(tmp, 'w');
  try {
    const bytes = Buffer.from(text);
    for (let off = 0; off < bytes.length;) off += writeSync(fd, bytes, off, bytes.length - off);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  fsyncPath(dirname(path));
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

interface LockOwner { pid: number; host: string; nonce: string; created_at: string }
function lockOwner(lock: string): LockOwner | null {
  try {
    const o = JSON.parse(readFileSync(lock, 'utf8'));
    return typeof o?.nonce === 'string' && typeof o?.pid === 'number' ? o as LockOwner : null;
  } catch { return null; }
}

/**
 * An owner-checked lock file, used for ledger creation and migration (SQLite
 * serializes everything else). The file records {pid, host, nonce}. A waiter
 * takes it over only when its owner is a dead process on this host, or when
 * the same owner (same nonce, or for an ownerless lock written by older code,
 * the same mtime) has held it past the stale window. Release removes the lock
 * only while it still carries this holder's nonce.
 */
function withFileLock<T>(lock: string, fn: () => T): T {
  mkdirSync(dirname(lock), { recursive: true });
  const nonce = randomUUID();
  const deadline = Date.now() + LOCK_WAIT_MS;
  const seen = { key: '', since: 0 };
  for (;;) {
    try {
      const fd = openSync(lock, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), nonce, created_at: now() })); fsyncSync(fd); }
      finally { closeSync(fd); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const owner = lockOwner(lock);
      let key: string;
      try { key = owner?.nonce ?? `mtime:${statSync(lock).mtimeMs}`; } catch { continue; }
      const deadOwner = owner !== null && owner.host === hostname() && !pidAlive(owner.pid);
      if (seen.key !== key) Object.assign(seen, { key, since: Date.now() });
      const stale = Date.now() - seen.since > LOCK_STALE_MS && !(owner && owner.host === hostname() && pidAlive(owner.pid));
      if (deadOwner || stale) {
        if ((lockOwner(lock)?.nonce ?? `mtime:${(() => { try { return statSync(lock).mtimeMs; } catch { return -1; } })()}`) === key) rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() > deadline) {
        throw new BudgetExceededError(`budget ledger lock ${lock} has been held for over ${LOCK_WAIT_MS / 1000} s by ${owner ? `pid ${owner.pid} on ${owner.host}` : 'an unknown process'}; another process is creating or migrating the ledger. Retry when it finishes; if no such process exists, ask the user before deleting the lock.`);
      }
      sleepSync(25);
    }
  }
  try { return fn(); }
  finally { if (lockOwner(lock)?.nonce === nonce) rmSync(lock, { force: true }); }
}

type LegacyState =
  | { kind: 'absent' }
  | { kind: 'tombstone'; migrated_to: string }
  | { kind: 'ledger'; file: LegacyLedgerFile }
  | { kind: 'unrecognized'; detail: string };

function legacyState(path: string): LegacyState {
  if (!existsSync(path)) return { kind: 'absent' };
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { return { kind: 'unrecognized', detail: `not valid JSON: ${(error as Error).message}` }; }
  if (parsed?.schema_version === SCHEMA_VERSION && typeof parsed.migrated_to === 'string') return { kind: 'tombstone', migrated_to: parsed.migrated_to };
  if (parsed?.schema_version === 1 && Array.isArray(parsed.runs) && Array.isArray(parsed.entries)) return { kind: 'ledger', file: parsed as unknown as LegacyLedgerFile };
  return { kind: 'unrecognized', detail: `schema_version ${JSON.stringify(parsed?.schema_version)}` };
}

function unrecognizedLegacy(paths: LedgerPaths, detail: string): BudgetExceededError {
  return new BudgetExceededError(`unreadable budget ledger at ${paths.legacy} (${detail}): it sits where a legacy ledger.json for ${paths.ledger} would be, and it is neither a schema-1 ledger nor a migration tombstone. Refusing to spend. Stop and ask the user what the file is before moving it.`);
}

const missingLedgerMessage = (ledger: string) =>
  `no budget ledger at ${ledger}. Create it with: ${CLI} init --budget-ledger ${ledger} --program-cap-usd <dollars> --reason "<why>" (ask the user for the cap if you do not know it)`;

// ─── SQLite storage ─────────────────────────────────────────────────

const LEASE_EXTENSIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS lease_extensions (seq INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
  previous_budget_usd REAL NOT NULL, new_budget_usd REAL NOT NULL, program_cap_usd REAL NOT NULL,
  committed_usd REAL NOT NULL, by TEXT NOT NULL, at TEXT NOT NULL);
`;

const SCHEMA = `
CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE caps (seq INTEGER PRIMARY KEY AUTOINCREMENT, program_cap_usd REAL NOT NULL, kind TEXT NOT NULL, reason TEXT, by TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE runs (run_id TEXT PRIMARY KEY, runner TEXT NOT NULL, budget_usd REAL NOT NULL, estimate_usd REAL, started_at TEXT NOT NULL, finished_at TEXT,
  committed_usd REAL NOT NULL DEFAULT 0, overshoot_usd REAL NOT NULL DEFAULT 0);
CREATE TABLE entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, run_id TEXT NOT NULL, description TEXT NOT NULL,
  reserved_usd REAL NOT NULL, actual_usd REAL, status TEXT NOT NULL, input_tokens INTEGER, output_tokens INTEGER,
  created_at TEXT NOT NULL, settled_at TEXT, participant TEXT, legacy INTEGER NOT NULL DEFAULT 0);
CREATE INDEX entries_by_run ON entries (run_id, participant);
CREATE TABLE program (id INTEGER PRIMARY KEY CHECK (id = 1), committed_usd REAL NOT NULL, overshoot_usd REAL NOT NULL);
${LEASE_EXTENSIONS_SCHEMA}`;

export interface LeaseExtension {
  seq: number;
  run_id: string;
  previous_budget_usd: number;
  new_budget_usd: number;
  program_cap_usd: number;
  committed_usd: number;
  by: string;
  at: string;
}

const fmtUsd = (n: number) => (Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? n.toFixed(2) : n.toFixed(6));
const fmtCapUsd = (n: number) => {
  const up = Math.ceil((n - 1e-12) * 1e6) / 1e6;
  return fmtUsd(up + 1e-9 < n ? Math.ceil(n * 1e6) / 1e6 : up);
};
const shellArg = (s: string) => (/^[A-Za-z0-9._/@:+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

interface Conn { db: Database; dev: number; ino: number }
const conns = new Map<string, Conn>();
/** Ledgers this process stopped spending against after a failed write. */
const failedWrites = new Map<string, string>();

function unreadable(ledger: string, detail: string): BudgetExceededError {
  return new BudgetExceededError(`unreadable budget ledger at ${ledger} (${detail}); refusing to spend without it. Inspect it with: ${CLI} verify --budget-ledger ${ledger} (recovery: docs/budget-ledger.md)`);
}

function checkFormat(db: Database, ledger: string): void {
  let format: { value: string } | null;
  try { format = db.query(`SELECT value FROM ledger_meta WHERE key = 'format'`).get() as { value: string } | null; }
  catch (error) {
    const message = (error as Error).message;
    throw unreadable(ledger, /no such table/.test(message) ? `not a ${LEDGER_FORMAT} file: ${message}` : message);
  }
  if (format?.value !== LEDGER_FORMAT) throw unreadable(ledger, `not a ${LEDGER_FORMAT} file`);
}

/** The process's connection to `ledger`, reopened when the file was replaced. Never creates the file. */
function connect(ledger: string): Conn {
  let st: ReturnType<typeof statSync>;
  try { st = statSync(ledger); }
  catch { conns.get(ledger)?.db.close(); conns.delete(ledger); throw new BudgetExceededError(missingLedgerMessage(ledger)); }
  const cached = conns.get(ledger);
  if (cached && cached.dev === st.dev && cached.ino === st.ino) return cached;
  if (cached) {
    // The file was replaced (restored or moved) under this process. SQLite does not remove the WAL of a moved
    // database on close, so the old WAL would be replayed into the new file: checkpoint it into the old file and
    // truncate it first.
    try { cached.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* the old file is gone; nothing to replay */ }
    cached.db.close();
  }
  conns.delete(ledger);
  let db: Database;
  try {
    db = new Database(ledger, { readwrite: true, create: false, strict: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = FULL');
  } catch (error) { throw unreadable(ledger, (error as Error).message); }
  try { checkFormat(db, ledger); } catch (error) { db.close(); throw error; }
  const conn = { db, dev: st.dev, ino: st.ino };
  conns.set(ledger, conn);
  return conn;
}

/** Close this process's ledger connections (tests, and before a file is moved). */
export function closeLedgers(): void {
  for (const c of conns.values()) c.db.close();
  conns.clear();
  failedWrites.clear();
}

/** One BEGIN IMMEDIATE transaction. A failure other than a refusal stops this process's spending against the ledger. */
function write<T>(ledger: string, what: string, fn: (db: Database) => T): T {
  const failed = failedWrites.get(ledger);
  if (failed) throw new BudgetExceededError(`${what}: an earlier write to the budget ledger ${ledger} failed in this process (${failed}), so it refuses further spending. Restart the run after checking the ledger with: ${CLI} verify --budget-ledger ${ledger}`);
  const { db } = connect(ledger);
  try {
    return db.transaction(() => { const result = fn(db); ledgerTestHooks.beforeCommit?.(); return result; }).immediate();
  } catch (error) {
    if (error instanceof BudgetExceededError || error instanceof LedgerUsageError) throw error;
    const code = (error as { code?: string }).code;
    if (code === 'SQLITE_BUSY') {
      throw new BudgetExceededError(`${what}: the budget ledger ${ledger} stayed locked by another process for ${BUSY_TIMEOUT_MS / 1000} s; nothing was reserved. Check for a stuck runner (\`${CLI} status --budget-ledger ${ledger}\`) before retrying.`);
    }
    const detail = `${code ? `${code}: ` : ''}${(error as Error).message}`;
    failedWrites.set(ledger, detail);
    throw new BudgetExceededError(`${what}: writing the budget ledger ${ledger} failed (${detail}); this process refuses further spending. Check the ledger with: ${CLI} verify --budget-ledger ${ledger} before restarting.`);
  }
}

const currentCap = (db: Database) => (db.query('SELECT program_cap_usd FROM caps ORDER BY seq DESC LIMIT 1').get() as { program_cap_usd: number }).program_cap_usd;
const programRow = (db: Database) => db.query('SELECT committed_usd, overshoot_usd FROM program WHERE id = 1').get() as { committed_usd: number; overshoot_usd: number };

/**
 * Write a complete ledger file at `ledger`: build it at a temporary path,
 * fsync it, rename it into place and fsync the directory. A crash before the
 * rename leaves no ledger (and the legacy file, if any, untouched).
 */
function buildLedgerFile(ledger: string, cap: { usd: number; kind: 'open' | 'migration'; reason: string }, legacy: LegacyLedgerFile | null, migratedFrom: string | null): void {
  mkdirSync(dirname(ledger), { recursive: true });
  for (const f of readdirSync(dirname(ledger)).sort()) if (f.startsWith(`${basename(ledger)}.building-`)) rmSync(join(dirname(ledger), f), { force: true });
  const tmp = `${ledger}.building-${process.pid}-${randomUUID().slice(0, 8)}`;
  const db = new Database(tmp, { create: true, strict: true });
  try {
    db.exec('PRAGMA journal_mode = DELETE');
    db.exec('PRAGMA synchronous = FULL');
    db.transaction(() => {
      db.exec(SCHEMA);
      const meta = db.query('INSERT INTO ledger_meta (key, value) VALUES (?, ?)');
      meta.run('format', LEDGER_FORMAT);
      meta.run('schema_version', String(SCHEMA_VERSION));
      meta.run('created_at', now());
      if (migratedFrom) meta.run('migrated_from', migratedFrom);
      db.query('INSERT INTO caps (program_cap_usd, kind, reason, by, at) VALUES (?, ?, ?, ?, ?)').run(cap.usd, cap.kind, cap.reason, whoami(), now());
      const runs = legacy?.runs ?? [];
      const entries = legacy?.entries ?? [];
      const insertRun = db.query('INSERT INTO runs (run_id, runner, budget_usd, estimate_usd, started_at, finished_at, committed_usd, overshoot_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const r of runs) {
        const mine = entries.filter(e => e.run_id === r.run_id);
        insertRun.run(r.run_id, r.runner, r.budget_usd, r.estimate_usd ?? null, r.started_at, r.finished_at ?? null,
          sum(mine.map(committed)), sum(mine.map(e => Math.max(0, committed(e) - e.reserved_usd))));
      }
      const insertEntry = db.query(`INSERT INTO entries (id, run_id, description, reserved_usd, actual_usd, status, input_tokens, output_tokens, created_at, settled_at, participant, legacy)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`);
      for (const e of entries) {
        insertEntry.run(e.id, e.run_id, e.description, e.reserved_usd, e.actual_usd, e.status, e.input_tokens ?? null, e.output_tokens ?? null,
          e.created_at, e.settled_at ?? null, e.participant ?? null);
      }
      db.query('INSERT INTO program (id, committed_usd, overshoot_usd) VALUES (1, ?, ?)').run(sum(entries.map(committed)), sum(entries.map(e => Math.max(0, committed(e) - e.reserved_usd))));
    })();
  } finally { db.close(); }
  fsyncPath(tmp);
  ledgerTestHooks.migrationStep?.('ledger-written');
  renameSync(tmp, ledger);
  fsyncPath(dirname(ledger));
}

/** Create a fresh ledger under its creation lock; a no-op when another process created it first. */
function createLedger(paths: LedgerPaths, capUsd: number, reason: string): void {
  withFileLock(`${paths.ledger}.lock`, () => {
    if (existsSync(paths.ledger)) return;
    buildLedgerFile(paths.ledger, { usd: capUsd, kind: 'open', reason }, null, null);
  });
}

function legacyTotals(file: LegacyLedgerFile) {
  return { committed_usd: sum(file.entries.map(committed)), requests: file.entries.length };
}

function sqliteTotals(ledger: string) {
  const { db } = connect(ledger);
  const row = db.query('SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS committed_usd, COUNT(*) AS requests FROM entries').get() as { committed_usd: number; requests: number };
  return row;
}

/** Pure formatter for a real legacy ledger beside the SQLite ledger (no SQLite I/O). */
function formatBothPresentMessage(
  paths: LedgerPaths,
  file: LegacyLedgerFile,
  current: { committed_usd: number; requests: number } | null,
): { message: string; totalsMatch: boolean } {
  const legacy = legacyTotals(file);
  if (current === null) {
    return {
      totalsMatch: false,
      message: `both a legacy ledger ${paths.legacy} ($${legacy.committed_usd.toFixed(4)} in ${legacy.requests} requests) and the SQLite ledger ${paths.ledger} are present, and the SQLite ledger could not be read. Refusing to spend. Stop and ask the user; do not delete or rename either file.`,
    };
  }
  const totalsMatch = Math.abs(legacy.committed_usd - current.committed_usd) < 0.005 && legacy.requests === current.requests;
  return {
    totalsMatch,
    message: totalsMatch
      ? `both a legacy ledger ${paths.legacy} and the SQLite ledger ${paths.ledger} are present: an interrupted migration (totals match: $${current.committed_usd.toFixed(4)} in ${current.requests} requests). Finish it with: ${CLI} migrate --finish --budget-ledger ${paths.ledger}`
      : `both a legacy ledger ${paths.legacy} ($${legacy.committed_usd.toFixed(4)} in ${legacy.requests} requests) and the SQLite ledger ${paths.ledger} ($${current.committed_usd.toFixed(4)} in ${current.requests} requests) are present and their totals differ: the legacy file has spending the SQLite ledger lacks, or the reverse. Refusing to spend. Stop and ask the user; do not delete or rename either file.`,
  };
}

/** The DX-6 message for a real legacy ledger beside the SQLite ledger. */
function bothPresentMessage(paths: LedgerPaths, file: LegacyLedgerFile): { message: string; totalsMatch: boolean } {
  return formatBothPresentMessage(paths, file, sqliteTotals(paths.ledger));
}

/** Copy the legacy file to `.migrated`, then atomically replace it with a tombstone (the legacy path is never missing). */
function tombstoneLegacy(paths: LedgerPaths): void {
  const migrated = `${paths.legacy}.migrated`;
  const tmp = `${migrated}.tmp-${process.pid}`;
  copyFileSync(paths.legacy, tmp);
  fsyncPath(tmp);
  renameSync(tmp, migrated);
  fsyncPath(dirname(migrated));
  ledgerTestHooks.migrationStep?.('legacy-copied');
  writeFileDurably(paths.legacy, JSON.stringify({ schema_version: SCHEMA_VERSION, migrated_to: paths.ledger, migrated_at: now(),
    note: 'This ledger moved to SQLite. Use gbrain-evals 0.10.12 or later; see docs/budget-ledger.md.' }, null, 2) + '\n');
  ledgerTestHooks.migrationStep?.('tombstoned');
}

/**
 * Migrate a legacy ledger.json into a new SQLite ledger. Holds the legacy
 * file's lock (the one older code takes) and the ledger's creation lock.
 * The legacy file's program_cap_usd only recorded its last writer's flag, so
 * the migrated ledger records `capUsd` instead.
 */
type MigrateCapUsd = number | ((legacy: LegacyLedgerFile) => number);

function migrateLegacy(paths: LedgerPaths, capUsd: MigrateCapUsd, log: (line: string) => void): void {
  withFileLock(`${paths.legacy}.lock`, () => withFileLock(`${paths.ledger}.lock`, () => {
    const state = legacyState(paths.legacy);
    if (state.kind !== 'ledger') return;
    if (existsSync(paths.ledger)) throw new BudgetExceededError(bothPresentMessage(paths, state.file).message);
    const resolvedCap = typeof capUsd === 'function' ? capUsd(state.file) : capUsd;
    buildLedgerFile(paths.ledger, { usd: resolvedCap, kind: 'migration', reason: `migrated from ${paths.legacy} (${state.file.entries.length} entries)` }, state.file, paths.legacy);
    ledgerTestHooks.migrationStep?.('ledger-renamed');
    tombstoneLegacy(paths);
    log(`[budget] migrated ${paths.legacy} to ${paths.ledger} (program cap $${resolvedCap.toFixed(2)}); the old file is kept as ${paths.legacy}.migrated`);
  }));
}

/** Finish an interrupted migration whose totals match (CLI `migrate --finish`). */
export function finishMigration(ledgerPath: string): { ledger: string; legacy: string; migrated: string } {
  const paths = ledgerPaths(ledgerPath);
  withFileLock(`${paths.legacy}.lock`, () => withFileLock(`${paths.ledger}.lock`, () => {
    const state = legacyState(paths.legacy);
    if (state.kind === 'tombstone' || state.kind === 'absent') throw new BudgetExceededError(`nothing to finish: ${paths.legacy} is ${state.kind === 'absent' ? 'absent' : 'already a migration tombstone'}`);
    if (state.kind === 'unrecognized') throw unrecognizedLegacy(paths, state.detail);
    if (!existsSync(paths.ledger)) throw new BudgetExceededError(`nothing to finish: ${paths.ledger} does not exist yet; the next paid run (or \`${CLI} init --budget-ledger ${paths.ledger}\`) migrates ${paths.legacy}`);
    const both = bothPresentMessage(paths, state.file);
    if (!both.totalsMatch) throw new BudgetExceededError(both.message);
    tombstoneLegacy(paths);
  }));
  return { ledger: paths.ledger, legacy: paths.legacy, migrated: `${paths.legacy}.migrated` };
}

/**
 * Make sure the SQLite ledger exists and may be spent against: migrate a
 * legacy file, refuse conflicting or unknown files, and create a missing
 * ledger only when `create` is given.
 */
function ensureLedger(paths: LedgerPaths, options: { migrateCapUsd: MigrateCapUsd; create: { capUsd: number; reason: string } | null; log?: (line: string) => void }): void {
  const state = legacyState(paths.legacy);
  if (state.kind === 'unrecognized') throw unrecognizedLegacy(paths, state.detail);
  if (existsSync(paths.ledger)) {
    if (state.kind === 'ledger') throw new BudgetExceededError(bothPresentMessage(paths, state.file).message);
    connect(paths.ledger);
    return;
  }
  if (state.kind === 'ledger') { migrateLegacy(paths, options.migrateCapUsd, options.log ?? (l => process.stderr.write(l + '\n'))); connect(paths.ledger); return; }
  if (state.kind === 'tombstone') {
    throw new BudgetExceededError(`${paths.legacy} records that its ledger moved to ${state.migrated_to}, but ${paths.ledger} does not exist. Spending is refused so the recorded spending is not forgotten: stop and ask the user where the ledger went.`);
  }
  if (!options.create) throw new BudgetExceededError(missingLedgerMessage(paths.ledger));
  createLedger(paths, options.create.capUsd, options.create.reason);
  connect(paths.ledger);
}

/** Create a ledger with a recorded program cap, or migrate the legacy file at its path (CLI `init`). */
export function initLedger(options: { ledgerPath: string; programCapUsd?: number | null; reason?: string | null; log?: (line: string) => void }): { ledger: string; created: boolean; migrated: boolean; program_cap_usd: number } {
  const paths = ledgerPaths(options.ledgerPath);
  const capUsd = options.programCapUsd ?? DEFAULT_PROGRAM_CAP_USD;
  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new BudgetExceededError('--program-cap-usd must be a positive number of dollars');
  if (existsSync(paths.ledger)) {
    throw new BudgetExceededError(`a budget ledger already exists at ${paths.ledger} (program cap $${currentCap(connect(paths.ledger).db).toFixed(2)}); \`init\` never changes it. See \`${CLI} status --budget-ledger ${paths.ledger}\`; change the cap only with set-cap after the user approves.`);
  }
  const migrating = legacyState(paths.legacy).kind === 'ledger';
  ensureLedger(paths, { migrateCapUsd: capUsd, create: { capUsd, reason: options.reason ?? 'init' }, log: options.log });
  return { ledger: paths.ledger, created: true, migrated: migrating, program_cap_usd: currentCap(connect(paths.ledger).db) };
}

/** Record a new program cap (CLI `set-cap`); refuses a cap below committed spend. */
export function setProgramCap(options: { ledgerPath: string; programCapUsd: number; reason: string }): { ledger: string; program_cap_usd: number; previous_cap_usd: number; committed_usd: number } {
  const paths = ledgerPaths(options.ledgerPath);
  if (!Number.isFinite(options.programCapUsd) || options.programCapUsd <= 0) throw new BudgetExceededError('--program-cap-usd must be a positive number of dollars');
  if (!options.reason?.trim()) throw new BudgetExceededError('set-cap needs --reason "<why the user approved this cap>"');
  const state = legacyState(paths.legacy);
  if (state.kind === 'ledger' && existsSync(paths.ledger)) throw new BudgetExceededError(bothPresentMessage(paths, state.file).message);
  if (!existsSync(paths.ledger)) throw new BudgetExceededError(missingLedgerMessage(paths.ledger));
  return write(paths.ledger, 'set-cap', db => {
    const previous = currentCap(db);
    const program = programRow(db);
    if (options.programCapUsd < program.committed_usd) {
      throw new BudgetExceededError(`refusing a program cap of $${options.programCapUsd.toFixed(2)}: the ledger ${paths.ledger} has already committed $${program.committed_usd.toFixed(2)}`);
    }
    db.query('INSERT INTO caps (program_cap_usd, kind, reason, by, at) VALUES (?, ?, ?, ?, ?)').run(options.programCapUsd, 'set_cap', options.reason, whoami(), now());
    return { ledger: paths.ledger, program_cap_usd: options.programCapUsd, previous_cap_usd: previous, committed_usd: program.committed_usd };
  });
}

/**
 * Raise one run's budget (a campaign run whose cap the user raised; `shootout-cell.ts raise-cap`). Refuses a lower
 * budget than the run's current one, and a budget above the ledger's program cap.
 */
export function setRunBudget(options: { ledgerPath: string; runId: string; budgetUsd: number }): { run_id: string; budget_usd: number; previous_budget_usd: number } {
  const paths = ledgerPaths(options.ledgerPath);
  if (!Number.isFinite(options.budgetUsd) || options.budgetUsd <= 0) throw new BudgetExceededError('a run budget must be a positive number of dollars');
  if (!existsSync(paths.ledger)) throw new BudgetExceededError(missingLedgerMessage(paths.ledger));
  return write(paths.ledger, 'set-run-budget', db => {
    const run = db.query('SELECT budget_usd FROM runs WHERE run_id = ?').get(options.runId) as { budget_usd: number } | null;
    if (!run) throw new BudgetExceededError(`no run ${options.runId} in ${paths.ledger}`);
    if (options.budgetUsd < run.budget_usd) throw new BudgetExceededError(`refusing to lower run ${options.runId} from $${run.budget_usd.toFixed(2)} to $${options.budgetUsd.toFixed(2)}`);
    if (options.budgetUsd > currentCap(db) + 1e-9) throw new BudgetExceededError(`run budget $${options.budgetUsd.toFixed(2)} is above the program cap $${currentCap(db).toFixed(2)}; raise the cap first`);
    db.query('UPDATE runs SET budget_usd = ? WHERE run_id = ?').run(options.budgetUsd, options.runId);
    return { run_id: options.runId, budget_usd: options.budgetUsd, previous_budget_usd: run.budget_usd };
  });
}

// ─── Readers ────────────────────────────────────────────────────────

const ENTRY_COLUMNS = 'id, run_id, description, reserved_usd, actual_usd, status, input_tokens, output_tokens, created_at, settled_at, participant';
const RUN_COLUMNS = 'run_id, runner, budget_usd, estimate_usd, started_at, finished_at';
/** Provider-reported spend: the settled cost of reconciled entries (ledgerTotals' measured). */
const MEASURED_SQL = `COALESCE(SUM(CASE WHEN status = 'reconciled' THEN actual_usd ELSE 0 END), 0)`;

/**
 * Read-only snapshot of the ledger at `ledgerPath`. Before migration it reads
 * the legacy ledger.json (with no recorded cap); a missing ledger reads as
 * empty. It never creates or migrates anything.
 */
export function readLedger(ledgerPath: string = DEFAULT_LEDGER_PATH): LedgerSnapshot {
  const paths = ledgerPaths(ledgerPath);
  if (!existsSync(paths.ledger)) {
    const state = legacyState(paths.legacy);
    if (state.kind === 'ledger') return { program_cap_usd: null, runs: state.file.runs, entries: state.file.entries };
    return { program_cap_usd: null, runs: [], entries: [] };
  }
  const { db } = connect(paths.ledger);
  const entries = (db.query(`SELECT ${ENTRY_COLUMNS} FROM entries ORDER BY seq`).all() as Array<LedgerEntry & { participant: string | null }>)
    .map(({ participant, ...e }) => (participant === null ? e : { ...e, participant }));
  return { program_cap_usd: currentCap(db), runs: db.query(`SELECT ${RUN_COLUMNS} FROM runs ORDER BY rowid`).all() as LedgerRun[], entries };
}

export interface LedgerTotals {
  /** The recorded program cap; null before the ledger exists (or before a legacy file migrates). */
  program_cap_usd: number | null;
  committed_usd: number;
  /** Spend on settled entries (reconciled plus charged reservations; excludes open in-flight reservations). */
  settled_usd: number;
  /** Sum of worst-case reservations for currently open (unsettled) in-flight requests. */
  inflight_reserved_usd: number;
  /** Largest single open (unsettled) in-flight reservation, or 0 when none are in flight. */
  max_inflight_reserved_usd: number;
  reconciled_usd: number;
  open_reservations_usd: number;
  remaining_usd: number | null;
  requests: number;
  /** Settled cost above the reservation, summed over requests (see priceRequest). */
  overshoot_usd: number;
  /** Committed spend split by what is known: provider-reported cost of reconciled requests, and what is held for requests whose usage is unknown (see RunSummary). */
  measured_usd: number;
  usage_unknown_usd: number;
}

/** A settled entry's cost is provider-reported only when it reconciled; a charged reservation or an open one is held with its usage unknown. */
const measured = (e: LedgerEntry) => (e.status === 'reconciled' ? e.actual_usd ?? 0 : 0);

export function ledgerTotals(ledger: LedgerSnapshot): LedgerTotals {
  const committedUsd = sum(ledger.entries.map(committed));
  const settledUsd = sum(ledger.entries.filter(e => e.actual_usd !== null).map(e => e.actual_usd!));
  const open = ledger.entries.filter(e => e.actual_usd === null).map(e => e.reserved_usd);
  const inflightUsd = sum(open);
  const maxInflightUsd = open.length ? Math.max(...open) : 0;
  return {
    program_cap_usd: ledger.program_cap_usd,
    committed_usd: committedUsd,
    settled_usd: settledUsd,
    inflight_reserved_usd: inflightUsd,
    max_inflight_reserved_usd: maxInflightUsd,
    reconciled_usd: settledUsd,
    open_reservations_usd: inflightUsd,
    remaining_usd: ledger.program_cap_usd === null ? null : ledger.program_cap_usd - committedUsd,
    requests: ledger.entries.length,
    overshoot_usd: sum(ledger.entries.map(e => Math.max(0, committed(e) - e.reserved_usd))),
    measured_usd: sum(ledger.entries.map(measured)),
    usage_unknown_usd: committedUsd - sum(ledger.entries.map(measured)),
  };
}

export type LedgerRunStatus = LedgerRun & {
  committed_usd: number;
  settled_usd: number;
  inflight_reserved_usd: number;
  max_inflight_reserved_usd: number;
  remaining_usd: number;
  overshoot_usd: number;
  measured_usd: number;
  usage_unknown_usd: number;
};

/** True when a run's settled spend has reached stopUsd (excludes open in-flight reservations, with 1e-9 float tolerance). */
export function stopReached(run: Pick<LedgerRunStatus, 'settled_usd'>, stopUsd: number): boolean {
  return run.settled_usd + 1e-9 >= stopUsd;
}

export interface LedgerStatus {
  ledger: string;
  /** sqlite: the ledger exists; legacy: only an unmigrated ledger.json; conflict: both; missing: neither. */
  state: 'sqlite' | 'legacy' | 'conflict' | 'missing';
  totals: LedgerTotals;
  run: LedgerRunStatus | null;
  runs: number;
  open_runs: number;
  last_cap_change: { program_cap_usd: number; kind: string; reason: string | null; by: string; at: string } | null;
  size_bytes: number | null;
  read_ms: number;
  hints: string[];
}

const RUNBOOK_HINTS = [
  'both files present: a real legacy ledger.json beside the SQLite ledger is an interrupted migration; if the totals match run `migrate --finish`, otherwise stop and ask the user',
  'cap mismatch: unset --program-cap-usd / BRAINBENCH_PROGRAM_CAP_USD to use the recorded cap; run `set-cap` only with the user\'s authorization',
];

/** Read-only durable per-run spend totals from a SQLite ledger (SUM(COALESCE(actual_usd, reserved_usd)) per run).
 *  Throws if the ledger exists and cannot be opened or queried so callers fail closed rather than undercounting. */
export function readLedgerRunSpend(ledgerPath: string, runIdPrefix?: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!existsSync(ledgerPath)) return out;
  const db = new Database(ledgerPath, { readonly: true });
  try {
    const rows = db.query<{ run_id: string; total_usd: number }, []>(
      `SELECT r.run_id, COALESCE(SUM(COALESCE(e.actual_usd, e.reserved_usd)), 0) AS total_usd
       FROM runs r LEFT JOIN entries e ON e.run_id = r.run_id GROUP BY r.run_id`,
    ).all();
    for (const r of rows) {
      if (runIdPrefix && !r.run_id.startsWith(runIdPrefix)) continue;
      out.set(r.run_id, Number(r.total_usd) || 0);
    }
    const orphanRows = db.query<{ run_id: string; total_usd: number }, []>(
      `SELECT run_id, COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS total_usd
       FROM entries WHERE run_id NOT IN (SELECT run_id FROM runs) GROUP BY run_id`,
    ).all();
    for (const r of orphanRows) {
      if (runIdPrefix && !r.run_id.startsWith(runIdPrefix)) continue;
      out.set(r.run_id, (out.get(r.run_id) ?? 0) + (Number(r.total_usd) || 0));
    }
    return out;
  } finally {
    db.close();
  }
}

/** Read-only durable spend of one metering-proxy key inside a run: the entries the proxy reserved for it (their
 *  description ends in " [<key>]"), settled ones at their charge and open ones at their reservation. `open` counts the
 *  entries still unsettled. Throws if the ledger exists and cannot be read, so callers never take a failed read for $0. */
export function readLedgerKeySpend(ledgerPath: string, runId: string, key: string): { usd: number; requests: number; open: number } {
  if (!existsSync(ledgerPath)) return { usd: 0, requests: 0, open: 0 };
  const db = new Database(ledgerPath, { readonly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const suffix = ` [${key}]`;
    const row = db.query<{ usd: number; requests: number; open: number }, [string, string, string]>(
      `SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS usd, COUNT(*) AS requests,
         COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN 1 ELSE 0 END), 0) AS open
       FROM entries WHERE run_id = ? AND substr(description, -length(?)) = ?`,
    ).get(runId, suffix, suffix);
    return { usd: Number(row?.usd) || 0, requests: Number(row?.requests) || 0, open: Number(row?.open) || 0 };
  } finally {
    db.close();
  }
}

/** Single-query read-only map of durable spend per metering-proxy key (" [<key>]" suffix) within one run.
 *  Avoids opening SQLite O(N) times when summarizing multi-hundred-pair runs. */
export function readLedgerRunKeySpends(ledgerPath: string, runId: string): Map<string, number> {
  const out = new Map<string, number>();
  if (!existsSync(ledgerPath)) return out;
  const db = new Database(ledgerPath, { readonly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const rows = db.query<{ description: string; usd: number }, [string]>(
      `SELECT description, COALESCE(actual_usd, reserved_usd) AS usd FROM entries WHERE run_id = ?`,
    ).all(runId);
    for (const row of rows) {
      const m = / \[([^\[\]]+)\]$/.exec(row.description);
      if (!m) continue;
      const key = m[1]!;
      out.set(key, (out.get(key) ?? 0) + (Number(row.usd) || 0));
    }
    return out;
  } finally {
    db.close();
  }
}

/** Read-only count of unsettled (actual_usd IS NULL) reservation rows for `runId` (or one `key` within `runId`).
 *  Returns `{ exists: false, open: 0 }` when the ledger file or `runs` row is absent so callers never treat missing
 *  accounting as settled, and includes $0 open reservations. */
export function readLedgerOpenEntries(ledgerPath: string, runId: string, key?: string): { exists: boolean; open: number } {
  if (!existsSync(ledgerPath)) return { exists: false, open: 0 };
  const db = new Database(ledgerPath, { readonly: true });
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const runRow = db.query<{ one: number }, [string]>(`SELECT 1 AS one FROM runs WHERE run_id = ?`).get(runId);
    if (!runRow) return { exists: false, open: 0 };
    if (key) {
      const suffix = ` [${key}]`;
      const row = db.query<{ open: number }, [string, string, string]>(
        `SELECT COUNT(*) AS open FROM entries WHERE run_id = ? AND actual_usd IS NULL AND substr(description, -length(?)) = ?`,
      ).get(runId, suffix, suffix);
      return { exists: true, open: Number(row?.open) || 0 };
    }
    const row = db.query<{ open: number }, [string]>(
      `SELECT COUNT(*) AS open FROM entries WHERE run_id = ? AND actual_usd IS NULL`,
    ).get(runId);
    return { exists: true, open: Number(row?.open) || 0 };
  } finally {
    db.close();
  }
}

/** Read-only status of the ledger at `ledgerPath`, plus one run when `runId` names it. Never creates or migrates. */
export function ledgerStatus(options: { ledgerPath?: string; runId?: string | null } = {}): LedgerStatus {
  const t0 = performance.now();
  const paths = ledgerPaths(options.ledgerPath ?? DEFAULT_LEDGER_PATH);
  const legacy = legacyState(paths.legacy);
  const exists = existsSync(paths.ledger);
  const hints: string[] = [];
  let state: LedgerStatus['state'];
  let snapshotRuns: LedgerRun[] = [];
  let totals: LedgerTotals;
  let lastCap: LedgerStatus['last_cap_change'] = null;
  let run: LedgerRunStatus | null = null;
  if (exists) {
    state = legacy.kind === 'ledger' ? 'conflict' : 'sqlite';
    if (legacy.kind === 'ledger') hints.push(bothPresentMessage(paths, legacy.file).message);
    if (legacy.kind === 'unrecognized') hints.push(unrecognizedLegacy(paths, legacy.detail).message);
    const { db } = connect(paths.ledger);
    const snap = db.transaction(() => {
      const cap = currentCap(db);
      const agg = db.query(`SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS committed_usd, COALESCE(SUM(actual_usd), 0) AS reconciled_usd,
        COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS open_usd,
        COALESCE(MAX(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS max_open_usd,
        COUNT(*) AS requests, ${MEASURED_SQL} AS measured_usd FROM entries`).get() as { committed_usd: number; reconciled_usd: number; open_usd: number; max_open_usd: number; requests: number; measured_usd: number };
      const program = programRow(db);
      const runs = db.query(`SELECT ${RUN_COLUMNS} FROM runs`).all() as LedgerRun[];
      const capRow = db.query('SELECT program_cap_usd, kind, reason, by, at FROM caps ORDER BY seq DESC LIMIT 1').get() as LedgerStatus['last_cap_change'];
      let runRow: LedgerRunStatus | null = null;
      if (options.runId) {
        const r = db.query(`SELECT ${RUN_COLUMNS}, committed_usd, overshoot_usd,
          (SELECT COALESCE(SUM(actual_usd), 0) FROM entries WHERE entries.run_id = runs.run_id) AS settled_usd,
          (SELECT COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) FROM entries WHERE entries.run_id = runs.run_id) AS inflight_reserved_usd,
          (SELECT COALESCE(MAX(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) FROM entries WHERE entries.run_id = runs.run_id) AS max_inflight_reserved_usd,
          (SELECT ${MEASURED_SQL} FROM entries WHERE entries.run_id = runs.run_id) AS measured_usd
          FROM runs WHERE run_id = ?`).get(options.runId) as (LedgerRun & { committed_usd: number; settled_usd: number; inflight_reserved_usd: number; max_inflight_reserved_usd: number; overshoot_usd: number; measured_usd: number }) | null;
        if (r) runRow = { ...r, remaining_usd: r.budget_usd - r.committed_usd, usage_unknown_usd: r.committed_usd - r.measured_usd };
      }
      return { cap, agg, program, runs, capRow, runRow };
    })();
    totals = { program_cap_usd: snap.cap, committed_usd: snap.agg.committed_usd, settled_usd: snap.agg.reconciled_usd, inflight_reserved_usd: snap.agg.open_usd,
      max_inflight_reserved_usd: snap.agg.max_open_usd, reconciled_usd: snap.agg.reconciled_usd, open_reservations_usd: snap.agg.open_usd,
      remaining_usd: snap.cap - snap.agg.committed_usd, requests: snap.agg.requests, overshoot_usd: snap.program.overshoot_usd, measured_usd: snap.agg.measured_usd, usage_unknown_usd: snap.agg.committed_usd - snap.agg.measured_usd };
    snapshotRuns = snap.runs;
    lastCap = snap.capRow;
    run = snap.runRow;
  } else {
    if (legacy.kind === 'ledger') {
      state = 'legacy';
      hints.push(`only an unmigrated legacy ledger exists at ${paths.legacy}; the next paid run, or \`${CLI} init --budget-ledger ${paths.ledger} --program-cap-usd <dollars>\`, migrates it and records the cap (the legacy file's own cap is not carried over)`);
    } else {
      state = 'missing';
      hints.push(legacy.kind === 'tombstone'
        ? `${paths.legacy} says the ledger moved to ${legacy.migrated_to}, which does not exist: stop and ask the user`
        : legacy.kind === 'unrecognized' ? unrecognizedLegacy(paths, legacy.detail).message : missingLedgerMessage(paths.ledger));
    }
    const snapshot = readLedger(paths.ledger);
    snapshotRuns = snapshot.runs;
    totals = ledgerTotals(snapshot);
    const r = options.runId ? snapshot.runs.find(x => x.run_id === options.runId) : undefined;
    if (r) {
      const mine = snapshot.entries.filter(e => e.run_id === r.run_id);
      const c = sum(mine.map(committed));
      const s = sum(mine.filter(e => e.actual_usd !== null).map(e => e.actual_usd!));
      const open = mine.filter(e => e.actual_usd === null).map(e => e.reserved_usd);
      const inflight = sum(open);
      const maxInflight = open.length ? Math.max(...open) : 0;
      const m = sum(mine.map(measured));
      run = { ...r, committed_usd: c, settled_usd: s, inflight_reserved_usd: inflight, max_inflight_reserved_usd: maxInflight, remaining_usd: r.budget_usd - c, overshoot_usd: sum(mine.map(e => Math.max(0, committed(e) - e.reserved_usd))), measured_usd: m, usage_unknown_usd: c - m };
    }
  }
  const size = exists ? statSync(paths.ledger).size + (existsSync(`${paths.ledger}-wal`) ? statSync(`${paths.ledger}-wal`).size : 0) : null;
  if (size !== null && size > COMPACTION_HINT_BYTES) hints.push(`the ledger is ${(size / 1e6).toFixed(0)} MB; compaction is not implemented yet (TODOS.md), but reads stay constant-time`);
  return {
    ledger: paths.ledger, state, totals, run, runs: snapshotRuns.length, open_runs: snapshotRuns.filter(r => r.finished_at === null).length,
    last_cap_change: lastCap, size_bytes: size, read_ms: Number((performance.now() - t0).toFixed(2)), hints: [...hints, ...RUNBOOK_HINTS],
  };
}

export interface VerifyReport {
  ledger: string;
  ok: boolean;
  problems: string[];
  totals: { committed_usd: number; requests: number; program_cap_usd: number | null } | null;
}

export interface KeySpendSummary {
  usd: number;
  requests: number;
  open: number;
}

export interface VerifiedLedgerSnapshot {
  ledger: string;
  verify: VerifyReport;
  status: LedgerStatus | null;
  per_key: { [k: string]: KeySpendSummary };
}

function verifyLedgerInTransaction(db: Database, ledgerPath: string): VerifyReport {
  const problems: string[] = [];
  try {
    const integrity = (db.query('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>).map(r => r.integrity_check);
    if (!(integrity.length === 1 && integrity[0] === 'ok')) problems.push(...integrity.slice(0, 20).map(x => `integrity: ${x}`));
    const format = db.query(`SELECT value FROM ledger_meta WHERE key = 'format'`).get() as { value: string } | null;
    if (format?.value !== LEDGER_FORMAT) problems.push(`not a ${LEDGER_FORMAT} file`);
    for (const [table, fields] of Object.entries({
      entries: ['reserved_usd', 'actual_usd'], runs: ['budget_usd', 'estimate_usd', 'committed_usd', 'overshoot_usd'],
      program: ['committed_usd', 'overshoot_usd'], caps: ['program_cap_usd'],
    })) {
      const invalid = fields.map((f) => {
        const nullable = f === 'estimate_usd' || f === 'actual_usd';
        const min = f === 'committed_usd' ? -1e-9 : 0;
        return `${nullable ? '' : `${f} IS NULL OR `}${f} NOT BETWEEN ${min} AND ${Number.MAX_VALUE}`;
      }).join(' OR ');
      if (db.query(`SELECT 1 FROM ${table} WHERE ${invalid} LIMIT 1`).get()) problems.push(`${table}: negative or non-finite USD amount`);
    }
    if (db.query("SELECT 1 FROM entries WHERE actual_usd IS NULL AND status != 'reserved' LIMIT 1").get()) problems.push('entries: settled entry has no USD amount');
    const runs = db.query(`SELECT r.run_id, r.committed_usd AS stored, COALESCE(SUM(COALESCE(e.actual_usd, e.reserved_usd)), 0) AS summed
      FROM runs r LEFT JOIN entries e ON e.run_id = r.run_id GROUP BY r.run_id`).all() as Array<{ run_id: string; stored: number; summed: number }>;
    for (const r of runs) if (Math.abs(r.stored - r.summed) > 1e-6) problems.push(`run ${r.run_id}: stored committed $${r.stored.toFixed(6)} but its entries sum to $${r.summed.toFixed(6)}`);
    const totals = db.query('SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS committed_usd, COUNT(*) AS requests FROM entries').get() as { committed_usd: number; requests: number };
    const program = db.query('SELECT committed_usd FROM program WHERE id = 1').get() as { committed_usd: number } | null;
    if (!program || Math.abs(program.committed_usd - totals.committed_usd) > 1e-6) problems.push(`program total $${program?.committed_usd ?? 'missing'} differs from the entries' $${totals.committed_usd.toFixed(6)}`);
    const orphans = (db.query('SELECT COUNT(*) AS n FROM entries WHERE run_id NOT IN (SELECT run_id FROM runs)').get() as { n: number }).n;
    if (orphans) problems.push(`${orphans} entries name no run`);
    const cap = db.query('SELECT program_cap_usd FROM caps ORDER BY seq DESC LIMIT 1').get() as { program_cap_usd: number } | null;
    if (!cap) problems.push('no recorded program cap');
    const hasExt = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_extensions'").get();
    if (hasExt) {
      const orphanExt = (db.query('SELECT COUNT(*) AS n FROM lease_extensions WHERE run_id NOT IN (SELECT run_id FROM runs)').get() as { n: number }).n;
      if (orphanExt) problems.push(`${orphanExt} lease_extensions rows name no run`);
      const badExt = db.query(`SELECT seq, run_id, previous_budget_usd, new_budget_usd, program_cap_usd, committed_usd
        FROM lease_extensions WHERE previous_budget_usd <= 0 OR committed_usd < -1e-9 OR program_cap_usd <= 0 OR (new_budget_usd - previous_budget_usd) <= 1e-9 OR new_budget_usd < committed_usd - 1e-6 OR new_budget_usd > program_cap_usd + 1e-6`).all() as Array<{ seq: number; run_id: string }>;
      for (const e of badExt) problems.push(`lease_extensions seq ${e.seq} (${e.run_id}) has invalid bounds`);
      const runExt = db.query(`SELECT r.run_id, r.budget_usd, MAX(x.new_budget_usd) AS max_ext
        FROM runs r JOIN lease_extensions x ON x.run_id = r.run_id GROUP BY r.run_id`).all() as Array<{ run_id: string; budget_usd: number; max_ext: number }>;
      for (const r of runExt) if (r.budget_usd + 1e-6 < r.max_ext) problems.push(`run ${r.run_id}: budget_usd $${r.budget_usd.toFixed(6)} is below recorded extension $${r.max_ext.toFixed(6)}`);
    }
    return { ledger: ledgerPath, ok: problems.length === 0, problems, totals: { ...totals, program_cap_usd: cap?.program_cap_usd ?? null } };
  } catch (error) {
    problems.push(`${(error as { code?: string }).code ?? 'error'}: ${(error as Error).message}`);
    return { ledger: ledgerPath, ok: false, problems, totals: null };
  }
}

/**
 * Read-only check (CLI `verify`): SQLite's integrity check, the format
 * marker, and that the stored per-run and program totals equal the sums of
 * their entries. Recovery: docs/budget-ledger.md.
 */
export function verifyLedger(ledgerPath: string): VerifyReport {
  const paths = ledgerPaths(ledgerPath);
  if (!existsSync(paths.ledger)) return { ledger: paths.ledger, ok: false, problems: [missingLedgerMessage(paths.ledger)], totals: null };
  let db: Database | null = null;
  try {
    db = new Database(paths.ledger, { readonly: true, strict: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    return db.transaction(() => verifyLedgerInTransaction(db!, paths.ledger))();
  } catch (error) {
    return { ledger: paths.ledger, ok: false, problems: [`${(error as { code?: string }).code ?? 'error'}: ${(error as Error).message}`], totals: null };
  } finally { db?.close(); }
}

/**
 * Atomic read-only snapshot capturing verify, status, and per-key spends inside one
 * SQLite read transaction without opening or caching a read-write handle. Preserves
 * verify.problems even on format or schema errors so terminal flushes never lose diagnostics.
 */
export function readLedgerSnapshot(options: {
  ledgerPath?: string;
  runId?: string | null;
  keys?: readonly string[];
} = {}): VerifiedLedgerSnapshot {
  const t0 = performance.now();
  const paths = ledgerPaths(options.ledgerPath ?? DEFAULT_LEDGER_PATH);
  const keys = options.keys ?? [];
  let db: Database | null = null;
  let legacy: ReturnType<typeof legacyState> | null = null;
  try {
    legacy = legacyState(paths.legacy);
    if (!existsSync(paths.ledger)) {
      const hints: string[] = [];
      let state: LedgerStatus['state'];
      if (legacy.kind === 'ledger') {
        state = 'legacy';
        hints.push(`only an unmigrated legacy ledger exists at ${paths.legacy}; the next paid run, or \`${CLI} init --budget-ledger ${paths.ledger} --program-cap-usd <dollars>\`, migrates it and records the cap (the legacy file's own cap is not carried over)`);
      } else {
        state = 'missing';
        hints.push(legacy.kind === 'tombstone'
          ? `${paths.legacy} says the ledger moved to ${legacy.migrated_to}, which does not exist: stop and ask the user`
          : legacy.kind === 'unrecognized' ? unrecognizedLegacy(paths, legacy.detail).message : missingLedgerMessage(paths.ledger));
      }
      const snapshot: LedgerSnapshot = legacy.kind === 'ledger'
        ? { program_cap_usd: null, runs: legacy.file.runs, entries: legacy.file.entries }
        : { program_cap_usd: null, runs: [], entries: [] };
      const totals = ledgerTotals(snapshot);
      let run: LedgerRunStatus | null = null;
      const r = options.runId ? snapshot.runs.find(x => x.run_id === options.runId) : undefined;
      if (r) {
        const mine = snapshot.entries.filter(e => e.run_id === r.run_id);
        const c = sum(mine.map(committed));
        const s = sum(mine.filter(e => e.actual_usd !== null).map(e => e.actual_usd!));
        const open = mine.filter(e => e.actual_usd === null).map(e => e.reserved_usd);
        const inflight = sum(open);
        const maxInflight = open.length ? Math.max(...open) : 0;
        const m = sum(mine.map(measured));
        run = { ...r, committed_usd: c, settled_usd: s, inflight_reserved_usd: inflight, max_inflight_reserved_usd: maxInflight, remaining_usd: r.budget_usd - c, overshoot_usd: sum(mine.map(e => Math.max(0, committed(e) - e.reserved_usd))), measured_usd: m, usage_unknown_usd: c - m };
      }
      const status: LedgerStatus = {
        ledger: paths.ledger, state, totals, run, runs: snapshot.runs.length,
        open_runs: snapshot.runs.filter(x => x.finished_at === null).length,
        last_cap_change: null, size_bytes: null, read_ms: Number((performance.now() - t0).toFixed(2)),
        hints: [...hints, ...RUNBOOK_HINTS],
      };
      const per_key: Record<string, { usd: number; requests: number; open: number }> = {};
      for (const k of keys) per_key[k] = { usd: 0, requests: 0, open: 0 };
      return {
        ledger: paths.ledger,
        verify: { ledger: paths.ledger, ok: false, problems: [missingLedgerMessage(paths.ledger)], totals: null },
        status,
        per_key,
      };
    }

    const legacyNow = legacy;
    const state: LedgerStatus['state'] = legacyNow.kind === 'ledger' || legacyNow.kind === 'unrecognized' ? 'conflict' : 'sqlite';
    db = new Database(paths.ledger, { readonly: true, strict: true });
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    const snap = db.transaction(() => {
      const verify = verifyLedgerInTransaction(db!, paths.ledger);
      const txHints: string[] = [];
      if (legacyNow.kind === 'unrecognized') {
        const msg = unrecognizedLegacy(paths, legacyNow.detail).message;
        txHints.push(msg);
        verify.ok = false;
        verify.problems.push(msg);
      }
      let statusData: {
        cap: number;
        agg: { committed_usd: number; reconciled_usd: number; open_usd: number; max_open_usd: number; requests: number; measured_usd: number };
        program: { committed_usd: number; overshoot_usd: number };
        runs: LedgerRun[];
        capRow: LedgerStatus['last_cap_change'];
        runRow: LedgerRunStatus | null;
      } | null = null;
      const perKey: Record<string, { usd: number; requests: number; open: number }> = {};
      if (verify.totals !== null) {
        try {
          const cap = currentCap(db!);
          const agg = db!.query(`SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS committed_usd, COALESCE(SUM(actual_usd), 0) AS reconciled_usd,
            COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS open_usd,
            COALESCE(MAX(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS max_open_usd,
            COUNT(*) AS requests, ${MEASURED_SQL} AS measured_usd FROM entries`).get() as { committed_usd: number; reconciled_usd: number; open_usd: number; max_open_usd: number; requests: number; measured_usd: number };
          const program = programRow(db!);
          if (!program) throw new Error('missing program row');
          const runs = db!.query(`SELECT ${RUN_COLUMNS} FROM runs`).all() as LedgerRun[];
          const capRow = db!.query('SELECT program_cap_usd, kind, reason, by, at FROM caps ORDER BY seq DESC LIMIT 1').get() as LedgerStatus['last_cap_change'];
          let runRow: LedgerRunStatus | null = null;
          if (options.runId) {
            const r = db!.query(`SELECT ${RUN_COLUMNS}, committed_usd, overshoot_usd,
              (SELECT COALESCE(SUM(actual_usd), 0) FROM entries WHERE entries.run_id = runs.run_id) AS settled_usd,
              (SELECT COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) FROM entries WHERE entries.run_id = runs.run_id) AS inflight_reserved_usd,
              (SELECT COALESCE(MAX(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) FROM entries WHERE entries.run_id = runs.run_id) AS max_inflight_reserved_usd,
              (SELECT ${MEASURED_SQL} FROM entries WHERE entries.run_id = runs.run_id) AS measured_usd
              FROM runs WHERE run_id = ?`).get(options.runId) as (LedgerRun & { committed_usd: number; settled_usd: number; inflight_reserved_usd: number; max_inflight_reserved_usd: number; overshoot_usd: number; measured_usd: number }) | null;
            if (r) runRow = { ...r, remaining_usd: r.budget_usd - r.committed_usd, usage_unknown_usd: r.committed_usd - r.measured_usd };
          }
          if (options.runId && keys.length > 0) {
            const keyQuery = db!.query<{ usd: number; requests: number; open: number }, [string, string, string]>(
              `SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS usd, COUNT(*) AS requests,
                 COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN 1 ELSE 0 END), 0) AS open
               FROM entries WHERE run_id = ? AND substr(description, -length(?)) = ?`,
            );
            for (const k of keys) {
              const suffix = ` [${k}]`;
              const row = keyQuery.get(options.runId, suffix, suffix);
              perKey[k] = { usd: Number(row?.usd) || 0, requests: Number(row?.requests) || 0, open: Number(row?.open) || 0 };
            }
          }
          statusData = { cap, agg, program, runs, capRow, runRow };
        } catch (statusErr) {
          statusData = null;
          verify.ok = false;
          verify.problems.push(`status: ${(statusErr as Error).message}`);
        }
      }
      if (legacyNow.kind === 'ledger') {
        const currentForConflict = statusData
          ? { committed_usd: statusData.agg.committed_usd, requests: statusData.agg.requests }
          : verify.totals
            ? { committed_usd: verify.totals.committed_usd, requests: verify.totals.requests }
            : null;
        const bothMsg = formatBothPresentMessage(paths, legacyNow.file, currentForConflict).message;
        txHints.push(bothMsg);
        if (!statusData) verify.problems.push(bothMsg);
      }
      return { verify, statusData, perKey, hints: txHints };
    })();
    let status: LedgerStatus | null = null;
    if (snap.statusData) {
      const sd = snap.statusData;
      let walSize = 0;
      try { walSize = existsSync(`${paths.ledger}-wal`) ? statSync(`${paths.ledger}-wal`).size : 0; } catch { walSize = 0; }
      const size = statSync(paths.ledger).size + walSize;
      const hints = [...snap.hints];
      if (size > COMPACTION_HINT_BYTES) hints.push(`the ledger is ${(size / 1e6).toFixed(0)} MB; compaction is not implemented yet (TODOS.md), but reads stay constant-time`);
      const totals: LedgerTotals = {
        program_cap_usd: sd.cap, committed_usd: sd.agg.committed_usd, settled_usd: sd.agg.reconciled_usd,
        inflight_reserved_usd: sd.agg.open_usd, max_inflight_reserved_usd: sd.agg.max_open_usd,
        reconciled_usd: sd.agg.reconciled_usd, open_reservations_usd: sd.agg.open_usd,
        remaining_usd: sd.cap - sd.agg.committed_usd, requests: sd.agg.requests,
        overshoot_usd: sd.program.overshoot_usd, measured_usd: sd.agg.measured_usd,
        usage_unknown_usd: sd.agg.committed_usd - sd.agg.measured_usd,
      };
      status = {
        ledger: paths.ledger, state, totals, run: sd.runRow, runs: sd.runs.length,
        open_runs: sd.runs.filter(r => r.finished_at === null).length,
        last_cap_change: sd.capRow, size_bytes: size, read_ms: Number((performance.now() - t0).toFixed(2)),
        hints: [...hints, ...RUNBOOK_HINTS],
      };
    }
    return { ledger: paths.ledger, verify: snap.verify, status, per_key: snap.perKey };
  } catch (error) {
    const problems = [`${(error as { code?: string }).code ?? 'error'}: ${(error as Error).message}`];
    if (legacy?.kind === 'ledger') problems.push(formatBothPresentMessage(paths, legacy.file, null).message);
    else if (legacy?.kind === 'unrecognized') problems.push(unrecognizedLegacy(paths, legacy.detail).message);
    return {
      ledger: paths.ledger,
      verify: { ledger: paths.ledger, ok: false, problems, totals: null },
      status: null,
      per_key: {},
    };
  } finally { db?.close(); }
}

// ─── Event-loop lag ─────────────────────────────────────────────────

export interface LagStats { p50: number; p99: number; max: number }

/**
 * Samples event-loop lag: a timer that should fire every `intervalMs`
 * records how late it fired. A synchronous stall on the loop (a ledger
 * write, a tar extraction) shows up as one late tick. One-millisecond
 * buckets up to 60 s keep memory constant over a long run.
 */
export class LagMonitor {
  private buckets = new Uint32Array(60_001);
  private samples = 0;
  private max = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private expected = 0;
  constructor(readonly intervalMs = 10) {}
  start(): this {
    this.expected = performance.now() + this.intervalMs;
    this.timer = setInterval(() => {
      const t = performance.now();
      const lag = Math.max(0, t - this.expected);
      this.buckets[Math.min(this.buckets.length - 1, Math.floor(lag))]++;
      this.samples++;
      this.max = Math.max(this.max, lag);
      this.expected = t + this.intervalMs;
    }, this.intervalMs);
    (this.timer as { unref?: () => void }).unref?.();
    return this;
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
  stats(): LagStats | null {
    if (this.samples === 0) return null;
    const at = (q: number) => {
      const target = Math.ceil(q * this.samples);
      let seen = 0;
      for (let i = 0; i < this.buckets.length; i++) { seen += this.buckets[i]; if (seen >= target) return i; }
      return this.buckets.length - 1;
    };
    return { p50: at(0.5), p99: at(0.99), max: Number(this.max.toFixed(1)) };
  }
}

// ─── Runs ───────────────────────────────────────────────────────────

export interface RunSummary {
  run_id: string;
  budget_usd: number;
  reserved_usd: number;
  actual_usd: number;
  settled_usd: number;
  inflight_reserved_usd: number;
  max_inflight_reserved_usd: number;
  /** Requests whose cost was charged at the reservation because usage was unavailable. */
  charged_reservations: number;
  /** What providers reported for requests settled from their final usage (status reconciled): real spend. An allowance settles
   *  as one reconciled entry, so reservations charged inside it count here; BudgetAllowance.charged_reservations counts those. */
  measured_usd: number;
  /** What the run holds for requests whose usage is unknown: charged reservations and reservations still open. actual_usd is measured_usd plus this. */
  usage_unknown_usd: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  /** Settled cost above the reservation (a reservation that undercounted); already counted in actual_usd. */
  overshoot_usd: number;
  ledger_path: string;
  program_cap_usd: number;
  /** This process's event-loop lag while the run was open; null with a reason when it was not measured. */
  event_loop_lag_ms: LagStats | null;
  event_loop_lag_unavailable?: string;
  /** Set when closing the run failed; the summary is still a read of the ledger. */
  close_error?: string;
}

/** Where a requested program cap came from, for refusal messages. */
export type CapSource = '--program-cap-usd' | 'BRAINBENCH_PROGRAM_CAP_USD' | 'the caller';

interface CapOptions {
  /** An explicit cap that must equal the recorded one; null adopts the recorded cap. */
  programCapUsd?: number | null;
  programCapSource?: CapSource | null;
  /** An upper limit (a campaign manifest's cap): refuse when the recorded cap is higher. */
  programCapMaxUsd?: number | null;
}

function checkCap(db: Database, ledger: string, options: CapOptions): void {
  const recorded = currentCap(db);
  const requested = options.programCapUsd ?? null;
  if (requested !== null && Math.abs(requested - recorded) > 1e-9) {
    const source = options.programCapSource ?? 'the caller';
    const fix = source === 'BRAINBENCH_PROGRAM_CAP_USD'
      ? 'Unset BRAINBENCH_PROGRAM_CAP_USD (with no cap given, the recorded cap applies)'
      : source === '--program-cap-usd' ? 'Drop --program-cap-usd (with no cap given, the recorded cap applies)' : 'Pass no program cap to use the recorded one';
    throw new BudgetExceededError(`program cap mismatch for ${ledger}: the ledger records $${recorded.toFixed(2)}, but ${source} asks for $${requested.toFixed(2)}. ${fix}, or, only after the user approves the new cap, run: ${CLI} set-cap --budget-ledger ${ledger} --program-cap-usd ${requested} --reason "<why>"`);
  }
  if (options.programCapMaxUsd != null && recorded > options.programCapMaxUsd + 1e-9) {
    throw new BudgetExceededError(`the ledger ${ledger} records a program cap of $${recorded.toFixed(2)}, above this campaign's limit of $${options.programCapMaxUsd.toFixed(2)}. Use a ledger whose cap is within the limit (\`${CLI} init --budget-ledger <new path> --program-cap-usd ${options.programCapMaxUsd}\`), or ask the user.`);
  }
}

export class BudgetRun {
  private lag: LagMonitor | null = null;
  private constructor(
    readonly runId: string,
    readonly budgetUsd: number,
    /** The resolved SQLite ledger path. */
    readonly ledgerPath: string,
    /** Set when this process joined a run another process opened. */
    readonly participant: string | null = null,
  ) {}

  /** The program cap recorded in the ledger now. */
  get programCapUsd(): number { return currentCap(connect(this.ledgerPath).db); }

  /** Join an open run another process started; reservations count against that run's budget. */
  static join(options: { runId: string; ledgerPath?: string; log?: (line: string) => void } & CapOptions): BudgetRun {
    const paths = ledgerPaths(options.ledgerPath ?? DEFAULT_LEDGER_PATH);
    ensureLedger(paths, { migrateCapUsd: options.programCapUsd ?? options.programCapMaxUsd ?? DEFAULT_PROGRAM_CAP_USD, create: null, log: options.log });
    const { db } = connect(paths.ledger);
    checkCap(db, paths.ledger, options);
    const run = db.query(`SELECT ${RUN_COLUMNS} FROM runs WHERE run_id = ?`).get(options.runId) as LedgerRun | null;
    if (!run) throw new BudgetExceededError(`no budget run ${options.runId} in ${paths.ledger}`);
    if (run.finished_at !== null) throw new BudgetExceededError(`budget run ${options.runId} already finished`);
    return new BudgetRun(run.run_id, run.budget_usd, paths.ledger, `${process.pid}-${randomUUID().slice(0, 8)}`);
  }

  /**
   * Open a run, refusing when its budget exceeds what is left of the program
   * cap. A missing ledger is created only with an explicit cap (or a
   * campaign limit), or at the default path with the $500 default.
   */
  static open(options: { runner: string; budgetUsd: number; estimateUsd?: number | null; ledgerPath?: string; log?: (line: string) => void } & CapOptions): BudgetRun {
    const paths = ledgerPaths(options.ledgerPath ?? DEFAULT_LEDGER_PATH);
    if (!Number.isFinite(options.budgetUsd) || options.budgetUsd <= 0) throw new BudgetExceededError('--budget-usd must be a positive number of dollars');
    if (options.estimateUsd != null && options.estimateUsd > options.budgetUsd) {
      throw new BudgetExceededError(`estimated cost $${options.estimateUsd.toFixed(2)} exceeds --budget-usd $${options.budgetUsd.toFixed(2)}`);
    }
    const explicitCap = options.programCapUsd ?? options.programCapMaxUsd ?? null;
    const createCap = explicitCap ?? (paths.ledger === DEFAULT_LEDGER_PATH ? DEFAULT_PROGRAM_CAP_USD : null);
    ensureLedger(paths, {
      migrateCapUsd: explicitCap ?? DEFAULT_PROGRAM_CAP_USD,
      create: createCap === null ? null : { capUsd: createCap, reason: `created by ${options.runner}` },
      log: options.log,
    });
    const runId = `${options.runner}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
    write(paths.ledger, `open ${options.runner}`, db => {
      checkCap(db, paths.ledger, options);
      const cap = currentCap(db);
      const remaining = cap - programRow(db).committed_usd;
      if (options.budgetUsd > remaining) {
        throw new BudgetExceededError(`run budget $${options.budgetUsd.toFixed(2)} exceeds the $${remaining.toFixed(2)} left of the $${cap.toFixed(2)} program cap (${paths.ledger})`);
      }
      db.query(`INSERT INTO runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, NULL)`).run(runId, options.runner, options.budgetUsd, options.estimateUsd ?? null, now());
    });
    return new BudgetRun(runId, options.budgetUsd, paths.ledger);
  }

  /**
   * Open or resume a lease run with a fixed id (a shootout cell's metering
   * proxy). A lease ledger is marked as one when it is created, and its
   * program cap is the sum of the leases opened in it, so one file can hold a
   * cell's reruns. A lease run that already exists is resumed with its
   * committed spend and its recorded output cap, so restarting the proxy never
   * grants the lease again. With `allowGrow` (passed on `--resume`), an open
   * lease may be extended strictly upward within the remaining program cap
   * (after `set-cap`), recording an audit row in `lease_extensions`. Refused:
   * a closed lease, a different amount without `allowGrow`, shrinking a lease
   * or setting it below committed spend, growing past the remaining program
   * cap, a different output cap for the same id, a ledger that is not a lease
   * ledger, and a new lease while another lease in the file is still open,
   * unless `newRun` closes the open ones first (they are never reopened).
   */
  static openLease(options: { runId: string; leaseUsd: number; ledgerPath: string; maxOutputTokens?: number | null; newRun?: boolean; allowGrow?: boolean; requireExisting?: boolean; runner?: string; log?: (line: string) => void }): BudgetRun {
    if (!Number.isFinite(options.leaseUsd) || options.leaseUsd <= 0) throw new BudgetExceededError('--lease-usd must be a positive number of dollars');
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(options.runId)) throw new BudgetExceededError(`lease run id ${JSON.stringify(options.runId)} must be 1-128 characters of [A-Za-z0-9._:-]`);
    const maxOut = options.maxOutputTokens ?? null;
    if (maxOut !== null && !(Number.isInteger(maxOut) && maxOut > 0)) throw new BudgetExceededError('--max-output-tokens must be a positive integer');
    if (options.requireExisting && options.newRun) {
      throw new BudgetExceededError('--require-existing-ledger cannot be combined with --new-run; a restart must resume an existing lease without creating new spending authority');
    }
    const paths = ledgerPaths(options.ledgerPath);
    const fresh = !existsSync(paths.ledger);
    if (options.requireExisting && fresh) {
      throw new BudgetExceededError(missingLedgerMessage(paths.ledger));
    }
    // A legacy ledger.json with existing runs always migrates at its recorded lease sum (never the caller's requested
    // amount), so a non-allowGrow mismatch, a refused shrink, or a pre-set-cap growth attempt leaves the migrated cap untouched.
    const migrateCapUsd = (file: LegacyLedgerFile): number => {
      if (!file.runs.length) return options.leaseUsd;
      if (!file.runs.every(r => r.runner === 'metering-proxy' || r.runner === 'lease')) {
        throw new BudgetExceededError(`${paths.ledger} is not a lease ledger; a metering proxy never raises another ledger's cap. Give the proxy its own --budget-ledger file`);
      }
      const recorded = sum(file.runs.map(r => r.budget_usd));
      if (!file.runs.every(r => Number.isFinite(r.budget_usd) && r.budget_usd > 0) || !Number.isFinite(recorded) || recorded <= 0) {
        throw new BudgetExceededError(`legacy ledger ${paths.legacy} has invalid run budget totals; refusing to migrate automatically`);
      }
      return recorded;
    };
    ensureLedger(paths, { migrateCapUsd, create: options.requireExisting ? null : { capUsd: options.leaseUsd, reason: `lease ${options.runId}` }, log: options.log });
    let effectiveBudgetUsd = options.leaseUsd;
    write(paths.ledger, `lease ${options.runId}`, db => {
      const meta = (key: string) => (db.query('SELECT value FROM ledger_meta WHERE key = ?').get(key) as { value: string } | null)?.value ?? null;
      const runs = db.query('SELECT run_id, runner, budget_usd, committed_usd, finished_at FROM runs').all() as Array<{ run_id: string; runner: string; budget_usd: number; committed_usd: number; finished_at: string | null }>;
      if (fresh && !runs.length) db.query(`INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('lease_ledger', '1')`).run();
      else if (meta('lease_ledger') !== '1' && !(runs.length && runs.every(r => r.runner === 'metering-proxy' || r.runner === 'lease'))) {
        throw new BudgetExceededError(`${paths.ledger} is not a lease ledger; a metering proxy never raises another ledger's cap. Give the proxy its own --budget-ledger file`);
      }
      const run = runs.find(r => r.run_id === options.runId);
      const capKey = `lease_max_output_tokens:${options.runId}`;
      if (run) {
        if (run.finished_at) throw new BudgetExceededError(`lease ${options.runId} was closed at ${run.finished_at}; a closed lease is never reopened`);
        const sameAmount = Math.abs(run.budget_usd - options.leaseUsd) <= 1e-9;
        if (!sameAmount && !options.allowGrow) {
          throw new BudgetExceededError(`lease ${options.runId} was opened for $${fmtUsd(run.budget_usd)}, not $${fmtUsd(options.leaseUsd)}`);
        }
        const recorded = meta(capKey);
        if ((recorded === null ? null : Number(recorded)) !== maxOut) throw new BudgetExceededError(`lease ${options.runId} was opened with an output cap of ${recorded ?? 'the default'}, not ${maxOut ?? 'the default'}`);
        if (sameAmount) { effectiveBudgetUsd = run.budget_usd; return; }
        if (options.leaseUsd < run.committed_usd - 1e-9) {
          throw new BudgetExceededError(`cannot set lease ${options.runId} to $${fmtUsd(options.leaseUsd)}: the lease has already committed $${run.committed_usd.toFixed(6)}`);
        }
        if (options.leaseUsd < run.budget_usd - 1e-9) {
          throw new BudgetExceededError(`cannot shrink lease ${options.runId} from $${fmtUsd(run.budget_usd)} to $${fmtUsd(options.leaseUsd)}: a resumed lease can only keep or raise its amount`);
        }
        const cap = currentCap(db);
        const otherAllocated = sum(runs.filter(r => r.run_id !== options.runId).map(r => Math.max(r.budget_usd, r.committed_usd)));
        const otherCommitted = Math.max(0, programRow(db).committed_usd - run.committed_usd);
        const otherReserved = Math.max(otherAllocated, otherCommitted);
        const neededCap = options.leaseUsd + otherReserved;
        if (neededCap > cap + 1e-9) {
          const maxForRun = Math.max(0, cap - otherReserved);
          const otherNote = otherReserved > 1e-9
            ? ` (other leases reserve $${fmtUsd(otherReserved)}, leaving at most $${fmtUsd(maxForRun)} for this lease)`
            : '';
          throw new BudgetExceededError(`cannot extend lease ${options.runId} from $${fmtUsd(run.budget_usd)} to $${fmtUsd(options.leaseUsd)}: exceeds the $${fmtUsd(cap)} program cap in ${paths.ledger}${otherNote}. Raise the cap first with: ${CLI} set-cap --budget-ledger ${shellArg(paths.ledger)} --program-cap-usd ${fmtCapUsd(neededCap)} --reason "<why>"`);
        }
        const migratedSeq = (db.query(`SELECT MAX(seq) AS seq FROM caps WHERE kind = 'migration'`).get() as { seq: number | null }).seq;
        if (migratedSeq !== null && !db.query(`SELECT 1 FROM caps WHERE kind = 'set_cap' AND seq > ?`).get(migratedSeq)) {
          throw new BudgetExceededError(`cannot extend lease ${options.runId} from $${fmtUsd(run.budget_usd)} to $${fmtUsd(options.leaseUsd)}: ${paths.ledger} was migrated from a legacy ledger and has no recorded set-cap authorization since migration. Authorize the cap first with: ${CLI} set-cap --budget-ledger ${shellArg(paths.ledger)} --program-cap-usd ${fmtCapUsd(neededCap)} --reason "<why>"`);
        }
        db.exec(LEASE_EXTENSIONS_SCHEMA);
        db.query('UPDATE runs SET budget_usd = ? WHERE run_id = ?').run(options.leaseUsd, options.runId);
        db.query('INSERT INTO lease_extensions (run_id, previous_budget_usd, new_budget_usd, program_cap_usd, committed_usd, by, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(options.runId, run.budget_usd, options.leaseUsd, cap, run.committed_usd, whoami(), now());
        options.log?.(`[budget] extended lease ${options.runId} from $${fmtUsd(run.budget_usd)} to $${fmtUsd(options.leaseUsd)} (program cap $${fmtUsd(cap)}, committed $${run.committed_usd.toFixed(6)})`);
        return;
      }
      if (options.requireExisting) {
        throw new BudgetExceededError(`lease ${options.runId} does not exist in ${paths.ledger}; --require-existing-ledger refuses opening a new lease on restart`);
      }
      const open = runs.filter(r => r.finished_at === null);
      if (open.length && !options.newRun) throw new BudgetExceededError(`${paths.ledger} still holds open lease ${open[0].run_id}; pass --new-run to close it and open ${options.runId}`);
      for (const r of open) db.query('UPDATE runs SET finished_at = ? WHERE run_id = ?').run(now(), r.run_id);
      if (runs.length) db.query('INSERT INTO caps (program_cap_usd, kind, reason, by, at) VALUES (?, ?, ?, ?, ?)').run(currentCap(db) + options.leaseUsd, 'lease', `lease ${options.runId}`, whoami(), now());
      db.query(`INSERT INTO runs (${RUN_COLUMNS}) VALUES (?, ?, ?, ?, ?, NULL)`).run(options.runId, options.runner ?? 'lease', options.leaseUsd, null, now());
      if (maxOut !== null) db.query('INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)').run(capKey, String(maxOut));
    });
    return new BudgetRun(options.runId, effectiveBudgetUsd, paths.ledger);
  }

  /** Audit trail of lease extensions recorded in the ledger (oldest first). */
  static leaseExtensions(ledgerPath: string, runId?: string): LeaseExtension[] {
    const db = connect(ledgerPaths(ledgerPath).ledger).db;
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lease_extensions'").get()) return [];
    if (runId !== undefined) {
      return db.query('SELECT seq, run_id, previous_budget_usd, new_budget_usd, program_cap_usd, committed_usd, by, at FROM lease_extensions WHERE run_id = ? ORDER BY seq').all(runId) as LeaseExtension[];
    }
    return db.query('SELECT seq, run_id, previous_budget_usd, new_budget_usd, program_cap_usd, committed_usd, by, at FROM lease_extensions ORDER BY seq').all() as LeaseExtension[];
  }

  /** Requests recorded against one run (a lease ledger can hold several). */
  static runRequests(ledgerPath: string, runId: string): number {
    return (connect(ledgerPaths(ledgerPath).ledger).db.query('SELECT COUNT(*) AS n FROM entries WHERE run_id = ?').get(runId) as { n: number }).n;
  }

  /** The output-token cap a lease was opened with (null: the proxy default). */
  static leaseMaxOutputTokens(ledgerPath: string, runId: string): number | null {
    const row = connect(ledgerPaths(ledgerPath).ledger).db.query('SELECT value FROM ledger_meta WHERE key = ?').get(`lease_max_output_tokens:${runId}`) as { value: string } | null;
    return row ? Number(row.value) : null;
  }

  /** Measure this process's event-loop lag for the run's summary; close() stops it. */
  attachLagMonitor(monitor: LagMonitor): void { this.lag = monitor; }

  /** Reserve before sending. Throws BudgetExceededError, and records nothing, when either cap would be crossed. */
  reserve(usd: number, description: string): string {
    if (!Number.isFinite(usd) || usd < 0) throw new BudgetExceededError(`cannot reserve a non-finite or negative cost for ${description}`);
    const id = randomUUID();
    write(this.ledgerPath, description, db => {
      const run = db.query('SELECT budget_usd, committed_usd, finished_at FROM runs WHERE run_id = ?').get(this.runId) as { budget_usd: number; committed_usd: number; finished_at: string | null } | null;
      if (!run) throw new BudgetExceededError(`${description}: budget run ${this.runId} is not in ${this.ledgerPath}`);
      if (run.finished_at !== null) throw new BudgetExceededError(`${description}: budget run ${this.runId} is closed`);
      const cap = currentCap(db);
      const programCommitted = programRow(db).committed_usd;
      ledgerTestHooks.afterCapCheck?.();
      if (run.committed_usd + usd > run.budget_usd) {
        throw new BudgetExceededError(`${description}: reserving $${usd.toFixed(4)} would take this run to $${(run.committed_usd + usd).toFixed(4)}, over its $${run.budget_usd.toFixed(2)} budget`);
      }
      if (programCommitted + usd > cap) {
        throw new BudgetExceededError(`${description}: reserving $${usd.toFixed(4)} would take the program to $${(programCommitted + usd).toFixed(4)}, over its $${cap.toFixed(2)} cap (${this.ledgerPath})`);
      }
      db.query(`INSERT INTO entries (id, run_id, description, reserved_usd, actual_usd, status, input_tokens, output_tokens, created_at, settled_at, participant)
        VALUES (?, ?, ?, ?, NULL, 'reserved', NULL, NULL, ?, NULL, ?)`).run(id, this.runId, description, usd, now(), this.participant);
      db.query('UPDATE runs SET committed_usd = committed_usd + ? WHERE run_id = ?').run(usd, this.runId);
      db.query('UPDATE program SET committed_usd = committed_usd + ? WHERE id = 1').run(usd);
    });
    return id;
  }

  reservation(id: string) {
    const entry = connect(this.ledgerPath).db.query('SELECT reserved_usd, actual_usd, status, description FROM entries WHERE id = ? AND run_id = ?').get(id, this.runId) as
      { reserved_usd: number; actual_usd: number | null; status: string; description: string } | null;
    if (!entry) throw new LedgerUsageError(`unknown budget reservation ${id}`);
    return entry;
  }

  /**
   * Settle a reservation. With a measured cost the entry is reconciled; with
   * null the reservation itself is charged (usage unknown: never undercount).
   * An `unfinished` cost (a stream that ended before its final usage) is the
   * partial usage the provider did report: the entry is charged the larger of
   * it and the reservation, as charged-reservation. A cost above the
   * reservation is recorded as overshoot.
   */
  settle(id: string, actual: MeasuredCost | null): void {
    write(this.ledgerPath, `settle ${id}`, db => {
      const entry = db.query('SELECT reserved_usd, actual_usd FROM entries WHERE id = ? AND run_id = ?').get(id, this.runId) as { reserved_usd: number; actual_usd: number | null } | null;
      if (!entry) throw new LedgerUsageError(`unknown budget reservation ${id}`);
      if (entry.actual_usd !== null) throw new LedgerUsageError(`budget reservation ${id} already settled`);
      if (actual && (!Number.isFinite(actual.usd) || actual.usd < 0)) throw new LedgerUsageError(`non-finite or negative settlement for ${id}`);
      const cost = !actual ? entry.reserved_usd : actual.unfinished ? Math.max(entry.reserved_usd, actual.usd) : actual.usd;
      const delta = cost - entry.reserved_usd;
      const over = Math.max(0, delta);
      db.query('UPDATE entries SET actual_usd = ?, status = ?, input_tokens = ?, output_tokens = ?, settled_at = ? WHERE id = ?')
        .run(cost, actual && !actual.unfinished ? 'reconciled' : 'charged-reservation', actual?.input_tokens ?? null, actual?.output_tokens ?? null, now(), id);
      const update = 'committed_usd = CASE WHEN committed_usd + ? BETWEEN -1e-9 AND 0 THEN 0 ELSE committed_usd + ? END, overshoot_usd = overshoot_usd + ?';
      db.query(`UPDATE runs SET ${update} WHERE run_id = ?`).run(delta, delta, over, this.runId);
      db.query(`UPDATE program SET ${update} WHERE id = 1`).run(delta, delta, over);
    });
  }

  /** Snapshot of this lease's current settled and in-flight totals for concurrent reservation waiting. */
  leaseState(): { budget_usd: number; committed_usd: number; settled_usd: number; inflight_reserved_usd: number; inflight_count: number; program_cap_usd: number; program_committed_usd: number; program_inflight_reserved_usd: number; program_inflight_count: number } {
    const { db } = connect(this.ledgerPath);
    const run = db.query('SELECT budget_usd, committed_usd FROM runs WHERE run_id = ?').get(this.runId) as { budget_usd: number; committed_usd: number } | null;
    const entries = db.query(`SELECT COALESCE(SUM(actual_usd), 0) AS settled_usd,
      COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS inflight_reserved_usd,
      COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN 1 ELSE 0 END), 0) AS inflight_count
      FROM entries WHERE run_id = ?`).get(this.runId) as { settled_usd: number; inflight_reserved_usd: number; inflight_count: number };
    const programInflight = db.query(`SELECT COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS inflight_reserved_usd,
      COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN 1 ELSE 0 END), 0) AS inflight_count
      FROM entries`).get() as { inflight_reserved_usd: number; inflight_count: number };
    return {
      budget_usd: run?.budget_usd ?? this.budgetUsd,
      committed_usd: run?.committed_usd ?? 0,
      settled_usd: entries.settled_usd,
      inflight_reserved_usd: entries.inflight_reserved_usd,
      inflight_count: entries.inflight_count,
      program_cap_usd: currentCap(db),
      program_committed_usd: programRow(db).committed_usd,
      program_inflight_reserved_usd: programInflight.inflight_reserved_usd,
      program_inflight_count: programInflight.inflight_count,
    };
  }

  /** Reserve an allowance for many small requests at once; see BudgetAllowance. */
  allowance(usd: number, description: string): BudgetAllowance {
    return new BudgetAllowance(this, this.reserve(usd, `${description} (allowance)`), usd, description);
  }

  summary(): RunSummary {
    const { db } = connect(this.ledgerPath);
    const where = this.participant === null ? 'run_id = ?' : 'run_id = ? AND participant = ?';
    const { liveBudget, row, programCap } = db.transaction(() => {
      const liveBudget = (db.query('SELECT budget_usd FROM runs WHERE run_id = ?').get(this.runId) as { budget_usd: number } | null)?.budget_usd ?? this.budgetUsd;
      const row = db.query(`SELECT COALESCE(SUM(reserved_usd), 0) AS reserved_usd, COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) AS actual_usd,
        COALESCE(SUM(actual_usd), 0) AS settled_usd,
        COALESCE(SUM(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS inflight_reserved_usd,
        COALESCE(MAX(CASE WHEN actual_usd IS NULL THEN reserved_usd ELSE 0 END), 0) AS max_inflight_reserved_usd,
        COALESCE(SUM(CASE WHEN status = 'reconciled' THEN 0 ELSE 1 END), 0) AS charged_reservations, COUNT(*) AS requests,
        ${MEASURED_SQL} AS measured_usd,
        COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS input_tokens, COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS output_tokens,
        COALESCE(SUM(MAX(0, COALESCE(actual_usd, reserved_usd) - reserved_usd)), 0) AS overshoot_usd FROM entries WHERE ${where}`)
        .get(...(this.participant === null ? [this.runId] : [this.runId, this.participant])) as Omit<RunSummary, 'run_id' | 'budget_usd' | 'ledger_path' | 'program_cap_usd' | 'event_loop_lag_ms' | 'usage_unknown_usd'>;
      const programCap = currentCap(db);
      return { liveBudget, row, programCap };
    })();
    const lag = this.lag?.stats() ?? null;
    return {
      run_id: this.runId, budget_usd: liveBudget, ...row, usage_unknown_usd: row.actual_usd - row.measured_usd, ledger_path: this.ledgerPath, program_cap_usd: programCap,
      event_loop_lag_ms: lag,
      ...(lag ? {} : { event_loop_lag_unavailable: this.lag ? 'no lag samples were taken (the run closed within one sampling interval)' : 'no lag monitor: the run was not started through startPaidRun' }),
    };
  }

  /**
   * Stop the lag monitor and summarize. The opener also marks the run
   * finished; `finish: false` leaves it open for a resume to join, and
   * `finish: true` lets a joined process that completed the work finish it.
   */
  close(options: { finish?: boolean } = {}): RunSummary {
    let closeError: string | null = null;
    try {
      if (options.finish ?? this.participant === null) closeRun(this.ledgerPath, this.runId);
    } catch (error) { closeError = (error as Error).message; }
    finally { this.lag?.stop(); }
    const summary = this.summary();
    return closeError ? { ...summary, close_error: closeError } : summary;
  }
}

/** Mark a run finished (idempotent). */
export function closeRun(ledgerPath: string, runId: string): void {
  write(ledgerPaths(ledgerPath).ledger, `close ${runId}`, db => { db.query('UPDATE runs SET finished_at = COALESCE(finished_at, ?) WHERE run_id = ?').run(now(), runId); });
}

/**
 * One ledger reservation that covers many requests. Requests made inside
 * `allowance.run(fn)` are charged against the allowance in memory instead of
 * one ledger transaction each: a request whose reservation would take the
 * allowance past its amount throws BudgetExceededError and is not sent, so
 * spending stays inside a sum the ledger already checked against both caps.
 * `close()` settles the ledger entry with the measured total (requests
 * without usage count at their reservation).
 */
/** What a request cost. `unfinished`: partial usage from a stream that ended before its final usage, charged at no less than the reservation. */
export interface MeasuredCost { usd: number; input_tokens?: number | null; output_tokens?: number | null; unfinished?: boolean }

export class BudgetAllowance {
  spent_usd = 0;
  private pending_usd = 0;
  requests = 0;
  charged_reservations = 0;
  input_tokens = 0;
  output_tokens = 0;
  private closed = false;
  constructor(readonly budget: BudgetRun, readonly id: string, readonly usd: number, readonly description: string) {}
  /** Run `fn` with its paid requests charged to this allowance. */
  run<T>(fn: () => Promise<T>): Promise<T> { return allowanceScope.run(this, fn); }
  hold(usd: number, what: string) {
    if (this.closed) throw new BudgetExceededError(`${what}: allowance ${this.description} is closed`);
    if (this.spent_usd + this.pending_usd + usd > this.usd) throw new BudgetExceededError(`${what}: reserving $${usd.toFixed(6)} would take allowance ${this.description} past its $${this.usd.toFixed(2)}`);
    this.pending_usd += usd;
  }
  charge(held: number, cost: MeasuredCost | null) {
    this.pending_usd -= held;
    if (this.pending_usd < 0 && this.pending_usd >= -1e-9) this.pending_usd = 0;
    this.requests++;
    if (!cost) { this.charged_reservations++; this.spent_usd += held; return; }
    if (cost.unfinished) this.charged_reservations++;
    this.spent_usd += cost.unfinished ? Math.max(held, cost.usd) : cost.usd;
    this.input_tokens += cost.input_tokens ?? 0;
    this.output_tokens += cost.output_tokens ?? 0;
  }
  close(): { usd: number; requests: number; charged_reservations: number } {
    if (!this.closed) { this.closed = true; this.budget.settle(this.id, { usd: this.spent_usd + this.pending_usd, input_tokens: this.input_tokens, output_tokens: this.output_tokens }); }
    return { usd: this.spent_usd, requests: this.requests, charged_reservations: this.charged_reservations };
  }
}
const allowanceScope = new AsyncLocalStorage<BudgetAllowance>();

// ─── Request pricing ────────────────────────────────────────────────

/** Hosts whose requests cost money. */
const PAID_HOSTS: Record<string, 'openai' | 'anthropic' | 'voyage' | 'openrouter' | 'typesafe' | 'gemini' | 'groq' | 'particle' | 'xai'> = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'api.voyageai.com': 'voyage',
  'openrouter.ai': 'openrouter',
  'api.typesafe.ai': 'typesafe',
  'generativelanguage.googleapis.com': 'gemini',
  'api.groq.com': 'groq',
  // Particle's Chat Completions; chatPrice reads its row from the canonical table (particle:particle-1).
  'api.particle.ai': 'particle',
  // xAI's Chat Completions and Responses; chatPrice reads CHAT_PRICE_OVERRIDES (xai:grok-4.7).
  'api.x.ai': 'xai',
};

/** Output-token allowance for a chat request that names no limit (shared with metering-proxy.ts). */
export const DEFAULT_MAX_OUTPUT_TOKENS = 32_768;

/**
 * Input tokens reserved for an OpenAI `previous_response_id` this process has
 * not seen (its chain started elsewhere): the largest context window among
 * the priced OpenAI models (gpt-5.4, 1,050,000 tokens).
 */
export const UNKNOWN_CHAIN_CONTEXT_TOKENS = 1_050_000;

/** Reranker list prices, USD per 1M tokens (voyageai.com/pricing, checked 2026-09-30). */
const RERANK_PRICES: Record<string, number> = {
  'voyage:rerank-2.5': 0.05,
  'voyage:rerank-2.5-lite': 0.02,
  // voyageai.com/pricing, checked 2026-10-05.
  'voyage:rerank-3': 0.05,
  'voyage:rerank-3-lite': 0.02,
};

interface TokenPrices { input: number; output: number; cache_read?: number; cache_write?: number }
/** A model whose prompts over `above_input_tokens` (cache reads and writes included) are billed at other rates for the whole request. */
export interface ChatPrice extends TokenPrices { long?: TokenPrices & { above_input_tokens: number } }

/**
 * Chat list prices, USD per 1M tokens, checked against the providers' pricing
 * pages on 2026-10-02 (claude-fable-5-1 on 2026-10-05; claude-haiku-5-5 and the
 * GPT-6 long-prompt tiers on 2026-10-08). They take precedence over the pinned gbrain table,
 * which lacks newer models and lists stale prices for some (gpt-5.5, gpt-5.2).
 * Cache prices apply when the response reports cached tokens.
 */
export const CHAT_PRICE_OVERRIDES: Record<string, ChatPrice> = {
  'anthropic:claude-haiku-4-5': { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
  // platform.claude.com/docs/en/models/haiku-5-5/overview (checked 2026-10-08): 5-minute cache writes; prompts over
  // 100,000 tokens pay the long-prompt rates.
  'anthropic:claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, long: { above_input_tokens: 100_000, input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 } },
  'anthropic:claude-sonnet-4-5': { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  'anthropic:claude-sonnet-4-6': { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
  'anthropic:claude-sonnet-5': { input: 2, output: 10, cache_read: 0.2, cache_write: 2.5 },
  // platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-23): cache hits 0.05x input.
  'anthropic:claude-sonnet-5-6': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  // platform.claude.com/docs/en/about-claude/pricing (checked 2026-11-15): cache hits bill 0.05x input, as on Opus 5.5.
  'anthropic:claude-sonnet-5-5': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
  'anthropic:claude-opus-4-6': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'anthropic:claude-opus-5': { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 },
  'anthropic:claude-opus-5-5': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  // platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-22): released 2026-12-21, cache hits 0.05x input.
  'anthropic:claude-opus-5-6': { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
  'anthropic:claude-fable-5-1': { input: 10, output: 50, cache_read: 0.25, cache_write: 12.5 },
  // platform.claude.com/docs/en/about-claude/pricing (checked 2026-11-09): released 2026-11-09, cache hits 0.025x input.
  'anthropic:claude-fable-5-2': { input: 8, output: 40, cache_read: 0.2, cache_write: 10 },
  // Vendor-default and common models for the open-source memory shootout; developers.openai.com model pages, checked 2026-10-05.
  'openai:gpt-4o': { input: 2.5, output: 10, cache_read: 1.25 },
  'openai:gpt-4o-mini': { input: 0.15, output: 0.6, cache_read: 0.075 },
  'openai:gpt-4.1': { input: 2, output: 8, cache_read: 0.5 },
  'openai:gpt-4.1-mini': { input: 0.4, output: 1.6, cache_read: 0.1 },
  'openai:gpt-4.1-nano': { input: 0.1, output: 0.4, cache_read: 0.025 },
  'openai:gpt-5': { input: 1.25, output: 10, cache_read: 0.125 },
  'openai:gpt-5-mini': { input: 0.25, output: 2, cache_read: 0.025 },
  'openai:gpt-5-nano': { input: 0.05, output: 0.4, cache_read: 0.005 },
  'openai:o4-mini': { input: 1.1, output: 4.4, cache_read: 0.275 },
  'openai:gpt-5.2': { input: 1.75, output: 14, cache_read: 0.175 },
  'openai:gpt-5.4': { input: 2.5, output: 15, cache_read: 0.25 },
  'openai:gpt-5.4-mini': { input: 0.75, output: 4.5, cache_read: 0.075 },
  'openai:gpt-5.5': { input: 5, output: 30, cache_read: 0.5 },
  'openai:gpt-6-sol': { input: 2, output: 10, cache_read: 0.2 },
  // developers.openai.com/api/docs/pricing, short-context standard rates checked 2026-10-05; the long-prompt tier
  // ("Prompts with more than 272K input tokens are priced at 2x input and cache rates and 1.5x output for the full
  // request", developers.openai.com/api/docs/models/<model>) checked 2026-10-08.
  'openai:gpt-6.1-sol': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 } },
  'openai:gpt-6.2-sol': { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5, long: { above_input_tokens: 272_000, input: 4, output: 15, cache_read: 0.2, cache_write: 5 } },
  'openai:gpt-6-luna': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125, long: { above_input_tokens: 272_000, input: 0.2, output: 0.75, cache_read: 0.02, cache_write: 0.25 } },
  'openai:gpt-6-astra': { input: 10, output: 50, cache_read: 1, cache_write: 12.5, long: { above_input_tokens: 272_000, input: 20, output: 75, cache_read: 2, cache_write: 25 } },
  // developers.openai.com/api/docs/pricing and developers.openai.com/api/docs/models/gpt-6.2-astra, Standard rates with 30-minute
  // cache writes, and the long-context tier above 272K input tokens for the full request, checked 2026-11-21.
  'openai:gpt-6.2-astra': { input: 8, output: 40, cache_read: 0.4, cache_write: 10, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 } },
  // developers.openai.com/api/docs/pricing and developers.openai.com/api/docs/models/gpt-6.3-astra, Standard rates with 30-minute
  // cache writes, and the long-context tier above 272K input tokens for the full request, checked 2026-12-11.
  'openai:gpt-6.3-astra': { input: 8, output: 40, cache_read: 0.4, cache_write: 10, long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 } },
  // docs.x.ai/developers/pricing (checked 2026-11-15), global endpoint: once a prompt reaches 200,000 tokens every token in
  // the request bills at the long-context rates, so the tier starts above 199,999. Reasoning tokens bill as output.
  'xai:grok-4.7': { input: 2, output: 6, cache_read: 0.5, long: { above_input_tokens: 199_999, input: 4, output: 12, cache_read: 1 } },
};

/**
 * Chat list prices for the providers the harness lane adds (Gemini, Groq) and
 * newer models missing above, USD per 1M tokens, checked on 2026-10-05 against
 * ai.google.dev/gemini-api/docs/pricing (Standard tier),
 * console.groq.com/docs/model/openai/gpt-oss-120b and
 * developers.openai.com/api/docs/pricing. `max_output` is the model's output
 * ceiling, reserved when a request names no limit (Gemini bills thinking
 * tokens as output). `long` applies above `above_input_tokens` prompt tokens.
 * Gemini 3.6, 3.7 and 3.8 Flash list $0.75/$3.75 through 2026-12-31 and
 * $1.50/$7.50 from 2027-01-01: update those rows then.
 */
export const HARNESS_CHAT_PRICES: Record<string, { input: number; output: number; cache_read?: number; cache_write?: number; max_output?: number;
  long?: ChatPrice['long'] }> = {
  'gemini:gemini-3.8-flash': { input: 0.75, output: 3.75, cache_read: 0.075, max_output: 65_536 },
  'gemini:gemini-3.7-flash': { input: 0.75, output: 3.75, cache_read: 0.075, max_output: 65_536 },
  'gemini:gemini-3.6-flash': { input: 0.75, output: 3.75, cache_read: 0.075, max_output: 65_536 },
  'gemini:gemini-3.5-flash': { input: 1.5, output: 9, cache_read: 0.15, max_output: 65_536 },
  'gemini:gemini-3.5-flash-lite': { input: 0.3, output: 2.5, cache_read: 0.03, max_output: 65_536 },
  'gemini:gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cache_read: 0.025, max_output: 65_536 },
  'gemini:gemini-3.1-pro-preview': { input: 2, output: 12, cache_read: 0.2, max_output: 65_536, long: { above_input_tokens: 200_000, input: 4, output: 18, cache_read: 0.4 } },
  'gemini:gemini-3.1-pro-preview-customtools': { input: 2, output: 12, cache_read: 0.2, max_output: 65_536, long: { above_input_tokens: 200_000, input: 4, output: 18, cache_read: 0.4 } },
  // Gemini CLI 0.68.0's loop-detection model, harness housekeeping on the direct Google route (internal-task). Google's pricing page
  // no longer lists it (read 2026-11-16), so these are the rates OpenRouter lists for Google's own Vertex endpoint
  // (openrouter.ai/api/v1/models/google/gemini-3-flash-preview/endpoints, read 2026-11-15; the openrouter: row).
  'gemini:gemini-3-flash-preview': { input: 0.5, output: 3, cache_read: 0.05, max_output: 65_536 },
  'gemini:gemini-2.5-pro': { input: 1.25, output: 10, cache_read: 0.125, max_output: 65_536, long: { above_input_tokens: 200_000, input: 2.5, output: 15, cache_read: 0.25 } },
  'gemini:gemini-2.5-flash': { input: 0.3, output: 2.5, cache_read: 0.03, max_output: 65_536 },
  'gemini:gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cache_read: 0.01, max_output: 65_536 },
  'groq:openai/gpt-oss-120b': { input: 0.15, output: 0.6, cache_read: 0.075, max_output: 65_536 },
};

/** A price-table row as the ledger's chat rates on the UTC day of `at` (its rate change applied from its day on). */
function chatRates(row: ModelPricing, at: Date | undefined): ChatPrice {
  const priced = priceOnDate(row, at ?? new Date());
  if (!priced.long_prompt) return priced;
  const { long_prompt: { threshold_tokens: above, ...long }, ...rates } = priced;
  return { ...rates, long: { ...long, above_input_tokens: above } };
}

/**
 * xAI reasoning ceilings, tokens per request, by model. xAI's max_completion_tokens (and max_output_tokens) bound the answer
 * but not the reasoning, which Grok 4.6 and 4.7 always do and which bills as output; nothing bounds it but the context
 * window (docs.x.ai/developers/models/grok-4.7 and grok-4.6, read 2026-11-16: 500,000 tokens each). priceRequest adds the
 * ceiling to an xAI request's output allowance, and refuses an xAI model with no row here.
 */
export const XAI_REASONING_CEILING: Record<string, number> = { 'grok-4.7': 500_000, 'grok-4.6': 500_000, 'grok-4.20-0309-reasoning': 1_000_000, 'grok-4.20-0309-non-reasoning': 0 };
/** Reasoning ceilings for xAI models routed through OpenRouter (bounded by each pinned endpoint's context window: 2,000,000 on xai/zdr for x-ai/grok-4.20, 500,000 for x-ai/grok-4.7). */
export const OPENROUTER_XAI_REASONING_CEILING: Record<string, number> = { 'x-ai/grok-4.20': 2_000_000, 'x-ai/grok-4.7': 500_000 };

/**
 * A dated API snapshot (`gpt-4o-2024-08-06`) is billed at its family's list price; a price-table row at its rates on the
 * UTC day of `at`, its long-prompt tier included (chatRates).
 */
export const chatPrice = (id: string, at?: Date): ChatPrice | undefined => {
  const undated = id.replace(/-\d{4}-?\d{2}-?\d{2}$/, '');
  const listed = canonicalLookup(id) ?? canonicalLookup(undated);
  return ownRow(CHAT_PRICE_OVERRIDES, id) ?? ownRow(CHAT_PRICE_OVERRIDES, undated) ?? ownRow(HARNESS_CHAT_PRICES, id) ?? ownRow(HARNESS_CHAT_PRICES, undated)
    ?? (listed && chatRates(listed, at));
};

export interface RequestPrice {
  provider: string;
  model: string;
  kind: 'chat' | 'embedding' | 'rerank';
  /** USD per 1M tokens. */
  input: number;
  output: number;
  /** USD per 1M cached input tokens read / written, when the provider reports them. */
  cache_read?: number;
  cache_write?: number;
  /** True when the request may write the prompt cache at a price above `input`; the reservation then prices all input at `cache_write`. */
  cacheWritePremium?: boolean;
  /** True when an Anthropic request asks for a 1-hour cache (`cache_control.ttl: "1h"`); the reservation then prices all input at 2x `input`. */
  cacheWrite1h?: boolean;
  /** Long-prompt rates, used when the input estimate (reservation) or the reported input (settlement) exceeds the threshold. */
  long?: ChatPrice['long'];
  /** OpenRouter only: the request was priced from its price-table row, so it settles from its tokens at that row and
   *  OpenRouter's reported usage.cost is returned beside the cost (`reported_usd`), never in place of it. */
  rowPriced?: boolean;
  /** Conservative input-token estimate (3 bytes per token), including tool schemas and continuation context. */
  inputTokens: number;
  maxOutputTokens: number;
}

/** Cross-tokenizer safety multiplier applied to max(o200k_base, cl100k_base) token counts for proxy input reservations. */
export const PROXY_BPE_SAFETY_FACTOR = 1.35;
/**
 * Base64-encoded encrypted thinking blobs (`thinking.signature`, `redacted_thinking.data`, `thoughtSignature`,
 * OpenRouter `google-gemini-v1` `data`) expand raw ciphertext by 4/3 plus framing, while providers can decrypt and
 * bill replayed thinking blocks as input tokens (Anthropic thinking-steering-and-cost; Google thought-signatures).
 * Reserving 1 token per 4 base64 bytes (3 ciphertext bytes/token) covers decrypted reasoning tokens without 1-token-per-byte
 * base64 blowups.
 */
export const SIGNATURE_BYTES_PER_TOKEN = 4;
/** Cap on synchronous BPE tokenization per request to keep the proxy event loop responsive; tail bytes reserve at 1 token/byte. */
const MAX_BPE_BYTES = 1_048_576;
/** Small chunk size prevents O(N^2) BPE merge stalls on long unbroken ASCII strings. */
const BPE_CHUNK_BYTES = 4_096;
/** Treat special-token spellings like `<|endoftext|>` as ordinary input text instead of throwing. */
const TOKEN_COUNT_OPTS = { disallowedSpecial: new Set<string>() };
/** Minimum input tokens billed per inline image (Gemini bills a fixed 258 tokens for images <= 384x384 regardless of byte length). */
export const INLINE_IMAGE_MIN_TOKENS = 258;

/**
 * Shallow-copy a provider request body with encrypted thinking signature/ciphertext fields separated from the JSON body
 * so base64 ciphertext is reserved at `Math.ceil(signatureBytes / SIGNATURE_BYTES_PER_TOKEN)` instead of 1 token/byte:
 *  - Anthropic Messages (`messages[].content[]`): `thinking.signature` and `redacted_thinking.data`
 *  - Google Gemini (`contents[].parts[]` or `contents.parts[]`): `thoughtSignature` and `thought_signature`
 *  - OpenRouter translated Gemini (`messages[].reasoning_details[]` with `type === 'reasoning.encrypted'` and
 *    `format === 'google-gemini-v1'`): `data`
 * Returns the original object reference unchanged with `signatureBytes: 0` when no matching field is present.
 */
export function extractEncryptedThinking(body: unknown, provider?: string): { body: unknown; signatureBytes: number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { body, signatureBytes: 0 };
  const b = body as Record<string, unknown>;
  const stripAnthropic = !provider || provider === 'anthropic' || provider === 'openrouter';
  const stripGemini = !provider || provider === 'gemini' || provider === 'google';
  const stripOpenRouter = !provider || provider === 'openrouter';
  let changed = false;
  let signatureBytes = 0;
  let next: Record<string, unknown> | null = null;
  const setField = (k: string, v: unknown) => {
    if (!next) next = { ...b };
    next[k] = v;
    changed = true;
  };

  if ((stripAnthropic || stripOpenRouter) && Array.isArray(b.messages)) {
    let messagesChanged = false;
    const mappedMessages = b.messages.map((msg) => {
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return msg;
      const m = msg as Record<string, unknown>;
      let msgCopy: Record<string, unknown> | null = null;
      if (stripAnthropic && Array.isArray(m.content)) {
        let contentChanged = false;
        const mappedContent = m.content.map((blk) => {
          if (blk && typeof blk === 'object' && !Array.isArray(blk)) {
            const r = blk as Record<string, unknown>;
            if (r.type === 'thinking' && typeof r.signature === 'string') {
              contentChanged = true;
              signatureBytes += Buffer.byteLength(r.signature);
              const { signature: _sig, ...rest } = r;
              return rest;
            }
            if (r.type === 'redacted_thinking' && typeof r.data === 'string') {
              contentChanged = true;
              signatureBytes += Buffer.byteLength(r.data);
              const { data: _data, ...rest } = r;
              return rest;
            }
          }
          return blk;
        });
        if (contentChanged) msgCopy = { ...m, content: mappedContent };
      }
      if (stripOpenRouter && Array.isArray(m.reasoning_details)) {
        let detailsChanged = false;
        const mappedDetails = m.reasoning_details.map((det) => {
          if (det && typeof det === 'object' && !Array.isArray(det)) {
            const r = det as Record<string, unknown>;
            if (r.type === 'reasoning.encrypted' && r.format === 'google-gemini-v1' && typeof r.data === 'string') {
              detailsChanged = true;
              signatureBytes += Buffer.byteLength(r.data);
              const { data: _data, ...rest } = r;
              return rest;
            }
          }
          return det;
        });
        if (detailsChanged) msgCopy = { ...(msgCopy ?? m), reasoning_details: mappedDetails };
      }
      if (msgCopy) { messagesChanged = true; return msgCopy; }
      return msg;
    });
    if (messagesChanged) setField('messages', mappedMessages);
  }

  if (stripGemini && b.contents !== undefined) {
    const stripContent = (c: unknown): { value: unknown; changed: boolean } => {
      if (!c || typeof c !== 'object' || Array.isArray(c)) return { value: c, changed: false };
      const obj = c as Record<string, unknown>;
      if (!Array.isArray(obj.parts)) return { value: c, changed: false };
      let partsChanged = false;
      const mappedParts = obj.parts.map((part) => {
        if (part && typeof part === 'object' && !Array.isArray(part)) {
          const r = part as Record<string, unknown>;
          const hasCamel = typeof r.thoughtSignature === 'string';
          const hasSnake = typeof r.thought_signature === 'string';
          if (hasCamel || hasSnake) {
            partsChanged = true;
            if (hasCamel) signatureBytes += Buffer.byteLength(r.thoughtSignature as string);
            if (hasSnake) signatureBytes += Buffer.byteLength(r.thought_signature as string);
            const { thoughtSignature: _c, thought_signature: _s, ...rest } = r;
            return rest;
          }
        }
        return part;
      });
      return partsChanged ? { value: { ...obj, parts: mappedParts }, changed: true } : { value: c, changed: false };
    };
    if (Array.isArray(b.contents)) {
      let contentsChanged = false;
      const mappedContents = b.contents.map((c) => {
        const res = stripContent(c);
        if (res.changed) contentsChanged = true;
        return res.value;
      });
      if (contentsChanged) setField('contents', mappedContents);
    } else {
      const res = stripContent(b.contents);
      if (res.changed) setField('contents', res.value);
    }
  }

  return { body: changed && next ? next : body, signatureBytes };
}

/** Shallow-copy a provider request body with encrypted thinking signature/ciphertext fields separated out. */
export function stripEncryptedThinking(body: unknown, provider?: string): unknown {
  return extractEncryptedThinking(body, provider).body;
}

/** Serialized request body after separating encrypted thinking signature/ciphertext fields. */
export function billedRequestJson(body: unknown, rawOutBody?: string, provider?: string): string {
  if (body === undefined || body === null) return rawOutBody ?? '';
  const { body: stripped } = extractEncryptedThinking(body, provider);
  if (stripped === body) return rawOutBody ?? JSON.stringify(body);
  return JSON.stringify(stripped);
}

/** UTF-8 byte length of a serialized request body after separating encrypted thinking signature/ciphertext fields. */
export function billedRequestBytes(body: unknown, rawOutBody?: string, provider?: string): number {
  return Buffer.byteLength(billedRequestJson(body, rawOutBody, provider));
}

/**
 * Conservative proxy input-token reservation bound. Separates encrypted thinking signatures (`thinking.signature`,
 * `redacted_thinking.data`, `thoughtSignature`, `thought_signature`, OpenRouter `google-gemini-v1` `data`) at
 * `1 token / 4 base64 bytes` so decrypted thinking replays stay covered without raw-byte base64 blowups, and bounds
 * the remaining JSON payload with `max(o200k_base, cl100k_base) * 1.35` plus cross-tokenizer worst-case guards
 * (1 token per UTF-8 byte on non-ASCII, long identical-character runs, digits, punctuation/symbols, isolated single
 * letters, and any tail past 1 MiB) capped at `1 token / UTF-8 byte + sigTokens + 64`.
 */
function boundedStringTokens(raw: string): number {
  const bytes = Buffer.byteLength(raw);
  if (bytes === 0) return 0;

  // 1. Replace non-ASCII runs and long opaque base64/token blobs (>=256 unbroken ASCII base64/identifier chars, e.g.
  //    inline images or screenshots) at 1 token/byte so image-heavy requests skip slow BPE passes and stay conservative.
  let extra = 0;
  const asciiOnly = raw
    .replace(/[^\x00-\x7f]+/g, (m) => {
      extra += Buffer.byteLength(m);
      return ' ';
    })
    .replace(/[A-Za-z0-9+/=_-]{256,}/g, (m) => {
      extra += m.length;
      return ' ';
    });

  // 2. Collapse long identical-character runs (>=16 ASCII bytes) at 1 token/byte (prevents cross-tokenizer run
  //    compression under-reservation and BPE merge slowdowns) while tallying the symbol/digit/single-letter floor.
  let compacted = '';
  let segStart = 0;
  let crossFloor = extra;
  let letterRun = 0;
  const flushLetters = () => {
    if (letterRun > 0) {
      crossFloor += letterRun === 1 ? 1 : Math.ceil(letterRun / 3);
      letterRun = 0;
    }
  };
  const n = asciiOnly.length;
  let i = 0;
  while (i < n) {
    const ch = asciiOnly.charCodeAt(i);
    let j = i + 1;
    while (j < n && asciiOnly.charCodeAt(j) === ch) j++;
    const run = j - i;
    if (run >= 16) {
      flushLetters();
      compacted += asciiOnly.slice(segStart, i) + ' ';
      extra += run;
      crossFloor += run;
      segStart = j;
    } else if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122)) {
      letterRun += run;
    } else {
      flushLetters();
      if (ch !== 32 && ch !== 9 && ch !== 10 && ch !== 13) crossFloor += run;
    }
    i = j;
  }
  flushLetters();
  if (segStart === 0) compacted = asciiOnly;
  else if (segStart < n) compacted += asciiOnly.slice(segStart);

  if (crossFloor >= bytes) return bytes;

  // 3. Exact max(o200k_base, cl100k_base) BPE count in 4 KiB chunks up to MAX_BPE_BYTES (tail bytes charged at 1 token/byte),
  //    treating special-token spellings as literal text and falling back to the byte bound on any tokenizer error.
  const bpeLen = Math.min(compacted.length, MAX_BPE_BYTES);
  const tailBytes = compacted.length - bpeLen;
  let o200k = 0;
  let cl100k = 0;
  try {
    for (let off = 0; off < bpeLen; off += BPE_CHUNK_BYTES) {
      const chunk = compacted.slice(off, Math.min(off + BPE_CHUNK_BYTES, bpeLen));
      o200k += countO200kTokens(chunk, TOKEN_COUNT_OPTS);
      cl100k += countCl100kTokens(chunk, TOKEN_COUNT_OPTS);
    }
  } catch {
    return bytes;
  }
  const bpeEst = Math.ceil(Math.max(o200k, cl100k) * PROXY_BPE_SAFETY_FACTOR) + extra + tailBytes;
  return Math.min(bytes, Math.max(bpeEst, crossFloor));
}

/** Extra per-image token floor for small inline images (<258 base64 bytes, or remote image_url) whose provider
 *  fixed-dimension image cost (e.g. 258 tokens on Gemini) exceeds their serialized base64 length. Large images
 *  (>=258 base64 bytes) already reserve >=258 tokens via the >=256-byte base64 1-token/byte rule. */
function inlineImageExtraTokens(body: unknown): number {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 0;
  const b = body as Record<string, unknown>;
  let extra = 0;
  const addImage = (data: unknown) => {
    const len = typeof data === 'string' ? Buffer.byteLength(data) : 0;
    if (len < 256) extra += INLINE_IMAGE_MIN_TOKENS;
    else if (len < INLINE_IMAGE_MIN_TOKENS) extra += INLINE_IMAGE_MIN_TOKENS - len;
  };
  const scanParts = (parts: unknown) => {
    if (!Array.isArray(parts)) return;
    for (const part of parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) continue;
      const p = part as Record<string, unknown>;
      const inline = p.inlineData ?? p.inline_data;
      if (inline && typeof inline === 'object' && !Array.isArray(inline)) {
        addImage((inline as Record<string, unknown>).data);
      }
      if (p.type === 'image') {
        const src = p.source;
        addImage(src && typeof src === 'object' && !Array.isArray(src) ? (src as Record<string, unknown>).data : undefined);
      } else if (p.type === 'image_url' || p.type === 'input_image') {
        const url = typeof p.image_url === 'string'
          ? p.image_url
          : p.image_url && typeof p.image_url === 'object' && !Array.isArray(p.image_url)
            ? (p.image_url as Record<string, unknown>).url
            : undefined;
        addImage(typeof url === 'string' && url.startsWith('data:') ? url.slice(url.indexOf(',') + 1) : undefined);
      }
    }
  };
  if (Array.isArray(b.contents)) {
    for (const c of b.contents) {
      if (c && typeof c === 'object' && !Array.isArray(c)) scanParts((c as Record<string, unknown>).parts);
    }
  } else if (b.contents && typeof b.contents === 'object') {
    scanParts((b.contents as Record<string, unknown>).parts);
  }
  if (Array.isArray(b.messages)) {
    for (const m of b.messages) {
      if (m && typeof m === 'object' && !Array.isArray(m)) scanParts((m as Record<string, unknown>).content);
    }
  }
  if (Array.isArray(b.input)) {
    for (const item of b.input) {
      if (item && typeof item === 'object' && !Array.isArray(item)) scanParts((item as Record<string, unknown>).content);
    }
  }
  return extra;
}

export function boundedInputTokens(price: Pick<RequestPrice, 'inputTokens' | 'provider'> & { kind?: RequestPrice['kind'] }, body: unknown, rawOutBody?: string): number {
  const { body: stripped, signatureBytes } = body === undefined || body === null
    ? { body, signatureBytes: 0 }
    : extractEncryptedThinking(body, price.provider);
  const sigTokens = Math.ceil(signatureBytes / SIGNATURE_BYTES_PER_TOKEN);
  const imageExtra = inlineImageExtraTokens(body);
  const raw = body === undefined || body === null
    ? (rawOutBody ?? '')
    : stripped === body
      ? (rawOutBody ?? JSON.stringify(body))
      : JSON.stringify(stripped);
  let bound = boundedStringTokens(raw) + sigTokens + imageExtra + 64;
  // Rerank endpoints (e.g. Voyage rerank) bill the query once per document, so bound query separately * documents.length.
  if (price.kind === 'rerank' && body && typeof body === 'object' && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    const docs = Array.isArray(b.documents) ? b.documents : [];
    const queryRaw = b.query === undefined ? '' : typeof b.query === 'string' ? b.query : JSON.stringify(b.query);
    const docsRaw = docs.length ? JSON.stringify(docs) : '';
    const rerankBound = boundedStringTokens(queryRaw) * Math.max(1, docs.length) + boundedStringTokens(docsRaw) + sigTokens + 64;
    if (rerankBound > bound) bound = rerankBound;
  }
  return Math.max(price.inputTokens, bound);
}

function textBytes(value: unknown): number {
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (Array.isArray(value)) return sum(value.map(textBytes));
  if (value && typeof value === 'object') return sum(Object.values(value).map(textBytes));
  return 0;
}

export interface PriceOptions {
  /** Context tokens a known OpenAI response carries into a request that continues it (`previous_response_id`). */
  chainContextTokens?: (responseId: string) => number | undefined;
  /** When the request reaches the provider, for a price-table row with a dated rate change. Defaults to now. */
  now?: Date;
}

/** Price a request from its URL and JSON body. Returns null for a free host; throws for an unpriceable paid request. */
export function priceRequest(url: string, body: unknown, options: PriceOptions = {}): RequestPrice | null {
  const provider = PAID_HOSTS[new URL(url).hostname];
  if (!provider) return null;
  if (provider === 'gemini') return priceGemini(url, body, options.now);
  // Model listings are free metadata reads (providers' key probes use them).
  if (/\/models(\/[^/]+)?\/?$/.test(new URL(url).pathname) && (body === undefined || body === null)) return null;
  const b = (body ?? {}) as Record<string, unknown>;
  const model = typeof b.model === 'string' ? b.model : '';
  if (!model) throw new BudgetExceededError(`paid request to ${url} names no model; cannot reserve its cost`);
  const path = new URL(url).pathname;
  if (provider === 'typesafe') {
    // System One and the Jev reranker bill input tokens only, at gbrain's own TypeSafe price (embedding-pricing.ts).
    const price = lookupEmbeddingPrice(`typesafe:${model}`);
    if (price.kind !== 'known') throw new BudgetExceededError(`no TypeSafe price for ${model}; cannot reserve its cost`);
    const { model: _model, ...payload } = b;
    return { provider, model, kind: /\/rerank/.test(path) ? 'rerank' : 'chat', input: price.pricePerMTok, output: 0, inputTokens: Math.ceil(textBytes(payload) / 3) + 16, maxOutputTokens: 0 };
  }
  if (/\/rerank/.test(path)) {
    const perMTok = RERANK_PRICES[`${provider}:${model}`];
    if (perMTok === undefined) throw new BudgetExceededError(`no rerank price for ${provider}:${model}; cannot reserve its cost`);
    const documents = Array.isArray(b.documents) ? b.documents : [];
    const inputTokens = Math.ceil((textBytes(b.query) * Math.max(1, documents.length) + textBytes(documents)) / 3) + 16;
    return { provider, model, kind: 'rerank', input: perMTok, output: 0, inputTokens, maxOutputTokens: 0 };
  }
  const embedding = /embeddings|\/embed/.test(path);
  if (embedding) {
    const price = lookupEmbeddingPrice(`${provider}:${model}`);
    if (price.kind !== 'known') throw new BudgetExceededError(`no embedding price for ${provider}:${model}; cannot reserve its cost`);
    return { provider, model, kind: 'embedding', input: price.pricePerMTok, output: 0, inputTokens: Math.ceil(textBytes(b.input ?? b.texts) / 3) + 16, maxOutputTokens: 0 };
  }
  // Tool schemas are billed as input, keys and punctuation included, so they count by their JSON size.
  const toolBytes = b.tools === undefined ? 0 : Buffer.byteLength(JSON.stringify(b.tools));
  const chained = typeof b.previous_response_id === 'string'
    ? options.chainContextTokens?.(b.previous_response_id) ?? UNKNOWN_CHAIN_CONTEXT_TOKENS : 0;
  const { body: strippedBody, signatureBytes } = extractEncryptedThinking(b, provider);
  const stripped = strippedBody as Record<string, unknown>;
  const inputTokens = Math.ceil((textBytes([stripped.system, stripped.instructions, stripped.messages, stripped.prompt, stripped.input]) + toolBytes) / 3) + Math.ceil(signatureBytes / SIGNATURE_BYTES_PER_TOKEN) + 16 + chained;
  const harnessRow = HARNESS_CHAT_PRICES[`${provider}:${model}`];
  // A request stating more than one limit (max_tokens beside max_completion_tokens) reserves the largest: the provider may honor either.
  const stated = [b.max_tokens, b.max_completion_tokens, b.max_output_tokens].filter((v): v is number => typeof v === 'number');
  const maxOutputTokens = stated.length ? Math.max(...stated) : harnessRow?.max_output ?? DEFAULT_MAX_OUTPUT_TOKENS;
  if (provider === 'openrouter') {
    const maxPrice = (b.provider as { max_price?: { prompt?: number; completion?: number } } | undefined)?.max_price;
    if (typeof maxPrice?.prompt !== 'number' || typeof maxPrice.completion !== 'number') {
      throw new BudgetExceededError(`OpenRouter request for ${model} sets no provider.max_price; cannot bound its cost`);
    }
    // A model with its own row (an endpoint the metering proxy pins) is priced from the row on the request's day, cache
    // writes and any long-prompt tier included. max_price keeps OpenRouter off any endpoint dearer than the row, so one
    // above it would leave the reservation short.
    const listed = canonicalLookup(`openrouter:${model}`);
    const orRouteStated = (/\/responses\/?$/.test(path)
      ? [b.max_output_tokens]
      : [b.max_tokens, b.max_completion_tokens]
    ).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
    let effectiveMaxOutputTokens = orRouteStated.length ? Math.max(...orRouteStated) : harnessRow?.max_output ?? DEFAULT_MAX_OUTPUT_TOKENS;
    if (model.startsWith('google/')) {
      effectiveMaxOutputTokens = openrouterGeminiOutputTokens(orRouteStated.length ? Math.max(...orRouteStated) : undefined, b.reasoning);
    } else if (model.startsWith('x-ai/')) {
      const xaiReasoning = ownRow(OPENROUTER_XAI_REASONING_CEILING, model);
      if (xaiReasoning === undefined) {
        throw new BudgetExceededError(`no reasoning ceiling for openrouter:${model} (OPENROUTER_XAI_REASONING_CEILING); cannot bound its reasoning tokens`);
      }
      effectiveMaxOutputTokens = effectiveMaxOutputTokens + xaiReasoning;
    }
    if (!listed) return { provider, model, kind: 'chat', input: maxPrice.prompt, output: maxPrice.completion, inputTokens, maxOutputTokens: effectiveMaxOutputTokens };
    const row = chatRates(listed, options.now);
    if (maxPrice.prompt > row.input || maxPrice.completion > row.output) {
      throw new BudgetExceededError(`OpenRouter request for ${model} sets provider.max_price (${maxPrice.prompt}, ${maxPrice.completion}) above its price row (${row.input}, ${row.output}); cannot bound its cost`);
    }
    return { provider, model, kind: 'chat', input: row.input, output: row.output, cache_read: row.cache_read, ...(row.cache_write !== undefined ? { cache_write: row.cache_write } : {}),
      rowPriced: true, inputTokens, maxOutputTokens: effectiveMaxOutputTokens, ...(row.long ? { long: row.long } : {}) };
  }
  const price = chatPrice(`${provider}:${model}`, options.now);
  if (!price) throw new BudgetExceededError(`no chat price for ${provider}:${model}; cannot reserve its cost`);
  if (provider === 'xai') {
    const reasoning = ownRow(XAI_REASONING_CEILING, model);
    if (reasoning === undefined) throw new BudgetExceededError(`no reasoning ceiling for xai:${model} (XAI_REASONING_CEILING); cannot bound its reasoning tokens, which max_completion_tokens does not limit`);
    return { provider, model, kind: 'chat', input: price.input, output: price.output, cache_read: price.cache_read, cache_write: price.cache_write, cacheWritePremium: false, inputTokens, maxOutputTokens: maxOutputTokens + reasoning, ...(price.long ? { long: price.long } : {}) };
  }
  // OpenAI caches automatically; Anthropic writes its cache only where a request sets cache_control.
  const cacheWritePremium = price.cache_write !== undefined && price.cache_write > price.input
    && (provider !== 'anthropic' || JSON.stringify(b).includes('"cache_control"'));
  const cacheWrite1h = provider === 'anthropic' && /"cache_control":\{[^{}]*"ttl":"1h"/.test(JSON.stringify(b));
  return { provider, model, kind: 'chat', input: price.input, output: price.output, cache_read: price.cache_read, cache_write: price.cache_write, cacheWritePremium, ...(cacheWrite1h ? { cacheWrite1h } : {}), inputTokens, maxOutputTokens, ...(price.long ? { long: price.long } : {}) };
}

const GEMINI_METHOD = /\/models\/([^/:]+):([A-Za-z]+)$/;

/**
 * Price a Gemini request. The model and method come from the URL path
 * (`/v1beta/models/<model>:<method>`); countTokens and model listings are free.
 * Google's Gemini API enforces `generationConfig.maxOutputTokens` as a combined
 * hard ceiling covering both visible candidate tokens and thinking tokens
 * (`candidatesTokenCount + thoughtsTokenCount <= maxOutputTokens`, defaulting to
 * Google's 65,536-token synchronous foreground ceiling when omitted;
 * ai.google.dev/gemini-api/docs/generate-content/thinking#token-limits).
 * If a legacy request also specifies a positive numeric `thinkingBudget` larger
 * than `maxOutputTokens`, reserve the larger of the two so reservations remain
 * fail-closed without double-counting an extra 65,536-token surcharge on every
 * `thinkingLevel` / dynamic-thinking request.
 */
/** Google's standard synchronous Gemini combined output+thinking ceiling (65,536 tokens) when maxOutputTokens is omitted. */
const GEMINI_OUTPUT_CEILING = 65_536;

/** Combined output + thinking token reservation for a Gemini model routed through OpenRouter Chat Completions
 *  (pinned to google-ai-studio, where max_completion_tokens maps to Gemini's combined maxOutputTokens cap).
 *  Uses the stated output limit (or GEMINI_OUTPUT_CEILING when omitted), raised to any explicit positive
 *  reasoning.max_tokens budget that exceeds it so reservations remain fail-closed. */
function openrouterGeminiOutputTokens(statedMax: number | undefined, reasoning: unknown): number {
  const baseOutput = statedMax ?? GEMINI_OUTPUT_CEILING;
  const r = (reasoning ?? {}) as { max_tokens?: unknown };
  const explicitReasoning = typeof r.max_tokens === 'number' && Number.isFinite(r.max_tokens) && r.max_tokens > 0 ? r.max_tokens : 0;
  return Math.max(baseOutput, explicitReasoning);
}

function priceGemini(url: string, body: unknown, now?: Date): RequestPrice | null {
  const path = new URL(url).pathname;
  const match = path.match(GEMINI_METHOD);
  if (!match) {
    if (/\/models(\/[^/:]+)?\/?$/.test(path) && (body === undefined || body === null)) return null;
    throw new BudgetExceededError(`cannot price the Gemini request ${path}: expected /v1beta/models/<model>:<method>`);
  }
  const [, model, method] = match;
  if (method === 'countTokens') return null;
  const b = (body ?? {}) as Record<string, unknown>;
  if (method === 'embedContent' || method === 'batchEmbedContents') {
    const price = lookupEmbeddingPrice(`google:${model}`);
    if (price.kind !== 'known') throw new BudgetExceededError(`no embedding price for gemini:${model}; cannot reserve its cost`);
    const content = method === 'embedContent' ? b.content : (Array.isArray(b.requests) ? b.requests.map(r => (r as { content?: unknown } | null)?.content) : []);
    return { provider: 'gemini', model, kind: 'embedding', input: price.pricePerMTok, output: 0, inputTokens: Math.ceil(textBytes(content) / 3) + 16, maxOutputTokens: 0 };
  }
  if (method !== 'generateContent' && method !== 'streamGenerateContent') throw new BudgetExceededError(`cannot price the Gemini method ${method} for ${model}`);
  const row = HARNESS_CHAT_PRICES[`gemini:${model}`];
  const listed = canonicalLookup(`google:${model}`);
  const price = row ?? chatPrice(`gemini:${model}`, now) ?? (listed && chatRates(listed, now));
  if (!price) throw new BudgetExceededError(`no chat price for gemini:${model}; cannot reserve its cost`);
  const gen = (b.generationConfig ?? b.generation_config ?? {}) as Record<string, unknown>;
  const candidates = [gen.candidateCount, gen.candidate_count].filter((v) => v !== undefined);
  if (candidates.some((v) => v !== 1)) {
    throw new BudgetExceededError(`Gemini request asks for candidateCount ${candidates.map((v) => JSON.stringify(v)).join(', ')}; reservations cover one candidate`);
  }
  const schema = gen.responseSchema ?? gen.response_schema ?? gen.responseJsonSchema ?? gen.response_json_schema;
  const structuredBytes = [b.tools, b.toolConfig ?? b.tool_config, schema].reduce<number>((n, v) => n + (v === undefined ? 0 : Buffer.byteLength(JSON.stringify(v))), 0);
  const { body: strippedBody, signatureBytes } = extractEncryptedThinking(b, 'gemini');
  const stripped = strippedBody as Record<string, unknown>;
  const inputTokens = Math.ceil((textBytes([stripped.contents, stripped.systemInstruction ?? stripped.system_instruction]) + structuredBytes) / 3) + Math.ceil(signatureBytes / SIGNATURE_BYTES_PER_TOKEN) + 16;
  const statedLimits = [gen.maxOutputTokens, gen.max_output_tokens].filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0);
  const limit = statedLimits.length ? Math.max(...statedLimits) : undefined;
  const thinking = ((gen.thinkingConfig ?? gen.thinking_config) as Record<string, unknown> | undefined);
  const thinkingBudget = thinking?.thinkingBudget ?? thinking?.thinking_budget;
  const ceiling = row?.max_output ?? GEMINI_OUTPUT_CEILING;
  const outputLimit = typeof limit === 'number' ? limit : ceiling;
  const explicitThinkingBudget = typeof thinkingBudget === 'number' && Number.isFinite(thinkingBudget) && thinkingBudget > 0 ? thinkingBudget : 0;
  const maxOutputTokens = Math.max(outputLimit, explicitThinkingBudget);
  return { provider: 'gemini', model, kind: 'chat', input: price.input, output: price.output, cache_read: price.cache_read, inputTokens, maxOutputTokens, ...(price.long ? { long: price.long } : {}) };
}

/** Worst-case reservation: input estimate (at the 5-minute or 1-hour cache-write price when it applies) plus the full output allowance, at long-prompt rates when the estimate crosses the model's threshold. */
export function reservationUsd(price: RequestPrice): number {
  const rates = price.long && price.inputTokens > price.long.above_input_tokens ? price.long : price;
  const inputPrice = Math.max(price.cacheWritePremium ? rates.cache_write ?? 0 : 0, price.cacheWrite1h ? rates.input * ANTHROPIC_CACHE_WRITE_1H_MULT : 0, rates.input);
  return (price.inputTokens * inputPrice + price.maxOutputTokens * rates.output) / 1e6;
}

function tokenCount(value: unknown): number {
  if (value == null) return 0;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : NaN;
}

/** Cost from provider-reported usage, or null when the response carries none. */
export function usageCost(price: RequestPrice, responseBody: unknown): { usd: number; input_tokens: number; output_tokens: number; reported_usd?: number } | null {
  if (price.provider === 'gemini') return geminiUsageCost(price, responseBody);
  const usage = (responseBody as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== 'object') return null;
  const n = (key: string) => tokenCount(usage[key]);
  const inputTokens = n('input_tokens') + n('prompt_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens')
    + (usage.input_tokens === undefined && usage.prompt_tokens === undefined ? n('total_tokens') : 0);
  const answered = n('output_tokens') + n('completion_tokens');
  // xAI reports reasoning tokens beside completion_tokens (total_tokens counts them on top) and bills them as output; a
  // total that equals input plus answered tokens means they are already inside.
  const xaiReasoning = price.provider !== 'xai' ? 0 : [usage.completion_tokens_details, usage.output_tokens_details]
    .reduce<number>((s, d) => s + tokenCount((d as Record<string, unknown> | undefined)?.reasoning_tokens), 0);
  if (!Number.isSafeInteger(xaiReasoning)) return null;
  const outputTokens = answered + (usage.total_tokens === inputTokens + answered ? 0 : xaiReasoning);
  if (inputTokens === 0 && outputTokens === 0) return null;
  const reported = price.provider === 'openrouter' && typeof usage.cost === 'number' ? usage.cost as number : null;
  if (reported !== null && (!Number.isFinite(reported) || reported < 0)) return null;
  // Cached input: Anthropic reports reads and writes beside input_tokens; OpenAI counts cache reads and writes inside input_tokens.
  const details = (usage.input_tokens_details ?? usage.prompt_tokens_details) as Record<string, unknown> | undefined;
  const detail = (key: string) => tokenCount(details?.[key]);
  const cacheRead = n('cache_read_input_tokens') + detail('cached_tokens');
  const cacheWrite = n('cache_creation_input_tokens') + detail('cache_write_tokens');
  if (![inputTokens, outputTokens, cacheRead, cacheWrite].every((n) => Number.isSafeInteger(n) && n >= 0) || cacheRead + cacheWrite > inputTokens) return null;
  if (reported !== null && !price.rowPriced) return { usd: reported, input_tokens: inputTokens, output_tokens: outputTokens };
  // Anthropic splits its cache writes by TTL in `cache_creation`: 1-hour writes bill 2x input, the rest at the 5-minute rate.
  const oneHour = tokenCount((usage.cache_creation as Record<string, unknown> | undefined)?.ephemeral_1h_input_tokens);
  if (!Number.isSafeInteger(oneHour)) return null;
  const cacheWrite1h = Math.min(cacheWrite, oneHour);
  const rates = price.long && inputTokens > price.long.above_input_tokens ? price.long : price;
  const usd = ((inputTokens - cacheRead - cacheWrite) * rates.input + cacheRead * (rates.cache_read ?? rates.input)
    + (cacheWrite - cacheWrite1h) * (rates.cache_write ?? rates.input) + cacheWrite1h * rates.input * ANTHROPIC_CACHE_WRITE_1H_MULT + outputTokens * rates.output) / 1e6;
  return { usd, input_tokens: inputTokens, output_tokens: outputTokens, ...(reported !== null ? { reported_usd: reported } : {}) };
}

/** The body parsed as JSON, or null. */
export const jsonOrNull = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

/** Anthropic error types that refuse a request before any model runs, at whatever status they come with. */
const ANTHROPIC_REFUSED = new Set(['authentication_error', 'permission_error', 'billing_error', 'rate_limit_error', 'overloaded_error']);
/** The Anthropic outage of 2026-11-13 gave 47 Opus calls a 503 with no usage; Claude Code showed this text in 9 of its 15 trials. */
const CREDENTIAL_FAILURE = /^\s*credential validation failed\s*$/i;
/** OpenAI error codes on a 500 or 503 server_error that mean no output was produced. */
const OPENAI_SERVER_ERROR_CODES: unknown[] = [null, undefined, 'server_error', 'service_unavailable'];
/** An in-stream OpenAI error that refuses the request: the invalid_request class an HTTP 400 carries, or a policy code. */
const OPENAI_STREAM_REFUSALS = new Set(['invalid_request', 'invalid_request_error', 'cyber_policy', 'bio_policy', 'invalid_prompt']);
/** The Responses events a stream sends before the model produces anything. */
const RESPONSES_PREAMBLE = new Set(['response.created', 'response.in_progress', 'response.queued']);

/**
 * An OpenAI Responses stream (HTTP 200) whose first event after the preamble (response.created, response.in_progress,
 * response.queued) is an error, and which carries no usage and no output anywhere, the failure event included: `{ type, code }` for
 * an in-stream refusal (HE-PROXY-015: the error's class or code is invalid_request, invalid_request_error, cyber_policy,
 * bio_policy or invalid_prompt) or capacity error (HE-PROXY-016: code server_is_overloaded), null for anything else. The
 * error is an `error` event (its code at the top level, or in `error`) or `response.failed` (in `response.error`). This
 * mirrors the HTTP rule in unbilledAnswer: a 400 refusal and a 503 server_is_overloaded are not billed. It is not checked
 * against OpenAI's bill.
 */
function openaiStreamUnbilled(text: string): { type: string; code: string } | null {
  let failure: Record<string, unknown> | null = null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let obj: Record<string, any>;
    try { obj = JSON.parse(data); } catch { return null; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const response = obj.response && typeof obj.response === 'object' ? obj.response : null;
    if (response?.usage || (Array.isArray(response?.output) && response.output.length)) return null;
    if (!failure && RESPONSES_PREAMBLE.has(obj.type)) continue;
    if (obj.type === 'error') { failure ??= obj.error && typeof obj.error === 'object' && !Array.isArray(obj.error) ? obj.error : obj; continue; }
    if (obj.type === 'response.failed') { failure ??= response?.error && typeof response.error === 'object' ? response.error : {}; continue; }
    return null;
  }
  if (!failure) return null;
  const said = [failure.code, failure.type].filter((v): v is string => typeof v === 'string');
  const refusal = said.find(v => OPENAI_STREAM_REFUSALS.has(v));
  if (refusal) return { type: refusal, code: 'HE-PROXY-015' };
  return failure.code === 'server_is_overloaded' ? { type: 'server_is_overloaded', code: 'HE-PROXY-016' } : null;
}

/**
 * Whether an error answer that carries no usage is one the provider does not bill. Returns `{}` for any 4xx, `{ type }`
 * for a 5xx listed here (the type names it on the usage line), and null for anything else, which keeps its reservation
 * because the request may have run. Only the provider's own answers count: a gateway page, an array or an unknown type is null.
 * Callers pass only a body read to its end; a body that broke off keeps its reservation, since an empty read proves nothing.
 *
 * - Any 4xx: the provider refused the request before running a model (Anthropic 400, 401, 402, 403, 404, 409, 413, 429;
 *   OpenAI 400, 401, 403, 429). Anthropic: https://docs.anthropic.com/en/api/errors. OpenAI:
 *   https://platform.openai.com/docs/guides/error-codes.
 * - Anthropic 5xx with its error envelope `{"type":"error","error":{"type","message"}}` (docs above, "Error shapes"):
 *   `overloaded_error` (529, "the API is temporarily overloaded"), and `authentication_error`, `permission_error`,
 *   `billing_error` or `rate_limit_error` on any 5xx, since each refuses the request before it runs; `api_error` on a
 *   500 ("an unexpected error has occurred internal to Anthropic's systems"). `timeout_error` (504, or a 500 when a
 *   request reaches the server's time limit) may have run and keeps its reservation, as does `api_error` on another status.
 * - Anthropic 503 whose body is empty, or whose plain-text body, top-level JSON message or error message is "credential
 *   validation failed". Anthropic's error page lists no 503; these are the answers its edge gave in the 2026-11-13 outage,
 *   when 47 Opus calls in 15 trials got a 503 with no usage. Claude Code showed "API Error: 503 credential validation
 *   failed" in 9 of those trials and "503 status code (no body)" in 3, which is how the Anthropic SDK renders those
 *   bodies; the response bytes were not kept. Any other 503 body keeps its reservation.
 * - OpenAI 500 `server_error` ("the server had an error while processing your request") and 503
 *   `service_unavailable_error` with code `server_is_overloaded` ("the requested model is temporarily overloaded"), or the
 *   older 503 `server_error` with code `service_unavailable` (docs above). A `timeout` code, a `timeout_error`, a 502 or a
 *   504 may have run.
 * - Particle documents no not-billed answer, so every Particle 5xx keeps its reservation.
 * - An OpenAI stream that answered 200 and then failed before any output or usage with an in-stream refusal or
 *   server_is_overloaded, the same answers as a 400 and a 503 above (openaiStreamUnbilled); `code` names its HE-PROXY code.
 */
export interface UnbilledAnswer {
  type?: string;
  code?: string;
  /** Explicit zero-usage settlement classification written to proxy-usage.ndjson when set. */
  zero_usage_settled?: 'prompt_block';
}

const GEMINI_BLOCK_REASON = /^[A-Z][A-Z0-9_]{0,39}$/;

/** Fail-closed check over Gemini `usageMetadata`: returns true if any top-level or nested field (including
 *  `promptTokensDetails` / `candidatesTokensDetails` modality entries) holds a non-zero number, non-zero numeric
 *  token-count string, or uninterpretable structure. */
function hasNonZeroOrInvalidUsageMetadata(u: unknown): boolean {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return true;
  const walk = (v: unknown, key: string, depth: number): boolean => {
    if (depth > 8) return true;
    const isCountKey = /count|tokens?/i.test(key);
    if (v === undefined) return false;
    if (v === null) return isCountKey;
    if (typeof v === 'boolean') return true;
    if (typeof v === 'number') return !Number.isFinite(v) || v !== 0;
    if (typeof v === 'string') {
      if (isCountKey) {
        if (!v.trim()) return true;
        const parsed = Number(v);
        return !Number.isFinite(parsed) || parsed !== 0;
      }
      return false;
    }
    if (Array.isArray(v)) {
      if (isCountKey && !/details$/i.test(key)) return true;
      const expectObj = /details$/i.test(key);
      return v.some((el) => (expectObj && (!el || typeof el !== 'object' || Array.isArray(el))) || walk(el, '', depth + 1));
    }
    if (typeof v === 'object') {
      if (isCountKey && !/details$/i.test(key)) return true;
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (walk(val, k, depth + 1)) return true;
      }
      return false;
    }
    return true;
  };
  return walk(u, '', 0);
}

/**
 * Whether a Google Gemini HTTP 2xx response (non-streamed JSON, JSON array, or SSE stream) is a pre-model prompt block
 * (`promptFeedback.blockReason`) with zero billed usage and no generated candidate content or error object.
 * Fails closed (returns null, keeping the full worst-case reservation) on any non-zero usageMetadata token count,
 * candidate content parts, error payload, missing/unspecified blockReason, or unparseable SSE event.
 */
function googlePromptBlockUnbilled(body: unknown, text: string): UnbilledAnswer | null {
  let objects: unknown[];
  if (body !== null && body !== undefined && typeof body === 'object') {
    objects = Array.isArray(body) ? body : [body];
  } else {
    const parsed: unknown[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let obj: unknown;
      try { obj = JSON.parse(data); } catch { return null; }
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
      parsed.push(obj);
    }
    objects = parsed;
  }
  if (!objects.length) return null;
  let blockReason: string | null = null;
  for (const item of objects) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const r = item as Record<string, any>;
    if (r.error && typeof r.error === 'object') return null;
    const u = r.usageMetadata ?? r.usage_metadata;
    if (u !== undefined && u !== null && hasNonZeroOrInvalidUsageMetadata(u)) return null;
    if (Array.isArray(r.candidates)) {
      for (const c of r.candidates) {
        const parts = c?.content?.parts;
        if (Array.isArray(parts) && parts.length > 0) return null;
      }
    }
    const block = r.promptFeedback?.blockReason ?? r.prompt_feedback?.block_reason;
    if (typeof block === 'string' && GEMINI_BLOCK_REASON.test(block) && block !== 'BLOCK_REASON_UNSPECIFIED') {
      blockReason ??= block;
    }
  }
  if (!blockReason) return null;
  return { type: `blockReason:${blockReason}`, zero_usage_settled: 'prompt_block' };
}

export function unbilledAnswer(provider: string, status: number, body: unknown, text: string): UnbilledAnswer | null {
  if (status >= 200 && status < 300) {
    if (provider === 'openai') return openaiStreamUnbilled(text);
    if (provider === 'google' || provider === 'gemini') return googlePromptBlockUnbilled(body, text);
    return null;
  }
  if (status >= 400 && status < 500) return {};
  if (status < 500) return null;
  const e = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>).error : undefined;
  const { type, code, message } = e && typeof e === 'object' && !Array.isArray(e) ? e as Record<string, unknown> : {} as Record<string, unknown>;
  if (provider === 'anthropic') {
    const said = typeof message === 'string' ? message : (body as { message?: unknown } | null)?.message;
    if (status === 503 && !text.trim()) return { type: 'empty_body' };
    if (status === 503 && CREDENTIAL_FAILURE.test(typeof said === 'string' ? said : text)) return { type: 'credential_validation_failed' };
    if ((body as { type?: unknown } | null)?.type !== 'error' || typeof type !== 'string') return null;
    return ANTHROPIC_REFUSED.has(type) || (type === 'api_error' && status === 500) ? { type } : null;
  }
  if (provider !== 'openai' || (status !== 500 && status !== 503)) return null;
  if (type === 'server_error' && OPENAI_SERVER_ERROR_CODES.includes(code)) return { type };
  if (type === 'service_unavailable_error' && status === 503 && code === 'server_is_overloaded') return { type };
  return type === undefined && code === 'server_error' ? { type: code } : null;
}

/**
 * Cost from Gemini `usageMetadata`. Prompt tokens include cached-content
 * tokens (billed at the cache price); tool-use prompt tokens bill as input;
 * thinking tokens bill as output. A streamed JSON array is read from its
 * last chunk that carries usage.
 */
function geminiUsageCost(request: RequestPrice, responseBody: unknown): { usd: number; input_tokens: number; output_tokens: number } | null {
  const chunks = Array.isArray(responseBody) ? responseBody : [responseBody];
  const usage = chunks.map(c => (c as { usageMetadata?: Record<string, unknown> } | null)?.usageMetadata).filter(u => u && typeof u === 'object').at(-1);
  if (!usage) return null;
  const n = (key: string) => tokenCount(usage[key]);
  const prompt = n('promptTokenCount');
  const inputTokens = prompt + n('toolUsePromptTokenCount');
  const cached = n('cachedContentTokenCount');
  const outputTokens = n('candidatesTokenCount') + n('thoughtsTokenCount');
  if (![inputTokens, outputTokens, cached].every((n) => Number.isSafeInteger(n) && n >= 0) || cached > inputTokens) return null;
  if (inputTokens === 0 && outputTokens === 0) return null;
  const rates = request.long && prompt > request.long.above_input_tokens ? request.long : request;
  const usd = ((inputTokens - cached) * rates.input + cached * (rates.cache_read ?? rates.input) + outputTokens * rates.output) / 1e6;
  return { usd, input_tokens: inputTokens, output_tokens: outputTokens };
}

/**
 * Cost from a server-sent-events response body, or null when no usage can be
 * decoded (the caller then charges the reservation). OpenAI chat streams carry
 * usage in a final chunk (with `stream_options.include_usage`), Groq in
 * `x_groq.usage`, the responses API in `response.completed`; Anthropic splits
 * it between `message_start` and the cumulative `message_delta`; every Gemini
 * chunk carries `usageMetadata` and the last one is final.
 */
export function streamUsageCost(price: RequestPrice, sse: string): { usd: number; input_tokens: number; output_tokens: number } | null {
  let usage: Record<string, unknown> | null = null;
  let gemini: unknown = null;
  for (const line of sse.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let event: Record<string, any>;
    try { event = JSON.parse(data); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    if (price.provider === 'gemini') { if (event.usageMetadata) gemini = event; continue; }
    if (event.type === 'message_start' && event.message?.usage) usage = { ...event.message.usage };
    else if (event.type === 'message_delta' && event.usage) usage = { ...(usage ?? {}), ...event.usage };
    else if (typeof event.type === 'string' && event.type.startsWith('response.') && event.response?.usage) usage = event.response.usage;
    else if (event.x_groq?.usage) usage = event.x_groq.usage;
    else if (event.usage && typeof event.usage === 'object') usage = event.usage;
  }
  if (price.provider === 'gemini') return gemini ? usageCost(price, gemini) : null;
  return usage ? usageCost(price, { usage }) : null;
}

/**
 * Why a Gemini streamGenerateContent?alt=sse body cannot be settled from its usage, or null when it can. Every chunk
 * carries usageMetadata, so the last one is final only once a candidate reported a finishReason (or the prompt was
 * blocked, promptFeedback.blockReason); a chunk holding an `error` object is named by the error's status.
 */
export function geminiStreamIncomplete(text: string): string | null {
  let promptBlocked = false;
  let error: string | null = null;
  let idx = 0;
  let lastUsageIdx = -1;
  let lastOutputIdx = -1;
  const seenCandidates = new Set<number>();
  const finishedCandidates = new Set<number>();
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    let obj: Record<string, any>;
    try { obj = JSON.parse(line.slice(5).trim()); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    idx++;
    if (obj.error && typeof obj.error === 'object') error ??= typeof obj.error.status === 'string' && /^[\w.-]{1,64}$/.test(obj.error.status) ? obj.error.status : 'of an unnamed type';
    const u = obj.usageMetadata;
    if (u && typeof u === 'object' && !Array.isArray(u)) lastUsageIdx = idx;
    if (Array.isArray(obj.candidates)) {
      let chunkHasOutput = false;
      for (let ci = 0; ci < obj.candidates.length; ci++) {
        const c = obj.candidates[ci];
        const candIdx = typeof c?.index === 'number' && Number.isInteger(c.index) && c.index >= 0 ? c.index : ci;
        seenCandidates.add(candIdx);
        if (typeof c?.finishReason === 'string') {
          finishedCandidates.add(candIdx);
          chunkHasOutput = true;
        }
        const parts = c?.content?.parts;
        if (Array.isArray(parts) && parts.length > 0) chunkHasOutput = true;
      }
      if (chunkHasOutput) lastOutputIdx = idx;
    }
    if (typeof obj.promptFeedback?.blockReason === 'string') promptBlocked = true;
  }
  if (error) return `stream error ${error} before final usage`;
  const allCandidatesFinished = seenCandidates.size > 0 && [...seenCandidates].every((k) => finishedCandidates.has(k));
  if (!allCandidatesFinished && !promptBlocked) return 'the end of the stream came before a candidate finishReason';
  if (lastOutputIdx >= 0 && lastUsageIdx < lastOutputIdx) {
    return 'the terminal Gemini stream chunk added output after the last usageMetadata';
  }
  return null;
}

/**
 * Provider batch endpoints (OpenAI Batch, Anthropic Message Batches) and free
 * token-count endpoints. Control calls (polls, listings, results, file
 * content, cancels, token counts) cost nothing. A submission (a batch create
 * or a batch input-file upload) carries many paid requests whose worst case
 * only the batch lane (`eval/runner/batch/`) can price, so the guard sends it
 * only inside `runInBatchLane`, after the lane reserved it, and refuses it
 * anywhere else.
 */
export function batchRequestKind(url: string, method: string): 'free' | 'submission' | null {
  const { hostname, pathname } = new URL(url);
  const m = method.toUpperCase();
  const path = pathname.replace(/\/+$/, '');
  if (hostname === 'api.openai.com') {
    if (path === '/v1/responses/input_tokens') return 'free';
    if (path === '/v1/batches' || path === '/v1/files') return m === 'POST' ? 'submission' : 'free';
    if (/^\/v1\/batches\/[^/]+(\/cancel)?$/.test(path)) return 'free';
    if (/^\/v1\/files\/[^/]+(\/content)?$/.test(path)) return 'free';
    return null;
  }
  if (hostname === 'api.anthropic.com') {
    if (path === '/v1/messages/count_tokens') return 'free';
    if (path === '/v1/messages/batches') return m === 'POST' ? 'submission' : 'free';
    if (/^\/v1\/messages\/batches\/[^/]+(\/results|\/cancel)?$/.test(path)) return 'free';
    return null;
  }
  return null;
}

/** Set while the batch lane sends a submission it has already reserved in the ledger. */
const batchLaneScope = new AsyncLocalStorage<{ reservation: string }>();

/** Run `fn` as the batch lane: submissions inside it pass the guard because `reservation` already covers them. */
export function runInBatchLane<T>(reservation: string, fn: () => Promise<T>): Promise<T> {
  if (!reservation) throw new BudgetExceededError('the batch lane must reserve before it submits');
  return batchLaneScope.run({ reservation }, fn);
}

async function requestBody(input: RequestInfo | URL, init?: RequestInit): Promise<unknown> {
  const raw = init?.body ?? (input instanceof Request ? await input.clone().text() : undefined);
  if (typeof raw !== 'string') return raw === undefined ? undefined : null;
  try { return JSON.parse(raw); } catch { return null; }
}

export interface PaidRequestGuard {
  uninstall(): void;
  /** Set once a reservation is refused; runners stop scheduling paid work. */
  readonly exhausted: boolean;
}

/**
 * Provider SDKs capture `fetch` when they are imported or constructed (the
 * Anthropic SDKs do; the AI SDK reads globalThis.fetch per request). A guard
 * installed later would never see their requests. So this module replaces
 * globalThis.fetch with a delegating fetch as soon as it is evaluated, and a
 * guard only switches the delegate. Runners import this module before any
 * gbrain or SDK module so every captured reference is the delegate.
 */
const baseFetch = globalThis.fetch;
let active: { handle: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> } | null = null;
const delegatingFetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) => (active ? active.handle(input, init) : baseFetch(input, init)),
  { preconnect: baseFetch.preconnect?.bind(baseFetch) },
) as typeof fetch;
globalThis.fetch = delegatingFetch;

/** The fetch this module found at load, which no guard wraps (the metering proxy reserves on its own). */
export const unguardedFetch: typeof fetch = baseFetch;

/** Most recent OpenAI responses remembered for continuation pricing. */
const CHAIN_MEMORY = 100_000;

/** Read a response body to its end, keeping what arrived when the read fails (a lost connection), so its partial usage can still be charged. */
export async function readBody(body: ReadableStream<Uint8Array> | null): Promise<{ text: string; error: Error | null }> {
  if (!body) return { text: '', error: null };
  const reader = body.getReader(), decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return { text: text + decoder.decode(), error: null };
      text += decoder.decode(value, { stream: true });
    }
  } catch (e) { return { text, error: e instanceof Error ? e : new Error(String(e)) }; }
}

/** Provider usage from a server-sent-events body: OpenAI `usage` chunks and `response.completed`, Anthropic `message_start` and `message_delta`. */
export function sseUsage(text: string): Record<string, unknown> | null {
  const merged: Record<string, unknown> = {};
  let found = false;
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let obj: Record<string, any>;
    try { obj = JSON.parse(data); } catch { continue; }
    for (const u of [obj?.usage, obj?.response?.usage, obj?.message?.usage]) {
      if (!u || typeof u !== 'object') continue;
      for (const [k, v] of Object.entries(u)) if (typeof v === 'number' || (v && typeof v === 'object')) { merged[k] = v; found = true; }
    }
  }
  return found ? merged : null;
}

/**
 * Why a streamed body cannot be settled from its usage events, or null when it can. An Anthropic Messages stream is
 * final only after a `message_delta` with usage and `message_stop`; a Responses stream only at a terminal
 * `response.completed`, `response.incomplete` or `response.failed` event with usage. A stream with an `error` event
 * (before or after `message_start`) and no final usage is named by the error's type. Usage seen before the end is
 * partial, and a URL-backed input (a PDF by URL) can make it larger than the reservation, so the caller charges the
 * larger of the two. Chat-completions streams carry usage only in their last chunk.
 */
export function sseIncomplete(text: string): string | null {
  let messages = false, delta = false, stop = false, responses = false, terminal = false;
  let error: string | null = null;
  const name = (v: unknown) => (typeof v === 'string' && /^[\w.-]{1,64}$/.test(v) ? v : null);
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let obj: Record<string, any>;
    try { obj = JSON.parse(data); } catch { continue; }
    const type = typeof obj?.type === 'string' ? obj.type : '';
    if (type.startsWith('message_')) {
      messages = true;
      if (type === 'message_delta' && obj.usage && typeof obj.usage === 'object') delta = true;
      if (type === 'message_stop') stop = true;
    } else if (type.startsWith('response.')) {
      responses = true;
      const final = ['response.completed', 'response.incomplete', 'response.failed'].includes(type);
      if (final && obj.response?.usage && typeof obj.response.usage === 'object') terminal = true;
      else if (type === 'response.failed') error ??= name(obj.response?.error?.code) ?? type;
    } else if (type === 'error') error ??= name(obj.error?.type) ?? name(obj.code) ?? 'of an unnamed type';
  }
  if (messages ? delta && stop : responses ? terminal : !error) return null;
  if (error) return `stream error ${error} before final usage`;
  return messages ? 'the end of the stream came before message_delta usage and message_stop' : 'the end of the stream came before response.completed usage';
}

/**
 * Route every fetch to a paid host through the ledger: price, reserve, send,
 * then reconcile from the response usage. A refused reservation rejects the
 * fetch with BudgetExceededError before anything is sent. One guard at a time.
 * With chargeRefusals an answer without usage is charged its reservation, never $0.
 */
export function installPaidRequestGuard(run: BudgetRun, options: { fetchImpl?: typeof fetch; chargeRefusals?: boolean } = {}): PaidRequestGuard {
  if (active) throw new Error('a paid-request guard is already installed in this process');
  const previous = globalThis.fetch;
  const send = options.fetchImpl ?? (previous === delegatingFetch ? baseFetch : previous);
  const state = { exhausted: false };
  /** OpenAI response id -> input plus output tokens it reported: the context a continuation re-sends. */
  const chain = new Map<string, number>();
  const pricing: PriceOptions = { chainContextTokens: id => chain.get(id) };
  const measure = async (price: RequestPrice, response: Response): Promise<MeasuredCost | null> => {
    const { text, error } = await readBody(response.clone().body);
    const parsed = jsonOrNull(text);
    // An error answer the provider does not bill settles at $0 when it carries no usage, as the metering proxy does (unbilledAnswer).
    const rejected = !error && !options.chargeRefusals && unbilledAnswer(price.provider, response.status, parsed, text) ? { usd: 0, input_tokens: 0, output_tokens: 0 } : null;
    if ((response.headers.get('content-type') ?? '').includes('event-stream')) {
      // A streamed response is read to its end (the caller still gets the whole stream) and settled from its usage events; one that ended before its final usage is charged the larger of its reservation and the partial usage it reported.
      const gemini = price.provider === 'gemini';
      const cost = gemini ? streamUsageCost(price, text) : (() => { const usage = sseUsage(text); return usage ? usageCost(price, { usage }) : null; })();
      if (!cost) return rejected;
      const incomplete = gemini ? geminiStreamIncomplete(text) : sseIncomplete(text);
      return error || incomplete ? { ...cost, unfinished: true } : cost;
    }
    if (error || parsed === null) return rejected;
    const cost = usageCost(price, parsed) ?? rejected;
    const id = (parsed as { id?: unknown } | null)?.id;
    if (cost && price.provider === 'openai' && typeof id === 'string') {
      chain.set(id, cost.input_tokens + cost.output_tokens);
      if (chain.size > CHAIN_MEMORY) chain.delete(chain.keys().next().value!);
    }
    return cost;
  };
  const handle = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    const batchKind = batchRequestKind(url, init?.method ?? (input instanceof Request ? input.method : 'GET'));
    if (batchKind === 'free') return send(input, init);
    if (batchKind === 'submission') {
      if (batchLaneScope.getStore()) return send(input, init);
      state.exhausted = true;
      throw new BudgetExceededError(`batch submission to ${url} did not come through the batch lane; submit batches with eval/runner/batch/ so the ledger reserves their worst case first`);
    }
    const body = await requestBody(input, init);
    let price: RequestPrice | null;
    let id: string;
    try {
      price = priceRequest(url, body, pricing);
      if (!price) return send(input, init);
      const allowance = allowanceScope.getStore();
      if (allowance) {
        if (allowance.budget !== run) throw new BudgetExceededError(`allowance ${allowance.description} belongs to another budget run`);
        const held = reservationUsd(price);
        allowance.hold(held, `${price.provider}:${price.model} ${price.kind}`);
        let res: Response;
        try { res = await send(input, init); }
        catch (error) { allowance.charge(held, null); throw error; }
        allowance.charge(held, await measure(price, res));
        return res;
      }
      id = run.reserve(reservationUsd(price), `${price.provider}:${price.model} ${price.kind}`);
    } catch (error) {
      if (error instanceof BudgetExceededError) state.exhausted = true;
      throw error;
    }
    let response: Response;
    try { response = await send(input, init); }
    catch (error) { run.settle(id, null); throw error; }
    run.settle(id, await measure(price, response));
    return response;
  };
  const guard = { handle };
  active = guard;
  globalThis.fetch = delegatingFetch;
  return {
    uninstall() {
      if (active !== guard) return;
      active = null;
      globalThis.fetch = previous;
    },
    get exhausted() { return state.exhausted; },
  };
}

// ─── Runner flags ───────────────────────────────────────────────────

export interface BudgetOptions {
  budgetUsd: number | null;
  /** The resolved SQLite ledger path. */
  ledgerPath: string;
  /** An explicit program cap that must match the recorded one; null adopts the recorded cap. */
  programCapUsd: number | null;
  programCapSource?: CapSource | null;
  /** An upper limit on the recorded cap (a campaign manifest's cap). */
  programCapMaxUsd?: number | null;
  /** Join this already-open run instead of opening one (--budget-run-id / BRAINBENCH_BUDGET_RUN_ID). */
  runId?: string | null;
}

/** Read --budget-usd, --budget-ledger and --program-cap-usd, falling back to BRAINBENCH_* env vars. */
export function budgetOptionsFrom(argv: readonly string[], env: Record<string, string | undefined> = process.env): BudgetOptions {
  const flag = (name: string) => {
    const eq = argv.find(a => a.startsWith(`${name}=`));
    if (eq) return eq.slice(name.length + 1);
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const number = (raw: string | undefined, name: string) => {
    if (raw === undefined) return null;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number of dollars (got ${JSON.stringify(raw)})`);
    return value;
  };
  const capFlag = flag('--program-cap-usd');
  const named = flag('--budget-ledger') ?? env.BRAINBENCH_BUDGET_LEDGER;
  const paths = ledgerPaths(named ?? DEFAULT_LEDGER_PATH);
  if (named !== undefined && paths.remapped) process.stderr.write(`[budget] ${paths.legacy} names a legacy JSON ledger; using the SQLite ledger ${paths.ledger} (the JSON file migrates to it on first use)\n`);
  const programCapUsd = number(capFlag ?? env.BRAINBENCH_PROGRAM_CAP_USD, '--program-cap-usd');
  return {
    budgetUsd: number(flag('--budget-usd') ?? env.BRAINBENCH_BUDGET_USD, '--budget-usd'),
    ledgerPath: paths.ledger,
    programCapUsd,
    programCapSource: programCapUsd === null ? null : capFlag !== undefined ? '--program-cap-usd' : 'BRAINBENCH_PROGRAM_CAP_USD',
    runId: flag('--budget-run-id') ?? env.BRAINBENCH_BUDGET_RUN_ID ?? null,
  };
}

/**
 * Start guarded paid work for a runner: print the estimate, refuse without
 * --budget-usd, open (or join) the run, start the event-loop lag monitor and
 * install the fetch guard. The run's close() stops the monitor.
 */
export function startPaidRun(runner: string, options: BudgetOptions & { estimateUsd: number | null; log?: (line: string) => void }): { run: BudgetRun; guard: PaidRequestGuard } {
  const log = options.log ?? ((line: string) => process.stderr.write(line + '\n'));
  const ledgerPath = ledgerPaths(options.ledgerPath).ledger;
  log(`[budget] ${runner}: estimated cost ${options.estimateUsd === null ? 'unmeasured' : `$${options.estimateUsd.toFixed(2)}`}; ledger ${ledgerPath}`);
  const caps = { programCapUsd: options.programCapUsd, programCapSource: options.programCapSource, programCapMaxUsd: options.programCapMaxUsd };
  const lag = new LagMonitor().start();
  try {
    let run: BudgetRun;
    if (options.runId) {
      run = BudgetRun.join({ runId: options.runId, ledgerPath, log, ...caps });
      log(`[budget] ${runner}: joined shared run ${run.runId} ($${run.budgetUsd.toFixed(2)} across all of its workers)`);
    } else {
      if (options.budgetUsd === null) throw new BudgetExceededError(`${runner} makes paid requests; pass --budget-usd <dollars> (or BRAINBENCH_BUDGET_USD) to authorize a cap`);
      run = BudgetRun.open({ runner, budgetUsd: options.budgetUsd, estimateUsd: options.estimateUsd, ledgerPath, log, ...caps });
    }
    run.attachLagMonitor(lag);
    return { run, guard: installPaidRequestGuard(run) };
  } catch (error) {
    lag.stop();
    throw error;
  }
}

/** Receipt v2 cost block from a closed run, with the ledger it came from and the event-loop lag the run saw. */
export function receiptCost(summary: RunSummary): {
  usd: number; input_tokens: number; output_tokens: number; basis: string;
  ledger: string; program_cap_usd: number; overshoot_usd: number; event_loop_lag_ms: LagStats | null; event_loop_lag_unavailable?: string;
} {
  return {
    usd: Number(summary.actual_usd.toFixed(6)), input_tokens: summary.input_tokens, output_tokens: summary.output_tokens,
    basis: `budget ledger ${summary.run_id}: ${summary.requests} paid requests, ${summary.charged_reservations} charged at their reservation because usage was unavailable`,
    ledger: summary.ledger_path, program_cap_usd: summary.program_cap_usd, overshoot_usd: Number(summary.overshoot_usd.toFixed(6)),
    event_loop_lag_ms: summary.event_loop_lag_ms,
    ...(summary.event_loop_lag_unavailable ? { event_loop_lag_unavailable: summary.event_loop_lag_unavailable } : {}),
  };
}

export const USAGE = `usage: ${CLI} <command> [--budget-ledger <path>]

  init      --budget-ledger <path> [--program-cap-usd <n>] [--reason <text>]
            create a ledger with a recorded program cap (default $${DEFAULT_PROGRAM_CAP_USD}), or migrate the legacy JSON ledger at that path
  status    [--budget-run-id <id>]           read-only JSON: recorded cap, committed, remaining, hints
  verify                                      read-only integrity and totals check; exit 1 on a problem
  set-cap   --program-cap-usd <n> --reason <text>
            record a new program cap; only with the user's authorization; refuses a cap below committed spend
  migrate   --finish                          finish an interrupted migration whose totals match
  open      --runner <name> --budget-usd <n> [--estimate-usd <n>] [--program-cap-usd <n>]
  close     --budget-run-id <id>

Paths ending in .json mean their sibling .sqlite ledger. Docs: docs/budget-ledger.md`;

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const [command] = argv;
  const flag = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const print = (value: unknown) => console.log(JSON.stringify(value, null, 2));
  const fail = (message: string, code = 1): never => { console.error(message); process.exit(code); };
  if (!command || command === '--help' || command === 'help' || argv.includes('--help')) {
    console.log(USAGE);
    process.exit(command ? 0 : 2);
  }
  try {
    const options = budgetOptionsFrom(argv);
    if (command === 'init') {
      print({ ...initLedger({ ledgerPath: options.ledgerPath, programCapUsd: options.programCapUsd, reason: flag('--reason') ?? null }), status: ledgerStatus({ ledgerPath: options.ledgerPath }) });
    } else if (command === 'status') {
      print(ledgerStatus({ ledgerPath: options.ledgerPath, runId: options.runId }));
    } else if (command === 'verify') {
      const report = verifyLedger(options.ledgerPath);
      print(report);
      if (!report.ok) fail(`budget ledger ${report.ledger} failed verification: ${report.problems[0]}. Do not spend against it; follow the recovery steps in docs/budget-ledger.md and ask the user.`);
    } else if (command === 'set-cap') {
      if (options.programCapUsd === null) fail(`set-cap needs --program-cap-usd <dollars>\n\n${USAGE}`, 2);
      print(setProgramCap({ ledgerPath: options.ledgerPath, programCapUsd: options.programCapUsd!, reason: flag('--reason') ?? '' }));
    } else if (command === 'migrate' && argv.includes('--finish')) {
      print(finishMigration(options.ledgerPath));
    } else if (command === 'open' && flag('--runner') && options.budgetUsd !== null) {
      const estimate = flag('--estimate-usd');
      const run = BudgetRun.open({ runner: flag('--runner')!, budgetUsd: options.budgetUsd, estimateUsd: estimate === undefined ? null : Number(estimate), ledgerPath: options.ledgerPath,
        programCapUsd: options.programCapUsd, programCapSource: options.programCapSource });
      console.log(run.runId);
    } else if (command === 'close' && options.runId) {
      const before = ledgerStatus({ ledgerPath: options.ledgerPath, runId: options.runId });
      if (!before.run) fail(`no budget run ${options.runId} in ${before.ledger}`);
      closeRun(before.ledger, options.runId);
      const after = ledgerStatus({ ledgerPath: options.ledgerPath, runId: options.runId }).run!;
      const requests = (connect(before.ledger).db.query('SELECT COUNT(*) AS n FROM entries WHERE run_id = ?').get(options.runId) as { n: number }).n;
      console.log(JSON.stringify({ run_id: options.runId, budget_usd: after.budget_usd, requests, actual_usd: after.committed_usd }));
    } else {
      fail(USAGE, 2);
    }
  } catch (error) {
    fail((error as Error).message);
  } finally {
    closeLedgers();
  }
}
