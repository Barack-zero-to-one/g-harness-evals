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
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors so the original write failure surfaces intact.
    }
    throw err;
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function tryWriteAtomic(filePath: string, content: string): string | null {
  try {
    writeFileAtomic(filePath, content);
    return null;
  } catch (err) {
    return errorMessage(err);
  }
}

function joinErrors(...errors: Array<string | null | undefined>): string | null {
  const parts = errors.filter((e): e is string => typeof e === 'string' && e.length > 0);
  return parts.length ? parts.join('; ') : null;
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
  /** Phase keys belonging to this cell; pass [] for a pre-open cell with no keys (matches 0 lines) or null for an explicit unfiltered snapshot. */
  phaseKeys: readonly string[] | null;
  getEvents: () => readonly unknown[];
  fetchCellState: (taskId: string) => Promise<unknown>;
  errorBeforeFlush: string | null;
}

export interface TerminalArtifactFlushResult {
  cell_id: string;
  events_path: string;
  events_count: number;
  events_sha256: string | null;
  events_error: string | null;
  cell_state_path: string;
  cell_state_captured: boolean;
  cell_state_error: string | null;
  proxy_usage_snapshot_path: string;
  proxy_usage_lines_count: number;
  proxy_usage_malformed_path: string | null;
  proxy_usage_malformed_count: number;
  proxy_usage_error: string | null;
  ledger_snapshot_path: string;
  ledger_verify_ok: boolean;
  ledger_error: string | null;
  manifest_path: string;
  manifest_error: string | null;
  error_before_flush: string | null;
}

/**
 * Unconditionally flushes a cell's terminal artifacts to disk:
 *   - events.jsonl
 *   - cell-state-snapshot.json
 *   - proxy-usage-snapshot.ndjson (+ proxy-usage-malformed.ndjson when damaged lines exist)
 *   - ledger-snapshot.json
 *   - terminal-artifacts-manifest.json
 *
 * Isolates per-artifact collection and write failures so partial evidence is still persisted
 * and reported rather than lost when a cell stops on a budget cap, disk error, or runtime failure.
 */
export async function flushCellTerminalArtifacts(
  opts: TerminalArtifactFlushOptions,
): Promise<TerminalArtifactFlushResult> {
  mkdirSync(opts.cellDir, { recursive: true });

  const eventsPath = join(opts.cellDir, 'events.jsonl');
  let eventsCount = 0;
  let eventsBody = '';
  let eventsError: string | null = null;
  let eventsCaptured = false;
  let eventsSha: string | null = null;
  try {
    const events = opts.getEvents();
    const serialized = events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '');
    eventsBody = serialized;
    eventsCount = events.length;
    eventsCaptured = true;
  } catch (err) {
    eventsError = errorMessage(err);
  }
  if (eventsCaptured) {
    const eventsWriteErr = tryWriteAtomic(eventsPath, eventsBody);
    if (eventsWriteErr) {
      eventsCount = 0;
      eventsSha = null;
      eventsError = joinErrors(eventsError, `write failed: ${eventsWriteErr}`);
    } else {
      eventsSha = createHash('sha256').update(eventsBody, 'utf8').digest('hex');
    }
  }

  const cellStatePath = join(opts.cellDir, 'cell-state-snapshot.json');
  let cellStateCaptured = false;
  let cellStateError: string | null = null;
  if (opts.taskId) {
    let snap: unknown;
    let fetched = false;
    try {
      snap = await opts.fetchCellState(opts.taskId);
      fetched = true;
    } catch (err) {
      cellStateError = errorMessage(err);
    }
    if (fetched) {
      let serialized: string | null = null;
      try {
        serialized =
          JSON.stringify({ captured_at: new Date().toISOString(), task_id: opts.taskId, state: snap }, null, 2) + '\n';
      } catch (err) {
        cellStateError = `serialize failed: ${errorMessage(err)}`;
      }
      if (serialized !== null) {
        const writeErr = tryWriteAtomic(cellStatePath, serialized);
        if (writeErr) {
          cellStateError = `write failed: ${writeErr}`;
        } else {
          cellStateCaptured = true;
        }
      }
    }
    if (!cellStateCaptured && !existsSync(cellStatePath)) {
      const fallbackErr = tryWriteAtomic(
        cellStatePath,
        JSON.stringify({ captured_at: new Date().toISOString(), task_id: opts.taskId, error: cellStateError }, null, 2) + '\n',
      );
      cellStateError = joinErrors(cellStateError, fallbackErr ? `fallback write failed: ${fallbackErr}` : null);
    }
  } else {
    cellStateError = 'task_id was null before cell opened';
    if (!existsSync(cellStatePath)) {
      const fallbackErr = tryWriteAtomic(
        cellStatePath,
        JSON.stringify({ captured_at: new Date().toISOString(), task_id: null, error: cellStateError }, null, 2) + '\n',
      );
      cellStateError = joinErrors(cellStateError, fallbackErr ? `write failed: ${fallbackErr}` : null);
    }
  }

  const proxySnapPath = join(opts.cellDir, 'proxy-usage-snapshot.ndjson');
  const proxyMalformedPath = join(opts.cellDir, 'proxy-usage-malformed.ndjson');
  let proxyUsageLinesCount = 0;
  let proxyUsageMalformedCount = 0;
  let proxyUsageMalformedSavedPath: string | null = null;
  let proxyUsageError: string | null = null;
  let proxyUsageBody = '';
  let usageReadOk = false;
  const malformedRawLines: string[] = [];
  let firstMalformedDetail: string | null = null;
  const keyFilter = opts.phaseKeys === null ? null : new Set(opts.phaseKeys);
  const recordMalformed = (rawLine: string, lineNo: number, detail: string) => {
    malformedRawLines.push(rawLine);
    if (!firstMalformedDetail) {
      firstMalformedDetail = `line ${lineNo}: ${detail}`;
    }
  };
  const usageLogExists = existsSync(opts.usageLogPath);
  if (!usageLogExists) {
    if (existsSync(proxySnapPath)) {
      proxyUsageError = `usage log missing: ${opts.usageLogPath}`;
    } else {
      const preOpenEmpty = opts.phaseKeys !== null && opts.phaseKeys.length === 0;
      if (!preOpenEmpty) {
        proxyUsageError = `usage log missing: ${opts.usageLogPath}`;
      }
      usageReadOk = true;
    }
  } else {
    try {
      const allUsageRaw = readFileSync(opts.usageLogPath, 'utf8');
      const rawLines = allUsageRaw.split('\n');
      const cellUsageLines: string[] = [];
      for (let i = 0; i < rawLines.length; i++) {
        const rawLine = rawLines[i].replace(/\r$/, '');
        if (!rawLine.trim()) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawLine);
        } catch (err) {
          recordMalformed(rawLine, i + 1, errorMessage(err));
          continue;
        }
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          recordMalformed(rawLine, i + 1, 'expected JSON object');
          continue;
        }
        if (keyFilter === null) {
          cellUsageLines.push(rawLine);
        } else {
          const key = (parsed as { key?: unknown }).key;
          if (typeof key !== 'string' || !key.length) {
            recordMalformed(rawLine, i + 1, 'missing or non-string key');
          } else if (keyFilter.has(key)) {
            cellUsageLines.push(rawLine);
          }
        }
      }
      proxyUsageLinesCount = cellUsageLines.length;
      proxyUsageBody = cellUsageLines.join('\n') + (cellUsageLines.length ? '\n' : '');
      usageReadOk = true;
    } catch (err) {
      proxyUsageError = errorMessage(err);
    }
  }
  if (malformedRawLines.length > 0) {
    proxyUsageMalformedCount = malformedRawLines.length;
    const malformedBody = malformedRawLines.join('\n') + '\n';
    const malformedWriteErr = tryWriteAtomic(proxyMalformedPath, malformedBody);
    const parseSummary = `${malformedRawLines.length} malformed usage record(s) (${firstMalformedDetail ?? 'invalid JSON'})`;
    if (malformedWriteErr) {
      proxyUsageError = joinErrors(
        proxyUsageError,
        parseSummary,
        `malformed preservation write failed: ${malformedWriteErr}`,
      );
    } else {
      proxyUsageMalformedSavedPath = proxyMalformedPath;
      proxyUsageError = joinErrors(
        proxyUsageError,
        `${parseSummary}; raw lines preserved in proxy-usage-malformed.ndjson`,
      );
    }
  }
  if (usageReadOk) {
    const proxyWriteErr = tryWriteAtomic(proxySnapPath, proxyUsageBody);
    if (proxyWriteErr) {
      proxyUsageLinesCount = 0;
      proxyUsageError = joinErrors(proxyUsageError, `write failed: ${proxyWriteErr}`);
    }
  }

  const ledgerSnapPath = join(opts.cellDir, 'ledger-snapshot.json');
  let ledgerVerifyOk = false;
  let ledgerError: string | null = null;
  let ledgerWritten = false;
  try {
    const ledgerSt = ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.runId });
    const ledgerVf = verifyLedger(opts.ledgerPath);
    ledgerVerifyOk = ledgerVf.ok;
    if (ledgerSt.state === 'missing' || !existsSync(ledgerSt.ledger)) {
      ledgerError = ledgerVf.problems[0] ?? `ledger missing: ${ledgerSt.ledger}`;
    } else {
      const perKey = Object.fromEntries(
        (opts.phaseKeys ?? []).map((k) => [k, readLedgerKeySpend(ledgerSt.ledger, opts.runId, k)]),
      );
      const serialized =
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
        ) + '\n';
      const writeErr = tryWriteAtomic(ledgerSnapPath, serialized);
      if (writeErr) {
        ledgerError = `write failed: ${writeErr}`;
      } else {
        ledgerWritten = true;
      }
    }
  } catch (err) {
    ledgerError = errorMessage(err);
  }
  if (!ledgerWritten && !existsSync(ledgerSnapPath)) {
    const fallbackErr = tryWriteAtomic(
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
    ledgerError = joinErrors(ledgerError, fallbackErr ? `fallback write failed: ${fallbackErr}` : null);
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
    proxy_usage_malformed_path: proxyUsageMalformedSavedPath,
    proxy_usage_malformed_count: proxyUsageMalformedCount,
    proxy_usage_error: proxyUsageError,
    ledger_snapshot_path: ledgerSnapPath,
    ledger_verify_ok: ledgerVerifyOk,
    ledger_error: ledgerError,
    manifest_path: manifestPath,
    manifest_error: null,
    error_before_flush: opts.errorBeforeFlush,
  };
  const manifestWriteErr = tryWriteAtomic(manifestPath, JSON.stringify(result, null, 2) + '\n');
  if (manifestWriteErr) {
    result.manifest_error = `write failed: ${manifestWriteErr}`;
  }
  return result;
}

function attachFlushMetadata(
  target: unknown,
  flush: TerminalArtifactFlushResult | undefined,
  flushErr: unknown,
): void {
  if (!(target instanceof Error) || !Object.isExtensible(target)) return;
  const annotated = target as Error & {
    terminalFlush?: TerminalArtifactFlushResult;
    terminalFlushError?: unknown;
  };
  if (flush !== undefined && !('terminalFlush' in annotated)) {
    try {
      annotated.terminalFlush = flush;
    } catch {
      // Preserve the original error even if properties are non-writable.
    }
  }
  if (flushErr !== undefined && !('terminalFlushError' in annotated)) {
    try {
      annotated.terminalFlushError = flushErr;
    } catch {
      // Preserve the original error even if properties are non-writable.
    }
  }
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
  let flush: TerminalArtifactFlushResult | undefined;
  try {
    value = await body();
  } catch (err) {
    caught = err;
    hasError = true;
  } finally {
    const errText = hasError ? errorMessage(caught) : null;
    let flushErr: unknown = null;
    let hasFlushErr = false;
    try {
      flush = await flushCellTerminalArtifacts({
        ...flushArgs(),
        errorBeforeFlush: errText,
      });
    } catch (err) {
      flushErr = err;
      hasFlushErr = true;
    }
    if (!hasFlushErr && flush?.manifest_error) {
      const manifestErr = new Error(`terminal artifact manifest flush failed: ${flush.manifest_error}`);
      attachFlushMetadata(manifestErr, flush, undefined);
      flushErr = manifestErr;
      hasFlushErr = true;
    }
    if (hasError) {
      attachFlushMetadata(caught, flush, hasFlushErr ? flushErr : undefined);
    } else if (hasFlushErr) {
      throw flushErr;
    }
  }
  if (hasError) throw caught;
  return { value, flush: flush! };
}
