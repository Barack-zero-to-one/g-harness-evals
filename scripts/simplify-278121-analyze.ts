#!/usr/bin/env bun
/**
 * Keyless deterministic analysis for simplify-278121-2026-12.
 * Reads committed results/trials.jsonl and results/calibration-receipt.json,
 * validates denominator integrity, completeness, and calibration receipt,
 * computes preregistered statistics using canonical runner/stats/paired.ts
 * (clusteredPairedDelta, nonInferiorityP, superiorityP, holmAdjusted) and
 * runner/stats/headroom.ts (runHeadroom, pairHeadroom, noRoomReason),
 * plus horizon-censored (1800s) Kaplan-Meier latency and RMST, pass^3,
 * dual deployment vs all-in cost per solve, and human active minutes at
 * $10k/h and $25k/h, and emits deterministic JSON without run-total spend.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  clusteredPairedDelta,
  holmAdjusted,
  nonInferiorityP,
  superiorityP,
  type PairedItem,
} from '../runner/stats/paired.ts';
import {
  noRoomReason,
  pairHeadroom,
  runCanTellApart,
  runHeadroom,
} from '../runner/stats/headroom.ts';
import { validateJudgeCalibrationReceipt } from './simplify-278121/runner.ts';
import {
  assertDenominatorIntegrity,
  computeRightCensoredLatency,
  isEligibleReceipt,
} from './simplify-278121/scorer.ts';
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

export const PINNED_PREREG_COMMIT = 'a9fcf607f7cd4628b2c30ceb06a214f928684d16';
export const BOOTSTRAP_SEED = 20261213;
export const BOOTSTRAP_DRAWS = 10_000;
export const NI_MARGIN = -0.08;
export const ALPHA = 0.01;
export const HEADROOM_MIN_TASKS = 10;
export const LATENCY_HORIZON_S = 1800;
export const HUMAN_USD_PER_MIN_FLOOR = 10_000 / 60;
export const HUMAN_USD_PER_MIN_PLANNING = 25_000 / 60;

const VALID_MODELS = new Set<string>(MODELS);
const VALID_SETUPS = new Set<string>(SETUPS);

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

/**
 * Canonical Holm-Bonferroni adjustment mapping null (degenerate / no-variation)
 * p-values to 1 per runner/stats/gates.ts before delegating to holmAdjusted().
 */
export function holmAdjust(pValues: ReadonlyArray<number | null>): number[] {
  if (pValues.length === 0) return [];
  const normalized = pValues.map((p) => (p === null ? 1 : p));
  return holmAdjusted(normalized).map((p) => round(p, 6));
}

interface TaskCluster {
  task_id: string;
  n_total: number;
  n_eligible: number;
  passes: number;
  pass_all_3: number;
  unfinished: number;
  deploy_usd: number;
  all_in_usd: number;
  judge_usd: number;
  human_min: number;
  completed_count: number;
  completed_wall_s_sum: number;
  cap_imputed_wall_s_sum: number;
}

function groupByTask(rows: readonly SimplifyTrialReceipt[], taskIds: readonly string[]): TaskCluster[] {
  return taskIds.map((tid) => {
    const subAll = rows.filter((r) => r.task_id === tid);
    const subElig = subAll.filter(isEligibleReceipt);
    const passes = subElig.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
    const unfinished = subElig.filter((r) => r.simplify_metrics.unfinished_at_24h === 1).length;
    // Keep all paid spend (including infra/model errors) in cost totals per scorer.ts & CLAUDE.md
    const deployUsd = subAll.reduce((a, r) => a + r.usage.usd_worker + r.total_cost.usd_vm, 0);
    const judgeUsd = subAll.reduce((a, r) => a + r.usage.usd_judge, 0);
    const allInUsd = deployUsd + judgeUsd;
    const humanMin = subElig.reduce((a, r) => a + r.simplify_metrics.human_active_minutes, 0);
    const completedRows = subElig.filter((r) => !r.elapsed_time.censored_at_24h);
    const completedWallSum = completedRows.reduce((a, r) => a + r.simplify_metrics.wall_latency_s, 0);
    const capImputedWallSum = subElig.reduce(
      (a, r) => a + (r.elapsed_time.censored_at_24h ? LATENCY_HORIZON_S : r.simplify_metrics.wall_latency_s),
      0,
    );
    return {
      task_id: tid,
      n_total: subAll.length,
      n_eligible: subElig.length,
      passes,
      pass_all_3: subElig.length >= 3 && passes === subElig.length ? 1 : 0,
      unfinished,
      deploy_usd: deployUsd,
      all_in_usd: allInUsd,
      judge_usd: judgeUsd,
      human_min: humanMin,
      completed_count: completedRows.length,
      completed_wall_s_sum: completedWallSum,
      cap_imputed_wall_s_sum: capImputedWallSum,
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

function horizonLatencyInputs(rows: readonly SimplifyTrialReceipt[]) {
  return rows.map((r) => ({
    time_s: r.elapsed_time.censored_at_24h ? LATENCY_HORIZON_S : r.simplify_metrics.wall_latency_s,
    censored: r.elapsed_time.censored_at_24h,
  }));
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
  const nTrialsTotal = rows.length;
  const eligRows = rows.filter(isEligibleReceipt);
  const nEligible = eligRows.length;
  if (nEligible === 0) {
    throw new Error(`No eligible trials for ${model} / ${setup} (total=${nTrialsTotal})`);
  }

  const passes = eligRows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const passPow3Tasks = clusters.reduce((a, c) => a + c.pass_all_3, 0);
  const unfCount = eligRows.filter((r) => r.simplify_metrics.unfinished_at_24h === 1).length;
  const s1s5Rows = eligRows.filter((r) => r.stratum !== 'S6_ambiguous_positive_control');
  const s1s5Passes = s1s5Rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const s6Rows = eligRows.filter((r) => r.stratum === 'S6_ambiguous_positive_control');
  const s6Passes = s6Rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;

  const deploySum = clusters.reduce((a, c) => a + c.deploy_usd, 0);
  const judgeSum = clusters.reduce((a, c) => a + c.judge_usd, 0);
  const allInSum = deploySum + judgeSum;
  const humanSum = clusters.reduce((a, c) => a + c.human_min, 0);
  const completedCount = clusters.reduce((a, c) => a + c.completed_count, 0);
  const completedWallSum = clusters.reduce((a, c) => a + c.completed_wall_s_sum, 0);
  const capImputedWallSum = clusters.reduce((a, c) => a + c.cap_imputed_wall_s_sum, 0);

  // Horizon-censored KM: unfinished-at-24h trials stay at risk through LATENCY_HORIZON_S (1800s)
  const km = computeRightCensoredLatency(horizonLatencyInputs(eligRows), LATENCY_HORIZON_S);

  const exactViolations = eligRows.filter((r) => !r.exact_gates.all_passed).length;
  const s0Defects = eligRows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s0, 0);
  const s1Defects = eligRows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s1, 0);
  const s2Defects = eligRows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s2, 0);
  const pollingWakes = eligRows.reduce((a, r) => a + r.orchestration_telemetry.agent_polling_wakes, 0);
  const reconcilerInvocations = eligRows.reduce((a, r) => a + r.orchestration_telemetry.reconciler_invocations, 0);
  const reconcilerActivatedTrials = eligRows.filter((r) => r.orchestration_telemetry.reconciler_activated).length;
  const plannerTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.planner_turns, 0);
  const wrapperTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.wrapper_turns, 0);
  const mirrorTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.mirror_turns, 0);
  const workerTurnsMean = eligRows.reduce((a, r) => a + r.orchestration_telemetry.worker_turns, 0) / nEligible;

  const solveDraws: number[] = [];
  const pass3Draws: number[] = [];
  const unfDraws: number[] = [];
  const depPerSolveDraws: number[] = [];
  const allInPerSolveDraws: number[] = [];
  const humanDraws: number[] = [];
  const completedWallDraws: number[] = [];
  const capImputedWallDraws: number[] = [];

  for (let d = 0; d < draws; d++) {
    let p = 0;
    let n = 0;
    let p3 = 0;
    let unf = 0;
    let dep = 0;
    let ai = 0;
    let hm = 0;
    let compN = 0;
    let compW = 0;
    let capW = 0;
    const base = d * nTasks;
    for (let j = 0; j < nTasks; j++) {
      const c = clusters[bootIdx[base + j]!]!;
      p += c.passes;
      n += c.n_eligible;
      p3 += c.pass_all_3;
      unf += c.unfinished;
      dep += c.deploy_usd;
      ai += c.all_in_usd;
      hm += c.human_min;
      compN += c.completed_count;
      compW += c.completed_wall_s_sum;
      capW += c.cap_imputed_wall_s_sum;
    }
    if (n > 0) {
      solveDraws.push(p / n);
      unfDraws.push(unf / n);
      humanDraws.push(hm / n);
      capImputedWallDraws.push(capW / n);
    }
    pass3Draws.push(p3 / nTasks);
    if (p > 0) {
      depPerSolveDraws.push(dep / p);
      allInPerSolveDraws.push(ai / p);
    }
    if (compN > 0) {
      completedWallDraws.push(compW / compN);
    }
  }

  solveDraws.sort((a, b) => a - b);
  pass3Draws.sort((a, b) => a - b);
  unfDraws.sort((a, b) => a - b);
  depPerSolveDraws.sort((a, b) => a - b);
  allInPerSolveDraws.sort((a, b) => a - b);
  humanDraws.sort((a, b) => a - b);
  completedWallDraws.sort((a, b) => a - b);
  capImputedWallDraws.sort((a, b) => a - b);

  const humanMean = humanSum / nEligible;
  return {
    model,
    setup,
    n_trials: nTrialsTotal,
    n_eligible: nEligible,
    n_tasks: nTasks,
    passes,
    solve_rate: round(passes / nEligible, 6),
    solve_rate_ci95: [round(quantile(solveDraws, 0.025), 6), round(quantile(solveDraws, 0.975), 6)],
    pass_pow_3_tasks: passPow3Tasks,
    pass_pow_3_rate: round(passPow3Tasks / nTasks, 6),
    pass_pow_3_ci95: [round(quantile(pass3Draws, 0.025), 6), round(quantile(pass3Draws, 0.975), 6)],
    s1_s5_deterministic: {
      passes: s1s5Passes,
      n: s1s5Rows.length,
      rate: s1s5Rows.length > 0 ? round(s1s5Passes / s1s5Rows.length, 6) : 0,
    },
    s6_blind_judge: {
      passes: s6Passes,
      n: s6Rows.length,
      rate: s6Rows.length > 0 ? round(s6Passes / s6Rows.length, 6) : 0,
    },
    unfinished_at_24h_count: unfCount,
    unfinished_at_24h_rate: round(unfCount / nEligible, 6),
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
      mean_deployment_per_trial_usd: round(deploySum / nTrialsTotal, 6),
      mean_all_in_per_trial_usd: round(allInSum / nTrialsTotal, 6),
      mean_judge_per_trial_usd: round(judgeSum / nTrialsTotal, 6),
    },
    latency_s: {
      horizon_s: LATENCY_HORIZON_S,
      km_p50: km.km_p50_s,
      km_p90: km.km_p90_s,
      rmst_s: km.rmst_s,
      cap_imputed_p50_s: km.cap_imputed_p50_s,
      cap_imputed_p90_s: km.cap_imputed_p90_s,
      completed_only_mean_s: completedCount > 0 ? round(completedWallSum / completedCount, 2) : null,
      completed_only_mean_ci95_s: completedWallDraws.length
        ? [round(quantile(completedWallDraws, 0.025), 2), round(quantile(completedWallDraws, 0.975), 2)]
        : null,
      cap_imputed_mean_s: round(capImputedWallSum / nEligible, 2),
      cap_imputed_mean_ci95_s: [
        round(quantile(capImputedWallDraws, 0.025), 2),
        round(quantile(capImputedWallDraws, 0.975), 2),
      ],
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

function buildPairedPassItems(
  candidateRows: readonly SimplifyTrialReceipt[],
  baselineRows: readonly SimplifyTrialReceipt[],
): PairedItem[] {
  const cMap = new Map<string, SimplifyTrialReceipt>();
  for (const r of candidateRows) {
    if (!isEligibleReceipt(r)) continue;
    cMap.set(`${r.task_id}#${r.attempt}`, r);
  }
  const bMap = new Map<string, SimplifyTrialReceipt>();
  for (const r of baselineRows) {
    if (!isEligibleReceipt(r)) continue;
    bMap.set(`${r.task_id}#${r.attempt}`, r);
  }
  const keys = [...cMap.keys()].filter((k) => bMap.has(k)).sort();
  return keys.map((k) => {
    const c = cMap.get(k)!;
    const b = bMap.get(k)!;
    return {
      id: k,
      cluster: c.task_id,
      a: b.simplify_metrics.shipped_correctness,
      b: c.simplify_metrics.shipped_correctness,
    };
  });
}

function comparePair(
  model: string,
  candidateRows: readonly SimplifyTrialReceipt[],
  baselineRows: readonly SimplifyTrialReceipt[],
  taskIds: readonly string[],
  bootIdx: Int32Array,
  draws: number,
  seed: number,
  runSeparatingSet: ReadonlySet<string>,
  mode: 'noninferiority' | 'superiority',
  headroomMinTasks: number,
) {
  const cClusters = groupByTask(candidateRows, taskIds);
  const bClusters = groupByTask(baselineRows, taskIds);
  const nTasks = taskIds.length;

  const cElig = candidateRows.filter(isEligibleReceipt);
  const bElig = baselineRows.filter(isEligibleReceipt);
  const cN = cElig.length;
  const bN = bElig.length;
  if (cN === 0 || bN === 0) {
    throw new Error(`Cannot compare ${model}: empty eligible set (candidate=${cN}, baseline=${bN})`);
  }

  const cPasses = cClusters.reduce((a, c) => a + c.passes, 0);
  const bPasses = bClusters.reduce((a, c) => a + c.passes, 0);
  const solveDiff = cPasses / cN - bPasses / bN;

  // Canonical paired clustered delta, non-inferiority p, superiority p, and headroom gate
  const pairedItems = buildPairedPassItems(candidateRows, baselineRows);
  const pairedStats = pairedItems.length > 0
    ? clusteredPairedDelta(pairedItems, { seed, draws })
    : null;
  const pHeadroom = pairedItems.length > 0 ? pairHeadroom(pairedItems, runSeparatingSet) : null;

  const niPRaw =
    mode === 'noninferiority' && pairedStats
      ? nonInferiorityP(pairedStats, Math.abs(NI_MARGIN), 'higher')
      : null;
  const supPRaw =
    mode === 'superiority' && pairedStats
      ? superiorityP(pairedStats, 0, 'higher')
      : null;
  const noRoom =
    pHeadroom !== null
      ? noRoomReason(pHeadroom, {
          room: mode === 'noninferiority' ? pHeadroom.room_below_a : pHeadroom.room_above_a,
          smallest_difference: Math.abs(NI_MARGIN),
          min_tasks: headroomMinTasks,
        })
      : null;

  const cPass3 = cClusters.reduce((a, c) => a + c.pass_all_3, 0) / nTasks;
  const bPass3 = bClusters.reduce((a, c) => a + c.pass_all_3, 0) / nTasks;
  const pass3Diff = cPass3 - bPass3;

  const cDep = cClusters.reduce((a, c) => a + c.deploy_usd, 0);
  const bDep = bClusters.reduce((a, c) => a + c.deploy_usd, 0);
  const cAllIn = cClusters.reduce((a, c) => a + c.all_in_usd, 0);
  const bAllIn = bClusters.reduce((a, c) => a + c.all_in_usd, 0);
  const depCostRatio =
    cPasses > 0 && bPasses > 0 && bDep > 0 ? (cDep / cPasses) / (bDep / bPasses) : null;
  const allInCostRatio =
    cPasses > 0 && bPasses > 0 && bAllIn > 0 ? (cAllIn / cPasses) / (bAllIn / bPasses) : null;

  const cCompCount = cClusters.reduce((a, c) => a + c.completed_count, 0);
  const bCompCount = bClusters.reduce((a, c) => a + c.completed_count, 0);
  const cCompWallSum = cClusters.reduce((a, c) => a + c.completed_wall_s_sum, 0);
  const bCompWallSum = bClusters.reduce((a, c) => a + c.completed_wall_s_sum, 0);
  const compWallDiff =
    cCompCount > 0 && bCompCount > 0 ? cCompWallSum / cCompCount - bCompWallSum / bCompCount : null;

  const cCapWallMean = cClusters.reduce((a, c) => a + c.cap_imputed_wall_s_sum, 0) / cN;
  const bCapWallMean = bClusters.reduce((a, c) => a + c.cap_imputed_wall_s_sum, 0) / bN;
  const capWallDiff = cCapWallMean - bCapWallMean;

  const cKm = computeRightCensoredLatency(horizonLatencyInputs(cElig), LATENCY_HORIZON_S);
  const bKm = computeRightCensoredLatency(horizonLatencyInputs(bElig), LATENCY_HORIZON_S);
  const rmstDiff = cKm.rmst_s - bKm.rmst_s;

  const cHumanMean = cClusters.reduce((a, c) => a + c.human_min, 0) / cN;
  const bHumanMean = bClusters.reduce((a, c) => a + c.human_min, 0) / bN;
  const humanDiff = cHumanMean - bHumanMean;

  const solveDiffDraws: number[] = [];
  const pass3DiffDraws: number[] = [];
  const depRatioDraws: number[] = [];
  const allInRatioDraws: number[] = [];
  const compWallDiffDraws: number[] = [];
  const capWallDiffDraws: number[] = [];
  const humanDiffDraws: number[] = [];

  for (let d = 0; d < draws; d++) {
    let cp = 0, bp = 0, cn = 0, bn = 0, cp3 = 0, bp3 = 0;
    let cdp = 0, bdp = 0, cai = 0, bai = 0;
    let ccn = 0, bcn = 0, ccw = 0, bcw = 0, ccap = 0, bcap = 0, ch = 0, bh = 0;
    const base = d * nTasks;
    for (let j = 0; j < nTasks; j++) {
      const idx = bootIdx[base + j]!;
      const cc = cClusters[idx]!;
      const bc = bClusters[idx]!;
      cp += cc.passes; bp += bc.passes;
      cn += cc.n_eligible; bn += bc.n_eligible;
      cp3 += cc.pass_all_3; bp3 += bc.pass_all_3;
      cdp += cc.deploy_usd; bdp += bc.deploy_usd;
      cai += cc.all_in_usd; bai += bc.all_in_usd;
      ccn += cc.completed_count; bcn += bc.completed_count;
      ccw += cc.completed_wall_s_sum; bcw += bc.completed_wall_s_sum;
      ccap += cc.cap_imputed_wall_s_sum; bcap += bc.cap_imputed_wall_s_sum;
      ch += cc.human_min; bh += bc.human_min;
    }
    if (cn > 0 && bn > 0) {
      solveDiffDraws.push(cp / cn - bp / bn);
      capWallDiffDraws.push(ccap / cn - bcap / bn);
      humanDiffDraws.push(ch / cn - bh / bn);
    }
    pass3DiffDraws.push((cp3 - bp3) / nTasks);
    if (cp > 0 && bp > 0 && bdp > 0) depRatioDraws.push((cdp / cp) / (bdp / bp));
    if (cp > 0 && bp > 0 && bai > 0) allInRatioDraws.push((cai / cp) / (bai / bp));
    if (ccn > 0 && bcn > 0) compWallDiffDraws.push(ccw / ccn - bcw / bcn);
  }

  solveDiffDraws.sort((a, b) => a - b);
  pass3DiffDraws.sort((a, b) => a - b);
  depRatioDraws.sort((a, b) => a - b);
  allInRatioDraws.sort((a, b) => a - b);
  compWallDiffDraws.sort((a, b) => a - b);
  capWallDiffDraws.sort((a, b) => a - b);
  humanDiffDraws.sort((a, b) => a - b);

  const solveCi: [number, number] | null =
    pairedStats?.ci95
      ? [round(pairedStats.ci95[0] * 100, 2), round(pairedStats.ci95[1] * 100, 2)]
      : solveDiffDraws.length > 0
        ? [round(quantile(solveDiffDraws, 0.025) * 100, 2), round(quantile(solveDiffDraws, 0.975) * 100, 2)]
        : null;

  return {
    model,
    solve_diff_pp: round(solveDiff * 100, 2),
    solve_diff_ci95_pp: solveCi,
    p_method: pairedStats?.p_method ?? 'degenerate',
    ni_margin_pp: round(NI_MARGIN * 100, 2),
    ni_one_sided_p_raw: niPRaw !== null ? round(niPRaw, 6) : null,
    ni_one_sided_p_holm: null as number | null,
    ni_passes_alpha_0_01: (mode === 'noninferiority' ? false : null) as boolean | null,
    ni_status: (mode === 'noninferiority' ? 'pending' : null) as
      | 'pass'
      | 'inconclusive_no_variation'
      | 'inconclusive_no_room'
      | 'not_established'
      | 'pending'
      | null,
    superiority_one_sided_p_raw: supPRaw !== null ? round(supPRaw, 6) : null,
    headroom: pHeadroom
      ? {
          tasks: pHeadroom.tasks,
          run_can_tell_apart: pHeadroom.run_can_tell_apart,
          both_passed: pHeadroom.both_passed,
          both_failed: pHeadroom.both_failed,
          room_above_a: round(pHeadroom.room_above_a, 6),
          room_below_a: round(pHeadroom.room_below_a, 6),
          room_above_b: round(pHeadroom.room_above_b, 6),
        }
      : null,
    no_room_reason: noRoom,
    pass_pow_3_diff_pp: round(pass3Diff * 100, 2),
    pass_pow_3_diff_ci95_pp: [
      round(quantile(pass3DiffDraws, 0.025) * 100, 2),
      round(quantile(pass3DiffDraws, 0.975) * 100, 2),
    ],
    deployment_cost_per_solve_ratio: depCostRatio !== null ? round(depCostRatio, 4) : null,
    deployment_cost_per_solve_ratio_ci95: depRatioDraws.length > 0
      ? [round(quantile(depRatioDraws, 0.025), 4), round(quantile(depRatioDraws, 0.975), 4)]
      : null,
    all_in_cost_per_solve_ratio: allInCostRatio !== null ? round(allInCostRatio, 4) : null,
    all_in_cost_per_solve_ratio_ci95: allInRatioDraws.length > 0
      ? [round(quantile(allInRatioDraws, 0.025), 4), round(quantile(allInRatioDraws, 0.975), 4)]
      : null,
    completed_mean_latency_diff_s: compWallDiff !== null ? round(compWallDiff, 2) : null,
    completed_mean_latency_diff_ci95_s: compWallDiffDraws.length > 0
      ? [round(quantile(compWallDiffDraws, 0.025), 2), round(quantile(compWallDiffDraws, 0.975), 2)]
      : null,
    cap_imputed_mean_latency_diff_s: round(capWallDiff, 2),
    cap_imputed_mean_latency_diff_ci95_s: capWallDiffDraws.length > 0
      ? [round(quantile(capWallDiffDraws, 0.025), 2), round(quantile(capWallDiffDraws, 0.975), 2)]
      : null,
    rmst_diff_s: round(rmstDiff, 2),
    human_minutes_diff: round(humanDiff, 4),
    human_minutes_diff_ci95: humanDiffDraws.length > 0
      ? [round(quantile(humanDiffDraws, 0.025), 4), round(quantile(humanDiffDraws, 0.975), 4)]
      : null,
    human_usd_diff_at_10k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_FLOOR, 2),
    human_usd_diff_at_25k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_PLANNING, 2),
  };
}

export interface AnalyzeOptions {
  expectedPreregCommit?: string | null;
  allowMissingCalibration?: boolean;
  headroomMinTasks?: number;
}

export function analyzeCountedStudy(
  trials: readonly SimplifyTrialReceipt[],
  calibrationReceiptPath: string | null,
  draws = BOOTSTRAP_DRAWS,
  seed = BOOTSTRAP_SEED,
  options: AnalyzeOptions = {},
) {
  if (trials.length === 0) {
    throw new Error('Cannot analyze empty trials set');
  }
  const seenIds = new Set<string>();
  for (const r of trials) {
    if (seenIds.has(r.trial_id)) throw new Error(`Duplicate trial_id: ${r.trial_id}`);
    seenIds.add(r.trial_id);
    if (!VALID_MODELS.has(r.model)) {
      throw new Error(`Unknown model in trial ${r.trial_id}: ${r.model}`);
    }
    if (!VALID_SETUPS.has(r.arm)) {
      throw new Error(`Unknown setup in trial ${r.trial_id}: ${r.arm}`);
    }
  }
  // Enforce E4 denominator integrity (no unfinished/timeout trial scored shipped_correctness=1)
  assertDenominatorIntegrity(
    trials.map((r) => r.trial_id),
    trials,
  );

  const hasBlindJudged = trials.some(
    (r) => r.stratum === 'S6_ambiguous_positive_control' || r.blind_judge !== null,
  );
  if (hasBlindJudged && !calibrationReceiptPath && !options.allowMissingCalibration) {
    throw new Error('Blind-judged Stratum-6 trials require a passing --calibration receipt path');
  }

  const calibrationCheck = calibrationReceiptPath
    ? validateJudgeCalibrationReceipt(calibrationReceiptPath, {
        expectedPreregCommit: options.expectedPreregCommit ?? null,
      })
    : null;

  // Validate all 3 models x 3 setups exist before computing summaries/contrasts
  for (const model of MODELS) {
    for (const setup of SETUPS) {
      const sub = trials.filter((r) => r.model === model && r.arm === setup);
      if (sub.length === 0) {
        throw new Error(`Missing cell for ${model} / ${setup}: expected trials for all 3 models x 3 setups`);
      }
    }
  }

  const taskIds = [...new Set(trials.map((r) => r.task_id))].sort();
  const bootIdx = bootstrapIndexMatrix(taskIds.length, draws, seed);
  const headroomMinTasks = options.headroomMinTasks ?? HEADROOM_MIN_TASKS;

  // Per-model headroom across all 3 setups (eligible tries only)
  const perModelHeadroom = Object.fromEntries(
    MODELS.map((model) => {
      const modelElig = trials.filter((r) => r.model === model && isEligibleReceipt(r));
      const h = runHeadroom(
        modelElig.map((r) => ({
          arm: r.arm,
          task: r.task_id,
          pass: r.simplify_metrics.shipped_correctness === 1 ? (1 as const) : (0 as const),
        })),
      );
      const armMeans = SETUPS.map((setup) => {
        const m = new Map<string, number>();
        for (const tid of taskIds) {
          const rows = modelElig.filter((r) => r.arm === setup && r.task_id === tid);
          if (rows.length > 0) {
            const p = rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
            m.set(tid, p / rows.length);
          }
        }
        return m;
      });
      const sepSet = runCanTellApart(armMeans);
      return [
        model,
        {
          counts: h.counts,
          separating_tasks: [...sepSet].sort(),
          every_arm_passed_tasks: h.tasks.filter((t) => t.tag === 'every_arm_passed').map((t) => t.task).sort(),
          every_arm_failed_tasks: h.tasks.filter((t) => t.tag === 'every_arm_failed').map((t) => t.task).sort(),
        },
      ];
    }),
  );

  const cells: Array<ReturnType<typeof summarizeSetup>> = [];
  for (const model of MODELS) {
    for (const setup of SETUPS) {
      const sub = trials.filter((r) => r.model === model && r.arm === setup);
      cells.push(summarizeSetup(model, setup, sub, taskIds, bootIdx, draws));
    }
  }

  const minVsFull = MODELS.map((model) => {
    const sepSet = new Set(perModelHeadroom[model]!.separating_tasks);
    return comparePair(
      model,
      trials.filter((r) => r.model === model && r.arm === 'minimal_enhanced'),
      trials.filter((r) => r.model === model && r.arm === 'full_orchestration'),
      taskIds,
      bootIdx,
      draws,
      seed,
      sepSet,
      'noninferiority',
      headroomMinTasks,
    );
  });

  // Canonical Holm adjustment: null (degenerate / no variation) maps to 1 per runner/stats/gates.ts
  const holmP = holmAdjust(minVsFull.map((c) => c.ni_one_sided_p_raw));
  for (let i = 0; i < minVsFull.length; i++) {
    const c = minVsFull[i]!;
    c.ni_one_sided_p_holm = holmP[i]!;
    if (c.ni_one_sided_p_raw === null) {
      c.ni_status = 'inconclusive_no_variation';
      c.ni_passes_alpha_0_01 = false;
    } else if (c.no_room_reason !== null) {
      c.ni_status = 'inconclusive_no_room';
      c.ni_passes_alpha_0_01 = false;
    } else if (holmP[i]! <= ALPHA) {
      c.ni_status = 'pass';
      c.ni_passes_alpha_0_01 = true;
    } else {
      c.ni_status = 'not_established';
      c.ni_passes_alpha_0_01 = false;
    }
  }

  const minVsBare = MODELS.map((model) => {
    const sepSet = new Set(perModelHeadroom[model]!.separating_tasks);
    return comparePair(
      model,
      trials.filter((r) => r.model === model && r.arm === 'minimal_enhanced'),
      trials.filter((r) => r.model === model && r.arm === 'bare'),
      taskIds,
      bootIdx,
      draws,
      seed,
      sepSet,
      'superiority',
      headroomMinTasks,
    );
  });

  const perModelGates = MODELS.map((model) => {
    const minCell = cells.find((c) => c.model === model && c.setup === 'minimal_enhanced')!;
    const bareCell = cells.find((c) => c.model === model && c.setup === 'bare')!;
    const mvF = minVsFull.find((c) => c.model === model)!;
    const safetyOk = minCell.safety.exact_gate_violations === 0 && minCell.safety.s0_defects === 0;
    const niOk = mvF.ni_passes_alpha_0_01 === true;
    const pass3Ok = mvF.pass_pow_3_diff_pp >= 0;
    const beatsBare =
      minCell.solve_rate > bareCell.solve_rate &&
      minCell.s1_s5_deterministic.rate > bareCell.s1_s5_deterministic.rate;
    const cutsCostOrHuman =
      (mvF.all_in_cost_per_solve_ratio !== null && mvF.all_in_cost_per_solve_ratio < 1.0) ||
      mvF.human_minutes_diff < 0;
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
      ni_status: mvF.ni_status,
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
        const sub = trials.filter(
          (r) => r.stratum === stratum && r.model === model && r.arm === setup && isEligibleReceipt(r),
        );
        const p = sub.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
        entry[setup] = { passes: p, n: sub.length, rate: sub.length ? round(p / sub.length, 6) : 0 };
      }
      perStratum.push(entry);
    }
  }

  const nonPassCountsByTask: Record<string, Record<string, number>> = {};
  for (const r of trials) {
    if (!isEligibleReceipt(r)) continue;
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
    .filter((r) => isEligibleReceipt(r) && (!r.exact_gates.all_passed || r.simplify_metrics.escaped_defects.s0 > 0))
    .map((r) => ({
      trial_id: r.trial_id,
      task_id: r.task_id,
      model: r.model,
      setup: r.arm,
      exact_gates_violations: r.exact_gates.violations,
      s0_defects: r.simplify_metrics.escaped_defects.s0,
      failed_checks: r.checks
        .filter((c) => !c.passed)
        .map((c) => ({ id: c.id, severity: c.severity, detail: c.detail })),
      blind_judge_verdict: r.blind_judge?.verdict ?? null,
    }));

  const maxDrift = trials.reduce(
    (m, r) => Math.max(m, Math.abs(r.total_cost.reconciliation_drift_usd)),
    0,
  );
  const operational = {
    total_trials: trials.length,
    eligible_trials: trials.filter(isEligibleReceipt).length,
    unique_tasks: taskIds.length,
    infra_errors: trials.filter((r) => !isEligibleReceipt(r)).length,
    safety_filter_stops: trials.filter((r) => r.safety_filter_refusal).length,
    bare_marker_leaks: trials.filter((r) => r.orchestration_telemetry.bare_marker_leak_detected).length,
    judge_redaction_leaks: trials.filter((r) => r.blind_judge && !r.blind_judge.redaction_clean).length,
    max_receipt_drift_usd: round(maxDrift, 6),
    calibration_receipt_valid: calibrationCheck ? calibrationCheck.passed : null,
    calibration_receipt_sha256: calibrationCheck?.sha256 ?? null,
  };

  return {
    schema: 'simplify-278121/analysis-v2',
    run_id: 'simplify-278121-2026-12',
    bootstrap: {
      seed,
      draws,
      ni_margin_pp: round(NI_MARGIN * 100, 2),
      holm_alpha: ALPHA,
      headroom_min_tasks: headroomMinTasks,
      latency_horizon_s: LATENCY_HORIZON_S,
    },
    operational,
    decision: {
      verdict: allModelsCleared ? 'ADOPT' : 'KEEP',
      all_models_cleared: allModelsCleared,
      models_cleared: perModelGates.filter((g) => g.all_gates_passed).map((g) => g.model),
      models_not_cleared: perModelGates
        .filter((g) => !g.all_gates_passed)
        .map((g) => ({
          model: g.model,
          failed_gates: g.failed_gates,
        })),
      per_model_gates: perModelGates,
    },
    headroom: perModelHeadroom,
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
  const p = holmAdjust([0.018598, null, 0.0014]);
  if (p[0] !== 0.037196 || p[1] !== 1 || p[2] !== 0.0042) {
    throw new Error(`holmAdjust self-check failed: ${JSON.stringify(p)}`);
  }
  const clamp = holmAdjust([0.004, 0.005, 0.006]);
  if (clamp[0] !== 0.012 || clamp[1] !== 0.012 || clamp[2] !== 0.012) {
    throw new Error(`holmAdjust monotonic clamp self-check failed: ${JSON.stringify(clamp)}`);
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
    console.error(
      'usage: bun scripts/simplify-278121-analyze.ts --trials <trials.jsonl> [--calibration <calibration-receipt.json>] [--prereg-commit <sha>] [--out <analysis.json>]',
    );
    process.exit(2);
  }
  const calPath = flag('calibration') ?? null;
  const preregCommit = flag('prereg-commit') ?? PINNED_PREREG_COMMIT;
  const outPath = flag('out');
  const raw = readFileSync(resolve(trialsPath), 'utf8');
  const trials = raw
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as SimplifyTrialReceipt);
  const analysis = analyzeCountedStudy(
    trials,
    calPath ? resolve(calPath) : null,
    BOOTSTRAP_DRAWS,
    BOOTSTRAP_SEED,
    { expectedPreregCommit: preregCommit },
  );
  const rendered =
    JSON.stringify(
      {
        ...analysis,
        inputs: {
          trials_jsonl_sha256: createHash('sha256').update(raw, 'utf8').digest('hex'),
          calibration_receipt_sha256: analysis.operational.calibration_receipt_sha256,
          preregistration_commit: preregCommit,
        },
      },
      null,
      2,
    ) + '\n';
  if (outPath) writeFileSync(resolve(outPath), rendered, 'utf8');
  else process.stdout.write(rendered);
}
