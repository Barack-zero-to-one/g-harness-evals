import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyHeadroom, decideModel, runAnalysis } from '../scripts/ideal-harness/analyze-v2.ts';

const ROOT = join(import.meta.dir, '..');
const RUN_DIR = join(ROOT, 'docs/benchmarks/2026-12-ideal-harness-v2');

describe('ideal-harness analyze-v2', () => {
  test('reproduces committed analysis.json and analysis.md byte-for-byte with verified invariants', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ideal-v2-analyze-'));
    try {
      const result = runAnalysis({
        resultsDir: join(RUN_DIR, 'results/merged'),
        telemetryPath: join(RUN_DIR, 'results/merged/telemetry.jsonl'),
        refusalsPath: join(RUN_DIR, 'results/refusals.json'),
        lookupFailsPath: join(RUN_DIR, 'results/lookup-fails.json'),
        outDir,
      });

      expect(result.invariants.total_trials).toBe(288);
      expect(result.invariants.plain_launch_check_ok).toBe(72);
      expect(result.invariants.plain_exposure_files).toBe(0);
      expect(result.invariants.active_extension_loaded).toBe(216);
      expect(result.invariants.total_effort_mismatch_requests).toBe(0);
      expect(result.invariants.neon_anthropic_requests).toBe(62);
      expect(result.invariants.neon_observer_schema_matches).toBe(62);
      expect(result.invariants.neon_stop_gate_checks).toBe(62);
      expect(result.invariants.neon_non_observer_anthropic_requests).toBe(0);
      expect(result.invariants.total_refusal_trials).toBe(43);
      expect(result.invariants.total_any_provider_refusal_trials).toBe(47);

      const committedJson = readFileSync(join(RUN_DIR, 'results/analysis/analysis.json'), 'utf8');
      const rebuiltJson = readFileSync(join(outDir, 'analysis.json'), 'utf8');
      expect(rebuiltJson).toBe(committedJson);

      const committedMd = readFileSync(join(RUN_DIR, 'results/analysis/analysis.md'), 'utf8');
      const rebuiltMd = readFileSync(join(outDir, 'analysis.md'), 'utf8');
      expect(rebuiltMd).toBe(committedMd);

      const parsed = JSON.parse(rebuiltJson);
      expect(parsed.headroom.opus).toMatchObject({
        tasks: 18,
        all_pass: 8,
        all_fail: 2,
        uniform_mixed: 1,
        discriminating: 7,
        plain_both_pass: 10,
        uniform_mixed_tasks: ['train-fasttext'],
      });
      expect(parsed.headroom.opus.discriminating_tasks).not.toContain('train-fasttext');
      expect(parsed.headroom.neon).toMatchObject({
        tasks: 18,
        all_pass: 7,
        all_fail: 3,
        uniform_mixed: 0,
        discriminating: 8,
        plain_both_pass: 10,
        uniform_mixed_tasks: [],
      });
      const neonAny = parsed.models.neon.sensitivity_excluding_any_safety.find((c: { id: string }) => c.id === 'neon-ideal-full vs neon-plain');
      expect(neonAny.n_tasks).toBe(15);
      expect(neonAny.n_pairs).toBe(28);
      expect(parsed.cells['neon-stop-gate'].safety.any_provider_refusal_trials).toBe(10);
      expect(parsed.cells['neon-stop-gate'].safety.excluding_any_safety).toMatchObject({ solves: 18, trials: 26 });
      expect(parsed.cells['neon-ideal-full'].safety.any_provider_refusal_trials).toBe(5);
      expect(parsed.cells['neon-ideal-full'].safety.excluding_any_safety).toMatchObject({ solves: 22, trials: 31 });
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('classifyHeadroom excludes uniform-mixed tasks from discriminating', () => {
    const cells = ['m-plain', 'm-stop-gate', 'm-mem-review', 'm-ideal-full'] as const;
    const matrix = [
      { task: 't-all-pass', 'm-plain': { solves: 2, trials: 2 }, 'm-stop-gate': { solves: 2, trials: 2 }, 'm-mem-review': { solves: 2, trials: 2 }, 'm-ideal-full': { solves: 2, trials: 2 } },
      { task: 't-all-fail', 'm-plain': { solves: 0, trials: 2 }, 'm-stop-gate': { solves: 0, trials: 2 }, 'm-mem-review': { solves: 0, trials: 2 }, 'm-ideal-full': { solves: 0, trials: 2 } },
      { task: 't-uniform-half', 'm-plain': { solves: 1, trials: 2 }, 'm-stop-gate': { solves: 1, trials: 2 }, 'm-mem-review': { solves: 1, trials: 2 }, 'm-ideal-full': { solves: 1, trials: 2 } },
      { task: 't-diff', 'm-plain': { solves: 0, trials: 2 }, 'm-stop-gate': { solves: 2, trials: 2 }, 'm-mem-review': { solves: 1, trials: 2 }, 'm-ideal-full': { solves: 2, trials: 2 } },
    ];
    const h = classifyHeadroom(matrix, cells, 'm-plain');
    expect(h).toEqual({
      tasks: 4,
      all_pass: 1,
      all_fail: 1,
      uniform_mixed: 1,
      discriminating: 1,
      plain_both_pass: 1,
      all_pass_tasks: ['t-all-pass'],
      all_fail_tasks: ['t-all-fail'],
      uniform_mixed_tasks: ['t-uniform-half'],
      discriminating_tasks: ['t-diff'],
    });
  });

  test('decideModel ships only the qualifying single layer when betterSingle did not qualify', () => {
    const mk = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      a: 'm-plain',
      b: 'm-x',
      n_tasks: 18,
      n_pairs: 36,
      pass_rate_a: 0.5,
      pass_rate_b: 0.5,
      delta: 0,
      ci95: [-0.1, 0.1] as [number, number],
      tasks_better: 0,
      tasks_worse: 0,
      tasks_tied: 18,
      p_sign_flip: 1,
      p_sign_flip_holm: 1,
      p_boot_two_sided: 1,
      p_boot_holm: 1,
      p_non_inferiority_3pp: 0.5,
      mcnemar: { b_wins_a_loses: 0, a_wins_b_loses: 0, discordant: 0, p_exact: 1 },
      cps: {
        cps_a: 1,
        cps_b: 1,
        diff_usd: 0,
        pct_change: 0,
        ratio: { ratio: 1, ci95: [0.9, 1.1] as [number, number], undefined_draws: 0 },
        p_boot_two_sided: 1,
        p_holm: 1,
      },
      ...overrides,
    });
    const contrasts = [
      mk('m-stop-gate vs m-plain', { delta: 0, p_non_inferiority_3pp: 0.001, cps: { cps_a: 1, cps_b: 0.7, diff_usd: -0.3, pct_change: -30, ratio: { ratio: 0.7, ci95: [0.5, 0.8], undefined_draws: 0 }, p_boot_two_sided: 0.001, p_holm: 0.004 } }),
      mk('m-mem-review vs m-plain', { delta: 0.05 }),
      mk('m-ideal-full vs m-plain', { delta: 0.02 }),
      mk('m-ideal-full vs m-mem-review', { delta: -0.03 }),
    ];
    const d = decideModel('m', 'm-mem-review', contrasts as never, { 'm-ideal-full': { cache: { delta_pp_vs_plain: 0 } } });
    expect(d.recommendation).toBe('SHIP m-stop-gate');
  });
});
