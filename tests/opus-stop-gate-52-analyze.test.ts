import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ALPHA,
  DRAWS,
  MIN_DISCRIMINATING_TASKS,
  NI_MARGIN,
  SEED,
  evaluatePreregDecision,
  runAnalysis,
  type ContrastResult,
} from '../scripts/ideal-harness/analyze-opus-stop-gate-52.ts';

const RUN_DIR = resolve('docs/benchmarks/2026-12-opus-stop-gate-52');

function makeContrast(overrides: Partial<ContrastResult> = {}): ContrastResult {
  return {
    id: 'test',
    a: 'opus-plain',
    b: 'opus-stop-gate',
    n_tasks: 52,
    n_pairs: 104,
    solves_a: 80,
    solves_b: 80,
    rate_a: 80 / 104,
    rate_b: 80 / 104,
    delta: 0,
    ci95: [-0.05, 0.05],
    p_sign_flip: 1,
    p_boot_two_sided: 1,
    p_method: 'monte-carlo-sign-flip',
    p_non_inferiority_3pp: 0.5,
    pass_hat_2_delta: 0,
    pass_hat_2_ci95: [-0.05, 0.05],
    se_cluster: 0.03,
    design_effect: 1,
    effective_n: 104,
    mde_alpha05: 0.08,
    tasks_better: 5,
    tasks_worse: 5,
    tasks_tied: 42,
    discriminating_tasks: 10,
    harness_flip: 0.1,
    mcnemar_attempts: { losses: 5, wins: 5, both_pass: 80, both_fail: 14, discordant: 10, p_two_sided: 1 },
    cps: {
      tasks: 52,
      cps_a: 0.6,
      cps_b: 0.6,
      diff_usd: 0,
      diff_ci95: [-0.1, 0.1],
      ratio: { tasks: 52, ratio: 1, ci95: [0.9, 1.1], undefined_draws: 0, note: null },
      pct_change: 0,
      pct_change_ci95: [-10, 10],
      p_boot_two_sided: 1,
    },
    ...overrides,
  };
}

describe('opus-stop-gate-52 deterministic analysis', () => {
  test('decision rule adopts only when headroom floor AND either solve bar or CPS+NI bar clears', () => {
    expect(evaluatePreregDecision(makeContrast()).verdict).toBe('keep_plain');

    // Solve bar win with >= 10 discriminating tasks
    const solveWin = evaluatePreregDecision(
      makeContrast({ delta: 0.08, p_sign_flip: 0.012, p_boot_two_sided: 0.015, discriminating_tasks: 10 }),
    );
    expect(solveWin.verdict).toBe('adopt_stop_gate');
    expect(solveWin.solve_bar_passed).toBe(true);

    // Negative delta with p < 0.05 must NOT adopt
    const solveLoss = evaluatePreregDecision(
      makeContrast({ delta: -0.08, p_sign_flip: 0.012, p_boot_two_sided: 0.015, discriminating_tasks: 10 }),
    );
    expect(solveLoss.verdict).toBe('keep_plain');
    expect(solveLoss.solve_bar_passed).toBe(false);

    // Fewer than 10 discriminating tasks must NOT adopt even with p < 0.05
    const lowHeadroom = evaluatePreregDecision(
      makeContrast({ delta: 0.08, p_sign_flip: 0.012, p_boot_two_sided: 0.015, discriminating_tasks: 9 }),
    );
    expect(lowHeadroom.verdict).toBe('keep_plain');
    expect(lowHeadroom.headroom_floor_cleared).toBe(false);

    // Cost bar win requires ratio CI upper < 1.0, boot p < 0.05, AND NI(-3 pp) p < 0.05
    const costWin = evaluatePreregDecision(
      makeContrast({
        p_non_inferiority_3pp: 0.02,
        cps: {
          ...makeContrast().cps,
          ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 0.94], undefined_draws: 0, note: null },
          p_boot_two_sided: 0.01,
        },
      }),
    );
    expect(costWin.verdict).toBe('adopt_stop_gate');
    expect(costWin.cost_bar_passed).toBe(true);

    // Cost bar fails if NI(-3 pp) misses alpha
    const costFailsNi = evaluatePreregDecision(
      makeContrast({
        p_non_inferiority_3pp: 0.12,
        cps: {
          ...makeContrast().cps,
          ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 0.94], undefined_draws: 0, note: null },
          p_boot_two_sided: 0.01,
        },
      }),
    );
    expect(costFailsNi.verdict).toBe('keep_plain');
    expect(costFailsNi.cost_bar_passed).toBe(false);
  });

  test('reproduces committed analysis.json byte-for-byte and satisfies all operational invariants', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'opus-stop-gate-52-test-'));
    try {
      const out = runAnalysis({
        resultsDir: join(RUN_DIR, 'results', 'merged'),
        telemetryPath: join(RUN_DIR, 'results', 'merged', 'telemetry.jsonl'),
        refusalsPath: join(RUN_DIR, 'results', 'refusals.json'),
        lookupFailsPath: join(RUN_DIR, 'results', 'lookup-fails.json'),
        subsetsPath: join(RUN_DIR, 'subsets.json'),
        outDir: tmp,
      });

      expect(out.seed).toBe(SEED);
      expect(out.draws).toBe(DRAWS);
      expect(out.alpha).toBe(ALPHA);
      expect(out.non_inferiority_margin).toBe(NI_MARGIN);
      expect(out.min_discriminating_tasks).toBe(MIN_DISCRIMINATING_TASKS);
      expect(out.family_size).toBe(1);

      expect(out.invariants.total_trials).toBe(208);
      expect(out.invariants.plain_launch_check_ok).toBe(104);
      expect(out.invariants.stop_gate_launch_check_ok).toBe(104);
      expect(out.invariants.plain_exposure_files).toBe(0);
      expect(out.invariants.plain_google_requests).toBe(0);
      expect(out.invariants.anthropic_effort_mismatch_requests).toBe(0);
      expect(out.invariants.observer_parity_exact).toBe(true);
      expect(out.invariants.stop_gate_observer_errors).toBe(0);
      expect(out.invariants.google_observer_refusals).toBe(0);
      expect(out.invariants.cooldown_passed).toBe(true);

      expect(out.decision.verdict).toBe('keep_plain');
      expect(out.decision.discriminating_tasks).toBe(10);
      expect(out.decision.headroom_floor_cleared).toBe(true);
      expect(out.primary_contrast.solves_a).toBe(88);
      expect(out.primary_contrast.solves_b).toBe(81);
      expect(out.primary_contrast.p_non_inferiority_3pp!).toBeGreaterThan(0.5);

      const committedJsonPath = join(RUN_DIR, 'results', 'analysis', 'analysis.json');
      expect(existsSync(committedJsonPath)).toBe(true);
      expect(readFileSync(join(tmp, 'analysis.json'), 'utf8')).toBe(readFileSync(committedJsonPath, 'utf8'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
