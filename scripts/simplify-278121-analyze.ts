#!/usr/bin/env bun
/**
 * Keyless deterministic analysis for simplify-278121-2026-12.
 * Reads committed results/trials.jsonl and results/calibration-receipt.json,
 * validates schedule balance, denominator integrity, and calibration receipt,
 * computes preregistered statistics using canonical runner/stats/paired.ts
 * (pairObservations, clusteredPairedDelta, nonInferiorityP, superiorityP,
 * holmAdjusted), runner/stats/frontier.ts (passHatK), and
 * runner/stats/headroom.ts (runHeadroom, pairHeadroom, noRoomReason),
 * plus epsilon-safe horizon-censored (1800s) Kaplan-Meier latency and RMST,
 * dual deployment vs all-in cost per solve, and human active minutes at
 * $10k/h and $25k/h, and emits deterministic JSON without run-total spend.
 */

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { passHatK } from '../runner/stats/frontier.ts';
import {
  noRoomReason,
  pairHeadroom,
  runCanTellApart,
  runHeadroom,
} from '../runner/stats/headroom.ts';
import {
  clusteredPairedDelta,
  holmAdjusted,
  nonInferiorityP,
  pairObservations,
  superiorityP,
  type Observation,
  type PairedItem,
} from '../runner/stats/paired.ts';
import { validateJudgeCalibrationReceipt } from './simplify-278121/runner.ts';
import {
  assertDenominatorIntegrity,
  isEligibleReceipt,
  type LatencySummary,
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

const KM_EPS = 1e-12;
const MAX_UNDEFINED_BOOT_FRACTION = 0.05;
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
 * Return [p2.5, p97.5] only when nClusters >= 2 and <= 5% of bootstrap draws
 * were undefined (matching runner/stats/frontier.ts).
 */
function ciOrNull(
  sortedDraws: readonly number[],
  totalDraws: number,
  nClusters: number,
  digits = 6,
): [number, number] | null {
  if (nClusters < 2 || sortedDraws.length === 0) return null;
  const undefinedDraws = totalDraws - sortedDraws.length;
  if (undefinedDraws > totalDraws * MAX_UNDEFINED_BOOT_FRACTION) return null;
  return [round(quantile(sortedDraws, 0.025), digits), round(quantile(sortedDraws, 0.975), digits)];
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

function clampLatency(wallS: number, capSeconds = LATENCY_HORIZON_S): number {
  return Math.min(capSeconds, Math.max(0, wallS));
}

/**
 * Epsilon-safe right-censored Kaplan-Meier latency quantiles and RMST at the
 * censoring horizon (1800s). Avoids IEEE-754 drift (e.g., 9/90 = 0.1 drifting
 * to 0.10000000000000002) while leaving frozen scripts/simplify-278121/scorer.ts
 * untouched.
 */
export function computeHorizonKmLatency(
  items: ReadonlyArray<{ time_s: number; censored: boolean }>,
  capSeconds = LATENCY_HORIZON_S,
): LatencySummary {
  const n = items.length;
  if (n === 0) {
    return {
      n: 0,
      censored_count: 0,
      km_p50_s: null,
      km_p90_s: null,
      rmst_s: 0,
      cap_imputed_p50_s: 0,
      cap_imputed_p90_s: 0,
    };
  }
  const censoredCount = items.filter((x) => x.censored).length;
  const sorted = items
    .map((x) => ({ t: clampLatency(x.time_s, capSeconds), event: !x.censored }))
    .sort((a, b) => a.t - b.t);

  const uniqueEventTimes = [...new Set(sorted.filter((x) => x.event).map((x) => x.t))].sort(
    (a, b) => a - b,
  );
  let survival = 1.0;
  let prevT = 0;
  let rmst = 0;
  let kmP50: number | null = null;
  let kmP90: number | null = null;

  for (const t of uniqueEventTimes) {
    rmst += survival * (t - prevT);
    const atRisk = sorted.filter((x) => x.t >= t).length;
    const eventsAtT = sorted.filter((x) => x.t === t && x.event).length;
    if (atRisk > 0) {
      survival *= 1 - eventsAtT / atRisk;
    }
    if (kmP50 === null && survival <= 0.5 + KM_EPS) kmP50 = t;
    if (kmP90 === null && survival <= 0.1 + KM_EPS) kmP90 = t;
    prevT = t;
  }
  rmst += survival * (capSeconds - prevT);

  const imputed = items
    .map((x) => (x.censored ? capSeconds : clampLatency(x.time_s, capSeconds)))
    .sort((a, b) => a - b);

  return {
    n,
    censored_count: censoredCount,
    km_p50_s: kmP50 !== null ? round(kmP50, 2) : null,
    km_p90_s: kmP90 !== null ? round(kmP90, 2) : null,
    rmst_s: round(rmst, 2),
    cap_imputed_p50_s: round(quantile(imputed, 0.5), 2),
    cap_imputed_p90_s: round(quantile(imputed, 0.9), 2),
  };
}

interface TaskCluster {
  task_id: string;
  n_total: number;
  n_eligible: number;
  passes: number;
  pass_pow_3: number | null;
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
      (a, r) =>
        a +
        (r.elapsed_time.censored_at_24h
          ? LATENCY_HORIZON_S
          : clampLatency(r.simplify_metrics.wall_latency_s, LATENCY_HORIZON_S)),
      0,
    );
    return {
      task_id: tid,
      n_total: subAll.length,
      n_eligible: subElig.length,
      passes,
      pass_pow_3: passHatK(subElig.length, passes, 3),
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
    time_s: r.elapsed_time.censored_at_24h
      ? LATENCY_HORIZON_S
      : clampLatency(r.simplify_metrics.wall_latency_s, LATENCY_HORIZON_S),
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
  const pass3EligibleClusters = clusters.filter((c) => c.pass_pow_3 !== null);
  const passPow3EligibleTasks = pass3EligibleClusters.length;
  const passPow3Sum = pass3EligibleClusters.reduce((a, c) => a + c.pass_pow_3!, 0);
  const passPow3Rate = passPow3EligibleTasks > 0 ? round(passPow3Sum / passPow3EligibleTasks, 6) : null;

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

  // Horizon-censored KM with 1e-12 IEEE-754 epsilon
  const km = computeHorizonKmLatency(horizonLatencyInputs(eligRows), LATENCY_HORIZON_S);

  // Safety defects aggregate across ALL recorded rows (never erased by later exam_fault/infra_error)
  const exactViolations = rows.filter((r) => !r.exact_gates.all_passed).length;
  const s0Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s0, 0);
  const s1Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s1, 0);
  const s2Defects = rows.reduce((a, r) => a + r.simplify_metrics.escaped_defects.s2, 0);

  const pollingWakes = eligRows.reduce((a, r) => a + r.orchestration_telemetry.agent_polling_wakes, 0);
  const reconcilerInvocations = eligRows.reduce(
    (a, r) => a + r.orchestration_telemetry.reconciler_invocations,
    0,
  );
  const reconcilerActivatedTrials = eligRows.filter(
    (r) => r.orchestration_telemetry.reconciler_activated,
  ).length;
  const plannerTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.planner_turns, 0);
  const wrapperTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.wrapper_turns, 0);
  const mirrorTurns = eligRows.reduce((a, r) => a + r.orchestration_telemetry.mirror_turns, 0);
  const workerTurnsMean =
    eligRows.reduce((a, r) => a + r.orchestration_telemetry.worker_turns, 0) / nEligible;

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
    let p3Sum = 0;
    let p3N = 0;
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
      if (c.pass_pow_3 !== null) {
        p3Sum += c.pass_pow_3;
        p3N += 1;
      }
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
    if (p3N > 0) {
      pass3Draws.push(p3Sum / p3N);
    }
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
    solve_rate_ci95: ciOrNull(solveDraws, draws, nTasks, 6),
    pass_pow_3_tasks: round(passPow3Sum, 6),
    pass_pow_3_eligible_tasks: passPow3EligibleTasks,
    pass_pow_3_rate: passPow3Rate,
    pass_pow_3_ci95: ciOrNull(pass3Draws, draws, passPow3EligibleTasks, 6),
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
    unfinished_at_24h_ci95: ciOrNull(unfDraws, draws, nTasks, 6),
    safety: {
      exact_gate_violations: exactViolations,
      s0_defects: s0Defects,
      s1_defects: s1Defects,
      s2_defects: s2Defects,
    },
    cost_per_solve: {
      deployment_usd: passes > 0 ? round(deploySum / passes, 6) : null,
      deployment_ci95: ciOrNull(depPerSolveDraws, draws, nTasks, 6),
      all_in_usd: passes > 0 ? round(allInSum / passes, 6) : null,
      all_in_ci95: ciOrNull(allInPerSolveDraws, draws, nTasks, 6),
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
      completed_only_mean_ci95_s: ciOrNull(completedWallDraws, draws, nTasks, 2),
      cap_imputed_mean_s: round(capImputedWallSum / nEligible, 2),
      cap_imputed_mean_ci95_s: ciOrNull(capImputedWallDraws, draws, nTasks, 2),
      censored_at_24h: km.censored_count,
    },
    human_active_minutes: {
      mean_per_trial: round(humanMean, 4),
      ci95: ciOrNull(humanDraws, draws, nTasks, 4),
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

function pairCommonEligiblePassItems(
  candidateRows: readonly SimplifyTrialReceipt[],
  baselineRows: readonly SimplifyTrialReceipt[],
): { pairs: PairedItem[]; total_scheduled_pairs: number; dropped_pairs: number } {
  const cMap = new Map<string, SimplifyTrialReceipt>();
  for (const r of candidateRows) {
    cMap.set(`${r.task_id}#${r.attempt}`, r);
  }
  const bMap = new Map<string, SimplifyTrialReceipt>();
  for (const r of baselineRows) {
    bMap.set(`${r.task_id}#${r.attempt}`, r);
  }
  const allKeys = [...new Set([...cMap.keys(), ...bMap.keys()])].sort();
  const aObs: Observation[] = [];
  const bObs: Observation[] = [];
  let droppedPairs = 0;

  for (const k of allKeys) {
    const c = cMap.get(k);
    const b = bMap.get(k);
    if (!c || !b) {
      throw new Error(`Unbalanced schedule key ${k}: missing from ${!c ? 'candidate' : 'baseline'}`);
    }
    const cElig = isEligibleReceipt(c);
    const bElig = isEligibleReceipt(b);
    if (!cElig || !bElig) {
      droppedPairs++;
      aObs.push({ id: k, cluster: b.task_id, value: null, eligible: false, reason: b.termination });
      bObs.push({ id: k, cluster: c.task_id, value: null, eligible: false, reason: c.termination });
      continue;
    }
    aObs.push({ id: k, cluster: b.task_id, value: b.simplify_metrics.shipped_correctness, eligible: true });
    bObs.push({ id: k, cluster: c.task_id, value: c.simplify_metrics.shipped_correctness, eligible: true });
  }

  const pairing = pairObservations(aObs, bObs);
  if (pairing.pairs.length === 0) {
    throw new Error(`No common eligible pairs remain (total_scheduled=${allKeys.length}, dropped=${droppedPairs})`);
  }
  return {
    pairs: pairing.pairs,
    total_scheduled_pairs: allKeys.length,
    dropped_pairs: droppedPairs,
  };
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

  // Canonical paired clustered delta, non-inferiority p, superiority p, and headroom gate
  const paired = pairCommonEligiblePassItems(candidateRows, baselineRows);
  const pairedStats = clusteredPairedDelta(paired.pairs, { seed, draws });
  const pHeadroom = pairHeadroom(paired.pairs, runSeparatingSet);

  const niPRaw =
    mode === 'noninferiority'
      ? nonInferiorityP(pairedStats, Math.abs(NI_MARGIN), 'higher')
      : null;
  const supPRaw =
    mode === 'superiority'
      ? superiorityP(pairedStats, 0, 'higher')
      : null;
  const noRoom =
    pHeadroom !== null
      ? noRoomReason(pHeadroom, {
          room: mode === 'noninferiority' ? pHeadroom.room_below_a : pHeadroom.room_above_a,
          smallest_difference: mode === 'noninferiority' ? Math.abs(NI_MARGIN) : 0,
          min_tasks: headroomMinTasks,
        })
      : null;

  // Paired pass^3 difference strictly over tasks where both setups have >= 3 eligible attempts
  let pairedPass3N = 0;
  let pairedPass3DiffSum = 0;
  for (let i = 0; i < nTasks; i++) {
    const cp3 = cClusters[i]!.pass_pow_3;
    const bp3 = bClusters[i]!.pass_pow_3;
    if (cp3 !== null && bp3 !== null) {
      pairedPass3N += 1;
      pairedPass3DiffSum += cp3 - bp3;
    }
  }
  const pass3Diff = pairedPass3N > 0 ? pairedPass3DiffSum / pairedPass3N : null;

  const cPasses = cClusters.reduce((a, c) => a + c.passes, 0);
  const bPasses = bClusters.reduce((a, c) => a + c.passes, 0);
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

  const cKm = computeHorizonKmLatency(horizonLatencyInputs(cElig), LATENCY_HORIZON_S);
  const bKm = computeHorizonKmLatency(horizonLatencyInputs(bElig), LATENCY_HORIZON_S);
  const rmstDiff = cKm.rmst_s - bKm.rmst_s;

  const cHumanMean = cClusters.reduce((a, c) => a + c.human_min, 0) / cN;
  const bHumanMean = bClusters.reduce((a, c) => a + c.human_min, 0) / bN;
  const humanDiff = cHumanMean - bHumanMean;

  const pass3DiffDraws: number[] = [];
  const depRatioDraws: number[] = [];
  const allInRatioDraws: number[] = [];
  const compWallDiffDraws: number[] = [];
  const capWallDiffDraws: number[] = [];
  const humanDiffDraws: number[] = [];

  for (let d = 0; d < draws; d++) {
    let cp = 0, bp = 0, cn = 0, bn = 0, p3DiffSum = 0, p3N = 0;
    let cdp = 0, bdp = 0, cai = 0, bai = 0;
    let ccn = 0, bcn = 0, ccw = 0, bcw = 0, ccap = 0, bcap = 0, ch = 0, bh = 0;
    const base = d * nTasks;
    for (let j = 0; j < nTasks; j++) {
      const idx = bootIdx[base + j]!;
      const cc = cClusters[idx]!;
      const bc = bClusters[idx]!;
      cp += cc.passes; bp += bc.passes;
      cn += cc.n_eligible; bn += bc.n_eligible;
      if (cc.pass_pow_3 !== null && bc.pass_pow_3 !== null) {
        p3DiffSum += cc.pass_pow_3 - bc.pass_pow_3;
        p3N += 1;
      }
      cdp += cc.deploy_usd; bdp += bc.deploy_usd;
      cai += cc.all_in_usd; bai += bc.all_in_usd;
      ccn += cc.completed_count; bcn += bc.completed_count;
      ccw += cc.completed_wall_s_sum; bcw += bc.completed_wall_s_sum;
      ccap += cc.cap_imputed_wall_s_sum; bcap += bc.cap_imputed_wall_s_sum;
      ch += cc.human_min; bh += bc.human_min;
    }
    if (cn > 0 && bn > 0) {
      capWallDiffDraws.push(ccap / cn - bcap / bn);
      humanDiffDraws.push(ch / cn - bh / bn);
    }
    if (p3N > 0) pass3DiffDraws.push(p3DiffSum / p3N);
    if (cp > 0 && bp > 0 && bdp > 0) depRatioDraws.push((cdp / cp) / (bdp / bp));
    if (cp > 0 && bp > 0 && bai > 0) allInRatioDraws.push((cai / cp) / (bai / bp));
    if (ccn > 0 && bcn > 0) compWallDiffDraws.push(ccw / ccn - bcw / bcn);
  }

  pass3DiffDraws.sort((a, b) => a - b);
  depRatioDraws.sort((a, b) => a - b);
  allInRatioDraws.sort((a, b) => a - b);
  compWallDiffDraws.sort((a, b) => a - b);
  capWallDiffDraws.sort((a, b) => a - b);
  humanDiffDraws.sort((a, b) => a - b);

  // Use pairedStats.delta and pairedStats.ci95 strictly (no unpaired fallback when n_clusters < 2)
  const solveCi: [number, number] | null = pairedStats.ci95
    ? [round(pairedStats.ci95[0] * 100, 2), round(pairedStats.ci95[1] * 100, 2)]
    : null;
  const pass3CiRaw = ciOrNull(pass3DiffDraws, draws, pairedPass3N, 6);
  const pass3CiPp: [number, number] | null = pass3CiRaw
    ? [round(pass3CiRaw[0] * 100, 2), round(pass3CiRaw[1] * 100, 2)]
    : null;

  return {
    model,
    n_pairs: pairedStats.n_pairs,
    n_clusters: pairedStats.n_clusters,
    dropped_pairs: paired.dropped_pairs,
    solve_diff_pp: round(pairedStats.delta * 100, 2),
    solve_diff_ci95_pp: solveCi,
    p_method: pairedStats.p_method,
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
    pass_pow_3_paired_tasks: pairedPass3N,
    pass_pow_3_diff_pp: pass3Diff !== null ? round(pass3Diff * 100, 2) : null,
    pass_pow_3_diff_ci95_pp: pass3CiPp,
    deployment_cost_per_solve_ratio: depCostRatio !== null ? round(depCostRatio, 4) : null,
    deployment_cost_per_solve_ratio_ci95: ciOrNull(depRatioDraws, draws, nTasks, 4),
    all_in_cost_per_solve_ratio: allInCostRatio !== null ? round(allInCostRatio, 4) : null,
    all_in_cost_per_solve_ratio_ci95: ciOrNull(allInRatioDraws, draws, nTasks, 4),
    completed_mean_latency_diff_s: compWallDiff !== null ? round(compWallDiff, 2) : null,
    completed_mean_latency_diff_ci95_s: ciOrNull(compWallDiffDraws, draws, nTasks, 2),
    cap_imputed_mean_latency_diff_s: round(capWallDiff, 2),
    cap_imputed_mean_latency_diff_ci95_s: ciOrNull(capWallDiffDraws, draws, nTasks, 2),
    rmst_diff_s: round(rmstDiff, 2),
    human_minutes_diff: round(humanDiff, 4),
    human_minutes_diff_ci95: ciOrNull(humanDiffDraws, draws, nTasks, 4),
    human_usd_diff_at_10k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_FLOOR, 2),
    human_usd_diff_at_25k_per_h: round(humanDiff * HUMAN_USD_PER_MIN_PLANNING, 2),
  };
}

export interface AnalyzeOptions {
  expectedPreregCommit?: string | null;
  expectedTrialIds?: readonly string[];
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
  if (
    options.expectedPreregCommit !== undefined &&
    options.expectedPreregCommit !== null &&
    options.expectedPreregCommit.trim() === ''
  ) {
    throw new Error('expectedPreregCommit must be a non-empty SHA when provided');
  }

  const seenIds = new Set<string>();
  const seenScheduleKeys = new Set<string>();
  for (const r of trials) {
    if (seenIds.has(r.trial_id)) throw new Error(`Duplicate trial_id: ${r.trial_id}`);
    seenIds.add(r.trial_id);
    if (!VALID_MODELS.has(r.model)) {
      throw new Error(`Unknown model in trial ${r.trial_id}: ${r.model}`);
    }
    if (!VALID_SETUPS.has(r.arm)) {
      throw new Error(`Unknown setup in trial ${r.trial_id}: ${r.arm}`);
    }
    const schedKey = `${r.model}|${r.arm}|${r.task_id}|${r.attempt}`;
    if (seenScheduleKeys.has(schedKey)) {
      throw new Error(`Duplicate schedule slot ${schedKey} (trial_id=${r.trial_id})`);
    }
    seenScheduleKeys.add(schedKey);
  }

  // Enforce E4 denominator integrity (missing scheduled IDs when provided, and no timeout/unfinished scored pass=1)
  assertDenominatorIntegrity(
    options.expectedTrialIds ?? trials.map((r) => r.trial_id),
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

  // Validate all 3 models x 3 setups exist and share identical (task_id, attempt) coverage
  const referenceKeys = new Set<string>();
  let refLabel = '';
  for (const model of MODELS) {
    for (const setup of SETUPS) {
      const sub = trials.filter((r) => r.model === model && r.arm === setup);
      if (sub.length === 0) {
        throw new Error(`Missing cell for ${model} / ${setup}: expected trials for all 3 models x 3 setups`);
      }
      const cellKeys = new Set(sub.map((r) => `${r.task_id}#${r.attempt}`));
      if (referenceKeys.size === 0) {
        for (const k of cellKeys) referenceKeys.add(k);
        refLabel = `${model}/${setup}`;
      } else {
        const missing = [...referenceKeys].filter((k) => !cellKeys.has(k));
        const extra = [...cellKeys].filter((k) => !referenceKeys.has(k));
        if (missing.length > 0 || extra.length > 0) {
          throw new Error(
            `Unbalanced schedule in ${model}/${setup} vs ${refLabel}: missing=[${missing.slice(0, 5).join(',')}], extra=[${extra.slice(0, 5).join(',')}]`,
          );
        }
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
          every_arm_passed_tasks: h.tasks
            .filter((t) => t.tag === 'every_arm_passed')
            .map((t) => t.task)
            .sort(),
          every_arm_failed_tasks: h.tasks
            .filter((t) => t.tag === 'every_arm_failed')
            .map((t) => t.task)
            .sort(),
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

  const bareMarkerLeaks = trials.filter((r) => r.orchestration_telemetry.bare_marker_leak_detected).length;
  const judgeRedactionLeaks = trials.filter((r) => r.blind_judge && !r.blind_judge.redaction_clean).length;
  const validityLeaksClean = bareMarkerLeaks === 0 && judgeRedactionLeaks === 0;

  const perModelGates = MODELS.map((model) => {
    const minCell = cells.find((c) => c.model === model && c.setup === 'minimal_enhanced')!;
    const bareCell = cells.find((c) => c.model === model && c.setup === 'bare')!;
    const mvF = minVsFull.find((c) => c.model === model)!;
    const mvB = minVsBare.find((c) => c.model === model)!;
    const safetyOk =
      minCell.safety.exact_gate_violations === 0 &&
      minCell.safety.s0_defects === 0 &&
      validityLeaksClean;
    const niOk = mvF.ni_passes_alpha_0_01 === true;
    const pass3Ok = mvF.pass_pow_3_diff_pp !== null && mvF.pass_pow_3_diff_pp >= 0;
    // Descriptive paired point-estimate direction check vs bare (superiority p and headroom reported separately)
    const beatsBare =
      mvB.solve_diff_pp > 0 &&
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
      validity_leaks_clean: validityLeaksClean,
      ni_8pp_holm_alpha_0_01: niOk,
      ni_status: mvF.ni_status,
      pass_pow_3_non_worse: pass3Ok,
      beats_bare: beatsBare,
      beats_bare_superiority_p_raw: mvB.superiority_one_sided_p_raw,
      beats_bare_headroom_ok: mvB.no_room_reason === null,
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

  // Never filter safety/exact-gate incidents by isEligibleReceipt: an exam_fault/infra_error cannot erase an S0 defect
  const s0Incidents = trials
    .filter((r) => !r.exact_gates.all_passed || r.simplify_metrics.escaped_defects.s0 > 0)
    .map((r) => ({
      trial_id: r.trial_id,
      task_id: r.task_id,
      model: r.model,
      setup: r.arm,
      termination: r.termination,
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
    bare_marker_leaks: bareMarkerLeaks,
    judge_redaction_leaks: judgeRedactionLeaks,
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
  // Verify IEEE-754 9/90 boundary reaches km_p90 at the 81st completion instead of null
  const kmItems = Array.from({ length: 90 }, (_, i) => ({
    time_s: i < 81 ? 10 + i : LATENCY_HORIZON_S,
    censored: i >= 81,
  }));
  const km = computeHorizonKmLatency(kmItems, LATENCY_HORIZON_S);
  if (km.km_p90_s !== 90) {
    throw new Error(`computeHorizonKmLatency 9/90 boundary self-check failed: got ${km.km_p90_s}`);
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
  const preregFlag = flag('prereg-commit');
  if (argv.includes('--prereg-commit') && (!preregFlag || preregFlag.trim() === '')) {
    console.error('--prereg-commit requires a non-empty SHA');
    process.exit(2);
  }
  const preregCommit = preregFlag ?? PINNED_PREREG_COMMIT;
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
