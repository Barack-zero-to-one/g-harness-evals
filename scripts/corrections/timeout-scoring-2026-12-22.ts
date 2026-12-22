// Rebuilds every number of the 2026-12-22 time-limit correction (docs/corrections/2026-12-22/README.md) from committed
// trial records, keyless. Each study's own analysis runs twice, with only the time-limit rule changed: "fail" (a try that
// hit its task's time limit is a fail) and "verifier_decides" (its tests decide). The side that follows the study's
// preregistered rule must equal the committed analysis.
//
//   bun scripts/corrections/timeout-scoring-2026-12-22.ts [--check]
//
// It writes sensitivity.json and tables.md in docs/corrections/2026-12-22/. With --check it compares them with the
// committed files instead and exits 1 when they differ.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TIMEOUT_RULES, trialValue, type TimeoutRule } from '../matrix-analysis.ts';

const ROOT = join(import.meta.dir, '../..');
const OUT = 'docs/corrections/2026-12-22';
const BENCH = 'docs/benchmarks';

type Range = [number, number];
type Cell = { id: string; label: string; passes: number; scored: number; tasks: number; pass_rate: number; pass_ci95: Range;
  usd_per_solve: number | null; usd_ci95: Range | null };
type Pair = { id: string; label: string; test: 'two-sided' | 'one-sided superiority' | 'none'; delta: number; ci95: Range; p: number | null; holm_p: number | null;
  ni_p: number | null; holm_ni_p: number | null; cost_ratio: number | null; cost_ratio_ci95: Range | null; call: string | null };
type Analysis = { cells: Cell[]; pairs: Pair[] };
type Trial = Parameters<typeof trialValue>[0] & { trial_id: string; cell: string; task: string };
type Study = { id: string; title: string; rule: TimeoutRule; plan: string; trials: string[]; lookups: string | null; committed: string; output: string;
  argv: (rule: TimeoutRule, scratch: string) => string[]; read: (raw: any) => Analysis };

const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const abs = (p: string) => join(ROOT, p);
const rows = (p: string): Trial[] => readFileSync(abs(p), 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));

const specWith = (spec: string, rule: TimeoutRule, scratch: string): string => {
  const p = join(scratch, 'spec.json');
  writeFileSync(p, JSON.stringify({ ...json(abs(spec)), timeout_rule: rule }));
  return p;
};
const analyze = (run: string, results: string, spec: string, lookups: string | null) => (rule: TimeoutRule, scratch: string) => [
  'scripts/frontier-harbor/analyze.ts', '--results', `${BENCH}/${run}/results/${results}`, '--spec', specWith(`${BENCH}/${run}/${spec}`, rule, scratch),
  ...(lookups ? ['--lookup-fails', `${BENCH}/${run}/results/${lookups}`] : []), '--out', join(scratch, 'out')];

const readAnalyze = (a: any): Analysis => {
  const models = Object.fromEntries((a.models as { id: string; label: string }[]).map((m) => [m.id, m.label]));
  const byId = Object.fromEntries(a.cells.map((c: any) => [c.id, c]));
  const harness = (id: string) => byId[id].label ?? byId[id].harness;
  const swaps: Pair[] = (a.model_swap?.primary ?? []).map((c: any) => ({ id: c.id, label: `${c.frontier_label} minus particle-1`, test: 'one-sided superiority',
    delta: c.d, ci95: c.ci95, p: c.p_superiority, holm_p: c.holm_p_superiority, ni_p: c.p_noninferiority, holm_ni_p: c.holm_p_noninferiority,
    cost_ratio: null, cost_ratio_ci95: null, call: c.call }));
  const low: Pair[] = (a.low_cost_swap?.calls ?? []).map((c: any) => ({ id: `${c.id}/low-cost`, label: `${a.low_cost_swap.method.label_a} minus ${a.low_cost_swap.method.label_b}`,
    test: 'one-sided superiority', delta: c.d, ci95: c.ci95, p: c.p_superiority_a, holm_p: c.holm_p_superiority_a, ni_p: null, holm_ni_p: null,
    cost_ratio: null, cost_ratio_ci95: null, call: c.call }));
  const harnesses: Pair[] = a.pairs.map((p: any) => ({ id: p.id, label: `${harness(p.cell)} minus ${harness(p.home)}, ${models[p.model] ?? p.model}`, test: 'two-sided',
    delta: p.delta, ci95: p.ci95, p: p.p_two_sided, holm_p: p.holm_p ?? null, ni_p: p.p_noninferiority, holm_ni_p: p.holm_p_noninferiority ?? null,
    cost_ratio: p.cost_per_solve_ratio?.ratio ?? null, cost_ratio_ci95: p.cost_per_solve_ratio?.ci95 ?? null, call: byId[p.cell].verdict }));
  return {
    cells: a.cells.map((c: any) => ({ id: c.id, label: `${harness(c.id)}, ${models[c.model] ?? c.model}`, passes: c.pass_rate.passes, scored: c.pass_rate.scored_trials,
      tasks: c.pass_rate.tasks, pass_rate: c.pass_rate.estimate, pass_ci95: c.pass_rate.ci95, usd_per_solve: c.cost.usd_per_solve, usd_ci95: c.cost.ci95 })),
    pairs: swaps.length || low.length ? [...swaps, ...low] : harnesses,
  };
};

const readCompare = (a: any): Analysis => {
  const label = Object.fromEntries(a.arms.map((c: any) => [c.id, c.label]));
  return {
    cells: a.arms.map((c: any) => ({ id: c.id, label: c.label, passes: c.passes, scored: c.scored_trials, tasks: c.tasks, pass_rate: c.pass_rate.estimate,
      pass_ci95: c.pass_rate.ci95, usd_per_solve: c.cost_per_solve.usd_per_solve, usd_ci95: c.cost_per_solve.ci95 })),
    pairs: a.pairs.map((p: any) => ({ id: `${p.b} vs ${p.a}`, label: `${label[p.b]} minus ${label[p.a]}`, test: 'two-sided', delta: p.difference.delta, ci95: p.difference.ci95,
      p: p.difference.p_two_sided, holm_p: null, ni_p: null, holm_ni_p: null, cost_ratio: p.cost_ratio?.ratio ?? null, cost_ratio_ci95: p.cost_ratio?.ci95 ?? null, call: p.reading })),
  };
};

const readAblation = (a: any): Analysis => ({
  cells: a.models.flatMap((m: any) => m.arms.map((c: any) => ({ id: c.cell, label: `${m.label}, ${c.arm}`, passes: c.cost.solves, scored: c.scored_trials, tasks: c.pass_rate.tasks,
    pass_rate: c.pass_rate.estimate, pass_ci95: c.pass_rate.ci95, usd_per_solve: c.cost.usd_per_solve, usd_ci95: c.cost.ci95 }))),
  pairs: [
    ...a.models.flatMap((m: any) => m.comparisons.map((c: any) => ({ id: `${m.model}: ${c.arm} vs ${c.reference}`, label: `${m.label}, ${c.arm} minus ${c.reference}`, test: 'two-sided',
      delta: c.estimate, ci95: c.ci95, p: c.p_two_sided, holm_p: c.holm_p, ni_p: null, holm_ni_p: null, cost_ratio: null, cost_ratio_ci95: null, call: null }))),
    ...a.pooled.map((c: any) => ({ id: `pooled: ${c.arm} vs full`, label: `Pooled, ${c.arm} minus full`, test: 'none', delta: c.estimate, ci95: c.ci95, p: null, holm_p: null,
      ni_p: null, holm_ni_p: null, cost_ratio: null, cost_ratio_ci95: null, call: c.verdict })),
  ],
});

const compare = (trials: string, extra: string[] = []) => (rule: TimeoutRule, scratch: string) => [
  'scripts/frontier-harbor/compare-models.ts', '--timeout-rule', rule, '--trials', `${BENCH}/${trials}`, ...extra, '--out', join(scratch, 'out')];

const FH = '2026-11-07-frontier-harness', PS = '2026-11-09-particle-swap', F312 = '2026-11-09-fable-5-2-coding', F322 = '2026-11-12-fable-5-2-coding-cc322',
  ABL = '2026-11-10-gstack-skill-ablation', NEON = '2026-12-gemini-neon-scoreboard';
const ANALYSIS = 'analysis.json';

const STUDIES: Study[] = [
  { id: 'frontier-harness', title: 'Eight harness and model pairs on coding tasks (2026-11-07)', rule: 'fail', plan: `${BENCH}/${FH}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${FH}/results/merged/trials.jsonl`], lookups: `${BENCH}/${FH}/results/lookup-fails.json`, committed: `${BENCH}/${FH}/results/analysis/analysis.json`, output: ANALYSIS,
    argv: analyze(FH, 'merged', 'analysis-spec.json', 'lookup-fails.json'), read: readAnalyze },
  { id: 'frontier-harness-extension', title: 'The same study, extension models (2026-11-07)', rule: 'fail', plan: `${BENCH}/${FH}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${FH}/results/extension/merged/trials.jsonl`], lookups: null, committed: `${BENCH}/${FH}/results/extension/analysis/analysis.json`, output: ANALYSIS,
    argv: analyze(FH, 'extension/merged', 'analysis-spec-extension.json', null), read: readAnalyze },
  { id: 'particle-swap', title: 'Particle-1 against frontier models, the nine main cells (2026-11-09)', rule: 'fail', plan: `${BENCH}/${PS}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${PS}/results/merged/run1-codegen/trials.jsonl`], lookups: `${BENCH}/${PS}/results/codegen/lookup-fails.json`,
    committed: `${BENCH}/${PS}/results/codegen/analysis/analysis.json`, output: ANALYSIS,
    argv: analyze(PS, 'merged/run1-codegen', 'analysis-spec.json', 'codegen/lookup-fails.json'), read: readAnalyze },
  { id: 'particle-swap-all', title: 'Particle-1 against frontier models and DeepSeek, all sixteen cells (2026-11-09)', rule: 'fail', plan: `${BENCH}/${PS}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${PS}/results/union/trials.jsonl`], lookups: `${BENCH}/${PS}/results/union/lookup-fails.json`,
    committed: `${BENCH}/${PS}/results/a1/analysis/analysis.json`, output: ANALYSIS,
    argv: analyze(PS, 'union', 'analysis-spec-a1.json', 'union/lookup-fails.json'), read: readAnalyze },
  { id: 'fable-5-2-coding', title: 'Claude Fable 5.2 on coding tasks, Claude Code 2.1.312 (2026-11-09)', rule: 'fail', plan: `${BENCH}/${F312}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${F312}/results/analysis-full-nostop/trials-full-nostop.jsonl`], lookups: null, committed: `${BENCH}/${F312}/results/analysis-full-nostop/analysis.json`, output: ANALYSIS,
    argv: compare(`${F312}/results/analysis-full-nostop/trials-full-nostop.jsonl`), read: readCompare },
  { id: 'fable-5-2-coding-cc322', title: 'Claude Fable 5.2 on coding tasks, Claude Code 2.1.322 (2026-11-12)', rule: 'fail', plan: `${BENCH}/${F322}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${F322}/results/merged/trials.jsonl`], lookups: null, committed: `${BENCH}/${F322}/results/analysis-full/analysis.json`, output: ANALYSIS,
    argv: compare(`${F322}/results/merged/trials.jsonl`, ['--run-id', 'fable-5-2-coding-cc322-2026-11']), read: readCompare },
  { id: 'gstack-skill-ablation', title: 'Removing gstack skills (2026-11-10)', rule: 'fail', plan: `${BENCH}/${ABL}/PREREGISTRATION.md`,
    trials: ['base', 'arms'].map((d) => `${BENCH}/${ABL}/results/merged/${d}/trials.jsonl`), lookups: null, committed: `${BENCH}/${ABL}/results/analysis.json`, output: 'ablation.json',
    argv: (rule, scratch) => {
      const records = join(scratch, 'trials.jsonl');
      writeFileSync(records, ['base', 'arms'].map((d) => readFileSync(abs(`${BENCH}/${ABL}/results/merged/${d}/trials.jsonl`), 'utf8')).join(''));
      return ['scripts/frontier-harbor/ablation.ts', 'analyze', '--results', records, '--spec', specWith(`${BENCH}/${ABL}/ablation-spec.json`, rule, scratch),
        '--headroom', `${BENCH}/${ABL}/results/stage0/headroom.json`, '--selection', `${BENCH}/${ABL}/results/stage0/selection.json`,
        '--stages', `${BENCH}/${ABL}/results/merged/stages.json`, '--out', join(scratch, 'out')];
    }, read: readAblation },
  { id: 'gemini-neon-scoreboard', title: 'Gemini 4 Neon on four harnesses (2026-12)', rule: 'verifier_decides', plan: `${BENCH}/${NEON}/PREREGISTRATION.md`,
    trials: [`${BENCH}/${NEON}/results/merged/trials.jsonl`], lookups: `${BENCH}/${NEON}/results/lookup-fails.json`, committed: `${BENCH}/${NEON}/results/analysis/analysis.json`, output: ANALYSIS,
    argv: analyze(NEON, 'merged', 'analysis-spec.json', 'lookup-fails.json'), read: readAnalyze },
];

const run = (s: Study, rule: TimeoutRule): Analysis => {
  const scratch = mkdtempSync(join(tmpdir(), 'he-timeout-scoring-'));
  try {
    mkdirSync(join(scratch, 'out'));
    const r = spawnSync('bun', ['--no-env-file', ...s.argv(rule, scratch)], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: scratch } });
    if (r.status !== 0) throw new Error(`${s.id} under ${rule}: ${r.stderr || r.stdout}`);
    const raw = readFileSync(join(scratch, 'out', s.output), 'utf8');
    if (rule === s.rule && raw !== readFileSync(abs(s.committed), 'utf8')) throw new Error(`${s.id}: the analysis under its own rule differs from ${s.committed}`);
    const read = s.read(JSON.parse(raw));
    return { cells: read.cells, pairs: read.pairs.filter((x) => x.ci95) };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

const changed = (s: Study): { [cell: string]: string[] } => {
  const raw = s.lookups ? json(abs(s.lookups)) : [];
  const lookups = new Set<string>(Array.isArray(raw) ? raw : raw.trial_ids);
  const out: { [cell: string]: string[] } = {};
  for (const t of s.trials.flatMap(rows)) {
    if (lookups.has(t.trial_id) || trialValue(t, 'fail') === trialValue(t, 'verifier_decides')) continue;
    (out[t.cell] ??= []).push(t.trial_id);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)).map(([c, ids]) => [c, ids.sort()]));
};

const studies = STUDIES.map((s) => {
  const [fail, verifier] = TIMEOUT_RULES.map((rule) => run(s, rule)) as [Analysis, Analysis];
  const trials = changed(s);
  return { id: s.id, title: s.title, preregistered_rule: s.rule, plan: s.plan, committed_analysis: s.committed,
    changed_trials: Object.values(trials).flat().length, trials_by_cell: trials, fail, verifier_decides: verifier };
});

const pct = (x: number) => (100 * x).toFixed(1) + '%';
const pts = (x: number) => (x > 0 ? '+' : '') + (100 * x).toFixed(1);
const usd = (x: number) => '$' + x.toFixed(4);
const p = (x: number | null) => (x === null ? 'not planned' : x === 1 ? '1' : x.toFixed(8));
const range = (r: Range, f: (x: number) => string) => `[${f(r[0])}, ${f(r[1])}]`;
const cellText = (c: Cell) => `${pct(c.pass_rate)} ${range(c.pass_ci95, pct)}`;
const costText = (c: Cell) => (c.usd_per_solve === null ? 'not computed' : `${usd(c.usd_per_solve)}${c.usd_ci95 ? ' ' + range(c.usd_ci95, usd) : ''}`);
const testText = (x: Pair) => (x.p === null ? 'no test' : `${p(x.p)} / ${x.holm_p === null ? 'none' : p(x.holm_p)}`);
const niText = (x: Pair) => (x.ni_p === null ? 'none' : `${p(x.ni_p)} / ${x.holm_ni_p === null ? 'none' : p(x.holm_ni_p)}`);

const stage0 = new Set<string>(json(abs(`${BENCH}/${ABL}/results/merged/stages.json`)).stage0);
const table = (s: (typeof studies)[number]): string => {
  const strict = s.preregistered_rule === 'fail';
  const old = s.verifier_decides, now = s.fail;
  const [a, b] = strict ? ['published', 'corrected'] : ['planned rule', 'time limit as a fail'];
  const cells = old.cells.map((c, i) => [c, now.cells[i]!] as const).map(([x, y]) => `| ${x.label} | ${x.passes}/${x.scored} | ${y.passes}/${y.scored} | ${cellText(x)} | ${cellText(y)} | ${costText(x)} | ${costText(y)} |`);
  const pairs = old.pairs.map((c, i) => [c, now.pairs[i]!] as const).map(([x, y]) => `| ${x.label} | ${pts(x.delta)} ${range(x.ci95, pts)} | ${pts(y.delta)} ${range(y.ci95, pts)} | ${testText(x)} | ${testText(y)} | ${niText(x)} | ${niText(y)} | ${x.call ?? 'none'} | ${y.call ?? 'none'} |`);
  const early = Object.values(s.trials_by_cell).flat().filter((id) => stage0.has(id)).length;
  return [`## ${s.title}`, '', `Planned rule: \`${s.preregistered_rule}\`. Tries whose score depends on the rule: ${s.changed_trials}${early ? `, ${early} of them before the main stage, which these tables leave out` : ''}.`, '',
    `| Pair | Passes, ${a} | Passes, ${b} | Pass rate, ${a} | Pass rate, ${b} | Cost per solve, ${a} | Cost per solve, ${b} |`, '| --- | --- | --- | --- | --- | --- | --- |', ...cells, '',
    `| Comparison | Difference, ${a} | Difference, ${b} | p / Holm p, ${a} | p / Holm p, ${b} | Not-worse p / Holm p, ${a} | Not-worse p / Holm p, ${b} | Call, ${a} | Call, ${b} |`,
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |', ...pairs, ''].join('\n');
};

const tables = ['# Time-limit correction, full tables', '', 'Generated by `bun scripts/corrections/timeout-scoring-2026-12-22.ts`; do not edit by hand.', '',
  'Passes are plain counts. Pass rates are the planned estimate: the mean over tasks of each task\'s own pass rate, so every task counts the same. Differences are in percentage points with 95% ranges. "None" means the plan made no such test or correction.', '',
  ...studies.map(table)].join('\n').trimEnd() + '\n';
const data = JSON.stringify({ studies }, null, 1) + '\n';

let stale = false;
for (const [name, text] of [['sensitivity.json', data], ['tables.md', tables]] as const) {
  if (!process.argv.includes('--check')) { mkdirSync(abs(OUT), { recursive: true }); writeFileSync(abs(`${OUT}/${name}`), text); continue; }
  if (readFileSync(abs(`${OUT}/${name}`), 'utf8') !== text) { console.error(`${OUT}/${name} is stale: run bun scripts/corrections/timeout-scoring-2026-12-22.ts`); stale = true; }
}
if (stale) process.exit(1);
