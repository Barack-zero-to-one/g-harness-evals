// The lasting copy of the discovery state. SQLite's lock holds between processes on one machine only, and a synced drive settles two
// machines' writes to one file by keeping one of them, so the live database stays on local disk and the drive gets whole-file snapshots:
// one file per machine for ordinary runs, one for the nightly job. A snapshot is replaced in one rename, never written in place.
import { Database } from 'bun:sqlite';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimKeyOf, sha256, type TriggerEnvelope } from './contract.ts';
import { assertPrivateTarget, mountedProjectDrive, withdrawRevision, writePrivateAtomic } from './enqueue.ts';
import type { Policy } from './policy.ts';
import { DiscoveryStore, type Revision } from './store.ts';

const digestOf = (file: string): string | null => (existsSync(file) ? sha256(readFileSync(file)) : null);

/** Where this machine's runs keep their lasting copy, or null with no project drive. The name is random and stays with the local state. */
export function machineSnapshot(dir: string, home = homedir()): string | null {
  const drive = mountedProjectDrive(home);
  if (!drive) return null;
  const idFile = join(dir, 'machine-id');
  if (!existsSync(idFile)) writePrivateAtomic(idFile, randomBytes(8).toString('hex'));
  const id = readFileSync(idFile, 'utf8').trim();
  if (!/^[0-9a-f]{16}$/.test(id)) throw new Error('the machine-id file in the discovery state directory is damaged');
  return join(drive, 'discovery', 'machines', `${id}.sqlite`);
}

/** Save the committed state. It runs under the write lock, so an older copy never replaces a newer one from this machine. */
export function publishSnapshot(store: DiscoveryStore, file: string): void {
  store.exclusive(() => writePrivateAtomic(file, store.db.serialize()));
}

export interface WorkingCopy { store: DiscoveryStore; publish: () => void; close: () => void }

/** A local working copy of a snapshot, for a job that may run on a different machine each time. publish refuses when the snapshot changed since it was read. */
export function openSnapshot(target: string): WorkingCopy {
  const file = assertPrivateTarget(target, 'file'), dir = mkdtempSync(join(tmpdir(), 'he-discovery-work-'));
  let store: DiscoveryStore | null = null;
  const close = () => { store?.close(); rmSync(dir, { recursive: true, force: true }); };
  try {
    const local = join(dir, 'discovery.sqlite');
    if (existsSync(file)) copyFileSync(file, local);
    const read = digestOf(local);
    store = new DiscoveryStore(dir);
    if ((store.db.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw new Error('the discovery snapshot is damaged; it was left as it is');
    const opened = store;
    return { store: opened, close, publish: () => {
      if (digestOf(file) !== read) throw new Error('the discovery snapshot changed while this job ran; nothing was overwritten, and the next run starts from the newer one');
      publishSnapshot(opened, file);
    } };
  } catch (err) { close(); throw err; }
}

/** What the machines' snapshots say is out of date. The key is the evidence digest, because the same results can sit under another folder, and so another run key, elsewhere. */
export interface Outdated { machines: number; unreadable: string[]; reasons: Map<string, string>; replacedBy: Map<string, Set<string>>; withdrawn: Revision[] }

/** Read every machine's withdrawals and corrections. A file that cannot be read is named, never skipped quietly: it may hold a withdrawal. */
export function readOutdated(dir: string, policy: Policy): Outdated {
  const out: Outdated = { machines: 0, unreadable: [], reasons: new Map(), replacedBy: new Map(), withdrawn: [] };
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir).filter((f) => f.endsWith('.sqlite')).sort()) {
    let db: Database | null = null;
    try {
      db = new Database(assertPrivateTarget(join(dir, name), 'file'), { readonly: true });
      if ((db.query('PRAGMA quick_check').get() as { quick_check: string }).quick_check !== 'ok') throw new Error('damaged');
      const runs = new Map<string, Revision[]>(), keyOf = (r: { scope: string; suite: string; run_id: string }) => JSON.stringify([r.scope, r.suite, r.run_id]);
      for (const r of db.query('SELECT * FROM revisions ORDER BY seq').all() as Revision[]) runs.set(keyOf(r), [...(runs.get(keyOf(r)) ?? []), r]);
      const gone = new Map<string, { seq: number; reason: string }>();
      for (const { envelope } of db.query("SELECT envelope FROM events WHERE state IN ('pending','done')").all() as Array<{ envelope: string }>) {
        const e = JSON.parse(envelope) as TriggerEnvelope;
        if (e.trigger_kind !== 'invalidation' || !policy.scopes.get(e.scope)?.producers.has(e.producer_id)) continue;
        const seq = runs.get(keyOf(e))?.find((r) => r.revision === e.authoritative_revision)?.seq;
        if (seq !== undefined && seq > (gone.get(keyOf(e))?.seq ?? 0)) gone.set(keyOf(e), { seq, reason: e.explicit_invalidation_reason ?? 'withdrawn' });
      }
      for (const [key, revs] of runs) {
        const last = revs.at(-1)!, w = gone.get(key), live = w && w.seq >= last.seq ? null : last.evidence_digest;
        for (const r of revs) {
          if (r.evidence_digest === live) continue;
          out.reasons.set(r.evidence_digest, w && r.seq <= w.seq ? w.reason : 'replaced by a correction');
          if (live) out.replacedBy.set(r.evidence_digest, new Set([...(out.replacedBy.get(r.evidence_digest) ?? []), live]));
        }
        if (!live) out.withdrawn.push(last);
      }
      out.machines += 1;
    } catch { out.unreadable.push(name); } finally { db?.close(); }
  }
  return out;
}

/** Withdraw from this store what another machine withdrew or replaced. Run it after reconciliation and before the queue is worked. */
export function applyOutdated(store: DiscoveryStore, o: Outdated, now: number): number {
  for (const r of o.withdrawn) if (!store.latestRevision(r.scope, r.suite, r.run_id)) store.registerRevision({ scope: r.scope, suite: r.suite, run_id: r.run_id, results_dir: r.results_dir, digests: { manifest: r.manifest_digest, evidence: r.evidence_digest, verdict: r.verdict_digest }, contents: { base: r.base, trials: JSON.parse(r.trials) as string[], traces: r.traces }, supersedes: false, code: 'withdrawn' });
  const due = store.latestRevisions().filter((r) => o.reasons.has(r.evidence_digest) && !store.claim(claimKeyOf(r.scope, r.suite, r.run_id, r.revision))?.invalidated);
  for (const r of due) withdrawRevision(store, r, o.reasons.get(r.evidence_digest)!, now);
  return due.length;
}
