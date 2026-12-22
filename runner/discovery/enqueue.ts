// The producer side: what the runner, a correction and the nightly reconciliation call once a run's results are on disk. It registers the
// results' revision, stores one pending event and starts the worker in its own process. It never writes to the results directory,
// and notifyTerminal never throws: a discovery fault costs the run one log line, and the nightly reconciliation finds the run again.
//
// HARNESS_DISCOVERY: "on" (the default), "enqueue-only" (events are kept, no worker starts; the rollback switch) or "off".
// HARNESS_DISCOVERY_DIR: the live private state directory on local disk (default $XDG_STATE_HOME or ~/.local/state/harness-evals/discovery; never inside the checkout or on a synced drive).
// With the default directory and a mounted project drive, each run also saves a lasting snapshot there (snapshot.ts), and
// each withdrawal or correction a record the nightly job reads (changes.ts).
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, renameSync, rmSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { recordChange } from './changes.ts';
import { CONTRACT_VERSION, SUITE, type TriggerEnvelope, type TriggerKind } from './contract.ts';
import { readManifest, readTrials, runContents, runDigests, runKeyOf } from './evidence.ts';
import { machineSnapshot, publishSnapshot } from './snapshot.ts';
import { DiscoveryStore, type Revision } from './store.ts';

export const SCOPE = 'org-internal';
export const PRODUCERS = { runner: 'g-harness-evals-runner', corrections: 'g-harness-evals-corrections', reconcile: 'g-harness-evals-reconcile' } as const;
/** How long a pending event may still read its results. Discovery keeps no copy of them and asks for no longer retention. */
const RETENTION_DAYS = 14;
export const retentionFrom = (now: number): string => new Date(now + RETENTION_DAYS * 86_400_000).toISOString();
const REPO = resolve(import.meta.dir, '..', '..');
const DISABLED = 'consumer-disabled';

const isInside = (child: string, parent: string): boolean => child === parent || child.startsWith(parent + sep);

/** Resolve symlinks on the deepest existing ancestor so a symlink cannot hide a path inside the checkout or scratch. */
export function realOrResolved(target: string): string {
  const abs = resolve(target);
  const tail: string[] = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
  return join(realpathSync(cur), ...tail);
}

/** Whether a path sits inside ephemeral scratch (/tmp, os.tmpdir(), or ~/.capy/work) that is lost when a run machine is replaced. */
export function isEphemeralPath(target: string, home = homedir()): boolean {
  const roots = [tmpdir(), '/tmp', '/var/tmp', join(home, '.capy', 'work')].map(realOrResolved);
  const real = realOrResolved(target);
  return roots.some((r) => isInside(real, r));
}

/** Refuse paths inside the repository checkout (including through symlinks) and refuse overwriting a symlink directly. */
export function assertPrivateTarget(target: string, kind: 'directory' | 'file', repo = REPO): string {
  const abs = resolve(target);
  const realRepo = realOrResolved(repo);
  if (isInside(abs, resolve(repo)) || isInside(realOrResolved(abs), realRepo)) {
    throw new Error(`the discovery ${kind} is inside the checkout; fix: point HARNESS_DISCOVERY_DIR outside it`);
  }
  try {
    if (lstatSync(abs).isSymbolicLink()) throw new Error(`the discovery ${kind} must not be a symbolic link`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  return abs;
}

/** Write a private file atomically (0700 on newly created parent, 0600 file, fsync + rename), refusing symlinks and paths inside the checkout. */
export function writePrivateAtomic(filePath: string, content: string | Uint8Array, repo = REPO): string {
  const abs = assertPrivateTarget(filePath, 'file', repo);
  const parent = assertPrivateTarget(dirname(abs), 'directory', repo);
  const parentExisted = existsSync(parent);
  if (!parentExisted) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
  }
  const tmp = join(parent, `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, 'wx', 0o600);
  let closed = false;
  try {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    for (let off = 0; off < buf.length;) {
      const n = writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) throw new Error('short write while saving private discovery file');
      off += n;
    }
    fsyncSync(fd);
    closeSync(fd);
    closed = true;
    chmodSync(tmp, 0o600);
    renameSync(tmp, abs);
    chmodSync(abs, 0o600);
  } catch (err) {
    if (!closed) { try { closeSync(fd); } catch { /* ignore */ } }
    rmSync(tmp, { force: true });
    throw err;
  }
  return abs;
}

export function mountedProjectDrive(home: string): string | null {
  const drives = join(home, '.capy', 'drive');
  if (!existsSync(drives) || lstatSync(drives).isSymbolicLink()) return null;
  for (const name of readdirSync(drives).sort()) {
    if (!/^project-(?!user-)/.test(name)) continue;
    const candidate = join(drives, name);
    try {
      const st = lstatSync(candidate);
      if (st.isDirectory() && !st.isSymbolicLink()) return candidate;
    } catch { /* skip unreadable entry */ }
  }
  return null;
}

export const discoveryMode = (): 'on' | 'enqueue-only' | 'off' => { const m = process.env.HARNESS_DISCOVERY; return m === 'off' || m === 'enqueue-only' ? m : 'on'; };

export function stateDir(env: NodeJS.ProcessEnv = process.env, home = homedir(), repo = REPO): string {
  const explicit = env.HARNESS_DISCOVERY_DIR?.trim();
  const abs = assertPrivateTarget(explicit || join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'harness-evals', 'discovery'), 'directory', repo);
  if (isInside(realOrResolved(abs), realOrResolved(join(home, '.capy', 'drive')))) {
    throw new Error('the live discovery database cannot sit on a synced drive, where two machines can overwrite each other; fix: point HARNESS_DISCOVERY_DIR at local disk');
  }
  if (!explicit && isEphemeralPath(abs, home)) {
    throw new Error('the default discovery state directory is in ephemeral scratch; fix: set HARNESS_DISCOVERY_DIR to a lasting private directory outside the checkout and scratch');
  }
  return abs;
}
export const codeSha = (): string => { const r = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: REPO, encoding: 'utf8' }); return r.status === 0 ? r.stdout.trim() : 'unversioned'; };

/** The persistent half of the rollback switch, for a machine whose nightly job has its own environment. */
export function setConsumer(enabled: boolean, dir = stateDir(), shared: string | null = null): void {
  const abs = assertPrivateTarget(dir, 'directory');
  mkdirSync(abs, { recursive: true, mode: 0o700 });
  chmodSync(abs, 0o700);
  for (const d of shared ? [abs, shared] : [abs]) {
    const marker = assertPrivateTarget(join(d, DISABLED), 'file');
    if (enabled) rmSync(marker, { force: true }); else writePrivateAtomic(marker, '');
  }
}
/** The project drive's discovery folder, whose switch, change records and snapshots every machine shares; null with an explicit state directory or no drive. */
export function sharedDir(env: NodeJS.ProcessEnv = process.env, home = homedir()): string | null {
  if (env.HARNESS_DISCOVERY_SNAPSHOT) return dirname(dirname(env.HARNESS_DISCOVERY_SNAPSHOT));
  const drive = env.HARNESS_DISCOVERY_DIR?.trim() ? null : mountedProjectDrive(home);
  return drive ? join(drive, 'discovery') : null;
}
export const consumerEnabled = (dir: string, shared = sharedDir()): boolean => discoveryMode() === 'on' && ![dir, shared].some((d) => d !== null && existsSync(join(d, DISABLED)));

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
/** saved: whether the project drive holds the event: the change record for a withdrawal or correction, which is how the nightly job learns of it, and the
 *  lasting snapshot for anything else. null when there is no drive to save to. */
export interface Enqueued { event_id: string; duplicate: boolean; run_id: string; revision: string; evidence_digest: string; saved?: boolean | null }

function envelopeOf(rev: Revision, evidence: string, o: Pick<EnqueueOptions, 'kind' | 'producer' | 'reason' | 'now'>): TriggerEnvelope {
  const now = o.now ?? Date.now();
  return {
    contract_version: CONTRACT_VERSION, suite: rev.suite, scope: rev.scope, run_id: rev.run_id, authoritative_revision: rev.revision, trigger_kind: o.kind,
    manifest_digest: rev.manifest_digest, evidence_digest: evidence, verdict_digest: rev.verdict_digest, producer_id: o.producer,
    enqueued_at_utc: new Date(now).toISOString(), retention_expires_at_utc: retentionFrom(now), is_discovery_output: false,
    ...(o.reason ? { explicit_invalidation_reason: o.reason } : {}),
  };
}
/** Withdraw a revision from this store because a change record says it no longer counts. */
export function withdrawRevision(store: DiscoveryStore, rev: Revision, reason: string, now?: number): void {
  store.enqueue(envelopeOf(rev, rev.evidence_digest, { kind: 'invalidation', producer: PRODUCERS.corrections, reason, now }));
}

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
  const envelope = envelopeOf(rev, known ? known.evidence_digest : digests!.evidence, o);
  return { ...o.store.enqueue(envelope), run_id, revision: rev.revision, evidence_digest: envelope.evidence_digest };
}

/** The trials in a directory now, which can be more than the registry last saw there. */
function trialsAt(dir: string): string[] {
  try { const m = readManifest(resolve(dir)); return m ? runContents(resolve(dir), m).trials : []; } catch { return []; }
}

/** Start the worker and leave it. It gets the paths it needs and no provider key. */
export function startWorker(dir: string, snapshot: string | null = null): void {
  const env: Record<string, string> = {};
  for (const k of ['PATH', 'HOME', 'XDG_STATE_HOME', 'HARNESS_DISCOVERY', 'HARNESS_DISCOVERY_POLICY', 'HARNESS_DISCOVERY_SKILL']) if (process.env[k]) env[k] = process.env[k]!;
  const child = spawn(process.execPath, ['--no-install', join(import.meta.dir, 'worker.ts'), 'drain', '--autonomous'], { cwd: REPO, env: { ...env, HARNESS_DISCOVERY_DIR: dir, ...(snapshot ? { HARNESS_DISCOVERY_SNAPSHOT: snapshot } : {}) }, detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

/** Enqueue and start the worker, for a caller whose own work is already done and must not be put at risk. */
export function notifyDiscovery(resultsDir: string, o: Omit<EnqueueOptions, 'store' | 'now'>, log: (line: string) => void): Enqueued | null {
  if (discoveryMode() === 'off') return null;
  try {
    const dir = stateDir();
    const store = new DiscoveryStore(dir);
    let e: Enqueued, snapshot: string | null = null, saved: boolean | null = null;
    try {
      e = enqueueRun(resultsDir, { ...o, store });
      const rev = store.latestRevision(SCOPE, SUITE, e.run_id)!, shared = sharedDir();
      const told = o.kind === 'invalidation' || o.kind === 'correction', travels = told || (!!o.supersedes && rev.seq > 1);
      if (travels && shared) try {
        recordChange(join(shared, 'changes'), rev, { kind: o.kind === 'invalidation' ? 'withdrawn' : 'current', producer: o.producer, reason: o.reason, trials: o.kind === 'invalidation' ? trialsAt(resultsDir) : [] });
        saved = true;
      } catch (err) { saved = false; log(`discovery: the change record was not saved (${err instanceof Error ? err.message : String(err)})`); }
      if (!process.env.HARNESS_DISCOVERY_DIR?.trim()) try {
        snapshot = machineSnapshot(dir);
        if (snapshot) { publishSnapshot(store, snapshot); saved ??= true; }
      } catch (err) { saved ??= false; log(`discovery: the lasting snapshot was not saved (${err instanceof Error ? err.message : String(err)}); the event is kept on this machine`); }
    } finally { store.close(); }
    const consumer = consumerEnabled(dir);
    if (consumer) startWorker(dir, snapshot);
    log(`discovery: ${o.kind} of ${e.run_id} ${e.duplicate ? 'already queued' : 'queued'} as ${e.revision}${consumer ? '' : ' (consumer off; the event is kept)'}`);
    if (saved !== true && (o.kind === 'invalidation' || o.kind === 'correction')) log(`discovery: the nightly job does not know of this ${o.kind}, because no record of it is on a project drive`);
    return { ...e, saved };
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
