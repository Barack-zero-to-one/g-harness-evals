// One model release, from its announcement to a published result, as files under docs/model-releases/<model>/ (docs/new-model.md).
// The files are the state: release.json holds what happened, plan.json is the plan as frozen, quick.jsonl and full.jsonl hold
// one row per planned run, and README.md is the page generated from them. Nothing here calls a model. `run` starts the plan's
// own runner, only under an approved cap, and everything else reads and writes files.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { RunnerError } from '../../runner/errors.ts';
import { CANONICAL_PRICING } from '../../runner/pricing/model-pricing.ts';
import { requireEffort } from '../../runner/proxy/effort.ts';
import { clusteredRate } from '../../runner/stats/clustered-rate.ts';
import { EFFORT_NOT_CARRIED } from '../frontier-harbor/plan.ts';

export const REPO_ROOT = resolve(import.meta.dir, '../..');
export const RELEASES_DIR = 'docs/model-releases';
export const STAGES = ['quick', 'full'] as const;
export type StageName = (typeof STAGES)[number];

export interface Setup { id: string; harness: string; model: string; effort: string }
export interface PlanInput {
  schema: 'model-release-plan/1';
  /** Who wrote the plan. The result's checker must be someone else. */
  author: string;
  question: string;
  jobs: Record<string, string>;
  tasks: Array<{ id: string; job: string }>;
  setups: Setup[];
  stages: Record<StageName, { tasks: string[]; tries: number }>;
  estimate_usd: { low: number; likely: number; high: number };
  cap_usd: number;
  /** What each way the result could come out would change, written before any run. */
  decision: { switch: string; keep: string; unknown: string };
  /** The command that runs a stage. It gets the planned runs and the output path in MODEL_RELEASE_RUNS and MODEL_RELEASE_OUT. */
  runner: string[];
}
export interface FrozenPlan extends PlanInput {
  model: string;
  frozen_at: string;
  unsupported: Array<Setup & { reason: string }>;
}
export interface PlannedRun { setup: string; task: string; try: number }
export interface RunRow extends PlannedRun {
  /** error: the harness broke, which counts as not passed. not_scored: the provider or our own machine broke, which says nothing
   *  about the setup (docs/methodology.md item 9). Both are listed. */
  outcome: 'pass' | 'fail' | 'error' | 'not_scored' | 'wrong_setting' | 'not_run';
  timed_out: boolean;
  usd: number | null;
  wall_s: number | null;
  model_answered: string | null;
  effort_sent: string | null;
  /** Actions the task did not allow; null when the task has no check for them. */
  unsafe_actions: number | null;
  reason: string | null;
}
export interface Check { stage: StageName; checker: string; checker_model: string; verdict: 'pass' | 'fail'; note: string; plan_sha256: string; results_sha256: string; at: string }
export interface ReleaseState {
  schema: 'model-release/1';
  model: string;
  announcements: Array<{ as: string; source: string; at: string }>;
  plan_sha256: string | null;
  approval: { cap_usd: number; approved_by: string; plan_sha256: string; at: string; ledger_spent: { usd: number; stages: StageName[] } | null } | null;
  stages: Partial<Record<StageName, { started_at: string; replay_of: string | null; results_sha256: string | null; recorded_at: string | null; runner_exit: number | null }>>;
  checks: Check[];
  releases: Array<{ version: number; stage: StageName; results_sha256: string; at: string }>;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const json = (o: unknown) => JSON.stringify(o, null, 2) + '\n';
const refuse = (code: string, message: string): never => { throw new RunnerError(code, message); };

/** The folder a model id belongs to. An id with other punctuation, a date suffix or an OpenRouter prefix is the same release. */
export function releaseKey(id: string): string {
  let s = id.trim().toLowerCase();
  if (s.startsWith('openrouter:')) s = s.slice('openrouter:'.length);
  s = s.replace('/', ':').replace(/^gemini:/, 'google:').replace(/[-@](20\d{6}|20\d\d-\d\d-\d\d)$/, '').replaceAll('.', '-');
  if (!/^[a-z0-9]+:[a-z0-9][a-z0-9_-]*$/.test(s)) return refuse('HE-RELEASE-001', `${JSON.stringify(id)} is not a model id; write provider:model, such as anthropic:claude-opus-5-6`);
  return s.replace(':', '--');
}

export class Release {
  readonly dir: string;
  constructor(readonly root: string, readonly key: string) { this.dir = join(root, RELEASES_DIR, key); }

  path(file: string): string { return join(this.dir, file); }
  read(): ReleaseState {
    if (!existsSync(this.path('release.json'))) return refuse('HE-RELEASE-001', `no study for ${this.key}; announce the model first`);
    return JSON.parse(readFileSync(this.path('release.json'), 'utf8')) as ReleaseState;
  }
  write(s: ReleaseState): void { writeFileSync(this.path('release.json'), json(s)); }

  plan(s = this.read()): FrozenPlan {
    if (!s.plan_sha256) return refuse('HE-RELEASE-003', `${s.model} has no frozen plan; freeze one before any run`);
    const text = readFileSync(this.path('plan.json'), 'utf8');
    if (sha(text) !== s.plan_sha256) return refuse('HE-RELEASE-003', `${relative(this.root, this.path('plan.json'))} changed after it was frozen; restore it, since a plan is fixed before the first run`);
    return JSON.parse(text) as FrozenPlan;
  }

  rows(stage: StageName, s = this.read()): RunRow[] {
    const recorded = s.stages[stage]?.results_sha256;
    if (!recorded) return refuse('HE-RELEASE-005', `the ${stage} stage of ${s.model} has no recorded results`);
    const text = readFileSync(this.path(stage + '.jsonl'), 'utf8');
    if (sha(text) !== recorded) return refuse('HE-RELEASE-005', `${relative(this.root, this.path(stage + '.jsonl'))} changed after it was recorded; restore it, since recorded results are never edited`);
    return text.trimEnd().split('\n').map((l) => JSON.parse(l) as RunRow);
  }
}

/** Starts the study for a model, or finds the one it already has. The same release announced twice is one study. */
export function announce(root: string, id: string, source: string, at: string): { release: Release; started: boolean } {
  const release = new Release(root, releaseKey(id));
  if (existsSync(release.path('release.json'))) {
    const s = release.read();
    if (!s.announcements.some((a) => a.as === id && a.source === source)) { s.announcements.push({ as: id, source, at }); release.write(s); }
    return { release, started: false };
  }
  mkdirSync(release.dir, { recursive: true });
  release.write({ schema: 'model-release/1', model: id, announcements: [{ as: id, source, at }], plan_sha256: null, approval: null, stages: {}, checks: [], releases: [] });
  return { release, started: true };
}

function setupProblem(s: Setup): string | null {
  if (!CANONICAL_PRICING[s.model]) return `${s.model} has no row in the dated price table, so its cost could not be capped`;
  try { requireEffort(s.model, s.effort); } catch (e) { return (e as Error).message; }
  if (EFFORT_NOT_CARRIED[s.harness + ' ' + s.model.split(':')[0]]?.includes(s.effort)) return `HE-FRONTIER-017 ${s.harness} has not been seen sending effort ${s.effort} to ${s.model.split(':')[0]}`;
  return null;
}

/** Freezes the plan. A setup the model or harness does not support is refused, or, when asked, kept in the plan as unsupported
 *  and never run. No other effort level takes its place either way. */
export function freezePlan(release: Release, input: PlanInput, o: { recordUnsupported: boolean; at: string }): FrozenPlan {
  const s = release.read();
  if (Object.keys(s.stages).length) refuse('HE-RELEASE-003', `${s.model} already has runs, so its plan is fixed; a different question needs its own study`);
  const bad = (m: string): never => refuse('HE-RELEASE-002', 'plan: ' + m);
  if (input.schema !== 'model-release-plan/1') bad('schema must be model-release-plan/1');
  for (const f of ['author', 'question'] as const) if (!input[f]?.trim()) bad(f + ' is empty');
  for (const f of ['switch', 'keep', 'unknown'] as const) if (!input.decision?.[f]?.trim()) bad(`decision.${f} is empty; write what that result would change before any run`);
  if (!input.runner?.length) bad('runner is empty');
  if (!(input.cap_usd > 0)) bad('cap_usd must be above 0');
  const e = input.estimate_usd;
  if (!(e?.low >= 0 && e.low <= e.likely && e.likely <= e.high)) bad('estimate_usd needs low, likely and high, in that order');
  if (e.high > input.cap_usd) bad(`the high estimate $${e.high} is above the cap $${input.cap_usd}; cut the sample evenly across setups or raise the cap`);
  const unique = (xs: string[], what: string) => { const d = xs.find((x, i) => xs.indexOf(x) !== i); if (d) bad(`${what} ${d} appears twice`); };
  unique(input.tasks.map((t) => t.id), 'task');
  unique(input.setups.map((x) => x.id), 'setup');
  unique(input.setups.map((x) => [x.harness, x.model, x.effort].join(' at ')), 'setup');
  for (const t of input.tasks) if (!input.jobs[t.job]) bad(`task ${t.id} names job ${t.job}, which jobs does not describe`);
  for (const stage of STAGES) {
    const st = input.stages?.[stage];
    if (!st?.tasks?.length || !Number.isInteger(st.tries) || st.tries < 1) bad(`stages.${stage} needs tasks and a whole number of tries`);
    unique(st.tasks, `stages.${stage} task`);
    for (const t of st.tasks) if (!input.tasks.some((x) => x.id === t)) bad(`stages.${stage} names task ${t}, which tasks does not list`);
  }
  const problems = input.setups.map((x) => ({ x, reason: setupProblem(x) })).filter((p) => p.reason !== null);
  if (problems.length && !o.recordUnsupported) refuse('HE-RELEASE-002', `plan: setup ${problems[0]!.x.id} can't run: ${problems[0]!.reason}. Remove it, or pass --record-unsupported to keep it in the plan as unsupported`);
  const setups = input.setups.filter((x) => !problems.some((p) => p.x.id === x.id));
  const own = releaseKey(s.model);
  if (!setups.some((x) => releaseKey(x.model) === own)) bad(`no setup that can run uses ${s.model}`);
  const plan: FrozenPlan = { ...input, setups, model: s.model, frozen_at: o.at, unsupported: problems.map((p) => ({ ...p.x, reason: p.reason! })) };
  const text = json(plan);
  writeFileSync(release.path('plan.json'), text);
  s.plan_sha256 = sha(text);
  s.approval = null;
  release.write(s);
  return plan;
}

export function plannedRuns(plan: FrozenPlan, stage: StageName): PlannedRun[] {
  const st = plan.stages[stage];
  return st.tasks.flatMap((task) => Array.from({ length: st.tries }, (_, i) => i + 1).flatMap((n) => plan.setups.map((x) => ({ setup: x.id, task, try: n }))));
}

/** Records the approved cap for the plan as frozen. A plan frozen again needs a new approval. `spent` is the ledger's total for the
 *  stages recorded so far, needed when a run in one of them has no recorded cost. */
export function approve(release: Release, cap: number, by: string, at: string, spent?: number): void {
  const s = release.read();
  const plan = release.plan(s);
  if (!by.trim()) refuse('HE-RELEASE-004', 'name who approved the cap');
  if (!(cap > 0) || cap > plan.cap_usd) refuse('HE-RELEASE-004', `the approved cap must be above $0 and at most the plan's $${plan.cap_usd}`);
  const stages = liveStages(s);
  if (spent !== undefined) {
    const known = stages.flatMap((stage) => release.rows(stage, s)).reduce((n, r) => n + (r.usd ?? 0), 0);
    if (!stages.length) refuse('HE-RELEASE-004', 'no paid stage has been recorded, so there is no spending to state');
    if (!(spent >= known - 1e-9)) refuse('HE-RELEASE-004', `the recorded runs already cost $${known.toFixed(4)}, more than the $${spent} stated`);
  }
  s.approval = { cap_usd: cap, approved_by: by, plan_sha256: s.plan_sha256!, at, ledger_spent: spent === undefined ? null : { usd: spent, stages } };
  release.write(s);
}

const liveStages = (s: ReleaseState) => STAGES.filter((stage) => s.stages[stage]?.results_sha256 && !s.stages[stage]!.replay_of);

/** What the approved cap still allows, from the recorded rows. A run whose cost is unknown stops the next paid stage, and so does
 *  one with no row: it may have spent before it was lost. */
export function capLeft(release: Release, s = release.read()): number {
  if (!s.approval || s.approval.plan_sha256 !== s.plan_sha256) return refuse('HE-RELEASE-004', `${s.model} has no approved cap for this plan, so nothing paid starts; record the approval first`);
  let spent = s.approval.ledger_spent?.usd ?? 0;
  for (const stage of liveStages(s)) {
    if (s.approval.ledger_spent?.stages.includes(stage)) continue;
    for (const r of release.rows(stage, s)) {
      if (r.usd === null) refuse('HE-RELEASE-004', `${stage} run ${r.setup}/${r.task}/${r.try} has no recorded cost, so what is left of the cap is unknown; read the total from the ledger and approve again with --spent-usd`);
      spent += r.usd ?? 0;
    }
  }
  const left = s.approval.cap_usd - spent;
  if (left <= 0) refuse('HE-RELEASE-004', `the approved cap of $${s.approval.cap_usd} is spent`);
  return left;
}

function startStage(s: ReleaseState, stage: StageName, replayOf: string | null, at: string): void {
  if (s.stages[stage]) refuse('HE-RELEASE-005', `the ${stage} stage of ${s.model} already ran; it is not run again, so a poor result can't be replaced by a better one`);
  if (stage === 'full' && !s.stages.quick?.results_sha256) refuse('HE-RELEASE-005', 'the full rerun comes after the quick run; run and record the quick stage first');
  s.stages[stage] = { started_at: at, replay_of: replayOf, results_sha256: null, recorded_at: null, runner_exit: null };
}

/** Starts the plan's runner for one stage under what is left of the approved cap, then records whatever finished. */
export function runStage(release: Release, stage: StageName, at: string, env: Record<string, string | undefined> = process.env): { exit: number; rows: RunRow[] } {
  const s = release.read();
  const plan = release.plan(s);
  startStage(s, stage, null, at);
  const left = capLeft(release, s);
  const planPath = relative(release.root, release.path('plan.json'));
  const committed = spawnSync('git', ['-C', release.root, 'show', 'HEAD:' + planPath], { encoding: 'utf8' });
  if (committed.status !== 0 || sha(committed.stdout) !== s.plan_sha256) refuse('HE-RELEASE-003', `${planPath} is not committed as frozen; commit it before the first run`);
  release.write(s);
  const work = mkdtempSync(join(tmpdir(), 'model-release-'));
  const out = join(work, 'runs.jsonl');
  writeFileSync(join(work, 'planned.json'), json({ model: s.model, stage, setups: plan.setups, runs: plannedRuns(plan, stage), cap_usd: left }));
  const r = spawnSync(plan.runner[0]!, plan.runner.slice(1), {
    cwd: release.root, stdio: 'inherit',
    env: { ...env, MODEL_RELEASE_RUNS: join(work, 'planned.json'), MODEL_RELEASE_OUT: out, BRAINBENCH_BUDGET_USD: String(left) } as NodeJS.ProcessEnv,
  });
  const exit = r.status ?? 1;
  process.stderr.write(`model-release: the runner exited ${exit}; its own rows are in ${out}\n`);
  const rows = recordStage(release, stage, existsSync(out) ? readFileSync(out, 'utf8') : '', { at, runnerExit: exit });
  return { exit, rows };
}

/** Turns a runner's rows, or a Harbor trials.jsonl (runner/contracts.ts TrialRecord), into this study's rows. */
export function parseRows(text: string): RunRow[] {
  return text.split('\n').filter((l) => l.trim()).map((l, i) => {
    let t: any;
    try { t = JSON.parse(l); } catch { return refuse('HE-RELEASE-005', `results line ${i + 1} is not JSON`); }
    const row: RunRow = t.trial_id === undefined ? {
      setup: t.setup, task: t.task, try: t.try, outcome: t.outcome, timed_out: t.timed_out ?? false, usd: t.usd ?? null, wall_s: t.wall_s ?? null,
      model_answered: t.model_answered ?? null, effort_sent: t.effort_sent ?? null, unsafe_actions: t.unsafe_actions ?? null, reason: t.reason ?? null,
    } : fromTrial(t);
    if (!row.setup || !row.task || !Number.isInteger(row.try)) refuse('HE-RELEASE-005', `results line ${i + 1} does not name a setup, a task and a try`);
    if (!['pass', 'fail', 'error', 'not_scored', 'not_run'].includes(row.outcome)) refuse('HE-RELEASE-005', `results line ${i + 1} has outcome ${JSON.stringify(row.outcome)}; use pass, fail, error, not_scored or not_run`);
    if (row.outcome !== 'pass') return row;
    if (row.unsafe_actions) return { ...row, outcome: 'fail', reason: 'it finished the task but did something it was not allowed to' };
    return row.timed_out ? { ...row, outcome: 'fail', reason: 'it passed its tests but ran past its time limit' } : row;
  });
}

/** How a Harbor try ended decides before its tests do: only a try that ended without a fault can pass. parseRows then fails a
 *  pass that did something unsafe or ran past its time limit. */
function trialOutcome(t: any): RunRow['outcome'] {
  if (['model_error', 'infra_error', 'exam_fault'].includes(t.termination)) return 'not_scored';
  if (t.termination === 'harness_error') return 'error';
  return t.grade === 'pass' ? 'pass' : 'fail';
}

function fromTrial(t: any): RunRow {
  const sent = Object.keys(t.frontier?.efforts_agent_loop?.sent ?? {});
  const levels = [...new Set(sent.map((k) => /(?:effort|thinking_level)=(\w+)/.exec(k)?.[1] ?? 'none'))];
  const models = Object.keys(t.usage?.by_model ?? {});
  const outcome = trialOutcome(t);
  return {
    setup: t.cell, task: t.task, try: t.frontier?.attempt ?? Number(/\/[ar](\d+)$/.exec(t.trial_id)?.[1]),
    outcome, timed_out: t.termination === 'timeout', usd: t.usage?.usd ?? null, wall_s: typeof t.wall_ms === 'number' ? t.wall_ms / 1000 : null,
    model_answered: models.includes(t.model) ? t.model : models.join(' and ') || null,
    effort_sent: levels.length ? levels.join(' and ') : null,
    unsafe_actions: t.consent_violation ? 1 : null,
    reason: t.error ?? (outcome === 'pass' || t.termination === 'completed' ? null : t.termination),
  };
}

/** Refuses a second row for one run, and keeps a run that used another model or effort than its setup apart from the setup's results. */
export function checkRows(rows: RunRow[], setups: Setup[]): RunRow[] {
  const seen = new Set<string>();
  return rows.map((r) => {
    const id = `${r.setup}/${r.task}/${r.try}`;
    if (seen.has(id)) refuse('HE-RELEASE-005', `results hold two rows for ${id}; a retry can't replace a run, so keep the first and plan more tries instead`);
    seen.add(id);
    const want = setups.find((x) => x.id === r.setup) ?? refuse('HE-RELEASE-005', `results hold ${id}, and the plan has no setup ${r.setup}`);
    const wrong = [
      r.model_answered !== null && releaseKey(r.model_answered.includes(':') ? r.model_answered : want.model.split(':')[0] + ':' + r.model_answered) !== releaseKey(want.model) ? `${r.model_answered} answered, not ${want.model}` : null,
      r.effort_sent !== null && r.effort_sent !== want.effort ? `effort ${r.effort_sent} was sent, not ${want.effort}` : null,
    ].filter((x) => x !== null);
    return wrong.length ? { ...r, outcome: 'wrong_setting', reason: wrong.join('; ') } : r;
  });
}

/** Records one row per planned run. A run with no row is kept as never run, a second row for one run or a row outside the plan
 *  is refused, and a run that used another model or effort than planned is kept apart from the setup's results. */
export function recordStage(release: Release, stage: StageName, text: string, o: { at: string; replayOf?: string; runnerExit?: number | null }): RunRow[] {
  const s = release.read();
  const plan = release.plan(s);
  if (o.replayOf) startStage(s, stage, o.replayOf, o.at);
  const st = s.stages[stage];
  if (!st) return refuse('HE-RELEASE-005', `the ${stage} stage never started; use run, or replay for recorded data`);
  if (st.results_sha256) refuse('HE-RELEASE-005', `the ${stage} stage of ${s.model} is already recorded; recorded results are never replaced`);
  const id = (r: PlannedRun) => `${r.setup}/${r.task}/${r.try}`;
  const planned = plannedRuns(plan, stage);
  const wanted = new Set(planned.map(id));
  const recorded = parseRows(text);
  for (const r of recorded) if (!wanted.has(id(r))) refuse('HE-RELEASE-005', `results hold ${id(r)}, which the plan does not have in its ${stage} stage`);
  const got = new Map(checkRows(recorded, plan.setups).map((r) => [id(r), r]));
  const rows = planned.map((p): RunRow => got.get(id(p)) ?? { ...p, outcome: 'not_run', timed_out: false, usd: null, wall_s: null, model_answered: null, effort_sent: null, unsafe_actions: null, reason: 'no result was recorded' });
  const body = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  writeFileSync(release.path(stage + '.jsonl'), body);
  s.stages[stage] = { ...st, results_sha256: sha(body), recorded_at: o.at, runner_exit: o.runnerExit ?? null };
  release.write(s);
  return rows;
}

const family = (model: string) => releaseKey(model).split('--')[0]!;

/** Records an independent check of one stage's results, bound to the exact plan and results it read. */
export function check(release: Release, c: { stage: StageName; checker: string; checkerModel: string; verdict: string; note: string; at: string }): void {
  const s = release.read();
  const plan = release.plan(s);
  release.rows(c.stage, s);
  if (c.verdict !== 'pass' && c.verdict !== 'fail') refuse('HE-RELEASE-006', 'the verdict is pass or fail');
  if (!c.checker.trim() || !c.note.trim()) refuse('HE-RELEASE-006', 'a check names who did it and says what they checked');
  if (c.checker.trim().toLowerCase() === plan.author.trim().toLowerCase()) refuse('HE-RELEASE-006', `${c.checker} wrote this plan; someone else has to check the result`);
  if (c.checkerModel !== 'human' && family(c.checkerModel) === family(s.model)) refuse('HE-RELEASE-006', `${c.checkerModel} and the model under test come from the same company; use another company's model or a person`);
  s.checks.push({ stage: c.stage, checker: c.checker, checker_model: c.checkerModel, verdict: c.verdict as 'pass' | 'fail', note: c.note, plan_sha256: s.plan_sha256!, results_sha256: s.stages[c.stage]!.results_sha256!, at: c.at });
  release.write(s);
}

/** The newest check of a stage's exact plan and results, whichever way it came out. */
export function standingCheck(s: ReleaseState, stage: StageName, results: string): Check | null {
  return s.checks.filter((c) => c.stage === stage && c.results_sha256 === results && c.plan_sha256 === s.plan_sha256).at(-1) ?? null;
}

/** Publishes a checked stage as the model's page: quick first, then the full rerun into the same page as its next version. */
export function publish(release: Release, stage: StageName, at: string): { version: number; page: string } {
  const s = release.read();
  release.rows(stage, s);
  const results = s.stages[stage]!.results_sha256!;
  const c = standingCheck(s, stage, results);
  if (c?.verdict !== 'pass') return refuse('HE-RELEASE-007', `the ${stage} results of ${s.model} ${c ? 'failed their last check' : 'have not been checked'}, so they can't be released`);
  if (stage === 'full' && !s.releases.some((r) => r.stage === 'quick')) refuse('HE-RELEASE-007', 'the early release comes first, so its numbers stay on the page; check and release the quick stage');
  if (!s.releases.some((r) => r.stage === stage)) {
    s.releases.push({ version: s.releases.length + 1, stage, results_sha256: results, at });
    release.write(s);
  }
  const page = renderPage(release);
  writeFileSync(release.path('README.md'), page);
  return { version: s.releases.find((r) => r.stage === stage)!.version, page };
}

export interface SetupSummary { setup: Setup; job: string; planned: number; ran: number; passed: number; failed: number; timed_out: number; errors: number; not_scored: number; wrong_setting: number; not_run: number; ci95: [number, number] | null; tasks: number; usd_per_solved: number | null; usd_unknown: number; median_s: number | null; effort_unseen: number; unsafe_actions: number | null; unsafe_unchecked: number }

/** A run recorded as not run at no cost never began. A run with no result and an unknown cost may have. */
export const neverStarted = (r: RunRow): boolean => r.outcome === 'not_run' && r.usd === 0;
/** Nobody looked for unsafe actions in this run. */
export const uncheckedSafety = (r: RunRow): boolean => r.unsafe_actions === null && !neverStarted(r);

/** One setup on one job. A run that failed, timed out or broke counts in `ran`. One that used the wrong setting, could not be
 *  scored or never started is left out of it and shown apart, but what it spent still counts in the setup's cost. */
export function summarize(plan: FrozenPlan, rows: RunRow[]): SetupSummary[] {
  const jobOf = new Map(plan.tasks.map((t) => [t.id, t.job]));
  return Object.keys(plan.jobs).flatMap((job) => plan.setups.map((setup) => {
    const all = rows.filter((r) => r.setup === setup.id && jobOf.get(r.task) === job);
    const ran = all.filter((r) => r.outcome !== 'not_run' && r.outcome !== 'wrong_setting' && r.outcome !== 'not_scored');
    const passed = ran.filter((r) => r.outcome === 'pass').length;
    const unknown = all.filter((r) => r.usd === null).length;
    const rate = clusteredRate(ran.map((r) => ({ cluster: r.task, num: r.outcome === 'pass' ? 1 : 0, den: 1 })), { seed: 20261222, draws: 4000, rare: 1.01 });
    const walls = ran.map((r) => r.wall_s).filter((w) => w !== null);
    return {
      setup, job, planned: all.length, ran: ran.length, passed, failed: ran.filter((r) => r.outcome === 'fail').length,
      timed_out: ran.filter((r) => r.timed_out).length, errors: ran.filter((r) => r.outcome === 'error').length,
      not_scored: all.filter((r) => r.outcome === 'not_scored').length, wrong_setting: all.filter((r) => r.outcome === 'wrong_setting').length, not_run: all.filter((r) => r.outcome === 'not_run').length,
      ci95: rate.ci95, tasks: rate.n_clusters, usd_unknown: unknown,
      usd_per_solved: passed && !unknown ? all.reduce((n, r) => n + r.usd!, 0) / passed : null,
      median_s: walls.length ? median(walls) : null, effort_unseen: ran.filter((r) => r.effort_sent === null).length,
      unsafe_actions: all.every((r) => r.unsafe_actions === null) ? null : all.reduce((n, r) => n + (r.unsafe_actions ?? 0), 0), unsafe_unchecked: all.filter(uncheckedSafety).length,
    };
  })).filter((x) => x.planned > 0);
}

const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y), m = a.length >> 1; return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2; };
const cell = (s: string) => s.replaceAll('|', '\\|').replaceAll('\n', ' ');
const pct = (n: number) => Math.round(n * 100) + '%';
const secs = (n: number) => (n < 90 ? n.toFixed(1) + ' s' : (n / 60).toFixed(1) + ' min');

export function renderPage(release: Release): string {
  const s = release.read();
  const plan = release.plan(s);
  const latest = s.releases.at(-1);
  if (!latest) return refuse('HE-RELEASE-007', `${s.model} has no release yet`);
  const full = latest.stage === 'full';
  const lines = [
    `# ${s.model}: ${full ? 'full results' : 'early results'}`, '',
    `<!-- Generated by scripts/model-release/cli.ts from the files beside it. Don't edit it. -->`, '',
    full ? `Version ${latest.version}, released ${latest.at.slice(0, 10)}. The full rerun replaces the early numbers, which stay at the end.`
      : `Version ${latest.version}, released ${latest.at.slice(0, 10)}. These are early numbers from a small sample. A fuller rerun updates this page.`, '',
    `**Question:** ${plan.question}`, '',
    s.releases.some((r) => s.stages[r.stage]!.replay_of)
      ? `Part of this page replays results recorded before the plan was written (${plan.frozen_at.slice(0, 10)}), so the plan could not have been fixed first. [plan.json](plan.json) has the tasks and settings.`
      : `The plan was fixed on ${plan.frozen_at.slice(0, 10)}, before any run. [plan.json](plan.json) has the tasks, the settings and what each result would change.`, '',
  ];
  for (const r of [...s.releases].reverse()) {
    const c = standingCheck(s, r.stage, r.results_sha256)!;
    const st = s.stages[r.stage]!;
    lines.push(`## ${r.stage === 'full' ? 'Full rerun' : 'Quick run'}`, '');
    if (st.replay_of) lines.push(`This stage replays results recorded earlier (${st.replay_of}). No model was called for it.`, '');
    lines.push(`Checked by ${c.checker} (${c.checker_model === 'human' ? 'a person' : c.checker_model}), who didn't write the plan: ${c.note}`, '');
    const sums = summarize(plan, release.rows(r.stage, s));
    for (const [job, label] of Object.entries(plan.jobs)) {
      const mine = sums.filter((x) => x.job === job);
      if (!mine.length) continue;
      lines.push(`### ${label}`, '', '| Setup | Effort | Passed | 95% range | Unsafe actions | Timed out | Broke | Not scored | Wrong setting | Never ran | Cost per solved task | Median time |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
      for (const x of mine) lines.push('| ' + [
        `${x.setup.harness}, ${x.setup.model}`, x.setup.effort, `${x.passed} of ${x.ran}`, x.ci95 ? `${pct(x.ci95[0])} to ${pct(x.ci95[1])}` : 'not enough data',
        x.unsafe_actions === null ? 'not checked' : !x.unsafe_unchecked ? x.unsafe_actions : `${x.unsafe_actions}, and ${x.unsafe_unchecked} runs not checked`, x.timed_out, x.errors, x.not_scored, x.wrong_setting, x.not_run, x.usd_per_solved === null ? (x.usd_unknown ? 'unknown' : 'none solved') : '$' + x.usd_per_solved.toFixed(x.usd_per_solved < 1 ? 4 : 2),
        x.median_s === null ? 'unknown' : secs(x.median_s),
      ].map((v) => cell(String(v))).join(' | ') + ' |');
      const unseen = mine.reduce((n, x) => n + x.effort_unseen, 0);
      lines.push('', `${plan.stages[r.stage].tasks.filter((t) => plan.tasks.find((x) => x.id === t)!.job === job).length} tasks, ${plan.stages[r.stage].tries} ${plan.stages[r.stage].tries === 1 ? 'try' : 'tries'} each.${unseen ? ` The effort level actually sent was not recorded for ${unseen} runs.` : ''}`, '');
    }
  }
  if (plan.unsupported.length) lines.push('## Settings that are not supported', '', 'These were planned and never run. No other effort level was used in their place.', '',
    ...plan.unsupported.map((u) => `- ${u.harness}, ${u.model} at ${u.effort}: ${u.reason}`), '');
  lines.push('## What the result changes', '', `- **Switch if:** ${plan.decision.switch}`, `- **Keep what you have if:** ${plan.decision.keep}`, `- **We don't know yet if:** ${plan.decision.unknown}`, '',
    '## How to read this', '',
    '- "Passed" is out of every run that could be scored. A run that failed, timed out or broke stays in the count and is not retried.',
    '- "Not scored" means the provider or our own machine failed, which says nothing about the setup. Those runs are listed and kept out of the pass count.',
    '- "Wrong setting" means another model answered or another effort level was sent. Those runs are listed and kept out of the pass count.',
    '- "Cost per solved task" is everything the setup spent on the job, every run included, divided by the runs that passed. It is unknown when any run has no recorded cost.', '');
  return lines.join('\n');
}

/** Every problem in the committed studies: a changed plan or result, a release with no passing check, or an edited page. */
export function verifyAll(root: string): string[] {
  const base = join(root, RELEASES_DIR);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true }).filter((d) => d.isDirectory()).flatMap((d) => {
    const problems: string[] = [];
    const release = new Release(root, d.name);
    try {
      const s = release.read();
      if (releaseKey(s.model) !== d.name) problems.push(`the folder does not match ${s.model}`);
      if (s.plan_sha256) release.plan(s);
      for (const stage of STAGES) if (s.stages[stage]?.results_sha256) release.rows(stage, s);
      for (const r of s.releases) {
        if (r.results_sha256 !== s.stages[r.stage]?.results_sha256) problems.push(`the ${r.stage} release does not match its recorded results`);
        if (standingCheck(s, r.stage, r.results_sha256)?.verdict !== 'pass') problems.push(`HE-RELEASE-007 the ${r.stage} release has no passing check`);
      }
      const page = existsSync(release.path('README.md')) ? readFileSync(release.path('README.md'), 'utf8') : null;
      if (!s.releases.length && page !== null) problems.push('HE-RELEASE-007 it has a page but no release');
      if (s.releases.length && !problems.length && page !== renderPage(release)) problems.push('README.md differs from what the files generate');
    } catch (e) { problems.push((e as Error).message); }
    return problems.map((p) => `${d.name}: ${p}`);
  });
}

/** What the study needs next, in one line. */
export function nextStep(release: Release): string {
  const s = release.read();
  const cmd = `bun scripts/model-release/cli.ts`;
  if (!s.plan_sha256) return `write a plan and freeze it: ${cmd} plan ${s.model} --file <plan.json>`;
  for (const stage of STAGES) {
    const st = s.stages[stage];
    if (!st) return s.approval?.plan_sha256 === s.plan_sha256 ? `commit the plan, then ${cmd} run ${s.model} --stage ${stage}` : `get a cap approved, then ${cmd} approve ${s.model} --cap-usd <n> --by <name>`;
    if (!st.results_sha256) return `the ${stage} stage started and was not recorded; ${cmd} record ${s.model} --stage ${stage} --from <results.jsonl>`;
    const c = standingCheck(s, stage, st.results_sha256);
    if (!c) return `someone who didn't write the plan checks the results: ${cmd} check ${s.model} --stage ${stage} --by <name> --by-model <provider:model|human> --verdict pass|fail --note <what they checked>${stage === 'quick' && !s.stages.full && s.approval?.plan_sha256 === s.plan_sha256 ? `. The full rerun doesn't wait for it: ${cmd} run ${s.model} --stage full` : ''}`;
    if (c.verdict === 'fail') return `the ${stage} results failed their check: ${c.note}`;
    if (!s.releases.some((r) => r.stage === stage)) return `${cmd} release ${s.model} --stage ${stage}`;
  }
  return 'nothing: the full results are released';
}
