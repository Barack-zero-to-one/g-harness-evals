#!/usr/bin/env bun
// The frozen D1 analysis: context folding (fold, A1) and the model-driven context API (api, A2) against
// OpenClaw's own compaction (plain, A0), from the context audit's lines and the run's trial records.
//
//   bun scripts/frontier-harbor/d1-analyze.ts --audit <audit.jsonl> --trials <trials.jsonl> --spec <d1 spec.json> [--out <dir>]
//   bun scripts/frontier-harbor/d1-analyze.ts --interim --audit <audit.jsonl> --trials <trials.jsonl> --spec <d1 spec.json> [--out <dir>]
//   bun scripts/frontier-harbor/d1-analyze.ts --plan-mdd --source <source trials.jsonl> --tasks <tasks.json> --timeout-rule fail|verifier_decides [--out <file>]
//
// Every record needs an audit line (context-audit.ts) and every audit line a record. The spec (context-audit.ts loadSpec)
// names each cell's model family, arm and budget, the bootstrap seed and draws, and order, the preregistered order of the
// units as <task>/a<attempt>. Cells marked descriptive (the Claude Code and Codex pilot rows) are counted in the cell
// table only. Writes analysis.json and analysis.md to --out (default: the folder of --trials); --interim writes only
// interim.json and interim.md.
//
// Scoring. A trial is a fail when it is a budget breach (a paired agent-loop request over its cell's budget, from the
// audit), whatever its termination; otherwise scripts/matrix-analysis.ts trialValue: a pass is grade pass with no consent
// violation, harness_error is a fail, and model_error, infra_error and exam_fault are excluded, pairwise, and counted.
// A trial whose breach status is unknown (context-audit.ts breachOf: an unpaired request over the budget, which may be a
// summary call, a request with no token count, or a request with no usage line) is scored as no breach, and every line reports how many of its paired trials are unknown. Breaches and harness errors are also listed
// by trial id. Spend is usage.usd less usage.usd_reserved (analyze.ts keeps the dollars charged at a reservation out of
// cost per solve the same way; they are reported beside it).
//
// Pairs. An arm's trial is paired with the plain trial of the same model family, budget, task and attempt, and a pair
// drops when either side is excluded. A stratum is one model family at one budget. Within a stratum each task's value is
// the mean over its kept attempts; a pooled line gives each task the mean of its stratum values, so with every task in
// every stratum each stratum weighs the same, and a task missing from a stratum is averaged over the strata it has. The
// difference (arm minus plain) is runner/stats/paired.ts clusteredPairedDelta over those task values (the point estimate
// and the task-level sign-flip p); its 95% interval is that task-clustered bootstrap for one stratum, and for several a
// bootstrap with the spec's seed and draws that recomputes each stratum's mean within every draw before pooling. Two smallest detectable
// differences (80% power, two-sided 0.05) sit beside it: powerNote's, from the observed task-clustered standard error, and
// (z(0.975) + z(0.8)) x sqrt(d / n) from the observed discordance d over n trial pairs, which treats pairs as independent
// (observed, not clustered).
//
// Cost. Spend per trial ratio (arm over plain, on the paired trials) and cost per solve ratio (each side's spend over its
// passes on the paired trials). One stratum: runner/stats/frontier.ts pairedCostRatio, task bootstrap. Pooled: the
// geometric mean of the stratum ratios, each stratum weighing the same, with a bootstrap that draws tasks once per draw
// for every stratum; a draw where a stratum's ratio is undefined is left out, and the interval is withheld past 5% of draws.
//
// Lines: (a) fold minus plain pass rate pooled over every primary stratum (model family x budget; the primary line),
// per model family and, with more than one budget, per stratum;
// (b) fold over plain spend and cost per solve ratios at the same levels; (c) per model family, api minus plain pooled
// over its budgets, its cost ratios, and the api call rate with a Wilson 95% interval: api trials with a context_compact
// call over the api trials that crossed 85% of the budget or showed a cue (the denominator the 20% bar reads), with the
// rate over every api trial beside it; both count every outcome and leave out only trials whose task container was not
// supplied; (d) the plan's R97 decisions in words (BAR below); (f) breaches, unknown breaches and harness errors, the
// largest request that is not agent-loop and the largest summary request per arm.
//
// Complete matrix. Every primary cell must hold a record for each unit of the spec's order up to the cell's attempts
// (a cell without attempts takes every unit). While any is missing the decisions read "No decision: the matrix is
// partial" and analysis.json lists the first missing units; the figures are still written, and so does OpenClaw's own
// compaction line (a0), whose "no break" needs the full plain cells. A record the shard lease stopped
// (cap_stop) counts as missing, so a run cut short by spend gives no decision. Likewise, while more than
// MAX_UNKNOWN_SHARE (10%) of a primary cell's trials have an unknown breach status, the decisions are withheld and name
// the cells: an unknown breach scores as no breach, so too many of them could turn real breaches into passes. A model's
// api decision is withheld while any of its api trials sent he-ctxapi's placeholder text to a provider. Two records of
// the same cell, task and attempt are refused, and so is a record of a primary cell outside the spec's order up to the
// cell's attempts, so extra trials cannot move a decision.
//
// --interim (R113): the first half of the spec's order (floor(n / 2) units) and only the harm stop: stop when the pooled
// fold minus plain upper bound is below -5 points. It refuses, listing them, while any look unit has no record in a primary
// plain or fold cell, and it is withheld (an error, so the second half waits for the eval lead) when the pooled line has no
// interval, as when a model has no scorable look pair; otherwise it writes the decision and the counts of units and pairs.
//
// --plan-mdd: the preregistered task-clustered smallest detectable difference of the planned designs, from a source cell's
// trials (frontier-shootout-2026-11 s15, swe-opus-pi) on the tasks of a tasks.json. Under no effect each arm's trial on
// task t passes with that task's rate p_t, so a pair's difference has variance 2 p_t (1 - p_t), estimated without bias by
// the source cell's rerun flip 2k(n-k)/(n(n-1)) (runner/stats/frontier.ts). A task's value averages m pairs (attempts x
// strata), so the task-clustered standard error of the pooled difference is sqrt(sum_t v_t / m) / T over T tasks, the
// expectation of paired.ts's cluster formula, and the MDD is (z(0.975) + z(0.8)) times it. It assumes the strata share the
// source cell's task rates and no task-by-arm interaction; the observed figures above test that afterwards.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { clusteredPairedDelta, normalQuantile, powerNote, seededRandom, type PairedDelta, type PowerNote } from '../../runner/stats/paired.ts';
import { pairedCostRatio, rerunFlip, type CostTask } from '../../runner/stats/frontier.ts';
import { wilson } from '../../runner/stats/clustered-rate.ts';
import { isTimeoutRule, TIMEOUT_RULE_PROBLEM, trialValue, type TimeoutRule } from '../matrix-analysis.ts';
import { ARMS, MAX_UNKNOWN_SHARE, SETUP_INFRA, loadSpec, type Arm, type AuditRow, type D1Spec } from './context-audit.ts';

export const ANALYSIS_SCHEMA = 'd1-analysis/2';
export const INTERIM_SCHEMA = 'd1-interim/2';
export const PLAN_MDD_SCHEMA = 'd1-plan-mdd/1';
/** The plan's R97 bars: ship on a pass gain of 5 points with a lower bound above 0, or a spend ratio of 0.80 or lower with an
 *  upper bound below 1 and a pass lower bound above -5 points; the API needs a call rate above 20% and the same bar; the
 *  half-way look stops for harm when the fold minus plain upper bound is below -5 points. */
export const BAR = { pass_gain: 0.05, spend_ratio: 0.8, pass_floor: -0.05, call_rate: 0.2, harm: -0.05 };
/** The plan's designs for --plan-mdd: fold against plain pooled over two model families at one budget (64K) and four
 *  attempts, and api against plain per family at 64K and two attempts. */
export const PLANNED_DESIGNS = [
  { line: 'fold minus plain, pooled over 2 strata (both model families at 64K)', attempts: 4, strata: 2 },
  { line: 'api minus plain, per model family at 64K', attempts: 2, strata: 1 },
] as const;
export const EXTERNAL_VALIDITY = 'This describes what happens when a squeezed 64K window overflows; it does not by itself show gains at full windows.';
const EPS = 1e-12;
const Z = normalQuantile(0.975) + normalQuantile(0.8);

export interface Unit {
  trial_id: string; cell: string; model: string; arm: Arm; budget: number; descriptive: boolean; task: string; attempt: number; value: 0 | 1 | null;
  usd: number; usd_reserved: number; breach: boolean; breach_unknown: boolean; harness_error: boolean; excluded: string | null; called: boolean | null; cued: boolean; cap_stop: boolean; placeholder: boolean;
}
interface Pair { task: string; a: Unit; b: Unit }

/** Every trial as a scored unit, its audit line joined; refused when a record or an audit line has no partner. */
export function scoreUnits(records: TrialRecord[], rows: AuditRow[], spec: D1Spec): Unit[] {
  const byId = new Map(rows.map((r) => [r.trial_id, r]));
  const ids = new Set(records.map((t) => t.trial_id));
  const problems = [...records.filter((t) => !byId.has(t.trial_id)).map((t) => 'no audit line for ' + t.trial_id), ...rows.filter((r) => !ids.has(r.trial_id)).map((r) => 'no record for audit line ' + r.trial_id)];
  if (problems.length) throw new Error(problems.length + ' unmatched: ' + problems.slice(0, 5).join('; '));
  const seen = new Map<string, string>();
  const order = new Set(spec.order);
  const unplanned: string[] = [];
  for (const t of records) {
    const attempt = byId.get(t.trial_id)!.attempt;
    const k = t.cell + '/' + t.task + '/a' + attempt;
    if (seen.has(k)) throw new Error('two records for ' + k + ': ' + seen.get(k) + ' and ' + t.trial_id);
    seen.set(k, t.trial_id);
    const cell = spec.cells.find((c) => c.id === t.cell);
    if (cell && !cell.descriptive && !(order.has(t.task + '/a' + attempt) && attempt <= (cell.attempts ?? Infinity))) unplanned.push(k);
  }
  if (unplanned.length) throw new Error(unplanned.length + ' record(s) outside the preregistered schedule (the spec\'s order up to each cell\'s attempts): ' + unplanned.slice(0, 5).join(', '));
  return records.map((t) => {
    const a = byId.get(t.trial_id)!;
    const cell = spec.cells.find((c) => c.id === t.cell);
    if (!cell || cell.arm !== a.arm || cell.budget !== a.budget || cell.model !== a.model) throw new Error('audit line ' + t.trial_id + ' does not match its cell in the spec');
    const breach = a.budget_breach === true;
    const value = breach ? 0 : trialValue(t, spec.timeout_rule);
    const reserved = t.usage?.usd_reserved ?? 0;
    return { trial_id: t.trial_id, cell: t.cell, model: cell.model, arm: cell.arm, budget: cell.budget, descriptive: cell.descriptive === true, task: t.task, attempt: a.attempt,
      value, usd: (t.usage?.usd ?? 0) - reserved, usd_reserved: reserved, breach, breach_unknown: a.budget_breach === 'unknown', harness_error: t.termination === 'harness_error',
      excluded: value === null ? ((t as { frontier?: { infra_class?: string | null } }).frontier?.infra_class ?? t.termination) : null,
      called: a.api ? a.api.called : null, cued: a.crossed_85 || (a.api?.cues ?? 0) > 0, cap_stop: t.cap_stop === true, placeholder: (a.placeholder_requests ?? 0) > 0 };
  });
}

/** The arm's pairs with plain in one stratum, kept units only when keep is given. */
function pairsOf(units: Unit[], model: string, budget: number, arm: Arm, keep?: Set<string>): Pair[] {
  const side = (x: Arm) => new Map(units.filter((u) => !u.descriptive && u.model === model && u.budget === budget && u.arm === x && u.value !== null).map((u) => [u.task + '/a' + u.attempt, u]));
  const plain = side('plain'), other = side(arm);
  return [...other].filter(([k]) => plain.has(k) && (!keep || keep.has(k))).map(([, b]) => ({ task: b.task, a: plain.get(b.task + '/a' + b.attempt)!, b }));
}

export interface PassLine { trial_pairs: number; tasks: number; plain_rate: number; arm_rate: number; delta: number; ci95: [number, number] | null; p_two_sided: number; discordant: number; mdd_observed_discordance: number | null; power: PowerNote; stats: Omit<PairedDelta, 'bootstrap'> }

/** Arm minus plain pass rate over one or more strata, each stratum weighing the same whatever tasks pairwise exclusions
 *  left in it: a task's item is the sum over its strata of its stratum task mean / (strata x that stratum's task count),
 *  times the task count, so the mean of the items is the mean of the stratum means. No line while a stratum has no pair. */
export function passLine(strata: Pair[][], spec: D1Spec): PassLine | null {
  const all = strata.flat();
  if (!all.length || strata.some((ps) => !ps.length)) return null;
  const perTask = new Map<string, { a: number; b: number }>();
  for (const ps of strata) {
    const byTask = new Map<string, Pair[]>();
    for (const p of ps) byTask.set(p.task, [...(byTask.get(p.task) ?? []), p]);
    const w = strata.length * byTask.size;
    for (const [task, tp] of byTask) {
      const x = perTask.get(task) ?? { a: 0, b: 0 };
      perTask.set(task, { a: x.a + tp.reduce((s, p) => s + p.a.value!, 0) / tp.length / w, b: x.b + tp.reduce((s, p) => s + p.b.value!, 0) / tp.length / w });
    }
  }
  const items = [...perTask].map(([task, v]) => ({ id: task, cluster: task, a: v.a * perTask.size, b: v.b * perTask.size }));
  const stats = clusteredPairedDelta(items, { seed: spec.seed, draws: spec.draws });
  const discordant = all.filter((p) => p.a.value !== p.b.value).length;
  const { bootstrap: _b, ...rest } = stats;
  const ci95 = strata.length > 1 ? stratumBootstrap(strata, spec) : stats.ci95;
  return { trial_pairs: all.length, tasks: items.length, plain_rate: stats.mean_a, arm_rate: stats.mean_b, delta: stats.delta, ci95, p_two_sided: stats.p_two_sided,
    discordant, mdd_observed_discordance: discordant ? Z * Math.sqrt(discordant / all.length / all.length) : null, power: powerNote(stats, { binary: true }), stats: rest };
}

/** The pooled interval over several strata: each draw takes the task list with replacement and recomputes every stratum's
 *  mean difference over the drawn tasks it holds before averaging the strata, so a stratum weighs the same in every draw
 *  however many of its tasks were drawn. A draw where a stratum drew none of its tasks is left out; past 5% of draws, no
 *  interval. */
function stratumBootstrap(strata: Pair[][], spec: D1Spec): [number, number] | null {
  const diffs = strata.map((ps) => {
    const byTask = new Map<string, number[]>();
    for (const p of ps) byTask.set(p.task, [...(byTask.get(p.task) ?? []), p.b.value! - p.a.value!]);
    return new Map([...byTask].map(([t, ds]) => [t, ds.reduce((s, d) => s + d, 0) / ds.length]));
  });
  const tasks = [...new Set(diffs.flatMap((m) => [...m.keys()]))].sort();
  if (tasks.length < 2) return null;
  const rnd = seededRandom(spec.seed);
  const boot: number[] = [];
  let skipped = 0;
  for (let i = 0; i < spec.draws; i++) {
    const acc = diffs.map(() => ({ sum: 0, n: 0 }));
    for (let j = 0; j < tasks.length; j++) {
      const task = tasks[Math.floor(rnd() * tasks.length)]!;
      diffs.forEach((m, s) => { const d = m.get(task); if (d !== undefined) { acc[s]!.sum += d; acc[s]!.n++; } });
    }
    if (acc.some((a) => a.n === 0)) { skipped++; continue; }
    boot.push(acc.reduce((s, a) => s + a.sum / a.n, 0) / acc.length);
  }
  if (skipped > spec.draws * 0.05) return null;
  boot.sort((x, y) => x - y);
  return [boot[Math.floor(boot.length * 0.025)]!, boot[Math.ceil(boot.length * 0.975) - 1]!];
}

export interface RatioLine { strata: number; tasks: number; ratio: number | null; ci95: [number, number] | null; undefined_draws: number; note: string | null }

/** Per-task cost items of one stratum: spend and either trial counts (spend per trial) or passes (cost per solve). */
const costItems = (ps: Pair[], solves: 'trials' | 'passes'): CostTask[] => {
  const by = new Map<string, CostTask>();
  for (const p of ps) {
    const t = by.get(p.task) ?? { task: p.task, usd_a: 0, solves_a: 0, usd_b: 0, solves_b: 0 };
    t.usd_a += p.a.usd; t.usd_b += p.b.usd;
    t.solves_a += solves === 'trials' ? 1 : p.a.value!; t.solves_b += solves === 'trials' ? 1 : p.b.value!;
    by.set(p.task, t);
  }
  return [...by.values()].sort((x, y) => (x.task < y.task ? -1 : x.task > y.task ? 1 : 0));
};

/** Arm over plain cost ratio: pairedCostRatio for one stratum, the bootstrapped geometric mean of the stratum ratios for several. */
export function ratioLine(strata: Pair[][], solves: 'trials' | 'passes', spec: D1Spec): RatioLine | null {
  const groups = strata.filter((ps) => ps.length).map((ps) => costItems(ps, solves));
  if (!groups.length) return null;
  const tasks = [...new Set(groups.flat().map((t) => t.task))].sort();
  if (groups.length === 1) { const r = pairedCostRatio(groups[0]!, { seed: spec.seed, draws: spec.draws }); return { strata: 1, tasks: r.tasks, ratio: r.ratio, ci95: r.ci95, undefined_draws: r.undefined_draws, note: r.note }; }
  const ratioOf = (t: { ua: number; sa: number; ub: number; sb: number }) => (t.sa > 0 && t.sb > 0 && t.ua > 0 ? (t.ub / t.sb) / (t.ua / t.sa) : null);
  const geo = (rs: Array<number | null>) => (rs.some((r) => r === null || r <= 0) ? null : Math.exp(rs.reduce<number>((s, r) => s + Math.log(r!), 0) / rs.length));
  const sum = (items: CostTask[]) => items.reduce((s, t) => ({ ua: s.ua + t.usd_a, sa: s.sa + t.solves_a, ub: s.ub + t.usd_b, sb: s.sb + t.solves_b }), { ua: 0, sa: 0, ub: 0, sb: 0 });
  const ratio = geo(groups.map((g) => ratioOf(sum(g))));
  const base = { strata: groups.length, tasks: tasks.length };
  if (ratio === null) return { ...base, ratio: null, ci95: null, undefined_draws: 0, note: 'a stratum has no solve or no spend on its paired tasks' };
  if (tasks.length < 2) return { ...base, ratio, ci95: null, undefined_draws: 0, note: 'one paired task: no interval' };
  const index = groups.map((g) => new Map(g.map((t) => [t.task, t])));
  const rnd = seededRandom(spec.seed);
  const boot: number[] = [];
  let undefinedDraws = 0;
  for (let i = 0; i < spec.draws; i++) {
    const acc = groups.map(() => ({ ua: 0, sa: 0, ub: 0, sb: 0 }));
    for (let j = 0; j < tasks.length; j++) {
      const task = tasks[Math.floor(rnd() * tasks.length)]!;
      index.forEach((m, s) => { const t = m.get(task); if (t) { acc[s]!.ua += t.usd_a; acc[s]!.sa += t.solves_a; acc[s]!.ub += t.usd_b; acc[s]!.sb += t.solves_b; } });
    }
    const g = geo(acc.map(ratioOf));
    if (g === null) undefinedDraws++; else boot.push(g);
  }
  if (undefinedDraws > spec.draws * 0.05) return { ...base, ratio, ci95: null, undefined_draws: undefinedDraws, note: undefinedDraws + ' of ' + spec.draws + ' draws had a stratum with no solve or no spend, so no interval is given' };
  boot.sort((x, y) => x - y);
  return { ...base, ratio, ci95: [boot[Math.floor(boot.length * 0.025)]!, boot[Math.ceil(boot.length * 0.975) - 1]!], undefined_draws: undefinedDraws, note: null };
}

export interface Comparison { pass: PassLine | null; spend: RatioLine | null; cost_per_solve: RatioLine | null; breach_unknown: number }
const compare = (strata: Pair[][], spec: D1Spec): Comparison => ({ pass: passLine(strata, spec), spend: ratioLine(strata, 'trials', spec), cost_per_solve: ratioLine(strata, 'passes', spec),
  breach_unknown: strata.flat().reduce((n, p) => n + (p.a.breach_unknown ? 1 : 0) + (p.b.breach_unknown ? 1 : 0), 0) });

export interface Bar { met: boolean; by: Array<'pass' | 'spend'>; harm: boolean }
/** The R97 ship bar on one comparison. */
export function shipBar(c: Comparison): Bar {
  const lo = c.pass?.ci95?.[0], hi = c.pass?.ci95?.[1];
  const by: Bar['by'] = [];
  if (c.pass && lo !== undefined && c.pass.delta >= BAR.pass_gain - EPS && lo > 0) by.push('pass');
  if (c.spend?.ratio != null && c.spend.ci95 && lo !== undefined && c.spend.ratio <= BAR.spend_ratio + EPS && c.spend.ci95[1] < 1 && lo > BAR.pass_floor) by.push('spend');
  return { met: by.length > 0, by, harm: hi !== undefined && hi < BAR.harm };
}

const pts = (x: number) => (100 * x).toFixed(1);
const ivPts = (ci: [number, number] | null) => (ci ? '[' + pts(ci[0]) + ', ' + pts(ci[1]) + ']' : '(no interval)');
const ivRatio = (ci: [number, number] | null) => (ci ? '[' + ci[0].toFixed(3) + ', ' + ci[1].toFixed(3) + ']' : '(no interval)');
const passWords = (p: PassLine | null) => (p ? pts(p.delta) + ' points ' + ivPts(p.ci95) + ', ' + p.trial_pairs + ' trial pairs over ' + p.tasks + ' tasks' : 'no paired trials');
const ratioWords = (r: RatioLine | null) => (r?.ratio != null ? r.ratio.toFixed(3) + 'x ' + ivRatio(r.ci95) : 'not defined' + (r?.note ? ' (' + r.note + ')' : ''));
const barWords = (b: Bar) => b.by.map((x) => (x === 'pass' ? 'pass rate up at least ' + pts(BAR.pass_gain) + ' points with the lower bound above 0' : 'spend per trial at ' + BAR.spend_ratio + 'x or lower with the upper bound below 1 and the pass lower bound above ' + pts(BAR.pass_floor) + ' points')).join(', and ');
const evidence = (c: Comparison) => ' Pass ' + passWords(c.pass) + '; spend ' + ratioWords(c.spend) + (c.breach_unknown ? '; ' + c.breach_unknown + ' paired trial(s) with an unknown breach status, scored as no breach' : '') + '. ' + EXTERNAL_VALIDITY;

export function foldDecision(c: Comparison): string {
  if (!c.pass) return 'No decision: a model or budget has no paired fold and plain trials.';
  const b = shipBar(c);
  if (b.met) return 'Ship Folding with unfold(id) in gbrain\'s OpenClaw context engine (ownsCompaction: true), for GBRA-108 to land: ' + barWords(b) + '.' + evidence(c);
  if (b.harm) return 'Folding is measurably worse (the pass difference upper bound is below ' + pts(BAR.harm) + ' points): do not ship it; write the R120 shelved-attempt note.' + evidence(c);
  return 'Neither bar is met and there is no measured harm: keep OpenClaw\'s own compaction (ownsCompaction: false) and run the R48 "Why null?" pass.' + evidence(c);
}

export interface CallRate { called: number; n: number; rate: number | null; ci95: [number, number] | null }
export interface CallRates { cued: CallRate; all: CallRate }
const callRate = (us: Unit[]): CallRate => { const called = us.filter((u) => u.called).length; return { called, n: us.length, rate: us.length ? called / us.length : null, ci95: wilson(called, us.length) }; };

export function apiDecision(label: string, c: Comparison, rates: CallRates): string {
  const rate = rates.cued;
  if (!rate.n || rate.rate === null) return 'No decision for ' + label + ': no api trial crossed 85% of the budget or showed a cue.';
  const r = 'call rate ' + pts(rate.rate) + '% ' + ivPts(rate.ci95) + ' of ' + rate.n + ' api trials that crossed 85% or showed a cue (' + pts(rates.all.rate ?? 0) + '% of all ' + rates.all.n + ')';
  if (rate.rate <= BAR.call_rate + EPS) return 'API off for ' + label + ' whatever its pass rate: the ' + r + ' is ' + pts(BAR.call_rate) + '% or below.' + evidence(c);
  const b = shipBar(c);
  if (b.met) return 'Turn the context API on for ' + label + ' in the engine, for GBRA-108: the ' + r + ' is above ' + pts(BAR.call_rate) + '%, and ' + barWords(b) + '. Before it ships, OpenClaw needs a host call to re-assemble the current turn on demand: the eval plugin applies a model compaction by failing the next budget check on purpose.' + evidence(c);
  return 'API stays off for ' + label + ': the ' + r + ' is above ' + pts(BAR.call_rate) + '%, but neither the pass nor the spend bar is met' + (b.harm ? ', and the pass difference upper bound is below ' + pts(BAR.harm) + ' points' : '') + '.' + evidence(c);
}

export interface CellRow { cell: string; model: string; arm: Arm; budget: number; descriptive: boolean; trials: number; scored: number; passes: number; breaches: number; breach_unknown: number; harness_errors: number; excluded: Record<string, number>; usd: number; usd_reserved: number; max_non_loop_input_tokens: number | null; max_summary_input_tokens: number | null }

const primaryBudgets = (spec: D1Spec) => [...new Set(spec.cells.filter((c) => !c.descriptive).map((c) => c.budget))].sort((a, b) => a - b);
const primaryCell = (spec: D1Spec, model: string, budget: number, arm: Arm) => spec.cells.find((c) => !c.descriptive && c.model === model && c.budget === budget && c.arm === arm)!;

/** The spec has one primary plain, fold and api cell for every model family and budget, and no api cell for a model family
 *  whose api_untested gives the reason its API was not tested. */
function checkPrimary(spec: D1Spec) {
  const problems: string[] = [];
  for (const m of spec.models) for (const b of primaryBudgets(spec)) for (const arm of ARMS) {
    const n = spec.cells.filter((c) => !c.descriptive && c.model === m.id && c.budget === b && c.arm === arm).length;
    const want = arm === 'api' && m.api_untested ? 0 : 1;
    if (n !== want) problems.push(n + ' primary ' + arm + ' cells for ' + m.id + ' at ' + b + (want ? '' : ', whose api is marked untested'));
  }
  if (problems.length) throw new Error('spec: ' + problems.join('; '));
}

/** The planned units of every primary cell that have no record: each unit of the spec's order, up to the cell's attempts. */
export function missingUnits(units: Unit[], spec: D1Spec): string[] {
  const have = new Set(units.filter((u) => !u.cap_stop).map((u) => u.cell + '/' + u.task + '/a' + u.attempt));
  return spec.cells.filter((c) => !c.descriptive).flatMap((c) => spec.order.filter((k) => Number(k.slice(k.lastIndexOf('/a') + 2)) <= (c.attempts ?? Infinity)).map((k) => c.id + '/' + k).filter((k) => !have.has(k)));
}

const maxOf = (xs: Array<number | null>) => xs.reduce<number | null>((m, x) => (x === null ? m : m === null ? x : Math.max(m, x)), null);

export function analyze(records: TrialRecord[], rows: AuditRow[], spec: D1Spec) {
  checkPrimary(spec);
  const units = scoreUnits(records, rows, spec);
  const budgets = primaryBudgets(spec);
  const strata = (arm: Arm, models = spec.models.map((m) => m.id), bs = budgets) => models.flatMap((m) => bs.map((b) => pairsOf(units, m, b, arm)));
  const fold = {
    pooled: compare(strata('fold'), spec),
    by_model: Object.fromEntries(spec.models.map((m) => [m.id, compare(strata('fold', [m.id]), spec)])),
    by_stratum: Object.fromEntries(spec.models.flatMap((m) => budgets.map((b) => [m.id + '/' + b, compare(strata('fold', [m.id], [b]), spec)]))),
  };
  const api = Object.fromEntries(spec.models.map((m) => {
    const ran = units.filter((u) => !u.descriptive && u.model === m.id && u.arm === 'api' && !(u.excluded !== null && SETUP_INFRA.has(u.excluded)));
    const rates: CallRates = { cued: callRate(ran.filter((u) => u.cued)), all: callRate(ran) };
    return [m.id, { ...compare(strata('api', [m.id]), spec), by_budget: Object.fromEntries(budgets.map((b) => [b, compare(strata('api', [m.id], [b]), spec)])), call_rate: rates }];
  }));
  const cells: CellRow[] = spec.cells.map((c) => {
    const us = units.filter((u) => u.cell === c.id);
    const excluded: Record<string, number> = {};
    for (const u of us) if (u.excluded) excluded[u.excluded] = (excluded[u.excluded] ?? 0) + 1;
    return { cell: c.id, model: c.model, arm: c.arm, budget: c.budget, descriptive: c.descriptive === true, trials: us.length, scored: us.filter((u) => u.value !== null).length,
      passes: us.filter((u) => u.value === 1).length, breaches: us.filter((u) => u.breach).length, breach_unknown: us.filter((u) => u.breach_unknown).length,
      harness_errors: us.filter((u) => u.harness_error).length, excluded, usd: +us.reduce((s, u) => s + u.usd, 0).toFixed(6), usd_reserved: +us.reduce((s, u) => s + u.usd_reserved, 0).toFixed(6),
      max_non_loop_input_tokens: maxOf(rows.filter((r) => r.cell === c.id).map((r) => r.max_non_loop_input_tokens)), max_summary_input_tokens: maxOf(rows.filter((r) => r.cell === c.id).map((r) => r.summary_max_input_tokens ?? null)) };
  });
  const tight = budgets[0];
  const a0 = units.filter((u) => !u.descriptive && u.arm === 'plain' && u.budget === tight);
  const failedCompaction = rows.filter((r) => !r.descriptive && r.arm === 'plain' && r.budget === tight && r.harness_compaction.compaction_failed_lines > 0).length;
  const broke = { harness_errors: a0.filter((u) => u.harness_error).length, breaches: a0.filter((u) => u.breach).length, compaction_failed_trials: failedCompaction };
  const labelOf = (id: string) => spec.models.find((m) => m.id === id)!.label;
  const missing = missingUnits(units, spec);
  const unknownCells = cells.filter((c) => !c.descriptive && c.breach_unknown > MAX_UNKNOWN_SHARE * c.trials);
  const placeholderWithheld = (model: string) => {
    const ids = units.filter((u) => !u.descriptive && u.model === model && u.arm === 'api' && u.placeholder).map((u) => u.trial_id).sort();
    return ids.length ? 'No decision: ' + ids.length + ' api trial(s) sent he-ctxapi\'s placeholder text to a provider (first: ' + ids.slice(0, 3).join(', ') + ').' : null;
  };
  const withheld = missing.length ? 'No decision: the matrix is partial, ' + missing.length + ' planned trial(s) have no record (first: ' + missing.slice(0, 3).join(', ') + ').'
    : unknownCells.length ? 'No decision: over ' + pts(MAX_UNKNOWN_SHARE) + '% of the trials have an unknown breach status in ' + unknownCells.map((c) => c.cell + ' (' + c.breach_unknown + ' of ' + c.trials + ')').join(', ') + '.' : null;
  return {
    schema: ANALYSIS_SCHEMA, run_id: spec.run_id, seed: spec.seed, draws: spec.draws, bar: BAR,
    scoring: { fail: ['budget breach (a paired agent-loop request over the budget, any termination)', 'harness_error', 'graded fail'], unknown_breach: 'scored as no breach, counted on every line; decisions withheld while over ' + pts(MAX_UNKNOWN_SHARE) + '% of a primary cell\'s trials have one', excluded_pairwise: ['model_error', 'infra_error', 'exam_fault'], spend: 'usage.usd less usage.usd_reserved', api_call_rate_denominator: 'api trials that crossed 85% of the budget or showed a cue, any outcome, less trials whose task container was not supplied' },
    complete: { missing: missing.length, first_missing: missing.slice(0, 10) },
    cells, fold_vs_plain: fold, api_vs_plain: api,
    non_loop_max_by_arm: Object.fromEntries(ARMS.map((arm) => [arm, maxOf(rows.filter((r) => !r.descriptive && r.arm === arm).map((r) => r.max_non_loop_input_tokens))])),
    summary_max_by_arm: Object.fromEntries(ARMS.map((arm) => [arm, maxOf(rows.filter((r) => !r.descriptive && r.arm === arm).map((r) => r.summary_max_input_tokens ?? null))])),
    decisions: {
      fold: withheld ?? foldDecision(fold.pooled),
      api: Object.fromEntries(spec.models.map((m) => [m.id, m.api_untested ? 'Not tested for ' + labelOf(m.id) + ': ' + m.api_untested : withheld ?? placeholderWithheld(m.id) ?? apiDecision(labelOf(m.id), api[m.id]!, api[m.id]!.call_rate)])),
      a0_tight_budget: withheld ?? (broke.harness_errors + broke.breaches + broke.compaction_failed_trials > 0
        ? 'OpenClaw\'s own compaction broke at ' + tight + ' tokens (' + broke.harness_errors + ' harness error(s), ' + broke.breaches + ' budget breach(es), ' + broke.compaction_failed_trials + ' trial(s) logging a failed compaction in the plain cells): file the upstream bug report with a repro (openclaw-upstream-pr).'
        : 'OpenClaw\'s own compaction showed no break at ' + tight + ' tokens in the plain cells: no upstream report.'),
      a0_tight_budget_counts: broke,
    },
    breaches: units.filter((u) => u.breach).map((u) => u.trial_id).sort(),
    breach_unknown: units.filter((u) => u.breach_unknown).map((u) => u.trial_id).sort(),
    harness_errors: units.filter((u) => u.harness_error).map((u) => u.trial_id).sort(),
  };
}
export type Analysis = ReturnType<typeof analyze>;

/** The half-way look: fold minus plain on the first half of the preregistered units, harm stop only. Refused while a look
 *  unit has no record in a primary plain or fold cell (a cap_stop record counts as none), and while over MAX_UNKNOWN_SHARE
 *  of a primary plain or fold cell's look trials have an unknown breach status. */
export function interimLook(records: TrialRecord[], rows: AuditRow[], spec: D1Spec) {
  checkPrimary(spec);
  const units = scoreUnits(records, rows, spec);
  const keep = new Set(spec.order.slice(0, Math.floor(spec.order.length / 2)));
  const have = new Set(units.filter((u) => !u.cap_stop).map((u) => u.cell + '/' + u.task + '/a' + u.attempt));
  const missing = spec.models.flatMap((m) => primaryBudgets(spec).flatMap((b) => (['plain', 'fold'] as const).flatMap((arm) => {
    const cell = primaryCell(spec, m.id, b, arm).id;
    return [...keep].filter((k) => !have.has(cell + '/' + k)).map((k) => cell + '/' + k);
  })));
  if (missing.length) throw new Error('the half-way look waits for ' + missing.length + ' look unit(s) with no record: ' + missing.join(', '));
  const unknown = spec.models.flatMap((m) => primaryBudgets(spec).flatMap((b) => (['plain', 'fold'] as const).flatMap((arm) => {
    const cell = primaryCell(spec, m.id, b, arm).id;
    const us = units.filter((u) => u.cell === cell && keep.has(u.task + '/a' + u.attempt));
    const n = us.filter((u) => u.breach_unknown).length;
    return n > MAX_UNKNOWN_SHARE * us.length ? [cell + ' (' + n + ' of ' + us.length + ')'] : [];
  })));
  if (unknown.length) throw new Error('the half-way look is withheld: over ' + pts(MAX_UNKNOWN_SHARE) + '% of the look trials have an unknown breach status in ' + unknown.join(', '));
  const strata = spec.models.flatMap((m) => primaryBudgets(spec).map((b) => pairsOf(units, m.id, b, 'fold', keep)));
  const p = passLine(strata, spec);
  if (!p || !p.ci95) throw new Error('the half-way look is withheld: ' + (p ? 'the pooled fold minus plain line has no interval' : 'a model has no scorable fold and plain look pair') + ', so harm cannot be measured and the second half waits for the eval lead');
  const stop = p.ci95[1] < BAR.harm;
  return { schema: INTERIM_SCHEMA, run_id: spec.run_id, look_units: keep.size, of_units: spec.order.length, trial_pairs: p?.trial_pairs ?? 0,
    rule: 'stop for harm when the pooled fold minus plain pass rate has a 95% upper bound below ' + pts(BAR.harm) + ' points; no stop for benefit; no look without an interval',
    decision: (stop ? 'stop_for_harm' : 'continue') as 'stop_for_harm' | 'continue' };
}

/** The preregistered task-clustered MDD of the planned designs from a source cell's rerun flips (header). */
export function planMdd(source: TrialRecord[], tasks: string[], timeoutRule: TimeoutRule) {
  const cells = [...new Set(source.map((t) => t.cell))];
  if (cells.length !== 1) throw new Error('the source must be one cell, not ' + cells.join(', '));
  const flips = tasks.map((task) => {
    const vs = source.filter((t) => t.task === task).map((t) => trialValue(t, timeoutRule)).filter((v): v is 0 | 1 => v !== null);
    const f = vs.length >= 2 ? rerunFlip(vs.length, vs.reduce<number>((s, v) => s + v, 0)) : null;
    return { task, scored: vs.length, flip: f };
  });
  const missing = flips.filter((f) => f.flip === null).map((f) => f.task);
  if (missing.length) throw new Error(missing.length + ' task(s) have fewer than two scored source attempts: ' + missing.slice(0, 5).join(', '));
  const T = tasks.length, sum = flips.reduce((s, f) => s + f.flip!, 0);
  return {
    schema: PLAN_MDD_SCHEMA, source_cell: cells[0], tasks: T, scored_attempts: flips.reduce((s, f) => s + f.scored, 0),
    mean_pair_variance: sum / T, alpha: 0.05, power: 0.8,
    model: 'per pair, variance 2p(1-p) under no effect, p per task from the source cell\'s rerun flip; the task is the cluster and its value averages attempts x strata pairs; the strata share the source task rates; no task-by-arm interaction',
    designs: PLANNED_DESIGNS.map((d) => { const m = d.attempts * d.strata; const se = Math.sqrt(sum / m) / T; return { ...d, tasks: T, trial_pairs: T * m, se_cluster: se, mdd: Z * se }; }),
  };
}

const passCell = (p: PassLine | null) => (p ? pts(p.arm_rate) + ' vs ' + pts(p.plain_rate) + ' | ' + pts(p.delta) + ' ' + ivPts(p.ci95) + ' | ' + p.trial_pairs + ' / ' + p.tasks + ' | ' + (p.power.mde === null ? 'n/a' : pts(p.power.mde)) + ' | ' + (p.mdd_observed_discordance === null ? 'n/a' : pts(p.mdd_observed_discordance)) : 'no pairs | | | |');
const compRow = (name: string, c: Comparison) => '| ' + name + ' | ' + passCell(c.pass) + ' | ' + ratioWords(c.spend) + ' | ' + ratioWords(c.cost_per_solve) + ' | ' + c.breach_unknown + ' |';
const HEAD = '| Line | Pass rate, arm vs plain (%) | Difference, points [95%] | Trial pairs / tasks | Smallest detectable, task-clustered (points) | Smallest detectable from discordance, observed, not clustered (points) | Spend per trial ratio [95%] | Cost per solve ratio [95%] | Paired trials with unknown breach status (scored as no breach) |\n|---|---|---|---|---|---|---|---|---|';

export function renderMarkdown(a: Analysis, spec: D1Spec): string {
  const label = (id: string) => spec.models.find((m) => m.id === id)!.label;
  const rate = (r: CallRate) => r.called + ' of ' + r.n + ' | ' + (r.rate === null ? 'n/a' : pts(r.rate) + '% ' + ivPts(r.ci95));
  const out: string[] = [];
  out.push('# D1 analysis: ' + a.run_id, '');
  out.push('Context folding (fold) and the model-driven context API (api) against OpenClaw\'s own compaction (plain). Arm minus plain, paired by model, budget, task and attempt; intervals are task-clustered bootstraps (seed ' + a.seed + ', ' + a.draws + ' draws). A budget breach and a harness error count as fails; an unknown breach status counts as no breach and is shown on every line; infra, model and exam errors are excluded pairwise and counted below. Both smallest detectable differences are for 80% power at two-sided 0.05: the task-clustered one from the observed cluster standard error, and the observed, not clustered one from the discordance over trial pairs.', '');
  out.push('## Decisions', '', '- **Folding:** ' + a.decisions.fold);
  for (const m of spec.models) out.push('- **Context API, ' + label(m.id) + ':** ' + a.decisions.api[m.id]);
  out.push('- **OpenClaw compaction at the tight budget:** ' + a.decisions.a0_tight_budget, '');
  const budgets = primaryBudgets(spec);
  const over = budgets.length > 1 ? ', ' + budgets.length + ' budgets' : ' at ' + budgets[0];
  out.push('## Folding minus plain', '', HEAD, compRow('Pooled, ' + spec.models.length * budgets.length + ' strata (primary)', a.fold_vs_plain.pooled));
  for (const m of spec.models) out.push(compRow(label(m.id) + over, a.fold_vs_plain.by_model[m.id]!));
  if (budgets.length > 1) for (const [k, c] of Object.entries(a.fold_vs_plain.by_stratum)) { const [m, b] = k.split('/'); out.push(compRow(label(m!) + ' at ' + b, c)); }
  out.push('', '## Context API minus plain', '', HEAD);
  for (const m of spec.models) {
    const x = a.api_vs_plain[m.id]!;
    out.push(compRow(label(m.id) + over, x));
    if (budgets.length > 1) for (const [b, c] of Object.entries(x.by_budget)) out.push(compRow(label(m.id) + ' at ' + b, c));
  }
  out.push('', '| Model | Called, of api trials that crossed 85% or showed a cue | Call rate [Wilson 95%] (the 20% bar) | Called, of all api trials | Call rate [Wilson 95%] |', '|---|---|---|---|---|');
  for (const m of spec.models) { const r = a.api_vs_plain[m.id]!.call_rate; out.push('| ' + label(m.id) + ' | ' + rate(r.cued) + ' | ' + rate(r.all) + ' |'); }
  out.push('', '## Cells', '', '| Cell | Arm | Budget | Trials | Scored | Passes | Budget breaches (fail) | Unknown breach status | Harness errors (fail) | Excluded | Largest non-agent-loop request (tokens) | Spend (USD) | Charged at reservation (USD) |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const c of a.cells) out.push('| ' + c.cell + (c.descriptive ? ' (descriptive)' : '') + ' | ' + c.arm + ' | ' + c.budget + ' | ' + c.trials + ' | ' + c.scored + ' | ' + c.passes + ' | ' + c.breaches + ' | ' + c.breach_unknown + ' | ' + c.harness_errors + ' | ' + (Object.entries(c.excluded).map(([k, v]) => k + ' ' + v).join(', ') || '0') + ' | ' + (c.max_non_loop_input_tokens ?? 'none') + ' | ' + c.usd.toFixed(2) + ' | ' + c.usd_reserved.toFixed(2) + ' |');
  out.push('', 'Largest non-agent-loop request per arm (the budget binds agent-loop requests only): ' + ARMS.map((arm) => arm + ' ' + (a.non_loop_max_by_arm[arm] ?? 'none')).join(', ') + '.');
  out.push('', '## Budget breaches', '', ...(a.breaches.length ? a.breaches.map((t) => '- ' + t) : ['None.']));
  out.push('', '## Unknown breach status', '', ...(a.breach_unknown.length ? a.breach_unknown.map((t) => '- ' + t) : ['None.']));
  out.push('', '## Harness errors', '', ...(a.harness_errors.length ? a.harness_errors.map((t) => '- ' + t) : ['None.']), '');
  return out.join('\n');
}

const readLines = <T>(path: string): T[] => readFileSync(path, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  try {
    if (argv.includes('--plan-mdd')) {
      const source = flag('--source'), tasksFile = flag('--tasks');
      if (!source || !tasksFile) { console.error('usage: bun scripts/frontier-harbor/d1-analyze.ts --plan-mdd --source <trials.jsonl> --tasks <tasks.json> --timeout-rule fail|verifier_decides [--out <file>]'); process.exit(2); }
      const rule = flag('--timeout-rule');
      if (!isTimeoutRule(rule)) { console.error('d1-analyze: --' + TIMEOUT_RULE_PROBLEM.replace('timeout_rule', 'timeout-rule')); process.exit(2); }
      const tasks = Object.keys((JSON.parse(readFileSync(resolve(tasksFile), 'utf8')) as { task_selection: { tasks: Record<string, unknown> } }).task_selection.tasks);
      const r = { ...planMdd(readLines<TrialRecord>(resolve(source)), tasks, rule), source: { file: source, sha256: sha256(resolve(source)) }, tasks_file: { file: tasksFile, sha256: sha256(resolve(tasksFile)) } };
      const text = JSON.stringify(r, null, 2) + '\n';
      if (flag('--out')) writeFileSync(resolve(flag('--out')!), text);
      process.stdout.write(text);
      process.exit(0);
    }
    const audit = flag('--audit'), trials = flag('--trials'), specPath = flag('--spec');
    if (!audit || !trials || !specPath) { console.error('usage: bun scripts/frontier-harbor/d1-analyze.ts [--interim] --audit <audit.jsonl> --trials <trials.jsonl> --spec <spec.json> [--out <dir>]'); process.exit(2); }
    const out = resolve(flag('--out') ?? dirname(resolve(trials)));
    const spec = loadSpec(resolve(specPath));
    const records = readLines<TrialRecord>(resolve(trials)), rows = readLines<AuditRow>(resolve(audit));
    if (argv.includes('--interim')) {
      const look = interimLook(records, rows, spec);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'interim.json'), JSON.stringify(look, null, 2) + '\n');
      writeFileSync(join(out, 'interim.md'), '# D1 half-way look: ' + look.run_id + '\n\nUnits looked at: ' + look.look_units + ' of ' + look.of_units + ' (' + look.trial_pairs + ' fold and plain trial pairs).\n\nRule: ' + look.rule + '.\n\nDecision: ' + (look.decision === 'stop_for_harm' ? 'stop for harm.' : 'continue.') + '\n');
      console.log('d1-analyze interim: ' + look.decision + ' (' + look.look_units + ' of ' + look.of_units + ' units, ' + look.trial_pairs + ' pairs)');
    } else {
      const a = analyze(records, rows, spec);
      mkdirSync(out, { recursive: true });
      writeFileSync(join(out, 'analysis.json'), JSON.stringify(a, null, 2) + '\n');
      writeFileSync(join(out, 'analysis.md'), renderMarkdown(a, spec));
      console.log('d1-analyze: ' + records.length + ' trials; ' + a.breaches.length + ' budget breach(es), ' + a.breach_unknown.length + ' unknown, ' + a.harness_errors.length + ' harness error(s); wrote ' + join(out, 'analysis.json') + ' and analysis.md');
    }
  } catch (e) { console.error('d1-analyze: ' + (e as Error).message); process.exit(2); }
}
