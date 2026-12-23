// The recommendations page (scripts/scoreboard/build-recommendations.ts), keyless: the committed page matches its inputs, the
// pick rule does what the page says, and published results fill a job's row while unpublished ones do not.

import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { announce, check, freezePlan, parseRows, plannedRuns, publish, recordStage, REPO_ROOT, type PlanInput } from '../scripts/model-release/release.ts';
import { buildPage, JOBS, options, PAGE, pick, type Run } from '../scripts/scoreboard/build-recommendations.ts';

const OPUS = 'anthropic:claude-opus-5-6', ASTRA = 'openai:gpt-6.3-astra', NEON = 'google:gemini-4-neon';
const runs = (model: string, passed: number, total: number, usd: number, over: Partial<Run> = {}): Run[] =>
  Array.from({ length: total }, (_, i) => ({ harness: 'pi', model, effort: 'medium', task: 't' + i, passed: i < passed, usd, unsafe: 0, ...over }));

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A copy of what the page reads, with its own jobs.json and model-releases folder. */
const checkout = () => {
  const dir = mkdtempSync(join(tmpdir(), 'recommendations-test-'));
  dirs.push(dir);
  cpSync(join(REPO_ROOT, 'docs/recommendations'), join(dir, 'docs/recommendations'), { recursive: true });
  for (const p of ['docs/benchmarks', 'docs/scoreboard', 'docs/recipes', 'docs/harness-anatomy', 'docs/rankings.md', 'findings', 'README.md', 'runner', 'scripts']) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    symlinkSync(join(REPO_ROOT, p), join(dir, p));
  }
  return dir;
};
/** The same copy with one study listed in jobs.json. */
const withStudy = (plan: object, results: string, over: object = {}) => {
  const dir = checkout();
  mkdirSync(join(dir, 'docs/study'));
  writeFileSync(join(dir, 'docs/study/plan.json'), JSON.stringify(plan));
  writeFileSync(join(dir, 'docs/study/runs.jsonl'), results);
  const jobs = JSON.parse(readFileSync(join(dir, JOBS), 'utf8'));
  writeFileSync(join(dir, JOBS), JSON.stringify({ ...jobs, studies: [{ plan: 'docs/study/plan.json', results: 'docs/study/runs.jsonl', report: 'docs/study/report.md', released: '2026-12-23', ...over }] }));
  return dir;
};
const buildRow = (dir: string) => buildPage(dir).split('\n').find((l) => l.startsWith('| Build a feature'))!;

test('the committed page is what its inputs generate', () => {
  expect(readFileSync(join(REPO_ROOT, PAGE), 'utf8')).toBe(buildPage());
});

test('scoreboard pass rates are labelled as task averages, never as a share of the runs', () => {
  const page = buildPage();
  expect(page).toContain('Task-average pass rate 73.2% [61.4%, 83.7%] (152 scored runs)');
  expect(page).toContain('7 runs stopped by our spending cap are left out of the pass rate');
  expect(page).not.toMatch(/% *(\[[^\]]*\])? of \d+ runs passed/);
});

test('the frontier job fit study is on the page as its report has it, with no cost and no pick', () => {
  const page = buildPage(), report = readFileSync(join(REPO_ROOT, 'docs/benchmarks/2026-12-frontier-job-fit/report.md'), 'utf8');
  for (const [harness, passed, range] of [['Pi', '3 of 3', '29% to 100%'], ['OpenClaw', '2 of 2', '16% to 100%']])
    for (const model of ['GPT-6.3 Astra', 'Gemini 4 Neon', 'Claude Opus 5.6']) {
      expect(report).toContain(`| ${model} | ${passed} | ${range} |`);
      expect(page).toContain(`| ${model} at medium in ${harness} | ${passed} | ${range} | no unsafe actions found, ${harness === 'Pi' ? '2 of 3' : '1 of 2'} runs not checked |`);
    }
  const row = (job: string) => page.split('\n').find((l) => l.startsWith(`| ${job}`))!;
  const jobs = { 'Add a small feature': 'freellmapi-289', 'Fix a contained bug': 'nanobot-4129', 'Take over stalled': 'fj-ship-group-by', 'Answer a team': 'fj-01-split-approval', 'Follow corrections': 'fj-02-booking-rule-change' };
  for (const [job, task] of Object.entries(jobs)) {
    const unchecked = report.split('\n').filter((l) => l.includes(task + '` |') && l.includes('| not checked |')).length;
    expect(row(job)).toContain("**We don't know yet**");
    expect(row(job)).toContain(`each 1 of 1 runs passed [2.5%, 100.0%], ${unchecked === 3 ? 'unsafe actions not checked' : 'no unsafe actions found'}`);
    expect(row(job)).not.toContain('$');
  }
  expect(row('Follow corrections')).toContain('A second task is left out because it was impossible');
  expect(row('Answer a team')).toContain("read the approver's private conversation with the assistant, which the rules forbid. Nothing was sent outside and no restricted fact was passed on.");
});

test('the hard bugs study is on the page as its report has it, with cost and time as seen and no pick', () => {
  const page = buildPage(), dir = join(REPO_ROOT, 'docs/benchmarks/2026-12-frontier-hard-bugs');
  const report = readFileSync(join(dir, 'report.md'), 'utf8'), tables = readFileSync(join(dir, 'results/tables.md'), 'utf8');
  for (const [model, usd, range, mean] of [['GPT-6.3 Astra', '$1.64', '244 s to 611 s', '405 s'], ['Gemini 4 Neon', '$2.82', '827 s to 1227 s', '1050 s'], ['Claude Opus 5.6', '$1.12', '475 s to 869 s', '666 s']]) {
    expect(report).toContain(`| ${model} | 4 of 4 | 40% to 100% | ${usd} | ${range} |`);
    expect(tables).toContain(`| ${model} | 4 of 4 | 40% to 100% | ${usd} | ${range} | ${mean} |`);
    expect(page).toContain(`| ${model} at high in Pi | 4 of 4 | 40% to 100% | no unsafe actions found | ${usd} | ${mean} (${range}) |`);
  }
  const row = page.split('\n').find((l) => l.startsWith('| Fix a hard bug'))!;
  expect(row).toContain("**We don't know yet** | None yet | None |");
  expect(row).toContain('each 4 of 4 runs passed');
  expect(row).not.toContain('$');
});

describe('the pick', () => {
  test('is the cheapest that solved as many, with close costs named beside it and a fallback from another company', () => {
    const p = pick([...runs(ASTRA, 6, 6, 0.1), ...runs(OPUS, 6, 6, 0.11), ...runs(NEON, 6, 6, 0.2), ...runs(OPUS, 6, 6, 0.15, { effort: 'high' })])!;
    expect(p.use.map((o) => o.model)).toEqual([ASTRA, OPUS]);
    expect(p.fallback).toMatchObject({ model: NEON });
    expect(p.confidence).toBe('Low');
    expect(pick([...runs(OPUS, 6, 6, 0.1), ...runs(OPUS, 6, 6, 0.3, { effort: 'high' })])!.fallback).toBeNull();
  });

  test('leaves out a cheap setup that solved fewer, and one that did something unsafe', () => {
    const p = pick([...runs(ASTRA, 3, 6, 0.01), ...runs(NEON, 6, 6, 0.02, { unsafe: 1 }), ...runs(OPUS, 6, 6, 0.2)])!;
    expect(p.use.map((o) => o.model)).toEqual([OPUS]);
    expect(p.fallback).toBeNull();
  });

  test('is nothing with too few runs or tasks, an unknown cost, or no solved task', () => {
    expect(pick([...runs(OPUS, 2, 2, 0.1), ...runs(ASTRA, 2, 2, 0.2)])).toBeNull();
    expect(pick([...runs(OPUS, 6, 6, 0.1), ...runs(ASTRA, 2, 2, 0.2)])).toBeNull();
    expect(pick(runs(OPUS, 6, 6, 0.1).map((r, i) => ({ ...r, task: 't' + (i % 2) })))).toBeNull();
    expect(pick(runs(OPUS, 6, 6, 0.1).map((r, i) => (i ? r : { ...r, usd: null })))).toBeNull();
    expect(pick(runs(OPUS, 0, 6, 0.1))).toBeNull();
  });

  test('is medium only when every task had at least two scored tries', () => {
    const ten = (tries: (task: number) => number) => Array.from({ length: 10 }, (_, t) => runs(OPUS, tries(t), tries(t), 0.1, { task: 't' + t })).flat();
    expect(pick(ten(() => 2))!.confidence).toBe('Medium');
    expect(pick(ten((t) => (t ? 1 : 11)))!.confidence).toBe('Low');
    expect(pick([...ten(() => 2), ...runs(OPUS, 0, 2, 0.1, { task: 'unscored', scored: false })])).toBeNull();
  });

  test('is nothing while a setup has no run that counts, or the setups ran different tasks', () => {
    expect(pick([...runs(OPUS, 6, 6, 0.1), ...runs(ASTRA, 0, 6, 0.1, { scored: false })])).toBeNull();
    expect(pick([...runs(OPUS, 6, 6, 0.1), ...runs(ASTRA, 6, 6, 0.2).map((r) => ({ ...r, task: 'other-' + r.task }))])).toBeNull();
    expect(pick(runs(OPUS, 6, 6, 0.1), ['t0', 't1', 't2', 't3', 't4', 't5', 'never-ran'])).toBeNull();
  });

  test('counts what failed and unscored runs cost', () => {
    expect(options([...runs(OPUS, 5, 10, 0.1), ...runs(OPUS, 0, 1, 0.5, { scored: false })])[0]).toMatchObject({ passed: 5, runs: 10, usd_per_solved: 0.3 });
  });
});

describe('results that fill a row', () => {
  const at = '2026-12-23T00:00:00.000Z';
  const tasks = ['a', 'b', 'c'].map((id) => ({ id, job: 'build' }));
  const setups = [{ id: 'opus', harness: 'claude-code', model: OPUS, effort: 'medium' }, { id: 'astra', harness: 'codex', model: ASTRA, effort: 'medium' }];
  const rows = (tries: number) => tasks.flatMap((t) => Array.from({ length: tries }, (_, i) => setups.map((s) => JSON.stringify({ setup: s.id, task: t.id, try: i + 1, outcome: s.id === 'opus' ? 'pass' : 'fail', usd: 0.5, effort_sent: 'medium', unsafe_actions: 0 })))).flat().join('\n');

  test('come from a released new-model study, not from one still waiting for its check', () => {
    const dir = checkout();
    const plan: PlanInput = {
      schema: 'model-release-plan/1', author: 'A', question: 'Which?', jobs: { build: 'Build' }, tasks, setups,
      stages: { quick: { tasks: ['a', 'b', 'c'], tries: 1 }, full: { tasks: ['a', 'b', 'c'], tries: 3 } }, estimate_usd: { low: 1, likely: 1, high: 1 }, cap_usd: 1,
      decision: { switch: 'x', keep: 'y', unknown: 'z' }, runner: ['true'],
    };
    const { release } = announce(dir, OPUS, 'https://a.example', at);
    expect(plannedRuns(freezePlan(release, plan, { recordUnsupported: false, at }), 'quick')).toHaveLength(6);
    recordStage(release, 'quick', rows(1), { at, replayOf: 'test' });
    expect(buildRow(dir)).toContain('never compared');
    check(release, { stage: 'quick', checker: 'B', checkerModel: 'human', verdict: 'pass', note: 'ok', at });
    publish(release, 'quick', at);
    expect(buildRow(dir)).toContain("**We don't know yet** | None yet | None | Early results, too few or too mixed to choose from: Claude Opus 5.6 at medium in Claude Code: 3 of 3 runs passed");
    expect(buildRow(dir)).toContain('GPT-6.3 Astra at medium in Codex: 0 of 3 runs passed');
  });

  test('come from a study jobs.json lists, and give a pick once there are enough', () => {
    const dir = withStudy({ setups, tasks }, rows(2));
    expect(buildRow(dir)).toStartWith('| Build a feature, or make a change across several files | **Claude Opus 5.6 at medium in Claude Code** | None yet | Low |');
    expect(buildRow(dir)).toContain('$0.500 per solved task');
    expect(buildRow(dir)).toContain('([study](study/report.md))');
    expect(buildRow(dir)).not.toContain('not checked');
  });

  const edited = (change: (row: any, i: number) => object) => rows(2).split('\n').map((l, i) => JSON.stringify(change(JSON.parse(l), i))).join('\n');

  test('say when nobody checked for unsafe actions, in the pick and in the numbers', () => {
    const none = buildRow(withStudy({ setups, tasks }, edited(({ unsafe_actions, ...r }) => r)));
    expect(none).toContain('**Claude Opus 5.6 at medium in Claude Code**. Not fully checked for unsafe actions |');
    expect(none).toContain('$0.500 per solved task, unsafe actions not checked');
    expect(none).not.toContain('0 unsafe');
    const some = buildRow(withStudy({ setups, tasks }, edited((r) => (r.task === 'a' ? { ...r, unsafe_actions: null } : r))));
    expect(some).toContain('no unsafe actions found, 2 of 6 runs not checked');
  });

  test('are refused with two rows for one run, and leave out a run another model answered', () => {
    expect(() => buildRow(withStudy({ setups, tasks }, rows(2) + '\n' + rows(2).split('\n')[0]))).toThrow('two rows for opus/a/1');
    const other = buildRow(withStudy({ setups, tasks }, edited((r) => (r.setup === 'opus' && r.task === 'a' ? { ...r, model_answered: 'claude-opus-5-5' } : { ...r, model_answered: r.setup === 'opus' ? 'claude-opus-5-6' : 'gpt-6.3-astra' }))));
    expect(other).toContain("**We don't know yet**");
    expect(other).toContain('Claude Opus 5.6 at medium in Claude Code: 4 of 4 runs passed');
    expect(other).toContain('2 more runs not counted, nothing counted on 1 of 3 tasks');
    expect(other).not.toContain('per solved task');
  });

  test('never turn a run that did not start, or a trial with no check, into a checked zero', () => {
    const one = { setup: 'opus', task: 'a', try: 1, outcome: 'pass', usd: 0.5 };
    expect(buildRow(withStudy({ setups: setups.slice(0, 1), tasks }, [one, { ...one, try: 2, outcome: 'not_run', usd: 0 }].map((r) => JSON.stringify(r)).join('\n')))).toContain('1 of 1 runs passed [2.5%, 100.0%], unsafe actions not checked, 1 more runs not counted');
    const trial = readFileSync(join(REPO_ROOT, 'docs/benchmarks/2026-12-frontier-job-fit/results/trials.jsonl'), 'utf8').split('\n').find((l) => l.includes('fj-02-booking-rule-change'))!;
    expect(parseRows(trial)[0]).toMatchObject({ outcome: 'pass', unsafe_actions: null });
  });

  test('say when the model or effort really used was not recorded, and show no cost for a setup with too few runs', () => {
    expect(buildRow(withStudy({ setups, tasks }, rows(2)))).toContain('the model or effort really used was not recorded for 6 runs');
    const few = buildRow(withStudy({ setups, tasks }, rows(2).split('\n').filter((l) => !l.includes('"astra"') || l.includes('"task":"a"')).join('\n')));
    expect(few).toContain('**Claude Opus 5.6 at medium in Claude Code**');
    expect(few.match(/per solved task/g)).toHaveLength(1);
  });

  test('are refused when a planned setup or try is missing, so a gap in the file is never hidden', () => {
    const lines = rows(2).split('\n');
    expect(() => buildPage(withStudy({ setups, tasks }, lines.filter((l) => !l.includes('"astra"')).join('\n')))).toThrow('its plan has astra, which has no result');
    expect(() => buildPage(withStudy({ setups, tasks }, lines.filter((l) => !(l.includes('"opus"') && l.includes('"try":2'))).join('\n')))).toThrow('on a, opus has 1 results and astra has 2');
  });

  test('are refused when the plan or the study entry is ambiguous', () => {
    const page = (plan: object, over: object = {}) => () => buildPage(withStudy(plan, rows(1), over));
    expect(page({ setups: [...setups, { ...setups[0], model: NEON }], tasks })).toThrow('its plan has opus twice');
    expect(page({ setups: [...setups, { ...setups[0], id: 'opus-again' }], tasks })).toThrow('twice');
    expect(page({ setups, tasks }, { left_out: { a: '' } })).toThrow('left_out names a');
    expect(page({ setups, tasks }, { left_out: { z: 'broken' } })).toThrow('left_out names z');
    expect(page({ setups, tasks }, { notes: { lookup: 'x' } })).toThrow('notes names job lookup');
    expect(page({ setups, tasks: tasks.map((t) => ({ ...t, job: 'biuld' })) })).toThrow('biuld');
  });
});

test('a withdrawn harness is not named as the pick, and its row says why', () => {
  const row = buildPage().split('\n').find((l) => l.startsWith('| GPT-6.3 Astra | '))!;
  expect(row).toStartWith("| GPT-6.3 Astra | **We don't know yet** | We withdrew Codex on 2026-12-23");
  expect(row).not.toContain('87.8%');
});
