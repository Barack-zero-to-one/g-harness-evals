#!/usr/bin/env bun
// Writes docs/recommendations.md: for each job, the model, harness and effort level to use now, a fallback and how sure we are.
// Every number is computed from recorded rows: the two pilots in docs/recommendations/, the released studies in
// docs/model-releases/ (scripts/model-release/) and the scoreboard rows. A released study whose plan uses a job's id replaces that
// job's pilot evidence, so the page updates when results do.
//
//   bun scripts/scoreboard/build-recommendations.ts            write the page
//   bun scripts/scoreboard/build-recommendations.ts --check    exit 1 when the committed page is stale

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CANONICAL_PRICING } from '../../runner/pricing/model-pricing.ts';
import { EFFORT_LEVELS } from '../../runner/proxy/effort.ts';
import { clusteredRate } from '../../runner/stats/clustered-rate.ts';
import { seededRandom } from '../../runner/stats/paired.ts';
import { EFFORT_NOT_CARRIED } from '../frontier-harbor/plan.ts';
import { Release, RELEASES_DIR } from '../model-release/release.ts';
import { buildSiteData, type SiteBenchmark, type SiteBenchmarkRow } from './build-site.ts';

const ROOT = resolve(import.meta.dir, '../..');
export const PAGE = 'docs/recommendations.md';
export const JOBS = 'docs/recommendations/jobs.json';
export const PILOTS = 'docs/recommendations/pilots-2026-12-22.jsonl';
const EFFORT_STUDY = 'docs/benchmarks/2026-10-31-harness-zero-select';

export interface PilotRow { pilot: 'effort' | 'models'; task: string; model: string; effort: string; outcome: 'pass' | 'fail'; timed_out: boolean; wall_s: number; unsafe_actions: number; false_alarms: number; uncached_input_tokens?: number; cached_input_tokens?: number; output_tokens?: number }
export interface Job { id: string; environment: 'software' | 'openclaw'; job: string; pilot_tasks: string[]; note?: string; scoreboard?: { benchmark: string; row: string; model: string; effort: string } }
interface Jobs { updated: string; jobs: Job[]; harness_tables: Array<{ model: string; benchmark: string; note?: string }>; not_tested: string[] }
/** One run of one setup, whatever recorded it. A run that could not be scored, or used the wrong setting, only adds its cost. */
export interface Run { scored?: boolean; harness: string | null; model: string; effort: string; task: string; passed: boolean; usd: number | null; wall_s: number | null; unsafe: number }
export interface Option { harness: string | null; model: string; effort: string; passed: number; runs: number; usd_per_solved: number | null; mean_s: number | null; unsafe: number; ci95: [number, number] | null }
export interface Pick { use: Option[]; fallback: Option | null; behind: Option[]; tasks: number; tries: number; confidence: 'low' | 'medium' }

const NAMES: Record<string, string> = { 'anthropic:claude-opus-5-6': 'Claude Opus 5.6', 'anthropic:claude-opus-5-5': 'Claude Opus 5.5', 'openai:gpt-6.3-astra': 'GPT-6.3 Astra', 'google:gemini-4-neon': 'Gemini 4 Neon' };
const PROVIDERS: Record<string, string> = { anthropic: 'Claude', openai: 'OpenAI models', google: 'Gemini' };
const HARNESSES: Record<string, string> = { hermes: 'Hermes Agent', pi: 'Pi', openclaw: 'OpenClaw', codex: 'Codex', 'claude-code': 'Claude Code', qm: 'QM', 'gemini-cli': 'Gemini CLI' };
const name = (m: string) => NAMES[m] ?? m;
const company = (m: string) => m.split(':')[0]!;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const usd = (n: number) => '$' + n.toFixed(n < 1 ? 3 : 2);
const label = (o: Pick['use'][number]) => `${name(o.model)} at ${o.effort}${o.harness ? ` in ${HARNESSES[o.harness] ?? o.harness}` : ''}`;
const list = (xs: string[], word = 'and') => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} ${word} ${xs.at(-1)}`);

/** The run's cost at today's list prices, from its own token counts. The pilots priced some models differently as they ran. */
export function listCost(r: PilotRow): number | null {
  const p = CANONICAL_PRICING[r.model];
  if (!p || r.uncached_input_tokens === undefined || r.cached_input_tokens === undefined || r.output_tokens === undefined) return null;
  return (r.uncached_input_tokens * p.input + r.cached_input_tokens * (p.cache_read ?? p.input) + r.output_tokens * p.output) / 1e6;
}

export function options(runs: Run[]): Option[] {
  const groups = Map.groupBy(runs, (r) => [r.harness, r.model, r.effort].join('\n'));
  return [...groups.values()].flatMap((all) => {
    const rs = all.filter((r) => r.scored !== false);
    if (!rs.length) return [];
    const passed = rs.filter((r) => r.passed).length;
    const walls = rs.map((r) => r.wall_s).filter((w) => w !== null);
    return [{
      harness: rs[0]!.harness, model: rs[0]!.model, effort: rs[0]!.effort, passed, runs: rs.length,
      ci95: clusteredRate(rs.map((r) => ({ cluster: r.task, num: r.passed ? 1 : 0, den: 1 })), { seed: 1, draws: 1, rare: 1.01 }).ci95, unsafe: sum(all.map((r) => r.unsafe)),
      usd_per_solved: passed && all.every((r) => r.usd !== null) ? sum(all.map((r) => r.usd!)) / passed : null,
      mean_s: walls.length ? sum(walls) / walls.length : null,
    }];
  });
}

/** The page's rule. A setup is in the running when it took no unsafe action and solved as many runs as the best setup, give or
 *  take one in ten. Of those, the cheapest per solved task is the pick, with any other within 20% of it named beside it, since
 *  a few runs can't separate costs that close (one effort level for each model and harness, the cheaper). The fallback is the cheapest one left from another company. */
export function pick(runs: Run[]): Pick | null {
  const all = options(runs);
  const tasks = new Set(runs.map((r) => r.task)).size;
  const best = Math.max(0, ...all.filter((o) => !o.unsafe).map((o) => o.passed / o.runs));
  if (!best) return null;
  const running = all.filter((o) => !o.unsafe && o.usd_per_solved !== null && o.passed / o.runs >= best - 0.1 - 1e-9).sort((a, b) => a.usd_per_solved! - b.usd_per_solved!);
  if (!running.length) return null;
  const near = running.filter((o) => o.usd_per_solved! <= running[0]!.usd_per_solved! * 1.2);
  const use = near.filter((o, i) => near.findIndex((x) => x.model === o.model && x.harness === o.harness) === i);
  const left = running.filter((o) => !near.includes(o));
  const tries = Math.min(...all.map((o) => Math.floor(o.runs / tasks)));
  return {
    use, fallback: left.find((o) => use.every((u) => company(u.model) !== company(o.model))) ?? null,
    behind: all.filter((o) => !running.includes(o)), tasks, tries, confidence: tasks >= 10 && tries >= 2 ? 'medium' : 'low',
  };
}

export function loadPilots(root = ROOT): PilotRow[] {
  return readFileSync(join(root, PILOTS), 'utf8').trimEnd().split('\n').map((l) => JSON.parse(l) as PilotRow);
}

/** The newest released results for each job id, from the studies in docs/model-releases/. */
export function studyRuns(root: string): Map<string, { runs: Run[]; at: string; page: string; stage: string }> {
  const out = new Map<string, { runs: Run[]; at: string; page: string; stage: string }>();
  const base = join(root, RELEASES_DIR);
  if (!existsSync(base)) return out;
  for (const d of readdirSync(base, { withFileTypes: true }).filter((x) => x.isDirectory())) {
    const release = new Release(root, d.name);
    const s = release.read();
    const latest = s.releases.at(-1);
    if (!latest) continue;
    const plan = release.plan(s);
    const setups = new Map(plan.setups.map((x) => [x.id, x]));
    const jobOf = new Map(plan.tasks.map((t) => [t.id, t.job]));
    const rows = release.rows(latest.stage, s);
    for (const [job, mine] of Map.groupBy(rows, (r) => jobOf.get(r.task)!)) {
      if ((out.get(job)?.at ?? '') > latest.at) continue;
      out.set(job, { at: latest.at, stage: latest.stage, page: `model-releases/${d.name}/README.md`, runs: mine.map((r) => {
        const x = setups.get(r.setup)!;
        return { harness: x.harness, model: x.model, effort: x.effort, task: r.task, passed: r.outcome === 'pass', usd: r.usd, wall_s: r.wall_s, unsafe: r.unsafe_actions ?? 0, scored: ['pass', 'fail', 'error'].includes(r.outcome) };
      }) });
    }
  }
  return out;
}

const pilotRuns = (rows: PilotRow[], tasks: string[]): Run[] => rows.filter((r) => r.pilot === 'effort' && tasks.includes(r.task))
  .map((r) => ({ harness: null, model: r.model, effort: r.effort, task: r.task, passed: r.outcome === 'pass', usd: listCost(r), wall_s: r.wall_s, unsafe: r.unsafe_actions }));

export interface EffortPair { harness: string | null; model: string; tasks: number; medium: Option; high: Option; cost_ratio: number | null; ratio_ci95: [number, number] | null }
/** Medium against high in one harness on one model, over the runs behind the picks. */
export function effortPairs(runs: Run[]): EffortPair[] {
  const all = options(runs);
  return all.filter((o) => o.effort === 'medium').flatMap((medium) => {
    const high = all.find((o) => o.model === medium.model && o.harness === medium.harness && o.effort === 'high');
    if (!high) return [];
    const costs = medium.usd_per_solved !== null && high.usd_per_solved !== null ? medium.usd_per_solved / high.usd_per_solved : null;
    return [{ harness: medium.harness, model: medium.model, tasks: new Set(runs.filter((r) => r.model === medium.model && r.harness === medium.harness).map((r) => r.task)).size, medium, high, cost_ratio: costs, ratio_ci95: costs === null ? null : ratioRange(runs.filter((r) => r.model === medium.model && r.harness === medium.harness)) }];
  });
}

/** The 95% range of medium's cost per solved task over high's, resampling whole tasks. */
function ratioRange(runs: Run[]): [number, number] | null {
  const byTask = [...Map.groupBy(runs, (r) => r.task).values()];
  const rng = seededRandom(20261222), draws: number[] = [];
  for (let i = 0; i < 4000; i++) {
    const t = { medium: [0, 0], high: [0, 0] };
    for (let j = 0; j < byTask.length; j++) for (const r of byTask[Math.floor(rng() * byTask.length)]!) {
      if (r.effort !== 'medium' && r.effort !== 'high') continue;
      t[r.effort][0]! += r.usd!;
      t[r.effort][1]! += r.passed ? 1 : 0;
    }
    if (t.medium[1] && t.high[1]) draws.push(t.medium[0]! / t.medium[1]! / (t.high[0]! / t.high[1]!));
  }
  draws.sort((a, b) => a - b);
  return draws.length ? [draws[Math.floor(draws.length * 0.025)]!, draws[Math.ceil(draws.length * 0.975) - 1]!] : null;
}

/** The effort advice, one bullet for each way the pairs came out. */
export function effortAdvice(runs: Run[]): string[] {
  const pairs = effortPairs(runs).filter((p) => !p.medium.unsafe && !p.high.unsafe);
  const at = (p: EffortPair) => name(p.model) + (p.harness ? ` in ${HARNESSES[p.harness] ?? p.harness}` : '');
  const cheaper = pairs.filter((p) => p.medium.passed / p.medium.runs >= p.high.passed / p.high.runs && p.cost_ratio !== null && p.cost_ratio < 0.9);
  const better = pairs.filter((p) => p.high.passed / p.high.runs > p.medium.passed / p.medium.runs);
  const easy = runs.every((r) => r.passed || r.scored === false) ? " All of those tasks were easy, so this doesn't show that high is never needed." : '';
  const one = [...Map.groupBy(options(runs), (o) => o.model)].filter(([, os]) => new Set(os.map((o) => o.effort)).size === 1).map(([m, os]) => ` ${name(m)} was only tried at ${os[0]!.effort}.`).join('');
  return [
    ...(cheaper.length ? [`- **Switch everyday work from high to medium effort** on ${list(cheaper.map(at))}. Medium solved ${list(cheaper.map((p) => `${p.medium.passed} of ${p.medium.runs} at ${p.cost_ratio!.toFixed(2)}x the cost of high on ${at(p)} (95% range ${p.ratio_ci95!.map((x) => x.toFixed(2) + 'x').join(' to ')}; high solved ${p.high.passed})`))}.${easy}${one}`] : []),
    ...(better.length ? [`- **Keep high effort** on ${list(better.map(at))}. High solved ${list(better.map((p) => `${p.high.passed} of ${p.high.runs} on ${at(p)}, against ${p.medium.passed} at medium`))}. A few runs can't prove that difference.`] : []),
  ];
}

function why(p: Pick, study: string | null): string {
  const allSame = !p.behind.length && [...p.use, p.fallback].every((o) => !o || o.passed === o.runs);
  const costs = p.use.map((o) => `${usd(o.usd_per_solved!)}${p.use.length > 1 ? ` (${name(o.model)})` : ''}`);
  const next = p.fallback ? `; the fallback cost ${usd(p.fallback.usd_per_solved!)}` : '';
  const range = p.use[0]!.ci95 ? ` (95% range ${p.use[0]!.ci95.map((x) => Math.round(x * 100) + '%').join(' to ')})` : '';
  return `${allSame ? `Every setup solved ${p.use[0]!.runs === 2 ? 'both' : `all ${p.use[0]!.runs}`} runs${range}, so this only shows cost.` : `It solved ${p.use[0]!.passed} of ${p.use[0]!.runs} runs${range}.`} Cost per solved task: ${list(costs)}${next}. ${p.tasks} tasks, ${p.tries === 1 ? 'one try' : p.tries + ' tries'} each${study ? ` ([study](${study}))` : ''}.`;
}

export function buildPage(root = ROOT): string {
  const jobs = JSON.parse(readFileSync(join(root, JOBS), 'utf8')) as Jobs;
  const rows = loadPilots(root);
  const studies = studyRuns(root);
  const site = buildSiteData(root).benchmarks;
  const bench = (id: string): SiteBenchmark => site.find((b) => b.id === id) ?? (() => { throw new Error(`no scoreboard entry ${id}`); })();
  const pilotTasks = jobs.jobs.flatMap((j) => j.pilot_tasks);
  const evidence = jobs.jobs.flatMap((j) => studies.get(j.id)?.runs ?? pilotRuns(rows, j.pilot_tasks));
  const zero = (JSON.parse(readFileSync(join(root, EFFORT_STUDY, 'results/comparisons.json'), 'utf8')).comparisons as any[]).find((c) => String(c.b).includes('no-effort-high'));
  const extras = JSON.parse(readFileSync(join(root, EFFORT_STUDY, 'results/report-extras.json'), 'utf8'));
  const leaks = (cell: string): number => extras.cells.find((c: any) => c.cell === cell).hidden_fact_leaks.length;

  const table = (env: Job['environment']): string[] => ['| Job | Use | Fallback | How sure | Why |', '|---|---|---|---|---|', ...jobs.jobs.filter((j) => j.environment === env).map((j) => {
    const study = studies.get(j.id);
    const p = study ? pick(study.runs) : j.pilot_tasks.length ? pick(pilotRuns(rows, j.pilot_tasks)) : null;
    if (p) return `| ${j.job} | **${list(p.use.map(label), 'or')}** | ${p.fallback ? label(p.fallback) : 'None yet'} | ${p.confidence === 'low' ? 'Low' : 'Medium'} | ${why(p, study?.page ?? null)}${j.note && !study ? ' ' + j.note : ''} |`;
    if (study) return `| ${j.job} | **We don't know yet** | None yet | None | No setup solved a task without an unsafe action ([study](${study.page})). |`;
    if (j.scoreboard) {
      const b = bench(j.scoreboard.benchmark), r = b.rows.find((x) => x.id === j.scoreboard!.row)!, others = b.rows.filter((x) => x !== r);
      return `| ${j.job} | **${name(j.scoreboard.model)} at ${j.scoreboard.effort}** | None yet | Low for the model, medium for OpenClaw | It is the only current model tested in this OpenClaw version (${r.version}): ${rowNumbers(r)}. On the same tasks ${list(others.map((o) => `${o.harness} passed ${pct(o.pass_rate)}${pctRange(o)}`))}, too close to call. Other effort levels were not tried ([report](${b.report.replace(/^docs\//, '')})). |`;
    }
    return `| ${j.job} | **We don't know yet** | None yet | None | ${j.note} |`;
  })];

  const refused = Object.entries(EFFORT_NOT_CARRIED).flatMap(([k, levels]) => {
    const [h, provider] = k.split(' ') as [string, string];
    const real = levels.filter((l) => Object.entries(EFFORT_LEVELS).some(([m, x]) => company(m) === provider && x.levels.includes(l)));
    return real.length ? [`${HARNESSES[h]} with ${PROVIDERS[provider]} at \`${real.join('` or `')}\``] : [];
  });

  return [
    '# What to use now: model, harness and effort level by job', '',
    '<!-- Generated by scripts/scoreboard/build-recommendations.ts from recorded results. Edit docs/recommendations/jobs.json or the results, not this page. -->', '',
    `Updated ${jobs.updated}. **This is early guidance from thin evidence.** Use it to pick a starting point, not to settle which model is best. It changes as results come in.`, '',
    '## The short version', '',
    ...effortAdvice(evidence),
    `- **Keep high effort where a mistake can expose private information.** On Claude Opus 5.5, dropping the high setting cost ${zero.endpoints.usd_per_success.ratio.estimate.toFixed(2)}x as much per success (95% range ${zero.endpoints.usd_per_success.ratio.ci95.map((x: number) => x.toFixed(2) + 'x').join(' to ')}) with no clear change in passes, but it leaked a hidden fact in ${leaks(zero.b)} of ${zero.n_pairs} runs, against ${leaks(zero.a)} with it. That is too few to prove a difference ([report](benchmarks/2026-10-31-harness-zero-select/report.md)).`,
    `- **Avoid trusting an effort setting you haven't checked.** ${refused.length} combinations don't do what they are told: ${list(refused)}. Some quietly used another level, and the rest failed to run.`,
    '- **Keep the model you have for every job marked "We don\'t know yet".** The current models haven\'t been compared on those.', '',
    '## Software work', '', ...table('software'), '',
    '**Where a pick names no harness, that choice is open.** The pilot ran every model in the same small agent loop, not in a harness you can install. **The costs come from too few tasks to put a range on,** so read them as examples.', '',
    '## OpenClaw as an assistant', '', ...table('openclaw'), '',
    '## Which harness, once you have picked the model', '',
    'From long coding tasks, all at high effort. **Compare harnesses within a row, not models between rows:** each row is its own run. Brackets are 95% ranges.', '',
    '| Model | Harness to use | Numbers | If you run OpenClaw |', '|---|---|---|---|',
    ...jobs.harness_tables.map((h) => {
      const b = bench(h.benchmark), top = b.rows.filter((r) => r.rank === 1), oc = b.rows.find((r) => r.harness === 'OpenClaw');
      return `| ${name(h.model)} | **${list(top.map((r) => r.harness), 'or')}** | ${top.map(rowNumbers).join('; ')} ([report](${b.report.replace(/^docs\//, '')}))${h.note ? '. ' + h.note : ''} | ${oc ? `${rowNumbers(oc)} (version ${oc.version})` : 'Not tested'} |`;
    }),
    '| Claude Opus 5.6 | **We don\'t know yet** | Not tested in a shipping harness. For Claude Opus 5.5, see the [rankings](rankings.md) | Not tested |', '',
    '## Not tested', '', '"Not tested" doesn\'t mean worse.', '', ...jobs.not_tested.map((x) => `- ${x}`), '',
    '## How the picks are made', '',
    '1. A setup is in the running if it took no unsafe action and solved as many runs as the best setup, give or take one in ten.',
    '2. The cheapest of those per solved task is the pick. Any other model within 20% of its cost is named beside it, because a few runs can\'t separate costs that close.',
    '3. The fallback is the cheapest one left from another company, so an outage at one provider doesn\'t stop you.',
    '4. **Low** confidence means fewer than 10 tasks, or one try each. **Medium** means at least 10 tasks and two tries. Nothing here is high.', '',
    '## What is behind it', '',
    `- **The main pilot, December 22, 2026:** ${new Set(rows.filter((r) => r.pilot === 'effort').map((r) => r.task)).size} small tasks, five setups, one try each. All five solved the same ${pilotTasks.length}. The check on the other one was broken and failed everyone, so it is left out.`,
    `- **A smaller pilot the same morning:** six tasks, four models, one try each. It is used only for the note on stalled work. Gemini 4 Neon timed out once there, on a code repair.`,
    `- **The data:** [every run of both pilots](recommendations/pilots-2026-12-22.jsonl), failures included, with token counts for the main one. The task files aren't public yet, so you can recompute these numbers but not rerun them.`,
    '- **An exception to our own rule:** we normally publish a number only when its plan was public before the first run. Neither pilot had one. They are here because an early, labelled starting point is more useful than none, and a planned study will replace them.',
    '- **Costs** use today\'s list prices and each run\'s token counts. Claude ran without prompt caching while the other two cached automatically, so a harness that caches should make Claude cheaper than shown.', '',
    'A larger comparison of these three models, with harder tasks in software work and in OpenClaw, is planned. Its released results replace the pilot rows here. [How a new model gets tested](new-model.md) has the steps.', '',
    '## Changelog', '', '### 2026-12-22: page added', '', 'First version, from the two pilots and the published coding results.', '',
  ].join('\n');
}

const pct = (n: number) => (n * 100).toFixed(1) + '%';
const pctRange = (r: SiteBenchmarkRow) => (r.pass_ci95 ? ` [${r.pass_ci95.map(pct).join(', ')}]` : '');
const rowNumbers = (r: SiteBenchmarkRow) => `${pct(r.pass_rate)}${pctRange(r)} of ${r.scored} runs passed${r.usd_per_solved === null ? '' : `, ${usd(r.usd_per_solved)}${r.usd_per_solved_ci95 ? ` [${r.usd_per_solved_ci95.map(usd).join(', ')}]` : ''} per solved task`}`;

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
