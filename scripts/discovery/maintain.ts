#!/usr/bin/env bun
// The nightly job, run by an existing scheduler: analyse every finished run on current main and keep one private export per ISO week.
// main alone decides what counts. A correction is a merge to main; a withdrawal is an entry in docs/benchmarks/withdrawn-runs.json there. Each
// night starts from nothing: main is unpacked into a scratch folder, analysed in a database beside it, and both are thrown away. It calls
// no model, starts no other job and changes no result.
//
//   bun scripts/discovery/maintain.ts --shared <dir> [--dry-run]
//
// --shared: the discovery folder on the project drive. nights/ gets one file for this job, which no other job writes: it says "started, not
// finished" until the job ends, then what counted, what did not and why, and the export. A night that could not read or analyse everything has no
// export. exports/weekly/latest.json and the current week's file are copies of the newest export; earlier weeks are never written. A file
// named consumer-disabled there switches the job off. --dry-run: write nothing.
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
/** outcome: the analysis's own word (done, unknown, failed, queued). grades_unchanged: the grade files had one digest before and after. */
export interface CountedRun { run_id: string; outcome: string; grades_unchanged: boolean | null; verdict_digest: string | null; coverage: RunDiscoveryRecord['coverage'] | null; evidence_gaps: string[]; findings: string[] }
export interface Night {
  schema_version: 1; started_at: string; week: string; finished: boolean; ok: boolean; switched_off: boolean; problems: string[]; code_sha: string;
  /** The commit of main the results came from. */
  main_sha: string | null;
  counted: CountedRun[]; left_out: LeftOut[]; incomplete: string[]; export: Handoff | null;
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
  run('git fetch', 'git', ['-C', repo, 'fetch', '-q', '--refmap=', 'origin', 'main'], 60_000);
  const sha = run('git rev-parse', 'git', ['-C', repo, 'rev-parse', 'FETCH_HEAD'], 10_000);
  run('unpacking', 'bash', ['-c', 'set -o pipefail; git -C "$1" archive "$2" docs/benchmarks | tar -x -C "$3"', 'unpack', repo, sha, into], 60_000);
  return sha;
}

/** What does not count under docs/benchmarks: every folder the withdrawn list names, any other folder that holds one of their trials (a merged run, a
 *  shard, a second reading), and sealed results, of which only the manifest is opened. problems: names the list has and this cannot follow. */
export function leftOut(benchmarks: string): { left_out: LeftOut[]; problems: string[] } {
  const list = JSON.parse(readFileSync(join(benchmarks, WITHDRAWN), 'utf8')) as Array<{ run: string; reason: string }>;
  if (!Array.isArray(list) || !list.every((w) => [w?.run, w?.reason].every((v) => typeof v === 'string' && v.trim()))) throw new Error(`${WITHDRAWN} is not a list of { "run", "reason" }`);
  const left = new Map<string, string>(), problems: string[] = [], folders = new Map<string, Set<string> | null>(), withdrawn = new Set<string>();
  for (const dir of resultDirs(benchmarks)) {
    const run = relative(benchmarks, dir), m = readManifest(dir);
    if (m && isWithheld(m)) left.set(run, 'sealed or private results stay with their custodian');
    else try { folders.set(run, new Set(readTrials(dir).map((t) => String(t.trial_id)))); } catch { folders.set(run, null); }
  }
  for (const w of list) {
    const named = [...folders].filter(([run]) => run === w.run || run.startsWith(`${w.run}/`));
    if (!named.some(([, trials]) => trials?.size) || named.some(([, trials]) => !trials)) problems.push(`${WITHDRAWN} names ${w.run}, which has no results on main or none that can be read, so what it withdraws is unknown`);
    for (const [run, trials] of named) { left.set(run, `withdrawn: ${w.reason}`); for (const t of trials ?? []) withdrawn.add(t); }
  }
  const sharing = [...folders].filter(([run, trials]) => !left.has(run) && trials && !trials.isDisjointFrom(withdrawn));
  for (const [run] of sharing) left.set(run, '');
  const held = new Set([...folders].flatMap(([run, trials]) => (left.has(run) ? [] : [...trials ?? []])));
  for (const [run, trials] of sharing) left.set(run, `it holds ${trials!.intersection(withdrawn).size} withdrawn trials; ${[...trials!].filter((t) => !withdrawn.has(t) && !held.has(t)).length} of its other trials are in no other folder`);
  return { left_out: [...left].map(([run, why]) => ({ run, why })).sort((a, b) => (a.run < b.run ? -1 : 1)), problems };
}

const NAME = /^\d{13}-[0-9a-f]{16}\.json$/;
/** Night files, newest first. Jobs are ordered by when they started. */
const nightNames = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse() : []);

/** Copy the newest export to latest.json and the newest one of this week to its file, so a job that started earlier and ends later puts no older result back. */
function publish(shared: string, week: string): void {
  for (const [name, fits] of [['latest', () => true], [week, (n: Night) => n.week === week]] as const) for (const file of nightNames(join(shared, 'nights'))) {
    let n: Night;
    try { n = JSON.parse(readFileSync(join(shared, 'nights', file), 'utf8')) as Night; } catch { continue; }
    if (!n.export || !fits(n)) continue;
    writePrivateAtomic(join(shared, 'exports', 'weekly', `${name}.json`), JSON.stringify(n.export, null, 1) + '\n');
    break;
  }
}

export function runNight(o: NightOptions): Night & { file: string | null } {
  const clock = o.now ?? Date.now, policyOf = o.policy ?? loadPolicy, nights = join(o.shared, 'nights'), at = clock();
  const stamp = Math.max(at, ...nightNames(nights).slice(0, 1).map((f) => Number(f.slice(0, 13)) + 1)), file = join(nights, `${String(stamp).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`);
  let night: Night = { schema_version: 1, started_at: new Date(at).toISOString(), week: isoWeekKey(at), finished: false, ok: false, switched_off: false, problems: ['the job started and has not finished'], code_sha: o.code ?? codeSha(), main_sha: null, counted: [], left_out: [], incomplete: [], export: null };
  const save = (): void => { if (!o.dryRun) writePrivateAtomic(file, JSON.stringify(night) + '\n'); };
  save();
  const work = mkdtempSync(join(tmpdir(), 'he-discovery-night-'));
  let store: DiscoveryStore | null = null;
  try {
    if ((o.enabled ?? (() => consumerEnabled(o.shared)))()) {
      const main_sha = (o.unpack ?? unpackMain)(work), root = join(work, 'docs', 'benchmarks'), { left_out, problems } = leftOut(root);
      for (const l of left_out) rmSync(join(root, l.run, 'manifest.json'));
      store = new DiscoveryStore(join(work, 'state'), clock);
      const found = reconcile(store, [root], { now: at, code: night.code_sha });
      if (!found.scanned && !left_out.length) throw new Error('there are no results on main');
      drain({ store, policy: policyOf, skill: o.skill, enabled: () => true, now: clock, code: night.code_sha, autonomous: true });
      const db = store, jobs = new Map(db.jobs().map((j) => [db.claim(j.claim_key)!.run_id, j])), records = new Map(db.records().map((r) => { const body = JSON.parse(r.body) as RunDiscoveryRecord; return [body.run_id, body]; }));
      const counted = found.queued.sort().map((run_id): CountedRun => {
        const r = records.get(run_id);
        return { run_id, outcome: jobs.get(run_id)?.state ?? 'queued', grades_unchanged: r?.verdict_unchanged ?? null, verdict_digest: r?.verdict_digest_after ?? null, coverage: r?.coverage ?? null, evidence_gaps: r?.evidence_gaps ?? [], findings: r?.findings.map((f) => f.canonical_finding_id) ?? [] };
      });
      const total = (k: 'inspected_traces' | 'eligible_trials') => counted.reduce((sum, r) => sum + (r.coverage?.[k] ?? 0), 0);
      const handoff = weeklyHandoff(db, policyOf(), SCOPE, AUDIENCE, at, `Made from the results on main, where ${total('inspected_traces')} of ${total('eligible_trials')} trials have a tool-call log. A repeated read is found only in a log, so no repeated read here does not mean that none happened.`);
      const not = counted.filter((r) => r.outcome !== 'done' && r.outcome !== 'unknown');
      if (found.unreadable.length) problems.push(`these results folders could not be read: ${found.unreadable.map((d) => relative(root, d)).join(', ')}`);
      if (found.duplicate_ids.length) problems.push(`two folders with other trials have one run name: ${found.duplicate_ids.join(', ')}`);
      if (not.length) problems.push(`${not.length} runs were not analysed (${[...new Set(not.map((r) => jobs.get(r.run_id)?.last_error ?? r.outcome))].join(', ')})`);
      if (!handoff) problems.push('the policy cannot be read or does not name the audience');
      night = { ...night, main_sha, counted, left_out: [...left_out, ...found.covered.sort().map((run) => ({ run, why: 'its trials count in another folder of the same run' }))], incomplete: found.incomplete.sort(), problems, ok: !problems.length, export: problems.length ? null : handoff };
    } else night = { ...night, ok: true, switched_off: true, problems: [] };
    night.finished = true;
    save();
    if (night.export && !o.dryRun) publish(o.shared, night.week);
  } catch (err) {
    night = { ...night, ok: false, problems: [`the job stopped: ${err instanceof Error ? err.message : String(err)}`] };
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
    console.log(JSON.stringify({ ...n, counted: n.counted.length, incomplete: n.incomplete.length, export: n.export && { findings: n.export.findings.length, note: n.export.note } }, null, 1));
    for (const p of n.problems) console.error(`discovery maintenance: ${p}${n.export ? '' : '; no export was written'}`);
    process.exitCode = n.ok ? 0 : 1;
  } catch (err) {
    console.error(`discovery maintenance: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
