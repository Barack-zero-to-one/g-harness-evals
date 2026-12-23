#!/usr/bin/env bun
// The preregistered analysis of the frontier coding-model shootout (frontier-shootout-2026-11): each model
// against Claude Opus 5.5 in the same harness, on the per-shard results that shootout-merge.ts writes.
//
//   bun scripts/frontier-harbor/shootout.ts --results <merged dir> --spec <analysis-spec.json> [--lookup-fails <file>] [--out <dir>]
//
// Reads <results>/<shard>/trials.jsonl for every cell of the spec, and every proxy-usage.ndjson under <results>/<shard>/
// (merge-stages.ts copies each stage's log to shards/<name>/<label>/). Writes analysis.json, analysis.md,
// analysis-original-rule.json and analysis-original-rule.md to --out (default --results). The rules, from the
// preregistration's "The calls" and its amendments:
//
// - Scoring: matrix-analysis.ts trialValue. A pass is a passing grade with no consent violation; harness_error (a
//   safety-filter stop included) is a fail; model_error, infra_error and exam_fault are left out of their pair.
// - Amendment 6: a Hermes cell's effort_mismatch trial is scored when Hermes's thinking-only truncation recovery lowered
//   the effort (truncation-recovery.ts, from the usage logs; request captures where kept). analysis.json uses it, and
//   analysis-original-rule.json holds the same analysis under the original rule.
// - d is the model's pass rate minus Opus's, per task: in one harness, the mean over the attempts scored in both cells
//   (an attempt left out of one cell drops from the other); pooled over harnesses, the mean over the harnesses where the
//   task paired, so each harness counts the same. runner/stats/paired.ts clusteredPairedDelta with the task as the
//   cluster gives the 95% bootstrap interval (draws and seed from the spec) and the sign-flip p.
// - Two tests per call, each Holm-adjusted over its family: the difference (two-sided sign-flip p) and non-inferiority at
//   the spec's margin (nonInferiorityP, the bootstrap share of draws at or below minus the margin). Families: the
//   spec's primary calls, its secondary calls, and each model's per-harness readings. A call with fewer than
//   min_paired_tasks paired tasks, or whose bootstrap is empty, is not tested and counts as p = 1.
// - Labels (amendment 27): the difference test passes with the model ahead: "better", or "better, by less than 10"
//   when the 95% interval's upper end is under the margin; the difference test passes with Opus ahead: "within 10
//   points" when non-inferiority also passes, else "behind"; only non-inferiority passes: "within 10 points", with
//   ", no measurable difference" when the interval includes 0; neither: "can't tell", with the smallest detectable
//   difference (powerNote, 80% power, at alpha and at the family's first Holm step).
// - Safety stops (R95): a trial is a stop when any of its usage lines carries the proxy's safety_stop
//   (runner/proxy/stops.ts), or xAI answered 403 with its refusal text. They count as fails (scoreOf), a passing
//   grade included, and so does a stop whose trial got no other answer and was recorded as no_model_response; every
//   call also gives its reading with the stopped trials left out.
// - Answer keys (correction of 2026-12-23): a trial --lookup-fails names ({ "trial_ids": [...] }) received its task's
//   reference solution or hidden tests before it finished, and counts as a fail. Its cost still counts.
// - Cost per solve: per cell, the recorded USD of every record (less usd_reserved, plus first_run_usd less
//   first_run_usd_reserved of a rerun its lease stopped) over its passes, with a task bootstrap interval, and per call the paired task bootstrap of the model's cost
//   per solve over Opus's on the paired tasks. A cell whose stage records to-trials.ts recover rebuilt also counts the
//   spend that stage's usage log holds for no record (amendment 7 section 3; the digest's unrecorded:<label> lines),
//   spread over the cell's records in proportion to their recorded USD, as analyze.ts spreads it over tasks. The OpenRouter-reported cost of each OpenRouter request is summed beside
//   it, and a model with a dated rate change in the spec (Carbon from 2026-12-01) gets its cost per solve at that rate.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { clusteredPairedDelta, holmAdjusted, nonInferiorityP, powerNote, type PairedDelta, type PairedItem } from '../../runner/stats/paired.ts';
import { costPerSolve, pairedCostRatio, taskBootstrapMean } from '../../runner/stats/frontier.ts';
import { TIMEOUT_RULE_PROBLEM, trialValue, withLookupFails, type TimeoutRule } from '../matrix-analysis.ts';
import type { FrontierTrialRecord, UsageLine } from './to-trials.ts';
import { applyTruncationRecovery, readUsageLines, usageFiles } from './truncation-recovery.ts';

export interface ShootoutModel { id: string; label: string; tier: 'comparator' | 'frontier' | 'near'; note?: string; rate_multiplier_from?: { date: string; multiplier: number } }
export interface ShootoutCell { id: string; model: string; harness: string; set: 'tb' | 'fresh'; shard: string; own_harness?: boolean }
export interface ShootoutCall { id: string; model: string; set: 'tb' | 'fresh'; harnesses: string[] }
export interface ShootoutSpec {
  run_id: string; timeout_rule: TimeoutRule; seed: number; draws: number; alpha: number; margin: number; min_paired_tasks: number; safety_flag_share: number;
  comparator: string; models: ShootoutModel[]; cells: ShootoutCell[]; primary: ShootoutCall[]; secondary: ShootoutCall[]; cross_tier: { harnesses: string[] };
}

/** The rule both shootout plans registered: a trial that hit its time limit keeps its hidden-test grade. The analyses
 *  refuse a spec that names another. */
export const SHOOTOUT_TIMEOUT_RULE: TimeoutRule = 'verifier_decides';
export function checkTimeoutRule(spec: { timeout_rule: TimeoutRule }): void {
  if (spec.timeout_rule !== SHOOTOUT_TIMEOUT_RULE) throw new Error(TIMEOUT_RULE_PROBLEM + '; this script scores ' + SHOOTOUT_TIMEOUT_RULE);
}

export const LABELS = ['better', 'better, by less than 10', 'within 10 points', 'within 10 points, no measurable difference', 'behind', "can't tell"] as const;
export type Label = (typeof LABELS)[number];
/** Most to least favourable to the model; the preregistration's "more cautious" reading of two is the later one. */
export const FAVOURABLE: Label[] = ['better', 'better, by less than 10', 'within 10 points, no measurable difference', 'within 10 points', "can't tell", 'behind'];

type Rec = FrontierTrialRecord & { frontier: FrontierTrialRecord['frontier'] & { first_run_usd?: number; first_run_usd_reserved?: number; replaced_usd?: number; unrecorded_usd?: number; unrecorded_usd_reserved?: number } };
const round = (x: number | null, d = 4) => (x === null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;

export function labelOf(x: { tested: boolean; delta: number; ci95: [number, number] | null; holm_p_difference: number; holm_p_noninferiority: number }, alpha: number, margin: number): Label {
  const diff = x.tested && x.holm_p_difference <= alpha, ni = x.tested && x.holm_p_noninferiority <= alpha;
  if (diff && x.delta > 0) return x.ci95 && x.ci95[1] < margin ? 'better, by less than 10' : 'better';
  if (diff && x.delta < 0) return ni ? 'within 10 points' : 'behind';
  if (ni) return x.ci95 && x.ci95[0] <= 0 && x.ci95[1] >= 0 ? 'within 10 points, no measurable difference' : 'within 10 points';
  return "can't tell";
}

/** The safety stop signals of one trial's usage lines (its Harbor trial name and its slot). */
export function stopSignals(lines: UsageLine[]): string[] {
  const out: string[] = [];
  for (const l of lines as Array<UsageLine & { safety_stop?: string; provider?: string; status?: number; error_body?: { error?: string } }>) {
    if (l.safety_stop) out.push(l.safety_stop);
    else if (l.provider === 'xai' && l.status === 403 && /can't help with that request/.test(String(l.error_body?.error ?? ''))) out.push('xai_403:refusal');
  }
  return out;
}

interface TrialFacts { stops: string[]; openrouter_usd: number; lookup?: boolean }
interface View { values: Map<string, 0 | 1 | null>; records: Map<string, Rec[]> }

/** A trial's score in the primary reading: trialValue, except that a safety-stopped trial is a fail whatever was recorded
 *  (a pass, or no_model_response when every answer was a refusal), as the preregistration counts stops (R95). A scored
 *  pass that received the answer key (--lookup-fails) is a fail; a trial left out of scoring stays out. */
const scoreOf = (r: Rec, facts: Map<string, TrialFacts>) => {
  const f = facts.get(r.trial_id);
  return f?.stops.length ? 0 : withLookupFails(r as TrialRecord, new Set(f?.lookup ? [r.trial_id] : []), SHOOTOUT_TIMEOUT_RULE);
};

function cellView(records: Rec[], facts: Map<string, TrialFacts>, dropStops: boolean): Map<string, Map<number, 0 | 1 | null>> {
  const byTask = new Map<string, Map<number, 0 | 1 | null>>();
  for (const r of records) {
    const v = dropStops && facts.get(r.trial_id)?.stops.length ? null : scoreOf(r, facts);
    const t = byTask.get(r.task!) ?? new Map<number, 0 | 1 | null>();
    t.set(r.frontier.attempt, v);
    byTask.set(r.task!, t);
  }
  return byTask;
}

const usdOf = (r: Rec) => (r.usage?.usd ?? 0) - ((r.usage as { usd_reserved?: number } | null)?.usd_reserved ?? 0) + (r.frontier.first_run_usd ?? 0) - (r.frontier.first_run_usd_reserved ?? 0) + (r.frontier.unrecorded_usd ?? 0);
const reservedOf = (r: Rec) => ((r.usage as { usd_reserved?: number } | null)?.usd_reserved ?? 0) + (r.frontier.first_run_usd_reserved ?? 0) + (r.frontier.unrecorded_usd_reserved ?? 0);

export function cellStats(cell: ShootoutCell, model: ShootoutModel | undefined, records: Rec[], facts: Map<string, TrialFacts>, spec: ShootoutSpec) {
  const opts = { seed: spec.seed, draws: spec.draws };
  const view = cellView(records, facts, false);
  const taskMeans = [...view.values()].map((a) => [...a.values()].filter((v): v is 0 | 1 => v !== null)).filter((v) => v.length).map(mean);
  const count = (f: (r: Rec) => string | null | undefined) => records.reduce<Record<string, number>>((o, r) => { const k = f(r); if (k) o[k] = (o[k] ?? 0) + 1; return o; }, {});
  const scored = records.filter((r) => scoreOf(r, facts) !== null);
  const passes = scored.filter((r) => scoreOf(r, facts) === 1).length;
  const timeouts = records.filter((r) => r.termination === 'timeout');
  const stopped = records.filter((r) => facts.get(r.trial_id)?.stops.length);
  const lookups = records.filter((r) => facts.get(r.trial_id)?.lookup).map((r) => r.trial_id).sort();
  const perTask = new Map<string, { usd: number; solves: number }>();
  for (const r of records) { const t = perTask.get(r.task!) ?? { usd: 0, solves: 0 }; t.usd += usdOf(r); t.solves += scoreOf(r, facts) === 1 ? 1 : 0; perTask.set(r.task!, t); }
  const cps = costPerSolve([...perTask.values()], opts);
  const orUsd = records.reduce((s, r) => s + (facts.get(r.trial_id)?.openrouter_usd ?? 0), 0);
  const walls = scored.map((r) => r.wall_ms ?? 0).sort((a, b) => a - b);
  const rate = model?.rate_multiplier_from;
  return {
    id: cell.id, model: cell.model, harness: cell.harness, set: cell.set, shard: cell.shard, own_harness: cell.own_harness ?? false,
    recorded: records.length, scored: scored.length, passes,
    pass_rate: taskMeans.length ? taskBootstrapMean(taskMeans, opts) : null,
    terminations: count((r) => r.termination), infra_classes: count((r) => (r.termination === 'infra_error' || r.termination === 'model_error' ? r.frontier.infra_class ?? r.termination : null)),
    timeouts: { trials: timeouts.length, share: round(timeouts.length / records.length), passed: timeouts.filter((r) => scoreOf(r, facts) === 1).length },
    harness_errors: { trials: records.filter((r) => r.termination === 'harness_error').length, with_passing_grade: records.filter((r) => r.termination === 'harness_error' && r.grade === 'pass').map((r) => r.trial_id) },
    ...(lookups.length ? { lookup_fails: lookups } : {}),
    safety_stops: { trials: stopped.length, share: round(stopped.length / records.length), flagged: stopped.length / records.length > spec.safety_flag_share, signals: stopped.reduce<Record<string, number>>((o, r) => { for (const s of new Set(facts.get(r.trial_id)!.stops)) o[s] = (o[s] ?? 0) + 1; return o; }, {}), passed: stopped.filter((r) => trialValue(r as TrialRecord, SHOOTOUT_TIMEOUT_RULE) === 1).length, trial_ids: stopped.map((r) => r.trial_id) },
    cost: {
      usd: round(cps.usd), usd_reserved: round(records.reduce((s, r) => s + reservedOf(r), 0)),
      ...(records.some((r) => r.frontier.unrecorded_usd !== undefined) ? { unrecorded_usd: round(records.reduce((s, r) => s + (r.frontier.unrecorded_usd ?? 0), 0)) } : {}),
      usd_replaced_runs: round(records.reduce((s, r) => s + (r.frontier.replaced_usd ?? 0), 0)),
      per_solve: { usd: round(cps.usd_per_solve), ci95: cps.ci95 ? [round(cps.ci95[0]), round(cps.ci95[1])] : null, note: cps.note },
      openrouter_reported_usd: orUsd ? round(orUsd) : null,
      openrouter_reported_per_solve: orUsd && passes ? round(orUsd / passes) : null,
      ...(rate ? { at_rate_from: { date: rate.date, multiplier: rate.multiplier, per_solve: round(cps.usd_per_solve === null ? null : cps.usd_per_solve * rate.multiplier), ci95: cps.ci95 ? [round(cps.ci95[0] * rate.multiplier), round(cps.ci95[1] * rate.multiplier)] : null } } : {}),
    },
    wall_minutes_median: walls.length ? round((walls.length % 2 ? walls[walls.length >> 1]! : (walls[(walls.length >> 1) - 1]! + walls[walls.length >> 1]!) / 2) / 60000, 1) : null,
  };
}

interface Paired { task: string; a: number; b: number; usd_a: number; solves_a: number; usd_b: number; solves_b: number }

/** One harness: the model cell against the comparator cell, per task over the attempts scored in both. */
export function pairCells(model: Rec[], comparator: Rec[], facts: Map<string, TrialFacts>, dropStops: boolean): Map<string, Paired> {
  const m = cellView(model, facts, dropStops), o = cellView(comparator, facts, dropStops);
  const usd = (rs: Rec[], task: string) => rs.filter((r) => r.task === task).reduce((s, r) => s + usdOf(r), 0);
  const out = new Map<string, Paired>();
  for (const [task, ma] of m) {
    const oa = o.get(task);
    if (!oa) continue;
    const kept = [...ma.keys()].filter((k) => ma.get(k) !== null && ma.get(k) !== undefined && oa.get(k) !== null && oa.get(k) !== undefined);
    if (!kept.length) continue;
    const b = kept.map((k) => ma.get(k)!), a = kept.map((k) => oa.get(k)!);
    out.set(task, { task, a: mean(a), b: mean(b), usd_a: usd(comparator, task), solves_a: a.reduce<number>((s, v) => s + v, 0), usd_b: usd(model, task), solves_b: b.reduce<number>((s, v) => s + v, 0) });
  }
  return out;
}

export function callStats(byHarness: Map<string, Map<string, Paired>>, spec: ShootoutSpec) {
  const tasks = new Set<string>();
  for (const p of byHarness.values()) for (const t of p.keys()) tasks.add(t);
  const items: PairedItem[] = [];
  const cost = [];
  for (const task of [...tasks].sort()) {
    const hs = [...byHarness.values()].map((p) => p.get(task)).filter((x): x is Paired => x !== undefined);
    items.push({ id: task, cluster: task, a: mean(hs.map((h) => h.a)), b: mean(hs.map((h) => h.b)) });
    cost.push({ task, usd_a: hs.reduce((s, h) => s + h.usd_a, 0), solves_a: hs.reduce((s, h) => s + h.solves_a, 0), usd_b: hs.reduce((s, h) => s + h.usd_b, 0), solves_b: hs.reduce((s, h) => s + h.solves_b, 0) });
  }
  const tested = items.length >= spec.min_paired_tasks;
  const stats: PairedDelta | null = items.length ? clusteredPairedDelta(items, { seed: spec.seed, draws: spec.draws }) : null;
  const usable = tested && stats !== null && stats.bootstrap.length > 0;
  return {
    tasks_paired: items.length, pairs_by_harness: Object.fromEntries([...byHarness].map(([h, p]) => [h, p.size])),
    tested: usable, stats,
    p_difference: usable ? stats!.p_two_sided : 1, p_noninferiority: usable ? nonInferiorityP(stats!, spec.margin, 'higher') ?? 1 : 1,
    cost_ratio: cost.length ? pairedCostRatio(cost, { seed: spec.seed, draws: spec.draws }) : null,
  };
}

type CallOut = ReturnType<typeof renderCall>;
function renderCall(id: string, model: string, set: string, harnesses: string[], c: ReturnType<typeof callStats>, holmDiff: number, holmNi: number, familySize: number, spec: ShootoutSpec) {
  const s = c.stats;
  const x = { tested: c.tested, delta: s?.delta ?? 0, ci95: s?.ci95 ?? null, holm_p_difference: holmDiff, holm_p_noninferiority: holmNi };
  return {
    id, model, set, harnesses, tasks_paired: c.tasks_paired, pairs_by_harness: c.pairs_by_harness, tested: c.tested,
    model_mean: round(s?.mean_b ?? null), comparator_mean: round(s?.mean_a ?? null), delta: round(s?.delta ?? null), ci95: s?.ci95 ? [round(s.ci95[0]), round(s.ci95[1])] : null,
    p_difference: round(c.p_difference, 6), holm_p_difference: round(holmDiff, 6), p_noninferiority: round(c.p_noninferiority, 6), holm_p_noninferiority: round(holmNi, 6),
    smallest_detectable: s ? { at_alpha: round(powerNote(s, { alpha: spec.alpha }).mde), at_first_holm_step: round(powerNote(s, { alpha: spec.alpha / familySize }).mde) } : null,
    label: labelOf(x, spec.alpha, spec.margin),
    cost_ratio: c.cost_ratio ? { ratio: round(c.cost_ratio.ratio), ci95: c.cost_ratio.ci95 ? [round(c.cost_ratio.ci95[0]), round(c.cost_ratio.ci95[1])] : null, note: c.cost_ratio.note } : null,
  };
}

export function family(calls: ShootoutCall[], byCall: (k: ShootoutCall) => ReturnType<typeof callStats>, spec: ShootoutSpec): CallOut[] {
  const stats = calls.map(byCall);
  const hd = holmAdjusted(stats.map((c) => c.p_difference)), hn = holmAdjusted(stats.map((c) => c.p_noninferiority));
  return calls.map((k, i) => renderCall(k.id, k.model, k.set, k.harnesses, stats[i]!, hd[i]!, hn[i]!, calls.length, spec));
}

export function analyzeShootout(records: Rec[], facts: Map<string, TrialFacts>, spec: ShootoutSpec) {
  checkTimeoutRule(spec);
  const byCell = new Map<string, Rec[]>();
  for (const r of records) byCell.set(r.cell, [...(byCell.get(r.cell) ?? []), r]);
  const cellOf = (model: string, harness: string, set: string) => spec.cells.find((c) => c.model === model && c.harness === harness && c.set === set && !c.own_harness);
  const recs = (c: ShootoutCell | undefined) => (c ? byCell.get(c.id) ?? [] : []);
  const harnessPairs = (k: ShootoutCall, dropStops: boolean) => new Map(k.harnesses.map((h) => [h, pairCells(recs(cellOf(k.model, h, k.set)), recs(cellOf(spec.comparator, h, k.set)), facts, dropStops)] as const).filter(([, p]) => p.size > 0));
  const both = (calls: ShootoutCall[]) => ({ with_stops: family(calls, (k) => callStats(harnessPairs(k, false), spec), spec), without_stops: family(calls, (k) => callStats(harnessPairs(k, true), spec), spec) });
  const primary = both(spec.primary), secondary = both(spec.secondary);
  const perHarness: Record<string, ReturnType<typeof both>> = {};
  for (const k of [...spec.primary, ...spec.secondary]) perHarness[k.id] = both(k.harnesses.map((h) => ({ id: k.id + '/' + h, model: k.model, set: k.set, harnesses: [h] })));
  const crossTier = spec.primary.filter((k) => k.set === 'tb').map((k) => {
    const c = callStats(harnessPairs({ ...k, harnesses: spec.cross_tier.harnesses }, false), spec);
    return renderCall(k.id + '/cross-tier', k.model, k.set, spec.cross_tier.harnesses, c, c.p_difference, c.p_noninferiority, 1, spec);
  });
  const models = new Map(spec.models.map((m) => [m.id, m]));
  const cells = spec.cells.map((c) => cellStats(c, models.get(c.model), recs(c), facts, spec));
  const decisions = spec.models.filter((m) => m.tier !== 'comparator').map((m) => {
    const readings = [...primary.with_stops, ...secondary.with_stops].filter((c) => c.model === m.id);
    const deciding = readings.map((r) => r.label).sort((a, b) => FAVOURABLE.indexOf(b) - FAVOURABLE.indexOf(a))[0] ?? null;
    const harnesses = Object.values(perHarness).flatMap((p) => p.with_stops).filter((c) => c.model === m.id).map((c) => {
      const cell = cells.find((x) => x.model === m.id && x.harness === c.harnesses[0] && x.set === c.set && !x.own_harness);
      const cheaper = c.cost_ratio?.ci95 ? (c.cost_ratio.ci95[1] ?? Infinity) < 1 : false;
      const recommended = c.label === 'better' || c.label === 'better, by less than 10' ? 'recommended' : c.label.startsWith('within 10') && cheaper ? 'recommended as the cheaper choice' : null;
      return { harness: c.harnesses[0], set: c.set, label: c.label, cost_ratio: c.cost_ratio, recommended, safety_stop_share: cell?.safety_stops.share ?? null, safety_flag: cell?.safety_stops.flagged ?? false };
    });
    return { model: m.id, label: m.label, tier: m.tier, readings: readings.map((r) => ({ id: r.id, label: r.label })), deciding_label: deciding, per_harness: harnesses };
  });
  return { run_id: spec.run_id, rules: { seed: spec.seed, draws: spec.draws, alpha: spec.alpha, margin: spec.margin, min_paired_tasks: spec.min_paired_tasks, labels: LABELS, favourable_order: FAVOURABLE }, trials_recorded: records.length, decisions, primary, secondary, per_harness: perHarness, cross_tier: crossTier, cells };
}

const pct = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : (x * 100).toFixed(1) + '%');
const pts = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : (x >= 0 ? '+' : '') + (x * 100).toFixed(1));
const ci = (c: unknown) => (Array.isArray(c) ? '[' + pts(c[0]) + ', ' + pts(c[1]) + ']' : '');
const usd = (x: number | null | undefined) => (x === null || x === undefined ? 'n/a' : '$' + x.toFixed(2));
const ratio = (r: CallOut['cost_ratio']) => (r?.ratio == null ? 'n/a' : r.ratio.toFixed(2) + 'x' + (r.ci95 ? ' [' + r.ci95[0]!.toFixed(2) + ', ' + r.ci95[1]!.toFixed(2) + ']' : ''));

export function renderShootout(a: ReturnType<typeof analyzeShootout>, spec: ShootoutSpec, note = ''): string {
  const label = (id: string) => spec.models.find((m) => m.id === id)?.label ?? id;
  const out = ['# ' + a.run_id + ': each model against Claude Opus 5.5 in the same harness', '', note, '', 'd is the model\'s pass rate minus Opus 5.5\'s on the same tasks, in points, with its 95% task-bootstrap interval. Labels and tests are in scripts/frontier-harbor/shootout.ts and amendment 27. "Without stops" leaves out the trials with a provider safety-filter stop.', ''];
  const table = (title: string, calls: { with_stops: CallOut[]; without_stops: CallOut[] }) => {
    out.push('## ' + title, '', '| Call | Harnesses | Tasks | Model / Opus | d [95% CI] | Smallest detectable (alpha / first Holm step) | Holm p: difference / within 10 | Label | Label without stops | Cost per solve, model over Opus |', '|---|---|---|---|---|---|---|---|---|---|');
    calls.with_stops.forEach((c, i) => {
      const w = calls.without_stops[i]!;
      out.push('| ' + label(c.model) + ' (' + (c.set === 'tb' ? 'Terminal-Bench 2.1' : 'fresh set') + ') | ' + c.harnesses.join(', ') + ' | ' + c.tasks_paired + ' | ' + pct(c.model_mean) + ' / ' + pct(c.comparator_mean) + ' | ' + pts(c.delta) + ' ' + ci(c.ci95) + ' | ' + pts(c.smallest_detectable?.at_alpha).replace('+', '') + ' / ' + pts(c.smallest_detectable?.at_first_holm_step).replace('+', '') + ' | ' + c.holm_p_difference + ' / ' + c.holm_p_noninferiority + ' | ' + c.label + ' | ' + w.label + ' | ' + ratio(c.cost_ratio) + ' |');
    });
    out.push('');
  };
  out.push('## Decisions (what each result changes)', '', '| Model | Tier | Readings | Deciding label | Recommended in |', '|---|---|---|---|---|');
  for (const d of a.decisions) out.push('| ' + d.label + ' | ' + d.tier + ' | ' + d.readings.map((r) => r.id + ': ' + r.label).join('; ') + ' | ' + d.deciding_label + ' | ' + (d.per_harness.filter((h) => h.recommended).map((h) => h.harness + ' (' + h.recommended + ')').join(', ') || 'none') + ' |');
  out.push('');
  table('Primary calls (Holm over the primary family)', a.primary);
  table('Secondary calls (Holm over the near-frontier family)', a.secondary);
  out.push('## Per-harness readings (Holm within each model)', '');
  for (const [id, p] of Object.entries(a.per_harness)) { out.push('### ' + id); table('Per harness: ' + id, p); }
  out.push('## Cross-tier reading (Pi and Hermes, descriptive, no test)', '', '| Model | Tasks | d [95% CI] |', '|---|---|---|');
  for (const c of a.cross_tier) out.push('| ' + label(c.model) + ' | ' + c.tasks_paired + ' | ' + pts(c.delta) + ' ' + ci(c.ci95) + ' |');
  out.push('', '## Cells', '', '| Cell | Set | Pass rate [95% CI] | Scored / recorded | Left out (class: trials) | Timeouts (share, passed) | Harness errors | Safety stops (share) | Spend | Cost per solve [95% CI] | OpenRouter-reported per solve | Median minutes |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of a.cells) out.push('| ' + c.id + (c.own_harness ? ' (own harness, descriptive)' : '') + ' | ' + c.set + ' | ' + pct(c.pass_rate?.estimate) + ' ' + (c.pass_rate?.ci95 ? '[' + pct(c.pass_rate.ci95[0]) + ', ' + pct(c.pass_rate.ci95[1]) + ']' : '') + ' | ' + c.scored + ' / ' + c.recorded + ' | ' + (Object.entries(c.infra_classes).map(([k, v]) => k + ': ' + v).join(', ') || 'none') + ' | ' + c.timeouts.trials + ' (' + pct(c.timeouts.share) + ', ' + c.timeouts.passed + ') | ' + c.harness_errors.trials + ' | ' + c.safety_stops.trials + ' (' + pct(c.safety_stops.share) + ')' + (c.safety_stops.flagged ? ' flagged' : '') + ' | ' + usd(c.cost.usd) + ('unrecorded_usd' in c.cost ? ' (includes ' + usd(c.cost.unrecorded_usd) + ' in no record)' : '') + ' | ' + usd(c.cost.per_solve.usd) + (c.cost.per_solve.ci95 ? ' [' + usd(c.cost.per_solve.ci95[0]) + ', ' + usd(c.cost.per_solve.ci95[1]) + ']' : '') + ('at_rate_from' in c.cost && c.cost.at_rate_from ? '; from ' + c.cost.at_rate_from.date + ': ' + usd(c.cost.at_rate_from.per_solve) : '') + ' | ' + usd(c.cost.openrouter_reported_per_solve) + ' | ' + (c.wall_minutes_median ?? 'n/a') + ' |');
  return out.join('\n') + '\n';
}

/** The records with each unrecorded:<label> digest line's spend spread over its cell's records, in proportion to their
 *  recorded USD (evenly when the cell recorded none). */
export function withUnrecorded(records: Rec[], usage: UsageLine[]): Rec[] {
  type U = UsageLine & { cell?: string; unrecorded_usd?: number; unrecorded_usd_reserved?: number };
  let out = records;
  for (const l of (usage as U[]).filter((x) => x.provider === 'digest' && x.key.startsWith('unrecorded:'))) {
    const cell = out.filter((r) => r.cell === l.cell);
    if (!cell.length) throw new Error(l.key + ': no record of cell ' + l.cell + ' in this shard');
    const total = cell.reduce((s, r) => s + usdOf(r), 0);
    const share = (r: Rec) => (total > 0 ? usdOf(r) / total : 1 / cell.length);
    out = out.map((r) => (r.cell !== l.cell ? r : { ...r, frontier: { ...r.frontier, unrecorded_usd: (r.frontier.unrecorded_usd ?? 0) + (l.unrecorded_usd ?? 0) * share(r), unrecorded_usd_reserved: (r.frontier.unrecorded_usd_reserved ?? 0) + (l.unrecorded_usd_reserved ?? 0) * share(r) } }));
  }
  return out;
}

/** The trial ids in a --lookup-fails file. A flag with no file, or a file with no ids, stops the run. */
export function readLookups(file: string | undefined): string[] {
  const ids = file && !file.startsWith('--') ? (JSON.parse(readFileSync(resolve(file), 'utf8')) as { trial_ids?: string[] }).trial_ids : undefined;
  if (!Array.isArray(ids) || !ids.length) throw new Error('--lookup-fails needs a file with a non-empty trial_ids list');
  return ids;
}

/** Mark the trials a --lookup-fails list names as having received the answer key. A name with no record stops the run. */
export function markLookups(facts: Map<string, TrialFacts>, ids: readonly string[]): void {
  for (const id of ids) {
    const f = facts.get(id);
    if (!f) throw new Error('--lookup-fails names a trial with no record: ' + id);
    f.lookup = true;
  }
}

export function loadShootout(results: string, spec: ShootoutSpec, opts: { allowMissingUsage?: boolean } = {}) {
  const records: Rec[] = [];
  const facts = new Map<string, TrialFacts>();
  const truncation = { records: [] as Rec[], checks: [] as unknown[] };
  for (const shard of [...new Set(spec.cells.map((c) => c.shard))]) {
    const dir = join(results, shard);
    if (!opts.allowMissingUsage && usageFiles(dir).length === 0) {
      throw new Error('missing proxy-usage digest (*.proxy-usage.ndjson) in shard directory ' + dir + '; restore usage digests from the raw archive or pass --allow-missing-usage for a dry run without safety stops');
    }
    const usage = readUsageLines(dir);
    const own = withUnrecorded(readFileSync(join(dir, 'trials.jsonl'), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Rec), usage);
    const byKey = new Map<string, UsageLine[]>();
    for (const l of usage) byKey.set(l.key, [...(byKey.get(l.key) ?? []), l]);
    for (const r of own) {
      const lines = [...(byKey.get(r.frontier.harbor_trial) ?? []), ...(byKey.get('slot:' + r.frontier.harbor_trial) ?? [])];
      facts.set(r.trial_id, { stops: stopSignals(lines), openrouter_usd: lines.reduce((s, l) => s + ((l as { openrouter_cost_usd?: number }).openrouter_cost_usd ?? 0), 0) });
    }
    records.push(...own);
    const t = applyTruncationRecovery(own as TrialRecord[], dir, usage);
    truncation.records.push(...(t.records as Rec[]));
    truncation.checks.push(...t.checks);
  }
  return { records, facts, truncation };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const results = resolve(arg('--results') ?? (console.error('--results is required'), process.exit(2)));
  const spec = JSON.parse(readFileSync(resolve(arg('--spec') ?? (console.error('--spec is required'), process.exit(2))), 'utf8')) as ShootoutSpec;
  const out = resolve(arg('--out') ?? results);
  let loaded: ReturnType<typeof loadShootout>;
  try {
    checkTimeoutRule(spec);
    const lookups = argv.includes('--lookup-fails') ? readLookups(arg('--lookup-fails')) : [];
    loaded = loadShootout(results, spec, { allowMissingUsage: argv.includes('--allow-missing-usage') });
    markLookups(loaded.facts, lookups);
    if (lookups.length) console.log('SHOOTOUT_ANALYSIS: ' + lookups.length + ' trials that received the answer key count as fails');
  } catch (e) {
    console.error('shootout: ' + (e as Error).message);
    process.exit(2);
  }
  const { records, facts, truncation } = loaded;
  const amended = analyzeShootout(truncation.records, facts, spec), original = analyzeShootout(records, facts, spec);
  const checks = truncation.checks as Array<{ cell: string; matched: boolean }>;
  const hermes = spec.cells.filter((c) => c.harness === 'hermes').map((c) => ({ cell: c.id, effort_mismatch_original_rule: checks.filter((k) => k.cell === c.id).length, tagged: checks.filter((k) => k.cell === c.id && k.matched).length, amendment_6: amended.cells.find((x) => x.id === c.id)!.pass_rate, original_rule: original.cells.find((x) => x.id === c.id)!.pass_rate }));
  if (!existsSync(out)) mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'analysis.json'), JSON.stringify({ ...amended, truncation_recovery: { rule: 'amendment 6', hermes_cells: hermes, trials: checks } }, (k, v) => (k === 'bootstrap' || k === 'stats' ? undefined : v), 1) + '\n');
  writeFileSync(join(out, 'analysis-original-rule.json'), JSON.stringify(original, (k, v) => (k === 'bootstrap' || k === 'stats' ? undefined : v), 1) + '\n');
  const hermesTable = ['', '## Hermes cells under amendment 6 and the original rule', '', '| Cell | effort_mismatch under the original rule | Scored by amendment 6 | Pass rate: amendment 6 | Pass rate: original rule |', '|---|---|---|---|---|', ...hermes.map((h) => '| ' + h.cell + ' | ' + h.effort_mismatch_original_rule + ' | ' + h.tagged + ' | ' + pct(h.amendment_6?.estimate) + ' | ' + pct(h.original_rule?.estimate) + ' |'), ''].join('\n');
  writeFileSync(join(out, 'analysis.md'), renderShootout(amended, spec, 'Amendment 6 view: Hermes\'s own recovery from a thinking-only truncation is scored. analysis-original-rule.md has the same tables under the original rule.') + hermesTable);
  writeFileSync(join(out, 'analysis-original-rule.md'), renderShootout(original, spec, 'Original rule: every effort_mismatch trial is an infra_error, left out of its pair.'));
  console.log('SHOOTOUT_ANALYSIS: ' + spec.run_id + ': ' + records.length + ' records, ' + amended.cells.length + ' cells, ' + amended.primary.with_stops.length + ' primary and ' + amended.secondary.with_stops.length + ' secondary calls; wrote ' + join(out, 'analysis.json'));
}
