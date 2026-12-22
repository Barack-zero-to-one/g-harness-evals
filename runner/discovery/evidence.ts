// Read-only access to one run's results for the discovery adapter: its identity, its digests and its trials as the analyst sees
// them. Nothing here writes, and no caller hands in a path taken from an event: the results directory comes from the local
// registry (store.ts revisions), which only the runner, the correction command and the nightly reconciliation write.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { TrialRecord } from '../contracts.ts';
import { INSTALL_SLICE } from '../trial/install-cell.ts';
import { canonicalJson, sha256 } from './contract.ts';

/** The files that hold a run's measurements. A regraded reading is part of them, so a correction has its own digest. */
const EVIDENCE_FILES = ['trials.jsonl', 'trials.regraded.jsonl', 'not-started.jsonl'];
/** The files that hold a run's grades; discovery never changes one, and the digest is checked again before every commit. Summaries
 *  are written from them later, so a summary that appears after the run is no change of verdict. */
const VERDICT_FILES = ['trials.jsonl', 'trials.regraded.jsonl'];

export interface RunManifest {
  run_id: string;
  prereg_sha256?: string;
  sealed?: unknown;
  cells: Array<Record<string, unknown> & { id: string; harness?: string; model?: string }>;
  trials: Array<{ id: string; cell: string; task?: string }>;
}

export interface RunDigests { manifest: string; evidence: string; verdict: string }

/** What one revision was read from, beyond its digests: the manifest's run id, the recorded trials, and the tool-call logs' content (a
 *  log that was only compressed keeps its digest). logged: the trials that have one. A sealed or private run's trials and logs are not opened for it. */
export interface RunContents { base: string; trials: string[]; traces: string; logged: string[] }

export const isWithheld = (m: RunManifest): boolean => !!m.sealed || m.cells.some((c) => c.private === true);
export const trialKey = (id: unknown): string => sha256(String(id)).slice(0, 16);

const digestOf = (dir: string, files: string[]) => sha256(canonicalJson(files.filter((f) => existsSync(join(dir, f))).map((f) => [f, sha256(readFileSync(join(dir, f)))])));

export function runDigests(resultsDir: string): RunDigests | null {
  if (!existsSync(join(resultsDir, 'manifest.json')) || !EVIDENCE_FILES.some((f) => existsSync(join(resultsDir, f)))) return null;
  return { manifest: sha256(readFileSync(join(resultsDir, 'manifest.json'))), evidence: digestOf(resultsDir, EVIDENCE_FILES), verdict: digestOf(resultsDir, VERDICT_FILES) };
}

export function readManifest(resultsDir: string): RunManifest | null {
  try {
    const m = JSON.parse(readFileSync(join(resultsDir, 'manifest.json'), 'utf8')) as RunManifest;
    return typeof m.run_id === 'string' && Array.isArray(m.cells) && Array.isArray(m.trials) ? m : null;
  } catch { return null; }
}

export const readTrials = (resultsDir: string): TrialRecord[] => {
  const file = join(resultsDir, 'trials.jsonl');
  return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord) : [];
};

/** The id discovery keeps a results directory under: the manifest's run id, plus the part of the path below results/ that
 *  tells a shard or a second reading from the run itself (shards of one run share its manifest); outside results/, plus its folder. */
export function runKeyOf(resultsDir: string, runId: string): string {
  const parts = resolve(resultsDir).split(sep);
  const at = parts.findLastIndex((p) => p === 'results' || p.startsWith('results-'));
  const below = parts.slice(at < 0 ? -1 : at).filter((p) => p !== 'results' && p !== 'merged' && p !== runId);
  return [runId, ...below].join(':').replace(/[^A-Za-z0-9._:-]+/g, '-').slice(0, 128);
}

/** One trial as the analyst sees it: no grade, no predicate, no task name, no reply, no error text. */
export interface BlindTrial {
  key: string;
  arm: string;
  task: string;
  completed: boolean;
  turns: { planned: number; run: number; failed: number } | null;
  usage: { requests: number; failures: number; input_tokens: number; cached_tokens: number | null } | null;
  /** The world's event log, one opaque key per call; null when the log is not beside the results. */
  calls: Array<{ key: string; read: boolean }> | null;
  runner_code: string | null;
}

export interface BlindArm { id: string; harness: string; model: string; settings: Record<string, string> }
export interface BlindRun { planned: number; trials: BlindTrial[]; arms: BlindArm[]; stopped: boolean }

/** A name from a results file as it may appear in a finding: a plain token, or a digest of anything else. */
export const safeToken = (v: unknown): string => (typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(v) && !v.includes('..') ? v : `unlisted-${sha256(String(v)).slice(0, 8)}`);

/** Cell fields that schedule or price a cell rather than change what the agent is given. */
const NOT_SETTINGS = new Set(['id', 'harness', 'model', 'repetitions', 'ceiling', 'tasks', 'stage', 'priority', 'attempts', 'split', 'slice', 'task_set']);

function readLog(dir: string): string | null {
  const plain = join(dir, 'events.jsonl');
  return existsSync(plain) ? readFileSync(plain, 'utf8') : existsSync(`${plain}.gz`) ? gunzipSync(readFileSync(`${plain}.gz`)).toString('utf8') : null;
}

function readCalls(dir: string): BlindTrial['calls'] {
  const body = readLog(dir);
  if (body === null) return null;
  return body.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { tool?: string; args_digest?: string; kind?: string; outcome?: string; via?: string })
    .filter((e) => (e.via === 'mcp' || e.via === 'gbrain') && (e.kind === 'read' || e.kind === 'write'))
    .map((e) => ({ key: sha256(`${e.tool}|${e.args_digest}|${e.outcome}`).slice(0, 16), read: e.kind === 'read' }));
}

const trialDir = (resultsDir: string, id: string) => join(resultsDir, 'trials', ...id.split('/').slice(1).map((p) => p.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^\.+$/, '-')));

export function runContents(resultsDir: string, manifest: RunManifest): RunContents {
  if (isWithheld(manifest)) return { base: manifest.run_id, trials: [], traces: 'withheld', logged: [] };
  const ids = [...new Set(readTrials(resultsDir).map((r) => String(r.trial_id)))].sort();
  const logs = ids.flatMap((id) => { const log = readLog(trialDir(resultsDir, id)); return log === null ? [] : [[id, sha256(log)]]; });
  return { base: manifest.run_id, trials: ids.map(trialKey), traces: sha256(canonicalJson(logs)), logged: logs.map(([id]) => trialKey(id)) };
}

export function blindRun(resultsDir: string, manifest: RunManifest, traces: boolean): BlindRun {
  const records = readTrials(resultsDir);
  // An install trial's planned turns are the most it may take (runner/trial/install.ts), so ending below them is no lost turn.
  const upTo = new Set(manifest.cells.filter((c) => c.slice === INSTALL_SLICE).map((c) => c.id));
  const trials = records.map((r): BlindTrial => {
    const u = r.usage as (TrialRecord['usage'] & { upstream?: { statuses?: Record<string, number> } }) | null | undefined;
    const bad = u ? Object.entries(u.upstream?.statuses ?? {}).reduce((n, [s, c]) => n + (/^2/.test(s) ? 0 : c), 0) : 0;
    const exits = r.turns?.exits ?? [];
    return {
      key: trialKey(r.trial_id),
      arm: r.cell,
      task: sha256(String(r.task)).slice(0, 16),
      completed: r.termination === 'completed',
      turns: r.turns ? { planned: upTo.has(r.cell) ? r.turns.run : r.turns.planned, run: r.turns.run, failed: exits.filter((x) => x !== 0).length } : null,
      usage: u && Number.isFinite(u.requests) ? { requests: u.requests, failures: Math.max(u.failed ?? 0, bad), input_tokens: u.input_tokens ?? 0, cached_tokens: typeof u.cached_tokens === 'number' ? u.cached_tokens : null } : null,
      calls: traces ? readCalls(trialDir(resultsDir, String(r.trial_id))) : null,
      runner_code: typeof r.error === 'string' ? /^HE-[A-Z0-9]+-\d{3}/.exec(r.error)?.[0] ?? null : null,
    };
  });
  const ran = new Set(trials.map((t) => t.arm));
  const arms = manifest.cells.filter((c) => ran.has(c.id)).map((c): BlindArm => ({
    id: c.id, harness: safeToken(c.harness), model: safeToken(c.model),
    settings: Object.fromEntries(Object.entries(c).filter(([k]) => !NOT_SETTINGS.has(k)).map(([k, v]) => [safeToken(k), sha256(canonicalJson(v)).slice(0, 12)])),
  }));
  return { planned: manifest.trials.length, trials, arms, stopped: trials.length < manifest.trials.length || records.some((r) => r.cap_stop === true) };
}
