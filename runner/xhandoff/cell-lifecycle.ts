import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { MemoryMode } from '../contracts.ts';
import { readLedgerSnapshot } from '../ledger/budget-ledger.ts';
import type { TrialDirs } from '../trial/harness.ts';
import { HARNESS_MEMORY_PATHS } from '../trial/harness-memory.ts';
import { CROSSING_LIMITS, crossingSet, staleStoreFiles, type CrossingPath } from '../trial/return-memory.ts';
import type { PrimaryHarness } from './cells.ts';

const DEFAULT_FETCH_CELL_STATE_TIMEOUT_MS = 15_000;
const DEFAULT_WIPE_MEMORY_MODES: readonly MemoryMode[] = ['gbrain', 'gstack-installed', 'gstack-triggered', 'notes'];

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
  if (err instanceof Error) {
    try {
      if (typeof err.message === 'string' && err.message.length > 0) return err.message;
      if (typeof err.name === 'string' && err.name.length > 0) return err.name;
    } catch {
      return 'Error';
    }
    return 'Error';
  }
  try {
    const text = String(err);
    return text.length > 0 ? text : 'unknown error';
  } catch {
    return 'unserializable error';
  }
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

function hasExistingFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function hasNonEmptyFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

function computeSeedAncestorDirs(seedFiles: ReadonlySet<string>): Set<string> {
  const dirs = new Set<string>();
  for (const rel of seedFiles) {
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join('/'));
    }
  }
  return dirs;
}

async function awaitWithTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  promise.catch(() => {});
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export interface ColdStartWipeOptions {
  /** Workspace-relative file paths intentionally seeded for the task (e.g. from tarFiles(repoTar)) that must not be flagged as stale. */
  seedFiles?: ReadonlySet<string>;
  /** Memory modes whose crossing stores should be audited (defaults to ['gbrain', 'gstack', 'notes']). */
  memoryModes?: readonly MemoryMode[];
}

function walkWorkspaceUnseeded(
  workspaceDir: string,
  rel: string,
  seedFiles: ReadonlySet<string>,
  seedAncestorDirs: ReadonlySet<string>,
  stale: Set<string>,
  counter: { entries: number },
  depth: number,
): void {
  if (counter.entries > CROSSING_LIMITS.files) return;
  const full = rel ? join(workspaceDir, rel) : workspaceDir;
  const names = readdirSync(full).sort();
  for (const name of names) {
    if (++counter.entries > CROSSING_LIMITS.files) {
      stale.add(rel ? `workspace/${rel}/` : 'workspace/');
      return;
    }
    const childRel = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(workspaceDir, childRel));
    if (st.isDirectory()) {
      if (seedFiles.has(childRel)) {
        stale.add(`workspace/${childRel}/`);
        continue;
      }
      if (depth >= CROSSING_LIMITS.depth) {
        stale.add(`workspace/${childRel}/`);
        continue;
      }
      const childNames = readdirSync(join(workspaceDir, childRel));
      if (childNames.length === 0) {
        if (!seedAncestorDirs.has(childRel)) {
          stale.add(`workspace/${childRel}/`);
        }
        continue;
      }
      walkWorkspaceUnseeded(workspaceDir, childRel, seedFiles, seedAncestorDirs, stale, counter, depth + 1);
    } else if (!st.isFile() || !seedFiles.has(childRel)) {
      stale.add(`workspace/${childRel}`);
    }
  }
}

/**
 * Type-safe cold-start wipe check wrapping staleStoreFiles(dirs, crossingSet, seedFiles)
 * together with harness-native memory paths, raw state/ checks, and unseeded workspace/ checks.
 * Seeded regular workspace files named in opts.seedFiles pass cleanly; symlinks/non-files at
 * seeded paths, unseeded empty directories, and directories shadowing seeded files are flagged.
 */
export function checkColdStartWipe(
  dirs: TrialDirs,
  resumeHarness: PrimaryHarness | string,
  opts: ColdStartWipeOptions = {},
): string[] {
  if (
    !dirs ||
    typeof dirs.state !== 'string' ||
    !dirs.state.trim() ||
    typeof dirs.workspace !== 'string' ||
    !dirs.workspace.trim()
  ) {
    throw new Error('checkColdStartWipe requires a valid TrialDirs object with non-empty state and workspace paths');
  }
  if (typeof resumeHarness !== 'string' || !resumeHarness.trim()) {
    throw new Error('checkColdStartWipe requires a non-empty resumeHarness name');
  }
  const stateDir = resolve(dirs.state);
  const workspaceDir = resolve(dirs.workspace);
  if (!existsSync(stateDir) || !lstatSync(stateDir).isDirectory()) {
    throw new Error(`checkColdStartWipe: state directory does not exist: ${dirs.state}`);
  }
  if (!existsSync(workspaceDir) || !lstatSync(workspaceDir).isDirectory()) {
    throw new Error(`checkColdStartWipe: workspace directory does not exist: ${dirs.workspace}`);
  }
  const normalizedDirs: TrialDirs = { ...dirs, state: stateDir, workspace: workspaceDir };
  const seedFiles = opts.seedFiles ?? new Set<string>();
  const memoryModes = opts.memoryModes ?? DEFAULT_WIPE_MEMORY_MODES;
  const harnessMemory: CrossingPath[] = Object.hasOwn(HARNESS_MEMORY_PATHS, resumeHarness)
    ? HARNESS_MEMORY_PATHS[resumeHarness]!.map((p) => ({ root: p.dir, path: p.path }))
    : [];
  const auditPaths: CrossingPath[] = [];
  const seenAudit = new Set<string>();
  for (const mode of memoryModes) {
    for (const entry of crossingSet(mode, resumeHarness)) {
      const key = `${entry.root}:${entry.path}`;
      if (!seenAudit.has(key)) {
        seenAudit.add(key);
        auditPaths.push(entry);
      }
    }
  }
  for (const entry of harnessMemory) {
    const key = `${entry.root}:${entry.path}`;
    if (!seenAudit.has(key)) {
      seenAudit.add(key);
      auditPaths.push(entry);
    }
  }
  const stale = new Set<string>(staleStoreFiles(normalizedDirs, auditPaths, seedFiles));
  for (const name of readdirSync(stateDir).sort()) {
    stale.add(`state/${name}`);
  }
  const seedAncestorDirs = computeSeedAncestorDirs(seedFiles);
  walkWorkspaceUnseeded(workspaceDir, '', seedFiles, seedAncestorDirs, stale, { entries: 0 }, 0);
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
  /** Upper bound in milliseconds for awaiting fetchCellState (defaults to 15,000 ms). */
  fetchCellStateTimeoutMs?: number;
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
 *   - proxy-usage-snapshot.ndjson (+ proxy-usage-malformed.ndjson when damaged lines exist)
 *   - ledger-snapshot.json
 *   - cell-state-snapshot.json (bounded by fetchCellStateTimeoutMs)
 *   - terminal-artifacts-manifest.json
 *
 * Local synchronous artifacts flush before awaiting remote fetchCellState() so a hung world
 * server cannot block spend/event evidence from reaching disk. Per-artifact failures are
 * isolated and reported without clobbering pre-existing snapshots.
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
    if (eventsWriteErr !== null) {
      eventsCount = 0;
      eventsSha = null;
      eventsError = joinErrors(eventsError, `write failed: ${eventsWriteErr}`);
    } else {
      eventsSha = createHash('sha256').update(eventsBody, 'utf8').digest('hex');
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
    if (hasNonEmptyFile(proxySnapPath)) {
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
      const preservePriorSnapshot = malformedRawLines.length > 0 && hasNonEmptyFile(proxySnapPath);
      proxyUsageLinesCount = preservePriorSnapshot ? 0 : cellUsageLines.length;
      proxyUsageBody = cellUsageLines.join('\n') + (cellUsageLines.length ? '\n' : '');
      usageReadOk = !preservePriorSnapshot;
      if (preservePriorSnapshot) {
        proxyUsageError = joinErrors(proxyUsageError, 'existing proxy-usage-snapshot.ndjson preserved');
      }
    } catch (err) {
      proxyUsageError = errorMessage(err);
    }
  }
  if (malformedRawLines.length > 0) {
    proxyUsageMalformedCount = malformedRawLines.length;
    const malformedBody = malformedRawLines.join('\n') + '\n';
    const malformedWriteErr = tryWriteAtomic(proxyMalformedPath, malformedBody);
    const parseSummary = `${malformedRawLines.length} malformed usage record(s) (${firstMalformedDetail ?? 'invalid JSON'})`;
    if (malformedWriteErr !== null) {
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
    if (proxyWriteErr !== null) {
      proxyUsageLinesCount = 0;
      proxyUsageError = joinErrors(proxyUsageError, `write failed: ${proxyWriteErr}`);
    }
  }

  const ledgerSnapPath = join(opts.cellDir, 'ledger-snapshot.json');
  let ledgerVerifyOk = false;
  let ledgerError: string | null = null;
  let ledgerWritten = false;
  let lastLedgerVerify: ReturnType<typeof readLedgerSnapshot>['verify'] | null = null;
  try {
    const snap = readLedgerSnapshot({
      ledgerPath: opts.ledgerPath,
      runId: opts.runId,
      keys: opts.phaseKeys ?? [],
    });
    const ledgerVf = snap.verify;
    const ledgerSt = snap.status;
    lastLedgerVerify = ledgerVf;
    if (ledgerSt?.state === 'missing' || !existsSync(snap.ledger)) {
      ledgerError = ledgerVf.problems[0] ?? `ledger missing: ${snap.ledger}`;
    } else if (ledgerSt === null) {
      ledgerError = joinErrors(
        ledgerError,
        ledgerVf.problems.length ? ledgerVf.problems.join('; ') : 'ledger verification failed',
      );
    } else {
      let conflictHint: string | null = null;
      if (ledgerSt.state === 'conflict') {
        conflictHint = ledgerSt.hints[0] ?? `ledger conflict: legacy ledger present alongside ${ledgerSt.ledger}`;
        ledgerError = joinErrors(ledgerError, conflictHint);
      }
      if (!ledgerVf.ok) {
        const extraProblems = conflictHint
          ? ledgerVf.problems.filter((p) => p !== conflictHint)
          : ledgerVf.problems;
        if (extraProblems.length > 0 || !conflictHint) {
          ledgerError = joinErrors(
            ledgerError,
            extraProblems.length ? extraProblems.join('; ') : 'ledger verification failed',
          );
        }
      }
      const serialized =
        JSON.stringify(
          {
            captured_at: new Date().toISOString(),
            run_id: opts.runId,
            verify: ledgerVf,
            status: ledgerSt,
            per_key: snap.per_key,
          },
          null,
          2,
        ) + '\n';
      const writeErr = tryWriteAtomic(ledgerSnapPath, serialized);
      if (writeErr !== null) {
        ledgerVerifyOk = false;
        ledgerError = joinErrors(ledgerError, `write failed: ${writeErr}`);
      } else {
        ledgerWritten = true;
        ledgerVerifyOk = ledgerVf.ok && ledgerSt.state !== 'conflict';
      }
    }
  } catch (err) {
    ledgerVerifyOk = false;
    ledgerError = joinErrors(ledgerError, errorMessage(err));
  }
  if (!ledgerWritten && !existsSync(ledgerSnapPath)) {
    const fallbackErr = tryWriteAtomic(
      ledgerSnapPath,
      JSON.stringify(
        {
          captured_at: new Date().toISOString(),
          run_id: opts.runId,
          ...(lastLedgerVerify ? { verify: lastLedgerVerify } : {}),
          error: ledgerError,
        },
        null,
        2,
      ) + '\n',
    );
    ledgerError = joinErrors(ledgerError, fallbackErr !== null ? `fallback write failed: ${fallbackErr}` : null);
  }

  const cellStatePath = join(opts.cellDir, 'cell-state-snapshot.json');
  let cellStateCaptured = false;
  let cellStateError: string | null = null;
  if (opts.taskId) {
    const fetchTimeoutMs = opts.fetchCellStateTimeoutMs ?? DEFAULT_FETCH_CELL_STATE_TIMEOUT_MS;
    let snap: unknown;
    let fetched = false;
    if (!Number.isFinite(fetchTimeoutMs) || fetchTimeoutMs <= 0) {
      cellStateError = `invalid fetchCellStateTimeoutMs: ${String(fetchTimeoutMs)}`;
    } else {
      try {
        snap = await awaitWithTimeout(
          Promise.resolve().then(() => opts.fetchCellState(opts.taskId!)),
          fetchTimeoutMs,
          'fetchCellState',
        );
        fetched = true;
      } catch (err) {
        cellStateError = errorMessage(err);
      }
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
        if (writeErr !== null) {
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
      cellStateError = joinErrors(cellStateError, fallbackErr !== null ? `fallback write failed: ${fallbackErr}` : null);
    }
  } else {
    cellStateError = 'task_id was null before cell opened';
    if (!existsSync(cellStatePath)) {
      const fallbackErr = tryWriteAtomic(
        cellStatePath,
        JSON.stringify({ captured_at: new Date().toISOString(), task_id: null, error: cellStateError }, null, 2) + '\n',
      );
      cellStateError = joinErrors(cellStateError, fallbackErr !== null ? `write failed: ${fallbackErr}` : null);
    }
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
  if (manifestWriteErr !== null) {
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
