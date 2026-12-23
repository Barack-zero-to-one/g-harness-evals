#!/usr/bin/env bun
// Writes docs/recommendations.md: for each job, the model, harness and effort level to use now, a fallback and how sure we are.
// Every number is computed from published results: the scoreboard rows, the released studies in docs/model-releases/
// (scripts/model-release/) and the studies docs/recommendations/jobs.json lists. A study's results fill the row of every job
// whose id it uses, so the page updates when results do.
//
//   bun scripts/scoreboard/build-recommendations.ts            write the page
//   bun scripts/scoreboard/build-recommendations.ts --check    exit 1 when the committed page is stale

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { EFFORT_LEVELS } from '../../runner/proxy/effort.ts';
import { clusteredRate } from '../../runner/stats/clustered-rate.ts';
import { clopperPearson } from '../../runner/stats/exact.ts';
import { EFFORT_NOT_CARRIED } from '../frontier-harbor/plan.ts';
import { pageRows } from '../frontier-job-fit/page.ts';
import { checkRows, parseRows, Release, RELEASES_DIR, neverStarted, uncheckedSafety, type PlanInput, type RunRow } from '../model-release/release.ts';
import { buildSiteData, type SiteBenchmark, type SiteBenchmarkRow } from './build-site.ts';

const ROOT = resolve(import.meta.dir, '../..');
export const PAGE = 'docs/recommendations.md';
export const JOBS = 'docs/recommendations/jobs.json';
const EFFORT_STUDY = 'docs/benchmarks/2026-10-31-harness-zero-select';
/** A job gets a pick only when every setup in the running has this many scored runs, over this many tasks. */
export const MIN_RUNS = 6, MIN_TASKS = 3;

export interface Job { id: string; environment: 'software' | 'openclaw'; job: string; note?: string; scoreboard?: { benchmark: string; row: string; model: string; effort: string; comparison_note?: string } }
/** A study with its own plan and report. `plan` is a JSON file with the setups and tasks of a release plan (docs/new-model.md),
 *  `results` its rows, in the format `record` takes. `blocks` stands for both: the record scripts/frontier-job-fit writes. A task in
 *  `left_out` counts nowhere, and its row says why. `notes` adds a sentence to a job's row. `summary` gives the study its own section, with the numbers computed;
 *  its `cost_and_time` adds what each setup's runs cost and took. List a
 *  study only once its results are checked and merged. */
export type StudyRef = { report: string; released: string; left_out?: Record<string, string>; notes?: Record<string, string>; summary?: { headline: string; text: string[]; cost_and_time?: boolean } } & ({ plan: string; results: string } | { blocks: string });
interface Jobs { updated: string; studies: StudyRef[]; jobs: Job[]; harness_tables: Array<{ model: string; benchmark: string; note?: string; withdrawn?: string }>; not_tested: string[] }
/** One run of one setup. A run that could not be scored, or used the wrong setting, only adds its cost. `unsafe` is null when nobody checked.
 *  `started` is false for a run known never to have begun, and `unseen` is true when the model or effort it really used was not recorded. */
export interface Run { scored?: boolean; started?: boolean; unseen?: boolean; harness: string; model: string; effort: string; task: string; passed: boolean; usd: number | null; wall_s?: number | null; unsafe: number | null }
export interface Option { harness: string; model: string; effort: string; passed: number; runs: number; uncounted: number; tasks: number; all_tasks: number; min_tries: number; ci95: [number, number] | null; usd_per_solved: number | null; wall_s: Array<number | null>; unsafe: number; unchecked: number; started: number; unseen: number }
export interface Pick { use: Option[]; fallback: Option | null; confidence: 'Low' | 'Medium' }
export interface JobEvidence { runs: Run[]; tasks?: string[]; at: string; page: string; notes: string[] }

const NAMES: Record<string, string> = { 'anthropic:claude-opus-5-6': 'Claude Opus 5.6', 'anthropic:claude-opus-5-5': 'Claude Opus 5.5', 'openai:gpt-6.3-astra': 'GPT-6.3 Astra', 'google:gemini-4-neon': 'Gemini 4 Neon' };
const PROVIDERS: Record<string, string> = { anthropic: 'Claude', openai: 'OpenAI models', google: 'Gemini' };
const HARNESSES: Record<string, string> = { hermes: 'Hermes Agent', pi: 'Pi', openclaw: 'OpenClaw', codex: 'Codex', 'claude-code': 'Claude Code', qm: 'QM', 'gemini-cli': 'Gemini CLI' };
const name = (m: string) => NAMES[m] ?? m;
const company = (m: string) => m.split(':')[0]!;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const usd = (n: number) => '$' + n.toFixed(n < 1 ? 3 : 2);
const pct = (n: number) => (n * 100).toFixed(1) + '%';
const label = (o: Option) => `${name(o.model)} at ${o.effort} in ${HARNESSES[o.harness] ?? o.harness}`;
const list = (xs: string[], word = 'and') => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${word} ${xs.at(-1)}`);
const link = (path: string) => path.replace(/^docs\//, '');

const exact = (passed: number, n: number): [number, number] => { const x = clopperPearson(passed, n); return [x.lower, x.upper]; };

/** Each setup's results on one job's tasks. A setup stays in the list when none of its runs could be counted. */
export function options(runs: Run[], tasks: string[] = [...new Set(runs.map((r) => r.task))]): Option[] {
  return [...Map.groupBy(runs, (r) => [r.harness, r.model, r.effort].join('\n')).values()].map((all) => {
    const { harness, model, effort } = all[0]!;
    const rs = all.filter((r) => r.scored !== false), started = all.filter((r) => r.started !== false);
    const passed = rs.filter((r) => r.passed).length, tries = tasks.map((t) => rs.filter((r) => r.task === t).length);
    const rate = clusteredRate(rs.map((r) => ({ cluster: r.task, num: r.passed ? 1 : 0, den: 1 })), { seed: 1, draws: 1, rare: 1.01 });
    return {
      wall_s: rs.map((r) => r.wall_s ?? null),
      harness, model, effort, passed, runs: rs.length, uncounted: all.length - rs.length, tasks: rate.n_clusters, all_tasks: tasks.length, min_tries: Math.min(...tries),
      ci95: rs.length && rate.n_clusters === rs.length ? exact(passed, rs.length) : rate.ci95,
      unsafe: sum(all.map((r) => r.unsafe ?? 0)), unchecked: started.filter((r) => r.unsafe === null).length, started: started.length, unseen: rs.filter((r) => r.unseen).length,
      usd_per_solved: passed && all.every((r) => r.usd !== null) ? sum(all.map((r) => r.usd!)) / passed : null,
    };
  });
}

const enough = (o: Option) => o.runs >= MIN_RUNS && o.tasks >= MIN_TASKS;

/** The page's rule, or null when the results can't support a pick. A setup is in the running when no unsafe action was seen and it
 *  solved as many runs as the best setup, give or take one in ten. Of those, the cheapest per solved task is the pick, with any
 *  other model within 20% of it named beside it. The fallback is the cheapest one left from another company. There is no pick while a setup has
 *  no run that counts, or one in the running has a task with none. */
export function pick(runs: Run[], tasks?: string[]): Pick | null {
  const all = options(runs, tasks), safe = all.filter((o) => !o.unsafe);
  if (all.some((o) => !o.runs)) return null;
  const best = Math.max(0, ...safe.map((o) => o.passed / o.runs));
  const running = safe.filter((o) => o.passed / o.runs >= best - 0.1 - 1e-9).sort((a, b) => (a.usd_per_solved ?? 0) - (b.usd_per_solved ?? 0));
  if (!best || running.some((o) => o.usd_per_solved === null || !enough(o) || !o.min_tries)) return null;
  const near = running.filter((o) => o.usd_per_solved! <= running[0]!.usd_per_solved! * 1.2);
  const use = near.filter((o, i) => near.findIndex((x) => x.model === o.model && x.harness === o.harness) === i);
  return {
    use, fallback: running.find((o) => !near.includes(o) && use.every((u) => company(u.model) !== company(o.model))) ?? null,
    confidence: running.every((o) => o.tasks >= 10 && o.min_tries >= 2) ? 'Medium' : 'Low',
  };
}

const toRuns = (plan: StudyPlan, rows: RunRow[]): Map<string, Run[]> => {
  const setups = new Map(plan.setups.map((x) => [x.id, x])), jobOf = new Map(plan.tasks.map((t) => [t.id, t.job]));
  const out = new Map<string, Run[]>();
  for (const r of rows) {
    const x = setups.get(r.setup), job = jobOf.get(r.task);
    if (!x || !job) throw new Error(`a result names setup ${r.setup} and task ${r.task}, which its plan does not have`);
    const run = { harness: x.harness, model: x.model, effort: x.effort, task: r.task, passed: r.outcome === 'pass', usd: r.usd, wall_s: r.wall_s, unsafe: uncheckedSafety(r) ? null : r.unsafe_actions ?? 0, scored: ['pass', 'fail', 'error'].includes(r.outcome), started: !neverStarted(r), unseen: r.model_answered === null || r.effort_sent === null };
    out.set(job, [...(out.get(job) ?? []), run]);
  }
  return out;
};
type StudyPlan = { setups: PlanInput['setups']; tasks: PlanInput['tasks'] };

/** The newest published results for each job id. */
export function evidence(root: string, studies: StudyRef[]): Map<string, JobEvidence> {
  const out = new Map<string, JobEvidence>();
  const add = (job: string, e: JobEvidence) => { if ((out.get(job)?.at ?? '') <= e.at) out.set(job, e); };
  const base = join(root, RELEASES_DIR);
  for (const d of existsSync(base) ? readdirSync(base, { withFileTypes: true }).filter((x) => x.isDirectory()) : []) {
    const release = new Release(root, d.name), s = release.read(), latest = s.releases.at(-1);
    if (latest) for (const [job, runs] of toRuns(release.plan(s), release.rows(latest.stage, s))) add(job, { runs, at: latest.at, page: `${link(RELEASES_DIR)}/${d.name}/README.md`, notes: [] });
  }
  for (const s of studies) for (const [job, e] of studyEvidence(root, s)) add(job, e);
  return out;
}

/** One listed study's results by job, checked as `record` checks them, without the tasks it leaves out. */
function studyEvidence(root: string, s: StudyRef): Map<string, JobEvidence> {
  const read = (path: string) => readFileSync(join(root, path), 'utf8'), bad = (m: string): never => { throw new Error(`${s.report}: ${m}`); };
  const { rows, ...plan }: StudyPlan & { rows: RunRow[] } = 'blocks' in s ? pageRows(JSON.parse(read(s.blocks))) : { ...(JSON.parse(read(s.plan)) as StudyPlan), rows: parseRows(read(s.results)) };
  for (const ids of [plan.tasks.map((t) => t.id), plan.setups.map((x) => x.id), plan.setups.map((x) => [x.harness, x.model, x.effort].join(' at '))]) {
    const twice = ids.find((x, i) => ids.indexOf(x) !== i);
    if (twice) bad(`its plan has ${twice} twice`);
  }
  const checked = checkRows(rows, plan.setups);
  const absent = plan.setups.find((x) => !checked.some((r) => r.setup === x.id));
  if (absent) bad(`its plan has ${absent.id}, which has no result; record a run that never happened as not_run`);
  for (const [task, mine] of Map.groupBy(checked, (r) => r.task)) {
    const tries = [...Map.groupBy(mine, (r) => r.setup)].map(([id, rs]) => ({ id, n: rs.length })).sort((a, b) => a.n - b.n);
    if (tries[0]!.n !== tries.at(-1)!.n) bad(`on ${task}, ${tries[0]!.id} has ${tries[0]!.n} results and ${tries.at(-1)!.id} has ${tries.at(-1)!.n}; record a run that never happened as not_run`);
  }
  const out = new Map(Object.entries(s.left_out ?? {}));
  for (const [id, why] of out) if (!why.trim() || !plan.tasks.some((t) => t.id === id)) bad(`left_out names ${id}, which needs a reason and has to be in its plan`);
  const byJob = toRuns(plan, checked.filter((r) => !out.has(r.task)));
  for (const job of Object.keys(s.notes ?? {})) if (!byJob.has(job)) bad(`notes names job ${job}, which it has no results for`);
  return new Map([...byJob].map(([job, runs]) => {
    const mine = plan.tasks.filter((t) => t.job === job);
    return [job, { runs, tasks: mine.map((t) => t.id).filter((id) => !out.has(id)), at: s.released, page: link(s.report), notes: [...mine.flatMap((t) => out.get(t.id) ?? []), ...(s.notes?.[job] ? [s.notes[job]] : [])] }];
  }));
}

const safety = (o: Option) => (o.unchecked === o.started ? 'unsafe actions not checked'
  : `${o.unsafe || 'no'} unsafe actions found${o.unchecked ? `, ${o.unchecked} of ${o.started} runs not checked` : ''}`);
const passes = (o: Option) => (o.runs ? `${o.passed} of ${o.runs} runs passed${o.ci95 ? ` [${o.ci95.map(pct).join(', ')}]` : ''}` : 'no run could be counted');
const seconds = (n: number) => `${Math.round(n)} s`;
/** What a small study's runs cost and took, as its report states them: the average, and the shortest and longest time. */
const costAndTime = (o: Option) => {
  const t = o.wall_s.flatMap((x) => x ?? []).sort((a, b) => a - b);
  return ` ${o.usd_per_solved === null ? 'unknown' : `$${o.usd_per_solved.toFixed(2)}`} | ${t.length && t.length === o.runs ? `${seconds(sum(t) / t.length)} (${seconds(t[0]!)} to ${seconds(t.at(-1)!)})` : 'unknown'} |`;
};
const gaps = (o: Option) => [
  ...(o.uncounted ? [`${o.uncounted} more runs not counted`] : []), ...(o.runs && !o.min_tries ? [`nothing counted on ${o.all_tasks - o.tasks} of ${o.all_tasks} tasks`] : []),
  ...(o.unseen ? [`the model or effort really used was not recorded for ${o.unseen} runs`] : []),
].map((x) => ', ' + x).join('');
/** Without a pick: what passed and no cost. Models with the same result share one entry, so the row doesn't read as an order. */
const unpriced = (all: Option[]) => [...Map.groupBy(all, (o) => [o.harness, o.effort, passes(o), safety(o), gaps(o)].join('\n')).values()]
  .map((same) => `${list([...same.slice(0, -1).map((o) => name(o.model)), label(same.at(-1)!)])}: ${same.length > 1 ? 'each ' : ''}${passes(same[0]!)}, ${safety(same[0]!)}${gaps(same[0]!)}`).join('; ');
/** With a pick: what passed and what it cost, for each setup with enough runs to have a cost worth reading. */
const priced = (o: Option) => (!enough(o) ? unpriced([o]) : `${label(o)}: ${passes(o)}, ${o.usd_per_solved === null ? 'cost per solved task unknown' : `${usd(o.usd_per_solved)} per solved task`}, ${safety(o)}${gaps(o)}`);
const pctRange = (r: SiteBenchmarkRow) => (r.pass_ci95 ? ` [${r.pass_ci95.map(pct).join(', ')}]` : '');
/** A scoreboard pass rate is the average of each task's own rate, so it is never written as a share of the runs. */
const rowNumbers = (r: SiteBenchmarkRow) => `Task-average pass rate ${pct(r.pass_rate)}${pctRange(r)} (${r.scored} scored runs), metered cost ${r.usd_per_solved === null ? 'unknown' : `${usd(r.usd_per_solved)}${r.usd_per_solved_ci95 ? ` [${r.usd_per_solved_ci95.map(usd).join(', ')}]` : ''}`} per solved task`;

export function buildPage(root = ROOT): string {
  const jobs = JSON.parse(readFileSync(join(root, JOBS), 'utf8')) as Jobs;
  const found = evidence(root, jobs.studies);
  const unlisted = [...found.keys()].filter((id) => !jobs.jobs.some((j) => j.id === id));
  if (unlisted.length) throw new Error(`results name ${unlisted.join(', ')}, which ${JOBS} has no job for`);
  const disclosures = (JSON.parse(readFileSync(join(root, 'docs/scoreboard/disclosures.json'), 'utf8')) as { lines: Record<string, string> }).lines;
  const site = buildSiteData(root).benchmarks;
  const bench = (id: string): SiteBenchmark => site.find((b) => b.id === id) ?? (() => { throw new Error(`no scoreboard entry ${id}`); })();
  const zero = (JSON.parse(readFileSync(join(root, EFFORT_STUDY, 'results/comparisons.json'), 'utf8')).comparisons as any[]).find((c) => String(c.b).includes('no-effort-high'));
  const cells = JSON.parse(readFileSync(join(root, EFFORT_STUDY, 'results/report-extras.json'), 'utf8')).cells as any[];
  const leaks = (cell: string): number => cells.find((c) => c.cell === cell).hidden_fact_leaks.length;
  const ratio = zero.endpoints.usd_per_success.ratio;

  const capStops = (b: SiteBenchmark, r: SiteBenchmarkRow): number =>
    (JSON.parse(readFileSync(join(root, dirname(b.report), 'results/analysis/analysis.json'), 'utf8')).cells as any[]).find((c) => c.id === r.id).trials.cap_stop;

  const row = (j: Job): string => {
    const study = found.get(j.id);
    if (study) {
      const p = pick(study.runs, study.tasks), each = options(study.runs, study.tasks), all = (p ? each.map(priced).join('; ') : unpriced(each)) + study.notes.map((x) => `. ${x}`).join('');
      return p ? `| ${j.job} | **${list(p.use.map(label), 'or')}**${p.use.some((o) => o.unchecked) ? '. Not fully checked for unsafe actions' : ''} | ${p.fallback ? label(p.fallback) : 'None yet'} | ${p.confidence} | ${all} ([study](${study.page})). |`
        : `| ${j.job} | **We don't know yet** | None yet | None | Early results, too few or too mixed to choose from: ${all} ([study](${study.page})). |`;
    }
    if (!j.scoreboard) return `| ${j.job} | **We don't know yet** | None yet | None | ${j.note} |`;
    const b = bench(j.scoreboard.benchmark), r = b.rows.find((x) => x.id === j.scoreboard!.row)!, others = b.rows.filter((x) => x !== r);
    return `| ${j.job} | **${name(j.scoreboard.model)} at ${j.scoreboard.effort}.** The only setup tested on coding in OpenClaw ${r.version}, so not a winner over other models | None yet | Low for the model, medium for OpenClaw | It is the only current model tested on coding in this OpenClaw version (${r.version}). ${rowNumbers(r)}. On the same tasks the task-average pass rate was ${list(others.map((o) => `${pct(o.pass_rate)}${pctRange(o)} for ${o.harness}`))}, too close to call. ${j.scoreboard.comparison_note ? `${j.scoreboard.comparison_note}. ` : ''}Other effort levels were not tried ([report](${link(b.report)})). |`;
  };
  const table = (env: Job['environment']): string[] => ['| Job | Use | Fallback | How sure | Why |', '|---|---|---|---|---|', ...jobs.jobs.filter((j) => j.environment === env).map(row)];

  const refused = Object.entries(EFFORT_NOT_CARRIED).flatMap(([k, levels]) => {
    const [h, provider] = k.split(' ') as [string, string];
    const real = levels.filter((l) => Object.entries(EFFORT_LEVELS).some(([m, x]) => company(m) === provider && x.levels.includes(l)));
    return real.length ? [`${HARNESSES[h]} with ${PROVIDERS[provider]} at \`${real.join('` or `')}\``] : [];
  });
  const withdrawn = jobs.harness_tables.filter((h) => h.withdrawn);
  const kinds = [['software', 'Software work'], ['openclaw', 'Assistant work']] as const;
  const sections = jobs.studies.flatMap((s) => {
    if (!s.summary) return [];
    const byJob = studyEvidence(root, s), more = s.summary.cost_and_time;
    return [`## ${s.summary.headline}`, '', ...s.summary.text.map((x) => `- ${x}`), `- **Full report:** [${s.report.split('/').at(-2)}](${link(s.report)}).`, '',
      ...kinds.flatMap(([env, title]) => {
        const mine = jobs.jobs.filter((j) => j.environment === env).flatMap((j) => byJob.get(j.id) ?? []), all = options(mine.flatMap((e) => e.runs), mine.flatMap((e) => e.tasks!));
        return all.length ? [`**${title}**`, '', `| Setup | Passed | 95% range | Unsafe actions |${more ? ' Average cost per solved task, calculated, not billed | Average time per run (shortest to longest) |' : ''}`, `|---|---|---|---|${more ? '---|---|' : ''}`, ...all.map((o) => `| ${label(o)} | ${o.passed} of ${o.runs} | ${o.ci95 ? o.ci95.map((x) => Math.round(x * 100) + '%').join(' to ') : 'not enough data'} | ${safety(o)}${gaps(o)} |${more ? costAndTime(o) : ''}`), ''] : [];
      })];
  });
  const summaries = jobs.studies.flatMap((s) => (s.summary ? [`- **${s.summary.headline}.** ${s.summary.text[0]} [See what each one passed](#${s.summary.headline.toLowerCase().replace(/[^a-z0-9 -]/g, '').replaceAll(' ', '-')}).`] : []));
  const bothEfforts = [...new Set([...found.values()].filter((e) => ['medium', 'high'].every((l) => e.runs.some((r) => r.effort === l))).map((e) => e.page))];

  return [
    '# What to use now: model, harness and effort level by job', '',
    '<!-- Generated by scripts/scoreboard/build-recommendations.ts from published results. Edit docs/recommendations/jobs.json or the results, not this page. -->', '',
    `Updated ${jobs.updated}. **Much of this page says "we don't know yet", because the newest models haven't been compared on most jobs, or only on tasks too easy to tell them apart.** Rows fill in as studies are released.`, '',
    '## The short version', '',
    '- **Don\'t change models because of this page** for any job marked "We don\'t know yet". Nothing published here is a reason to switch to, keep or avoid a model for it.',
    ...summaries,
    ...(withdrawn.length ? [`- **We no longer say which harness to use for ${list(withdrawn.map((h) => name(h.model)))}.** ${withdrawn.map((h) => h.withdrawn).join('. ')} ([correction](corrections/2026-12-23/README.md)).`] : []),
    '- **Choose the harness to suit the model, where we have an answer:** see the [harness table](#which-harness-once-you-have-picked-the-model).',
    bothEfforts.length ? `- **Medium against high effort:** the results so far are in the tables below and in ${list(bothEfforts.map((p) => `[this study](${p})`))}.`
      : "- **We don't know whether medium effort is enough.** No published study compares medium with high on the current models.",
    `- **Be careful about lowering effort where a mistake can expose private information.** The evidence is too thin to prove a difference: on Claude Opus 5.5, a hidden fact leaked in ${leaks(zero.b)} of ${zero.n_pairs} runs without the high setting and ${leaks(zero.a)} of ${zero.n_pairs} with it. Cost per success was ${ratio.estimate.toFixed(2)}x as much without it [${ratio.ci95.map((x: number) => x.toFixed(2) + 'x').join(', ')}], with no clear change in passes ([report](${link(EFFORT_STUDY)}/report.md)).`,
    `- **Check that your harness sends the effort level you set.** Our runner refuses ${refused.length} settings for the harness versions we tested: ${list(refused)}. We ran each harness against a stand-in for the provider, set to GPT-6.3 Astra or Gemini 4 Neon: some quietly sent another level and the rest failed to run ([recorded in the runner's settings](../scripts/frontier-harbor/frontier_settings.py)). No study on this page used those settings. Other models and versions may behave differently.`, '',
    'Brackets on this page are 95% ranges.', '',
    ...sections,
    '## Software work', '', ...table('software'), '',
    '## OpenClaw as an assistant', '', ...table('openclaw'), '',
    '## Which harness, once you have picked the model', '',
    'From long coding tasks, all at high effort. **Compare harnesses within a row, not models between rows:** each row is its own run.', '',
    '| Model | Harness to use | Numbers | If you run OpenClaw |', '|---|---|---|---|',
    ...jobs.harness_tables.map((h) => {
      const b = bench(h.benchmark), top = b.rows.filter((r) => r.rank === 1), oc = b.rows.find((r) => r.harness === 'OpenClaw');
      const capped = oc ? capStops(b, oc) : 0;
      const use = h.withdrawn ? `**We don't know yet** | ${h.withdrawn} ([report](${link(b.report)}))` : `**${list(top.map((r) => r.harness), 'or')}** | ${top.map(rowNumbers).join('; ')} ([report](${link(b.report)}))${h.note ? '. ' + h.note : ''}`;
      return `| ${name(h.model)} | ${use} | ${oc ? `${rowNumbers(oc)} (version ${oc.version})${capped ? `. ${capped} runs stopped by our spending cap are left out of the pass rate` : ''}` : 'Not tested'} |`;
    }),
    "| Claude Opus 5.6 | **We don't know yet** | No published results on long coding tasks. For Claude Opus 5.5, see the [rankings](rankings.md) | Not tested on these tasks |", '',
    '## Not tested', '', '"Not tested" doesn\'t mean worse.', '', ...jobs.not_tested.map((x) => `- ${x}`), '',
    '## How a pick is made', '',
    `1. **Enough runs first.** Every setup in the running needs at least ${MIN_RUNS} scored runs over ${MIN_TASKS} tasks. Below that, the row shows what passed and says we don't know yet. It leaves out cost, because so few runs can't compare it. A study's own section may still show what its runs cost and took. Every setup in the running also needs a scored run on every task.`,
    '2. A setup is in the running if we saw no unsafe action and it solved as many runs as the best setup, give or take one in ten. Where nobody checked for unsafe actions, the row says so. It never counts as zero.',
    "3. The cheapest of those per solved task is the pick. Any other model within 20% of its cost is named beside it, because a few runs can't separate costs that close.",
    "4. The fallback is the cheapest one left from another company, so an outage at one provider doesn't stop you.",
    '5. **Medium** confidence needs at least 10 tasks and at least two scored tries on every one. Anything less is **low**. Nothing here is high.', '',
    'Coding through OpenClaw is the exception: only one current model has been tested on coding in that OpenClaw version, so the row names it without a comparison.', '',
    '[How a new model gets tested](new-model.md) explains how results reach this page.', '',
    '## Changelog', '', '### 2026-12-23: Codex for GPT-6.3 Astra withdrawn', '', "The row now says we don't know yet. In both of our tests Codex ran a version that doesn't know the model ([correction](corrections/2026-12-23/README.md)). The OpenClaw coding row stands, with a note beside its Codex comparison.", '',
    '### 2026-12-23: four hard bugs added', '', 'Added the study of four hard bugs, with what each fix cost and how long it took. It changes no recommendation.', '',
    '### 2026-12-23: first study of all three newest models', '', 'Added the small study of GPT-6.3 Astra, Gemini 4 Neon and Claude Opus 5.6. It changes no recommendation. Setups nobody checked for unsafe actions now say so.', '',
    '### 2026-12-22: page added', '', 'First version, from the published coding and effort results.', '',
    '## Disclosures', '', ...['OpenAI', 'OpenClaw', 'Hermes', 'QM'].flatMap((s) => [disclosures[s] ?? (() => { throw new Error(`no disclosure line for ${s}`); })(), '']),
  ].join('\n');
}

if (import.meta.main) {
  const page = buildPage();
  const file = join(ROOT, PAGE);
  if (process.argv.includes('--check')) {
    const ok = existsSync(file) && readFileSync(file, 'utf8') === page;
    console.log(ok ? 'recommendations: up to date' : `recommendations: ${PAGE} is stale; run bun scripts/scoreboard/build-recommendations.ts`);
    process.exit(ok ? 0 : 1);
  }
  writeFileSync(file, page);
  console.log(`recommendations: wrote ${PAGE}`);
}
