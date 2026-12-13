// The frontier Harbor path, keyless: preregistered stages (stage 0 before the main stage, trials selected per
// cell and attempt, the main stage skipping what a stage already recorded), the kept sample of saturated tasks (its own
// pinned list and order, a core and a kept cell per model and harness), the Harbor job a broker capture lands under, and
// the agent-loop effort flag to-trials.ts writes from captured request bodies.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { captureDir, createBroker, jobOk } from '../scripts/frontier-harbor/broker.ts';
import { loadPin, sharedOrder } from '../scripts/frontier-harbor/materialize.ts';
import { checkShard, doneSpendUsd, doneTrials, loadPlan, movedLeases, shardRows, planTrials, shardJobs, stageTrials } from '../scripts/frontier-harbor/plan.ts';
import { agentLoopEfforts, convert, infraClass, writeAttestation, type FrontierTrialRecord, type HarborTrial, type UsageLine } from '../scripts/frontier-harbor/to-trials.ts';
import { BudgetRun, closeLedgers } from '../runner/ledger/budget-ledger.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const FIXTURE = join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json');
const tmp = mkdtempSync(join(tmpdir(), 'frontier-stages-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };
const pin = loadPin();
const order = pin.shared_order.order;
const fixture = () => JSON.parse(readFileSync(FIXTURE, 'utf8')) as Record<string, any>;
const writePrereg = (p: Record<string, any>) => { const f = join(fresh('prereg'), 'prereg.json'); writeFileSync(f, JSON.stringify(p)); return f; };
const stage0 = { name: 'stage0', trials: {
  'opus-cc': { attempts: [1], tasks: { from: 0, to: 52 } },
  'sol-codex': { attempts: [1], tasks: { from: 0, to: 52 } },
  'opus-pi': { attempts: [1], tasks: { from: 0, to: 6 } },
} };
const withStages = (...stages: object[]) => { const p = fixture(); p.stages = stages; return writePrereg(p); };
const keptCell = (id: string, harness = 'claude-code', model = 'anthropic:claude-opus-5-5') => ({ id, model, harness, attempts: 1, tasks: { from: 0, to: 8 }, stage: 'kept', priority: 9 });
const withKept = (edit: (p: any) => void = () => {}) => {
  const p = fixture();
  p.kept_task_list = { file: 'scripts/frontier-harbor/pin.json' };
  p.cells.push(keptCell('opus-cc-kept'));
  p.shards[0].cells.push('opus-cc-kept');
  edit(p);
  return writePrereg(p);
};
const tool = [{ name: 'bash' }];
const capture = (dir: string, bodies: object[]) => {
  mkdirSync(join(dir, 'proxy-capture'), { recursive: true });
  writeFileSync(join(dir, 'proxy-capture', 'proxy-requests.ndjson'), bodies.map((body, seq) => JSON.stringify({ seq, prev: '', route: '/v1/x', body })).join('\n') + '\n');
};

describe('stages', () => {
  test('a stage selects its subset against the pin the plan was loaded with', () => {
    const own = structuredClone(pin);
    own.task_selection.tasks['zz-extra'] = own.task_selection.tasks[order[0]!]!;
    const dir = fresh('own-pin');
    writeFileSync(join(dir, 'list.json'), JSON.stringify({ tasks: [...order, 'zz-extra'] }));
    writeFileSync(join(dir, 'subsets.json'), JSON.stringify({ subsets: { s: { tasks: ['zz-extra', order[0]] } } }));
    const p = fixture();
    p.task_list = { file: join(dir, 'list.json') };
    p.cells.find((c: any) => c.id === 'opus-cc').tasks = { from: 0, to: order.length + 1 };
    p.stages = [{ name: 'stage0', trials: { 'opus-cc': { attempts: [1], tasks: { subset: join(dir, 'subsets.json'), key: 's' } } } }];
    const plan = loadPlan(writePrereg(p), own);
    expect(stageTrials(plan, 'stage0').map((t) => t.task).sort()).toEqual([order[0]!, 'zz-extra'].sort());
  });
  test('a stage selects some attempts and task positions of its cells, with the trial ids the plan gives them', () => {
    const plan = loadPlan(withStages(stage0));
    const trials = stageTrials(plan, 'stage0');
    expect(trials).toHaveLength(52 + 52 + 6);
    const planned = new Set(planTrials(plan).map((t) => t.id));
    for (const t of trials) expect(planned.has(t.id)).toBe(true);
    expect(trials.filter((t) => t.cell === 'opus-pi').map((t) => t.task)).toEqual(order.slice(0, 6));
    expect(trials.some((t) => t.cell === 'opus-cc' && t.attempt === 2)).toBe(false);
    expect(trials[0]!.id).toBe('frontier-fixture/opus-cc/' + order[0] + '/a1');
  });
  test('jobs --stage emits only the stage\'s trials of the shard, under <cell>__a<n>__<stage>', () => {
    const jobs = shardJobs(loadPlan(withStages(stage0)), 's1', '/run', 'http://127.0.0.1:8791', pin, { stage: 'stage0' });
    expect(jobs.map((j) => [j.config.job_name, j.tasks])).toEqual([['opus-cc__a1__stage0', 52], ['opus-pi__a1__stage0', 6]]);
    expect((jobs[1]!.config as any).tasks.map((t: any) => t.path)).toEqual(order.slice(0, 6).map((t) => '/run/tasks/' + t));
  });
  test('jobs without --stage leave out every trial already recorded, so the main stage never reruns stage 0', () => {
    const prereg = withStages(stage0);
    const plan = loadPlan(prereg);
    const results = join(fresh('results'), 'trials.jsonl');
    writeFileSync(results, stageTrials(plan, 'stage0').map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell })).join('\n') + '\n');
    const done = doneTrials([results, join(tmp, 'missing.jsonl')]);
    expect(done.size).toBe(110);
    const jobs = shardJobs(plan, 's1', '/run', 'http://127.0.0.1:8791', pin, { done });
    expect(jobs.map((j) => [j.config.job_name, j.tasks])).toEqual([['opus-pi__a1', 14], ['opus-cc__a2', 52]]);
    expect((jobs[0]!.config as any).tasks.map((t: any) => t.path)).toEqual(order.slice(6, 20).map((t) => '/run/tasks/' + t));
    expect(shardJobs(plan, 's1', '/run', 'http://127.0.0.1:8791').map((j) => j.config.job_name)).toEqual(['opus-cc__a1', 'opus-pi__a1', 'opus-cc__a2']);
    const run = fresh('run');
    const cli = spawnSync('bun', [join(HERE, 'plan.ts'), 'jobs', '--prereg', prereg, '--name', 's2', '--run', run, '--broker-url', 'http://127.0.0.1:8791', '--done', results], { encoding: 'utf8' });
    expect(cli.status).toBe(0);
    expect(cli.stdout.trim()).toBe('');
    const s1 = spawnSync('bun', [join(HERE, 'plan.ts'), 'jobs', '--prereg', prereg, '--name', 's1', '--run', run, '--broker-url', 'http://127.0.0.1:8791', '--stage', 'stage0'], { encoding: 'utf8' });
    expect(s1.stdout.trim().split('\n').map((l) => l.split('/').at(-1))).toEqual(['opus-cc__a1__stage0.json', 'opus-pi__a1__stage0.json']);
  });
  test('check-shard --stage counts the stage\'s trials and refuses a stage with none in the shard or an unknown stage', () => {
    const prereg = withStages({ name: 'stage0', trials: { 'opus-cc': stage0.trials['opus-cc'], 'opus-pi': stage0.trials['opus-pi'] } }, { name: 'probe', trials: { 'sol-codex': { attempts: [1], tasks: { from: 0, to: 6 } } } });
    const plan = loadPlan(prereg);
    expect(checkShard(plan, 's1', 250, pin, 'stage0').trials).toBe(58);
    expect(checkShard(plan, 's1', 250).trials).toBe(124);
    expect(() => checkShard(plan, 's1', 250, pin, 'probe')).toThrow(/selects no trial of shard s1/);
    expect(() => checkShard(plan, 's1', 250, pin, 'nope')).toThrow(/not a stage of the preregistration/);
    const cli = spawnSync('bun', [join(HERE, 'plan.ts'), 'check-shard', '--prereg', prereg, '--name', 's2', '--lease-usd', '150', '--stage', 'probe'], { encoding: 'utf8' });
    expect(cli.status).toBe(0);
    expect(cli.stdout).toContain('6 trial(s) in stage probe');
  });
  test('a later stage\'s lease is the planned lease less what the shard\'s recorded trials already spent', () => {
    const prereg = withStages(stage0);
    const plan = loadPlan(prereg);
    const results = join(fresh('spent'), 'trials.jsonl');
    const rows = stageTrials(plan, 'stage0').map((t, i) => ({ trial_id: t.id, cell: t.cell, usage: { usd: t.cell === 'opus-cc' || t.cell === 'opus-pi' ? 2 : 1 } }));
    writeFileSync(results, [...rows, rows[0]].map((r) => JSON.stringify(r)).join('\n') + '\n');
    const s1Spent = 2 * stageTrials(plan, 'stage0').filter((t) => t.cell === 'opus-cc' || t.cell === 'opus-pi').length;
    expect(doneSpendUsd([results, join(tmp, 'missing.jsonl')], ['opus-cc', 'opus-pi'])).toBe(s1Spent);
    expect(checkShard(plan, 's1', 250 - s1Spent, pin, undefined, s1Spent).name).toBe('s1');
    expect(() => checkShard(plan, 's1', 250 - s1Spent + 1, pin, undefined, s1Spent)).toThrow(/already spent is above its planned lease/);
    const cli = spawnSync('bun', [join(HERE, 'plan.ts'), 'check-shard', '--prereg', prereg, '--name', 's1', '--lease-usd', '250', '--done', results], { encoding: 'utf8' });
    expect(cli.status).not.toBe(0);
    expect(cli.stderr).toContain('pass at most $' + (250 - s1Spent).toFixed(2));
  });
  test('each stage has its own lease, so the main stage opens after stage 0 in the same results directory and its resume reopens the lease', () => {
    const prereg = withStages(stage0);
    const plan = loadPlan(prereg);
    const out = fresh('same-dir');
    const results = join(out, 'trials.jsonl');
    const s0 = stageTrials(plan, 'stage0').filter((t) => t.cell === 'opus-cc' || t.cell === 'opus-pi');
    const main = planTrials(plan).filter((t) => t.cell === 'opus-pi' && !s0.some((s) => s.id === t.id)).slice(0, 3);
    const rec = (t: { id: string; cell: string }, usd: number, stage: string | null) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd }, frontier: { stage } });
    writeFileSync(results, [...s0.map((t) => rec(t, 2, 'stage0')), ...main.map((t) => rec(t, 5, null))].join('\n') + '\n');
    const s0Spent = 2 * s0.length;
    expect(doneSpendUsd([], ['opus-cc', 'opus-pi'], { files: [results], stage: null })).toBe(s0Spent);
    expect(doneSpendUsd([], ['opus-cc', 'opus-pi'], { files: [results], stage: 'stage0' })).toBe(5 * main.length);
    expect(doneSpendUsd([results], ['opus-cc', 'opus-pi'])).toBe(s0Spent + 5 * main.length);
    expect(doneSpendUsd([results], ['opus-cc', 'opus-pi'], { files: [], stage: null })).toBe(s0Spent + 5 * main.length);
    const check = (lease: number, files: string[]) => spawnSync('bun', [join(HERE, 'plan.ts'), 'check-shard', '--prereg', prereg, '--name', 's1', '--lease-usd', String(lease), ...files], { encoding: 'utf8' });
    expect(check(250 - s0Spent, ['--own', results]).status).toBe(0);
    expect(check(250 - s0Spent + 1, ['--own', results]).stderr).toContain('pass at most $' + (250 - s0Spent).toFixed(2));
    expect(check(250 - s0Spent, ['--done', results]).stderr).toContain('pass at most $' + (250 - s0Spent - 5 * main.length).toFixed(2));
    const ledgerPath = join(out, 'ledger.sqlite');
    BudgetRun.openLease({ runId: 'r:s1:stage0', leaseUsd: 250, ledgerPath, runner: 'metering-proxy', newRun: true });
    expect(() => BudgetRun.openLease({ runId: 'r:s1', leaseUsd: 250 - s0Spent, ledgerPath, runner: 'metering-proxy' })).toThrow(/still holds open lease r:s1:stage0/);
    BudgetRun.openLease({ runId: 'r:s1', leaseUsd: 250 - s0Spent, ledgerPath, runner: 'metering-proxy', newRun: true });
    expect(() => BudgetRun.openLease({ runId: 'r:s1', leaseUsd: 250 - s0Spent, ledgerPath, runner: 'metering-proxy', newRun: true })).not.toThrow();
    expect(() => BudgetRun.openLease({ runId: 'r:s1:stage0', leaseUsd: 250, ledgerPath, runner: 'metering-proxy', newRun: true })).toThrow(/closed/);
    const src = readFileSync(join(HERE, 'vm-run.sh'), 'utf8');
    expect(src).toContain('lease_run="$run_id:$name${stage:+:$stage}"');
    expect(src).toContain('--run-id "$lease_run" --new-run');
    expect(src).toContain('--lease-run-id "$run_id:$name" ${stage_arg[@]+"${stage_arg[@]}"}');
    expect(src).toContain('done_args+=(--own "$out/trials.jsonl")');
  });
  test('a later stage refuses to start while a trial of the shard\'s earlier stages is in no --done or --own file', () => {
    const prereg = withStages(stage0);
    const plan = loadPlan(prereg);
    const results = join(fresh('partial'), 'trials.jsonl');
    const s0 = stageTrials(plan, 'stage0').filter((t) => t.cell === 'opus-cc' || t.cell === 'opus-pi');
    const check = (args: string[]) => spawnSync('bun', [join(HERE, 'plan.ts'), 'check-shard', '--prereg', prereg, '--name', 's1', '--lease-usd', '200', ...args], { encoding: 'utf8' });
    const none = check([]);
    expect(none.status).not.toBe(0);
    expect(none.stderr).toContain(s0.length + ' trial(s) of its earlier stage stage0');
    writeFileSync(results, s0.slice(1).map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: 0 }, frontier: { stage: 'stage0' } })).join('\n') + '\n');
    expect(check(['--done', results]).stderr).toContain('(first: ' + s0[0]!.id + ')');
    writeFileSync(results, s0.map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: 0 }, frontier: { stage: 'stage0' } })).join('\n') + '\n');
    expect(check(['--done', results]).status).toBe(0);
    expect(check(['--stage', 'stage0']).status).toBe(0);
  });
  test('check-shard and jobs refuse a --done file that does not exist, so an earlier stage\'s spend is never read as $0', () => {
    const missing = join(fresh('nodone'), 'trials.jsonl');
    for (const args of [['check-shard', '--lease-usd', '100'], ['jobs', '--run', fresh('run'), '--broker-url', 'http://127.0.0.1:8791']]) {
      const cli = spawnSync('bun', [join(HERE, 'plan.ts'), args[0]!, '--prereg', FIXTURE, '--name', 's1', ...args.slice(1), '--done', missing], { encoding: 'utf8' });
      expect(cli.status).not.toBe(0);
      expect(cli.stderr).toContain('--done ' + missing + ' does not exist');
    }
  });

  test('a selection outside its cell\'s planned trials, an unknown cell or a trial in two stages is refused', () => {
    const cases: Array<[object[], RegExp]> = [
      [[{ name: 's0', trials: { 'opus-pi': { attempts: [1], tasks: { from: 0, to: 21 } } } }], /inside the cell's planned tasks/],
      [[{ name: 's0', trials: { 'opus-cc': { attempts: [3], tasks: { from: 0, to: 6 } } } }], /attempts must be distinct attempts of the cell/],
      [[{ name: 's0', trials: { 'opus-cc': { attempts: [1, 1], tasks: { from: 0, to: 6 } } } }], /attempts must be distinct/],
      [[{ name: 's0', trials: { 'opus-cc': { attempts: [], tasks: { from: 0, to: 6 } } } }], /attempts must be distinct/],
      [[{ name: 's0', trials: { ghost: { attempts: [1], tasks: { from: 0, to: 6 } } } }], /names cell ghost, which is not a cell/],
      [[{ name: 's0', trials: {} }], /selects no trial/],
      [[{ name: 'bad name', trials: stage0.trials }], /stage name/],
      [[stage0, { ...stage0 }], /appears twice/],
      [[stage0, { name: 'main', trials: { 'opus-pi': { attempts: [1], tasks: { from: 5, to: 20 } } } }], /is in stages stage0 and main/],
    ];
    for (const [stages, re] of cases) expect(() => loadPlan(withStages(...stages))).toThrow(re);
    expect(loadPlan(withStages(stage0, { name: 'main', trials: { 'opus-pi': { attempts: [1], tasks: { from: 6, to: 20 } } } })).stages).toHaveLength(2);
  });
});

describe('the kept sample', () => {
  test('pin.json pins 8 saturated tasks apart from the 52, in the order the seed gives, each image by digest', () => {
    const kept = pin.kept_selection!;
    expect(Object.keys(kept.tasks)).toHaveLength(8);
    expect(kept.count).toBe(8);
    expect(kept.seed).toBe(pin.shared_order.seed);
    expect(sharedOrder(Object.keys(kept.tasks), kept.seed)).toEqual(kept.order);
    for (const [id, t] of Object.entries(kept.tasks)) {
      expect(t.pooled_pass_rate).toBeGreaterThanOrEqual(kept.threshold);
      expect(t.image_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(t.source_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(pin.task_selection.tasks[id]).toBeUndefined();
    }
    for (const t of Object.values(pin.task_selection.tasks)) expect(t.pooled_pass_rate).toBeLessThan(kept.threshold);
  });
  test('a kept cell draws its tasks from the kept list in its own order, beside a core cell of the same model and harness', () => {
    const plan = loadPlan(withKept());
    expect(plan.kept_order).toEqual(pin.kept_selection!.order);
    expect(plan.cells.find((c) => c.id === 'opus-cc-kept')!.task_ids).toEqual(pin.kept_selection!.order);
    const trials = planTrials(plan).filter((t) => t.cell === 'opus-cc-kept');
    expect(trials.map((t) => t.id)).toEqual(pin.kept_selection!.order.map((t) => 'frontier-fixture/opus-cc-kept/' + t + '/a1'));
    expect(shardJobs(plan, 's1', '/run', 'http://127.0.0.1:8791').map((j) => j.config.job_name)).toEqual(['opus-cc__a1', 'opus-cc-kept__a1', 'opus-pi__a1', 'opus-cc__a2']);
    const staged = loadPlan(withKept((p) => { p.stages = [{ name: 'kept', trials: { 'opus-cc-kept': { attempts: [1], tasks: { from: 0, to: 8 } } } }]; }));
    expect(stageTrials(staged, 'kept').map((t) => t.task)).toEqual(pin.kept_selection!.order);
  });
  test('a kept cell without a kept list, a second kept cell of one model and harness, or a repeat outside core and kept is refused', () => {
    const cases: Array<[(p: any) => void, RegExp]> = [
      [(p) => { delete p.kept_task_list; }, /kept_task_list is required/],
      [(p) => { p.cells.push(keptCell('opus-cc-kept2')); p.shards[0].cells.push('opus-cc-kept2'); }, /opus-cc-kept and opus-cc-kept2 are the same model and harness/],
      [(p) => { p.cells.push({ ...keptCell('opus-cc-ext'), stage: 'extension', tasks: { from: 0, to: 6 } }); p.shards[0].cells.push('opus-cc-ext'); }, /opus-cc and opus-cc-ext are the same model and harness/],
      [(p) => { p.cells[3].tasks = { from: 0, to: 9 }; }, /the kept task list/],
      [(p) => { p.kept_task_list.sha256 = '0'.repeat(64); }, /kept_task_list.file .* preregistered sha256/],
    ];
    for (const [edit, re] of cases) expect(() => loadPlan(withKept(edit))).toThrow(re);
    const list = join(fresh('kept'), 'kept.json');
    writeFileSync(list, JSON.stringify([...pin.kept_selection!.order.slice(0, 7), order[0]]));
    expect(() => loadPlan(withKept((p) => { p.kept_task_list = { file: list }; }))).toThrow(/not kept_selection tasks/);
  });
});

describe('the Harbor job of a capture', () => {
  test('a bind may name its job, <cell>__a<n> with an optional __<stage>, and the capture lands under it', async () => {
    expect(captureDir('opus-cc', 1, 't1')).toBe('opus-cc__a1/t1/proxy-capture');
    expect(captureDir('opus-cc', 1, 't1', 'opus-cc__a1__stage0')).toBe('opus-cc__a1__stage0/t1/proxy-capture');
    expect(jobOk('opus-cc__a1__stage0', 'opus-cc', 1)).toBe(true);
    expect(jobOk('opus-cc__a2__stage0', 'opus-cc', 1)).toBe(false);
    expect(jobOk('opus-cc__a1__../x', 'opus-cc', 1)).toBe(false);
    const sent: any[] = [];
    const log = join(fresh('broker'), 'binds.jsonl');
    const handle = createBroker({ proxy: 'http://proxy', gateway: 'http://gw', models: ['anthropic:claude-opus-5-5'], log, controlToken: 'c', capture: true,
      fetch: (async (_u: string, init: RequestInit) => { sent.push(JSON.parse(String(init.body))); return new Response('{}'); }) as unknown as typeof fetch });
    const bind = (b: object) => handle(new Request('http://b/bind', { method: 'POST', body: JSON.stringify(b) }));
    const base = { harness: 'claude-code', model: 'anthropic:claude-opus-5-5', cell: 'opus-cc', attempt: 1 };
    expect((await bind({ ...base, trial: 't1', job: 'opus-cc__a1__stage0' })).status).toBe(200);
    expect(sent[0].capture).toBe('opus-cc__a1__stage0/t1/proxy-capture');
    expect((await bind({ ...base, trial: 't2', job: 'other__a1' })).status).toBe(400);
    expect((await bind({ ...base, trial: 't3' })).status).toBe(200);
    expect(sent[1].capture).toBe('opus-cc__a1/t3/proxy-capture');
    expect(readFileSync(log, 'utf8')).toContain('"job":"opus-cc__a1__stage0"');
  });
});

describe('the agent-loop effort flag (to-trials.ts)', () => {
  test('only tool-declaring requests on the cell model count; a title call with reasoning off and a housekeeping model do not', () => {
    const d = fresh('cap');
    capture(d, [
      { model: 'gpt-6.1-sol', reasoning_effort: 'none', max_tokens: 512, messages: [] },
      { model: 'gpt-6.1-sol', reasoning_effort: 'high', tools: tool, messages: [] },
      { model: 'gpt-6.1-sol', reasoning: { effort: 'high' }, tools: tool, input: 'x' },
    ]);
    expect(agentLoopEfforts(join(d, 'proxy-capture', 'proxy-requests.ndjson'), 'openai:gpt-6.1-sol', 'high')).toEqual({ requests: 2, matching: 2, sent: { 'reasoning_effort=high': 2 } });
    const a = fresh('cap');
    capture(a, [
      { model: 'claude-opus-5-5', thinking: { type: 'enabled', budget_tokens: 1024 }, tools: tool, messages: [] },
      { model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, tools: tool, messages: [] },
      { model: 'claude-haiku-5-5', messages: [], tools: tool },
    ]);
    expect(agentLoopEfforts(join(a, 'proxy-capture', 'proxy-requests.ndjson'), 'anthropic:claude-opus-5-5', 'high')).toEqual({ requests: 2, matching: 1, sent: { 'thinking_type=enabled thinking_budget_tokens=1024': 1, 'output_config_effort=high thinking_type=adaptive': 1 } });
    const t = fresh('cap');
    capture(t, [{ model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages: [] }]);
    expect(agentLoopEfforts(join(t, 'proxy-capture', 'proxy-requests.ndjson'), 'anthropic:claude-opus-5-5', 'high')).toMatchObject({ requests: 1, matching: 1 });
    expect(agentLoopEfforts(join(t, 'nothing.ndjson'), 'anthropic:claude-opus-5-5', 'high')).toBeNull();
  });
  test("a request with no effort field matches only where the settings declare the provider's unsent default as the level (Hermes on Grok 4.7)", () => {
    const x = fresh('cap');
    capture(x, [
      { model: 'grok-4.7', reasoning: { effort: 'none' }, input: 'title' },
      { model: 'grok-4.7', include: ['reasoning.encrypted_content'], tools: tool, input: 'x' },
      { model: 'grok-4.7', include: ['reasoning.encrypted_content'], tools: tool, input: 'y' },
    ]);
    const file = join(x, 'proxy-capture', 'proxy-requests.ndjson');
    expect(agentLoopEfforts(file, 'xai:grok-4.7', 'high')).toEqual({ requests: 2, matching: 0, sent: { none: 2 } });
    expect(agentLoopEfforts(file, 'xai:grok-4.7', 'high', 'high')).toMatchObject({ requests: 2, matching: 2 });
    expect(agentLoopEfforts(file, 'xai:grok-4.7', 'high', 'medium')).toMatchObject({ requests: 2, matching: 0 });
    const y = fresh('cap');
    capture(y, [{ model: 'grok-4.7', reasoning: { effort: 'low' }, tools: tool, input: 'x' }]);
    expect(agentLoopEfforts(join(y, 'proxy-capture', 'proxy-requests.ndjson'), 'xai:grok-4.7', 'high', 'high')).toMatchObject({ requests: 1, matching: 0 });
  });
  test('a trial whose agent loop missed the effort is an infra_error (effort_mismatch); the stage comes from its job', () => {
    const out = fresh('shard');
    const run = join(out, 'run');
    writeFileSync(join(out, 'attestation.json'), JSON.stringify({ uncounted: true, reason: 'test', preregistration: FIXTURE, attested_at: '2026-11-07T00:00:00.000Z' }));
    const binds: object[] = [];
    const usage: object[] = [];
    const trial = (name: string, job: string, task: string, bodies: object[] | null) => {
      const dir = join(run, 'jobs', job, name);
      mkdirSync(join(dir, 'agent'), { recursive: true });
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ task: { path: join(run, 'tasks', task) }, agent: { model_name: 'anthropic/claude-opus-5-5', kwargs: { cell: 'opus-pi', attempt: 1 } } }));
      writeFileSync(join(dir, 'result.json'), JSON.stringify({ started_at: '2026-11-07T01:00:00Z', finished_at: '2026-11-07T01:05:00Z', verifier_result: { rewards: { reward: 1 } }, exception_info: null }));
      writeFileSync(join(dir, 'agent', 'harness_settings.json'), JSON.stringify({ effort: { requested: 'high' }, endpoint: { slot_models: ['anthropic:claude-opus-5-5'] } }));
      if (bodies) capture(dir, bodies);
      binds.push({ at: '2026-11-07T01:00:01Z', trial: name, cell: 'opus-pi', attempt: 1, harness: 'pi', model: 'anthropic:claude-opus-5-5', models: ['anthropic:claude-opus-5-5'] });
      usage.push({ at: '2026-11-07T01:01:00Z', key: name, provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200, actual_usd: 0.1 });
    };
    trial('t-ok', 'opus-pi__a1__stage0', order[0]!, [{ model: 'claude-opus-5-5', thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, tools: tool }]);
    trial('t-budget', 'opus-pi__a1__stage0', order[1]!, [{ model: 'claude-opus-5-5', thinking: { type: 'enabled', budget_tokens: 1024 }, tools: tool }]);
    trial('t-nocap', 'opus-pi__a1', order[2]!, null);
    writeFileSync(join(run, 'binds.jsonl'), binds.map((b) => JSON.stringify(b)).join('\n') + '\n');
    writeFileSync(join(out, 'proxy-usage.ndjson'), usage.map((u) => JSON.stringify(u)).join('\n') + '\n');
    const r = convert({ prereg: FIXTURE, out, shard: 's1' });
    const by = Object.fromEntries(r.records.map((t) => [t.frontier.harbor_trial, t])) as Record<string, FrontierTrialRecord>;
    expect(by['t-ok']).toMatchObject({ termination: 'completed', grade: 'pass', frontier: { effort_flag: null, infra_class: null, stage: 'stage0', harbor_job: 'opus-pi__a1__stage0', efforts_agent_loop: { requests: 1, matching: 1 } } });
    expect(by['t-budget']).toMatchObject({ termination: 'infra_error', frontier: { effort_flag: 'mismatch', infra_class: 'effort_mismatch', stage: 'stage0' } });
    expect(by['t-budget']!.error).toContain('1 of 1 agent-loop request(s) did not send the preregistered effort high');
    expect(by['t-nocap']).toMatchObject({ termination: 'completed', frontier: { effort_flag: 'unchecked', efforts_agent_loop: null, stage: null, harbor_job: 'opus-pi__a1' } });
    expect((r.summary.by_cell as any)['opus-pi'].infra.effort_mismatch).toBe(1);
    const leased = Object.fromEntries(convert({ prereg: FIXTURE, out, shard: 's1', leaseRunId: 'r:s1' }).records.map((t) => [t.frontier.harbor_trial, t.usage?.meter_id]));
    expect(leased).toEqual({ 't-ok': 'r:s1:stage0#t-ok', 't-budget': 'r:s1:stage0#t-budget', 't-nocap': 'r:s1#t-nocap' });
  });
  test('a missed effort excludes the trial even when it also timed out or recovered from a 429; only unfinished and a lease refusal come first', () => {
    const h = (exception: string | null, finished = true) => ({ name: 't', finished, exception, reward: 1 }) as unknown as HarborTrial;
    const ok: UsageLine = { at: '2026-11-07T01:01:00Z', key: 't', provider: 'anthropic', route: '/v1/messages', model: 'claude-opus-5-5', outcome: 'forwarded', status: 200 };
    const r429: UsageLine = { ...ok, status: 429 };
    const lease: UsageLine = { ...ok, outcome: 'refused', status: 402 };
    const miss = { requests: 10, matching: 3, sent: {} }, full = { requests: 10, matching: 10, sent: {} };
    expect(infraClass(h(null), true, [r429, ok], miss)).toBe('effort_mismatch');
    expect(infraClass(h('AgentTimeoutError'), true, [ok], miss)).toBe('effort_mismatch');
    expect(infraClass(h('RuntimeError'), true, [r429], miss)).toBe('effort_mismatch');
    expect(infraClass(h(null), true, [r429, ok], full)).toBe('rate_limited');
    expect(infraClass(h('AgentTimeoutError'), true, [ok], full)).toBe('agent_timeout');
    expect(infraClass(h(null), true, [lease, ok], miss)).toBe('lease_refused');
    expect(infraClass(h(null, false), true, [ok], miss)).toBe('unfinished');
    expect(infraClass(h(null), true, [ok], null)).toBeNull();
  });
  test('a later stage keeps the first counted attestation and refuses another preregistration', () => {
    const out = fresh('att');
    const a = { preregistration: 'docs/x/prereg.json', preregistration_commit: 'a'.repeat(40), runner_commit: 'b'.repeat(40), worktree_clean_for_preregistration: true as const, on_origin: true as const, attested_at: '2026-11-07T01:00:00Z' };
    writeAttestation(out, a);
    writeAttestation(out, { ...a, runner_commit: 'c'.repeat(40), attested_at: '2026-11-08T01:00:00Z' });
    expect(JSON.parse(readFileSync(join(out, 'attestation.json'), 'utf8')).attested_at).toBe('2026-11-07T01:00:00Z');
    expect(readFileSync(join(out, 'attestations.jsonl'), 'utf8')).toContain('2026-11-08T01:00:00Z');
    expect(() => writeAttestation(out, { ...a, preregistration_commit: 'd'.repeat(40) })).toThrow(/were attested for/);
  });
});

describe('ubicloud lane: --workload frontier-harbor', () => {
  test('fanout.sh passes the workload and --install-check; run-shard.sh refuses what the workload does not take', () => {
    const dir = fresh('fanout');
    const runner = join(dir, 'ubi-runner.sh');
    writeFileSync(runner, '#!/usr/bin/env bash\necho "total 0 0"\n');
    spawnSync('chmod', ['755', runner]);
    const manifest = join(dir, 'manifest.json');
    writeFileSync(manifest, JSON.stringify({ commit: 'a'.repeat(40), prereg: 'scripts/frontier-harbor/install-check-prereg.json', dest: join(dir, 'dest'), size: 'standard-30', options: ['--install-check', '--timeout-hours', '3'], shards: [{ name: 'install-check', cells: 'cc-opus', lease_usd: 200 }] }));
    const env = { PATH: process.env.PATH, HOME: dir, UBI_OWNER: 'test-owner', UBI_RUNNER: runner, UBICLOUD_API_KEY: 'placeholder' };
    const fan = spawnSync('bash', [join(ROOT, 'scripts/ubicloud/fanout.sh'), '--manifest', manifest, '--dry-run', '--workload', 'frontier-harbor'], { encoding: 'utf8', env });
    expect(fan.status).toBe(0);
    expect(fan.stdout).toContain('--workload frontier-harbor --install-check');
    expect(fan.stdout).toContain(`then: read ${join(dir, 'dest')}/install-check/results`);
    const shard = (extra: string[]) => spawnSync('bash', [join(ROOT, 'scripts/ubicloud/run-shard.sh'), '--dest', join(dir, 'd'), ...extra], { encoding: 'utf8', env });
    const base = ['--commit', 'a'.repeat(40), '--prereg', 'p.json', '--name', 's1', '--cells', 'opus-cc', '--lease-usd', '1'];
    expect(shard(['--install-check']).stderr).toContain('--install-check applies only to --workload frontier-harbor');
    expect(shard(['--workload', 'frontier-harbor', '--embedded']).stderr).toContain('--workload frontier-harbor takes no --embedded');
    expect(shard(['--workload', 'frontier-harbor', ...base]).stderr).toContain('ANTHROPIC_API_KEY is not set');
    const keyed = spawnSync('bash', [join(ROOT, 'scripts/ubicloud/run-shard.sh'), '--dest', join(dir, 'd'), '--workload', 'frontier-harbor', ...base], { encoding: 'utf8', env: { ...env, ANTHROPIC_API_KEY: 'placeholder' } });
    expect(keyed.stderr).toContain('needs OPENAI_API_KEY');
    const keyless = shard(['--workload', 'frontier-harbor', '--install-check', ...base]);
    expect(keyless.stderr).not.toContain('API_KEY');
    const vm = spawnSync('bash', [join(ROOT, 'scripts/ubicloud/vm-shard.sh'), '--install-check'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
    expect(vm.status).not.toBe(0);
  }, 30_000);
});

describe('limit moves after the first stage (context-folding-2026-12 amendment 1)', () => {
  const asMoved = JSON.parse(readFileSync(join(ROOT, 'docs/benchmarks/2026-11-30-context-folding/prereg-harbor.json'), 'utf8'));
  asMoved.cap_usd = 1700;
  asMoved.shards.find((s: { name: string }) => s.name === 'c-sol-api').lease_usd = 90;
  const asMovedPath = join(fresh('prereg-before-amendment-2'), 'prereg-harbor.json');
  writeFileSync(asMovedPath, JSON.stringify(asMoved));
  const plan = loadPlan(asMovedPath);
  const perTrial: Record<string, number> = { 'oc-opus-plain-64k': 1, 'oc-opus-fold-64k': 2, 'oc-sol-plain-64k': 0.5, 'oc-sol-fold-64k': 0.5, 'oc-sol-api-64k': 0.6 };
  const half = (drop = '') => {
    const f = join(fresh('half'), 'trials.jsonl');
    writeFileSync(f, stageTrials(plan, 'half').filter((t) => t.id !== drop).map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: perTrial[t.cell] }, frontier: { stage: 'half' } })).join('\n') + '\n');
    return f;
  };
  test('a shard projected over its lease takes limit from shards projected under theirs, and the limits stay inside the cap', () => {
    const moved = movedLeases(plan, [half()], pin);
    expect(moved.get('c-sol-api')).toBe(96);
    expect(moved.get('c-opus-plain')).toBe(486.9);
    expect([...moved.values()].reduce((a, x) => a + x, 0)).toBeLessThanOrEqual(1700);
    expect(checkShard(plan, 'c-sol-api', 48, pin, undefined, 48, moved).lease_usd).toBe(96);
    expect(() => checkShard(plan, 'c-sol-api', 48.01, pin, undefined, 48, moved)).toThrow('above its planned lease $96.00');
    expect(() => checkShard(plan, 'c-sol-api', 48, pin, undefined, 48)).toThrow('above its planned lease $90.00');
    expect(() => checkShard(plan, 'c-sol-api', 40, pin, 'half', 0, moved)).toThrow('moved limits apply to the main stage only');
  });
  test('the move refuses until every shard\'s first stage is recorded', () => {
    const drop = stageTrials(plan, 'half').find((t) => t.cell === 'oc-opus-fold-64k')!.id;
    expect(() => movedLeases(plan, [half(drop)], pin)).toThrow('1 are in none (first: ' + drop + ')');
  });
  test('spend recovered outside trial rows is not spare lease money', () => {
    const f = half();
    const summary = join(f, '..', 'recovery.json');
    const debit = { id: 'lost', cells: ['oc-sol-api-64k'], stage: 'half', shard: 'c-sol-api', residuals: [{ key: 'late', usd: 12, usd_reserved: 3 }] };
    writeFileSync(summary, JSON.stringify({ spend: { debit, not_in_a_recovered_record_usd: 12 } }));
    expect(movedLeases(plan, [f, f], pin).get('c-sol-api')).toBe(120);
    writeFileSync(summary, JSON.stringify({ spend: { debit: { ...debit, stage: null }, not_in_a_recovered_record_usd: 12 } }));
    expect(movedLeases(plan, [f], pin).get('c-sol-api')).toBe(96);
  });
  test('movedLeases ignores post-stage-0 trials in --own/--done so a resuming donor shard cannot reclaim moved budget', () => {
    const stage0File = half();
    const baseline = movedLeases(plan, [stage0File], pin);
    const firstIds = new Set(stageTrials(plan, 'half').map((t) => t.id));
    const donorMain = planTrials(plan).filter((t) => t.cell === 'oc-opus-plain-64k' && !firstIds.has(t.id)).slice(0, 10);
    const donorFirst = stageTrials(plan, 'half').find((t) => t.cell === 'oc-opus-plain-64k')!;
    const ownFile = join(fresh('donor-own'), 'trials.jsonl');
    writeFileSync(ownFile, [
      ...donorMain.map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: 25 }, frontier: { stage: null } })),
      JSON.stringify({ trial_id: donorFirst.id, cell: donorFirst.cell, usage: { usd: 50 }, frontier: { stage: 'rerun1' } }),
    ].join('\n') + '\n');
    const afterResume = movedLeases(plan, [stage0File, ownFile], pin);
    expect([...afterResume.entries()]).toEqual([...baseline.entries()]);
    expect(afterResume.get('c-opus-plain')).toBe(486.9);
    expect(afterResume.get('c-sol-api')).toBe(96);
  });
  test('movedLeases keeps every unfinished donor shard at or above spent + floor_usd so checkShard stays satisfiable', () => {
    const lowSpend: Record<string, number> = { 'oc-opus-plain-64k': 1, 'oc-opus-fold-64k': 5.7, 'oc-sol-plain-64k': 0.5, 'oc-sol-fold-64k': 0.5, 'oc-sol-api-64k': 0.25 };
    const f = join(fresh('half-low-donor'), 'trials.jsonl');
    writeFileSync(f, stageTrials(plan, 'half').map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: lowSpend[t.cell] }, frontier: { stage: 'half' } })).join('\n') + '\n');
    const moved = movedLeases(plan, [f], pin);
    const solApiRow = shardRows(plan, pin).find((r) => r.name === 'c-sol-api')!;
    const solApiSpent = stageTrials(plan, 'half').filter((t) => t.cell === 'oc-sol-api-64k').length * 0.25;
    expect(moved.get('c-sol-api')!).toBeGreaterThanOrEqual(solApiSpent + solApiRow.floor_usd);
    expect(checkShard(plan, 'c-sol-api', solApiRow.floor_usd, pin, undefined, solApiSpent, moved).lease_usd).toBe(moved.get('c-sol-api')!);
  });
  test('check-shard --rerun --move-limits enforces the donor shard\'s lowered moved limit', () => {
    const stage0 = half();
    const firstIds = new Set(stageTrials(plan, 'half').map((t) => t.id));
    const mainFile = join(fresh('main-done'), 'trials.jsonl');
    writeFileSync(mainFile, planTrials(plan).filter((t) => !firstIds.has(t.id)).map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, usage: { usd: perTrial[t.cell] }, frontier: { stage: null } })).join('\n') + '\n');
    const rerunList = join(fresh('rerun-list'), 'rerun.json');
    const target = stageTrials(plan, 'half').find((t) => t.cell === 'oc-opus-plain-64k')!;
    writeFileSync(rerunList, JSON.stringify({ trial_ids: [target.id] }));
    const plainSpent = planTrials(plan).filter((t) => t.cell === 'oc-opus-plain-64k').length * perTrial['oc-opus-plain-64k']!;
    const movedLimit = movedLeases(plan, [stage0, mainFile], pin).get('c-opus-plain')!;
    const overMoved = +(movedLimit - plainSpent + 5).toFixed(2);
    const r = spawnSync(process.execPath, ['scripts/frontier-harbor/plan.ts', 'check-shard', '--prereg', asMovedPath, '--name', 'c-opus-plain', '--lease-usd', String(overMoved), '--rerun', rerunList, '--move-limits', '--done', stage0, '--done', mainFile], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('above its planned lease $' + movedLimit.toFixed(2));
  });
});
