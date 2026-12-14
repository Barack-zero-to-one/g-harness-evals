import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  evaluatePreregDecision,
  runAnalysis,
  type ContrastResult,
} from '../scripts/ideal-harness/analyze-opus-stop-gate-52.ts';

const RUN_DIR = resolve(import.meta.dir, '..', 'docs', 'benchmarks', '2026-12-opus-stop-gate-52');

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

function withMutatedFixture(mutate: (dir: string) => void): () => void {
  const tmp = mkdtempSync(join(tmpdir(), 'opus-stop-gate-52-guard-'));
  const fixtureDir = join(tmp, 'run');
  const outDir = join(tmp, 'out');
  cpSync(RUN_DIR, fixtureDir, { recursive: true });
  mutate(fixtureDir);
  return () => {
    try {
      runAnalysis({
        resultsDir: join(fixtureDir, 'results', 'merged'),
        telemetryPath: join(fixtureDir, 'results', 'merged', 'telemetry.jsonl'),
        refusalsPath: join(fixtureDir, 'results', 'refusals.json'),
        lookupFailsPath: join(fixtureDir, 'results', 'lookup-fails.json'),
        subsetsPath: join(fixtureDir, 'subsets.json'),
        outDir,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  };
}

function editFirstJsonlRow(filePath: string, mutateRow: (row: Record<string, any>) => void): void {
  const lines = readFileSync(filePath, 'utf8').trimEnd().split('\n');
  const first = JSON.parse(lines[0]!);
  mutateRow(first);
  lines[0] = JSON.stringify(first);
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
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

    // Solve bar single-condition boundaries
    expect(
      evaluatePreregDecision(
        makeContrast({ delta: 0.08, p_sign_flip: 0.05, p_boot_two_sided: 0.015, discriminating_tasks: 10 }),
      ).solve_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({ delta: 0.08, p_sign_flip: 0.012, p_boot_two_sided: 0.05, discriminating_tasks: 10 }),
      ).solve_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({ delta: 0, p_sign_flip: 0.012, p_boot_two_sided: 0.015, discriminating_tasks: 10 }),
      ).solve_bar_passed,
    ).toBe(false);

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

    // Cost bar single-condition boundaries
    expect(
      evaluatePreregDecision(
        makeContrast({
          p_non_inferiority_3pp: 0.05,
          cps: {
            ...makeContrast().cps,
            ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 0.94], undefined_draws: 0, note: null },
            p_boot_two_sided: 0.01,
          },
        }),
      ).cost_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({
          p_non_inferiority_3pp: null,
          cps: {
            ...makeContrast().cps,
            ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 0.94], undefined_draws: 0, note: null },
            p_boot_two_sided: 0.01,
          },
        }),
      ).cost_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({
          p_non_inferiority_3pp: 0.02,
          cps: {
            ...makeContrast().cps,
            ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 1.0], undefined_draws: 0, note: null },
            p_boot_two_sided: 0.01,
          },
        }),
      ).cost_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({
          p_non_inferiority_3pp: 0.02,
          cps: {
            ...makeContrast().cps,
            ratio: { tasks: 52, ratio: 0.82, ci95: null, undefined_draws: 600, note: 'undef' },
            p_boot_two_sided: 0.01,
          },
        }),
      ).cost_bar_passed,
    ).toBe(false);
    expect(
      evaluatePreregDecision(
        makeContrast({
          p_non_inferiority_3pp: 0.02,
          cps: {
            ...makeContrast().cps,
            ratio: { tasks: 52, ratio: 0.82, ci95: [0.71, 0.94], undefined_draws: 0, note: null },
            p_boot_two_sided: 0.05,
          },
        }),
      ).cost_bar_passed,
    ).toBe(false);
  });

  test('reproduces committed analysis.json and analysis.md byte-for-byte against analysis-spec.json', () => {
    const spec = JSON.parse(readFileSync(join(RUN_DIR, 'analysis-spec.json'), 'utf8'));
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

      expect(out.seed).toBe(spec.stats.seed);
      expect(out.draws).toBe(spec.stats.draws);
      expect(out.alpha).toBe(spec.stats.alpha);
      expect(out.non_inferiority_margin).toBe(spec.stats.non_inferiority_margin);
      expect(out.min_discriminating_tasks).toBe(spec.stats.min_discriminating_tasks);
      expect(out.family_size).toBe(spec.primary_contrast.family_size);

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
      const committedMdPath = join(RUN_DIR, 'results', 'analysis', 'analysis.md');
      expect(existsSync(committedJsonPath)).toBe(true);
      expect(existsSync(committedMdPath)).toBe(true);
      expect(readFileSync(join(tmp, 'analysis.json'), 'utf8')).toBe(readFileSync(committedJsonPath, 'utf8'));
      expect(readFileSync(join(tmp, 'analysis.md'), 'utf8')).toBe(readFileSync(committedMdPath, 'utf8'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('fails closed on missing lookup-fails, unknown ids, duplicate telemetry, and cross-receipt drift', () => {
    expect(
      withMutatedFixture((dir) => {
        rmSync(join(dir, 'results', 'lookup-fails.json'));
      }),
    ).toThrow(/missing required lookup-fails.json/);

    expect(
      withMutatedFixture((dir) => {
        writeFileSync(join(dir, 'results', 'lookup-fails.json'), JSON.stringify({ trial_ids: ['nonexistent-trial'] }));
      }),
    ).toThrow(/lookup-fails.json references unknown trial_id/);

    expect(
      withMutatedFixture((dir) => {
        const p = join(dir, 'results', 'merged', 'telemetry.jsonl');
        const lines = readFileSync(p, 'utf8').trimEnd().split('\n');
        lines[1] = lines[0]!;
        writeFileSync(p, lines.join('\n') + '\n');
      }),
    ).toThrow(/duplicate telemetry trial_id/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'telemetry.jsonl'), (row) => {
          row.cell = row.cell === 'opus-plain' ? 'opus-stop-gate' : 'opus-plain';
        });
      }),
    ).toThrow(/telemetry coordinate mismatch/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'telemetry.jsonl'), (row) => {
          row.grade = row.grade === 'pass' ? 'fail' : 'pass';
        });
      }),
    ).toThrow(/telemetry grade mismatch/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'telemetry.jsonl'), (row) => {
          row.timed_out = !row.timed_out;
        });
      }),
    ).toThrow(/telemetry timeout mismatch/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'telemetry.jsonl'), (row) => {
          row.safety.in_refusals_json = !row.safety.in_refusals_json;
        });
      }),
    ).toThrow(/refusals.json parity mismatch/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'trials.jsonl'), (row) => {
          row.usage = null;
        });
      }),
    ).toThrow(/missing or invalid usage.usd/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'trials.jsonl'), (row) => {
          row.usage.usd = Number((row.usage.usd + 0.05).toFixed(6));
        });
      }),
    ).toThrow(/USD mismatch/);

    expect(
      withMutatedFixture((dir) => {
        editFirstJsonlRow(join(dir, 'results', 'merged', 'trials.jsonl'), (row) => {
          row.usage.usd_reserved = 0.01;
        });
      }),
    ).toThrow(/non-zero usage.usd_reserved/);
  });
});
