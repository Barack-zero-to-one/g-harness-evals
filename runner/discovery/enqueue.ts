// The producer side: what the runner, a correction and the nightly reconciliation call once a run's results are on disk. It registers the
// results' revision, stores one pending event and starts the worker in its own process. It never writes to the results directory,
// and notifyTerminal never throws: a discovery fault costs the run one log line, and the nightly reconciliation finds the run again.
//
// HARNESS_DISCOVERY: "on" (the default), "enqueue-only" (events are kept, no worker starts; the rollback switch) or "off".
// HARNESS_DISCOVERY_DIR: the state directory (default $XDG_STATE_HOME or ~/.local/state, then harness-evals/discovery).
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { CONTRACT_VERSION, SUITE, type TriggerEnvelope, type TriggerKind } from './contract.ts';
import { readManifest, readTrials, runContents, runDigests, runKeyOf } from './evidence.ts';
import { DiscoveryStore } from './store.ts';

export const SCOPE = 'org-internal';
export const PRODUCERS = { runner: 'g-harness-evals-runner', corrections: 'g-harness-evals-corrections', reconcile: 'g-harness-evals-reconcile' } as const;
/** How long a pending event may still read its results. Discovery keeps no copy of them and asks for no longer retention. */
const RETENTION_DAYS = 14;
const REPO = resolve(import.meta.dir, '..', '..');
const DISABLED = 'consumer-disabled';

export const discoveryMode = (): 'on' | 'enqueue-only' | 'off' => { const m = process.env.HARNESS_DISCOVERY; return m === 'off' || m === 'enqueue-only' ? m : 'on'; };
export function stateDir(): string {
  const dir = resolve(process.env.HARNESS_DISCOVERY_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'harness-evals', 'discovery'));
  if (dir === REPO || dir.startsWith(REPO + sep)) throw new Error('the discovery state directory is inside the checkout; fix: point HARNESS_DISCOVERY_DIR outside it');
  return dir;
}
export const codeSha = (): string => { const r = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: REPO, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : 'unversioned'; };

/** The persistent half of the rollback switch, for a machine whose nightly job has its own environment. */
export function setConsumer(enabled: boolean, dir = stateDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (enabled) rmSync(join(dir, DISABLED), { force: true }); else writeFileSync(join(dir, DISABLED), '');
}
export const consumerEnabled = (dir: string): boolean => discoveryMode() === 'on' && !existsSync(join(dir, DISABLED));

export interface EnqueueOptions {
  kind: TriggerKind;
  producer: (typeof PRODUCERS)[keyof typeof PRODUCERS];
  /** The results changed on purpose (new trials, a correction), so they are the run's next revision. */
  supersedes?: boolean;
  /** Required for an invalidation. */
  reason?: string;
  store: DiscoveryStore;
  now?: number;
  code?: string;
}
export interface Enqueued { event_id: string; duplicate: boolean; run_id: string; revision: string; evidence_digest: string }

export function enqueueRun(resultsDir: string, o: EnqueueOptions): Enqueued {
  const dir = resolve(resultsDir);
  if (dir === o.store.dir || dir.startsWith(o.store.dir + sep)) throw new Error('discovery output never starts discovery');
  const manifest = readManifest(dir);
  const run_id = manifest ? runKeyOf(dir, manifest.run_id) : o.kind === 'invalidation' ? o.store.runAt(dir) : null;
  if (!run_id) throw new Error('no readable manifest.json in the results directory');
  const digests = runDigests(dir);
  // Results that are gone can still be withdrawn: the registry holds the digests they had.
  const known = o.kind === 'invalidation' ? o.store.latestRevision(SCOPE, SUITE, run_id) : null;
  if (!digests && !known) throw new Error('no trials in the results directory');
  const rev = known ?? o.store.registerRevision({ scope: SCOPE, suite: SUITE, run_id, results_dir: dir, digests: digests!, contents: runContents(dir, manifest!), supersedes: o.supersedes ?? false, code: o.code ?? codeSha() });
  const now = o.now ?? Date.now();
  const envelope: TriggerEnvelope = {
    contract_version: CONTRACT_VERSION, suite: SUITE, scope: SCOPE, run_id, authoritative_revision: rev.revision, trigger_kind: o.kind,
    manifest_digest: rev.manifest_digest, evidence_digest: known ? known.evidence_digest : digests!.evidence, verdict_digest: rev.verdict_digest, producer_id: o.producer,
    enqueued_at_utc: new Date(now).toISOString(), retention_expires_at_utc: new Date(now + RETENTION_DAYS * 86_400_000).toISOString(), is_discovery_output: false,
    ...(o.reason ? { explicit_invalidation_reason: o.reason } : {}),
  };
  return { ...o.store.enqueue(envelope), run_id, revision: rev.revision, evidence_digest: envelope.evidence_digest };
}

/** Start the worker and leave it. It gets the paths it needs and no provider key. */
export function startWorker(dir: string): void {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'XDG_STATE_HOME', 'HARNESS_DISCOVERY', 'HARNESS_DISCOVERY_POLICY', 'HARNESS_DISCOVERY_SKILL']) if (process.env[k]) env[k] = process.env[k]!;
  spawn(process.execPath, ['--no-install', join(import.meta.dir, 'worker.ts'), 'drain', '--autonomous'], { cwd: REPO, env: { ...env, HARNESS_DISCOVERY_DIR: dir }, detached: true, stdio: 'ignore' }).unref();
}

/** Enqueue and start the worker, for a caller whose own work is already done and must not be put at risk. */
export function notifyDiscovery(resultsDir: string, o: Omit<EnqueueOptions, 'store' | 'now'>, log: (line: string) => void): Enqueued | null {
  if (discoveryMode() === 'off') return null;
  try {
    const dir = stateDir();
    const store = new DiscoveryStore(dir);
    let e: Enqueued;
    try { e = enqueueRun(resultsDir, { ...o, store }); } finally { store.close(); }
    const consumer = consumerEnabled(dir);
    if (consumer) startWorker(dir);
    log(`discovery: ${o.kind} of ${e.run_id} ${e.duplicate ? 'already queued' : 'queued'} as ${e.revision}${consumer ? '' : ' (consumer off; the event is kept)'}`);
    return e;
  } catch (err) {
    log(`discovery: not queued (${err instanceof Error ? err.message : String(err)}); the results are unchanged${o.kind === 'invalidation' ? ', and the run is not withdrawn' : ' and scripts/discovery/reconcile-nightly.ts finds the run again'}`);
    return null;
  }
}

/** The runner's hook. finished: every planned trial has a record. stopped: the run ended early (a cap, a provider stop, a fault). A
 *  partial invocation that simply ended (--cells, one task half) is not the end of its run and queues nothing. */
export function notifyTerminal(resultsDir: string, s: { stopped: boolean; new_trials: boolean }, log: (line: string) => void): void {
  let finished = false;
  try { const m = readManifest(resolve(resultsDir)); finished = !!m && new Set(readTrials(resultsDir).map((r) => r.trial_id)).size >= m.trials.length; } catch { /* a torn file: the reconciliation reports it */ }
  if (!finished && !s.stopped) return;
  notifyDiscovery(resultsDir, { kind: finished ? 'durable_completion' : 'early_stop', producer: PRODUCERS.runner, supersedes: s.new_trials }, log);
}
