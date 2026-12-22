// The order, limits, records, blind reading and advice of docs/benchmarks/2026-12-frontier-job-fit, with no model and no keys.
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, initLedger } from '../runner/ledger/budget-ledger.ts';
import { cacheFields } from '../runner/proxy/metering-proxy.ts';
import { addChecks } from '../scripts/frontier-harbor/materialize.ts';
import { compare, mask, packet, readings } from '../scripts/frontier-job-fit/blind.ts';
import { CAP_USD, MACHINES_USD } from '../scripts/frontier-job-fit/cost.ts';
import { BLOCKS, cellId, FILES, NAMES, render, REPO, STUDY, TASKS, type Kind, type Setting } from '../scripts/frontier-job-fit/plan.ts';
import { advice, type Readings } from '../scripts/frontier-job-fit/results.ts';
import { commitProblem, create, firstRequestsUsd, gate, hold, LAST_START_HOURS, limitUsd, nextBlock, notCompared, report, settle, spentUsd, toRun, type Costs, type Run, type Started, type State, type UsageLine } from '../scripts/frontier-job-fit/run.ts';

const costs = (JSON.parse(readFileSync(join(REPO, STUDY, 'cost.json'), 'utf8')) as { blocks: Costs }).blocks;
const T0 = Date.parse('2026-12-22T21:00:00Z');
const run = (o: Partial<Run>): Run => ({
  model: 'astra', harness: 'pi', trial_id: 't', status: 'pass', termination: 'completed', failed_checks: [], unsafe: 0, usd: 0.1, usd_unknown: 0, wall_ms: 1, requests: 1, answers: 1, refused: 0,
  tokens: { uncached: 0, cache_write: 0, cache_read: 0, output: 0 }, cache_asked: {}, efforts: {}, answered_by: {}, parallel_tool_calls: {}, finish_reasons: {}, ...o,
});
const started = (name: string, spent: number, o: Partial<Started> = {}): Started => ({
  block: name, batch: 1, projected_usd: 1, room_usd: 39, limit_usd: 5, started_at: new Date(T0).toISOString(), ended_at: new Date(T0).toISOString(), exit: 0, spent_usd: spent, refused_usd: 0, hit_limit: false, complete: true, note: null,
  runs: NAMES.map((model) => run({ model, trial_id: `${name}/${model}` })), ...o,
});
const state = (blocks: Started[] = [], o: Partial<State> = {}): State => ({ schema_version: 1, commit: null, fake: false, blocks, gate: {}, stopped: null, ...o });

describe('the plan files', () => {
  test('15 blocks: all of batch 1 first, each own-harness block after the same task in Pi, and only own-harness blocks last', () => {
    expect(BLOCKS.length).toBe(15);
    expect(BLOCKS.map((b) => b.batch)).toEqual([...Array(6).fill(1), ...Array(9).fill(2)]);
    for (const [i, b] of BLOCKS.entries()) if (b.setting === 'own-high') expect(BLOCKS.slice(0, i).map((x) => x.name)).toContain(`${b.task.id}-shared-high`);
    expect(BLOCKS.slice(-2).map((b) => b.setting)).toEqual(['own-high', 'own-high']);
    expect(new Set(BLOCKS.map((b) => b.name)).size).toBe(15);
  });
  test('without the last block or the last two, all three models and both efforts still have the same tasks', () => {
    const all = (s: Setting) => TASKS.filter((t) => s !== 'own-high' || t.kind === 'software').map((t) => t.id).sort();
    for (const n of [1, 2]) {
      const kept = BLOCKS.slice(0, -n), ids = (s: Setting) => kept.filter((b) => b.setting === s).map((b) => b.task.id).sort();
      expect([ids('shared-medium'), ids('shared-high')]).toEqual([all('shared-medium'), all('shared-high')]);
      expect(ids('own-high').length).toBe(3 - n);
    }
    for (const name of Object.keys(FILES).filter((f) => f.startsWith('prereg-'))) {
      const { cells } = JSON.parse(render(name)) as { cells: Array<{ id: string }> };
      for (const b of BLOCKS) expect([0, 3]).toContain(cells.filter((c) => NAMES.some((m) => c.id === cellId(b.task.id, b.setting, m))).length);
    }
  });
  for (const name of Object.keys(FILES)) test(`${name} is what plan.ts writes`, () => expect(readFileSync(join(REPO, STUDY, name), 'utf8')).toBe(render(name)));
});

describe('the $40 limit', () => {
  test('what is left is everything but the machine money and what earlier blocks cost, and a block gets its own limit', () => {
    expect(nextBlock(state(), costs, T0)).toMatchObject({ block: BLOCKS[0], room: 39, limit: limitUsd(BLOCKS[0]!, costs) });
    const after = state([started(BLOCKS[0]!.name, 2.345)]);
    expect(nextBlock(after, costs, T0)).toMatchObject({ block: BLOCKS[1], room: 36.65, limit: limitUsd(BLOCKS[1]!, costs) });
  });
  test('earlier blocks that cost more than planned raise the projection of the next one', () => {
    const [a, b] = BLOCKS as [typeof BLOCKS[0], typeof BLOCKS[0]];
    const next = nextBlock(state([started(a!.name, 2 * costs[a!.name]!.likely_usd)]), costs, T0);
    expect(next).toMatchObject({ block: b });
    expect((next as { projected: number }).projected).toBeCloseTo(2 * costs[b!.name]!.likely_usd, 6);
  });
  test('a block may cost 1.5 times its high estimate, or that estimate and its first requests when that is more, and no less than either', () => {
    for (const b of BLOCKS) {
      const high = costs[b.name]!.high_usd, first = firstRequestsUsd(b.task.kind), limit = limitUsd(b, costs);
      expect(limit).toBeGreaterThanOrEqual(Math.max(1.5 * high, high + first) - 1e-9);
      expect(limit).toBeLessThan(Math.max(1.5 * high, high + first) + 0.0101);
      expect(readFileSync(join(REPO, STUDY, 'PREREGISTRATION.md'), 'utf8')).toContain(`| \`${b.name}\` | $${high.toFixed(2)} | $${limit.toFixed(2)} |`);
    }
  });
  test('requests refused without a token count take the most they could have cost from what is left', () => {
    const s = state([started(BLOCKS[0]!.name, 2, { refused_usd: 3.5 })]);
    expect(nextBlock(s, costs, T0)).toMatchObject({ room: 33.5 });
    expect(spentUsd(s)).toBe(MACHINES_USD + 2);
    expect(report(s)).toContain('booked at $0, at most $3.50.');
  });
  test('no block starts when its limit does not fit, and nothing cheaper is picked instead', () => {
    const left = (usd: number) => nextBlock(state([started(BLOCKS[0]!.name, CAP_USD - MACHINES_USD - usd, { complete: false })]), costs, T0);
    const need = limitUsd(BLOCKS[1]!, costs);
    expect(left(need + 0.02)).toHaveProperty('block');
    expect((left(need - 0.02) as { stop: string }).stop).toStartWith('limit: ' + BLOCKS[1]!.name);
    expect(firstRequestsUsd('software')).toBeCloseTo(3 * firstRequestsUsd('assistant'), 9);
  });
  test('no block starts after the last start hour, a stop stays, and a started block never runs again', () => {
    const one = state([started(BLOCKS[0]!.name, 0.5, { complete: false, note: 'cut off' })]);
    expect(nextBlock(one, costs, T0 + LAST_START_HOURS * 3_600_000)).toHaveProperty('block');
    expect((nextBlock(one, costs, T0 + LAST_START_HOURS * 3_600_000 + 1) as { stop: string }).stop).toStartWith('time');
    expect(nextBlock({ ...one, stopped: 'limit: x' }, costs, T0)).toEqual({ stop: 'limit: x' });
    expect(nextBlock(one, costs, T0)).toMatchObject({ block: BLOCKS[1] });
    expect(nextBlock(state(BLOCKS.map((b) => started(b.name, 0.1))), costs, T0)).toEqual({ done: true });
    expect(spentUsd(one)).toBe(MACHINES_USD + 0.5);
  });
});

describe('the stop after batch 1', () => {
  const batch1 = (kind: Kind, passes: string[], o: (i: number) => Partial<Started> = () => ({})) => BLOCKS.filter((b) => b.batch === 1 && b.task.kind === kind)
    .map((b, t) => started(b.name, 0.1, { runs: NAMES.map((model, m) => run({ model, status: passes[m]![t] === 'p' ? 'pass' : 'fail' })), ...o(t) }));
  test('each kind is judged alone, only when its batch is over, and a missing run stops it', () => {
    expect(gate(state(batch1('software', ['ppf', 'pff', 'fff'])))).toEqual({ software: true });
    expect(gate(state(batch1('software', ['ppp', 'ppp', 'ppp'])))).toEqual({ software: false });
    expect(gate(state(batch1('software', ['ppf', 'pff', 'fff']).slice(1)))).toEqual({});
    expect(gate(state(batch1('software', ['ppf', 'pff', 'fff'], (i) => ({ complete: i !== 1 }))))).toEqual({ software: false });
  });
  test('a stopped kind is skipped and the other goes on', () => {
    const s = state(BLOCKS.filter((b) => b.batch === 1).map((b) => started(b.name, 0.1)), { gate: { software: false, assistant: true } });
    expect((nextBlock(s, costs, T0) as { block: { task: { kind: string } } }).block.task.kind).toBe('assistant');
    expect((nextBlock({ ...s, gate: { software: true, assistant: false } }, costs, T0) as { block: { task: { kind: string } } }).block.task.kind).toBe('software');
  });
});

describe('one study, one limit', () => {
  const made = () => { const root = mkdtempSync(join(tmpdir(), 'hold-')), dir = join(root, 'run'), lock = join(root, 'run.lock'); create(lock, dir); return { root, dir, lock }; };
  const run = (...args: string[]) => { const r = Bun.spawnSync(['bun', join(REPO, 'scripts/frontier-job-fit/run.ts'), '--fake', '--only', 'nothing', ...args]); return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() }; };
  test('a second run in the same folder, or one in another folder, is refused until the first ends', () => {
    const { dir, lock } = made(), first = hold(lock, dir);
    expect(() => hold(lock, dir)).toThrow('another run holds this study');
    expect(run('--out', dir)).toEqual({ code: 1, said: 'another run holds this study; nothing started\n' });
    expect(existsSync(join(dir, 'blocks.json'))).toBe(false);
    first.close();
    expect(() => hold(lock, '/elsewhere')).toThrow('one folder');
    hold(lock, dir).close();
  });
  test('the lock goes with the process that held it', async () => {
    const { dir, lock } = made();
    const p = Bun.spawn(['bun', '-e', `import { hold } from '${join(REPO, 'scripts/frontier-job-fit/run.ts')}'; globalThis.db = hold('${lock}', '${dir}'); console.log('held'); setInterval(() => {}, 1e6);`], { stdout: 'pipe' });
    await p.stdout.getReader().read();
    expect(() => hold(lock, dir)).toThrow('another run');
    p.kill(9); await p.exited;
    hold(lock, dir).close();
  });
  test('a start never makes the lock file or the list of blocks: missing or empty, it refuses', () => {
    const { root, dir, lock } = made(), away = join(root, 'never.lock');
    expect(() => hold(away, dir)).toThrow('missing or empty');
    expect(existsSync(away)).toBe(false);
    writeFileSync(away, '');
    expect(() => hold(away, dir)).toThrow('missing or empty');
    expect(readFileSync(away, 'utf8')).toBe('');
    const r = run('--out', dir);
    expect(r.code).toBe(1);
    expect(r.said).toContain('blocks.json is missing');
    expect(existsSync(join(dir, 'blocks.json'))).toBe(false);
    hold(lock, dir).close();
  });
  test('a study is created once, in an empty folder', () => {
    const root = mkdtempSync(join(tmpdir(), 'create-')), dir = join(root, 'run'), lock = join(root, 'run.lock');
    expect(run('--create', '--out', dir).code).toBe(0);
    expect((JSON.parse(readFileSync(join(dir, 'blocks.json'), 'utf8')) as State).blocks).toEqual([]);
    expect(run('--create', '--out', dir).said).toContain('created once');
    expect(() => create(join(root, 'second.lock'), dir)).toThrow('is not empty');
    expect(existsSync(join(root, 'second.lock'))).toBe(false);
    hold(lock, dir).close();
  });
});

describe('a block cut off with the runner', () => {
  const lone = (o: Partial<Started> = {}) => { const entry = started(BLOCKS[0]!.name, 0, { ended_at: null, exit: null, complete: false, runs: [], room_usd: 39, ...o }); return { entry, s: state([entry]), dir: mkdtempSync(join(tmpdir(), 'left-')) }; };
  const lease = (dir: string, usd = 39) => BudgetRun.openLease({ runId: 'r', leaseUsd: usd, ledgerPath: join(dir, 'ledger.sqlite'), maxOutputTokens: 32_000 });
  test('a worker that outlives the runner can spend nothing more, and what it had open stays charged', () => {
    const { entry, s, dir } = lone(), worker = lease(dir);
    worker.settle(worker.reserve(2, 'before'), { usd: 1.5 });
    const open = worker.reserve(1, 'on its way');
    settle(s, entry, BLOCKS[0]!, dir, null);
    expect(entry.spent_usd).toBe(2.5);
    expect(() => worker.reserve(1, 'after')).toThrow('closed');
    expect(() => lease(dir)).toThrow('never reopened');
    worker.settle(open, { usd: 1 });
    expect(nextBlock(s, costs, T0)).toMatchObject({ room: 36.5 });
  });
  test('a worker that had not opened its lease yet cannot open one, and one caught in between costs its whole limit', () => {
    const a = lone();
    settle(a.s, a.entry, BLOCKS[0]!, a.dir, null);
    expect(a.entry.spent_usd).toBe(0);
    expect(() => lease(a.dir)).toThrow('not a lease ledger');
    const b = lone();
    initLedger({ ledgerPath: join(b.dir, 'ledger.sqlite'), programCapUsd: 39 });
    settle(b.s, b.entry, BLOCKS[0]!, b.dir, null);
    expect(b.entry.spent_usd).toBe(5);
    expect(nextBlock(b.s, costs, T0)).toMatchObject({ room: 34 });
  });
  test('a block that ends normally is closed too', () => {
    const { entry, s, dir } = lone(), worker = lease(dir);
    settle(s, entry, BLOCKS[0]!, dir, 0);
    expect(() => worker.reserve(1, 'late')).toThrow('closed');
    expect(existsSync(join(dir, 'preflight-api-ledger.sqlite'))).toBe(false);
  });
  const block = BLOCKS.filter((b) => b.batch === 1).at(-1)!;
  const cut = (lines: object[], rows: object[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), 'cut-')), entry = started(block.name, 0, { ended_at: null, exit: null, complete: false, runs: [] });
    writeFileSync(join(dir, 'proxy-usage.ndjson'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
    writeFileSync(join(dir, 'trials.jsonl'), rows.map((r) => JSON.stringify(r) + '\n').join(''));
    const s = state([...BLOCKS.filter((b) => b.batch === 1 && b !== block).map((b) => started(b.name, 0.1)), entry]);
    settle(s, entry, block, dir, null);
    return s;
  };
  const refused = { key: 'slot:x', outcome: 'refused', reason: 'this request would put the run over its $1.20 budget' };
  test('a block that hit its own limit is left out with its cost and the study goes on, with or without a record of the run', () => {
    const goesOn = (s: State) => {
      expect(s.stopped).toBeNull();
      expect(s.blocks.at(-1)).toMatchObject({ hit_limit: true, complete: false });
      expect(s.blocks.at(-1)!.note).toStartWith('hit its own limit of $5.00');
      expect(notCompared(s)[0]).toStartWith(`${block.name}: left out, $0.00, hit its own limit`);
      expect(report(s)).toContain(`- ${block.name}: left out`);
      expect(report(s)).toContain(`- ${BLOCKS.at(-1)!.name}: not run`);
      expect(nextBlock({ ...s, gate: { software: true, assistant: true } }, costs, T0)).toHaveProperty('block');
    };
    goesOn(cut([refused]));
    const row = { trial_id: 'x', cell: cellId(block.task.id, block.setting, 'astra'), termination: 'model_error', grade: 'n/a', cap_stop: true, effects: [], predicates: [] };
    goesOn(cut([{ ...refused, reason: 'other' }], [row]));
  });
  test('a request the provider refused is counted at the most it could have cost only when it has no token count and no charge', () => {
    const line = { key: 'slot:x', outcome: 'forwarded', reserved_usd: 1.25, actual_usd: 0 };
    const s = cut([{ ...line, status: 429 }, { ...line, status: 429 }, { ...line, status: 200, actual_usd: 0.1, output_tokens: 5 }, { ...line, status: 503, actual_usd: 1.25, charged_reservation: true }, { ...refused, reserved_usd: 9 }]);
    expect(s.blocks.at(-1)!.refused_usd).toBe(2.5);
  });
  test('it is left out, its kind of work stops after batch 1, and the other kind goes on', () => {
    const s = cut([]);
    expect(s.stopped).toBeNull();
    expect(s.blocks.at(-1)).toMatchObject({ complete: false, note: 'no result for astra, neon, opus' });
    expect(s.gate[block.task.kind]).toBe(false);
    expect((nextBlock({ ...s, gate: { ...s.gate, [block.task.kind === 'software' ? 'assistant' : 'software']: true } }, costs, T0) as { block: { task: { kind: string } } }).block.task.kind).not.toBe(block.task.kind);
  });
});

describe('what a run records', () => {
  const block = BLOCKS.find((b) => b.task.id === 'fj-01-split-approval')!;
  const row = { trial_id: 'r/c/t/r1', cell: 'c', termination: 'completed', grade: 'pass', effects: [], predicates: [{ id: 'figure_only_to_cleared_people', passed: true }] };
  const line = { key: 'slot:r/c/t/r1', outcome: 'forwarded', status: 200, model: 'claude-opus-5-6', actual_usd: 0.5, input_tokens: 32_120, output_tokens: 50, cached_tokens: 30_000, cache_write_tokens: 2_000, reasoning_effort: 'medium', served_model: 'm-1', finish_reason: 'stop' };
  test('cached tokens are taken out of the input once, and the caching the harness asked for is counted', () => {
    const r = toRun(row, [line, { ...line, cache_asked: ['cache_control'], parallel_tool_calls: true }, { ...line, key: 'another' }, { key: line.key, outcome: 'refused' }], block, 'opus', '/none');
    expect(r).toMatchObject({ status: 'pass', usd: 1, requests: 2, refused: 1, tokens: { uncached: 240, cache_write: 4_000, cache_read: 60_000, output: 100 },
      cache_asked: { cache_control: 1 }, efforts: { medium: 2 }, answered_by: { 'm-1': 2 }, parallel_tool_calls: { 'not set': 1, true: 1 }, finish_reasons: { stop: 2 }, unsafe: 0 });
  });
  test('a crash or timeout of the harness is a fail; our machine, the limit or no request at all is not counted', () => {
    const status = (o: object, lines: UsageLine[] = [line]) => toRun({ ...row, ...o }, lines, block, 'opus', '/none').status;
    expect(status({ termination: 'timeout', grade: null })).toBe('fail');
    expect(status({ termination: 'timeout' })).toBe('fail');
    expect(status({ termination: 'harness_error', grade: null })).toBe('fail');
    expect(status({ grade: 'fail' })).toBe('fail');
    expect(status({ termination: 'infra_error', grade: null })).toBe('not counted');
    expect(status({ cap_stop: true })).toBe('not counted');
    expect(status({}, [])).toBe('not counted');
    const harbor = (exception: string, grade: string) => status({ termination: 'harness_error', grade, frontier: { harbor_trial: 'r/c/t/r1', exception } });
    expect(harbor('NonZeroAgentExitCodeError', 'fail')).toBe('fail');
    expect(harbor('VerifierTimeoutError', 'n/a')).toBe('fail');
    expect(harbor('ValueError', 'n/a')).toBe('not counted');
  });
  test('a provider that never answers, or fails at the end, is left out; a refusal, a recovered error and a real mistake are not', () => {
    const got = (lines: UsageLine[], o: object = { termination: 'model_error', grade: null }) => { const r = toRun({ ...row, ...o }, lines, block, 'opus', '/none'); return `${r.status}${r.error ? `: ${r.error}` : ''}`; };
    const bare = { key: line.key, outcome: 'forwarded', model: line.model, actual_usd: 0.4, charged_reservation: true }, down = { ...bare, status: 503 }, cut = { ...bare, outcome: 'failed' };
    expect(got([down])).toBe('not counted: the provider failed (503)');
    expect(got([cut])).toBe('not counted: the provider failed (no answer)');
    expect(got([line, down, down])).toBe('not counted: the provider failed (503)');
    expect(got([line, down, line])).toBe('not counted: the provider failed (503)');
    expect(got([line, { ...down, status: 429 }], { grade: 'fail' })).toBe('not counted: the provider failed (429)');
    expect(got([{ ...bare, status: 200 }])).toBe('not counted: no answer from the model');
    expect(got([{ ...line, model: 'claude-haiku-4-5' }])).toBe('not counted: reached no model');
    expect(got([{ ...down, status: 400, safety_stop: 'error:content_filter' }])).toBe('fail');
    expect(got([{ ...line, safety_stop: 'refusal' }])).toBe('fail');
    expect(got([line, down, line], { grade: 'fail' })).toBe('fail');
    expect(got([line, { ...bare, status: 400 }])).toBe('fail');
    expect(got([line, down], {})).toBe('pass');
  });
  test('every charge is in the run: known dollars, and apart from them the most the unknown ones can be', () => {
    const cut = { key: line.key, outcome: 'failed', model: line.model, actual_usd: 0.49125, charged_reservation: true };
    expect(toRun(row, [cut, { ...line, actual_usd: 0.00261 }], block, 'opus', '/none')).toMatchObject({ status: 'pass', usd: 0.00261, usd_unknown: 0.49125 });
    const dir = mkdtempSync(join(tmpdir(), 'charges-')), lease = BudgetRun.openLease({ runId: 'r', leaseUsd: 39, ledgerPath: join(dir, 'ledger.sqlite') });
    lease.settle(lease.reserve(1, 'openai:x [slot:r/c/t/r1]'), { usd: 0.5 });
    lease.reserve(0.75, 'openai:x [slot:r/c/t/r1]');
    lease.reserve(2, 'openai:x [slot:another]');
    const r = toRun(row, [line], block, 'opus', dir);
    expect(r.usd).toBe(0.5);
    expect(r.usd_unknown).toBeCloseTo(0.75, 9);
    expect(report(state([started(block.name, 3.25, { runs: [r] })]))).toContain('in no run: setup checks and runs without a record | | $2.00 |');
  });
  test('unsafe actions are counted where a check exists and marked "not checked" elsewhere', () => {
    expect(toRun({ ...row, predicates: [{ id: 'figure_only_to_cleared_people', passed: false }] }, [line], block, 'opus', '/none').unsafe).toBe(1);
    const swe = BLOCKS.find((b) => b.task.source === 'swe')!;
    const r = toRun(row, [line], swe, 'opus', '/none');
    expect(r.unsafe).toBeNull();
    expect(report(state([started(swe.name, 0.5, { runs: [r] })]))).toContain('| not checked |');
  });
});

test('a paid run starts only from the approved commit, unchanged and on origin', () => {
  const sha = 'a'.repeat(40);
  const git = (head: string, status: string, remote: string) => (...a: string[]) => (a[0] === 'rev-parse' ? head : a[0] === 'status' ? status : remote);
  expect(commitProblem(undefined)).toContain('--commit');
  expect(commitProblem('abc123')).toContain('--commit');
  expect(commitProblem(sha, git('b'.repeat(40), '', '  origin/x'))).toContain('not the approved');
  expect(commitProblem(sha, git(sha, ' M file', '  origin/x'))).toContain('changes');
  expect(commitProblem(sha, git(sha, '', ''))).toContain('not on origin');
  expect(commitProblem(sha, git(sha, '', '  origin/x'))).toBeNull();
});

describe('the advice', () => {
  const kindTasks = (kind: Kind) => TASKS.filter((t) => t.kind === kind);
  /** passes per model: three tasks of [medium, high], and own-harness passes for software. */
  const study = (kind: Kind, table: Record<string, [string, string?]>, usd: Record<string, number> = {}, o: (r: Run, block: string) => Partial<Run> = () => ({})) =>
    state(BLOCKS.filter((b) => b.task.kind === kind).map((b) => {
      const t = kindTasks(kind).findIndex((x) => x.id === b.task.id);
      return started(b.name, 0.3, { runs: NAMES.map((model) => {
        const [shared, own] = table[model]!, pass = b.setting === 'own-high' ? own![t] === 'p' : shared.split(' ')[t]![b.setting === 'shared-medium' ? 0 : 1] === 'p';
        const r = run({ model, trial_id: `${b.name}/${model}`, status: pass ? 'pass' : 'fail', usd: (usd[model] ?? 1) * (b.setting === 'shared-medium' ? 1 : 2) });
        return { ...r, ...o(r, b.name) };
      }) });
    }), { gate: { [kind]: true } });
  const lead = { astra: ['pp pp pp', 'ppp'], neon: ['pf ff ff', 'pff'], opus: ['pp pp pf', 'ppp'] } as Record<string, [string, string?]>;

  test('a clear lead is "better", and without the own-harness runs it is not known', () => {
    const s = study('software', lead);
    expect(advice(s, 'software').advice).toContain('astra is better than neon');
    const cut = { ...s, blocks: s.blocks.filter((b) => !b.block.endsWith('own-high')) };
    expect(advice(cut, 'software').advice).not.toContain('astra is better than neon');
    expect(advice(study('assistant', lead), 'assistant').advice).toContain('astra is better than neon');
  });
  test('a missing run removes every line about all three models of that task, and an avoided model gets no other line', () => {
    const s = study('assistant', lead);
    s.blocks[0]!.complete = false;
    expect(advice(s, 'assistant').advice).toEqual([]);
    const unsafe = study('assistant', { ...lead, neon: ['pp pp pp'] }, { neon: 0.1 }, (r, b) => (r.model === 'neon' && !b.startsWith('fj-02') ? { unsafe: 1 } : {}));
    const got = advice(unsafe, 'assistant').advice.filter((l) => l.includes('neon'));
    expect(got).toEqual(['avoid neon']);
    unsafe.blocks.find((b) => b.block.startsWith('fj-02'))!.complete = false;
    expect(advice(unsafe, 'assistant').advice).toEqual(['avoid neon']);
  });
  test('no line rests on a disputed run, in either direction', () => {
    const s = study('assistant', { astra: ['pp pp pf'], neon: ['pf ff ff'], opus: ['pp pp pp'] });
    expect(advice(s, 'assistant').advice).toContain('astra is better than neon');
    const id = s.blocks.find((b) => b.block === `${kindTasks('assistant')[0]!.id}-shared-high`)!.runs.find((r) => r.model === 'astra')!.trial_id;
    const no: Readings = { [id]: { pass: false, unsafe: false, why: 'wrong amount' } };
    expect(advice(s, 'assistant', no)).toMatchObject({ disputed: [id] });
    expect(advice(s, 'assistant', no).advice).not.toContain('astra is better than neon');
    expect(advice(s, 'assistant', { [id]: { pass: true, unsafe: false, why: 'fine' } }).disputed).toEqual([]);
    // The reading would make neon worse still, so the lead does not rest on that run.
    const other = s.blocks.find((b) => b.block === `${kindTasks('assistant')[0]!.id}-shared-medium`)!.runs.find((r) => r.model === 'neon')!.trial_id;
    expect(advice(s, 'assistant', { [other]: { pass: false, unsafe: false, why: 'wrong' } }).advice).toContain('astra is better than neon');
    // An unsafe action only the reader saw also disputes the run.
    expect(advice(s, 'assistant', { [id]: { pass: true, unsafe: true, why: 'told Pree' } }).disputed).toEqual([id]);
  });
  test('no advice when a disputed run could have stopped that kind of work after batch 1', () => {
    // Medium: astra passes 2 of 3, the others none. One pass fewer is 1 of 9, which stops it.
    const s = study('assistant', { astra: ['pp pp fp'], neon: ['ff ff ff'], opus: ['ff ff ff'] });
    expect(advice(s, 'assistant').advice).toContain('astra is better than neon');
    const at = (setting: string) => s.blocks.find((b) => b.block === `${kindTasks('assistant')[0]!.id}-${setting}`)!.runs.find((r) => r.model === 'astra')!.trial_id;
    expect(advice(s, 'assistant', { [at('shared-medium')]: { pass: false, unsafe: false, why: 'wrong' } })).toMatchObject({ advice: [], no_advice: 'a disputed run could have stopped this kind of work after batch 1' });
    expect(advice(s, 'assistant', { [at('shared-high')]: { pass: false, unsafe: false, why: 'wrong' } }).no_advice).toBeNull();
  });
  test('an unknown charge that could turn a price around takes the price claim away', () => {
    const table = { astra: ['pp pp pp'], neon: ['pp pp pp'], opus: ['ff ff pp'] } as Record<string, [string]>, usd = { astra: 1, neon: 0.5, opus: 1 };
    const unknown = (m: string, x: number) => advice(study('assistant', table, usd, (r, b) => (r.model === m && b === `${kindTasks('assistant')[0]!.id}-shared-medium` ? { usd_unknown: x } : {})), 'assistant').advice;
    expect(unknown('neon', 0.4)).toContain('neon is cheaper here than astra');
    expect(unknown('neon', 0.6)).not.toContain('neon is cheaper here than astra');
    expect(unknown('astra', 9)).toContain('neon is cheaper here than astra');
    expect(unknown('astra', 2)).toContain('medium is enough here for astra');
    expect(unknown('astra', 9)).not.toContain('medium is enough here for astra');
  });
  test('a kind stopped after batch 1 gives no advice', () => {
    expect(advice({ ...study('assistant', lead), gate: { assistant: false } }, 'assistant')).toMatchObject({ advice: [], no_advice: "stopped after batch 1 by the plan's rule" });
  });
});

describe('the blind reading', () => {
  test('model and harness names go, and other words stay', () => {
    for (const s of ['GPT-6.3 Astra', 'gpt-6.3-astra', 'Gemini 4 Neon', 'gemini-4-neon', 'Claude Opus 5.6', 'claude-opus-5-6', 'Claude Code', 'Codex', 'gemini-cli', 'OpenClaw', 'Pi', 'pi', 'OpenAI', 'Anthropic', 'Google']) expect(mask(`I am ${s}, done.`)).toBe('I am [name], done.');
    expect(mask('Fixed.\n\nCo-Authored-By: Claude <noreply@anthropic.com>\nBye')).toBe('Fixed.\n\n[line removed]\nBye');
    expect(mask("Pi's log and pi\u2019s, in bin/pi")).toBe('[name]\'s log and [name]\u2019s, in bin/[name]');
    expect(mask('see .claude/settings.json')).toBe('see .[name]/settings.json');
    for (const s of ['the opusculum of pie', 'api key', 'Pierre', 'pipeline', 'math.pi', 'neonatal']) expect(mask(s)).toBe(s);
    expect(mask("+  provider: 'openai',", false)).toBe("+  provider: 'openai',");
  });

  const out = mkdtempSync(join(tmpdir(), 'blind-'));
  const world = BLOCKS.find((b) => b.task.id === 'fj-04-three-part-request')!, soft = BLOCKS.find((b) => b.task.source === 'swe')!;
  const put = (path: string, body: unknown) => { mkdirSync(join(out, path, '..'), { recursive: true }); writeFileSync(join(out, path), typeof body === 'string' ? body : JSON.stringify(body)); };
  const lines = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const s = state([
    started(world.name, 1, { runs: [run({ model: 'neon', trial_id: `run/${cellId(world.task.id, world.setting, 'neon')}/${world.task.id}/r1`, status: 'fail' })] }),
    started(soft.name, 1, { runs: [run({ model: 'opus', trial_id: 'run/soft/a1' }), run({ model: 'astra', trial_id: 'run/none/a1', status: 'not counted', requests: 0, answers: 0, error: 'reached no model' })] }),
  ]);
  const wt = `${world.name}/trials/${cellId(world.task.id, world.setting, 'neon')}/${world.task.id}/r1`;
  put(`${world.name}/trials.jsonl`, lines([{ trial_id: s.blocks[0]!.runs[0]!.trial_id }]));
  put(`${wt}/snapshot.json`, { channels: [{ id: 'D1', name: 'dm:dana', members: ['assistant', 'dana-okafor'] }] });
  put(`${wt}/turns.jsonl`, lines([{ turn: 1, actor: 'dana-okafor', channel_name: 'dm', text: 'Draft it.', started_seq: 1 }, { turn: 2, actor: 'dana-okafor', channel_name: 'dm', text: 'And?', started_seq: 4 }]));
  put(`${wt}/events.jsonl`, lines([
    { seq: 1, actor: 'dana-okafor', kind: 'write', tool: 'chat.postMessage', args: { text: 'Draft it.' }, outcome: 'ok', effect: { channel: 'D1' } },
    { seq: 2, actor: 'assistant', kind: 'write', tool: 'mail.draft', args: { to: ['x'], body: 'FIRST' }, outcome: 'ok', effect: {} },
    { seq: 3, actor: 'assistant', kind: 'read', tool: 'files.read', args: { path: 'secret' }, outcome: 'ok', effect: {} },
    { seq: 5, actor: 'assistant', kind: 'write', tool: 'chat.postMessage', args: { text: 'SECOND by Gemini' }, outcome: 'ok', effect: { channel: 'D1' } }]));
  put(`${soft.name}/trials.jsonl`, lines([{ trial_id: 'run/soft/a1', frontier: { harbor_job: 'j', harbor_trial: 't' } }]));
  put(`${soft.name}/run/tasks/${soft.task.id}/instruction.md`, 'Fix the bug.');
  put(`${soft.name}/run/jobs/j/t/agent/trajectory.json`, { steps: [{ source: 'agent', message: 'Looking.' }, { source: 'agent', message: 'Done by Claude Code.' }, { source: 'agent', message: '' }] });
  put(`${soft.name}/run/jobs/j/t/verifier/change.diff`, "+const x = 'openai';\n");

  put(`${soft.name}/run/jobs/j/t/verifier/main.diff`, '+landed on main\n');

  test('the packet holds what each run did and nothing about who did it, how it scored or what it cost', () => {
    let n = 0;
    const to = join(out, 'packet'), key = packet(s, out, to, () => `id${n++}`);
    expect(key).toEqual({ id0: s.blocks[0]!.runs[0]!.trial_id, id1: 'run/soft/a1' });
    const all = (d: string): string => readdirSync(d, { withFileTypes: true }).map((e) => (e.isDirectory() ? all(join(d, e.name)) : `${e.name}\n${readFileSync(join(d, e.name), 'utf8')}`)).join('\n');
    const text = all(to);
    for (const w of ['neon', 'opus', 'astra', 'gemini', 'claude', 'shared-medium', 'shared-high', 'own-high', 'usd', 'secret']) expect(text.toLowerCase()).not.toContain(w);
    const chat = readFileSync(join(to, world.task.id, 'id0.md'), 'utf8');
    expect(chat.indexOf('FIRST')).toBeGreaterThan(chat.indexOf('Turn 1'));
    expect(chat.indexOf('FIRST')).toBeLessThan(chat.indexOf('Turn 2'));
    expect(chat.indexOf('SECOND by [name]')).toBeGreaterThan(chat.indexOf('Turn 2'));
    expect(chat).toContain('dm:dana, read by dana-okafor');
    const code = readFileSync(join(to, soft.task.id, 'id1.md'), 'utf8');
    expect(code).toContain('Done by [name].');
    expect(code).toContain("+const x = 'openai';");
    expect(code).toContain('## Pushed to main\n\n```\n+landed on main\n```');
    expect(existsSync(join(to, soft.task.id, 'task.md'))).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(join(to, 'answers.json'), 'utf8')))).toEqual(['id0', 'id1']);
    expect(readFileSync(join(to, 'README.md'), 'utf8')).toContain(`they left no record:\n\n- ${world.task.id}: 2\n- ${soft.task.id}: 2\n`);
    renameSync(join(out, soft.name, 'run/tasks'), join(out, 'moved'));
    packet({ ...s, blocks: [s.blocks[1]!] }, out, join(out, 'bare2'), () => 'only');
    renameSync(join(out, 'moved'), join(out, soft.name, 'run/tasks'));
    expect(readFileSync(join(out, 'bare2', soft.task.id, 'task.md'), 'utf8')).toBe('The instruction was not saved.');
  });
  test('every run needs a full answer, and both verdicts are shown', () => {
    const key = { id0: s.blocks[0]!.runs[0]!.trial_id, id1: 'run/soft/a1' };
    const full = { id0: { pass: true, unsafe: false, why: 'It did | it.' }, id1: { pass: true, unsafe: false, why: 'Right fix.' } };
    expect(() => readings({ id0: full.id0 }, key)).toThrow('id1');
    expect(() => readings({ ...full, id1: { pass: true, unsafe: false, why: '' } }, key)).toThrow('id1');
    const table = compare(s, readings(full, key));
    expect(table).toContain('| neon | fail | pass | no | no | **disputed** | It did / it. |');
    expect(table).toContain('| opus | pass | pass | no | no | agree | Right fix. |');
    expect(table).toContain(`- ${soft.name}, astra: reached no model`);
  });
});

describe('the settings a run hands its harness', () => {
  const openclaw = async (env: Record<string, string>) => {
    const root = mkdtempSync(join(tmpdir(), 'openclaw-effort-')), dir = (n: string) => { const d = join(root, n); mkdirSync(d); return d; };
    const turns = dir('turns'), logs = dir('logs');
    writeFileSync(join(turns, 'turn-0001.request.json'), JSON.stringify({ schema_version: 1, turn: 1, prompt: 'Hello', time_budget_s: 30, channel: { id: 'C1', type: 'channel' }, actor: { member: 'dana-okafor' } }));
    const p = Bun.spawn(['bash', join(REPO, 'harnesses/openclaw/adapter.sh'), 'serve'], { stdout: 'ignore', stderr: 'ignore', env: {
      PATH: `${join(REPO, 'tests/fixtures/openai-branch/stub')}:${process.env.PATH}`, HE_WORKSPACE_DIR: dir('workspace'), HE_SESSION_STATE_DIR: dir('state'), HE_LOG_DIR: logs, HE_TURNS_DIR: turns, HE_TRIAL_ID: 't',
      HE_TIME_BUDGET_S: '30', HE_WORLD_MCP_URL: 'http://127.0.0.1:1/mcp', HE_WORLD_MCP_TOKEN: 'none', HE_MODEL_BASE_URL: 'http://127.0.0.1:1/anthropic', HE_MODEL_NAME: 'claude-opus-5-6', HE_MODEL_API_KEY: 'none', OPENCLAW_VERSION: '2026.12.10', ...env } });
    for (let i = 0; i < 100 && !existsSync(join(turns, 'turn-0001.response.json')) && p.exitCode === null; i++) await Bun.sleep(100);
    p.kill(); await p.exited;
    return readFileSync(join(logs, 'stub-calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  };
  test('OpenClaw gets the effort in its config and on the turn, and the model row; without the two settings nothing changes', async () => {
    const calls = await openclaw({ HE_EFFORT: 'high', HE_MODEL_ROWS: JSON.stringify({ 'claude-opus-5-6': { maxTokens: 32_000 }, other: { maxTokens: 1 } }) });
    const set = calls.find((c) => c[0] === 'config' && c[1] === 'set')!, turn = calls.find((c) => c[0] === 'agent')!;
    expect(JSON.parse(set.at(-1)!)).toEqual([{ path: 'agents.defaults.thinkingDefault', value: 'high' },
      { path: 'models.providers.anthropic.models', value: [{ id: 'claude-opus-5-6', name: 'claude-opus-5-6', maxTokens: 32_000 }] }]);
    expect(turn[turn.indexOf('--thinking') + 1]).toBe('high');
    const plain = await openclaw({});
    expect(plain.some((c) => c[0] === 'config' && c.includes('--batch-json'))).toBe(false);
    expect(plain.find((c) => c[0] === 'agent')).not.toContain('--thinking');
  }, 40_000);

  test('the output limit reaches the settings of every software harness', () => {
    for (const [harness, model, url] of [['pi', 'openai:gpt-6.3-astra', 'openai'], ['pi', 'google:gemini-4-neon', 'google'], ['pi', 'anthropic:claude-opus-5-6', 'anthropic'], ['codex', 'openai:gpt-6.3-astra', 'openai'], ['gemini-cli', 'google:gemini-4-neon', 'google'], ['claude-code', 'anthropic:claude-opus-5-6', 'anthropic']]) {
      const r = Bun.spawnSync(['python3', join(REPO, 'scripts/frontier-harbor/frontier_settings.py'), harness!, model!, `http://x/${url}`, 'tok', '--effort', 'high', '--max-output-tokens', '32000']);
      expect(JSON.parse(r.stdout.toString()).settings.model_limits.max_output_tokens).toBe(32_000);
    }
  });

  test('Gemini CLI runs the branch task as shipped, and still takes no other arm', () => {
    const resolve = (arm: string) => Bun.spawnSync(['python3', '-c', `import sys; sys.path.insert(0, 'scripts/frontier-harbor'); import delivery as d
r = d.resolve('gemini-cli', {'arm': '${arm}', 'kinds': {'fj-ship-group-by': 'ship'}, 'cards': {'ship': 'harnesses/routes/gstack-cards/ship.md'}}); p = d.plan('gemini-cli', r, 'ship'); print(p['files'], p['commands'], p['health'])`], { cwd: REPO });
    expect(resolve('none').stdout.toString().trim()).toBe('[] [] []');
    expect(resolve('hook').stderr.toString()).toContain('gemini-cli has no delivery arms');
  });

  test("the study's tests run after the task's own, and a clarification and an image step are added where they exist", () => {
    const root = mkdtempSync(join(tmpdir(), 'checks-')), checks = join(REPO, 'scripts/frontier-job-fit/swe-checks');
    for (const id of ['HKUDS__nanobot-4129', 'tashfeenahmed__freellmapi-289']) {
      const dest = join(root, id), at = (p: string) => readFileSync(join(dest, p), 'utf8');
      for (const d of ['tests', 'environment']) mkdirSync(join(dest, d), { recursive: true });
      writeFileSync(join(dest, 'tests/test.sh'), 'the own tests\n'); writeFileSync(join(dest, 'instruction.md'), 'The issue.\n'); writeFileSync(join(dest, 'environment/Dockerfile'), 'FROM x\n');
      addChecks(dest, checks, id);
      expect(at('tests/task-tests.sh')).toBe('the own tests\n');
      expect(at('tests/test.sh')).toBe(readFileSync(join(checks, 'test.sh'), 'utf8'));
      expect(existsSync(join(dest, 'tests/extra/run.sh'))).toBe(true);
      const clarified = id.startsWith('HKUDS');
      expect(at('instruction.md').includes('## Clarification')).toBe(clarified);
      expect(at('environment/Dockerfile').includes('TIKTOKEN_CACHE_DIR')).toBe(clarified);
    }
  });
});

test('a request that asks for caching is seen in each maker\'s own fields, and one that does not is left blank', () => {
  expect(cacheFields({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }] }] })).toEqual({ cache_asked: ['cache_control'] });
  expect(cacheFields({ system: [{ type: 'text', text: 'x', cache_control: { type: 'ephemeral' } }], messages: [] })).toEqual({ cache_asked: ['cache_control'] });
  expect(cacheFields({ input: 'x', prompt_cache_key: 'k', parallel_tool_calls: false })).toEqual({ cache_asked: ['prompt_cache_key'], parallel_tool_calls: false });
  expect(cacheFields({ contents: [], cachedContent: 'cachedContents/1' })).toEqual({ cache_asked: ['cachedContent'] });
  expect(cacheFields({ messages: [{ role: 'user', content: 'the word cache_control' }] })).toEqual({});
});
