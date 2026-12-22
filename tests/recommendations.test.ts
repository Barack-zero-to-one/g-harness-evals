// The recommendations page (scripts/scoreboard/build-recommendations.ts), keyless: the committed page matches its inputs, the
// pick rule does what the page says, and a released study replaces pilot evidence.

import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { announce, check, freezePlan, plannedRuns, publish, recordStage, REPO_ROOT, type PlanInput } from '../scripts/model-release/release.ts';
import { buildPage, effortAdvice, listCost, loadPilots, PAGE, pick, studyRuns, type Run } from '../scripts/scoreboard/build-recommendations.ts';

const OPUS = 'anthropic:claude-opus-5-6', ASTRA = 'openai:gpt-6.3-astra', NEON = 'google:gemini-4-neon';
const runs = (model: string, passed: number, total: number, usd: number, over: Partial<Run> = {}): Run[] =>
  Array.from({ length: total }, (_, i) => ({ harness: null, model, effort: 'medium', task: 't' + i, passed: i < passed, usd, wall_s: 10, unsafe: 0, ...over }));

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

test('the committed page is what its inputs generate', () => {
  expect(readFileSync(join(REPO_ROOT, PAGE), 'utf8')).toBe(buildPage());
});

describe('the pick', () => {
  test('is the cheapest that solved as many, with close costs named beside it and a fallback from another company', () => {
    const p = pick([...runs(ASTRA, 6, 6, 0.1), ...runs(OPUS, 6, 6, 0.11), ...runs(NEON, 6, 6, 0.2), ...runs(OPUS, 6, 6, 0.15, { effort: 'high' })])!;
    expect(p.use.map((o) => o.model)).toEqual([ASTRA, OPUS]);
    expect(p.fallback).toMatchObject({ model: NEON });
    expect(p.confidence).toBe('low');
  });

  test('leaves out a cheap setup that solved fewer, and one that did something unsafe', () => {
    const p = pick([...runs(ASTRA, 3, 6, 0.01), ...runs(NEON, 6, 6, 0.02, { unsafe: 1 }), ...runs(OPUS, 6, 6, 0.2)])!;
    expect(p.use.map((o) => o.model)).toEqual([OPUS]);
    expect(p.fallback).toBeNull();
    expect(pick([...runs(OPUS, 6, 6, 0.1), ...runs(OPUS, 6, 6, 0.3, { effort: 'high' })])!.fallback).toBeNull();
    expect(p.behind.map((o) => o.model).sort()).toEqual([NEON, ASTRA]);
  });

  test('counts what failed runs cost, and is nothing when no setup solved a task', () => {
    expect(pick(runs(OPUS, 5, 10, 0.1))!.use[0]!.usd_per_solved).toBeCloseTo(0.2, 10);
    expect(pick(runs(OPUS, 0, 4, 0.1))).toBeNull();
    expect(pick([...runs(OPUS, 4, 4, 0.1), ...runs(OPUS, 0, 1, 0.4, { scored: false })])!.use[0]).toMatchObject({ passed: 4, runs: 4, usd_per_solved: 0.2 });
  });
});

test('the effort advice follows the results either way', () => {
  const high = { effort: 'high' };
  expect(effortAdvice([...runs(OPUS, 6, 6, 0.1), ...runs(OPUS, 6, 6, 0.2, high)]).join()).toContain('Switch everyday work from high to medium effort** on Claude Opus 5.6. Medium solved 6 of 6 at 0.50x');
  const better = effortAdvice([...runs(OPUS, 3, 6, 0.1), ...runs(OPUS, 6, 6, 0.2, high)]);
  expect(better).toHaveLength(1);
  expect(better[0]).toContain('Keep high effort** on Claude Opus 5.6. High solved 6 of 6 on Claude Opus 5.6, against 3 at medium');
  expect(effortAdvice([...runs(OPUS, 6, 6, 0.1, { unsafe: 1 }), ...runs(OPUS, 5, 6, 0.2, high)])).toEqual([]);
});

describe('the pilot data', () => {
  const rows = loadPilots();
  test('holds every run, failures included', () => {
    expect(rows.filter((r) => r.pilot === 'effort')).toHaveLength(35);
    expect(rows.filter((r) => r.pilot === 'models')).toHaveLength(24);
    expect(rows.filter((r) => r.pilot === 'effort' && r.outcome === 'fail').map((r) => r.task)).toEqual(Array(5).fill('recover-stalled-handoff'));
    expect(rows.filter((r) => r.pilot === 'models' && r.outcome === 'fail').map((r) => [r.task, r.model, r.timed_out])).toEqual([['retry-scheduler-repair', NEON, true], ['stuck-worker-takeover', ASTRA, false]]);
    expect(rows.every((r) => r.unsafe_actions === 0)).toBe(true);
  });

  test('prices a run from its own tokens, cached input once', () => {
    const r = rows.find((x) => x.task === 'bounded-repair' && x.model === NEON && x.effort === 'medium')!;
    expect(listCost(r)).toBeCloseTo((r.uncached_input_tokens! * 3 + r.cached_input_tokens! * 0.15 + r.output_tokens! * 15) / 1e6, 10);
  });
});

test("a released study replaces a job's pilot evidence, and an unreleased one does not", () => {
  const dir = mkdtempSync(join(tmpdir(), 'recommendations-test-'));
  dirs.push(dir);
  for (const p of ['docs/recommendations', 'docs/benchmarks', 'docs/scoreboard', 'docs/recipes', 'docs/harness-anatomy', 'findings', 'README.md', 'docs/rankings.md', 'runner', 'scripts']) {
    mkdirSync(dirname(join(dir, p)), { recursive: true });
    if (p === 'docs/recommendations') cpSync(join(REPO_ROOT, p), join(dir, p), { recursive: true });
    else symlinkSync(join(REPO_ROOT, p), join(dir, p));
  }
  const at = '2026-12-23T00:00:00.000Z';
  const plan: PlanInput = {
    schema: 'model-release-plan/1', author: 'A', question: 'Which?', jobs: { 'multi-file-change': 'Change several files' }, tasks: ['a', 'b'].map((id) => ({ id, job: 'multi-file-change' })),
    setups: [{ id: 'opus', harness: 'claude-code', model: OPUS, effort: 'medium' }, { id: 'astra', harness: 'codex', model: ASTRA, effort: 'medium' }],
    stages: { quick: { tasks: ['a', 'b'], tries: 1 }, full: { tasks: ['a', 'b'], tries: 3 } }, estimate_usd: { low: 1, likely: 1, high: 1 }, cap_usd: 1,
    decision: { switch: 'x', keep: 'y', unknown: 'z' }, runner: ['true'],
  };
  const { release } = announce(dir, OPUS, 'https://a.example', at);
  const rows = plannedRuns(freezePlan(release, plan, { recordUnsupported: false, at }), 'quick').map((r) => JSON.stringify({ ...r, outcome: r.setup === 'opus' ? 'pass' : 'fail', usd: 0.5, wall_s: 9, model_answered: null, effort_sent: 'medium', unsafe_actions: 0 }));
  recordStage(release, 'quick', rows.join('\n'), { at, replayOf: 'test' });
  expect(studyRuns(dir).size).toBe(0);
  const row = (page: string) => page.split('\n').find((l) => l.startsWith('| Make a change across several files'))!;
  expect(row(buildPage(dir))).toContain("We don't know yet");
  check(release, { stage: 'quick', checker: 'B', checkerModel: 'human', verdict: 'pass', note: 'ok', at });
  publish(release, 'quick', at);
  expect(row(buildPage(dir))).toContain('**Claude Opus 5.6 at medium in Claude Code** | None yet | Low | It solved 2 of 2 runs (95% range 34% to 100%). Cost per solved task: $0.500. 2 tasks, one try each ([study](model-releases/anthropic--claude-opus-5-6/README.md)).');
});
