#!/usr/bin/env bun
// The nightly job, run by an existing scheduler: analyse every finished run on current main and keep one private export per ISO week.
// main alone decides what counts. A correction is a merge to main; a withdrawal is an entry in docs/benchmarks/withdrawn-runs.json there. Each
// night starts from nothing: main is unpacked into a scratch folder, analysed in a database beside it, and both are thrown away. It calls
// no model, starts no other job and changes no result.
//
//   bun scripts/discovery/maintain.ts --shared <dir> [--dry-run]
//
// --shared: the discovery folder on the project drive. nights/ gets one file for this job, which no other job writes: it says "started, not
// finished" until the job ends, then what counted, what did not and why, and the export. A night that could read and analyse everything also
// leaves its export under the same name in exports/<ISO week>/. Nothing there is overwritten, and names sort by when the job started, so the
// newest name is the export to use. A file named consumer-disabled switches the job off. --dry-run: write nothing.
// Exit codes: 0; 1 when a person is needed, with the reasons on stderr and in the night file; 2 on a usage error.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { RunDiscoveryRecord } from '../../runner/discovery/contract.ts';
import { SCOPE, codeSha, consumerEnabled, writePrivateAtomic } from '../../runner/discovery/enqueue.ts';
import { isWithheld, readManifest, readTrials } from '../../runner/discovery/evidence.ts';
import { loadPolicy, type Policy } from '../../runner/discovery/policy.ts';
import { DiscoveryStore } from '../../runner/discovery/store.ts';
import { drain, type DrainOptions } from '../../runner/discovery/worker.ts';
import { reconcile, resultDirs } from './reconcile-nightly.ts';
import { isoWeekKey, weeklyHandoff, type Handoff } from './weekly-synthesis.ts';

const REPO = resolve(import.meta.dir, '..', '..'), AUDIENCE = 'factory-evals', WITHDRAWN = 'withdrawn-runs.json';

export interface LeftOut { run: string; why: string }
/** A results folder this cannot analyse because it has no manifest, with trials no other folder accounts for. trials: null when they cannot be read. */
export interface NoManifest { run: string; trials: number | null }
/** outcome: the analysis's own word (done, unknown, failed, queued). grades_unchanged: the grade files had one digest before and after. */
export interface CountedRun { run_id: string; outcome: string; grades_unchanged: boolean | null; verdict_digest: string | null; coverage: RunDiscoveryRecord['coverage'] | null; evidence_gaps: string[]; findings: string[] }
export interface Night {
  schema_version: 1; started_at: string; week: string; finished: boolean; ok: boolean; switched_off: boolean; problems: string[]; code_sha: string;
  /** The commit of main the results came from. */
  main_sha: string | null;
  counted: CountedRun[]; left_out: LeftOut[]; no_manifest: NoManifest[]; incomplete: string[]; export: Handoff | null;
}
/** unpack: fill a folder with main's docs/benchmarks and return the commit. */
export interface NightOptions { shared: string; unpack?: (into: string) => string; dryRun?: boolean; now?: () => number; code?: string; policy?: () => Policy; skill?: DrainOptions['skill']; enabled?: () => boolean }

/** The benchmarks on main as it is now. The checkout this runs from may be pinned: none of its files or refs change. */
export function unpackMain(into: string, repo = REPO): string {
  const run = (what: string, cmd: string, args: string[], timeout: number): string => {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'inherit'] });
    if (r.status !== 0) throw new Error(`main could not be read (${what} ${r.error || r.signal ? 'did not end in time' : `exited ${r.status}`})`);
    return r.stdout.trim();
  };
  // The commit comes from the remote itself: another fetch in this checkout can replace FETCH_HEAD at any moment.
  const sha = run('git ls-remote', 'git', ['-C', repo, 'ls-remote', '--exit-code', 'origin', 'refs/heads/main'], 30_000).split('\t')[0]!;
  run('git fetch', 'git', ['-C', repo, 'fetch', '-q', '--no-write-fetch-head', '--refmap=', 'origin', sha], 60_000);
  run('unpacking', 'bash', ['-c', 'set -o pipefail; git -C "$1" archive "$2" docs/benchmarks | tar -x -C "$3"', 'unpack', repo, sha, into], 60_000);
  return sha;
}

/** What does not count under docs/benchmarks: every folder the withdrawn list names, any other folder that holds one of their trials (a merged run, a
 *  shard, a second reading), sealed results, of which only the manifest is opened, and results with no manifest. problems: names on the list
 *  this cannot follow, and trials with no id, which could be a withdrawn one. */
export function leftOut(benchmarks: string): { left_out: LeftOut[]; no_manifest: NoManifest[]; problems: string[] } {
  const list = JSON.parse(readFileSync(join(benchmarks, WITHDRAWN), 'utf8')) as Array<{ run: string; reason: string }>;
  if (!Array.isArray(list) || !list.every((w) => [w?.run, w?.reason].every((v) => typeof v === 'string' && v.trim()))) throw new Error(`${WITHDRAWN} is not a list of { "run", "reason" }`);
  const left = new Map<string, string>(), problems: string[] = [], folders = new Map<string, { analysed: boolean; rows: number | null; ids: Set<string> | null }>(), withdrawn = new Set<string>(), analysable = new Set(resultDirs(benchmarks));
  for (const dir of readdirSync(benchmarks, { recursive: true, withFileTypes: true }).filter((f) => f.name === 'trials.jsonl').map((f) => f.parentPath).sort()) {
    const run = relative(benchmarks, dir), m = readManifest(dir), analysed = analysable.has(dir);
    if (m && isWithheld(m)) { left.set(run, 'sealed or private results stay with their custodian'); continue; }
    let rows: unknown[] | null = null;
    try { rows = readTrials(dir).map((t) => t.trial_id); } catch { /* the check of each run names it */ }
    const ids = rows?.every((id): id is string => typeof id === 'string' && !!id) ? new Set(rows) : null;
    if (analysed && rows && !ids) problems.push(`${run} has a trial with no trial_id`);
    folders.set(run, { analysed, rows: rows?.length ?? null, ids });
  }
  for (const w of list) {
    const named = [...folders].filter(([run]) => run === w.run || run.startsWith(`${w.run}/`));
    if (!named.some(([, f]) => f.ids?.size) || named.some(([, f]) => !f.ids)) problems.push(`${WITHDRAWN} names ${w.run}, which has no results on main or none that can be read, so what it withdraws is unknown`);
    for (const [run, f] of named) { left.set(run, `withdrawn: ${w.reason}`); for (const t of f.ids ?? []) withdrawn.add(t); }
  }
  const sharing = [...folders].filter(([run, f]) => !left.has(run) && f.ids && !f.ids.isDisjointFrom(withdrawn));
  for (const [run] of sharing) left.set(run, '');
  const all = new Set<string>(), counting = new Set<string>();
  for (const [run, f] of folders) if (f.analysed) for (const t of f.ids ?? []) { all.add(t); if (!left.has(run)) counting.add(t); }
  for (const [run, f] of sharing) left.set(run, `it holds ${f.ids!.intersection(withdrawn).size} withdrawn trials; ${[...f.ids!].filter((t) => !withdrawn.has(t) && !counting.has(t)).length} of its other trials count in no other folder`);
  return {
    left_out: [...left].map(([run, why]) => ({ run, why })).sort((a, b) => (a.run < b.run ? -1 : 1)), problems,
    no_manifest: [...folders].filter(([run, f]) => !f.analysed && !left.has(run) && f.rows !== 0 && !f.ids?.isSubsetOf(all)).map(([run, f]) => ({ run, trials: f.rows })),
  };
}

export function runNight(o: NightOptions): Night & { file: string | null } {
  const clock = o.now ?? Date.now, nights = join(o.shared, 'nights'), at = clock();
  // A clock that is behind does not put this job before one it can see.
  const before = existsSync(nights) ? readdirSync(nights).filter((f) => /^\d{13}-[0-9a-f]{16}\.json$/.test(f)) : [], stamp = Math.max(at, ...before.map((f) => Number(f.slice(0, 13)) + 1)), week = isoWeekKey(stamp);
  const name = `${String(stamp).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`, file = join(nights, name);
  let night: Night = { schema_version: 1, started_at: new Date(at).toISOString(), week, finished: false, ok: false, switched_off: false, problems: ['the job started and has not finished'], code_sha: o.code ?? codeSha(), main_sha: null, counted: [], left_out: [], no_manifest: [], incomplete: [], export: null }, written = false;
  const save = (): void => { if (!o.dryRun) writePrivateAtomic(file, JSON.stringify(night) + '\n'); };
  save();
  const work = mkdtempSync(join(tmpdir(), 'he-discovery-night-'));
  let store: DiscoveryStore | null = null;
  try {
    // Read once: a policy that cannot be read later on would leave findings out without a word.
    const policy = (o.policy ?? loadPolicy)();
    if ((o.enabled ?? (() => consumerEnabled(o.shared)))()) {
      const main_sha = (o.unpack ?? unpackMain)(work), root = join(work, 'docs', 'benchmarks'), { left_out, no_manifest, problems } = leftOut(root);
      for (const l of left_out) rmSync(join(root, l.run, 'manifest.json'), { force: true });
      store = new DiscoveryStore(join(work, 'state'), clock);
      const found = reconcile(store, [root], { now: at, code: night.code_sha });
      if (!found.scanned && !left_out.length) throw new Error('there are no results on main');
      drain({ store, policy: () => policy, skill: o.skill, enabled: () => true, now: clock, code: night.code_sha, autonomous: true });
      const db = store, jobs = new Map(db.jobs().map((j) => [db.claim(j.claim_key)!.run_id, j])), records = new Map(db.records().map((r) => { const body = JSON.parse(r.body) as RunDiscoveryRecord; return [body.run_id, body]; }));
      const counted = found.queued.sort().map((run_id): CountedRun => {
        const r = records.get(run_id);
        return { run_id, outcome: jobs.get(run_id)?.state ?? 'queued', grades_unchanged: r?.verdict_unchanged ?? null, verdict_digest: r?.verdict_digest_after ?? null, coverage: r?.coverage ?? null, evidence_gaps: r?.evidence_gaps ?? [], findings: r?.findings.map((f) => f.canonical_finding_id) ?? [] };
      });
      const total = (k: 'inspected_traces' | 'eligible_trials') => counted.reduce((sum, r) => sum + (r.coverage?.[k] ?? 0), 0);
      const handoff = weeklyHandoff(db, policy, SCOPE, AUDIENCE, at, { started_at: night.started_at, main_sha, no_manifest, note: `Made from the results on main, where ${total('inspected_traces')} of ${total('eligible_trials')} trials have a tool-call log. A repeated read is found only in a log, so no repeated read here does not mean that none happened. no_manifest lists results on main that are not in here because they have no manifest.` });
      const not = counted.filter((r) => r.outcome !== 'done' && r.outcome !== 'unknown');
      if (found.unreadable.length) problems.push(`these results folders could not be read: ${found.unreadable.map((d) => relative(root, d)).join(', ')}`);
      if (found.duplicate_ids.length) problems.push(`two folders with other trials have one run name: ${found.duplicate_ids.join(', ')}`);
      if (not.length) problems.push(`${not.length} runs were not analysed (${[...new Set(not.map((r) => jobs.get(r.run_id)?.last_error ?? r.outcome))].join(', ')})`);
      if (!handoff) problems.push('the policy cannot be read or does not name the audience');
      night = { ...night, main_sha, counted, left_out: [...left_out, ...found.covered.sort().map((run) => ({ run, why: 'its trials count in another folder of the same run' }))], no_manifest, incomplete: found.incomplete.sort(), problems, ok: !problems.length, export: problems.length ? null : handoff };
    } else night = { ...night, ok: true, switched_off: true, problems: [] };
    // The export goes first: a night file never claims one that is not there.
    if (night.export && !o.dryRun) { writePrivateAtomic(join(o.shared, 'exports', week, name), JSON.stringify(night.export, null, 1) + '\n'); written = true; }
    night.finished = true;
    save();
  } catch (err) {
    night = { ...night, ok: false, export: written ? night.export : null, problems: [`the job stopped: ${err instanceof Error ? err.message : String(err)}`] };
    save();
  } finally {
    store?.close();
    rmSync(work, { recursive: true, force: true });
  }
  return { ...night, file: o.dryRun ? null : file };
}

if (import.meta.main) {
  const args = process.argv.slice(2), dryRun = args.includes('--dry-run'), [flag, shared, ...more] = args.filter((a) => a !== '--dry-run');
  if (flag !== '--shared' || !shared || more.length) { console.error('usage: bun scripts/discovery/maintain.ts --shared <dir> [--dry-run]'); process.exit(2); }
  try {
    const n = runNight({ shared: resolve(shared), dryRun });
    console.log(JSON.stringify({ ...n, counted: n.counted.length, no_manifest: n.no_manifest.length, incomplete: n.incomplete.length, export: n.export && { findings: n.export.findings.length, note: n.export.note } }, null, 1));
    for (const p of n.problems) console.error(`discovery maintenance: ${p}${n.export ? '' : '; no export was written'}`);
    process.exitCode = n.ok ? 0 : 1;
  } catch (err) {
    console.error(`discovery maintenance: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
