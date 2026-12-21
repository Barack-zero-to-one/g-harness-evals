import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ledgerStatus, readLedgerKeySpend, verifyLedger } from '../ledger/budget-ledger.ts';
import type { TrialDirs } from '../trial/harness.ts';
import { HARNESS_MEMORY_PATHS } from '../trial/harness-memory.ts';
import { crossingSet, staleStoreFiles, type CrossingPath } from '../trial/return-memory.ts';
import type { PrimaryHarness } from './cells.ts';

function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    renameSync(tmpPath, filePath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Type-safe cold-start wipe check wrapping staleStoreFiles(dirs, crossingSet, seedFiles)
 * together with harness-native memory paths and raw state/ and workspace/ directory checks.
 * Returns an empty array when the cold-start directories are clean.
 */
export function checkColdStartWipe(dirs: TrialDirs, resumeHarness: PrimaryHarness | string): string[] {
  if (!dirs || typeof dirs.state !== 'string' || typeof dirs.workspace !== 'string') {
    throw new Error('checkColdStartWipe requires a valid TrialDirs object with state and workspace paths');
  }
  if (typeof resumeHarness !== 'string' || !resumeHarness.trim()) {
    throw new Error('checkColdStartWipe requires a non-empty resumeHarness name');
  }
  if (!existsSync(dirs.state) || !lstatSync(dirs.state).isDirectory()) {
    throw new Error(`checkColdStartWipe: state directory does not exist: ${dirs.state}`);
  }
  if (!existsSync(dirs.workspace) || !lstatSync(dirs.workspace).isDirectory()) {
    throw new Error(`checkColdStartWipe: workspace directory does not exist: ${dirs.workspace}`);
  }
  const harnessMemory: CrossingPath[] = (HARNESS_MEMORY_PATHS[resumeHarness] ?? []).map((p) => ({
    root: p.dir,
    path: p.path,
  }));
  const auditPaths: CrossingPath[] = [...crossingSet('gbrain', resumeHarness), ...harnessMemory];
  const stale = new Set<string>(staleStoreFiles(dirs, auditPaths, new Set()));
  for (const name of readdirSync(dirs.state).sort()) {
    stale.add(`state/${name}`);
  }
  for (const name of readdirSync(dirs.workspace).sort()) {
    stale.add(`workspace/${name}`);
  }
  return [...stale];
}

export interface TerminalArtifactFlushOptions {
  cellDir: string;
  cellId: string;
  taskId: string | null;
  runId: string;
  ledgerPath: string;
  usageLogPath: string;
  phaseKeys: readonly string[];
  getEvents: () => readonly unknown[];
  fetchCellState: (taskId: string) => Promise<unknown>;
  errorBeforeFlush: string | null;
}

export interface TerminalArtifactFlushResult {
  cell_id: string;
  events_path: string;
  events_count: number;
  events_sha256: string;
  events_error: string | null;
  cell_state_path: string;
  cell_state_captured: boolean;
  cell_state_error: string | null;
  proxy_usage_snapshot_path: string;
  proxy_usage_lines_count: number;
  proxy_usage_error: string | null;
  ledger_snapshot_path: string;
  ledger_verify_ok: boolean;
  ledger_error: string | null;
  manifest_path: string;
  error_before_flush: string | null;
}

/**
 * Unconditionally flushes a cell's terminal artifacts to disk:
 *   - events.jsonl
 *   - cell-state-snapshot.json
 *   - proxy-usage-snapshot.ndjson
 *   - ledger-snapshot.json
 *   - terminal-artifacts-manifest.json
 *
 * Isolates per-artifact collection errors so partial evidence is always persisted
 * and reported rather than lost when a cell stops on a budget cap or runtime error.
 */
export async function flushCellTerminalArtifacts(
  opts: TerminalArtifactFlushOptions,
): Promise<TerminalArtifactFlushResult> {
  mkdirSync(opts.cellDir, { recursive: true });

  const eventsPath = join(opts.cellDir, 'events.jsonl');
  let eventsCount = 0;
  let eventsBody = '';
  let eventsError: string | null = null;
  try {
    const events = opts.getEvents();
    eventsCount = events.length;
    eventsBody = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
  } catch (err) {
    eventsError = errorMessage(err);
  }
  writeFileAtomic(eventsPath, eventsBody);
  const eventsSha = createHash('sha256').update(eventsBody, 'utf8').digest('hex');

  const cellStatePath = join(opts.cellDir, 'cell-state-snapshot.json');
  let cellStateCaptured = false;
  let cellStateError: string | null = null;
  if (opts.taskId) {
    try {
      const snap = await opts.fetchCellState(opts.taskId);
      writeFileAtomic(
        cellStatePath,
        JSON.stringify({ captured_at: new Date().toISOString(), task_id: opts.taskId, state: snap }, null, 2) + '\n',
      );
      cellStateCaptured = true;
    } catch (err) {
      cellStateError = errorMessage(err);
      writeFileAtomic(
        cellStatePath,
        JSON.stringify({ captured_at: new Date().toISOString(), task_id: opts.taskId, error: cellStateError }, null, 2) + '\n',
      );
    }
  } else {
    cellStateError = 'task_id was null before cell opened';
    writeFileAtomic(
      cellStatePath,
      JSON.stringify({ captured_at: new Date().toISOString(), task_id: null, error: cellStateError }, null, 2) + '\n',
    );
  }

  const proxySnapPath = join(opts.cellDir, 'proxy-usage-snapshot.ndjson');
  let proxyUsageLinesCount = 0;
  let proxyUsageError: string | null = null;
  let proxyUsageBody = '';
  try {
    const allUsageRaw = existsSync(opts.usageLogPath) ? readFileSync(opts.usageLogPath, 'utf8') : '';
    const keyFilter = opts.phaseKeys.length ? new Set(opts.phaseKeys) : null;
    const cellUsageLines = allUsageRaw
      .split('\n')
      .filter(Boolean)
      .filter((line) => {
        if (!keyFilter) return true;
        try {
          const parsed = JSON.parse(line) as { key?: string };
          return typeof parsed.key === 'string' && keyFilter.has(parsed.key);
        } catch {
          return false;
        }
      });
    proxyUsageLinesCount = cellUsageLines.length;
    proxyUsageBody = cellUsageLines.join('\n') + (cellUsageLines.length ? '\n' : '');
  } catch (err) {
    proxyUsageError = errorMessage(err);
  }
  writeFileAtomic(proxySnapPath, proxyUsageBody);

  const ledgerSnapPath = join(opts.cellDir, 'ledger-snapshot.json');
  let ledgerVerifyOk = false;
  let ledgerError: string | null = null;
  try {
    const ledgerSt = ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.runId });
    const ledgerVf = verifyLedger(opts.ledgerPath);
    const perKey = Object.fromEntries(
      opts.phaseKeys.map((k) => [k, readLedgerKeySpend(opts.ledgerPath, opts.runId, k)]),
    );
    ledgerVerifyOk = ledgerVf.ok;
    writeFileAtomic(
      ledgerSnapPath,
      JSON.stringify(
        {
          captured_at: new Date().toISOString(),
          run_id: opts.runId,
          verify: ledgerVf,
          status: ledgerSt,
          per_key: perKey,
        },
        null,
        2,
      ) + '\n',
    );
  } catch (err) {
    ledgerError = errorMessage(err);
    writeFileAtomic(
      ledgerSnapPath,
      JSON.stringify(
        {
          captured_at: new Date().toISOString(),
          run_id: opts.runId,
          error: ledgerError,
        },
        null,
        2,
      ) + '\n',
    );
  }

  const manifestPath = join(opts.cellDir, 'terminal-artifacts-manifest.json');
  const result: TerminalArtifactFlushResult = {
    cell_id: opts.cellId,
    events_path: eventsPath,
    events_count: eventsCount,
    events_sha256: eventsSha,
    events_error: eventsError,
    cell_state_path: cellStatePath,
    cell_state_captured: cellStateCaptured,
    cell_state_error: cellStateError,
    proxy_usage_snapshot_path: proxySnapPath,
    proxy_usage_lines_count: proxyUsageLinesCount,
    proxy_usage_error: proxyUsageError,
    ledger_snapshot_path: ledgerSnapPath,
    ledger_verify_ok: ledgerVerifyOk,
    ledger_error: ledgerError,
    manifest_path: manifestPath,
    error_before_flush: opts.errorBeforeFlush,
  };
  writeFileAtomic(manifestPath, JSON.stringify(result, null, 2) + '\n');
  return result;
}

/**
 * Executes a cell body and guarantees flushCellTerminalArtifacts() runs inside finally
 * before any cap_stop or runtime error propagates. Never swallows the original cell error.
 */
export async function runCellWithTerminalFinally<T>(
  body: () => Promise<T>,
  flushArgs: () => Omit<TerminalArtifactFlushOptions, 'errorBeforeFlush'>,
): Promise<{ value: T; flush: TerminalArtifactFlushResult }> {
  let caught: unknown = null;
  let hasError = false;
  let value!: T;
  let flush!: TerminalArtifactFlushResult;
  try {
    value = await body();
  } catch (err) {
    caught = err;
    hasError = true;
  } finally {
    const errText = hasError ? errorMessage(caught) : null;
    try {
      flush = await flushCellTerminalArtifacts({
        ...flushArgs(),
        errorBeforeFlush: errText,
      });
    } catch (flushErr) {
      if (!hasError) {
        throw flushErr;
      }
      if (caught instanceof Error && Object.isExtensible(caught) && !('terminalFlushError' in caught)) {
        try {
          (caught as Error & { terminalFlushError?: unknown }).terminalFlushError = flushErr;
        } catch {
          // Preserve the original cell error even if it is frozen or non-writable.
        }
      }
    }
  }
  if (hasError) throw caught;
  return { value, flush };
}
