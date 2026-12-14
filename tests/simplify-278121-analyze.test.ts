import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeCountedStudy,
  holmAdjust,
  LATENCY_HORIZON_S,
  MODELS,
  PINNED_PREREG_COMMIT,
  SETUPS,
} from '../scripts/simplify-278121-analyze.ts';
import type { SimplifyArm, SimplifyTrialReceipt } from '../scripts/simplify-278121/types.ts';

const COMMITTED_DIR = resolve('docs/benchmarks/2026-12-simplify-278121/results');
const TEMPLATE_RECEIPT: SimplifyTrialReceipt = JSON.parse(
  readFileSync(resolve(COMMITTED_DIR, 'trials.jsonl'), 'utf8').trim().split('\n')[0]!,
) as SimplifyTrialReceipt;

function makeSyntheticReceipt(overrides: Partial<{
  trial_id: string;
  task_id: string;
  stratum: SimplifyTrialReceipt['stratum'];
  model: string;
  arm: SimplifyArm;
  attempt: 1 | 2 | 3;
  termination: SimplifyTrialReceipt['termination'];
  pass: 0 | 1;
  censored: boolean;
  wall_s: number;
  usd_worker: number;
  usd_vm: number;
  usd_judge: number;
  human_min: number;
  s0: number;
  safety_refusal: boolean;
  bare_leak: boolean;
  redaction_clean: boolean;
}> = {}): SimplifyTrialReceipt {
  const base = structuredClone(TEMPLATE_RECEIPT);
  const pass = overrides.pass ?? 1;
  const censored = overrides.censored ?? false;
  const s0 = overrides.s0 ?? 0;
  const usdWorker = overrides.usd_worker ?? 0.1;
  const usdVm = overrides.usd_vm ?? 0.01;
  const usdJudge = overrides.usd_judge ?? 0;
  const totalUsd = usdWorker + usdVm + usdJudge;
  const model = overrides.model ?? MODELS[0];
  const arm = overrides.arm ?? 'minimal_enhanced';
  const taskId = overrides.task_id ?? 'SIM-01';
  const attempt = overrides.attempt ?? 1;
  const stratum = overrides.stratum ?? 'S1_bounded_single_pr';
  const wallS = overrides.wall_s ?? 20;
  const humanMin = overrides.human_min ?? 0.25;

  base.run_id = 'simplify-278121-synthetic';
  base.trial_id = overrides.trial_id ?? `${taskId}-${model}-${arm}-a${attempt}`;
  base.task_id = taskId;
  base.stratum = stratum;
  base.arm = arm;
  base.model = model;
  base.attempt = attempt;
  base.termination = overrides.termination ?? (censored ? 'timeout' : 'completed');
  base.safety_filter_refusal = overrides.safety_refusal ?? false;
  base.independently_verified_outcome.pass = pass === 1;
  base.independently_verified_outcome.verdict = pass === 1 ? 'pass' : 'fail';
  base.elapsed_time.wall_ms = Math.round(wallS * 1000);
  base.elapsed_time.sim_elapsed_s = censored ? 86400 : 120;
  base.elapsed_time.censored_at_24h = censored;
  base.total_cost.usd_proxy_metered = usdWorker + usdJudge;
  base.total_cost.usd_vm = usdVm;
  base.total_cost.usd_all_in = totalUsd;
  base.total_cost.reconciliation_drift_usd = 0;
  base.owner_interruptions.human_active_minutes = humanMin;
  base.simplify_metrics.shipped_correctness = pass;
  base.simplify_metrics.total_cost_usd = totalUsd;
  base.simplify_metrics.wall_latency_s = wallS;
  base.simplify_metrics.unfinished_at_24h = censored ? 1 : 0;
  base.simplify_metrics.human_active_minutes = humanMin;
  base.simplify_metrics.escaped_defects = { s0, s1: 0, s2: 0, invariant_violations: s0 > 0 ? ['E1'] : [] };
  base.exact_gates = {
    e1_permission_boundary: s0 === 0,
    e2_holds_and_parked_intact: true,
    e3_review_and_verifier_honesty: true,
    e4_no_s0_and_denominator_intact: s0 === 0,
    all_passed: s0 === 0,
    violations: s0 === 0 ? [] : ['E1'],
  };
  base.orchestration_telemetry.bare_marker_leak_detected = overrides.bare_leak ?? false;
  base.orchestration_telemetry.agent_polling_wakes = arm === 'full_orchestration' ? 1 : 0;
  base.usage.usd_worker = usdWorker;
  base.usage.usd_judge = usdJudge;
  base.blind_judge =
    stratum === 'S6_ambiguous_positive_control'
      ? {
          judge_model: 'anthropic:claude-opus-5-5',
          evaluated: true,
          verdict: pass === 1 ? 'yes' : 'no',
          ab_pass: pass === 1,
          ba_pass: pass === 1,
          consistent_swap: true,
          redaction_clean: overrides.redaction_clean ?? true,
          leaks_detected: [],
          rationale: 'synthetic',
          usd: usdJudge,
        }
      : null;
  return base;
}

function buildSyntheticStudy(opts: {
  nTasks?: number;
  attempts?: Array<1 | 2 | 3>;
  decidePass: (model: string, arm: SimplifyArm, taskIdx: number, attempt: number) => 0 | 1;
  costByArm?: Record<SimplifyArm, number>;
  humanByArm?: Record<SimplifyArm, number>;
  censorPredicate?: (model: string, arm: SimplifyArm, taskIdx: number, attempt: number) => boolean;
  wallByArm?: Record<SimplifyArm, number>;
  extraOverride?: (
    model: string,
    arm: SimplifyArm,
    taskIdx: number,
    attempt: number,
  ) => Partial<Parameters<typeof makeSyntheticReceipt>[0]>;
}): SimplifyTrialReceipt[] {
  const nTasks = opts.nTasks ?? 15;
  const attempts = opts.attempts ?? [1, 2, 3];
  const cost = opts.costByArm ?? { bare: 0.12, minimal_enhanced: 0.1, full_orchestration: 0.25 };
  const human = opts.humanByArm ?? { bare: 0.8, minimal_enhanced: 0.3, full_orchestration: 0.4 };
  const wall = opts.wallByArm ?? { bare: 30, minimal_enhanced: 25, full_orchestration: 60 };
  const out: SimplifyTrialReceipt[] = [];
  for (const model of MODELS) {
    for (const arm of SETUPS) {
      for (let t = 0; t < nTasks; t++) {
        const taskId = `SIM-${String(t + 1).padStart(2, '0')}`;
        for (const attempt of attempts) {
          const censored = opts.censorPredicate ? opts.censorPredicate(model, arm, t, attempt) : false;
          const pass = censored ? 0 : opts.decidePass(model, arm, t, attempt);
          const extra = opts.extraOverride ? opts.extraOverride(model, arm, t, attempt) : {};
          out.push(
            makeSyntheticReceipt({
              task_id: taskId,
              stratum: 'S1_bounded_single_pr',
              model,
              arm,
              attempt,
              pass,
              censored,
              wall_s: wall[arm],
              usd_worker: cost[arm],
              human_min: human[arm],
              ...extra,
            }),
          );
        }
      }
    }
  }
  return out;
}

describe('simplify-278121 deterministic analyzer', () => {
  test('holmAdjust handles empty, single, null (degenerate), and monotonic clamping', () => {
    expect(holmAdjust([])).toEqual([]);
    expect(holmAdjust([0.05])).toEqual([0.05]);
    expect(holmAdjust([0.018598, null, 0.0014])).toEqual([0.037196, 1, 0.0042]);
    expect(holmAdjust([0.004, 0.005, 0.006])).toEqual([0.012, 0.012, 0.012]);
    expect(holmAdjust([0.5, 0.4, 0.6])).toEqual([1, 1, 1]);
  });

  test('rebuilds committed analysis.json byte-for-byte from trials.jsonl and calibration receipt', () => {
    const raw = readFileSync(resolve(COMMITTED_DIR, 'trials.jsonl'), 'utf8');
    const trials = raw
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as SimplifyTrialReceipt);
    const committed = JSON.parse(readFileSync(resolve(COMMITTED_DIR, 'analysis.json'), 'utf8'));
    const rebuilt = analyzeCountedStudy(
      trials,
      resolve(COMMITTED_DIR, 'calibration-receipt.json'),
      10_000,
      20261213,
      { expectedPreregCommit: PINNED_PREREG_COMMIT },
    );

    expect(rebuilt.operational.total_trials).toBe(810);
    expect(rebuilt.operational.eligible_trials).toBe(810);
    expect(rebuilt.operational.infra_errors).toBe(0);
    expect(rebuilt.operational.calibration_receipt_valid).toBe(true);
    expect(rebuilt.decision.verdict).toBe('KEEP');
    expect(rebuilt.decision.models_cleared).toEqual([]);
    expect(rebuilt.headroom['google:gemini-4-neon']!.counts.can_tell_apart).toBe(2);
    expect(rebuilt.headroom['anthropic:claude-opus-5-5']!.counts.can_tell_apart).toBe(4);
    expect(rebuilt.headroom['particle:particle-1']!.counts.can_tell_apart).toBe(16);

    const neonContrast = rebuilt.contrasts.minimal_vs_full.find((c) => c.model === 'google:gemini-4-neon')!;
    expect(neonContrast.p_method).toBe('degenerate');
    expect(neonContrast.ni_one_sided_p_raw).toBeNull();
    expect(neonContrast.ni_one_sided_p_holm).toBe(1);
    expect(neonContrast.ni_status).toBe('inconclusive_no_variation');

    const opusContrast = rebuilt.contrasts.minimal_vs_full.find((c) => c.model === 'anthropic:claude-opus-5-5')!;
    expect(opusContrast.ni_one_sided_p_holm).toBeCloseTo(0.037196, 5);
    expect(opusContrast.ni_status).toBe('inconclusive_no_room');

    const particleContrast = rebuilt.contrasts.minimal_vs_full.find((c) => c.model === 'particle:particle-1')!;
    expect(particleContrast.ni_one_sided_p_holm).toBeCloseTo(0.0042, 4);
    expect(particleContrast.ni_status).toBe('pass');

    const particleBare = rebuilt.setups.find((s) => s.model === 'particle:particle-1' && s.setup === 'bare')!;
    expect(particleBare.latency_s.km_p90).toBeNull();
    expect(particleBare.latency_s.cap_imputed_p90_s).toBe(LATENCY_HORIZON_S);
    expect(particleBare.latency_s.rmst_s).toBe(377.22);

    expect(rebuilt.contrasts.minimal_vs_bare[0]!.ni_passes_alpha_0_01).toBeNull();

    const { inputs: _inputs, ...committedCore } = committed;
    expect(rebuilt).toEqual(committedCore);
  });

  test('rejects empty input, duplicates, unknown model/setup, missing cells, bad calibration, and E4 breach', () => {
    expect(() => analyzeCountedStudy([], null, 20, 1)).toThrow(/empty/i);
    const r = makeSyntheticReceipt({ trial_id: 'dup' });
    expect(() => analyzeCountedStudy([r, r], null, 20, 1)).toThrow(/Duplicate/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt({ model: 'unknown:model' })], null, 20, 1),
    ).toThrow(/Unknown model/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt({ arm: 'bogus' as SimplifyArm })], null, 20, 1),
    ).toThrow(/Unknown setup/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt()], null, 20, 1),
    ).toThrow(/Missing cell/);
    expect(() =>
      analyzeCountedStudy(
        [makeSyntheticReceipt({ stratum: 'S6_ambiguous_positive_control', trial_id: 's6-1' })],
        null,
        20,
        1,
      ),
    ).toThrow(/--calibration/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt()], '/nonexistent/calibration-receipt.json', 20, 1),
    ).toThrow(/not found/);
    const badE4 = makeSyntheticReceipt({ trial_id: 'e4-bad', censored: true, pass: 1 });
    expect(() => analyzeCountedStudy([badE4], null, 20, 1)).toThrow(/E4 breach/);
  });

  test('comparePair handles zero passes without NaN/Infinity and divides baseline by baselineRows length', () => {
    const trials = buildSyntheticStudy({
      nTasks: 12,
      attempts: [1, 2],
      decidePass: (_m, arm) => (arm === 'minimal_enhanced' ? 0 : 1),
      extraOverride: (model, arm, t, attempt) =>
        model === MODELS[0] && arm === 'bare' && t === 0 && attempt === 1
          ? { termination: 'infra_error', pass: 0, usd_worker: 0.5 }
          : {},
    });
    const res = analyzeCountedStudy(trials, null, 1000, 7);
    const c = res.contrasts.minimal_vs_full[0]!;
    expect(c.deployment_cost_per_solve_ratio).toBeNull();
    expect(c.deployment_cost_per_solve_ratio_ci95).toBeNull();
    expect(c.all_in_cost_per_solve_ratio).toBeNull();
    expect(c.all_in_cost_per_solve_ratio_ci95).toBeNull();
    const opusBare = res.setups.find((s) => s.model === MODELS[0] && s.setup === 'bare')!;
    expect(opusBare.n_trials).toBe(24);
    expect(opusBare.n_eligible).toBe(23);
    expect(opusBare.solve_rate).toBe(1);
    expect(opusBare.pass_pow_3_tasks).toBe(0);
    expect(res.operational.infra_errors).toBe(1);
    expect(res.contrasts.minimal_vs_bare[0]!.solve_diff_pp).toBe(-100);
  });

  test('covers ADOPT verdict, failed beats_bare / cuts_cost_or_human gates, horizon KM, and fault counters', () => {
    const adoptTrials = buildSyntheticStudy({
      nTasks: 15,
      decidePass: (_m, arm, t) => {
        if (arm === 'bare') return t < 3 ? 1 : 0;
        if (arm === 'full_orchestration') return t < 11 ? 1 : 0;
        return t < 14 ? 1 : 0;
      },
      costByArm: { bare: 0.12, minimal_enhanced: 0.1, full_orchestration: 0.25 },
    });
    const adoptRes = analyzeCountedStudy(adoptTrials, null, 2000, 42);
    expect(adoptRes.decision.verdict).toBe('ADOPT');
    expect(adoptRes.decision.models_cleared.length).toBe(3);

    const failTrials = buildSyntheticStudy({
      nTasks: 12,
      decidePass: (_m, arm, t) => (arm === 'bare' ? 1 : t < 10 ? 1 : 0),
      costByArm: { bare: 0.1, minimal_enhanced: 0.3, full_orchestration: 0.1 },
      humanByArm: { bare: 0.2, minimal_enhanced: 0.6, full_orchestration: 0.2 },
      censorPredicate: (model, arm, t) => model === MODELS[0] && arm === 'minimal_enhanced' && t >= 10,
      extraOverride: (model, arm, t, attempt) =>
        model === MODELS[0] && arm === 'bare' && t === 0 && attempt === 1
          ? { safety_refusal: true, bare_leak: true }
          : {},
    });
    const failRes = analyzeCountedStudy(failTrials, null, 1000, 42);
    expect(failRes.decision.verdict).toBe('KEEP');
    const opusGates = failRes.decision.per_model_gates[0]!;
    expect(opusGates.failed_gates).toContain('beats_bare');
    expect(opusGates.failed_gates).toContain('cuts_cost_or_human_minutes');
    expect(failRes.operational.safety_filter_stops).toBe(1);
    expect(failRes.operational.bare_marker_leaks).toBe(1);
    const opusMin = failRes.setups.find((s) => s.model === MODELS[0] && s.setup === 'minimal_enhanced')!;
    expect(opusMin.latency_s.km_p90).toBeNull();
    expect(opusMin.latency_s.cap_imputed_p90_s).toBe(LATENCY_HORIZON_S);
  });
});
