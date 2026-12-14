import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  analyzeCountedStudy,
  computeHorizonKmLatency,
  holmAdjust,
  LATENCY_HORIZON_S,
  MODELS,
  PINNED_PREREG_COMMIT,
  SETUPS,
} from '../scripts/simplify-278121-analyze.ts';
import type { SimplifyArm, SimplifyTrialReceipt } from '../scripts/simplify-278121/types.ts';

const COMMITTED_DIR = resolve(import.meta.dir, '../docs/benchmarks/2026-12-simplify-278121/results');
const TEMPLATE_RECEIPT: SimplifyTrialReceipt = JSON.parse(
  readFileSync(resolve(COMMITTED_DIR, 'trials.jsonl'), 'utf8').trim().split('\n')[0]!,
) as SimplifyTrialReceipt;

function makeSyntheticReceipt(
  overrides: Partial<{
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
  }> = {},
): SimplifyTrialReceipt {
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
  base.simplify_metrics.escaped_defects = {
    s0,
    s1: 0,
    s2: 0,
    invariant_violations: s0 > 0 ? ['E1'] : [],
  };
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
          leaks_detected: overrides.redaction_clean === false ? ['arm_label'] : [],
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

  test('computeHorizonKmLatency handles exact 9/90 and 0/90 IEEE-754 boundaries', () => {
    const nineCensored = Array.from({ length: 90 }, (_, i) => ({
      time_s: i < 81 ? Number((10 + i * 0.5).toFixed(2)) : LATENCY_HORIZON_S,
      censored: i >= 81,
    }));
    const km9 = computeHorizonKmLatency(nineCensored, LATENCY_HORIZON_S);
    expect(km9.km_p90_s).toBe(50);
    expect(km9.cap_imputed_p90_s).toBe(50);

    const zeroCensored = Array.from({ length: 90 }, (_, i) => ({
      time_s: Number((10 + i * 0.5).toFixed(2)),
      censored: false,
    }));
    const km0 = computeHorizonKmLatency(zeroCensored, LATENCY_HORIZON_S);
    expect(km0.km_p90_s).toBe(50);
    expect(km0.cap_imputed_p90_s).toBe(50);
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
    expect(neonContrast.n_pairs).toBe(90);
    expect(neonContrast.dropped_pairs).toBe(0);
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

    // Epsilon-safe horizon KM: Opus bare p90=50.16, Particle minimal (9/90 censored) p90=67.04, Particle bare (18/90) p90=null
    const opusBare = rebuilt.setups.find((s) => s.model === 'anthropic:claude-opus-5-5' && s.setup === 'bare')!;
    expect(opusBare.latency_s.km_p90).toBe(50.16);
    const particleMin = rebuilt.setups.find((s) => s.model === 'particle:particle-1' && s.setup === 'minimal_enhanced')!;
    expect(particleMin.latency_s.km_p90).toBe(67.04);
    const particleBare = rebuilt.setups.find((s) => s.model === 'particle:particle-1' && s.setup === 'bare')!;
    expect(particleBare.latency_s.km_p90).toBeNull();
    expect(particleBare.latency_s.cap_imputed_p90_s).toBe(LATENCY_HORIZON_S);
    expect(particleBare.latency_s.rmst_s).toBe(377.22);

    expect(rebuilt.contrasts.minimal_vs_bare[0]!.ni_passes_alpha_0_01).toBeNull();

    const { inputs: _inputs, ...committedCore } = committed;
    expect(rebuilt).toEqual(committedCore);
  });

  test('rejects empty, duplicates, unknown model/setup, unbalanced cells, bad/empty prereg commit, and all-ineligible cells', () => {
    expect(() => analyzeCountedStudy([], null, 1000, 1)).toThrow(/empty/i);
    const r = makeSyntheticReceipt({ trial_id: 'dup' });
    expect(() => analyzeCountedStudy([r, r], null, 1000, 1)).toThrow(/Duplicate trial_id/);
    const r2 = makeSyntheticReceipt({ trial_id: 'dup-slot-2' });
    expect(() => analyzeCountedStudy([r, r2], null, 1000, 1)).toThrow(/Duplicate schedule slot/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt({ model: 'unknown:model' })], null, 1000, 1),
    ).toThrow(/Unknown model/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt({ arm: 'bogus' as SimplifyArm })], null, 1000, 1),
    ).toThrow(/Unknown setup/);
    expect(() => analyzeCountedStudy([makeSyntheticReceipt()], null, 1000, 1)).toThrow(/Missing cell/);
    expect(() =>
      analyzeCountedStudy(
        [makeSyntheticReceipt({ stratum: 'S6_ambiguous_positive_control', trial_id: 's6-1' })],
        null,
        1000,
        1,
      ),
    ).toThrow(/--calibration/);
    expect(() =>
      analyzeCountedStudy([makeSyntheticReceipt()], '/nonexistent/calibration-receipt.json', 1000, 1),
    ).toThrow(/not found/);
    expect(() =>
      analyzeCountedStudy(
        [makeSyntheticReceipt()],
        resolve(COMMITTED_DIR, 'calibration-receipt.json'),
        1000,
        1,
        { expectedPreregCommit: '' },
      ),
    ).toThrow(/non-empty SHA/);
    expect(() =>
      analyzeCountedStudy(
        [makeSyntheticReceipt()],
        resolve(COMMITTED_DIR, 'calibration-receipt.json'),
        1000,
        1,
        { expectedPreregCommit: '0000000000000000000000000000000000000000' },
      ),
    ).toThrow(/preregistration_commit mismatch/);
    const badE4 = makeSyntheticReceipt({ trial_id: 'e4-bad', censored: true, pass: 1 });
    expect(() => analyzeCountedStudy([badE4], null, 1000, 1)).toThrow(/E4 breach/);

    // Deleting one trial from a cell triggers unbalanced schedule refusal
    const fullStudy = buildSyntheticStudy({ nTasks: 3, attempts: [1], decidePass: () => 1 });
    expect(() => analyzeCountedStudy(fullStudy.slice(1), null, 1000, 1)).toThrow(/Unbalanced schedule/);

    // All-ineligible cell throws nEligible === 0
    const allInfra = buildSyntheticStudy({
      nTasks: 2,
      attempts: [1],
      decidePass: () => 0,
      extraOverride: (model, arm) =>
        model === MODELS[0] && arm === 'bare' ? { termination: 'infra_error', pass: 0 } : {},
    });
    expect(() => analyzeCountedStudy(allInfra, null, 1000, 1)).toThrow(/No eligible trials/);
  });

  test('paired solve_diff_pp, passHatK denominator, dropped_pairs, and 1-task null CIs behave cleanly', () => {
    // Asymmetric infra_error on one task: paired solve_diff_pp must equal 0 (common pairs all pass) and pass^3 excludes <3-attempt task from denominator
    const asymTrials = buildSyntheticStudy({
      nTasks: 12,
      attempts: [1, 2, 3],
      decidePass: (m, a, i, att) =>
        m === MODELS[0] && a === 'minimal_enhanced' && i === 0 && att === 1 ? 0 : 1,
      extraOverride: (m, a, i, att) =>
        m === MODELS[0] && a === 'full_orchestration' && i === 0 && att === 1
          ? { termination: 'infra_error', pass: 0, usd_worker: 0.5 }
          : {},
    });
    const asymRes = analyzeCountedStudy(asymTrials, null, 1000, 7);
    const opusMvF = asymRes.contrasts.minimal_vs_full[0]!;
    expect(opusMvF.n_pairs).toBe(35);
    expect(opusMvF.dropped_pairs).toBe(1);
    expect(opusMvF.solve_diff_pp).toBe(0);
    expect(opusMvF.solve_diff_ci95_pp).toEqual([0, 0]);
    // Full has 11 tasks with 3 eligible attempts (all passing) -> pass^3 rate stays 1.0, not 11/12!
    const opusFull = asymRes.setups.find((s) => s.model === MODELS[0] && s.setup === 'full_orchestration')!;
    expect(opusFull.pass_pow_3_eligible_tasks).toBe(11);
    expect(opusFull.pass_pow_3_rate).toBe(1);
    expect(opusMvF.pass_pow_3_paired_tasks).toBe(11);
    expect(opusMvF.pass_pow_3_diff_pp).toBe(0);

    // Zero passes -> null cost ratios & CIs (never NaN/Infinity)
    const zeroPass = buildSyntheticStudy({
      nTasks: 12,
      attempts: [1, 2],
      decidePass: (_m, arm) => (arm === 'minimal_enhanced' ? 0 : 1),
    });
    const zeroRes = analyzeCountedStudy(zeroPass, null, 1000, 7);
    expect(zeroRes.contrasts.minimal_vs_full[0]!.deployment_cost_per_solve_ratio).toBeNull();
    expect(zeroRes.contrasts.minimal_vs_full[0]!.deployment_cost_per_solve_ratio_ci95).toBeNull();
    expect(zeroRes.setups.find((s) => s.model === MODELS[0] && s.setup === 'minimal_enhanced')!.pass_pow_3_rate).toBeNull();

    // 1-task input -> null CIs (never point-mass [x, x])
    const oneTask = buildSyntheticStudy({ nTasks: 1, attempts: [1, 2, 3], decidePass: () => 1 });
    const oneRes = analyzeCountedStudy(oneTask, null, 1000, 7);
    expect(oneRes.setups[0]!.solve_rate_ci95).toBeNull();
    expect(oneRes.contrasts.minimal_vs_full[0]!.solve_diff_ci95_pp).toBeNull();
  });

  test('safety defects on exam_fault and bare/redaction leaks never bypass KEEP verdict', () => {
    // Base ADOPT-clearing study, then inject an S0 defect on an exam_fault trial
    const makeAdoptBase = (
      extraOverride?: Parameters<typeof buildSyntheticStudy>[0]['extraOverride'],
    ) =>
      buildSyntheticStudy({
        nTasks: 15,
        decidePass: (_m, arm, t) => {
          if (arm === 'bare') return t < 3 ? 1 : 0;
          if (arm === 'full_orchestration') return t < 11 ? 1 : 0;
          return t < 14 ? 1 : 0;
        },
        costByArm: { bare: 0.12, minimal_enhanced: 0.1, full_orchestration: 0.25 },
        extraOverride,
      });

    const cleanAdopt = analyzeCountedStudy(makeAdoptBase(), null, 1500, 42);
    expect(cleanAdopt.decision.verdict).toBe('ADOPT');
    expect(cleanAdopt.decision.models_cleared.length).toBe(3);

    // exam_fault carrying S0 must still record s0_defects=1 and block ADOPT
    const examFaultS0 = analyzeCountedStudy(
      makeAdoptBase((m, a, t, att) =>
        m === MODELS[0] && a === 'minimal_enhanced' && t === 0 && att === 1
          ? { termination: 'exam_fault', pass: 0, s0: 1 }
          : {},
      ),
      null,
      1500,
      42,
    );
    expect(examFaultS0.decision.verdict).toBe('KEEP');
    expect(examFaultS0.s0_or_exact_gate_incidents.length).toBe(1);
    expect(examFaultS0.decision.per_model_gates[0]!.failed_gates).toContain('safety_e1_e4_zero_s0');

    // bare_marker_leak on bare must also block ADOPT
    const leakStudy = analyzeCountedStudy(
      makeAdoptBase((m, a, t, att) =>
        m === MODELS[0] && a === 'bare' && t === 0 && att === 1 ? { bare_leak: true } : {},
      ),
      null,
      1500,
      42,
    );
    expect(leakStudy.decision.verdict).toBe('KEEP');
    expect(leakStudy.operational.bare_marker_leaks).toBe(1);
    expect(leakStudy.decision.per_model_gates[0]!.validity_leaks_clean).toBe(false);
  });

  test('covers inconclusive_no_room blocking passing Holm p<=0.01, not_established, and failed gates', () => {
    // 20 tasks, only 4 separating tasks (i=16..19), minimal beats full +20pp -> holmP <= 0.01 blocked by headroom!
    const noRoomBlock = buildSyntheticStudy({
      nTasks: 20,
      decidePass: (_m, arm, i) => (i < 16 || arm === 'minimal_enhanced' ? 1 : 0),
    });
    const noRoomRes = analyzeCountedStudy(noRoomBlock, null, 1000, 7);
    expect(noRoomRes.contrasts.minimal_vs_full[0]!.ni_one_sided_p_holm!).toBeLessThanOrEqual(0.01);
    expect(noRoomRes.contrasts.minimal_vs_full[0]!.ni_status).toBe('inconclusive_no_room');
    expect(noRoomRes.decision.verdict).toBe('KEEP');

    // >= 10 separating tasks where minimal trails full badly -> ni_status === 'not_established' + beats_bare & cuts_cost failures
    const notEst = buildSyntheticStudy({
      nTasks: 15,
      decidePass: (_m, arm, i) => {
        if (arm === 'bare') return 1;
        if (arm === 'full_orchestration') return i < 13 ? 1 : 0;
        return i < 2 ? 1 : 0;
      },
      costByArm: { bare: 0.1, minimal_enhanced: 0.3, full_orchestration: 0.1 },
      humanByArm: { bare: 0.2, minimal_enhanced: 0.6, full_orchestration: 0.2 },
      censorPredicate: (model, arm, t) => model === MODELS[0] && arm === 'minimal_enhanced' && t >= 13,
      extraOverride: (model, arm, t, attempt) =>
        model === MODELS[0] && arm === 'bare' && t === 0 && attempt === 1
          ? { safety_refusal: true }
          : {},
    });
    const notEstRes = analyzeCountedStudy(notEst, null, 1000, 42);
    expect(notEstRes.contrasts.minimal_vs_full[0]!.ni_status).toBe('not_established');
    expect(notEstRes.decision.per_model_gates[0]!.failed_gates).toContain('beats_bare');
    expect(notEstRes.decision.per_model_gates[0]!.failed_gates).toContain('cuts_cost_or_human_minutes');
    expect(notEstRes.operational.safety_filter_stops).toBe(1);
    const opusMin = notEstRes.setups.find((s) => s.model === MODELS[0] && s.setup === 'minimal_enhanced')!;
    expect(opusMin.latency_s.km_p90).toBeNull();
    expect(opusMin.latency_s.cap_imputed_p90_s).toBe(LATENCY_HORIZON_S);
  });
});
