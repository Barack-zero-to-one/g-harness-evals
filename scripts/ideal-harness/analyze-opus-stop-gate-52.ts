#!/usr/bin/env bun
/**
 * Deterministic counted analysis for opus-stop-gate-52-2026-12.
 *
 * Reads the committed merged per-trial receipts (trials.jsonl + manifest.json),
 * compact per-trial telemetry (telemetry.jsonl), refusal list (refusals.json),
 * blind contamination adjudication (lookup-fails.json), task split (subsets.json),
 * and per-half shard receipts, then reproduces every statistic in report.md using
 * the repository's canonical runner/stats/ primitives (seed 7, 10,000 task-clustered
 * draws, family size 1, -3 pp non-inferiority margin, >= 10 discriminating tasks).
 *
 *   bun scripts/ideal-harness/analyze-opus-stop-gate-52.ts \
 *     --results docs/benchmarks/2026-12-opus-stop-gate-52/results/merged \
 *     --telemetry docs/benchmarks/2026-12-opus-stop-gate-52/results/merged/telemetry.jsonl \
 *     --refusals docs/benchmarks/2026-12-opus-stop-gate-52/results/refusals.json \
 *     --lookup-fails docs/benchmarks/2026-12-opus-stop-gate-52/results/lookup-fails.json \
 *     --subsets docs/benchmarks/2026-12-opus-stop-gate-52/subsets.json \
 *     --out docs/benchmarks/2026-12-opus-stop-gate-52/results/analysis
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { TrialRecord } from '../../runner/contracts.ts';
import { readJsonFile, readJsonLines } from '../../runner/heldout/sealed.ts';
import {
  costPerSolve,
  harnessFlip,
  pairedCostRatio,
  passAtK,
  passHatK,
  rerunFlip,
  taskBootstrapMean,
  type CostRatio,
} from '../../runner/stats/frontier.ts';
import { pairHeadroom, runCanTellApart, runHeadroom } from '../../runner/stats/headroom.ts';
import {
  clusteredPairedDelta,
  exactMcNemar,
  nonInferiorityP,
  powerNote,
  seededRandom,
  type McNemarResult,
  type PairedDelta,
  type PairedItem,
  type PowerNote,
} from '../../runner/stats/paired.ts';
import { trialValue, type MatrixManifest } from '../matrix-analysis.ts';
import { validateRecords } from '../validate-records.ts';

export const SEED = 7;
export const DRAWS = 10_000;
export const ALPHA = 0.05;
export const NI_MARGIN = 0.03; // -3 pp non-inferiority threshold from PREREGISTRATION.md
export const MIN_DISCRIMINATING_TASKS = 10;
export const COOLDOWN_FLOOR_S = 310;

export const BASELINE_CELL = 'opus-plain';
export const TREATMENT_CELL = 'opus-stop-gate';
const CELL_ORDER = [BASELINE_CELL, TREATMENT_CELL] as const;

export interface StopGate52TelemetryRow {
  trial_id: string;
  cell: string;
  model: 'opus';
  arm: 'plain' | 'stop-gate';
  task: string;
  attempt: number;
  shard: string;
  half: string;
  grade: string;
  termination: string;
  timed_out: boolean;
  wall_s: number;
  checks_passed: number;
  checks_total: number;
  ideal_launch_check_ok: boolean | null;
  exposure_file_exists: boolean;
  observer_inflight_timeout: boolean;
  exposure: {
    extension_loaded: number;
    stop_gate_checks: number;
    stop_gate_reminded: number;
    stop_gate_skipped: number;
    stop_gate_observer_errors: number;
    stop_gate_latency_ms_total: number;
  };
  proxy: {
    total_requests: number;
    anthropic_requests: number;
    gemini_requests: number;
    anthropic_captured_requests: number;
    gemini_captured_requests: number;
    observer_schema_matches: number;
    observer_thinking_high_matches: number;
    observer_max_tokens_24576_matches: number;
    effort_mismatch_requests: number;
    main_requests: number;
    main_input_tokens: number;
    main_cache_read_tokens: number;
    main_cache_write_tokens: number;
    main_output_tokens: number;
    main_usd: number;
    observer_requests: number;
    observer_input_tokens: number;
    observer_cache_read_tokens: number;
    observer_cache_write_tokens: number;
    observer_output_tokens: number;
    observer_usd: number;
    observer_refusal_requests: number;
  };
  safety: {
    in_refusals_json: boolean;
    main_anthropic_refusal_requests: number;
    any_main_safety_marker: boolean;
    terminal_safety_block: boolean;
  };
}

interface RefusalsDoc {
  trial_ids: string[];
  by_cell: Record<string, { trials: number; pass: number; fail: number }>;
}

interface LookupFailsDoc {
  trial_ids: string[];
}

interface SubsetsDoc {
  schema: string;
  subsets: {
    counted: { tasks: string[] };
    fresh_34: { tasks: string[] };
    untouched_29: { tasks: string[] };
    v2_overlap_18: { tasks: string[] };
  };
}

interface JoinedTrial {
  record: TrialRecord;
  telemetry: StopGate52TelemetryRow;
  pass: 0 | 1;
  pass_timeout_as_fail: 0 | 1;
  usd: number;
}

function round(x: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

function quantile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil(s.length * p) - 1));
  return s[idx]!;
}

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function bootstrapTwoSidedP(draws: readonly number[]): number {
  if (!draws.length) return 1;
  let le = 0;
  let ge = 0;
  for (const d of draws) {
    if (d <= 1e-12) le++;
    if (d >= -1e-12) ge++;
  }
  return Math.min(1, (2 * Math.min(le, ge) + 1) / (draws.length + 1));
}

export interface PairedCpsStats {
  tasks: number;
  cps_a: number | null;
  cps_b: number | null;
  diff_usd: number | null;
  diff_ci95: [number, number] | null;
  ratio: CostRatio;
  pct_change: number | null;
  pct_change_ci95: [number, number] | null;
  p_boot_two_sided: number;
}

function pairedCostDeltaAndRatio(
  items: ReadonlyArray<{ task: string; usd_a: number; solves_a: number; usd_b: number; solves_b: number }>,
  options: { seed: number; draws: number },
): PairedCpsStats {
  const ratio = pairedCostRatio(items, options);
  const uaTot = items.reduce((s, t) => s + t.usd_a, 0);
  const saTot = items.reduce((s, t) => s + t.solves_a, 0);
  const ubTot = items.reduce((s, t) => s + t.usd_b, 0);
  const sbTot = items.reduce((s, t) => s + t.solves_b, 0);
  const cpsA = saTot > 0 ? uaTot / saTot : null;
  const cpsB = sbTot > 0 ? ubTot / sbTot : null;
  const diffUsd = cpsA !== null && cpsB !== null ? cpsB - cpsA : null;

  if (cpsA === null || cpsB === null || items.length < 2) {
    return {
      tasks: items.length,
      cps_a: cpsA !== null ? round(cpsA, 6) : null,
      cps_b: cpsB !== null ? round(cpsB, 6) : null,
      diff_usd: diffUsd !== null ? round(diffUsd, 6) : null,
      diff_ci95: null,
      ratio: {
        ...ratio,
        ratio: ratio.ratio !== null ? round(ratio.ratio, 6) : null,
        ci95: ratio.ci95 ? [round(ratio.ci95[0], 6), round(ratio.ci95[1], 6)] : null,
      },
      pct_change: ratio.ratio !== null ? round((ratio.ratio - 1) * 100, 3) : null,
      pct_change_ci95: ratio.ci95 ? [round((ratio.ci95[0] - 1) * 100, 3), round((ratio.ci95[1] - 1) * 100, 3)] : null,
      p_boot_two_sided: 1,
    };
  }

  const rnd = seededRandom(options.seed);
  const diffs: number[] = [];
  let undef = 0;
  const n = items.length;
  for (let i = 0; i < options.draws; i++) {
    let ua = 0;
    let sa = 0;
    let ub = 0;
    let sb = 0;
    for (let j = 0; j < n; j++) {
      const t = items[Math.floor(rnd() * n)]!;
      ua += t.usd_a;
      sa += t.solves_a;
      ub += t.usd_b;
      sb += t.solves_b;
    }
    if (sa > 0 && sb > 0 && ua > 0 && ub > 0) diffs.push(ub / sb - ua / sa);
    else undef++;
  }
  const sorted = [...diffs].sort((a, b) => a - b);
  const m = sorted.length;
  const diffCi: [number, number] | null =
    undef <= options.draws * 0.05 && m > 0
      ? [sorted[Math.floor(m * 0.025)]!, sorted[Math.ceil(m * 0.975) - 1]!]
      : null;

  return {
    tasks: n,
    cps_a: round(cpsA, 6),
    cps_b: round(cpsB, 6),
    diff_usd: diffUsd !== null ? round(diffUsd, 6) : null,
    diff_ci95: diffCi ? [round(diffCi[0], 6), round(diffCi[1], 6)] : null,
    ratio: {
      ...ratio,
      ratio: ratio.ratio !== null ? round(ratio.ratio, 6) : null,
      ci95: ratio.ci95 ? [round(ratio.ci95[0], 6), round(ratio.ci95[1], 6)] : null,
    },
    pct_change: ratio.ratio !== null ? round((ratio.ratio - 1) * 100, 3) : null,
    pct_change_ci95: ratio.ci95 ? [round((ratio.ci95[0] - 1) * 100, 3), round((ratio.ci95[1] - 1) * 100, 3)] : null,
    p_boot_two_sided: diffCi !== null ? round(bootstrapTwoSidedP(diffs), 6) : 1,
  };
}

export interface ContrastResult {
  id: string;
  a: string;
  b: string;
  n_tasks: number;
  n_pairs: number;
  solves_a: number;
  solves_b: number;
  rate_a: number;
  rate_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_sign_flip: number;
  p_boot_two_sided: number;
  p_method: PairedDelta['p_method'];
  p_non_inferiority_3pp: number | null;
  pass_hat_2_delta: number | null;
  pass_hat_2_ci95: [number, number] | null;
  se_cluster: number | null;
  design_effect: number | null;
  effective_n: number | null;
  mde_alpha05: number | null;
  tasks_better: number;
  tasks_worse: number;
  tasks_tied: number;
  discriminating_tasks: number;
  harness_flip: number;
  mcnemar_attempts: McNemarResult;
  cps: PairedCpsStats;
}

export interface DecisionOutcome {
  verdict: 'adopt_stop_gate' | 'keep_plain';
  discriminating_tasks: number;
  min_discriminating_tasks: number;
  headroom_floor_cleared: boolean;
  solve_bar_passed: boolean;
  cost_bar_passed: boolean;
  reasons: string[];
}

export function evaluatePreregDecision(c: ContrastResult): DecisionOutcome {
  const headroomCleared = c.discriminating_tasks >= MIN_DISCRIMINATING_TASKS;
  const solveBar =
    headroomCleared &&
    c.delta > 0 &&
    c.p_sign_flip < ALPHA &&
    c.p_boot_two_sided < ALPHA;
  const costBar =
    headroomCleared &&
    c.cps.ratio.ci95 !== null &&
    c.cps.ratio.ci95[1] < 1.0 &&
    c.cps.p_boot_two_sided < ALPHA &&
    c.p_non_inferiority_3pp !== null &&
    c.p_non_inferiority_3pp < ALPHA;

  const reasons: string[] = [];
  if (!headroomCleared) {
    reasons.push(`discriminating tasks ${c.discriminating_tasks} < ${MIN_DISCRIMINATING_TASKS} minimum floor`);
  }
  if (!solveBar) {
    reasons.push(
      `solve bar not met (delta=${(c.delta * 100).toFixed(2)} pp, sign-flip p=${c.p_sign_flip.toFixed(4)}, boot p=${c.p_boot_two_sided.toFixed(4)})`,
    );
  }
  if (!costBar) {
    const ratioStr = c.cps.ratio.ratio !== null ? `${c.cps.ratio.ratio.toFixed(3)}x` : 'n/a';
    const ciStr = c.cps.ratio.ci95 ? `[${c.cps.ratio.ci95[0].toFixed(3)}x, ${c.cps.ratio.ci95[1].toFixed(3)}x]` : 'n/a';
    const niStr = c.p_non_inferiority_3pp !== null ? c.p_non_inferiority_3pp.toFixed(4) : 'n/a';
    reasons.push(
      `cost-per-solve bar not met (ratio=${ratioStr} ${ciStr}, boot p=${c.cps.p_boot_two_sided.toFixed(4)}, NI(-3 pp) p=${niStr})`,
    );
  }

  return {
    verdict: solveBar || costBar ? 'adopt_stop_gate' : 'keep_plain',
    discriminating_tasks: c.discriminating_tasks,
    min_discriminating_tasks: MIN_DISCRIMINATING_TASKS,
    headroom_floor_cleared: headroomCleared,
    solve_bar_passed: solveBar,
    cost_bar_passed: costBar,
    reasons,
  };
}

function summarizeCell(cellId: string, rows: readonly JoinedTrial[], plainCacheHitPct: number) {
  const tasks = [...new Set(rows.map((r) => r.telemetry.task))].sort();
  const byTask = new Map<string, JoinedTrial[]>();
  for (const r of rows) {
    const arr = byTask.get(r.telemetry.task) ?? [];
    arr.push(r);
    byTask.set(r.telemetry.task, arr);
  }
  const taskMeans = tasks.map((t) => {
    const tr = byTask.get(t)!;
    return tr.reduce((s, r) => s + r.pass, 0) / tr.length;
  });
  const passMean = taskBootstrapMean(taskMeans, { seed: SEED, draws: DRAWS })!;

  const taskCostRows = tasks.map((t) => {
    const tr = byTask.get(t)!;
    return {
      usd: tr.reduce((s, r) => s + r.usd, 0),
      solves: tr.reduce((s, r) => s + r.pass, 0),
    };
  });
  const cps = costPerSolve(taskCostRows, { seed: SEED, draws: DRAWS });

  const rerunFlips = tasks.map((t) => {
    const tr = byTask.get(t)!;
    return rerunFlip(tr.length, tr.reduce((s, r) => s + r.pass, 0))!;
  });
  const rerunFlipMean = taskBootstrapMean(rerunFlips, { seed: SEED, draws: DRAWS })!;
  const passHat2Vals = tasks.map((t) => {
    const tr = byTask.get(t)!;
    return passHatK(tr.length, tr.reduce((s, r) => s + r.pass, 0), 2)!;
  });
  const passHat2Mean = taskBootstrapMean(passHat2Vals, { seed: SEED, draws: DRAWS })!;
  const passAt2Vals = tasks.map((t) => {
    const tr = byTask.get(t)!;
    return passAtK(tr.length, tr.reduce((s, r) => s + r.pass, 0), 2)!;
  });
  const passAt2Mean = taskBootstrapMean(passAt2Vals, { seed: SEED, draws: DRAWS })!;

  const solves = rows.reduce((s, r) => s + r.pass, 0);
  const solvesToFail = rows.reduce((s, r) => s + r.pass_timeout_as_fail, 0);
  const usdTotal = rows.reduce((s, r) => s + r.usd, 0);
  const mainUsd = rows.reduce((s, r) => s + r.telemetry.proxy.main_usd, 0);
  const obsUsd = rows.reduce((s, r) => s + r.telemetry.proxy.observer_usd, 0);
  const wallTimes = rows.map((r) => r.telemetry.wall_s);
  const timeouts = rows.filter((r) => r.telemetry.timed_out).length;
  const timeoutPasses = rows.filter((r) => r.telemetry.timed_out && r.pass === 1).length;
  const inflightTimeouts = rows.filter((r) => r.telemetry.observer_inflight_timeout);
  const checksPassed = rows.reduce((s, r) => s + r.telemetry.checks_passed, 0);
  const checksTotal = rows.reduce((s, r) => s + r.telemetry.checks_total, 0);

  const mainIn = rows.reduce((s, r) => s + r.telemetry.proxy.main_input_tokens, 0);
  const mainCr = rows.reduce((s, r) => s + r.telemetry.proxy.main_cache_read_tokens, 0);
  const mainCw = rows.reduce((s, r) => s + r.telemetry.proxy.main_cache_write_tokens, 0);
  const mainOut = rows.reduce((s, r) => s + r.telemetry.proxy.main_output_tokens, 0);
  const cacheHitPct = mainIn > 0 ? (mainCr / mainIn) * 100 : 0;

  const sgChecks = rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_checks, 0);
  const sgErrs = rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_observer_errors, 0);
  const sgCheckedTrials = rows.filter((r) => r.telemetry.exposure.stop_gate_checks > 0);
  const sgDispatchedTrials = rows.filter(
    (r) => r.telemetry.exposure.stop_gate_checks > 0 || r.telemetry.proxy.observer_requests > 0,
  );
  const sgRemindedTrials = rows.filter((r) => r.telemetry.exposure.stop_gate_reminded > 0);
  const obsReqs = rows.reduce((s, r) => s + r.telemetry.proxy.observer_requests, 0);
  const sgLatMsTotal = rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_latency_ms_total, 0);

  const hasAnyProviderSafety = (r: JoinedTrial) =>
    r.telemetry.safety.any_main_safety_marker || r.telemetry.proxy.observer_refusal_requests > 0;
  const safetyAnyMain = rows.filter((r) => r.telemetry.safety.any_main_safety_marker);
  const safetyAnyProvider = rows.filter(hasAnyProviderSafety);
  const safetyTerminal = rows.filter((r) => r.telemetry.safety.terminal_safety_block);
  const nonTerminalRows = rows.filter((r) => !r.telemetry.safety.terminal_safety_block);
  const nonAnySafetyRows = rows.filter((r) => !hasAnyProviderSafety(r));

  const byHalf = (halfName: string) => {
    const hr = rows.filter((r) => r.telemetry.half === halfName);
    const hs = hr.reduce((s, r) => s + r.pass, 0);
    const hu = hr.reduce((s, r) => s + r.usd, 0);
    return {
      trials: hr.length,
      solves: hs,
      pass_rate: hr.length > 0 ? round(hs / hr.length, 6) : null,
      usd_per_trial: hr.length > 0 ? round(hu / hr.length, 6) : null,
      usd_per_solve: hs > 0 ? round(hu / hs, 6) : null,
      timeouts: hr.filter((r) => r.telemetry.timed_out).length,
      terminal_safety_blocks: hr.filter((r) => r.telemetry.safety.terminal_safety_block).length,
    };
  };

  return {
    cell: cellId,
    model: rows[0]!.telemetry.model,
    arm: rows[0]!.telemetry.arm,
    tasks: tasks.length,
    trials: rows.length,
    solves,
    pass_rate: round(passMean.estimate, 6),
    pass_rate_ci95: passMean.ci95 ? [round(passMean.ci95[0], 6), round(passMean.ci95[1], 6)] : null,
    pass_hat_2: round(passHat2Mean.estimate, 6),
    pass_hat_2_ci95: passHat2Mean.ci95 ? [round(passHat2Mean.ci95[0], 6), round(passHat2Mean.ci95[1], 6)] : null,
    pass_hat_2_tasks: tasks.filter((t) => byTask.get(t)!.every((r) => r.pass === 1)).length,
    pass_at_2: round(passAt2Mean.estimate, 6),
    pass_at_2_ci95: passAt2Mean.ci95 ? [round(passAt2Mean.ci95[0], 6), round(passAt2Mean.ci95[1], 6)] : null,
    pass_at_2_tasks: tasks.filter((t) => byTask.get(t)!.some((r) => r.pass === 1)).length,
    rerun_flip: round(rerunFlipMean.estimate, 6),
    rerun_flip_ci95: rerunFlipMean.ci95 ? [round(rerunFlipMean.ci95[0], 6), round(rerunFlipMean.ci95[1], 6)] : null,
    cost: {
      usd_per_trial: round(usdTotal / rows.length, 6),
      main_usd_per_trial: round(mainUsd / rows.length, 6),
      observer_usd_per_trial: round(obsUsd / rows.length, 6),
      observer_share_pct: usdTotal > 0 ? round((obsUsd / usdTotal) * 100, 3) : 0,
      usd_per_solve: cps.usd_per_solve !== null ? round(cps.usd_per_solve, 6) : null,
      usd_per_solve_ci95: cps.ci95 ? [round(cps.ci95[0], 6), round(cps.ci95[1], 6)] : null,
      deployment_equals_evaluation_inclusive: true,
    },
    timing: {
      median_wall_s: round(median(wallTimes)!, 2),
      p90_wall_s: round(quantile(wallTimes, 0.9)!, 2),
      mean_wall_s: round(wallTimes.reduce((a, b) => a + b, 0) / wallTimes.length, 2),
      timeouts,
      timeout_passes: timeoutPasses,
      observer_inflight_timeouts: inflightTimeouts.length,
      observer_inflight_timeout_trials: inflightTimeouts.map((r) => r.telemetry.trial_id),
    },
    timeout_as_fail: {
      solves: solvesToFail,
      pass_rate: round(solvesToFail / rows.length, 6),
    },
    partial_checks: {
      passed: checksPassed,
      total: checksTotal,
      rate: checksTotal > 0 ? round(checksPassed / checksTotal, 6) : 0,
    },
    cache: {
      main_requests: rows.reduce((s, r) => s + r.telemetry.proxy.main_requests, 0),
      main_input_tokens: mainIn,
      main_cache_read_tokens: mainCr,
      main_cache_write_tokens: mainCw,
      main_output_tokens: mainOut,
      main_cache_hit_pct: round(cacheHitPct, 3),
      delta_pp_vs_plain: round(cacheHitPct - plainCacheHitPct, 3),
    },
    safety: {
      any_marker_trials: safetyAnyMain.length,
      any_provider_refusal_trials: safetyAnyProvider.length,
      terminal_safety_block_trials: safetyTerminal.length,
      recovered_safety_trials: safetyAnyMain.length - safetyTerminal.length,
      main_anthropic_refusal_requests: rows.reduce((s, r) => s + r.telemetry.safety.main_anthropic_refusal_requests, 0),
      observer_refusal_requests: rows.reduce((s, r) => s + r.telemetry.proxy.observer_refusal_requests, 0),
      excluding_terminal_safety: {
        solves: nonTerminalRows.reduce((s, r) => s + r.pass, 0),
        trials: nonTerminalRows.length,
        pass_rate:
          nonTerminalRows.length > 0
            ? round(nonTerminalRows.reduce((s, r) => s + r.pass, 0) / nonTerminalRows.length, 6)
            : null,
      },
      excluding_any_provider_safety: {
        solves: nonAnySafetyRows.reduce((s, r) => s + r.pass, 0),
        trials: nonAnySafetyRows.length,
        pass_rate:
          nonAnySafetyRows.length > 0
            ? round(nonAnySafetyRows.reduce((s, r) => s + r.pass, 0) / nonAnySafetyRows.length, 6)
            : null,
      },
    },
    exposure: {
      ideal_launch_check_ok_trials: rows.filter((r) => r.telemetry.ideal_launch_check_ok === true).length,
      exposure_file_trials: rows.filter((r) => r.telemetry.exposure_file_exists).length,
      extension_loaded_trials: rows.filter((r) => r.telemetry.exposure.extension_loaded > 0).length,
      stop_gate_checked_trials: sgCheckedTrials.length,
      stop_gate_dispatched_trials: sgDispatchedTrials.length,
      stop_gate_checks: sgChecks,
      stop_gate_reminded: rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_reminded, 0),
      stop_gate_reminded_trials: sgRemindedTrials.length,
      stop_gate_reminded_passes: sgRemindedTrials.filter((r) => r.pass === 1).length,
      stop_gate_reminded_fails: sgRemindedTrials.filter((r) => r.pass === 0).length,
      stop_gate_skipped: rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_skipped, 0),
      stop_gate_observer_errors: sgErrs,
      stop_gate_mean_latency_s: sgChecks > 0 ? round(sgLatMsTotal / sgChecks / 1000, 2) : null,
      observer_proxy_requests: obsReqs,
      observer_captured_requests: rows.reduce((s, r) => s + r.telemetry.proxy.gemini_captured_requests, 0),
      observer_schema_matches: rows.reduce((s, r) => s + r.telemetry.proxy.observer_schema_matches, 0),
      observer_thinking_high_matches: rows.reduce((s, r) => s + r.telemetry.proxy.observer_thinking_high_matches, 0),
      observer_max_tokens_24576_matches: rows.reduce((s, r) => s + r.telemetry.proxy.observer_max_tokens_24576_matches, 0),
    },
    by_half: {
      half1: byHalf('half1'),
      half2: byHalf('half2'),
    },
  };
}

function buildContrast(
  id: string,
  cellA: string,
  cellB: string,
  rowsA: readonly JoinedTrial[],
  rowsB: readonly JoinedTrial[],
  opts: {
    useTimeoutAsFail?: boolean;
    allowedTasks?: ReadonlySet<string>;
    dropPairIf?: (a: JoinedTrial, b: JoinedTrial) => boolean;
  } = {},
): ContrastResult {
  const key = (r: JoinedTrial) => `${r.telemetry.task}#a${r.telemetry.attempt}`;
  const mapA = new Map<string, JoinedTrial>();
  for (const r of rowsA) {
    const k = key(r);
    if (mapA.has(k)) throw new Error(`duplicate ${cellA} pair key: ${k}`);
    mapA.set(k, r);
  }
  const mapB = new Map<string, JoinedTrial>();
  for (const r of rowsB) {
    const k = key(r);
    if (mapB.has(k)) throw new Error(`duplicate ${cellB} pair key: ${k}`);
    mapB.set(k, r);
  }
  if (mapA.size !== mapB.size) {
    throw new Error(`unequal pair counts in ${id}: ${cellA}=${mapA.size} vs ${cellB}=${mapB.size}`);
  }
  for (const k of mapA.keys()) {
    if (!mapB.has(k)) throw new Error(`unmatched ${cellA} pair key in ${id}: ${k}`);
  }
  const sharedKeys = [...mapA.keys()].sort();

  const pairs: PairedItem[] = [];
  const taskPairs = new Map<string, Array<{ a: JoinedTrial; b: JoinedTrial }>>();
  let aOnly = 0;
  let bOnly = 0;

  for (const k of sharedKeys) {
    const a = mapA.get(k)!;
    const b = mapB.get(k)!;
    if (opts.allowedTasks && !opts.allowedTasks.has(a.telemetry.task)) continue;
    if (opts.dropPairIf && opts.dropPairIf(a, b)) continue;
    const va = opts.useTimeoutAsFail ? a.pass_timeout_as_fail : a.pass;
    const vb = opts.useTimeoutAsFail ? b.pass_timeout_as_fail : b.pass;
    pairs.push({ id: k, cluster: a.telemetry.task, a: va, b: vb });
    const list = taskPairs.get(a.telemetry.task) ?? [];
    list.push({ a, b });
    taskPairs.set(a.telemetry.task, list);
    if (va === 1 && vb === 0) aOnly++;
    if (va === 0 && vb === 1) bOnly++;
  }

  const delta = clusteredPairedDelta(pairs, { seed: SEED, draws: DRAWS });
  const pBootTwoSided = delta.bootstrap.length > 0 ? bootstrapTwoSidedP(delta.bootstrap) : 1;
  const pNi = nonInferiorityP(delta, NI_MARGIN, 'higher');
  const pwr: PowerNote = powerNote(delta, { alpha: ALPHA, binary: true });

  const tasks = [...taskPairs.keys()].sort();
  let better = 0;
  let worse = 0;
  let tied = 0;
  const cpsItems: Array<{ task: string; usd_a: number; solves_a: number; usd_b: number; solves_b: number }> = [];
  const flipInputs: Array<{ a: number; b: number }> = [];
  const ph2Pairs: PairedItem[] = [];

  for (const task of tasks) {
    const list = taskPairs.get(task)!;
    const sa = list.reduce((s, p) => s + (opts.useTimeoutAsFail ? p.a.pass_timeout_as_fail : p.a.pass), 0);
    const sb = list.reduce((s, p) => s + (opts.useTimeoutAsFail ? p.b.pass_timeout_as_fail : p.b.pass), 0);
    const ma = sa / list.length;
    const mb = sb / list.length;
    if (mb > ma + 1e-12) better++;
    else if (mb < ma - 1e-12) worse++;
    else tied++;
    flipInputs.push({ a: ma, b: mb });
    cpsItems.push({
      task,
      usd_a: list.reduce((s, p) => s + p.a.usd, 0),
      solves_a: sa,
      usd_b: list.reduce((s, p) => s + p.b.usd, 0),
      solves_b: sb,
    });
    if (list.length === 2) {
      ph2Pairs.push({
        id: task,
        cluster: task,
        a: sa === 2 ? 1 : 0,
        b: sb === 2 ? 1 : 0,
      });
    }
  }

  const ph2Delta = ph2Pairs.length >= 2 ? clusteredPairedDelta(ph2Pairs, { seed: SEED, draws: DRAWS }) : null;
  const cps = pairedCostDeltaAndRatio(cpsItems, { seed: SEED, draws: DRAWS });

  return {
    id,
    a: cellA,
    b: cellB,
    n_tasks: tasks.length,
    n_pairs: pairs.length,
    solves_a: pairs.reduce((s, p) => s + p.a, 0),
    solves_b: pairs.reduce((s, p) => s + p.b, 0),
    rate_a: round(delta.mean_a, 6),
    rate_b: round(delta.mean_b, 6),
    delta: round(delta.delta, 6),
    ci95: delta.ci95 ? [round(delta.ci95[0], 6), round(delta.ci95[1], 6)] : null,
    p_sign_flip: round(delta.p_two_sided, 6),
    p_boot_two_sided: round(pBootTwoSided, 6),
    p_method: delta.p_method,
    p_non_inferiority_3pp: pNi !== null ? round(pNi, 6) : null,
    pass_hat_2_delta: ph2Delta ? round(ph2Delta.delta, 6) : null,
    pass_hat_2_ci95: ph2Delta?.ci95 ? [round(ph2Delta.ci95[0], 6), round(ph2Delta.ci95[1], 6)] : null,
    se_cluster: delta.se_cluster !== null ? round(delta.se_cluster, 6) : null,
    design_effect: delta.design_effect !== null ? round(delta.design_effect, 6) : null,
    effective_n: delta.effective_n !== null ? round(delta.effective_n, 4) : null,
    mde_alpha05: pwr.mde !== null ? round(pwr.mde, 6) : null,
    tasks_better: better,
    tasks_worse: worse,
    tasks_tied: tied,
    discriminating_tasks: better + worse,
    harness_flip: round(flipInputs.length > 0 ? flipInputs.reduce((s, x) => s + harnessFlip(x.a, x.b), 0) / flipInputs.length : 0, 6),
    mcnemar_attempts: exactMcNemar(pairs),
    cps,
  };
}

function fmtPct(x: number | null): string {
  return x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`;
}

function fmtPp(x: number | null): string {
  if (x === null) return 'n/a';
  const v = x * 100;
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)} pp`;
}

function fmtUsd(x: number | null): string {
  return x === null ? 'n/a' : `$${x.toFixed(2)}`;
}

function fmtP(x: number | null): string {
  return x === null ? 'n/a' : x.toFixed(4);
}

export function runAnalysis(args: {
  resultsDir: string;
  telemetryPath: string;
  refusalsPath: string;
  lookupFailsPath: string;
  subsetsPath: string;
  outDir: string;
}) {
  const manifest = readJsonFile<MatrixManifest>(join(args.resultsDir, 'manifest.json'));
  const records = readJsonLines<TrialRecord>(join(args.resultsDir, 'trials.jsonl'));
  const problems = validateRecords(records, manifest);
  if (problems.length) {
    throw new Error(`validateRecords failed (${problems.length}): ${problems.slice(0, 5).join('; ')}`);
  }

  const telemetryRows = readJsonLines<StopGate52TelemetryRow>(args.telemetryPath);
  if (telemetryRows.length !== records.length) {
    throw new Error(`telemetry row count ${telemetryRows.length} !== trial record count ${records.length}`);
  }
  const telemetryById = new Map<string, StopGate52TelemetryRow>();
  for (const row of telemetryRows) {
    if (telemetryById.has(row.trial_id)) {
      throw new Error(`duplicate telemetry trial_id: ${row.trial_id}`);
    }
    telemetryById.set(row.trial_id, row);
  }

  const refusals = readJsonFile<RefusalsDoc>(args.refusalsPath);
  const refusalSet = new Set(refusals.trial_ids);
  if (!existsSync(args.lookupFailsPath)) {
    throw new Error(`missing required lookup-fails.json: ${args.lookupFailsPath}`);
  }
  const lookupFails = readJsonFile<LookupFailsDoc>(args.lookupFailsPath);
  const lookupSet = new Set(lookupFails.trial_ids);
  const recordIdSet = new Set(records.map((r) => r.trial_id));
  for (const id of lookupSet) {
    if (!recordIdSet.has(id)) {
      throw new Error(`lookup-fails.json references unknown trial_id: ${id}`);
    }
  }
  for (const id of refusalSet) {
    if (!recordIdSet.has(id)) {
      throw new Error(`refusals.json references unknown trial_id: ${id}`);
    }
  }
  const subsetsDoc = readJsonFile<SubsetsDoc>(args.subsetsPath);
  const allowedCells = new Set<string>(CELL_ORDER);

  const joined: JoinedTrial[] = records.map((record) => {
    if (!allowedCells.has(record.cell)) {
      throw new Error(`unexpected cell on ${record.trial_id}: ${record.cell}`);
    }
    const telemetry = telemetryById.get(record.trial_id);
    if (!telemetry) throw new Error(`missing telemetry for ${record.trial_id}`);
    if (telemetry.cell !== record.cell || telemetry.task !== record.task) {
      throw new Error(
        `telemetry coordinate mismatch on ${record.trial_id}: tel=(${telemetry.cell},${telemetry.task}) vs trial=(${record.cell},${record.task})`,
      );
    }
    if (telemetry.grade !== record.grade) {
      throw new Error(`telemetry grade mismatch on ${record.trial_id}: tel=${telemetry.grade} vs trial=${record.grade}`);
    }
    const recAttempt = (record as unknown as { frontier?: { attempt?: number } }).frontier?.attempt;
    if (recAttempt !== undefined && telemetry.attempt !== recAttempt) {
      throw new Error(`telemetry attempt mismatch on ${record.trial_id}: tel=${telemetry.attempt} vs trial=${recAttempt}`);
    }
    if (telemetry.timed_out !== (record.termination === 'timeout')) {
      throw new Error(
        `telemetry timeout mismatch on ${record.trial_id}: tel=${telemetry.timed_out} vs trial=${record.termination}`,
      );
    }
    if (telemetry.safety.in_refusals_json !== refusalSet.has(record.trial_id)) {
      throw new Error(`refusals.json parity mismatch on ${record.trial_id}`);
    }
    const val = trialValue(record, 'verifier_decides');
    if (val === null) throw new Error(`trial ${record.trial_id} is not scored (grade=${record.grade})`);
    if (!record.usage || typeof record.usage.usd !== 'number' || !Number.isFinite(record.usage.usd) || record.usage.usd < 0) {
      throw new Error(`missing or invalid usage.usd on ${record.trial_id}`);
    }
    const usdReserved = (record.usage as unknown as { usd_reserved?: number }).usd_reserved;
    if (usdReserved !== undefined && usdReserved !== 0) {
      throw new Error(`non-zero usage.usd_reserved on ${record.trial_id}: ${usdReserved}`);
    }
    if (
      !Number.isFinite(telemetry.proxy.main_usd) ||
      telemetry.proxy.main_usd < 0 ||
      !Number.isFinite(telemetry.proxy.observer_usd) ||
      telemetry.proxy.observer_usd < 0
    ) {
      throw new Error(
        `invalid telemetry USD on ${record.trial_id}: main=${telemetry.proxy.main_usd} observer=${telemetry.proxy.observer_usd}`,
      );
    }
    const telUsd = telemetry.proxy.main_usd + telemetry.proxy.observer_usd;
    if (Math.abs(record.usage.usd - telUsd) > 1e-4) {
      throw new Error(`USD mismatch on ${record.trial_id}: trials=${record.usage.usd} vs telemetry=${telUsd}`);
    }
    const penalized = lookupSet.has(record.trial_id);
    const pass: 0 | 1 = penalized ? 0 : val;
    const passToFail: 0 | 1 = record.termination === 'timeout' ? 0 : pass;
    return {
      record,
      telemetry,
      pass,
      pass_timeout_as_fail: passToFail,
      usd: record.usage.usd,
    };
  });

  const byCell = new Map<string, JoinedTrial[]>();
  for (const r of joined) {
    const arr = byCell.get(r.record.cell) ?? [];
    arr.push(r);
    byCell.set(r.record.cell, arr);
  }

  const plainRows = byCell.get(BASELINE_CELL);
  const sgRows = byCell.get(TREATMENT_CELL);
  if (!plainRows?.length || !sgRows?.length) {
    throw new Error(`missing required cells: ${BASELINE_CELL}=${plainRows?.length ?? 0}, ${TREATMENT_CELL}=${sgRows?.length ?? 0}`);
  }

  const plainIn = plainRows.reduce((s, r) => s + r.telemetry.proxy.main_input_tokens, 0);
  const plainCr = plainRows.reduce((s, r) => s + r.telemetry.proxy.main_cache_read_tokens, 0);
  const plainCacheHitPct = plainIn > 0 ? (plainCr / plainIn) * 100 : 0;

  const cells: Record<string, ReturnType<typeof summarizeCell>> = {};
  for (const cellId of CELL_ORDER) {
    cells[cellId] = summarizeCell(cellId, byCell.get(cellId)!, plainCacheHitPct);
  }

  const hr = runHeadroom(
    joined.map((r) => ({ arm: r.telemetry.cell, task: r.telemetry.task, pass: r.pass })),
  );
  const armMaps = CELL_ORDER.map((cellId) => {
    const rows = byCell.get(cellId)!;
    const m = new Map<string, number>();
    const tasks = [...new Set(rows.map((r) => r.telemetry.task))];
    for (const t of tasks) {
      const tr = rows.filter((r) => r.telemetry.task === t);
      m.set(t, tr.reduce((s, r) => s + r.pass, 0) / tr.length);
    }
    return m;
  });
  const canTellSet = runCanTellApart(armMaps);
  const plainByPair = new Map<string, JoinedTrial>();
  for (const r of plainRows) {
    const k = `${r.record.task}#a${r.telemetry.attempt}`;
    if (plainByPair.has(k)) throw new Error(`duplicate plain pair key: ${k}`);
    plainByPair.set(k, r);
  }
  const sgByPair = new Map<string, JoinedTrial>();
  for (const r of sgRows) {
    const k = `${r.record.task}#a${r.telemetry.attempt}`;
    if (sgByPair.has(k)) throw new Error(`duplicate stop-gate pair key: ${k}`);
    sgByPair.set(k, r);
  }
  if (plainByPair.size !== sgByPair.size) {
    throw new Error(`unpaired cells: plain=${plainByPair.size} vs stop-gate=${sgByPair.size}`);
  }
  const allPairItems = [...plainByPair.keys()].sort().map((k) => {
    const a = plainByPair.get(k)!;
    const b = sgByPair.get(k);
    if (!b) throw new Error(`missing stop-gate pair for ${k}`);
    return { cluster: a.record.task, a: a.pass, b: b.pass };
  });
  const ph = pairHeadroom(allPairItems, canTellSet)!;

  const primary = buildContrast('stop-gate_vs_plain', BASELINE_CELL, TREATMENT_CELL, plainRows, sgRows);
  const decision = evaluatePreregDecision(primary);

  const fresh34Set = new Set(subsetsDoc.subsets.fresh_34.tasks);
  const untouched29Set = new Set(subsetsDoc.subsets.untouched_29.tasks);
  const overlap18Set = new Set(subsetsDoc.subsets.v2_overlap_18.tasks);

  const sensitivities = {
    fresh_34: buildContrast('fresh_34', BASELINE_CELL, TREATMENT_CELL, plainRows, sgRows, {
      allowedTasks: fresh34Set,
    }),
    untouched_29: buildContrast('untouched_29', BASELINE_CELL, TREATMENT_CELL, plainRows, sgRows, {
      allowedTasks: untouched29Set,
    }),
    v2_overlap_18: buildContrast('v2_overlap_18', BASELINE_CELL, TREATMENT_CELL, plainRows, sgRows, {
      allowedTasks: overlap18Set,
    }),
    unblocked_pairs_terminal_main: buildContrast(
      'unblocked_pairs_terminal_main',
      BASELINE_CELL,
      TREATMENT_CELL,
      plainRows,
      sgRows,
      {
        dropPairIf: (a, b) => a.telemetry.safety.terminal_safety_block || b.telemetry.safety.terminal_safety_block,
      },
    ),
    unblocked_pairs_any_provider: buildContrast(
      'unblocked_pairs_any_provider',
      BASELINE_CELL,
      TREATMENT_CELL,
      plainRows,
      sgRows,
      {
        dropPairIf: (a, b) =>
          a.telemetry.safety.any_main_safety_marker ||
          a.telemetry.proxy.observer_refusal_requests > 0 ||
          b.telemetry.safety.any_main_safety_marker ||
          b.telemetry.proxy.observer_refusal_requests > 0,
      },
    ),
    timeout_as_fail: buildContrast('timeout_as_fail', BASELINE_CELL, TREATMENT_CELL, plainRows, sgRows, {
      useTimeoutAsFail: true,
    }),
    excluding_observer_inflight_timeouts: buildContrast(
      'excluding_observer_inflight_timeouts',
      BASELINE_CELL,
      TREATMENT_CELL,
      plainRows,
      sgRows,
      {
        dropPairIf: (a, b) => a.telemetry.observer_inflight_timeout || b.telemetry.observer_inflight_timeout,
      },
    ),
  };

  const parseIsoMs = (ts: string, label: string): number => {
    const ms = Date.parse(ts);
    if (!Number.isFinite(ms)) throw new Error(`invalid ISO timestamp for ${label}: ${ts}`);
    return ms;
  };
  const h1EndTimes = joined
    .filter((r) => r.telemetry.half === 'half1')
    .map((r) => r.record.ended_at)
    .filter((s): s is string => typeof s === 'string')
    .map((s) => ({ s, ms: parseIsoMs(s, 'half1 ended_at') }))
    .sort((a, b) => a.ms - b.ms);
  const h1Ended = h1EndTimes.at(-1)?.s ?? null;
  const h2StartTimes = joined
    .filter((r) => r.telemetry.half === 'half2')
    .map((r) => r.record.started_at)
    .filter((s): s is string => typeof s === 'string')
    .map((s) => ({ s, ms: parseIsoMs(s, 'half2 started_at') }))
    .sort((a, b) => a.ms - b.ms);
  const h2Started = h2StartTimes.at(0)?.s ?? null;
  const h2AttPath = join(args.resultsDir, 'shards', 's01-opus', 'half2', 'attestation.json');
  const h2AttestedAt = existsSync(h2AttPath)
    ? (readJsonFile<{ attested_at?: string }>(h2AttPath).attested_at ?? null)
    : null;
  const cooldownTrialToTrialS =
    h1Ended && h2Started ? round((parseIsoMs(h2Started, 'h2Started') - parseIsoMs(h1Ended, 'h1Ended')) / 1000, 1) : null;
  const cooldownToAttestationS =
    h1Ended && h2AttestedAt
      ? round((parseIsoMs(h2AttestedAt, 'h2AttestedAt') - parseIsoMs(h1Ended, 'h1Ended')) / 1000, 1)
      : null;

  const allTasks = [...new Set(joined.map((r) => r.record.task))].sort();
  const perTask = allTasks.map((task) => {
    if (!fresh34Set.has(task) && !overlap18Set.has(task)) {
      throw new Error(`task not present in subsets.json partition: ${task}`);
    }
    const pa = plainRows.filter((r) => r.record.task === task).sort((x, y) => x.telemetry.attempt - y.telemetry.attempt);
    const sg = sgRows.filter((r) => r.record.task === task).sort((x, y) => x.telemetry.attempt - y.telemetry.attempt);
    const pSolves = pa.reduce((s, r) => s + r.pass, 0);
    const sgSolves = sg.reduce((s, r) => s + r.pass, 0);
    return {
      task,
      subset: fresh34Set.has(task) ? (untouched29Set.has(task) ? 'untouched_29' : 'fresh_34_v2_pilot') : 'v2_overlap_18',
      plain_solves: pSolves,
      stop_gate_solves: sgSolves,
      delta_solves: sgSolves - pSolves,
      plain_usd_per_trial: round(pa.reduce((s, r) => s + r.usd, 0) / pa.length, 6),
      stop_gate_usd_per_trial: round(sg.reduce((s, r) => s + r.usd, 0) / sg.length, 6),
      stop_gate_checks: sg.reduce((s, r) => s + r.telemetry.exposure.stop_gate_checks, 0),
      stop_gate_reminded: sg.reduce((s, r) => s + r.telemetry.exposure.stop_gate_reminded, 0),
      terminal_safety_plain: pa.filter((r) => r.telemetry.safety.terminal_safety_block).length,
      terminal_safety_stop_gate: sg.filter((r) => r.telemetry.safety.terminal_safety_block).length,
    };
  });

  const totalAnthropic = joined.reduce((s, r) => s + r.telemetry.proxy.anthropic_requests, 0);
  const totalAnthropicCap = joined.reduce((s, r) => s + r.telemetry.proxy.anthropic_captured_requests, 0);
  const totalEffortMismatch = joined.reduce((s, r) => s + r.telemetry.proxy.effort_mismatch_requests, 0);
  const sgProxyObs = sgRows.reduce((s, r) => s + r.telemetry.proxy.observer_requests, 0);
  const sgCapObs = sgRows.reduce((s, r) => s + r.telemetry.proxy.gemini_captured_requests, 0);
  const sgSchemaObs = sgRows.reduce((s, r) => s + r.telemetry.proxy.observer_schema_matches, 0);
  const sgThinkHighObs = sgRows.reduce((s, r) => s + r.telemetry.proxy.observer_thinking_high_matches, 0);
  const sgMax24576Obs = sgRows.reduce((s, r) => s + r.telemetry.proxy.observer_max_tokens_24576_matches, 0);
  const sgCheckedEvents = sgRows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_checks, 0);
  const sgInflightTimeouts = sgRows.filter((r) => r.telemetry.observer_inflight_timeout).length;

  const invariants = {
    total_trials: joined.length,
    scored_trials: joined.length,
    excluded_trials: 0,
    lookup_penalized_trials: lookupSet.size,
    refusals_json_trials: refusals.trial_ids.length,
    plain_launch_check_ok: plainRows.filter((r) => r.telemetry.ideal_launch_check_ok === true).length,
    stop_gate_launch_check_ok: sgRows.filter((r) => r.telemetry.ideal_launch_check_ok === true).length,
    plain_exposure_files: plainRows.filter((r) => r.telemetry.exposure_file_exists).length,
    plain_google_requests: plainRows.reduce((s, r) => s + r.telemetry.proxy.gemini_requests, 0),
    stop_gate_extension_loaded: sgRows.filter((r) => r.telemetry.exposure.extension_loaded > 0).length,
    anthropic_requests: totalAnthropic,
    anthropic_captured_requests: totalAnthropicCap,
    anthropic_effort_mismatch_requests: totalEffortMismatch,
    google_observer_proxy_requests: sgProxyObs,
    google_observer_captured_requests: sgCapObs,
    google_observer_schema_matches: sgSchemaObs,
    google_observer_thinking_high_matches: sgThinkHighObs,
    google_observer_max_tokens_24576_matches: sgMax24576Obs,
    stop_gate_checked_events: sgCheckedEvents,
    observer_inflight_timeouts: sgInflightTimeouts,
    observer_parity_exact:
      sgProxyObs === sgCapObs &&
      sgProxyObs === sgSchemaObs &&
      sgProxyObs === sgThinkHighObs &&
      sgProxyObs === sgMax24576Obs &&
      sgProxyObs === sgCheckedEvents + sgInflightTimeouts,
    stop_gate_observer_errors: sgRows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_observer_errors, 0),
    google_observer_refusals: sgRows.reduce((s, r) => s + r.telemetry.proxy.observer_refusal_requests, 0),
    cooldown_half1_last_ended: h1Ended,
    cooldown_half2_attested_at: h2AttestedAt,
    cooldown_half2_first_started: h2Started,
    cooldown_trial_to_trial_s: cooldownTrialToTrialS,
    cooldown_to_attestation_s: cooldownToAttestationS,
    cooldown_floor_s: COOLDOWN_FLOOR_S,
    cooldown_passed:
      cooldownToAttestationS !== null &&
      cooldownToAttestationS >= COOLDOWN_FLOOR_S &&
      cooldownTrialToTrialS !== null &&
      cooldownTrialToTrialS >= COOLDOWN_FLOOR_S,
  };

  const analysis = {
    schema: 'opus-stop-gate-52-analysis-output/1',
    run_id: manifest.run_id,
    pricing_file: 'runner/pricing/prices-2026-12-11.json',
    seed: SEED,
    draws: DRAWS,
    alpha: ALPHA,
    non_inferiority_margin: NI_MARGIN,
    min_discriminating_tasks: MIN_DISCRIMINATING_TASKS,
    family_size: 1,
    decision,
    headroom: {
      counts: hr.counts,
      pair: {
        tasks: ph.tasks,
        run_can_tell_apart: ph.run_can_tell_apart,
        both_passed: ph.both_passed,
        both_failed: ph.both_failed,
        room_above_plain: round(ph.room_above_a, 6),
        room_below_plain: round(ph.room_below_a, 6),
        room_above_stop_gate: round(ph.room_above_b, 6),
      },
    },
    cells,
    primary_contrast: primary,
    sensitivities,
    invariants,
    per_task: perTask,
  };

  const lines: string[] = [
    '# Opus Stop-Gate 52-Task Confirmation: Deterministic Analysis',
    '',
    `Run: \`${manifest.run_id}\` · ${joined.length} scored trials (52 tasks x 2 attempts x 2 Pi 1.5.0 setups on Claude Opus 5.5 high effort) · seed ${SEED}, ${DRAWS.toLocaleString()} task-clustered draws, single primary contrast (family size 1).`,
    '',
    `- **Preregistered verdict:** \`${decision.verdict}\` (discriminating tasks: ${decision.discriminating_tasks}/${MIN_DISCRIMINATING_TASKS} floor; solve bar: ${decision.solve_bar_passed}; cost-per-solve bar: ${decision.cost_bar_passed})`,
    '',
    '## Per-setup summary',
    '',
    '| Setup | Solves | Pass rate (95% CI) | pass^2 (95% CI) | pass@2 (95% CI) | Rerun flip (95% CI) | USD/solve (95% CI) | USD/trial | Median / p90 wall | Timeouts | Cache hit (vs plain) | Safety (term / any-main / any-prov) |',
    '|---|---:|---|---|---|---|---|---:|---|---:|---|---|',
  ];

  for (const cellId of CELL_ORDER) {
    const c = cells[cellId]!;
    const prCi = c.pass_rate_ci95 ? `[${fmtPct(c.pass_rate_ci95[0])}, ${fmtPct(c.pass_rate_ci95[1])}]` : 'n/a';
    const phCi = c.pass_hat_2_ci95 ? `[${fmtPct(c.pass_hat_2_ci95[0])}, ${fmtPct(c.pass_hat_2_ci95[1])}]` : 'n/a';
    const paCi = c.pass_at_2_ci95 ? `[${fmtPct(c.pass_at_2_ci95[0])}, ${fmtPct(c.pass_at_2_ci95[1])}]` : 'n/a';
    const rfCi = c.rerun_flip_ci95 ? `[${fmtPct(c.rerun_flip_ci95[0])}, ${fmtPct(c.rerun_flip_ci95[1])}]` : 'n/a';
    const cpsCi = c.cost.usd_per_solve_ci95
      ? `[${fmtUsd(c.cost.usd_per_solve_ci95[0])}, ${fmtUsd(c.cost.usd_per_solve_ci95[1])}]`
      : 'n/a';
    const ch =
      cellId === BASELINE_CELL
        ? `${c.cache.main_cache_hit_pct.toFixed(2)}%`
        : `${c.cache.main_cache_hit_pct.toFixed(2)}% (${c.cache.delta_pp_vs_plain >= 0 ? '+' : ''}${c.cache.delta_pp_vs_plain.toFixed(2)} pp)`;
    lines.push(
      `| ${c.cell} | ${c.solves}/${c.trials} | ${fmtPct(c.pass_rate)} ${prCi} | ${fmtPct(c.pass_hat_2)} ${phCi} | ${fmtPct(c.pass_at_2)} ${paCi} | ${fmtPct(c.rerun_flip)} ${rfCi} | ${fmtUsd(c.cost.usd_per_solve)} ${cpsCi} | ${fmtUsd(c.cost.usd_per_trial)} | ${c.timing.median_wall_s.toFixed(1)}s / ${c.timing.p90_wall_s.toFixed(1)}s | ${c.timing.timeouts} | ${ch} | ${c.safety.terminal_safety_block_trials} / ${c.safety.any_marker_trials} / ${c.safety.any_provider_refusal_trials} |`,
    );
  }

  lines.push('', '## Primary contrast and secondary sensitivities (opus-stop-gate minus opus-plain)', '');
  lines.push(
    '| Slice | Tasks (pairs) | Solves (SG vs plain) | Solve delta (95% CI) | Tasks B>A / B<A / tied | Sign-flip p | Boot p | NI(-3 pp) p | CPS (SG vs plain) | CPS ratio (95% CI) | CPS boot p |',
  );
  lines.push('|---|---:|---|---|---|---:|---:|---:|---|---|---:|');
  const allContrasts: Array<[string, ContrastResult]> = [
    ['Primary (all 52 tasks)', primary],
    ['fresh_34 (outside v2 counted)', sensitivities.fresh_34],
    ['untouched_29 (outside v2 counted + pilot)', sensitivities.untouched_29],
    ['v2_overlap_18 (shared with ideal-harness-v2)', sensitivities.v2_overlap_18],
    ['unblocked_pairs_terminal_main', sensitivities.unblocked_pairs_terminal_main],
    ['unblocked_pairs_any_provider', sensitivities.unblocked_pairs_any_provider],
    ['timeout_as_fail', sensitivities.timeout_as_fail],
    ['excluding_observer_inflight_timeouts', sensitivities.excluding_observer_inflight_timeouts],
  ];
  for (const [label, c] of allContrasts) {
    const dCi = c.ci95 ? `[${fmtPp(c.ci95[0])}, ${fmtPp(c.ci95[1])}]` : 'n/a';
    const rVal = c.cps.ratio.ratio !== null ? `${c.cps.ratio.ratio.toFixed(2)}x` : 'n/a';
    const rCi = c.cps.ratio.ci95 ? `[${c.cps.ratio.ci95[0].toFixed(2)}x, ${c.cps.ratio.ci95[1].toFixed(2)}x]` : 'n/a';
    lines.push(
      `| ${label} | ${c.n_tasks} (${c.n_pairs}) | ${c.solves_b}/${c.n_pairs} vs ${c.solves_a}/${c.n_pairs} | ${fmtPp(c.delta)} ${dCi} | ${c.tasks_better} / ${c.tasks_worse} / ${c.tasks_tied} | ${fmtP(c.p_sign_flip)} | ${fmtP(c.p_boot_two_sided)} | ${fmtP(c.p_non_inferiority_3pp)} | ${fmtUsd(c.cps.cps_b)} vs ${fmtUsd(c.cps.cps_a)} | ${rVal} ${rCi} | ${fmtP(c.cps.p_boot_two_sided)} |`,
    );
  }

  lines.push('', '## Wire, parity, and cooldown invariants', '');
  lines.push(
    `- Plain launch checks ok: ${invariants.plain_launch_check_ok}/${plainRows.length}; stop-gate launch checks ok: ${invariants.stop_gate_launch_check_ok}/${sgRows.length}; plain exposure files: ${invariants.plain_exposure_files}/${plainRows.length}; plain Google calls: ${invariants.plain_google_requests}`,
  );
  lines.push(
    `- Anthropic wire compliance: ${invariants.anthropic_requests - invariants.anthropic_effort_mismatch_requests}/${invariants.anthropic_requests} calls at output_config.effort=high and thinking.type=adaptive (${invariants.anthropic_captured_requests} captured)`,
  );
  lines.push(
    `- Google observer 1:1 parity: ${invariants.google_observer_proxy_requests} proxy calls == ${invariants.google_observer_captured_requests} captured == ${invariants.google_observer_thinking_high_matches} thinkingLevel=high == ${invariants.google_observer_max_tokens_24576_matches} maxOutputTokens=24576 == ${invariants.google_observer_schema_matches} submit_stop_gate_decision == ${invariants.stop_gate_checked_events} stop_gate_checked + ${invariants.observer_inflight_timeouts} observer_inflight_timeouts (exact=${invariants.observer_parity_exact})`,
  );
  lines.push(
    `- Observer errors: ${invariants.stop_gate_observer_errors}/${invariants.stop_gate_checked_events}; observer safety refusals: ${invariants.google_observer_refusals}/${invariants.google_observer_proxy_requests}`,
  );
  lines.push(
    `- Half 1 -> Half 2 cooldown: ${invariants.cooldown_to_attestation_s}s to Half-2 attestation / ${invariants.cooldown_trial_to_trial_s}s trial-to-trial (floor >= ${invariants.cooldown_floor_s}s; passed=${invariants.cooldown_passed})`,
  );
  lines.push('');

  mkdirSync(args.outDir, { recursive: true });
  writeFileSync(join(args.outDir, 'analysis.json'), JSON.stringify(analysis, null, 2) + '\n');
  writeFileSync(join(args.outDir, 'analysis.md'), lines.join('\n'));
  return analysis;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const arg = (flag: string, fallback: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
  };
  const resultsDir = resolve(arg('--results', 'docs/benchmarks/2026-12-opus-stop-gate-52/results/merged'));
  const telemetryPath = resolve(arg('--telemetry', join(resultsDir, 'telemetry.jsonl')));
  const refusalsPath = resolve(arg('--refusals', join(resultsDir, '..', 'refusals.json')));
  const lookupFailsPath = resolve(arg('--lookup-fails', join(resultsDir, '..', 'lookup-fails.json')));
  const subsetsPath = resolve(arg('--subsets', join(resultsDir, '..', '..', 'subsets.json')));
  const outDir = resolve(arg('--out', join(resultsDir, '..', 'analysis')));
  const out = runAnalysis({ resultsDir, telemetryPath, refusalsPath, lookupFailsPath, subsetsPath, outDir });
  console.log(
    `ANALYZE_OPUS_STOP_GATE_52: wrote ${join(outDir, 'analysis.json')} and analysis.md (${out.invariants.total_trials} trials, verdict=${out.decision.verdict})`,
  );
}
