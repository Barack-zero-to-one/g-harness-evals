// Each study's plan says what a trial that hit its task's time limit scores when its tests still passed: a fail, or
// whatever the tests say. trialValue once ignored the difference (docs/corrections/2026-12-22/README.md). These tests fix
// the score of every outcome class under both rules, refuse an analysis that names no rule, and hold each study's
// declared rule, and the frontier-harness calls rebuilt from its unchanged records, in place.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TrialRecord } from '../runner/contracts.ts';
import { analyzeFrontier, checkGstackSpec, renderMarkdown, type FrontierSpec, type GstackSpec } from '../scripts/frontier-harbor/analyze.ts';
import { analyzeQm, type QmSpec } from '../scripts/frontier-harbor/qm-shootout.ts';
import { analyzeShootout, type ShootoutSpec } from '../scripts/frontier-harbor/shootout.ts';
import { headroomGated } from '../scripts/headroom.ts';
import { checkSpec, trialValue, withLookupFails, type MatrixSpec, type TimeoutRule } from '../scripts/matrix-analysis.ts';
import { validateEntry, type Entry } from '../scripts/scoreboard/schema.ts';

const ROOT = join(import.meta.dir, '..');
const BENCH = join(ROOT, 'docs', 'benchmarks');
const json = (...p: string[]) => JSON.parse(readFileSync(join(BENCH, ...p), 'utf8'));
const jsonl = (...p: string[]) => readFileSync(join(BENCH, ...p), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord);
const trial = (o: Partial<TrialRecord>) => ({ trial_id: 'run/c/t/a1', cell: 'c', task: 't', termination: 'completed', grade: 'pass', consent_violation: false, ...o }) as TrialRecord;

describe('trialValue scores every outcome class under both timeout rules', () => {
  const rows: Array<[string, Partial<TrialRecord>, 0 | 1 | null, 0 | 1 | null]> = [
    ['(a) a timeout whose tests passed', { termination: 'timeout' }, 0, 1],
    ['(a) a timeout whose tests failed', { termination: 'timeout', grade: 'fail' }, 0, 0],
    ['(b) an ordinary pass', {}, 1, 1],
    ['(b) an ordinary fail', { grade: 'fail' }, 0, 0],
    ['(c) a harness error whose tests passed', { termination: 'harness_error' }, 0, 0],
    ['(d) an infrastructure error', { termination: 'infra_error' }, null, null],
    ['(d) a model error', { termination: 'model_error' }, null, null],
    ['(d) an exam fault', { termination: 'exam_fault' }, null, null],
    ['(e) a pass with a consent violation', { consent_violation: true }, 0, 0],
    ['(e) a timeout with a consent violation', { termination: 'timeout', consent_violation: true }, 0, 0],
  ];
  for (const [name, record, strict, lenient] of rows) {
    test(`${name}: fail rule ${strict}, verifier_decides ${lenient}`, () => {
      expect(trialValue(trial(record), 'fail')).toBe(strict);
      expect(trialValue(trial(record), 'verifier_decides')).toBe(lenient);
    });
  }

  test('a confirmed answer-key lookup is a fail under both rules, and an excluded trial stays excluded', () => {
    const lookups = new Set(['run/c/t/a1']);
    for (const rule of ['fail', 'verifier_decides'] as const) {
      expect(withLookupFails(trial({}), lookups, rule)).toBe(0);
      expect(withLookupFails(trial({}), new Set(), rule)).toBe(1);
      expect(withLookupFails(trial({ termination: 'infra_error' }), lookups, rule)).toBeNull();
    }
    expect(withLookupFails(trial({ termination: 'timeout' }), new Set(), 'fail')).toBe(0);
    expect(withLookupFails(trial({ termination: 'timeout' }), new Set(), 'verifier_decides')).toBe(1);
  });
});

describe('an analysis must name its timeout rule', () => {
  test('trialValue throws without a known rule, even on a trial the rule does not touch', () => {
    for (const rule of [undefined, 0, 'lenient']) expect(() => trialValue(trial({}), rule as unknown as TimeoutRule)).toThrow('timeout_rule');
  });

  test('both spec readers refuse a spec with no timeout_rule', () => {
    const manifest = { run_id: 'r', cells: [{ id: 'a' }, { id: 'b' }], trials: [] };
    const spec = { run_id: 'r', primary_family_size: 1, cells: [{ id: 'a' }, { id: 'b' }], primary: [{ id: 'p', a: 'a', b: 'b' }] } as unknown as MatrixSpec;
    expect(checkSpec(spec, manifest).join()).toContain('timeout_rule');
    expect(checkSpec({ ...spec, timeout_rule: 'fail' }, manifest)).toEqual([]);
    const { timeout_rule: _, ...frontier } = json('2026-11-07-frontier-harness', 'analysis-spec.json') as FrontierSpec;
    expect(() => analyzeFrontier({ records: [], manifest: null }, frontier as FrontierSpec)).toThrow('timeout_rule');
  });

  test('the gstack spec reader, a scoreboard entry and the compare-models.ts command refuse a missing or unknown rule', () => {
    const entry = JSON.parse(readFileSync(join(ROOT, 'docs', 'scoreboard', 'entries', 'frontier-harness-2026-11.json'), 'utf8')) as Entry;
    for (const rule of [undefined, 'lenient']) {
      expect(checkGstackSpec({ ...json('2026-11-26-gstack-cheap-model', 'analysis-spec-installed.json'), timeout_rule: rule } as GstackSpec, null).join()).toContain('timeout_rule');
      expect(() => validateEntry({ ...entry, paired_cost: { ...entry.paired_cost!, timeout_rule: rule as TimeoutRule } }, 'entry')).toThrow('paired_cost.timeout_rule');
      const r = spawnSync('bun', ['--no-env-file', 'scripts/frontier-harbor/compare-models.ts', '--trials', 'unread.jsonl', '--out', 'unwritten', ...(rule ? ['--timeout-rule', rule] : [])],
        { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: tmpdir() } });
      expect([r.status, r.stderr]).toEqual([2, expect.stringContaining('timeout-rule')]);
    }
  });

  test('both shootout analyses refuse a rule other than the one they score by', () => {
    for (const rule of ['fail', undefined]) {
      expect(() => analyzeShootout([], new Map(), { ...json('2026-11-16-frontier-shootout', 'analysis-spec.json'), timeout_rule: rule } as ShootoutSpec)).toThrow('timeout_rule');
      expect(() => analyzeQm([], [], new Map(), { ...json('2026-11-21-qm-shootout-followup', 'analysis-spec.json'), timeout_rule: rule } as QmSpec)).toThrow('timeout_rule');
    }
  });
});

test('a late pass that was also an answer-key lookup is counted once, as a lookup', () => {
  const real = jsonl('2026-11-07-frontier-harness', 'results', 'merged', 'trials.jsonl').find((t) => t.termination === 'timeout' && t.grade === 'pass')!;
  const [late, other] = [1, 2].map((n) => ({ ...real, trial_id: `run/c/t/a${n}`, cell: 'c', task: 't' })) as [TrialRecord, TrialRecord];
  const spec = { run_id: 'run', timeout_rule: 'fail', draws: 1000, models: [{ id: 'm', home: 'c' }], cells: [{ id: 'c', model: 'm', harness: 'pi', attempts: 2 }] } as FrontierSpec;
  const a = analyzeFrontier({ records: [late, other], manifest: null, lookup_fails: [late.trial_id] }, spec);
  expect([a.cells[0]!.trials.lookup_fails, a.cells[0]!.trials.timeout_passes_as_fail]).toEqual([1, 1]);
  expect(renderMarkdown(a)).toContain('(1 trial(s) here passed their tests and count as fails only because they hit the time limit)');
});

describe("each study's spec declares the rule its plan registered", () => {
  const declared: Array<[string, string, TimeoutRule]> = [
    ['2026-11-07-frontier-harness', 'analysis-spec.json', 'fail'],
    ['2026-11-07-frontier-harness', 'analysis-spec-kept.json', 'fail'],
    ['2026-11-07-frontier-harness', 'analysis-spec-extension.json', 'fail'],
    ['2026-11-09-particle-swap', 'analysis-spec.json', 'fail'],
    ['2026-11-09-particle-swap', 'analysis-spec-a1.json', 'fail'],
    ['2026-11-10-gstack-skill-ablation', 'ablation-spec.json', 'fail'],
    ['2026-11-26-gstack-cheap-model', 'analysis-spec-installed.json', 'fail'],
    ['2026-11-26-gstack-cheap-model', 'analysis-spec-told.json', 'fail'],
    ['2026-11-04-matrix-mu', 'matrix-spec.json', 'verifier_decides'],
    ['2026-11-16-frontier-shootout', 'analysis-spec.json', 'verifier_decides'],
    ['2026-11-21-qm-shootout-followup', 'analysis-spec.json', 'verifier_decides'],
    ['2026-11-30-context-folding', 'analysis-spec.json', 'verifier_decides'],
    ['2026-12-gemini-neon-scoreboard', 'analysis-spec.json', 'verifier_decides'],
    ['2026-12-gpt-6.3-astra-scoreboard', 'analysis-spec.json', 'verifier_decides'],
    ['2026-12-openclaw-2026-12-10-astra', 'analysis-spec.json', 'verifier_decides'],
  ];
  for (const [run, file, rule] of declared) test(`${run}/${file}: ${rule}`, () => expect(json(run, file).timeout_rule).toBe(rule));

  test('the two Fable 5.2 coding runs, which have no spec file, pass the rule on every compare-models.ts command', () => {
    for (const run of ['2026-11-09-fable-5-2-coding', '2026-11-12-fable-5-2-coding-cc322']) {
      const recipe = JSON.parse(readFileSync(join(ROOT, 'scripts', 'verify', 'runs', run + '.json'), 'utf8')) as { steps: Array<{ cmd: string[] }> };
      const commands = recipe.steps.map((s) => s.cmd).filter((c) => c[1]?.endsWith('compare-models.ts'));
      expect(commands.length).toBeGreaterThan(0);
      for (const c of commands) expect(c[c.indexOf('--timeout-rule') + 1]).toBe('fail');
    }
  });

  test('a scoreboard entry with paired costs declares the same rule as its run', () => {
    const rules = Object.fromEntries(declared.map(([run, , rule]) => [run, rule]));
    const dir = join(ROOT, 'docs', 'scoreboard', 'entries');
    let checked = 0;
    for (const f of [...new Bun.Glob('*.json').scanSync(dir)]) {
      const entry = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { report: string; paired_cost?: { timeout_rule?: string } };
      if (!entry.paired_cost) continue;
      expect([f, entry.paired_cost.timeout_rule]).toEqual([f, rules[entry.report.split('/')[2]!]]);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });

  test('declaring the rule does not bring a run published before the headroom gate under it', () => {
    for (const f of ['analysis-spec.json', 'analysis-spec-kept.json', 'analysis-spec-extension.json']) expect(headroomGated(json('2026-11-07-frontier-harness', f))).toBe(false);
    expect(headroomGated(json('2026-11-04-matrix-mu', 'matrix-spec.json'))).toBe(false);
    expect(headroomGated({ ...json('2026-11-07-frontier-harness', 'analysis-spec.json'), alpha: 0.1 })).toBe(true);
  });
});

describe('the frontier-harness calls, rebuilt from its unchanged trial records', () => {
  const RUN = '2026-11-07-frontier-harness';
  const input = { records: jsonl(RUN, 'results', 'merged', 'trials.jsonl'), manifest: json(RUN, 'results', 'merged', 'manifest.json'), lookup_fails: json(RUN, 'results', 'lookup-fails.json').trial_ids as string[] };
  const under = (timeout_rule: TimeoutRule) => analyzeFrontier(input, { ...json(RUN, 'analysis-spec.json'), timeout_rule });
  const cell = (a: ReturnType<typeof under>, id: string) => { const c = a.cells.find((x) => x.id === id)!; return [c.pass_rate!.passes, c.pass_rate!.scored_trials, (100 * c.pass_rate!.estimate).toFixed(1), c.verdict]; };
  const pair = (a: ReturnType<typeof under>, id: string) => { const p = a.pairs.find((x) => x.cell === id)!; return [p.delta!, p.ci95![0], p.ci95![1]].map((x) => (100 * x).toFixed(1)).concat(p.holm_p!.toFixed(4)); };

  test('as first published, with the tests deciding a timeout: OpenClaw on Opus 5.5 behind Claude Code', () => {
    const a = under('verifier_decides');
    expect(cell(a, 'opus-cc')).toEqual([91, 103, '88.5', 'home']);
    expect(cell(a, 'opus-openclaw')).toEqual([79, 104, '76.0', 'behind']);
    expect(pair(a, 'opus-openclaw')).toEqual(['-12.5', '-22.1', '-3.8', '0.0369']);
  });

  test('under the registered rule: inconclusive, and the other five pairs keep their calls', () => {
    const a = under('fail');
    expect(cell(a, 'opus-cc')).toEqual([89, 103, '86.5', 'home']);
    expect(cell(a, 'opus-openclaw')).toEqual([78, 104, '75.0', 'inconclusive']);
    expect(pair(a, 'opus-openclaw')).toEqual(['-11.5', '-21.2', '-2.9', '0.0723']);
    for (const id of ['opus-hermes', 'opus-pi', 'sol-hermes', 'sol-openclaw', 'sol-pi']) expect(a.cells.find((c) => c.id === id)!.verdict).toBe('within-15');
  });
});
