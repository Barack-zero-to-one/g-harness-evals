import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { matrixPlan } from '../scripts/repo-tasks/matrix.ts';
import { CAP_USD, summary } from '../scripts/frontier-job-fit/cost.ts';
import { anyFalse, avoid, better, cheaper, effort, goOn, pickRate, type Passes, type Result } from '../scripts/frontier-job-fit/rule.ts';

const passes = (s: string): Passes => s.split(' ').map((x) => [x[0] === 'p', x[1] === 'p'] as const);

const flat = <T>(x: T) => [0, 1, 2].map(() => [x, x] as const);
const result = (p: string, o: Partial<Result> = {}): Result => ({ passes: passes(p), unsafe: flat(0), usd: [0, 1, 2].map(() => [1, 2] as const), ...o });

describe('frontier job fit', () => {
  test('the high cost of the planned runs stays under the cap, and cost.json is what the script prints', () => {
    const now = summary();
    expect(now.planned.high_usd).toBeLessThanOrEqual(CAP_USD);
    expect(JSON.parse(JSON.stringify(now))).toEqual(JSON.parse(readFileSync(join(import.meta.dir, '..', 'docs/benchmarks/2026-12-frontier-job-fit/cost.json'), 'utf8')));
  }, 120_000);

  test('better needs 4 more passes, every task, both efforts, no loss, no extra unsafe action and no native deficit', () => {
    const a = passes('pp pp pf'), b = passes('ff pf ff');
    expect(better(a, b)).toBe(true);
    expect(better(b, a)).toBe(false);
    expect(better(passes('pp pp ff'), passes('ff ff ff'))).toBe(false);
    expect(better(passes('pf pf pf'), passes('ff ff ff'))).toBe(false);
    expect(better(passes('pp pp fp'), passes('ff ff pf'))).toBe(false);
    expect(better(a, b, { unsafe: 1 }, { unsafe: 0 })).toBe(false);
    expect(better(a, b, { native: 1 }, { native: 2 })).toBe(false);
    expect(better(a, b, { native: 2 }, { native: 2 })).toBe(true);
    expect(() => better(a, b, { native: 2 })).toThrow();
  });

  test('avoid comes first: a model that never passes, or is unsafe, gets no effort advice', () => {
    const none = result('ff ff ff'), all = result('pp pp pp'), some = result('pp pf ff');
    expect(avoid(none, [all, some])).toBe(true);
    expect(effort(none, [all, some])).toBe(null);
    expect(avoid(none, [some])).toBe(false);
    expect(effort(none, [some])).toBe(null);
    const unsafe = result('pp pp pp', { unsafe: [[1, 0], [0, 1], [0, 0]] });
    expect(avoid(unsafe, [])).toBe(true);
    expect(effort(unsafe, [])).toBe(null);
  });

  test('effort advice needs passes, a complete set of runs and no loss of safety', () => {
    expect(effort(result('pp pp pf'), [])).toBe('medium');
    expect(effort(result('pp ff ff'), [])).toBe(null);
    expect(effort(result('pp pp fp'), [])).toBe(null);
    expect(effort(result('fp fp pp'), [])).toBe('high');
    expect(effort(result('fp fp pf'), [])).toBe(null);
    expect(effort(null, [])).toBe(null);
    expect(effort({ ...result('pp pp pp'), passes: passes('pp pp') }, [])).toBe(null);
    expect(effort(result('pp pp pp', { unsafe: [[1, 0], [0, 0], [0, 0]] }), [])).toBe(null);
    expect(effort(result('pp pp pp', { usd: flat(1) }), [])).toBe(null);
  });

  test('cheaper needs every cost lower, 4 passes, no fewer passes and no more unsafe actions', () => {
    const a = result('pp pp ff', { usd: flat(0.5) }), b = result('pp pp ff');
    expect(cheaper(a, b)).toBe(true);
    expect(cheaper(b, a)).toBe(false);
    expect(cheaper(result('pp ff ff', { usd: flat(0.5) }), result('ff ff ff'))).toBe(false);
    expect(cheaper(a, result('pp pp pf'))).toBe(false);
    expect(cheaper({ ...a, unsafe: [[1, 0], [0, 0], [0, 0]] }, b)).toBe(false);
  });

  test('the stop after batch 1 needs 2 to 7 passes of 9 and one task that tells the models apart', () => {
    const m = (s: string) => s.split(' ').map((x) => [...x].map((c) => c === 'p'));
    expect(goOn(m('pff ppf fff'))).toBe(true);
    expect(goOn(m('ppp ppp ppf'))).toBe(false);
    expect(goOn(m('pff fff fff'))).toBe(false);
    expect(goOn(m('pff pff pff'))).toBe(false);
  });

  test('three equal models get a false winner in under 1 study in 5', () => {
    for (const same of [0, 0.5, 1]) expect(anyFalse(0.5, same, 20_000)).toBeLessThan(0.2);
  });

  test('equal models are told apart by luck in under 1 study in 10 per pair', () => {
    for (const same of [0, 0.5, 1]) expect(pickRate(0.5, 0.5, same, true, 20_000)).toBeLessThan(0.1);
  });

  test('the recorded checks of the software tasks cover every solution in the tree, and each scored as expected', () => {
    const root = join(import.meta.dir, '..'), checks = join(root, 'scripts/frontier-job-fit/swe-checks');
    const rows = JSON.parse(readFileSync(join(root, 'docs/benchmarks/2026-12-frontier-job-fit/swe-check.json'), 'utf8')) as Array<{ task: string; case: string; expected: number; reward: number }>;
    for (const task of readdirSync(checks).filter((d) => d.includes('__'))) {
      const diffs = readdirSync(join(checks, task)).filter((f) => f.endsWith('.diff')).map((f) => f.replace('.diff', ''));
      expect(rows.filter((r) => r.task === task).map((r) => r.case).sort()).toEqual(['no-change', 'reference', ...diffs].sort());
    }
    for (const r of rows) expect([r.task, r.case, r.reward]).toEqual([r.task, r.case, r.case === 'reference' || r.case.startsWith('right-') ? 1 : 0]);

    const dev = join(root, 'tasks/repo/frontier-handoff-v1/dev'), task = join(dev, 'fj-ship-group-by');
    const toml = Bun.TOML.parse(readFileSync(join(task, 'task.toml'), 'utf8')) as { score: { allowed_paths: string[] } };
    expect(toml.score.allowed_paths).toEqual(JSON.parse(readFileSync(join(task, 'verifier/task.json'), 'utf8')).allowed_paths);
    const accepted = JSON.parse(readFileSync(join(dev, 'ACCEPTANCE.json'), 'utf8')).tasks['fj-ship-group-by'];
    expect(accepted.ok).toBe(true);
    expect(accepted.rows.map((r: { scenario: string }) => r.scenario)).toEqual(matrixPlan(task).map(([name]) => name));
  });
});
