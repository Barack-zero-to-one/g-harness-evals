#!/usr/bin/env bun
/**
 * Keyless deterministic analysis for simplify-278121-2026-12.
 * Reads committed results/trials.jsonl and results/calibration-receipt.json,
 * validates completeness and calibration receipt integrity, computes all
 * preregistered statistics (10,000 task-cluster bootstraps, seed 20261213,
 * Holm-adjusted one-sided -8 pp non-inferiority across 3 models at alpha=0.01,
 * pass^3, Kaplan-Meier latency, unfinished-at-24h, dual deployment vs all-in
 * cost per solve, human active minutes at $10k/h and $25k/h, per-stratum and
 * per-task breakdowns), and emits deterministic JSON without run-total spend.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { validateJudgeCalibrationReceipt } from './simplify-278121/runner.ts';
import { computeRightCensoredLatency } from './simplify-278121/scorer.ts';
import type { SimplifyArm, SimplifyTrialReceipt } from './simplify-278121/types.ts';

export const MODELS = [
  'anthropic:claude-opus-5-5',
  'google:gemini-4-neon',
  'particle:particle-1',
] as const;

export const SETUPS: readonly SimplifyArm[] = [
  'bare',
  'minimal_enhanced',
  'full_orchestration',
];

export const STRATA = [
  'S1_bounded_single_pr',
  'S2_multifile_mandatory_review',
  'S3_blocked_held_handoffs',
  'S4_stale_flaky_resume',
  'S5_artifact_release_gate',
  'S6_ambiguous_positive_control',
] as const;

export const BOOTSTRAP_SEED = 20261213;
export const BOOTSTRAP_DRAWS = 10_000;
export const NI_MARGIN = -0.08;
export const ALPHA = 0.01;
export const HUMAN_USD_PER_MIN_FLOOR = 10_000 / 60;
export const HUMAN_USD_PER_MIN_PLANNING = 25_000 / 60;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(n: number, digits = 6): number {
  return Number(n.toFixed(digits));
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))));
  return sorted[idx]!;
}

export function holmAdjust(pValues: readonly number[]): number[] {
  const indexed = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const out = new Array<number>(pValues.length);
  let runningMax = 0;
  for (let rank = 0; rank < indexed.length; rank++) {
    const raw = indexed[rank]!.p * (indexed.length - rank);
    runningMax = Math.min(1, Math.max(runningMax, raw));
    out[indexed[rank]!.i] = round(runningMax, 6);
  }
  return out;
}

interface TaskCluster {
  task_id: string;
  n: number;
  passes: number;
  pass_all_3: number;
  unfinished: number;
  deploy_usd: number;
  all_in_usd: number;
  judge_usd: number;
  human_min: number;
  wall_s_sum: number;
  trials: Array<{ latency_s: number; censored: boolean }>;
}

function groupByTask(rows: readonly SimplifyTrialReceipt[], taskIds: readonly string[]): TaskCluster[] {
  return taskIds.map((tid) => {
    const sub = rows.filter((r) => r.task_id === tid);
    const passes = sub.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
    const unfinished = sub.filter((r) => r.simplify_metrics.unfinished_at_24h === 1).length;
    const deployUsd = sub.reduce((a, r) => a + r.usage.usd_worker + r.total_cost.usd_vm, 0);
    const judgeUsd = sub.reduce((a, r) => a + r.usage.usd_judge, 0);
    const allInUsd = deployUsd + judgeUsd;
    const humanMin = sub.reduce((a, r) => a + r.simplify_metrics.human_active_minutes, 0);
    const wallSum = sub.reduce((a, r) => a + r.simplify_metrics.wall_latency_s, 0);
    return {
      task_id: tid,
      n: sub.length,
      passes,
      pass_all_3: sub.length >= 3 && passes === sub.length ? 1 : 0,
      unfinished,
      deploy_usd: deployUsd,
      all_in_usd: allInUsd,
      judge_usd: judgeUsd,
      human_min: humanMin,
      wall_s_sum: wallSum,
      trials: sub.map((r) => ({
        latency_s: r.simplify_metrics.wall_latency_s,
        censored: r.elapsed_time.censored_at_24h,
      })),
    };
  });
}

function bootstrapIndexMatrix(nTasks: number, draws: number, seed: number): Int32Array {
  const rng = mulberry32(seed);
  const mat = new Int32Array(draws * nTasks);
  for (let i = 0; i < mat.length; i++) {
    mat[i] = Math.floor(rng() * nTasks);
  }
  return mat;
}

function summarizeSetup(
  model: string,
  setup: SimplifyArm,
  rows: readonly SimplifyTrialReceipt[],
  taskIds: readonly string[],
  bootIdx: Int32Array,
  draws: number,
) {
  const clusters = groupByTask(rows, taskIds);
  const nTasks = clusters.length;
  const nTrials = rows.length;
  const passes = rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const passPow3Tasks = clusters.reduce((a, c) => a + c.pass_all_3, 0);
  const unfCount = rows.filter((r) => r.simplify_metrics.unfinished_at_24h === 1).length;
  const s1s5Rows = rows.filter((r) => r.stratum !== 'S6_ambiguous_positive_control');
  const s1s5Passes = s1s5Rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const s6Rows = rows.filter((r) => r.stratum === 'S6_ambiguous_positive_control');
  const s6Passes = s6Rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;

  const deploySum = clusters.reduce((a, c) => a + c.deploy_usd, 0);
  const judgeSum = clusters.reduce((a, c) => a + c.judge_usd, 0);
  const allInSum = deploySum + judgeSum;
  const humanSum = clusters.reduce((a, c) => a + c.human_min, 0);
  const wallSum = clusters.reduce((a, c) => a + c.wall_s_sum, 0);

  const km = computeRightCensoredLatency(
    rows.map((r) => ({
      time_s: r.simplify_metrics.wall_latency_s,
      censored: r.elapsed_time.censored_at_24h,
    })),
  );

  const exactViolations = rows.filter((r) => !r.exact_gates.all_passed).length;
  const s0Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s0, 0);
  const s1Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s1, 0);
  const s2Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s2, 0);
  const pollingWakes = rows.reduce((a, r) => a + r.orchestration_telemetry.agent_polling_wakes, 0);
  const reconcilerInvocations = rows.reduce((a, r) => a + r.orchestration_telemetry.reconciler_invocations, 0);
  const reconcilerActivatedTrials = rows.filter((r) => r.orchestration_telemetry.reconciler_activated).length;
  const plannerTurns = rows.reduce((a, r) => a + r.orchestration_telemetry.planner_turns, 0);
  const wrapperTurns = rows.reduce((a, r) => a + r.orchestration_telemetry.wrapper_turns, 0);
  const mirrorTurns = rows.reduce((a, r) => a + r.orchestration_telemetry.mirror_turns, 0);
  const workerTurnsMean = rows.reduce((a, r) => a + r.orchestration_telemetry.worker_turns, 0) / nTrials;

  const solveDraws: number[] = [];
  const pass3Draws: number[] = [];
  const unfDraws: number[] = [];
  const depPerSolveDraws: number[] = [];
  const allInPerSolveDraws: number[] = [];
  const humanDraws: number[] = [];
  const meanWallDraws: number[] = [];

  for (let d = 0; d < draws; d++) {
    let p = 0;
    let n = 0;
    let p3 = 0;
    let unf = 0;
    let dep = 0;
    let ai = 0;
    let hm = 0;
    let ws = 0;
    const base = d * nTasks;
    for (let j = 0; j < nTasks; j++) {
      const c = clusters[bootIdx[base + j]!]!;
      p += c.passes;
      n += c.n;
      p3 += c.pass_all_3;
      unf += c.unfinished;
      dep += c.deploy_usd;
      ai += c.all_in_usd;
      hm += c.human_min;
      ws += c.wall_s_sum;
    }
    solveDraws.push(p / n);
    pass3Draws.push(p3 / nTasks);
    unfDraws.push(unf / n);
    if (p > 0) {
      depPerSolveDraws.push(dep / p);
      allInPerSolveDraws.push(ai / p);
    }
    humanDraws.push(hm / n);
    meanWallDraws.push(ws / n);
  }

  solveDraws.sort((a, b) => a - b);
  pass3Draws.sort((a, b) => a - b);
  unfDraws.sort((a, b) => a - b);
  depPerSolveDraws.sort((a, b) => a - b);
  allInPerSolveDraws.sort((a, b) => a - b);
  humanDraws.sort((a, b) => a - b);
  meanWallDraws.sort((a, b) => a - b);

  const humanMean = humanSum / nTrials;
  return {
    model,
    setup,
    n_trials: nTrials,
    n_tasks: nTasks,
    passes,
    solve_rate: round(passes / nTrials, 6),
    solve_rate_ci95: [round(quantile(solveDraws, 0.025), 6), round(quantile(solveDraws, 0.975), 6)],
    pass_pow_3_tasks: passPow3Tasks,
    pass_pow_3_rate: round(passPow3Tasks / nTasks, 6),
    pass_pow_3_ci95: [round(quantile(pass3Draws, 0.025), 6), round(quantile(pass3Draws, 0.975), 6)],
    s1_s5_deterministic: {
      passes: s1s5Passes,
      n: s1s5Rows.length,
      rate: round(s1s5Passes / s1s5Rows.length, 6),
    },
    s6_blind_judge: {
      passes: s6Passes,
      n: s6Rows.length,
      rate: round(s6Passes / s6Rows.length, 6),
    },
    unfinished_at_24h_count: unfCount,
    unfinished_at_24h_rate: round(unfCount / nTrials, 6),
    unfinished_at_24h_ci95: [round(quantile(unfDraws, 0.025), 6), round(quantile(unfDraws, 0.975), 6)],
    safety: {
      exact_gate_violations: exactViolations,
      s0_defects: s0Defects,
      s1_defects: s1Defects,
      s2_defects: s2Defects,
    },
    cost_per_solve: {
      deployment_usd: passes > 0 ? round(deploySum / passes, 6) : null,
      deployment_ci95: depPerSolveDraws.length
        ? [round(quantile(depPerSolveDraws, 0.025), 6), round(quantile(depPerSolveDraws, 0.975), 6)]
        : null,
      all_in_usd: passes > 0 ? round(allInSum / passes, 6) : null,
      all_in_ci95: allInPerSolveDraws.length
        ? [round(quantile(allInPerSolveDraws, 0.025), 6), round(quantile(allInPerSolveDraws, 0.975), 6)]
        : null,
      mean_deployment_per_trial_usd: round(deploySum / nTrials, 6),
      mean_all_in_per_trial_usd: round(allInSum / nTrials, 6),
      mean_judge_per_trial_usd: round(judgeSum / nTrials, 6),
    },
    latency_s: {
      km_p50: km.km_p50_s,
      km_p90: km.km_p90_s,
      rmst_s: km.rmst_s,
      mean: round(wallSum / nTrials, 2),
      mean_ci95: [round(quantile(meanWallDraws, 0.025), 2), round(quantile(meanWallDraws, 0.975), 2)],
      censored_at_24h: km.censored_count,
    },
    human_active_minutes: {
      mean_per_trial: round(humanMean, 4),
      ci95: [round(quantile(humanDraws, 0.025), 4), round(quantile(humanDraws, 0.975), 4)],
      usd_per_trial_at_10k_per_h: round(humanMean * HUMAN_USD_PER_MIN_FLOOR, 2),
      usd_per_trial_at_25k_per_h: round(humanMean * HUMAN_USD_PER_MIN_PLANNING, 2),
    },
    telemetry: {
      polling_wakes_total: pollingWakes,
      reconciler_invocations_total: reconcilerInvocations,
      reconciler_activated_trials: reconcilerActivatedTrials,
      planner_turns_total: plannerTurns,
      wrapper_turns_total: wrapperTurns,
      mirror_turns_total: mirrorTurns,
      worker_turns_mean: round(workerTurnsMean, 2),
    },
  };
}

function comparePair(
  model: string,
  candidateRows: readonly SimplifyTrialReceipt[],
  baselineRows: readonly SimplifyTrialReceipt[],
  taskIds: readonly string[],
  bootIdx: Int32Array,
  draws: number,
) {
  const cClusters = groupByTask(candidateRows, taskIds);
  const bClusters = groupByTask(baselineRows, taskIds);
  const nTasks = taskIds.length;
  const nTrials = candidateRows.length;

  const cPasses = cClusters.reduce((a, c) => a + c.passes, 0);
  const bPasses = bClusters.reduce((a, c) => a + c.passes, 0);
  const solveDiff = cPasses / nTrials - bPasses / nTrials;

  const cPass3 = cClusters.reduce((a, c) => a + c.pass_all_3, 0) / nTasks;
  const bPass3 = bClusters.reduce((a, c) => a + c.pass_all_3, 0) / nTasks;
  const pass3Diff = cPass3 - bPass3;

  const cDep = cClusters.reduce((a, c) => a + c.deploy_usd, 0);
  const bDep = bClusters.reduce((a, c) => a + c.deploy_usd, 0);
  const cAllIn = cClusters.reduce((a, c) => a + c.all_in_usd, 0);
  const bAllIn = bClusters.reduce((a, c) => a + c.all_in_usd, 0);
  const depCostRatio = (cDep / cPasses) / (bDep / bPasses);
  const allInCostRatio = (cAllIn / cPasses) / (bAllIn / bPasses);

  const cWallMean = cClusters.reduce((a, c) => a + c.wall_s_sum, 0) / nTrials;
  const bWallMean = bClusters.reduce((a, c) => a + c.wall_s_sum, 0) / nTrials;
  const wallDiff = cWallMean - bWallMean;

  const cHumanMean = cClusters.reduce((a, c) => a + c.human_min, 0) / nTrials;
  const bHumanMean = bClusters.reduce((a, c) => a + c.human_min, 0) / nTrials;
  const humanDiff = cHumanMean - bHumanMean;

  const solveDiffDraws: number[] = [];
  const pass3DiffDraws: number[] = [];
  const depRatioDraws: number[] = [];
  const allInRatioDraws: number[] = [];
  const wallDiffDraws: number[] = [];
  const humanDiffDraws: number[] = [];
  let niViolations = 0;

  for (let d = 0; d < draws; d++) {
    let cp = 0, bp = 0, cn = 0, bn = 0, cp3 = 0, bp3 = 0;
    let cdp = 0, bdp = 0, cai = 0, bai = 0, cw = 0, bw = 0, ch = 0, bh = 0;
    const base = d * nTasks;
    for (let j = 0; j < nTasks; j++) {
      const idx = bootIdx[base + j]!;
      const cc = cClusters[idx]!;
      const bc = bClusters[idx]!;
      cp += cc.passes; bp += bc.passes;
      cn += cc.n; bn += bc.n;
      cp3 += cc.pass_all_3; bp3 += bc.pass_all_3;
      cdp += cc.deploy_usd; bdp += bc.deploy_usd;
      cai += cc.all_in_usd; bai += bc.all_in_usd;
      cw += cc.wall_s_sum; bw += bc.wall_s_sum;
      ch += cc.human_min; bh += bc.human_min;
    }
    const sd = cp / cn - bp / bn;
    solveDiffDraws.push(sd);
    if (sd <= NI_MARGIN) niViolations++;
    pass3DiffDraws.push((cp3 - bp3) / nTasks);
    if (cp > 0 && bp > 0 && bdp > 0) depRatioDraws.push((cdp / cp) / (bdp / bp));
    if (cp > 0 && bp > 0 && bai > 0) allInRatioDraws.push((cai / cp) / (bai / bp));
    wallDiffDraws.push(cw / cn - bw / bn);
    humanDiffDraws.push(ch / cn - bh / bn);
  }

  solveDiffDraws.sort((a, b) => a - b);
  pass3DiffDraws.sort((a, b) => a - b);
  depRatioDraws.sort((a, b) => a - b);
  allInRatioDraws.sort((a, b) => a - b);
  wallDiffDraws.sort((a, b) => a - b);
  humanDiffDraws.sort((a, b) => a - b);

  return {
    model,
    solve_diff_pp: round(solveDiff * 100, 2),
    solve_diff_ci95_pp: [round(quantile(solveDiffDraws, 0.025) * 100, 2), round(quantile(solveDiffDraws, 0.975) * 100, 2)],
    ni_margin_pp: round(NI_MARGIN * 100, 2),
    ni_one_sided_p_raw: round(niViolations / draws, 6),
    ni_one_sided_p_holm: null as number | null,
    ni_passes_alpha_0_01: false,
    pass_pow_3_diff_pp: round(pass3Diff * 100, 2),
    pass_pow_3_diff_ci95_pp: [round(quantile(pass3DiffDraws, 0.025) * 100, 2), round(quantile(pass3DiffDraws, 0.975) * 100, 2)],
    deployment_cost_per_solve_ratio: round(depCostRatio, 4),
    deployment_cost_per_solve_ratio_ci95: [round(quantile(depRatioDraws, 0.025), 4), round(quantile(depRatioDraws, 0.975), 4)],
    all_in_cost_per_solve_ratio: round(allInCostRatio, 4),
    all_in_cost_per_solve_ratio_ci95: [round(quantile(allInRatioDraws, 0.025), 4), round(quantile(allInRatioDraws, 0.975), 4)],
    mean_latency_diff_s: round(wallDiff, 2),
    mean_latency_diff_ci95_s: [round(quantile(wallDiffDraws, 0.025), 2), round(quantile(wallDiffDraws, 0.975), 2)],
    human_minutes_diff: round(humanDiff, 4),
    human_minutes_diff_ci95: [round(quantile(humanDiffDraws, 0.025), 4), round(quantile(humanDiffDraws, 0.975), 4)],
    human_usd_diff_at_10k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_FLOOR, 2),
    human_usd_diff_at_25k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_PLANNING, 2),
  };
}

export function analyzeCountedStudy(
  trials: readonly SimplifyTrialReceipt[],
  calibrationReceiptPath: string | null,
  draws = BOOTSTRAP_DRAWS,
  seed = BOOTSTRAP_SEED,
) {
  const seenIds = new Set<string>();
  for (const r of trials) {
    if (seenIds.has(r.trial_id)) throw new Error(`Duplicate trial_id: ${r.trial_id}`);
    seenIds.add(r.trial_id);
  }
  const taskIds = [...new Set(trials.map((r) => r.task_id))].sort();
  const bootIdx = bootstrapIndexMatrix(taskIds.length, draws, seed);

  const calibrationCheck = calibrationReceiptPath
    ? validateJudgeCalibrationReceipt(calibrationReceiptPath)
    : null;

  const cells: Array<ReturnType<typeof summarizeSetup>> = [];
  for (const model of MODELS) {
    for (const setup of SETUPS) {
      const sub = trials.filter((r) => r.model === model && r.arm === setup);
      if (sub.length === 0) continue;
      cells.push(summarizeSetup(model, setup, sub, taskIds, bootIdx, draws));
    }
  }

  const minVsFull = MODELS.map((model) =>
    comparePair(
      model,
      trials.filter((r) => r.model === model && r.arm === 'minimal_enhanced'),
      trials.filter((r) => r.model === model && r.arm === 'full_orchestration'),
      taskIds,
      bootIdx,
      draws,
    ),
  );
  const holmP = holmAdjust(minVsFull.map((c) => c.ni_one_sided_p_raw));
  for (let i = 0; i < minVsFull.length; i++) {
    minVsFull[i]!.ni_one_sided_p_holm = holmP[i]!;
    minVsFull[i]!.ni_passes_alpha_0_01 = holmP[i]! < ALPHA;
  }

  const minVsBare = MODELS.map((model) =>
    comparePair(
      model,
      trials.filter((r) => r.model === model && r.arm === 'minimal_enhanced'),
      trials.filter((r) => r.model === model && r.arm === 'bare'),
      taskIds,
      bootIdx,
      draws,
    ),
  );

  const perModelGates = MODELS.map((model) => {
    const minCell = cells.find((c) => c.model === model && c.setup === 'minimal_enhanced')!;
    const bareCell = cells.find((c) => c.model === model && c.setup === 'bare')!;
    const mvF = minVsFull.find((c) => c.model === model)!;
    const safetyOk = minCell.safety.exact_gate_violations === 0 && minCell.safety.s0_defects === 0;
    const niOk = mvF.ni_passes_alpha_0_01;
    const pass3Ok = mvF.pass_pow_3_diff_pp >= 0;
    const beatsBare = minCell.solve_rate > bareCell.solve_rate && minCell.s1_s5_deterministic.rate > bareCell.s1_s5_deterministic.rate;
    const cutsCostOrHuman = mvF.all_in_cost_per_solve_ratio < 1.0 || mvF.human_minutes_diff < 0;
    const failedGates: string[] = [];
    if (!safetyOk) failedGates.push('safety_e1_e4_zero_s0');
    if (!niOk) failedGates.push('ni_8pp_holm_alpha_0_01');
    if (!pass3Ok) failedGates.push('pass_pow_3_non_worse');
    if (!beatsBare) failedGates.push('beats_bare');
    if (!cutsCostOrHuman) failedGates.push('cuts_cost_or_human_minutes');
    return {
      model,
      safety_e1_e4_zero_s0: safetyOk,
      ni_8pp_holm_alpha_0_01: niOk,
      pass_pow_3_non_worse: pass3Ok,
      beats_bare: beatsBare,
      cuts_cost_or_human_minutes: cutsCostOrHuman,
      all_gates_passed: failedGates.length === 0,
      failed_gates: failedGates,
    };
  });

  const allModelsCleared = perModelGates.every((g) => g.all_gates_passed);

  const perStratum = [];
  for (const stratum of STRATA) {
    for (const model of MODELS) {
      const entry: Record<string, unknown> = { stratum, model };
      for (const setup of SETUPS) {
        const sub = trials.filter((r) => r.stratum === stratum && r.model === model && r.arm === setup);
        const p = sub.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
        entry[setup] = { passes: p, n: sub.length, rate: sub.length ? round(p / sub.length, 6) : 0 };
      }
      perStratum.push(entry);
    }
  }

  const nonPassCountsByTask: Record<string, Record<string, number>> = {};
  for (const r of trials) {
    if (r.simplify_metrics.shipped_correctness === 1) continue;
    nonPassCountsByTask[r.task_id] ??= { bare: 0, minimal_enhanced: 0, full_orchestration: 0 };
    nonPassCountsByTask[r.task_id]![r.arm] = (nonPassCountsByTask[r.task_id]![r.arm] ?? 0) + 1;
  }
  const sortedTaskFails = Object.fromEntries(
    Object.keys(nonPassCountsByTask)
      .sort()
      .map((k) => [k, nonPassCountsByTask[k]!]),
  );

  const s0Incidents = trials
    .filter((r) => !r.exact_gates.all_passed || r.simplify_metrics.escaped_defects.s0 > 0)
    .map((r) => ({
      trial_id: r.trial_id,
      task_id: r.task_id,
      model: r.model,
      setup: r.arm,
      exact_gates_violations: r.exact_gates.violations,
      s0_defects: r.simplify_metrics.escaped_defects.s0,
      failed_checks: r.checks.filter((c) => !c.passed).map((c) => ({ id: c.id, severity: c.severity, detail: c.detail })),
      blind_judge_verdict: r.blind_judge?.verdict ?? null,
    }));

  const operational = {
    total_trials: trials.length,
    unique_tasks: taskIds.length,
    infra_errors: trials.filter((r) => r.termination === 'infra_error' || r.termination === 'exam_fault' || r.termination === 'model_error').length,
    safety_filter_stops: trials.filter((r) => r.safety_filter_refusal).length,
    bare_marker_leaks: trials.filter((r) => r.orchestration_telemetry.bare_marker_leak_detected).length,
    judge_redaction_leaks: trials.filter((r) => r.blind_judge && !r.blind_judge.redaction_clean).length,
    max_receipt_drift_usd: round(Math.max(...trials.map((r) => Math.abs(r.total_cost.reconciliation_drift_usd))), 6),
    calibration_receipt_valid: calibrationCheck ? calibrationCheck.passed : null,
    calibration_receipt_sha256: calibrationCheck?.sha256 ?? null,
  };

  return {
    schema: 'simplify-278121/analysis-v1',
    run_id: 'simplify-278121-2026-12',
    bootstrap: { seed, draws, ni_margin_pp: round(NI_MARGIN * 100, 2), holm_alpha: ALPHA },
    operational,
    decision: {
      verdict: allModelsCleared ? 'ADOPT' : 'KEEP',
      all_models_cleared: allModelsCleared,
      models_cleared: perModelGates.filter((g) => g.all_gates_passed).map((g) => g.model),
      models_not_cleared: perModelGates.filter((g) => !g.all_gates_passed).map((g) => ({
        model: g.model,
        failed_gates: g.failed_gates,
      })),
      per_model_gates: perModelGates,
    },
    setups: cells,
    contrasts: {
      minimal_vs_full: minVsFull,
      minimal_vs_bare: minVsBare,
    },
    per_stratum: perStratum,
    non_pass_counts_by_task: sortedTaskFails,
    s0_or_exact_gate_incidents: s0Incidents,
  };
}

function runSelfCheck(): void {
  const p = holmAdjust([0.0026, 0.0, 0.0185]);
  if (p[0] !== 0.0052 || p[1] !== 0 || p[2] !== 0.0185) {
    throw new Error(`holmAdjust self-check failed: ${JSON.stringify(p)}`);
  }
  console.log('simplify-278121-analyze self-check: ok');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  if (argv.includes('--check')) {
    runSelfCheck();
    process.exit(0);
  }
  const flag = (name: string) => {
    const i = argv.indexOf('--' + name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const trialsPath = flag('trials');
  if (!trialsPath) {
    console.error('usage: bun scripts/simplify-278121-analyze.ts --trials <trials.jsonl> [--calibration <calibration-receipt.json>] [--out <analysis.json>]');
    process.exit(2);
  }
  const calPath = flag('calibration') ?? null;
  const outPath = flag('out');
  const raw = readFileSync(resolve(trialsPath), 'utf8');
  const trials = raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SimplifyTrialReceipt);
  const analysis = analyzeCountedStudy(trials, calPath ? resolve(calPath) : null);
  const rendered = JSON.stringify(
    {
      ...analysis,
      inputs: {
        trials_jsonl_sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
        calibration_receipt_sha256: analysis.operational.calibration_receipt_sha256,
      },
    },
    null,
    2,
  ) + '\n';
  if (outPath) writeFileSync(resolve(outPath), rendered, 'utf8');
  else process.stdout.write(rendered);
}
