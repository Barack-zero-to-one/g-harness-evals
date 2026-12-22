#!/usr/bin/env bun
// The nightly job, run by an existing scheduler: read every finished run, analyse it and keep one private export per ISO week. It starts from
// nothing each night. Which results count is worked out from the results folders and the change records alone
// (runner/discovery/changes.ts), the analysis runs in a database that is thrown away, and last night's list is used only to
// name runs whose results are gone. It calls no model, starts no other job and changes no result.
//
//   bun scripts/discovery/maintain.ts [--shared <dir>] [--root <dir> ...] [--dry-run]
//
// --shared: the discovery folder on the project drive (default: the mounted one). changes/ is read. nights/ gets one file for this job, which
// no other job writes: it says "started, not finished" until the job ends, then lists what counted, what was left out and why, what is missing
// and the export. exports/weekly/latest.json and the current week's file are copies of the newest night that has an export; earlier weeks are
// never written. --root: where to look for results; it must exist (default docs/benchmarks and results in this checkout). --dry-run: write nothing.
// Exit codes: 0; 1 when a person is needed, with the reasons on stderr and in the night file; 2 on a usage error.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { awaited, counts, readChanges, rulingOn, sameResults, NO_LOGS, type Changes, type Results } from '../../runner/discovery/changes.ts';
import type { RunDiscoveryRecord } from '../../runner/discovery/contract.ts';
import { PRODUCERS, SCOPE, codeSha, consumerEnabled, enqueueRun, sharedDir, writePrivateAtomic } from '../../runner/discovery/enqueue.ts';
import { isWithheld, readManifest, runContents, runDigests, runKeyOf } from '../../runner/discovery/evidence.ts';
import { loadPolicy, type Policy } from '../../runner/discovery/policy.ts';
import { DiscoveryStore } from '../../runner/discovery/store.ts';
import { drain, type DrainOptions } from '../../runner/discovery/worker.ts';
import { resultDirs } from './reconcile-nightly.ts';
import { isoWeekKey, weeklyHandoff, without, type Handoff } from './weekly-synthesis.ts';

const AUDIENCE = 'factory-evals', AWAIT_DAYS = 7;

/** logged: the trials with a tool-call log. planned: how many trials the run was to have. */
export interface Folder extends Results { dir: string; logged: string[]; planned: number }
/** outcome: the analysis's own word (done, unknown, failed, queued). grades_unchanged: the grade files had one digest before and after. */
export interface CountedRun { run_id: string; base: string; evidence_digest: string; traces: string; dir: string; outcome: string; grades_unchanged: boolean | null; verdict_digest: string | null; coverage: RunDiscoveryRecord['coverage'] | null; evidence_gaps: string[]; findings: string[]; logs: number; trials: string }
export interface LeftOut { run_id: string; dir: string; why: string }
/** gone, of: trials. logs_gone, logs: tool-call logs. settled: a record explains it, so it is named this once. trials: every trial the run had when it last counted, as in CountedRun: 16-character keys, one after another. */
export interface MissingRun { run_id: string; base: string; evidence_digest: string; traces: string; dir: string; since: string; gone: number; of: number; logs_gone: number; logs: number; why: string; settled: boolean; trials: string }
export interface Night {
  schema_version: 1; started_at: string; week: string; finished: boolean; ok: boolean; problems: string[]; code_sha: string;
  changes: Omit<Changes, 'of'>;
  unreadable: string[]; incomplete: number; left_out: LeftOut[]; awaiting: ReturnType<typeof awaited>; missing: MissingRun[]; counted: CountedRun[];
  no_export: string | null;
  /** support: the runs each finding rests on. */
  export: { handoff: Handoff; support: Record<string, string[]> } | null;
}
export interface NightOptions { shared: string; roots: string[]; dryRun?: boolean; now?: () => number; code?: string; policy?: () => Policy; skill?: DrainOptions['skill']; enabled?: () => boolean }

const unpack = (trials: string): string[] => trials.match(/.{16}/g) ?? [];
const resultsOf = ({ run_id, base, evidence_digest, traces, trials }: CountedRun | MissingRun): Results => ({ run_id, base, evidence_digest, traces, trials: unpack(trials) });
const byRun = (a: { run_id: string; dir: string }, b: { run_id: string; dir: string }) => (a.run_id < b.run_id ? -1 : a.run_id > b.run_id ? 1 : a.dir < b.dir ? -1 : 1);
const within = (trials: readonly string[], set: ReadonlySet<string>): boolean => trials.every((t) => set.has(t));

/** One results folder, or null when it cannot be read. The manifest says first whether the rest may be opened. */
function readFolder(dir: string): Folder | { sealed: LeftOut } | null {
  const m = readManifest(dir);
  if (!m) return null;
  const run_id = runKeyOf(dir, m.run_id);
  if (isWithheld(m)) return { sealed: { run_id, dir, why: 'sealed or private results stay with their custodian' } };
  const d = runDigests(dir);
  return d && { run_id, dir, planned: m.trials.length, ...runContents(dir, m), evidence_digest: d.evidence };
}
export function readFolders(roots: string[]): { folders: Folder[]; sealed: LeftOut[]; unreadable: string[]; incomplete: number } {
  const out = { folders: [] as Folder[], sealed: [] as LeftOut[], unreadable: [] as string[], incomplete: 0 };
  for (const root of roots) if (!existsSync(root)) throw new Error(`the results folder ${root} does not exist`);
  for (const dir of [...new Set(roots.flatMap(resultDirs))]) try {
    const f = readFolder(dir);
    if (!f) out.unreadable.push(dir);
    else if ('sealed' in f) out.sealed.push(f.sealed);
    else { if (f.trials.length < f.planned) out.incomplete += 1; if (f.trials.length) out.folders.push(f); }
  } catch { out.unreadable.push(dir); }
  return out;
}

/** Which folders count: first what the records say, then one folder for each set of trials. */
export function choose(folders: readonly Folder[], changes: Changes): { counted: Folder[]; left_out: LeftOut[]; problems: string[] } {
  const counted: Folder[] = [], left: Array<LeftOut & { trials: string[]; known: ReadonlySet<string> }> = [], problems: string[] = [];
  const leave = (f: Folder, why: string, known: readonly string[] = []) => { left.push({ run_id: f.run_id, dir: f.dir, why, trials: f.trials, known: new Set(known) }); };
  const order = [...folders].sort((a, b) => b.trials.length - a.trials.length || Number(a.traces === NO_LOGS) - Number(b.traces === NO_LOGS) || a.dir.length - b.dir.length || (a.dir < b.dir ? -1 : 1));
  for (const f of order) {
    const c = rulingOn(changes, f);
    if (c && !counts(changes, f)) { leave(f, c.kind === 'withdrawn' ? `withdrawn: ${c.reason ?? 'no reason given'}` : `a correction of ${c.run_id} on ${c.at_utc} names other results`, c.trials); continue; }
    const same = counted.filter((k) => k.base === f.base), over = same.find((k) => within(f.trials, new Set(k.trials)));
    if (over) leave(f, `${over.trials.length === f.trials.length && !sameResults(over, f) ? 'another reading of the same trials' : 'its trials'} counted in ${over.run_id}`);
    else if (same.some((k) => k.run_id === f.run_id)) leave(f, 'another folder with this run name holds more trials');
    else counted.push(f);
  }
  const held = new Set(counted.flatMap((f) => f.trials));
  for (const l of left) {
    const lost = l.trials.filter((t) => !held.has(t) && !l.known.has(t)).length;
    if (lost) problems.push(`${lost} trials in ${l.dir} count nowhere (${l.why}); if they should, correct or withdraw that folder too`);
  }
  return { counted: counted.sort(byRun), left_out: left.map(({ run_id, dir, why }) => ({ run_id, dir, why })).sort(byRun), problems };
}

/** Runs on the last night's list whose trials or tool-call logs are on disk nowhere tonight. This names them; it decides nothing. */
function missingRuns(last: Night | null, folders: readonly Folder[], sealed: readonly LeftOut[], unreadable: readonly string[], changes: Changes, waiting: Night['awaiting'], at: string): MissingRun[] {
  const out: MissingRun[] = [];
  for (const r of last ? [...last.missing.filter((m) => !m.settled), ...last.counted] : []) {
    const all = unpack(r.trials), mine = folders.filter((f) => f.base === r.base), here = new Set(mine.flatMap((f) => f.trials)), logged = new Set(mine.flatMap((f) => f.logged)), since = 'since' in r ? r.since : at;
    const c = rulingOn(changes, resultsOf(r)), named = new Set(c?.trials), lost = all.filter((t) => !here.has(t)), unnamed = lost.filter((t) => !named.has(t));
    const late = c?.kind === 'current' && waiting.some((w) => w.run_id === c.run_id && w.missing === 'results'), withdrawn = c?.kind === 'withdrawn' && !unnamed.length;
    const gone = c && !late && (unnamed.length || c.kind === 'current') ? unnamed : lost;
    // Trials that are gone took their logs along. A withdrawal explains lost logs, and so does a correction made since that names just what is here.
    const told = c && (c.kind === 'withdrawn' || (c.at_utc > ('since' in r ? since : last!.started_at) && mine.some((f) => f.evidence_digest === c.evidence_digest && f.traces === c.traces)));
    const logs_gone = told ? 0 : Math.max(0, r.logs - lost.length - all.filter((t) => logged.has(t)).length);
    if (!gone.length && !logs_gone) continue;
    const hidden = sealed.some((s) => s.run_id === r.run_id);
    const why = hidden ? 'its results are sealed now' : withdrawn ? `withdrawn: ${c.reason ?? 'no reason given'}` : unreadable.includes(r.dir) ? 'its folder cannot be read' : late && c.evidence_digest !== r.evidence_digest ? 'its corrected results are not here yet' : existsSync(r.dir) ? 'its folder no longer holds them' : 'its folder is gone';
    out.push({ run_id: r.run_id, base: r.base, evidence_digest: r.evidence_digest, traces: r.traces, dir: r.dir, since, gone: gone.length, of: all.length, logs_gone, logs: r.logs, why, settled: hidden || withdrawn, trials: r.trials });
  }
  return out.sort(byRun);
}

const NAME = /^\d{13}-[0-9a-f]{16}\.json$/;
/** Night files, newest first. Jobs are ordered by when they started. */
const nightNames = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse() : []);
function readNight(dir: string, name: string): Night | null {
  try { const n = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Night; return n.schema_version === 1 && Array.isArray(n.counted) && Array.isArray(n.missing) ? n : null; } catch { return null; }
}
const firstNight = (dir: string, fits: (n: Night) => boolean): { name: string; night: Night } | null => {
  for (const name of nightNames(dir)) { const night = readNight(dir, name); if (night?.finished && fits(night)) return { name, night }; }
  return null;
};

/** Copy the newest export to latest.json and this week's file, without any finding whose run a record has since withdrawn or replaced. While a record is
 *  unreadable or gone, a file only loses findings: what left it may have left for that record. The newest is looked up again after each write, so a
 *  job that started earlier and ends later puts the newer result back. */
export function publish(shared: string, week: string, policy: () => Policy): string[] {
  const nights = join(shared, 'nights'), dropped = new Set<string>();
  const current = (file: string, fits: (n: Night) => boolean): { path: string; text: string } | null => {
    const n = firstNight(nights, (x) => !!x.export && fits(x))?.night, path = join(shared, 'exports', 'weekly', file), rules = policy();
    if (!n?.export || !rules.scopes.get(SCOPE)?.audiences.has(AUDIENCE)) return null;
    const changes = readChanges(join(shared, 'changes'), rules, firstNight(nights, () => true)!.night.changes.names), stale = new Set(n.counted.filter((r) => !counts(changes, resultsOf(r))).map((r) => r.run_id)), { handoff, support } = n.export;
    let kept: Set<string> | null = null;
    if (changes.unreadable.length) try { kept = new Set((JSON.parse(readFileSync(path, 'utf8')) as Handoff).findings.map((f) => f.canonical_finding_id)); } catch { return null; }
    const gone = handoff.findings.map((f) => f.canonical_finding_id).filter((id) => (kept && !kept.has(id)) || (support[id] ?? []).some((r) => stale.has(r)));
    for (const id of gone) dropped.add(id);
    return { path, text: JSON.stringify(gone.length ? without(handoff, (id) => gone.includes(id)) : handoff, null, 1) + '\n' };
  };
  for (let wrote = true, left = 20; wrote && left > 0; left--) {
    wrote = false;
    for (const f of [current('latest.json', () => true), current(`${week}.json`, (n) => n.week === week)]) {
      if (!f || (existsSync(f.path) && readFileSync(f.path, 'utf8') === f.text)) continue;
      writePrivateAtomic(f.path, f.text);
      wrote = true;
    }
  }
  return [...dropped].sort();
}

/** One night. dropped: findings taken out of an export written earlier. */
export function runNight(o: NightOptions): Night & { file: string | null; dropped: string[] } {
  const clock = o.now ?? Date.now, policyOf = o.policy ?? loadPolicy, nights = join(o.shared, 'nights'), changesDir = join(o.shared, 'changes');
  const at = clock(), stamp = Math.max(at, ...nightNames(nights).slice(0, 1).map((f) => Number(f.slice(0, 13)) + 1));
  const name = `${String(stamp).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`;
  let night: Night = {
    schema_version: 1, started_at: new Date(at).toISOString(), week: isoWeekKey(at), finished: false, ok: false, problems: ['the job started and has not finished'], code_sha: o.code ?? codeSha(),
    changes: { read: 0, names: [], unreadable: [], ignored: [] }, unreadable: [], incomplete: 0, left_out: [], awaiting: [], missing: [], counted: [], no_export: 'not_finished', export: null,
  };
  const save = () => { if (!o.dryRun) writePrivateAtomic(join(nights, name), JSON.stringify(night) + '\n'); };
  save();
  const work = mkdtempSync(join(tmpdir(), 'he-discovery-night-'));
  let store: DiscoveryStore | null = null, dropped: string[] = [];
  try {
    const last = firstNight(nights, () => true);
    const torn = nightNames(nights).filter((f) => f < name && f > (last?.name ?? '') && !readNight(nights, f));
    // The switch is read here and once more before the export. An analysis that has started is finished, so nothing is ever half delivered.
    const enabled = o.enabled ?? (() => consumerEnabled(o.shared, null)), started = enabled();
    // What was withdrawn since leaves the last export first, so it does even when the job stops further on.
    if (started && !o.dryRun) dropped = publish(o.shared, night.week, policyOf);
    const { of, ...listed } = readChanges(changesDir, policyOf(), last?.night.changes.names), changes = { ...listed, of }, found = readFolders(o.roots), picked = choose(found.folders, changes);
    store = new DiscoveryStore(work, clock);
    for (const f of picked.counted) enqueueRun(f.dir, { store, kind: 'nightly_reconcile', producer: PRODUCERS.reconcile, now: clock(), code: night.code_sha });
    if (started) drain({ store, policy: policyOf, skill: o.skill, enabled: () => true, now: clock, code: night.code_sha, autonomous: true });

    const db = store, jobs = new Map(db.jobs().map((j) => [db.claim(j.claim_key)!.run_id, j])), records = new Map(db.records().map((r) => { const body = JSON.parse(r.body) as RunDiscoveryRecord; return [body.run_id, body]; }));
    const counted = picked.counted.map((f): CountedRun => {
      const r = records.get(f.run_id);
      return { run_id: f.run_id, base: f.base, evidence_digest: f.evidence_digest, traces: f.traces, dir: f.dir, outcome: jobs.get(f.run_id)?.state ?? 'queued', grades_unchanged: r?.verdict_unchanged ?? null, verdict_digest: r?.verdict_digest_after ?? null, coverage: r?.coverage ?? null, evidence_gaps: r?.evidence_gaps ?? [], findings: r?.findings.map((x) => x.canonical_finding_id) ?? [], logs: f.logged.length, trials: f.trials.join('') };
    });
    const failed = counted.filter((r) => r.outcome === 'failed' || r.outcome === 'refused'), waiting = counted.filter((r) => r.outcome === 'queued' || r.outcome === 'leased');
    const moved = picked.counted.filter((f) => { try { const g = readFolder(f.dir); return !g || 'sealed' in g || g.evidence_digest !== f.evidence_digest || g.traces !== f.traces; } catch { return true; } });
    const awaiting = awaited(changes, found.folders), missing = missingRuns(last?.night ?? null, found.folders, found.sealed, found.unreadable, changes, awaiting, night.started_at);
    const on = started && enabled(), handoff = on ? weeklyHandoff(db, policyOf(), SCOPE, AUDIENCE, at) : null;
    const no_export = !on ? 'consumer_disabled' : changes.unreadable.length ? 'change_record_unreadable' : !handoff ? 'audience_or_policy_unavailable' : moved.length ? 'results_changed_meanwhile' : waiting.length ? 'runs_waiting' : null;
    const overdue = awaiting.filter((w) => w.missing === 'results' && at - Date.parse(w.since) > AWAIT_DAYS * 86_400_000), lost = missing.filter((m) => !m.settled);
    const problems = [
      ...(found.unreadable.length ? [`${found.unreadable.length} results folders could not be read: ${found.unreadable.join(', ')}`] : []),
      ...(changes.unreadable.length ? [`${changes.unreadable.length} change records are unreadable or gone, so a withdrawal may be missing: ${changes.unreadable.join(', ')}`] : []),
      ...(changes.ignored.length ? [`${changes.ignored.length} change records come from a producer the policy does not name and were not followed: ${changes.ignored.join(', ')}`] : []),
      ...(torn.length ? [`the last night files could not be read, so a run they counted may be missing: ${torn.join(', ')}`] : []),
      ...lost.map((m) => `${m.run_id} is missing since ${m.since}: ${[m.gone && `${m.gone} of its ${m.of} trials`, m.logs_gone && `${m.logs_gone} of its ${m.logs} tool-call logs`].filter(Boolean).join(' and ')} are not on disk (${m.why})`),
      ...picked.problems,
      ...overdue.map((w) => `${w.run_id} has waited for its corrected results since ${w.since}`),
      ...(failed.length ? [`${failed.length} analyses failed: ${failed.map((r) => r.run_id).join(', ')}`] : []),
      ...(on && waiting.length ? [`${waiting.length} runs are still waiting (${[...new Set(waiting.map((r) => jobs.get(r.run_id)?.last_error ?? 'not started'))].join(', ')})`] : []),
      ...(no_export && on ? [`no new export was written: ${no_export}`] : []),
    ];
    const support = (id: string) => (db.finding(id)!.fields.observed as Array<{ run_id: string }>).map((x) => x.run_id);
    night = {
      ...night, finished: true, ok: !problems.length, problems, changes: listed,
      unreadable: found.unreadable, incomplete: found.incomplete, left_out: [...picked.left_out, ...found.sealed].sort(byRun), awaiting, missing, counted, no_export,
      export: handoff && !no_export ? { handoff, support: Object.fromEntries(handoff.findings.map((f) => [f.canonical_finding_id, support(f.canonical_finding_id)])) } : null,
    };
    save();
    if (on && !o.dryRun) dropped = publish(o.shared, night.week, policyOf);
  } catch (err) {
    night = { ...night, ok: false, problems: [...(night.finished ? night.problems : []), `the job stopped: ${err instanceof Error ? err.message : String(err)}`] };
    save();
  } finally {
    store?.close();
    rmSync(work, { recursive: true, force: true });
  }
  return { ...night, file: o.dryRun ? null : join(nights, name), dropped };
}

if (import.meta.main) {
  const roots: string[] = [], args = process.argv.slice(2);
  let shared = sharedDir(), dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--root' && args[i + 1]) roots.push(args[++i]!);
    else if (args[i] === '--shared' && args[i + 1]) shared = resolve(args[++i]!);
    else if (args[i] === '--dry-run') dryRun = true;
    else { console.error('usage: bun scripts/discovery/maintain.ts [--shared <dir>] [--root <dir> ...] [--dry-run]'); process.exit(2); }
  }
  if (!shared) { console.error('discovery maintenance: no project drive is mounted, so no change record can be read; fix: --shared <dir>'); process.exit(2); }
  const repo = resolve(import.meta.dir, '..', '..');
  try {
    const n = runNight({ shared, roots: roots.length ? roots : [join(repo, 'docs', 'benchmarks'), join(repo, 'results')].filter((d) => existsSync(d)), dryRun });
    const { counted, missing, export: exported, ...rest } = n;
    console.log(JSON.stringify({ ...rest, changes: { ...rest.changes, names: rest.changes.names.length }, counted: counted.length, missing: missing.map(({ trials: _t, ...m }) => m), findings: exported?.handoff.findings.length ?? null }, null, 1));
    for (const p of n.problems) console.error(`discovery maintenance: ${p}`);
    process.exitCode = n.ok ? 0 : 1;
  } catch (err) {
    console.error(`discovery maintenance: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
