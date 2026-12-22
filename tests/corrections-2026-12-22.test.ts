// The 2026-12-22 time-limit correction rebuilds every number from committed records, keyless
// (docs/corrections/2026-12-22/README.md). These tests rerun it and check that the published prose quotes sensitivity.json.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

type Rule = 'fail' | 'verifier_decides';
type Cell = { id: string; passes: number; scored: number; pass_rate: number; usd_per_solve: number };
type Pair = { id: string; delta: number; ci95: [number, number]; p: number | null; holm_p: number | null; ni_p: number | null; holm_ni_p: number | null;
  cost_ratio: number; cost_ratio_ci95: [number, number]; call: string };
type Study = { id: string; preregistered_rule: Rule; changed_trials: number; trials_by_cell: { [cell: string]: string[] } } & { [rule in Rule]: { cells: Cell[]; pairs: Pair[] } };

test('the script rebuilds docs/corrections/2026-12-22 byte for byte, and each planned rule rebuilds its committed analysis', () => {
  const r = spawnSync('bun', ['--no-env-file', 'scripts/corrections/timeout-scoring-2026-12-22.ts', '--check'], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() } });
  expect(r.stderr + r.stdout).toBe('');
  expect(r.status).toBe(0);
}, 300_000);

describe('the published prose quotes sensitivity.json', () => {
  const studies = JSON.parse(read('docs/corrections/2026-12-22/sensitivity.json')).studies as Study[];
  const md = read('docs/corrections/2026-12-22/README.md');
  const study = (id: string) => studies.find((s) => s.id === id)!;
  const pair = (s: string, id: string, rule: Rule) => study(s)[rule].pairs.find((p) => p.id === id)!;
  const cell = (s: string, id: string, rule: Rule) => study(s)[rule].cells.find((c) => c.id === id)!;
  const pts = (x: number) => (x > 0 ? '+' : '') + (100 * x).toFixed(1);
  const pct = (x: number) => (100 * x).toFixed(1) + '%';
  const p = (x: number | null) => (x === null ? 'none' : x === 1 ? '1' : x.toFixed(8));
  const diff = (x: Pair) => `${pts(x.delta)} [${pts(x.ci95[0])}, ${pts(x.ci95[1])}]`;

  test('five studies follow the fail rule, and Gemini 4 Neon lets the tests decide', () => {
    expect(studies.map((s) => [s.id, s.preregistered_rule, s.changed_trials])).toEqual([
      ['frontier-harness', 'fail', 5], ['frontier-harness-extension', 'fail', 1], ['particle-swap', 'fail', 25], ['particle-swap-all', 'fail', 63],
      ['fable-5-2-coding', 'fail', 6], ['fable-5-2-coding-cc322', 'fail', 10], ['gstack-skill-ablation', 'fail', 16], ['gemini-neon-scoreboard', 'verifier_decides', 25]]);
  });

  test('every comparison row carries its exact unadjusted and Holm p-values, published and corrected', () => {
    const rows: Array<[string, string, boolean]> = [
      ['frontier-harness', 'opus-openclaw vs opus-cc', true], ['frontier-harness', 'opus-hermes vs opus-cc', true], ['frontier-harness', 'opus-pi vs opus-cc', true],
      ['particle-swap', 'codegen/opus', true], ['particle-swap', 'codegen/sol', true], ['particle-swap-all', 'codegen/low-cost', true],
      ['fable-5-2-coding', 'fable52 vs opus55', false], ['fable-5-2-coding', 'fable52 vs fable51', false],
      ['fable-5-2-coding-cc322', 'fable52 vs opus55', false], ['fable-5-2-coding-cc322', 'fable52 vs fable51', false],
      ['gstack-skill-ablation', 'pooled: minus-verify vs full', false], ['gstack-skill-ablation', 'pooled: diet vs full', false],
      ['gstack-skill-ablation', 'opus: minus-verify vs full', false], ['gstack-skill-ablation', 'opus: diet vs full', false], ['gstack-skill-ablation', 'opus: full vs none', false]];
    for (const [s, id, notWorse] of rows) for (const [rule, name] of [['verifier_decides', 'Published'], ['fail', 'Corrected']] as const) {
      const x = pair(s, id, rule);
      expect(md).toContain(`| ${name} | ${diff(x)} | ${p(x.p)} | ${p(x.holm_p)} |${notWorse ? ` ${p(x.ni_p)} | ${p(x.holm_ni_p)} |` : ''}`);
    }
  });

  test('the Opus 5.5 table gives plain counts beside the planned task averages', () => {
    const count = (c: Cell) => `${c.passes}/${c.scored} (${((100 * c.passes) / c.scored).toFixed(2)}%)`;
    for (const id of ['opus-cc', 'opus-hermes', 'opus-openclaw', 'opus-pi']) {
      const [a, b] = [cell('frontier-harness', id, 'verifier_decides'), cell('frontier-harness', id, 'fail')];
      expect(md).toContain(`| ${count(a)} | ${pct(a.pass_rate)} | ${count(b)} | ${pct(b.pass_rate)} | $${a.usd_per_solve.toFixed(4)} | $${b.usd_per_solve.toFixed(4)} |`);
    }
  });

  test('OpenClaw on Opus 5.5 is inconclusive wherever the correction is told', () => {
    const x = pair('frontier-harness', 'opus-openclaw vs opus-cc', 'fail');
    expect([pair('frontier-harness', 'opus-openclaw vs opus-cc', 'verifier_decides').call, x.call]).toEqual(['behind', 'inconclusive']);
    for (const f of ['docs/corrections.md', 'docs/rankings.md', 'docs/benchmarks/2026-11-07-frontier-harness/report.md']) {
      expect(read(f).replaceAll(' points [', ' [')).toContain(diff(x));
      expect(read(f)).toContain('inconclusive');
    }
  });

  test('the Gemini 4 Neon note gives both readings', () => {
    const report = read('docs/benchmarks/2026-12-gemini-neon-scoreboard/report.md');
    const s = study('gemini-neon-scoreboard');
    for (const c of s.verifier_decides.cells) {
      const strict = cell('gemini-neon-scoreboard', c.id, 'fail');
      expect(md).toContain(`| ${s.trials_by_cell[c.id]!.length} | ${pct(c.pass_rate)} | ${pct(strict.pass_rate)} |`);
    }
    const ratio = pair('gemini-neon-scoreboard', 'neon-pi vs neon-gemini-cli', 'fail');
    const quoted = `${ratio.cost_ratio.toFixed(2)}x [${ratio.cost_ratio_ci95.map((x) => x.toFixed(2) + 'x').join(', ')}]`;
    expect(md).toContain(quoted);
    expect(report).toContain(quoted);
    expect(report).toContain('Sensitivity note');
  });
});
