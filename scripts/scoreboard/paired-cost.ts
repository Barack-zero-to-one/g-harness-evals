#!/usr/bin/env bun
// Writes docs/scoreboard/paired-cost/<run id>.json for every scoreboard entry with paired_cost: per cell and task, the
// recorded spend (usage.usd plus the entry's extra spend fields), scored passes and scored trials from the run's trial
// records, with lookup fails scored as fails and trials that hit their time limit scored by the entry's timeout_rule. When the entry names a correction, the records are first regraded and
// their reservation charges marked by that correction's own scripts, and a named egress-cut correction takes the cut
// requests' charges off their spend with its script, so the tables hold the corrected costs and solves. An entry with
// analysis scores each analysis cell's safety-stopped trials as fails and adds its spend with no trial record to its
// tasks, in proportion to their recorded spend.
// scripts/scoreboard/build.ts computes the README's paired cost ratios from these tables, so it needs no per-trial
// records, which the public copy leaves out for some runs.
// Usage: bun scripts/scoreboard/paired-cost.ts            (write)
//        bun scripts/scoreboard/paired-cost.ts --check    (exit 1 when a committed table differs from the trial records)
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { validateTrialsManifest, verifyExtractedTrialsDir, type TrialsManifest } from '../archive/trials.ts';
import { ATTEMPT_SUFFIX, loadEntries, PAIRED_COST_SCHEMA, pairedCostPath, perTaskCosts, readResults } from './build.ts';
import type { Entry, PairedCostCorrection } from './schema.ts';

export class ArchivedTrialsError extends Error {
  readonly manifest: string;
  readonly trialsDir: string;
  constructor(manifest: string, trialsDir: string) {
    super(`${trialsDir} is archived (${manifest}); fetch it first with: bun scripts/archive/trials.ts fetch --manifest ${manifest} --extract ${trialsDir}`);
    this.name = 'ArchivedTrialsError';
    this.manifest = manifest;
    this.trialsDir = trialsDir;
  }
}

const readLines = (p: string) => readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as TrialRecord);

/** The records after the correction: regraded under its rule, then each record's usage.usd_reserved set from the
 *  reservation charges its script finds, then each record's spend fields taken from scripts/corrections/harbor-cut.ts's
 *  copy, which has the 15 s egress cut's charges taken off. The scripts write copies to a scratch directory; nothing
 *  committed changes. */
function corrected(root: string, results: string, records: TrialRecord[], c: PairedCostCorrection): TrialRecord[] {
  const scratch = mkdtempSync(join(tmpdir(), 'paired-cost-'));
  try {
    const run = (script: string, args: string[], from = results) => {
      const r = spawnSync(process.execPath, [join(root, script), '--results', from, ...args], { cwd: root, encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`${script} failed: ${r.stderr.trim().slice(-500)}`);
    };
    let out = records;
    if (c.regrade) {
      const trialsDir = join(results, 'trials');
      const manifestPath = join(results, 'trials.manifest.json');
      if (existsSync(manifestPath)) {
        const manifestRel = relative(root, manifestPath);
        const trialsRel = relative(root, trialsDir);
        if (!existsSync(trialsDir)) throw new ArchivedTrialsError(manifestRel, trialsRel);
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialsManifest;
        const problems = verifyExtractedTrialsDir(trialsDir, manifest);
        if (problems.length) {
          throw new Error(`${trialsRel} does not match ${manifestRel}: ${problems.join('; ')}; re-fetch with: bun scripts/archive/trials.ts fetch --manifest ${manifestRel} --extract ${trialsRel} --force`);
        }
      }
      run('scripts/corrections/regrade-sensitivity.ts', ['--rule', c.regrade, '--out', join(scratch, 'regrade')]);
      out = readLines(join(scratch, 'regrade', 'trials.jsonl'));
    }
    if (c.reservations) {
      run('scripts/corrections/reservation-cost.ts', ['--out', join(scratch, 'reserved'), ...(c.reservations === 'matrix' ? ['--layout', 'matrix'] : [])]);
      const reserved = new Map(readLines(join(scratch, 'reserved', 'trials.jsonl')).map((t) => [t.trial_id, t.usage?.usd_reserved]));
      out = out.map((t) => (t.usage && reserved.get(t.trial_id) !== undefined ? { ...t, usage: { ...t.usage, usd_reserved: reserved.get(t.trial_id) } } : t));
    }
    if (c.cut) {
      run('scripts/corrections/harbor-cut.ts', ['--merged', results, '--out', join(scratch, 'cut')], dirname(results));
      type Cut = TrialRecord & { frontier?: unknown };
      const cut = new Map((readLines(join(scratch, 'cut', 'trials.jsonl')) as Cut[]).map((t) => [t.trial_id, t]));
      out = out.map((t) => {
        const k = cut.get(t.trial_id);
        return k?.usage && t.usage ? { ...t, usage: { ...t.usage, usd: k.usage.usd, by_model: k.usage.by_model }, ...(k.frontier === undefined ? {} : { frontier: k.frontier }) } : t;
      });
    }
    return out;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** An entry's trial records, after the correction it names, and its lookup-fail ids. */
export function entryRecords(root: string, entry: Entry): { records: TrialRecord[]; lookups: Set<string> } {
  const pc = entry.paired_cost!;
  const base = dirname(entry.report);
  const read = readResults(root);
  const files = [pc.trials].flat();
  const records = files.flatMap((f) => {
    const r = read(join(base, f));
    if (!Array.isArray(r)) throw new Error(`${entry.run_id}: ${f} is not a list of trial records`);
    return r as TrialRecord[];
  });
  const lf = pc.lookup_fails ? (read(join(base, pc.lookup_fails)) as { trial_ids?: string[] } | string[]) : [];
  const lookups = new Set(Array.isArray(lf) ? lf : lf.trial_ids ?? []);
  return { records: pc.correction ? corrected(root, join(root, base, dirname(files[0]!)), records, pc.correction) : records, lookups };
}

interface AnalysisCell {
  id: string;
  cost?: { unrecorded_usd?: number; unrecorded?: { usd: number; usd_reserved?: number } };
  safety_stops?: { trial_ids?: string[] };
}

function analysedCosts(root: string, entry: Entry, records: TrialRecord[], lookups: Set<string>) {
  const pc = entry.paired_cost!;
  const base = dirname(entry.report);
  const found = pc.analysis ? pc.analysis.path.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], readResults(root)(join(base, pc.analysis.file))) : [];
  if (!Array.isArray(found)) throw new Error(`${entry.run_id}: paired_cost.analysis names no list of cells`);
  const analysed = found as AnalysisCell[];
  const stops = new Set(analysed.flatMap((c) => c.safety_stops?.trial_ids ?? []));
  const cells = perTaskCosts(entry.cells, records, lookups, pc.timeout_rule, pc.extra_usd ?? [], stops);
  for (const c of analysed) {
    const tasks = Object.values(cells[c.id] ?? {}), nested = c.cost?.unrecorded;
    const u = nested ? nested.usd - (nested.usd_reserved ?? 0) : c.cost?.unrecorded_usd;
    if (u !== undefined && (!Number.isFinite(u) || u < 0)) throw new Error(`${entry.run_id}: invalid unrecorded cost for ${c.id}`);
    if (!tasks.length || !u) continue;
    const total = tasks.reduce((s, t) => s + t.usd, 0);
    for (const t of tasks) t.usd += u * (total > 0 ? t.usd / total : 1 / tasks.length);
  }
  return { cells, stops };
}

/** The committed table's text for one entry, computed from its trial records. */
export function pairedCostTable(root: string, entry: Entry): string {
  const pc = entry.paired_cost!;
  const base = dirname(entry.report);
  const { records, lookups } = entryRecords(root, entry);
  const { cells } = analysedCosts(root, entry, records, lookups);
  const files = [pc.trials].flat();
  const from = files.length === 1 ? join(base, files[0]!) : `the ${files.length} trial record files the ${entry.run_id} entry lists under ${base}`;
  return JSON.stringify({ schema: PAIRED_COST_SCHEMA, run_id: entry.run_id, note: `generated by scripts/scoreboard/paired-cost.ts from ${from}${pc.correction ? `, after the ${pc.correction.label}${pc.correction.cut ? ` and the ${pc.correction.cut.label}` : ''}` : ''}; do not edit by hand`, cells }, null, 2) + '\n';
}

export function pairedCostConfigDigest(entry: Entry): string {
  const pc = entry.paired_cost!;
  return createHash('sha256').update(JSON.stringify({
    run_id: entry.run_id,
    cells: entry.cells.map((c) => c.id),
    trials: pc.trials,
    timeout_rule: pc.timeout_rule,
    lookup_fails: pc.lookup_fails ?? null,
    extra_usd: pc.extra_usd ?? [],
    correction: pc.correction ?? null,
    analysis: pc.analysis ?? null,
  })).digest('hex');
}

/** Verifies an archived regrade entry's committed paired-cost table, pinned config/manifest digests, and live per-task USD totals from retained trial records and reservation logs. */
export function verifyArchivedPairedCostTable(root: string, entry: Entry): string[] {
  const pc = entry.paired_cost!;
  const problems: string[] = [];
  const tableRel = pairedCostPath(entry.run_id);
  const tablePath = join(root, tableRel);
  if (!existsSync(tablePath)) return [`missing committed table ${tableRel} for archived run ${entry.run_id}`];
  const rawTable = readFileSync(tablePath, 'utf8');
  if (!pc.archived_table_sha256) {
    problems.push(`${entry.run_id}: paired_cost.archived_table_sha256 is required while its regrade trials are archived`);
  } else {
    const gotTable = createHash('sha256').update(rawTable).digest('hex');
    if (gotTable !== pc.archived_table_sha256) {
      problems.push(`${tableRel}: sha256 ${gotTable} does not match pinned archived_table_sha256 ${pc.archived_table_sha256}`);
    }
  }
  if (!pc.archived_config_sha256) {
    problems.push(`${entry.run_id}: paired_cost.archived_config_sha256 is required while its regrade trials are archived`);
  } else {
    const gotCfg = pairedCostConfigDigest(entry);
    if (gotCfg !== pc.archived_config_sha256) {
      problems.push(`${entry.run_id}: paired_cost config digest ${gotCfg} does not match pinned archived_config_sha256 ${pc.archived_config_sha256}`);
    }
  }
  const base = dirname(entry.report);
  const files = [pc.trials].flat();
  const resDir = join(root, base, dirname(files[0]!));
  const manifestPath = join(resDir, 'trials.manifest.json');
  if (!pc.archived_trials_tree_sha256) {
    problems.push(`${entry.run_id}: paired_cost.archived_trials_tree_sha256 is required while its regrade trials are archived`);
  } else if (!existsSync(manifestPath)) {
    problems.push(`${entry.run_id}: missing ${relative(root, manifestPath)}`);
  } else {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialsManifest;
    const mErrs = validateTrialsManifest(manifest);
    if (mErrs.length) problems.push(`${relative(root, manifestPath)}: ${mErrs.join('; ')}`);
    else if (manifest.tree_sha256 !== pc.archived_trials_tree_sha256) {
      problems.push(`${relative(root, manifestPath)}: tree_sha256 ${manifest.tree_sha256} does not match pinned archived_trials_tree_sha256 ${pc.archived_trials_tree_sha256}`);
    }
  }
  // Recompute per-task USD totals and scored trial counts from the still-committed trials.jsonl and reservation logs.
  try {
    const read = readResults(root);
    const rawRecords = files.flatMap((f) => {
      const r = read(join(base, f));
      if (!Array.isArray(r)) throw new Error(`${entry.run_id}: ${f} is not a list of trial records`);
      return r as TrialRecord[];
    });
    const lf = pc.lookup_fails ? (read(join(base, pc.lookup_fails)) as { trial_ids?: string[] } | string[]) : [];
    const lookups = new Set(Array.isArray(lf) ? lf : lf.trial_ids ?? []);
    const records = pc.correction && (pc.correction.reservations || pc.correction.cut)
      ? corrected(root, resDir, rawRecords, { ...pc.correction, regrade: undefined })
      : rawRecords;
    const { cells: liveCells, stops } = analysedCosts(root, entry, records, lookups);
    const byLex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const grouped = new Map<string, Map<string, TrialRecord[]>>();
    for (const t of records) {
      if (!liveCells[t.cell]) continue;
      let cellTasks = grouped.get(t.cell);
      if (!cellTasks) grouped.set(t.cell, cellTasks = new Map());
      let ts = cellTasks.get(t.task);
      if (!ts) cellTasks.set(t.task, ts = []);
      ts.push(t);
    }
    const committed = JSON.parse(rawTable) as { cells: Record<string, Record<string, { usd: number; solves: number; scored: number; outcomes?: string }>> };
    const liveIds = Object.keys(liveCells).sort();
    const committedIds = Object.keys(committed.cells ?? {}).sort();
    if (JSON.stringify(liveIds) !== JSON.stringify(committedIds)) {
      problems.push(`${tableRel}: cell list does not match retained trial records`);
    } else {
      for (const cid of liveIds) {
        const lt = liveCells[cid]!, ct = committed.cells[cid]!;
        const ltKeys = Object.keys(lt).sort(), ctKeys = Object.keys(ct).sort();
        if (JSON.stringify(ltKeys) !== JSON.stringify(ctKeys)) {
          problems.push(`${tableRel}: task list for ${cid} does not match retained trial records`);
          continue;
        }
        for (const tid of ltKeys) {
          const liveCell = lt[tid]!;
          const commCell = ct[tid]!;
          if (liveCell.usd !== commCell.usd || liveCell.scored !== commCell.scored) {
            problems.push(`${tableRel}: ${cid}/${tid} cost/scored (usd=${commCell.usd}, scored=${commCell.scored}) differs from retained records (usd=${liveCell.usd}, scored=${liveCell.scored})`);
          }
          const liveOut = liveCell.outcomes ?? '';
          const commOut = commCell.outcomes;
          if (typeof commOut !== 'string' || commOut.length !== liveOut.length || !/^[01.]*$/.test(commOut)) {
            problems.push(`${tableRel}: ${cid}/${tid} outcomes (${String(commOut)}) do not match retained attempt structure (${liveOut})`);
            continue;
          }
          let ones = 0, scoredCount = 0;
          let excludedMismatch = false;
          for (let i = 0; i < commOut.length; i++) {
            const c = commOut[i]!;
            const l = liveOut[i]!;
            if ((c === '.') !== (l === '.')) excludedMismatch = true;
            if (c === '1') { ones++; scoredCount++; }
            else if (c === '0') scoredCount++;
          }
          if (excludedMismatch) {
            problems.push(`${tableRel}: ${cid}/${tid} excluded attempt slots in outcomes (${commOut}) differ from retained records (${liveOut})`);
          }
          if (scoredCount !== commCell.scored || ones !== commCell.solves) {
            problems.push(`${tableRel}: ${cid}/${tid} outcomes (${commOut}) disagree with solves=${commCell.solves}/scored=${commCell.scored}`);
          }
          if (!pc.correction?.regrade && (commCell.solves !== liveCell.solves || commOut !== liveOut)) {
            problems.push(`${tableRel}: ${cid}/${tid} outcomes (${commOut}) differ from retained records (${liveOut})`);
          }
          const ts = grouped.get(cid)?.get(tid) ?? [];
          const suffixed = ts.every((t) => ATTEMPT_SUFFIX.test(t.trial_id));
          const ordered = suffixed ? ts : [...ts].sort((a, b) => byLex(a.started_at ?? '', b.started_at ?? '') || byLex(a.trial_id, b.trial_id));
          ordered.forEach((t, idx) => {
            if (t.termination !== 'harness_error' && !lookups.has(t.trial_id) && !stops.has(t.trial_id)) return;
            const n = suffixed ? Number(ATTEMPT_SUFFIX.exec(t.trial_id)![1]) : idx + 1;
            if (liveOut[n - 1] === '.') return;
            if (commOut[n - 1] !== '0') {
              const why = t.termination === 'harness_error' ? 'harness_error' : 'lookup fail';
              problems.push(`${tableRel}: ${cid}/${tid} attempt ${n} is ${why} in retained records, but committed outcomes has '${commOut[n - 1] ?? ''}'`);
            }
          });
        }
      }
    }
  } catch (err) {
    problems.push(`${entry.run_id}: could not verify retained cost inputs: ${(err as Error).message}`);
  }
  return problems;
}

if (import.meta.main) {
  const root = join(import.meta.dir, '..', '..');
  const check = process.argv.includes('--check');
  const stale: string[] = [];
  const archived: string[] = [];
  for (const e of loadEntries(root).filter((x) => x.paired_cost)) {
    const p = join(root, pairedCostPath(e.run_id));
    let want: string;
    try {
      want = pairedCostTable(root, e);
    } catch (err) {
      if (err instanceof ArchivedTrialsError) {
        const problems = verifyArchivedPairedCostTable(root, e);
        if (problems.length) {
          console.error(`paired-cost: ${problems.join('; ')}`);
          process.exit(1);
        }
        archived.push(e.run_id);
        continue;
      }
      throw err;
    }
    if (!check) { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, want); continue; }
    if (!existsSync(p) || readFileSync(p, 'utf8') !== want) stale.push(relative(root, p));
  }
  if (stale.length) { console.error(`paired-cost: out of date: ${stale.join(', ')}; run bun scripts/scoreboard/paired-cost.ts, then bun scripts/scoreboard/build.ts`); process.exit(1); }
  const note = archived.length ? ` (verified pinned archived: ${archived.join(', ')})` : '';
  console.log((check ? 'paired-cost: up to date' : 'paired-cost: wrote docs/scoreboard/paired-cost/') + note);
}
