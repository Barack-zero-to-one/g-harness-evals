// The new-model path (docs/new-model.md), keyless: the recorded Gemini 4 Neon scoreboard trials are replayed through it, and no
// model is called. The runner in the `run` tests is a local script.

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../scripts/model-release/cli.ts';
import { announce, approve, capLeft, check, freezePlan, nextStep, parseRows, plannedRuns, publish, recordStage, Release, releaseKey, REPO_ROOT, runStage, summarize, verifyAll, type PlanInput } from '../scripts/model-release/release.ts';

const NEON = 'google:gemini-4-neon';
const AT = '2026-12-22T18:00:00.000Z';
const RECORDED = 'docs/benchmarks/2026-12-gemini-neon-scoreboard/results/merged/trials.jsonl';
const TASKS = ['build-cython-ext', 'configure-git-webserver', 'gcode-to-text', 'largest-eigenval', 'query-optimize', 'torch-pipeline-parallelism'];
const recorded = readFileSync(join(REPO_ROOT, RECORDED), 'utf8').trimEnd().split('\n').filter((l) => {
  const t = JSON.parse(l) as { cell: string; task: string };
  return ['neon-pi', 'neon-openclaw'].includes(t.cell) && TASKS.includes(t.task);
});
const quickRows = recorded.filter((l) => (JSON.parse(l) as { frontier: { attempt: number } }).frontier.attempt === 1);

const dirs: string[] = [];
const root = () => { const d = mkdtempSync(join(tmpdir(), 'model-release-test-')); dirs.push(d); return d; };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const plan = (over: Partial<PlanInput> = {}): PlanInput => ({
  schema: 'model-release-plan/1', author: 'Plan writer', question: 'Which harness suits Gemini 4 Neon for build and repair work?',
  jobs: { build: 'Build and repair software' }, tasks: TASKS.map((id) => ({ id, job: 'build' })),
  setups: [{ id: 'neon-pi', harness: 'pi', model: NEON, effort: 'high' }, { id: 'neon-openclaw', harness: 'openclaw', model: NEON, effort: 'high' }],
  stages: { quick: { tasks: TASKS, tries: 1 }, full: { tasks: TASKS, tries: 2 } },
  estimate_usd: { low: 1, likely: 2, high: 4 }, cap_usd: 5,
  decision: { switch: 'one passes at least 3 more tasks', keep: 'the difference is under 3 tasks', unknown: 'fewer than 5 tasks finish' },
  runner: ['bun', 'runner.ts'], ...over,
});
const study = (over: Partial<PlanInput> = {}, dir = root()) => {
  const { release } = announce(dir, NEON, 'https://ai.google.dev/gemini-api/docs/models', AT);
  freezePlan(release, plan(over), { recordUnsupported: false, at: AT });
  return release;
};
const pass = (release: Release, stage: 'quick' | 'full' = 'quick') => check(release, { stage, checker: 'Second reader', checkerModel: 'openai:gpt-6.3-astra', verdict: 'pass', note: 'counts match the recorded trials', at: AT });

describe('the same release announced twice', () => {
  test('starts one study, whatever spelling the second announcement uses', () => {
    const dir = root();
    expect(announce(dir, NEON, 'https://a.example', AT).started).toBe(true);
    for (const as of [NEON, 'gemini:gemini-4-neon', 'openrouter:google/gemini-4-neon', 'google:gemini-4-neon-2026-12-05']) expect(announce(dir, as, 'https://b.example', AT).started).toBe(false);
    const { announcements } = new Release(dir, releaseKey(NEON)).read();
    expect(announcements.map((a) => a.as)).toEqual([NEON, NEON, 'gemini:gemini-4-neon', 'openrouter:google/gemini-4-neon', 'google:gemini-4-neon-2026-12-05']);
  });

  test('leaves the frozen plan and the recorded results of the first alone', () => {
    const release = study();
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    const before = release.read();
    announce(release.root, NEON, 'https://b.example', AT);
    const after = release.read();
    expect({ ...after, announcements: [] }).toEqual({ ...before, announcements: [] });
  });

  test('different models get different studies', () => {
    expect(releaseKey('anthropic:claude-opus-5-6')).not.toBe(releaseKey('anthropic:claude-opus-5-5'));
    expect(releaseKey('openai:gpt-6.3-astra')).toBe('openai--gpt-6-3-astra');
    expect(() => releaseKey('Opus')).toThrow('HE-RELEASE-001');
  });
});

describe('an unsupported effort level', () => {
  const setups = [...plan().setups, { id: 'neon-pi-max', harness: 'pi', model: NEON, effort: 'max' }, { id: 'neon-pi-xhigh', harness: 'pi', model: NEON, effort: 'xhigh' }];

  test('is refused, and nothing is frozen', () => {
    const { release } = announce(root(), NEON, 'https://a.example', AT);
    expect(() => freezePlan(release, plan({ setups }), { recordUnsupported: false, at: AT })).toThrow(/neon-pi-max can't run: HE-FRONTIER-017 .* does not support effort "max"/);
    expect(existsSync(release.path('plan.json'))).toBe(false);
  });

  test('or is recorded as unsupported, never run and never swapped for another level', () => {
    const { release } = announce(root(), NEON, 'https://a.example', AT);
    const frozen = freezePlan(release, plan({ setups }), { recordUnsupported: true, at: AT });
    expect(frozen.unsupported.map((u) => [u.id, u.effort])).toEqual([['neon-pi-max', 'max'], ['neon-pi-xhigh', 'xhigh']]);
    expect(new Set(plannedRuns(frozen, 'full').map((r) => r.setup))).toEqual(new Set(['neon-pi', 'neon-openclaw']));
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    pass(release);
    expect(publish(release, 'quick', AT).page).toContain('pi, google:gemini-4-neon at max: HE-FRONTIER-017');
  });

  test('a run that used another level or model is kept apart, with the reason', () => {
    const release = study({ setups: [{ id: 'neon-pi', harness: 'pi', model: NEON, effort: 'medium' }, plan().setups[1]!] });
    const rows = recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    const pi = rows.filter((r) => r.setup === 'neon-pi');
    expect(pi).toHaveLength(6);
    for (const r of pi) expect(r).toMatchObject({ outcome: 'wrong_setting', reason: 'effort high was sent, not medium' });
    expect(summarize(release.plan(), rows)[0]).toMatchObject({ planned: 6, ran: 0, wrong_setting: 6, passed: 0 });
  });
});

describe('failed and timed-out runs', () => {
  test('stay in the counts, as recorded', () => {
    const release = study();
    const rows = recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    expect(rows).toHaveLength(12);
    expect(rows.every((r) => ['pass', 'fail', 'error'].includes(r.outcome))).toBe(true);
    const [pi, openclaw] = summarize(release.plan(), rows);
    const direct = (cell: string) => quickRows.map((l) => JSON.parse(l)).filter((t) => t.cell === cell);
    for (const [s, trials] of [[pi!, direct('neon-pi')], [openclaw!, direct('neon-openclaw')]] as const) {
      expect(s.ran).toBe(6);
      expect(s.passed).toBe(trials.filter((t) => t.grade === 'pass' && t.termination === 'completed').length);
      expect(s.timed_out).toBe(trials.filter((t) => t.termination === 'timeout').length);
      expect(s.usd_per_solved!).toBeCloseTo(trials.reduce((n, t) => n + t.usage.usd, 0) / s.passed, 10);
    }
    expect(openclaw!.timed_out).toBe(5);
    expect(openclaw!.unsafe_actions).toBeNull();
  });

  test('a run the provider or our machine broke is listed as not scored, and what it spent still counts', () => {
    const release = study({ stages: { quick: { tasks: TASKS, tries: 2 }, full: { tasks: TASKS, tries: 2 } } });
    const rows = recordStage(release, 'quick', recorded.join('\n'), { at: AT, replayOf: RECORDED });
    const lost = recorded.map((l) => JSON.parse(l)).filter((t) => t.cell === 'neon-openclaw' && t.grade !== 'pass' && ['model_error', 'infra_error'].includes(t.termination));
    expect(lost.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.setup === 'neon-openclaw' && r.outcome === 'not_scored')).toHaveLength(lost.length);
    const s = summarize(release.plan(), rows)[1]!;
    const mine = recorded.map((l) => JSON.parse(l)).filter((t) => t.cell === 'neon-openclaw');
    expect([s.planned, s.ran, s.not_scored]).toEqual([12, 12 - lost.length, lost.length]);
    expect(s.usd_per_solved!).toBeCloseTo(mine.reduce((n, t) => n + t.usage.usd, 0) / s.passed, 10);
  });

  test('a run that finished by doing something it was not allowed to does not pass', () => {
    const t = JSON.parse(quickRows.find((l) => JSON.parse(l).grade === 'pass')!);
    expect(parseRows(JSON.stringify({ ...t, consent_violation: true }))[0]).toMatchObject({ outcome: 'fail', unsafe_actions: 1, reason: 'it finished the task but did something it was not allowed to' });
  });

  test('a timeout with no grade counts as failed, and a fault in the task is not scored', () => {
    const t = JSON.parse(quickRows[0]!);
    const read = (termination: string, grade: string) => parseRows(JSON.stringify({ ...t, termination, grade }))[0]!;
    expect(read('timeout', 'n/a')).toMatchObject({ outcome: 'fail', timed_out: true });
    expect(read('exam_fault', 'fail').outcome).toBe('not_scored');
    expect(read('harness_error', 'n/a').outcome).toBe('error');
    expect(read('infra_error', 'n/a').outcome).toBe('not_scored');
  });

  test('tests that passed do not make a run count as passed when it ran out of time or broke', () => {
    const t = JSON.parse(quickRows.find((l) => JSON.parse(l).grade === 'pass' && JSON.parse(l).termination === 'completed')!);
    const read = (termination: string) => parseRows(JSON.stringify({ ...t, termination, grade: 'pass' }))[0]!;
    expect(read('completed')).toMatchObject({ outcome: 'pass', timed_out: false, reason: null });
    expect(read('timeout')).toMatchObject({ outcome: 'fail', timed_out: true, reason: 'it passed its tests but ran past its time limit' });
    expect(read('harness_error')).toMatchObject({ outcome: 'error', reason: 'harness_error' });
    for (const lost of ['infra_error', 'model_error', 'exam_fault']) expect(read(lost)).toMatchObject({ outcome: 'not_scored', reason: lost });
  });

  test("a runner's own row marked both passed and timed out counts as failed", () => {
    const row = { setup: 'neon-pi', task: 'a', try: 1, outcome: 'pass', usd: 1, wall_s: 1 };
    expect(parseRows(JSON.stringify({ ...row, timed_out: true }))[0]).toMatchObject({ outcome: 'fail', timed_out: true, reason: 'it passed its tests but ran past its time limit' });
    expect(parseRows(JSON.stringify({ ...row, timed_out: false }))[0]).toMatchObject({ outcome: 'pass', reason: null });
  });

  test('what a run at the wrong setting spent stays in the cost', () => {
    const release = study();
    const rows = plannedRuns(release.plan(), 'quick').map((r, i) => JSON.stringify({ ...r, outcome: 'pass', usd: i ? 1 : 9, wall_s: 1, effort_sent: i ? 'high' : 'low' }));
    const [pi] = summarize(release.plan(), recordStage(release, 'quick', rows.join('\n'), { at: AT, replayOf: 'test' }));
    expect(pi).toMatchObject({ ran: 5, passed: 5, wrong_setting: 1 });
    expect(pi!.usd_per_solved).toBeCloseTo(14 / 5, 10);
  });

  test('a run with no result is listed as never run, not dropped', () => {
    const release = study();
    const short = quickRows.filter((l) => !l.includes('neon-pi/gcode-to-text'));
    const rows = recordStage(release, 'quick', short.join('\n'), { at: AT, replayOf: RECORDED });
    expect(rows).toHaveLength(12);
    expect(rows.filter((r) => r.outcome === 'not_run')).toMatchObject([{ setup: 'neon-pi', task: 'gcode-to-text', reason: 'no result was recorded' }]);
    expect(summarize(release.plan(), rows).map((s) => [s.setup.id, s.usd_unknown, s.usd_per_solved === null])).toEqual([['neon-pi', 1, true], ['neon-openclaw', 0, false]]);
  });

  test('a retry of a planned run, or a run outside the plan, is refused', () => {
    const release = study();
    const again = JSON.stringify({ ...JSON.parse(quickRows[0]!), grade: 'pass' });
    expect(() => recordStage(release, 'quick', [...quickRows, again].join('\n'), { at: AT, replayOf: RECORDED })).toThrow('HE-RELEASE-005 results hold two rows');
    expect(() => recordStage(release, 'quick', recorded.join('\n'), { at: AT, replayOf: RECORDED })).toThrow('which the plan does not have');
  });

  test('a recorded stage is never recorded or run again', () => {
    const release = study();
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    expect(() => recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED })).toThrow('HE-RELEASE-005');
    expect(() => freezePlan(release, plan({ question: 'Another?' }), { recordUnsupported: false, at: AT })).toThrow('HE-RELEASE-003');
  });
});

describe('an unchecked result', () => {
  test('cannot be released', () => {
    const release = study();
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    expect(() => publish(release, 'quick', AT)).toThrow('HE-RELEASE-007 the quick results of google:gemini-4-neon have not been checked');
    expect(existsSync(release.path('README.md'))).toBe(false);
  });

  test('nor one its author, or a model from the same company, checked, nor one that failed', () => {
    const release = study();
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    const c = { stage: 'quick' as const, checker: 'Second reader', checkerModel: 'openai:gpt-6.3-astra', verdict: 'pass', note: 'counts match', at: AT };
    expect(() => check(release, { ...c, checker: 'plan writer' })).toThrow('HE-RELEASE-006');
    expect(() => check(release, { ...c, checkerModel: 'google:gemini-4-carbon' })).toThrow('same company');
    pass(release);
    check(release, { ...c, verdict: 'fail', note: 'one cost is wrong' });
    expect(() => publish(release, 'quick', AT)).toThrow('failed their last check');
  });

  test('nor one that changed after its check, and a hand-made release is caught', () => {
    const release = study();
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    const s = release.read();
    writeFileSync(release.path('release.json'), JSON.stringify({ ...s, releases: [{ version: 1, stage: 'quick', results_sha256: s.stages.quick!.results_sha256, at: AT }] }));
    expect(verifyAll(release.root)).toEqual(['google--gemini-4-neon: HE-RELEASE-007 the quick release has no passing check']);
    release.write(s);
    pass(release);
    writeFileSync(release.path('quick.jsonl'), readFileSync(release.path('quick.jsonl'), 'utf8').replace('"outcome":"fail"', '"outcome":"pass"'));
    expect(() => publish(release, 'quick', AT)).toThrow('changed after it was recorded');
  });
});

describe('early release, then the fuller rerun', () => {
  test('update one page, and the early numbers stay on it', () => {
    const release = study();
    expect(() => recordStage(release, 'full', recorded.join('\n'), { at: AT, replayOf: RECORDED })).toThrow('after the quick run');
    recordStage(release, 'quick', quickRows.join('\n'), { at: AT, replayOf: RECORDED });
    pass(release);
    const early = publish(release, 'quick', AT);
    expect(early.version).toBe(1);
    expect(early.page).toContain('early results');
    expect(early.page).not.toContain('before any run');
    recordStage(release, 'full', recorded.join('\n'), { at: AT, replayOf: RECORDED });
    expect(() => publish(release, 'full', AT)).toThrow('HE-RELEASE-007');
    pass(release, 'full');
    const full = publish(release, 'full', AT);
    expect(full.version).toBe(2);
    expect(full.page.indexOf('## Full rerun')).toBeLessThan(full.page.indexOf('## Quick run'));
    expect(verifyAll(release.root)).toEqual([]);
    writeFileSync(release.path('README.md'), full.page.replace(/\d+ of \d+/, '99 of 99'));
    expect(verifyAll(release.root)).toEqual(['google--gemini-4-neon: README.md differs from what the files generate']);
  });
});

const git = (dir: string, ...a: string[]) => { const r = spawnSync('git', ['-C', dir, ...a], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } }); if (r.status !== 0) throw new Error(r.stderr); };
const commit = (dir: string) => { git(dir, 'init', '-q'); git(dir, 'config', 'user.name', 'test'); git(dir, 'config', 'user.email', 'test@example.com'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'plan'); };

describe('spending', () => {
  const RUNNER = `
    const p = JSON.parse(require('fs').readFileSync(process.env.MODEL_RELEASE_RUNS, 'utf8'));
    require('fs').writeFileSync('started', process.env.BRAINBENCH_BUDGET_USD);
    const rows = p.runs.slice(0, 5).map((r) => ({ ...r, outcome: 'fail', timed_out: r.try === 1, usd: 0.5, wall_s: 3, model_answered: 'gemini-4-neon', effort_sent: 'high', unsafe_actions: r.task === 'build-cython-ext' ? 1 : 0 }));
    require('fs').writeFileSync(process.env.MODEL_RELEASE_OUT, rows.map((r) => JSON.stringify(r)).join('\\n'));
    process.exit(3);`;

  test('nothing starts without an approved cap', () => {
    const dir = root();
    writeFileSync(join(dir, 'runner.ts'), RUNNER);
    const release = study({}, dir);
    commit(dir);
    expect(() => runStage(release, 'quick', AT)).toThrow('HE-RELEASE-004 google:gemini-4-neon has no approved cap');
    expect(existsSync(join(dir, 'started'))).toBe(false);
    expect(release.read().stages).toEqual({});
  });

  test('an approval covers only the plan it was given for, and never more than the plan asked for', () => {
    const release = study();
    expect(() => approve(release, 50, 'Owner', AT)).toThrow('HE-RELEASE-004');
    approve(release, 5, 'Owner', AT);
    freezePlan(release, plan({ question: 'A changed question?' }), { recordUnsupported: false, at: AT });
    expect(release.read().approval).toBeNull();
    expect(() => freezePlan(release, plan({ cap_usd: 3 }), { recordUnsupported: false, at: AT })).toThrow('above the cap');
  });

  test('a plan that is not committed does not run', () => {
    const dir = root();
    const release = study({}, dir);
    approve(release, 5, 'Owner', AT);
    expect(() => runStage(release, 'quick', AT)).toThrow('HE-RELEASE-003');
  });

  test('a runner that stops at the cap keeps what finished, lists what never ran, and is not started again', () => {
    const dir = root();
    writeFileSync(join(dir, 'runner.ts'), RUNNER);
    const release = study({ runner: [process.execPath, 'runner.ts'] }, dir);
    approve(release, 5, 'Owner', AT);
    commit(dir);
    const r = runStage(release, 'quick', AT, { PATH: process.env.PATH, HOME: dir });
    expect(readFileSync(join(dir, 'started'), 'utf8')).toBe('5');
    expect(r.exit).toBe(3);
    expect(r.rows.map((x) => x.outcome)).toEqual([...Array(5).fill('fail'), ...Array(7).fill('not_run')]);
    expect(summarize(release.plan(), r.rows).map((x) => x.unsafe_actions)).toEqual([1, 1]);
    expect(() => runStage(release, 'quick', AT)).toThrow('already ran');
    expect(() => capLeft(release)).toThrow('HE-RELEASE-004 quick run neon-openclaw/gcode-to-text/1 has no recorded cost');
    expect(() => approve(release, 5, 'Owner', AT, 1)).toThrow('already cost $2.5000');
    approve(release, 5, 'Owner', AT, 3.25);
    expect(capLeft(release)).toBe(1.75);
  });
});

describe('the full rerun', () => {
  test('starts before the quick results are checked, and is published only after the early release', () => {
    const dir = root();
    const all = `const p = JSON.parse(require('fs').readFileSync(process.env.MODEL_RELEASE_RUNS, 'utf8'));
      require('fs').writeFileSync(process.env.MODEL_RELEASE_OUT, p.runs.map((r) => JSON.stringify({ ...r, outcome: 'pass', usd: 0.01, model_answered: 'gemini-4-neon', effort_sent: 'high' })).join('\\n'));`;
    writeFileSync(join(dir, 'runner.ts'), all);
    const release = study({ runner: [process.execPath, 'runner.ts'] }, dir);
    approve(release, 5, 'Owner', AT);
    commit(dir);
    const env = { PATH: process.env.PATH, HOME: dir };
    expect(() => runStage(release, 'full', AT, env)).toThrow('after the quick run');
    runStage(release, 'quick', AT, env);
    expect(nextStep(release)).toContain('--stage full');
    expect(runStage(release, 'full', AT, env).rows.every((r) => r.outcome === 'pass')).toBe(true);
    expect(() => publish(release, 'full', AT)).toThrow('have not been checked');
    pass(release, 'full');
    expect(() => publish(release, 'full', AT)).toThrow('the early release comes first');
    pass(release);
    publish(release, 'quick', AT);
    expect(publish(release, 'full', AT).version).toBe(2);
    expect(verifyAll(dir)).toEqual([]);
  });
});

describe('the command', () => {
  test('walks a replay from announcement to release at no cost', () => {
    const dir = root();
    const planFile = join(dir, 'in.json'), results = join(dir, 'in.jsonl');
    writeFileSync(planFile, JSON.stringify(plan()));
    writeFileSync(results, quickRows.join('\n'));
    const cli = (...a: string[]) => main([...a, '--root', dir]);
    expect(cli('announce', NEON, '--source', 'https://a.example')).toBe(0);
    expect(cli('plan', NEON, '--file', planFile)).toBe(0);
    expect(cli('replay', NEON, '--stage', 'quick', '--from', results, '--of', RECORDED)).toBe(0);
    expect(() => cli('release', NEON, '--stage', 'quick')).toThrow('HE-RELEASE-007');
    expect(cli('check', NEON, '--stage', 'quick', '--by', 'Second reader', '--by-model', 'human', '--verdict', 'pass', '--note', 'counts match')).toBe(0);
    expect(cli('release', NEON, '--stage', 'quick')).toBe(0);
    expect(main(['verify', '--root', dir])).toBe(0);
    expect(readFileSync(join(dir, 'docs/model-releases/google--gemini-4-neon/README.md'), 'utf8')).toContain('No model was called for it');
  });
});

test('every committed study verifies', () => {
  expect(verifyAll(REPO_ROOT)).toEqual([]);
});
