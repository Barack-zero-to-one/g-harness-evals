#!/usr/bin/env bun
// The nightly check that no finished run was missed: every results directory with a manifest and trials, against the discovery adapter's
// registry. A run with no finished analysis of its current revision is queued; results that changed with no correction event are
// queued as they are, so the worker quarantines the changed digest where someone will see it. A directory whose trials are all in another
// directory of the same run (a shard beside its merged run) is listed as covered and not read twice. It reads results and writes only the
// adapter's own state.
//
//   bun scripts/discovery/reconcile-nightly.ts [--root <dir> ...] [--limit <n>] [--dry-run] [--backfill] [--drain]
//
// --root: where to look (default docs/benchmarks and results in this checkout). --limit: queue at most n runs. --backfill: also analyse
// again, with the adapter's current version, runs an earlier version analysed. --drain: run the worker synchronously in this process before
// exiting so a short-lived scheduled machine does not kill a detached worker mid-commit.
// Exit codes: 0; 1 when a run could not be read or an earlier analysis failed for good; 2 on a usage error.
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SUITE, generationOf } from '../../runner/discovery/contract.ts';
import { PRODUCERS, SCOPE, consumerEnabled, enqueueRun, retentionFrom, startWorker, stateDir } from '../../runner/discovery/enqueue.ts';
import { isWithheld, readManifest, readTrials, runDigests, runKeyOf, type RunDigests, type RunManifest } from '../../runner/discovery/evidence.ts';
import { DiscoveryStore, type Revision } from '../../runner/discovery/store.ts';
import { drain } from '../../runner/discovery/worker.ts';

/** limited: runs --limit left for later, which are also in pending. */
export interface Reconciled { limited: string[]; scanned: number; analysed: number; queued: string[]; pending: string[]; incomplete: string[]; changed: string[]; covered: string[]; duplicate_ids: string[]; unreadable: string[] }

export function resultDirs(root: string): string[] {
  if (!existsSync(root)) return [];
  const found: string[] = [];
  const walk = (dir: string) => {
    if (existsSync(join(dir, 'manifest.json')) && existsSync(join(dir, 'trials.jsonl'))) found.push(dir);
    for (const d of readdirSync(dir, { withFileTypes: true })) if (d.isDirectory() && d.name !== 'trials' && d.name !== 'node_modules') walk(join(dir, d.name));
  };
  walk(resolve(root));
  return found.sort();
}

export function reconcile(store: DiscoveryStore, roots: string[], o: { limit?: number; dryRun?: boolean; backfill?: boolean; now?: number; code?: string; replaced?: (held: Revision, dir: string, manifest: RunManifest, digests: RunDigests) => boolean } = {}): Reconciled {
  const r: Reconciled = { limited: [], scanned: 0, analysed: 0, queued: [], pending: [], incomplete: [], changed: [], covered: [], duplicate_ids: [], unreadable: [] };
  const seen = new Set<string>(), generation = generationOf(), now = o.now ?? Date.now();
  const room = (id: string) => { if (r.queued.length < (o.limit ?? Infinity)) return true; r.pending.push(id); r.limited.push(id); return false; };
  // A shard beside its merged run, or a second reading of the same trials, would count one measurement twice.
  const held = new Map<string, Array<{ dir: string; ids: Set<string> }>>(), covered = new Set<string>();
  for (const dir of roots.flatMap(resultDirs)) try { const m = readManifest(dir); if (m) held.set(m.run_id, [...(held.get(m.run_id) ?? []), { dir, ids: new Set(readTrials(dir).map((t) => t.trial_id)) }]); } catch { /* listed as unreadable below */ }
  for (const dirs of held.values()) {
    const kept: typeof dirs = [];
    for (const d of dirs.sort((a, b) => b.ids.size - a.ids.size || a.dir.length - b.dir.length)) if (d.ids.size && kept.some((k) => d.ids.isSubsetOf(k.ids))) covered.add(d.dir); else kept.push(d);
  }
  for (const dir of roots.flatMap(resultDirs)) {
    r.scanned += 1;
    try {
      const manifest = readManifest(dir), digests = runDigests(dir);
      if (!manifest || !digests) { r.unreadable.push(dir); continue; }
      const id = runKeyOf(dir, manifest.run_id);
      if (covered.has(dir)) { r.covered.push(id); continue; }
      if (seen.has(id)) { r.duplicate_ids.push(id); continue; }
      seen.add(id);
      const recorded = new Set(readTrials(dir).map((t) => t.trial_id)).size;
      if (recorded < manifest.trials.length) r.incomplete.push(id);
      if (!recorded) continue;
      const rev = store.latestRevision(SCOPE, SUITE, id), corrected = !!rev && !!o.replaced?.(rev, dir, manifest, digests);
      const changed = !!rev && (corrected || rev.evidence_digest !== digests.evidence);
      if (changed && !corrected) r.changed.push(id);
      if (rev && !changed && !o.dryRun && !isWithheld(manifest)) store.renew(rev, retentionFrom(now));
      if (rev && !changed && store.hasCompleted(rev, generation)) { r.analysed += 1; continue; }
      if (rev && !changed && store.analysed(rev, generation)) {
        if (isWithheld(manifest)) { r.analysed += 1; continue; }
        if (store.unread(rev, generation)) {
          if (!room(id)) continue;
          if (o.dryRun || store.requeueUnknown(rev, generation, dir, retentionFrom(now))) { r.queued.push(id); continue; }
        }
        if (!o.backfill) { r.analysed += 1; continue; }
      }
      if (!room(id)) continue;
      if (o.dryRun) { r.queued.push(id); continue; }
      if (rev && !changed && o.backfill && store.backfill(rev, generation, retentionFrom(now))) { r.queued.push(id); continue; }
      const e = enqueueRun(dir, { store, kind: 'nightly_reconcile', producer: PRODUCERS.reconcile, supersedes: corrected, now, ...(o.code ? { code: o.code } : {}) });
      (e.duplicate ? r.pending : r.queued).push(id);
    } catch { r.unreadable.push(dir); }
  }
  return r;
}

if (import.meta.main) {
  const roots: string[] = [];
  let limit: number | undefined, dryRun = false, backfill = false, syncDrain = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) roots.push(args[++i]!);
    else if (args[i] === '--limit' && /^\d+$/.test(args[i + 1] ?? '')) limit = Number(args[++i]);
    else if (args[i] === '--dry-run') dryRun = true;
    else if (args[i] === '--backfill') backfill = true;
    else if (args[i] === '--drain') syncDrain = true;
    else { console.error('usage: bun scripts/discovery/reconcile-nightly.ts [--root <dir> ...] [--limit <n>] [--dry-run] [--backfill] [--drain]'); process.exit(2); }
  }
  const repo = resolve(import.meta.dir, '..', '..'), dir = stateDir(), store = new DiscoveryStore(dir);
  const r = reconcile(store, roots.length ? roots : [join(repo, 'docs', 'benchmarks'), join(repo, 'results')], { limit, dryRun, backfill });
  const drained = !dryRun && syncDrain ? drain({ store, autonomous: true }) : null;
  const status = store.status();
  store.close();
  if (!dryRun && !syncDrain && consumerEnabled(dir)) startWorker(dir);
  console.log(JSON.stringify({ ...r, ...(drained ? { drained } : {}), status }, null, 1));
  process.exit(r.unreadable.length || (status.failed as unknown[]).length ? 1 : 0);
}
