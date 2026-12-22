#!/usr/bin/env bun
// The preregistered analysis of the QM follow-up to the frontier shootout (frontier-shootout-2026-11-qm): QM
// against the shootout's third-party harnesses on the same model, on QM's per-shard results and the shootout's merged
// records as published.
//
//   bun scripts/frontier-harbor/qm-shootout.ts --spec <analysis-spec.json> [--qm <QM shards dir>] [--shootout <shootout shards dir>] [--out <dir>]
//
// --qm defaults to the spec's qm_results and --shootout to its shootout.results, both relative to the repository root.
// Writes analysis.json and analysis.md to --out (default --qm). The rules, from the preregistration's "The calls" and
// "What the result changes":
//
// - Scoring, pairing, tests and labels are shootout.ts's, unchanged: pairCells pairs QM's cell with one comparator
//   harness's cell per task over the attempts scored in both; callStats pools over the comparator harnesses, each
//   harness counting the same; family Holm-adjusts the difference and the 10-point non-inferiority tests; labelOf labels.
//   In shootout.ts's terms the comparator harness is side A and QM is side B, so d is QM minus the comparators.
// - The comparators are read as shootout.ts reads them: its amendment 6 view for Hermes (truncation recovery), its
//   published records (amendment 22 applied at its merge) and its safety-stop rule (a stop is a fail; each call is also
//   given with the stopped trials left out).
// - Families: the primary call (Opus, QM against the mean of Hermes, OpenClaw and Pi) alone; the secondary call (Carbon,
//   the same, confounded by the route) alone; and each model's three per-harness readings, Holm over 3.
// - Descriptive, no test: QM against each model's own harness, and within QM each other model minus Opus, paired by task.
// - A model the spec lists under left_out has no QM records read and no call; it is reported as left out, with its reason.
// - Every cell a call names must have records, or the analysis stops. hand_counted_stops lists trial ids whose provider
//   safety stop the proxy's stop signal missed (amendment 4), each counted as a stop like a flagged one.
// - Decisions: "better" (either form) recommends QM on that model; "within 10 points" (either form) with the mean call's
//   cost ratio 95% range wholly below 1 recommends QM as the cheaper choice; "within 10 points" otherwise gives rows with
//   no recommendation; "behind" gives rows and an issue for QM's owners listing every task QM failed on all its scored
//   tries where at least two of the three comparator harnesses passed at least once (a task Carbon reads "behind" on joins it
//   only where Opus's QM cell also failed every scored try); "can't tell" gives rows with the smallest detectable difference. Only Opus can
//   recommend or open the issue. Carbon's rows carry the route note; GPT-6.2 Sol is read within QM only.
// - Output: analysis.json's cells is every cell's stats in one flat list (QM's, then the comparators', then the own
//   harness's, model by model), which the scoreboard entry reads, and cells_by_model groups their ids by model.
// - Which shootout rows QM changes: for each model, QM's per-harness labels against each of the three harnesses, with
//   every cell's pass rate and interval. No rank is computed, and no shootout label changes.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { trialValue, type TimeoutRule } from '../matrix-analysis.ts';
import { callStats, cellStats, checkTimeoutRule, family, loadShootout, pairCells, SHOOTOUT_TIMEOUT_RULE, type Label, type ShootoutCell, type ShootoutSpec } from './shootout.ts';
import type { FrontierTrialRecord } from './to-trials.ts';

type Rec = FrontierTrialRecord;
type Facts = Parameters<typeof pairCells>[2];
type Pairs = Map<string, ReturnType<typeof pairCells>>;

export interface QmModel {
  id: string; label: string; role: 'primary' | 'secondary' | 'within_qm';
  qm_cell: string; qm_shard: string; comparators: string[]; own_harness?: string; note?: string;
}
export interface QmSpec {
  run_id: string; timeout_rule: TimeoutRule; seed: number; draws: number; alpha: number; margin: number; min_paired_tasks: number; safety_flag_share: number;
  qm_results: string; shootout: { results: string; spec: string };
  models: QmModel[]; left_out: Record<string, string>; within_qm_base: string;
  hand_counted_stops?: Record<string, string>;
}

const round = (x: number | null | undefined, d = 4) => (x === null || x === undefined || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);

/** The shootout.ts spec shape these functions read: the stats settings, and no calls of its own. */
export function statsSpec(spec: QmSpec, cells: ShootoutCell[] = []): ShootoutSpec {
  return { run_id: spec.run_id, timeout_rule: spec.timeout_rule, seed: spec.seed, draws: spec.draws, alpha: spec.alpha, margin: spec.margin, min_paired_tasks: spec.min_paired_tasks, safety_flag_share: spec.safety_flag_share, comparator: '', models: [], cells, primary: [], secondary: [], cross_tier: { harnesses: [] } };
}

/** Tasks QM failed on every scored try (at least one) where at least two of the comparator cells passed at least once. */
const scoreWith = (facts: Facts) => (r: Rec) => (facts.get(r.trial_id)?.stops.length ? 0 : trialValue(r as TrialRecord, SHOOTOUT_TIMEOUT_RULE));

/** The tasks a QM cell failed on every scored try. */
export function failedTasks(qm: Rec[], facts: Facts): string[] {
  const score = scoreWith(facts);
  return [...new Set(qm.map((r) => r.task!))].sort().filter((t) => {
    const mine = qm.filter((r) => r.task === t).map(score).filter((v) => v !== null);
    return mine.length > 0 && !mine.some((v) => v === 1);
  });
}

export function behindTasks(qm: Rec[], comparators: Rec[][], facts: Facts): string[] {
  const score = scoreWith(facts);
  return failedTasks(qm, facts).filter((t) => comparators.filter((c) => c.some((r) => r.task === t && score(r) === 1)).length >= 2);
}

export function analyzeQm(qm: Rec[], cmp: Rec[], facts: Facts, spec: QmSpec) {
  checkTimeoutRule(spec);
  const s = statsSpec(spec);
  const cellRecs = (id: string, from: Rec[]) => from.filter((r) => r.cell === id);
  const run = spec.models.filter((m) => !(m.id in spec.left_out));
  const harnessOf = (cell: string) => cell.slice(cell.indexOf('-') + 1);
  const pairs = (m: QmModel, cells: string[], dropStops: boolean) => new Map(cells.map((c) => [harnessOf(c), pairCells(cellRecs(m.qm_cell, qm), cellRecs(c, cmp), facts, dropStops)] as const).filter(([, p]) => p.size > 0));
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const exact = (p: Pairs) => {
    const tasks = [...new Set([...p.values()].flatMap((m) => [...m.keys()]))];
    if (!tasks.length) return {};
    const per = tasks.map((t) => [...p.values()].map((m) => m.get(t)).filter((x) => x !== undefined));
    return { model_mean: round(avg(per.map((hs) => avg(hs.map((h) => h.b)))), 6), comparator_mean: round(avg(per.map((hs) => avg(hs.map((h) => h.a)))), 6) };
  };
  const both = (m: QmModel, calls: Array<{ id: string; cells: string[] }>) => {
    const ks = calls.map((c) => ({ id: c.id, model: m.id, set: 'tb' as const, harnesses: c.cells.map(harnessOf) }));
    const cellsOf = new Map(calls.map((c) => [c.id, c.cells]));
    return {
      with_stops: family(ks, (k) => callStats(pairs(m, cellsOf.get(k.id)!, false), s), s).map((o) => ({ ...o, ...exact(pairs(m, cellsOf.get(o.id)!, false)) })),
      without_stops: family(ks, (k) => callStats(pairs(m, cellsOf.get(k.id)!, true), s), s).map((o) => ({ ...o, ...exact(pairs(m, cellsOf.get(o.id)!, true)) })),
    };
  };
  const tested = run.filter((m) => m.role !== 'within_qm');
  const missing = run.flatMap((m) => [m.qm_cell, ...(m.role === 'within_qm' ? [] : [...m.comparators, ...(m.own_harness ? [m.own_harness] : [])])]).filter((id) => ![...qm, ...cmp].some((r) => r.cell === id));
  if (missing.length) throw new Error('cells with no records: ' + missing.join(', ') + '; a call never runs on fewer harnesses than it names');
  const calls = Object.fromEntries(tested.map((m) => [m.id, both(m, [{ id: m.id + '/qm-vs-mean', cells: m.comparators }])]));
  const perHarness = Object.fromEntries(tested.map((m) => [m.id, both(m, m.comparators.map((c) => ({ id: m.id + '/qm-vs-' + harnessOf(c), cells: [c] })))]));
  const descriptive = (id: string, model: string, harnesses: string[], p: Pairs) => {
    const o = { ...family([{ id, model, set: 'tb', harnesses }], () => callStats(p, s), s)[0]!, ...exact(p) };
    return { id: o.id, model: o.model, harnesses: o.harnesses, tasks_paired: o.tasks_paired, qm_mean: o.model_mean, comparator_mean: o.comparator_mean, delta: o.delta, ci95: o.ci95, cost_ratio: o.cost_ratio };
  };
  const ownHarness = tested.filter((m) => m.own_harness).map((m) => descriptive(m.id + '/qm-vs-' + harnessOf(m.own_harness!), m.id, [harnessOf(m.own_harness!)], pairs(m, [m.own_harness!], false)));
  const base = run.find((m) => m.id === spec.within_qm_base);
  const withinQm = base ? run.filter((m) => m !== base).map((m) => descriptive(m.id + '-minus-' + base.id + '/qm', m.id, ['qm'], new Map([['qm', pairCells(cellRecs(m.qm_cell, qm), cellRecs(base.qm_cell, qm), facts, false)]]))) : [];
  const cellOf = (id: string, m: QmModel, isQm: boolean) => cellStats({ id, model: m.id, harness: isQm ? 'qm' : harnessOf(id), set: 'tb', shard: isQm ? m.qm_shard : '' }, undefined, cellRecs(id, isQm ? qm : cmp), facts, s);
  const byModel = spec.models.map((m) => ({
    model: m.id,
    qm: m.id in spec.left_out ? null : cellOf(m.qm_cell, m, true),
    comparators: m.comparators.map((c) => cellOf(c, m, false)),
    own_harness: m.own_harness ? cellOf(m.own_harness, m, false) : null,
  }));
  const cells = byModel.flatMap((m) => [m.qm, ...m.comparators, m.own_harness].filter((c): c is NonNullable<typeof c> => c !== null).map((c) => ({ ...c, model: m.model })));
  const cellsByModel = byModel.map((m) => ({ model: m.model, qm: m.qm?.id ?? null, comparators: m.comparators.map((c) => c.id), own_harness: m.own_harness?.id ?? null }));
  const behind = Object.fromEntries(tested.map((m) => [m.id, behindTasks(cellRecs(m.qm_cell, qm), m.comparators.map((c) => cellRecs(c, cmp)), facts)]));
  const secondary = tested.find((x) => x.role === 'secondary');
  const decisions = spec.models.map((m) => {
    const base = { model: m.id, label: m.label, role: m.role, note: m.note ?? null };
    if (m.id in spec.left_out) return { ...base, left_out: spec.left_out[m.id]!, reading: null, outcome: 'left out', ranking_row: false, issue_tasks: [] as string[] };
    if (m.role === 'within_qm') return { ...base, left_out: null, reading: null, outcome: 'within QM only', ranking_row: false, issue_tasks: [] as string[] };
    const c = calls[m.id]!.with_stops[0]!;
    const cheaper = c.cost_ratio?.ci95 ? (c.cost_ratio.ci95[1] ?? Infinity) < 1 : false;
    const within = c.label.startsWith('within 10');
    const better = c.label === 'better' || c.label === 'better, by less than 10';
    const decides = m.role === 'primary';
    const outcome = !decides ? 'rows only (' + m.role + ', never recommends or opens an issue on its own)'
      : better ? 'recommended' : within && cheaper ? 'recommended as the cheaper choice' : within ? 'rows, no recommendation'
      : c.label === 'behind' ? "rows, no recommendation; issue for QM's owners" : 'rows only, with the smallest detectable difference';
    const issue = decides && c.label === 'behind' ? [...new Set([...behind[m.id]!, ...(secondary ? behind[secondary.id]!.filter((t) => failedTasks(cellRecs(m.qm_cell, qm), facts).includes(t)) : [])])].sort() : [];
    return { ...base, left_out: null, reading: { id: c.id, label: c.label as Label, delta: c.delta, ci95: c.ci95, smallest_detectable: c.smallest_detectable, cost_ratio: c.cost_ratio }, outcome, ranking_row: decides && (better || within), issue_tasks: issue };
  });
  const shootoutRows = tested.map((m) => {
    const cs = byModel.find((x) => x.model === m.id)!;
    return {
      model: m.id,
      per_harness: perHarness[m.id]!.with_stops.map((c) => ({ harness: c.harnesses[0]!, label: c.label, delta: c.delta, ci95: c.ci95 })),
      pass_rates: [cs.qm!, ...cs.comparators].map((x) => ({ cell: x.id, harness: x.harness, estimate: round(x.pass_rate?.estimate, 6), ci95: x.pass_rate?.ci95 ? [round(x.pass_rate.ci95[0], 6), round(x.pass_rate.ci95[1], 6)] : null })),
      shootout_labels_changed: false,
    };
  });
  return { run_id: spec.run_id, rules: { seed: spec.seed, draws: spec.draws, alpha: spec.alpha, margin: spec.margin, min_paired_tasks: spec.min_paired_tasks }, qm_trials: qm.length, decisions, calls, per_harness: perHarness, own_harness: ownHarness, within_qm: withinQm, behind_candidates: behind, shootout_rows: shootoutRows, cells_by_model: cellsByModel, cells };
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : (x * 100).toFixed(1) + '%');
const pts = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1));
const ci = (c: unknown) => (Array.isArray(c) ? '[' + pts(c[0]) + ', ' + pts(c[1]) + ']' : '');
const usd = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : '$' + x.toFixed(2));
const ratio = (r: { ratio: number | null; ci95: Array<number | null> | null } | null | undefined) => (r?.ratio == null ? 'n/a' : r.ratio.toFixed(2) + 'x' + (r.ci95 ? ' [' + r.ci95[0]!.toFixed(2) + ', ' + r.ci95[1]!.toFixed(2) + ']' : ''));

export function renderQm(a: ReturnType<typeof analyzeQm>, spec: QmSpec): string {
  const label = (id: string) => spec.models.find((m) => m.id === id)?.label ?? id;
  const out = ['# ' + a.run_id + ": QM against the shootout's harnesses on the same model", '', "d is QM's pass rate minus the comparator harnesses' (each harness counted the same), per task, in points, with its 95% task-bootstrap interval. Labels and tests are shootout.ts's (the shootout's amendment 27). \"Without stops\" leaves out the trials with a provider safety-filter stop.", ''];
  out.push('## Decisions (what each result changes)', '', '| Model | Role | Reading | d [95% CI] | Cost per solve, QM over the three | Outcome | Ranking row | Note |', '|---|---|---|---|---|---|---|---|');
  for (const d of a.decisions) out.push('| ' + d.label + ' | ' + d.role + ' | ' + (d.left_out ? 'left out: ' + d.left_out : d.reading ? d.reading.label : 'n/a') + ' | ' + (d.reading ? pts(d.reading.delta) + ' ' + ci(d.reading.ci95) : '') + ' | ' + (d.reading ? ratio(d.reading.cost_ratio) : '') + ' | ' + d.outcome + ' | ' + (d.ranking_row ? 'yes' : 'no') + ' | ' + (d.note ?? '') + ' |');
  out.push('');
  const table = (title: string, rows: { with_stops: ReturnType<typeof family>; without_stops: ReturnType<typeof family> }) => {
    out.push('### ' + title, '', '| Call | Harnesses | Tasks | QM / comparators | d [95% CI] | Smallest detectable (alpha / first Holm step) | Holm p: difference / within 10 | Label | Label without stops | Cost per solve, QM over comparators |', '|---|---|---|---|---|---|---|---|---|---|');
    rows.with_stops.forEach((c, i) => out.push('| ' + c.id + ' | ' + c.harnesses.join(', ') + ' | ' + c.tasks_paired + ' | ' + pct(c.model_mean) + ' / ' + pct(c.comparator_mean) + ' | ' + pts(c.delta) + ' ' + ci(c.ci95) + ' | ' + pts(c.smallest_detectable?.at_alpha).replace('+', '') + ' / ' + pts(c.smallest_detectable?.at_first_holm_step).replace('+', '') + ' | ' + c.holm_p_difference + ' / ' + c.holm_p_noninferiority + ' | ' + c.label + ' | ' + rows.without_stops[i]!.label + ' | ' + ratio(c.cost_ratio) + ' |'));
    out.push('');
  };
  out.push('## Calls', '');
  for (const [m, rows] of Object.entries(a.calls)) table(label(m) + ': QM against the mean of the three harnesses', rows);
  out.push('## Per-harness readings (Holm within each model)', '');
  for (const [m, rows] of Object.entries(a.per_harness)) table(label(m) + ': QM against each harness', rows);
  out.push('## Descriptive, no test', '', '| Reading | Tasks | QM / other | d [95% CI] | Cost per solve ratio |', '|---|---|---|---|---|');
  for (const c of [...a.own_harness, ...a.within_qm]) out.push('| ' + c.id + ' | ' + c.tasks_paired + ' | ' + pct(c.qm_mean) + ' / ' + pct(c.comparator_mean) + ' | ' + pts(c.delta) + ' ' + ci(c.ci95) + ' | ' + ratio(c.cost_ratio) + ' |');
  out.push('', '## Which shootout rows QM changes', '', "QM's place among the three harnesses on each model is its per-harness labels above; no rank is computed and no shootout label changes.", '');
  for (const r of a.shootout_rows) out.push('- ' + label(r.model) + ': ' + r.per_harness.map((h) => 'against ' + h.harness + ' ' + h.label + ' (' + pts(h.delta) + ' ' + ci(h.ci95) + ')').join('; ') + '. Pass rates: ' + r.pass_rates.map((p) => p.harness + ' ' + pct(p.estimate) + (p.ci95 ? ' [' + pct(p.ci95[0]) + ', ' + pct(p.ci95[1]) + ']' : '')).join(', ') + '.');
  out.push('', '## Cells', '', '| Cell | Model | Pass rate [95% CI] | Scored / recorded | Left out (class: trials) | Timeouts (share, passed) | Harness errors | Safety stops (share) | Spend | Cost per solve [95% CI] | Median minutes |', '|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of a.cells) {
    out.push('| ' + c.id + ' | ' + label(c.model) + ' | ' + pct(c.pass_rate?.estimate) + ' ' + (c.pass_rate?.ci95 ? '[' + pct(c.pass_rate.ci95[0]) + ', ' + pct(c.pass_rate.ci95[1]) + ']' : '') + ' | ' + c.scored + ' / ' + c.recorded + ' | ' + (Object.entries(c.infra_classes).map(([k, v]) => k + ': ' + v).join(', ') || 'none') + ' | ' + c.timeouts.trials + ' (' + pct(c.timeouts.share) + ', ' + c.timeouts.passed + ') | ' + c.harness_errors.trials + ' | ' + c.safety_stops.trials + ' (' + pct(c.safety_stops.share) + ') | ' + usd(c.cost.usd) + ' | ' + usd(c.cost.per_solve.usd) + (c.cost.per_solve.ci95 ? ' [' + usd(c.cost.per_solve.ci95[0]) + ', ' + usd(c.cost.per_solve.ci95[1]) + ']' : '') + ' | ' + (c.wall_minutes_median ?? 'n/a') + ' |');
  }
  const issue = a.decisions.filter((d) => d.issue_tasks.length);
  if (issue.length) out.push('', "## Tasks for the issue to QM's owners", '', ...issue.map((d) => '- ' + d.label + ': ' + d.issue_tasks.join(', ')));
  return out.join('\n') + '\n';
}

/** QM's records and the comparators' (the shootout's amendment 6 view), with the safety-stop facts of both. */
export function loadQm(qmDir: string, shootoutDir: string, spec: QmSpec, shootoutSpec: ShootoutSpec, opts: { allowMissingUsage?: boolean } = {}) {
  const run = spec.models.filter((m) => !(m.id in spec.left_out));
  const qmCells = run.map((m) => ({ id: m.qm_cell, model: m.id, harness: 'qm', set: 'tb' as const, shard: m.qm_shard }));
  const wanted = new Set(spec.models.flatMap((m) => [...m.comparators, ...(m.own_harness ? [m.own_harness] : [])]));
  const cmpCells = shootoutSpec.cells.filter((c) => wanted.has(c.id));
  if (cmpCells.length !== wanted.size) throw new Error('comparator cells missing from the shootout spec: ' + [...wanted].filter((w) => !cmpCells.some((c) => c.id === w)).join(', '));
  const q = loadShootout(qmDir, statsSpec(spec, qmCells), opts);
  const c = loadShootout(shootoutDir, { ...shootoutSpec, cells: cmpCells }, opts);
  const facts: Facts = new Map([...c.facts, ...q.facts]);
  for (const [id, why] of Object.entries(spec.hand_counted_stops ?? {})) facts.set(id, { openrouter_usd: 0, ...facts.get(id), stops: [...(facts.get(id)?.stops ?? []), 'hand-counted: ' + why] });
  return { qm: q.truncation.records, cmp: c.truncation.records, facts };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (n: string) => {
    const i = argv.indexOf(n);
    if (i < 0) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) { console.error(n + ' needs a value'); process.exit(2); }
    return v;
  };
  const root = new URL('../..', import.meta.url).pathname;
  const spec = JSON.parse(readFileSync(resolve(arg('--spec') ?? (console.error('--spec is required'), process.exit(2))), 'utf8')) as QmSpec;
  const qmDir = resolve(arg('--qm') ?? join(root, spec.qm_results));
  const shootoutDir = resolve(arg('--shootout') ?? join(root, spec.shootout.results));
  const shootoutSpec = JSON.parse(readFileSync(join(root, spec.shootout.spec), 'utf8')) as ShootoutSpec;
  const out = resolve(arg('--out') ?? (console.error('--out is required'), process.exit(2)));
  let loaded: ReturnType<typeof loadQm>;
  try {
    checkTimeoutRule(spec);
    loaded = loadQm(qmDir, shootoutDir, spec, shootoutSpec, { allowMissingUsage: argv.includes('--allow-missing-usage') });
  } catch (e) {
    console.error('qm-shootout: ' + (e as Error).message);
    process.exit(2);
  }
  const { qm, cmp, facts } = loaded;
  const a = analyzeQm(qm, cmp, facts, spec);
  if (!existsSync(out)) mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'analysis.json'), JSON.stringify(a, (k, v) => (k === 'bootstrap' || k === 'stats' ? undefined : v), 1) + '\n');
  writeFileSync(join(out, 'analysis.md'), renderQm(a, spec));
  console.log('QM_ANALYSIS: ' + spec.run_id + ': ' + qm.length + ' QM records, ' + cmp.length + ' comparator records; ' + a.decisions.map((d) => d.model + ' ' + (d.reading?.label ?? d.outcome)).join(', ') + '; wrote ' + out);
}
