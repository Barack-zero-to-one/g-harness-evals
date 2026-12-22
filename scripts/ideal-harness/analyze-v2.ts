#!/usr/bin/env bun
/**
 * Deterministic counted analysis for ideal-harness-v2-2026-12.
 *
 * Reads the merged per-trial receipts (trials.jsonl + manifest.json), compact per-trial
 * telemetry (telemetry.jsonl), refusal list (refusals.json), and blind contamination
 * adjudication (lookup-fails.json), then reproduces every statistic in report.md using
 * the repository's canonical runner/stats/ primitives (seed 7, 10,000 task-clustered draws,
 * Holm-of-4 per model on solve rate and separately on cost per solved task).
 *
 *   bun scripts/ideal-harness/analyze-v2.ts \
 *     --results docs/benchmarks/2026-12-ideal-harness-v2/results/merged \
 *     --telemetry docs/benchmarks/2026-12-ideal-harness-v2/results/merged/telemetry.jsonl \
 *     --refusals docs/benchmarks/2026-12-ideal-harness-v2/results/refusals.json \
 *     --lookup-fails docs/benchmarks/2026-12-ideal-harness-v2/results/lookup-fails.json \
 *     --out docs/benchmarks/2026-12-ideal-harness-v2/results/analysis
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
import {
  clusteredPairedDelta,
  exactMcNemar,
  holmAdjusted,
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
export const CPS_WIN_RATIO = 0.85; // >= 15% lower cost per solved task

const MODEL_SPECS = [
  { id: 'opus', label: 'Claude Opus 5.5', prefix: 'opus' },
  { id: 'neon', label: 'Gemini 4 Neon', prefix: 'neon' },
] as const;

const ARM_ORDER = ['plain', 'stop-gate', 'mem-review', 'ideal-full'] as const;
type ModelId = (typeof MODEL_SPECS)[number]['id'];
type ArmId = (typeof ARM_ORDER)[number];

export interface TelemetryRow {
  trial_id: string;
  cell: string;
  model: ModelId;
  arm: ArmId;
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
  exposure: {
    extension_loaded: number;
    stop_gate_checks: number;
    stop_gate_reminded: number;
    stop_gate_skipped: number;
    stop_gate_observer_errors: number;
    lean_review_runs: number;
    notes_read: number;
    notes_read_attempted: number;
    notes_updated: number;
    notes_updated_attempted: number;
    folding_compactions: number;
    folding_prefix_preserved: number;
  };
  proxy: {
    total_requests: number;
    anthropic_requests: number;
    gemini_requests: number;
    observer_schema_matches: number;
    neon_non_observer_anthropic: number;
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
    main_google_safety_requests: number;
    main_google_block_other_requests: number;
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

interface JoinedTrial {
  record: TrialRecord;
  telemetry: TelemetryRow;
  pass: 0 | 1;
  pass_timeout_as_fail: 0 | 1;
  usd: number;
}

function round(x: number, digits = 6): number {
  const f = 10 ** digits;
  return Math.round(x * f) / f;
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

interface PairedCpsStats {
  tasks: number;
  cps_a: number | null;
  cps_b: number | null;
  diff_usd: number | null;
  diff_ci95: [number, number] | null;
  ratio: CostRatio;
  pct_change: number | null;
  pct_change_ci95: [number, number] | null;
  p_boot_two_sided: number;
  p_holm: number;
}

function pairedCostDeltaAndRatio(
  items: ReadonlyArray<{ task: string; usd_a: number; solves_a: number; usd_b: number; solves_b: number }>,
  options: { seed: number; draws: number },
): Omit<PairedCpsStats, 'p_holm'> {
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
    let ua = 0, sa = 0, ub = 0, sb = 0;
    for (let j = 0; j < n; j++) {
      const t = items[Math.floor(rnd() * n)]!;
      ua += t.usd_a;
      sa += t.solves_a;
      ub += t.usd_b;
      sb += t.solves_b;
    }
    if (sa > 0 && sb > 0) diffs.push(ub / sb - ua / sa);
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
    p_boot_two_sided: round(bootstrapTwoSidedP(diffs), 6),
  };
}

interface SolveContrast {
  id: string;
  a: string;
  b: string;
  n_tasks: number;
  n_pairs: number;
  rate_a: number;
  rate_b: number;
  delta: number;
  ci95: [number, number] | null;
  p_sign_flip: number;
  p_sign_flip_holm: number;
  p_boot_two_sided: number;
  p_boot_holm: number;
  p_method: PairedDelta['p_method'];
  p_non_inferiority_3pp: number | null;
  se_cluster: number | null;
  design_effect: number | null;
  effective_n: number | null;
  mde_alpha05: number | null;
  mde_holm_first: number | null;
  tasks_better: number;
  tasks_worse: number;
  tasks_tied: number;
  harness_flip: number;
  mcnemar_attempts: McNemarResult;
  cps: PairedCpsStats;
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
  const checksPassed = rows.reduce((s, r) => s + r.telemetry.checks_passed, 0);
  const checksTotal = rows.reduce((s, r) => s + r.telemetry.checks_total, 0);

  const mainIn = rows.reduce((s, r) => s + r.telemetry.proxy.main_input_tokens, 0);
  const mainCr = rows.reduce((s, r) => s + r.telemetry.proxy.main_cache_read_tokens, 0);
  const mainCw = rows.reduce((s, r) => s + r.telemetry.proxy.main_cache_write_tokens, 0);
  const mainOut = rows.reduce((s, r) => s + r.telemetry.proxy.main_output_tokens, 0);
  const cacheHitPct = mainIn > 0 ? (mainCr / mainIn) * 100 : 0;

  const sgChecks = rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_checks, 0);
  const sgErrs = rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_observer_errors, 0);
  const sgRemindedTrials = rows.filter((r) => r.telemetry.exposure.stop_gate_reminded > 0);
  const obsReqs = rows.reduce((s, r) => s + r.telemetry.proxy.observer_requests, 0);

  const hasAnyProviderSafety = (r: JoinedTrial) =>
    r.telemetry.safety.any_main_safety_marker || r.telemetry.proxy.observer_refusal_requests > 0;
  const safetyAnyMain = rows.filter((r) => r.telemetry.safety.any_main_safety_marker);
  const safetyAnyProvider = rows.filter(hasAnyProviderSafety);
  const safetyTerminal = rows.filter((r) => r.telemetry.safety.terminal_safety_block);
  const nonTerminalRows = rows.filter((r) => !r.telemetry.safety.terminal_safety_block);
  const nonAnySafetyRows = rows.filter((r) => !hasAnyProviderSafety(r));
  const nonAnyMainSafetyRows = rows.filter((r) => !r.telemetry.safety.any_main_safety_marker);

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
    pass_at_2: round(passAt2Mean.estimate, 6),
    pass_at_2_ci95: passAt2Mean.ci95 ? [round(passAt2Mean.ci95[0], 6), round(passAt2Mean.ci95[1], 6)] : null,
    rerun_flip: round(rerunFlipMean.estimate, 6),
    rerun_flip_ci95: rerunFlipMean.ci95 ? [round(rerunFlipMean.ci95[0], 6), round(rerunFlipMean.ci95[1], 6)] : null,
    cost: {
      usd_total: round(usdTotal, 6),
      usd_per_trial: round(usdTotal / rows.length, 6),
      main_usd: round(mainUsd, 6),
      main_usd_per_trial: round(mainUsd / rows.length, 6),
      observer_usd: round(obsUsd, 6),
      observer_usd_per_trial: round(obsUsd / rows.length, 6),
      observer_share_pct: usdTotal > 0 ? round((obsUsd / usdTotal) * 100, 3) : 0,
      usd_per_solve: cps.usd_per_solve !== null ? round(cps.usd_per_solve, 6) : null,
      usd_per_solve_ci95: cps.ci95 ? [round(cps.ci95[0], 6), round(cps.ci95[1], 6)] : null,
    },
    timing: {
      median_wall_s: round(median(wallTimes)!, 2),
      mean_wall_s: round(wallTimes.reduce((a, b) => a + b, 0) / wallTimes.length, 2),
      timeouts,
      timeout_passes: timeoutPasses,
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
      main_google_safety_requests: rows.reduce((s, r) => s + r.telemetry.safety.main_google_safety_requests, 0),
      main_google_block_other_requests: rows.reduce((s, r) => s + r.telemetry.safety.main_google_block_other_requests, 0),
      observer_refusal_requests: rows.reduce((s, r) => s + r.telemetry.proxy.observer_refusal_requests, 0),
      excluding_terminal_safety: {
        solves: nonTerminalRows.reduce((s, r) => s + r.pass, 0),
        trials: nonTerminalRows.length,
        pass_rate: nonTerminalRows.length > 0 ? round(nonTerminalRows.reduce((s, r) => s + r.pass, 0) / nonTerminalRows.length, 6) : null,
      },
      excluding_any_safety: {
        solves: nonAnySafetyRows.reduce((s, r) => s + r.pass, 0),
        trials: nonAnySafetyRows.length,
        pass_rate: nonAnySafetyRows.length > 0 ? round(nonAnySafetyRows.reduce((s, r) => s + r.pass, 0) / nonAnySafetyRows.length, 6) : null,
      },
      excluding_any_main_safety: {
        solves: nonAnyMainSafetyRows.reduce((s, r) => s + r.pass, 0),
        trials: nonAnyMainSafetyRows.length,
        pass_rate: nonAnyMainSafetyRows.length > 0 ? round(nonAnyMainSafetyRows.reduce((s, r) => s + r.pass, 0) / nonAnyMainSafetyRows.length, 6) : null,
      },
    },
    exposure: {
      ideal_launch_check_ok_trials: rows.filter((r) => r.telemetry.ideal_launch_check_ok === true).length,
      exposure_file_trials: rows.filter((r) => r.telemetry.exposure_file_exists).length,
      extension_loaded_trials: rows.filter((r) => r.telemetry.exposure.extension_loaded > 0).length,
      stop_gate_checks: sgChecks,
      stop_gate_reminded: rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_reminded, 0),
      stop_gate_reminded_trials: sgRemindedTrials.length,
      stop_gate_reminded_passes: sgRemindedTrials.filter((r) => r.pass === 1).length,
      stop_gate_skipped: rows.reduce((s, r) => s + r.telemetry.exposure.stop_gate_skipped, 0),
      stop_gate_observer_errors: sgErrs,
      stop_gate_observer_error_rate: sgChecks > 0 ? round(sgErrs / sgChecks, 6) : 0,
      observer_requests: obsReqs,
      observer_schema_matches: rows.reduce((s, r) => s + r.telemetry.proxy.observer_schema_matches, 0),
      observer_parity_mismatches: rows.filter((r) => r.telemetry.proxy.observer_requests !== r.telemetry.exposure.stop_gate_checks).length,
      neon_non_observer_anthropic_requests: rows.reduce((s, r) => s + r.telemetry.proxy.neon_non_observer_anthropic, 0),
      effort_mismatch_requests: rows.reduce((s, r) => s + r.telemetry.proxy.effort_mismatch_requests, 0),
      lean_review_runs: rows.reduce((s, r) => s + r.telemetry.exposure.lean_review_runs, 0),
      lean_review_trials: rows.filter((r) => r.telemetry.exposure.lean_review_runs > 0).length,
      notes_read: rows.reduce((s, r) => s + r.telemetry.exposure.notes_read, 0),
      notes_read_trials: rows.filter((r) => r.telemetry.exposure.notes_read > 0).length,
      notes_updated: rows.reduce((s, r) => s + r.telemetry.exposure.notes_updated, 0),
      notes_updated_trials: rows.filter((r) => r.telemetry.exposure.notes_updated > 0).length,
      notes_updated_attempted: rows.reduce((s, r) => s + r.telemetry.exposure.notes_updated_attempted, 0),
      folding_compactions: rows.reduce((s, r) => s + r.telemetry.exposure.folding_compactions, 0),
      folding_compacted_trials: rows.filter((r) => r.telemetry.exposure.folding_compactions > 0).length,
      folding_prefix_preserved: rows.reduce((s, r) => s + r.telemetry.exposure.folding_prefix_preserved, 0),
    },
  };
}

function buildContrast(
  id: string,
  cellA: string,
  cellB: string,
  rowsA: readonly JoinedTrial[],
  rowsB: readonly JoinedTrial[],
  opts: { useTimeoutAsFail?: boolean; filterFn?: (a: JoinedTrial, b: JoinedTrial) => boolean } = {},
): Omit<SolveContrast, 'p_sign_flip_holm' | 'p_boot_holm' | 'cps'> & { cps_raw: Omit<PairedCpsStats, 'p_holm'> } {
  const mapA = new Map(rowsA.map((r) => [`${r.telemetry.task}::a${r.telemetry.attempt}`, r]));
  const mapB = new Map(rowsB.map((r) => [`${r.telemetry.task}::a${r.telemetry.attempt}`, r]));
  const keys = [...mapA.keys()].filter((k) => mapB.has(k)).sort();

  const keptPairs: Array<{ task: string; attempt: number; a: JoinedTrial; b: JoinedTrial }> = [];
  for (const k of keys) {
    const a = mapA.get(k)!;
    const b = mapB.get(k)!;
    if (opts.filterFn && !opts.filterFn(a, b)) continue;
    keptPairs.push({ task: a.telemetry.task, attempt: a.telemetry.attempt, a, b });
  }

  const val = (r: JoinedTrial): 0 | 1 => (opts.useTimeoutAsFail ? r.pass_timeout_as_fail : r.pass);

  const byTask = new Map<string, Array<{ a: JoinedTrial; b: JoinedTrial }>>();
  for (const p of keptPairs) {
    const arr = byTask.get(p.task) ?? [];
    arr.push({ a: p.a, b: p.b });
    byTask.set(p.task, arr);
  }
  const tasks = [...byTask.keys()].sort();
  const taskPairs: PairedItem[] = tasks.map((task) => {
    const arr = byTask.get(task)!;
    const ma = arr.reduce((s, x) => s + val(x.a), 0) / arr.length;
    const mb = arr.reduce((s, x) => s + val(x.b), 0) / arr.length;
    return { id: task, cluster: task, a: ma, b: mb };
  });

  const attemptPairs: PairedItem[] = keptPairs.map((p) => ({
    id: `${p.task}/a${p.attempt}`,
    cluster: p.task,
    a: val(p.a),
    b: val(p.b),
  }));

  const stats = clusteredPairedDelta(taskPairs, { seed: SEED, draws: DRAWS });
  const pn05: PowerNote = powerNote(stats, { alpha: ALPHA, power: 0.8, binary: false });
  const pnHolm: PowerNote = powerNote(stats, { alpha: ALPHA / 4, power: 0.8, binary: false });
  const pNi3 = nonInferiorityP(stats, NI_MARGIN, 'higher');
  const mcn = exactMcNemar(attemptPairs);

  let better = 0, worse = 0, tied = 0;
  let hFlipSum = 0;
  for (const tp of taskPairs) {
    if (tp.b > tp.a + 1e-12) better++;
    else if (tp.b < tp.a - 1e-12) worse++;
    else tied++;
    hFlipSum += harnessFlip(tp.a, tp.b);
  }

  const costItems = tasks.map((task) => {
    const arr = byTask.get(task)!;
    return {
      task,
      usd_a: arr.reduce((s, x) => s + x.a.usd, 0),
      solves_a: arr.reduce((s, x) => s + val(x.a), 0),
      usd_b: arr.reduce((s, x) => s + x.b.usd, 0),
      solves_b: arr.reduce((s, x) => s + val(x.b), 0),
    };
  });
  const cpsRaw = pairedCostDeltaAndRatio(costItems, { seed: SEED, draws: DRAWS });

  return {
    id,
    a: cellA,
    b: cellB,
    n_tasks: tasks.length,
    n_pairs: keptPairs.length,
    rate_a: round(stats.mean_a, 6),
    rate_b: round(stats.mean_b, 6),
    delta: round(stats.delta, 6),
    ci95: stats.ci95 ? [round(stats.ci95[0], 6), round(stats.ci95[1], 6)] : null,
    p_sign_flip: round(stats.p_two_sided, 6),
    p_boot_two_sided: round(bootstrapTwoSidedP(stats.bootstrap), 6),
    p_method: stats.p_method,
    p_non_inferiority_3pp: pNi3 !== null ? round(pNi3, 6) : null,
    se_cluster: stats.se_cluster !== null ? round(stats.se_cluster, 6) : null,
    design_effect: stats.design_effect !== null ? round(stats.design_effect, 4) : null,
    effective_n: stats.effective_n !== null ? round(stats.effective_n, 2) : null,
    mde_alpha05: pn05.mde !== null ? round(pn05.mde, 6) : null,
    mde_holm_first: pnHolm.mde !== null ? round(pnHolm.mde, 6) : null,
    tasks_better: better,
    tasks_worse: worse,
    tasks_tied: tied,
    harness_flip: round(hFlipSum / tasks.length, 6),
    mcnemar_attempts: {
      ...mcn,
      p_two_sided: round(mcn.p_two_sided, 6),
    },
    cps_raw: cpsRaw,
  };
}

function attachHolm(
  raws: Array<Omit<SolveContrast, 'p_sign_flip_holm' | 'p_boot_holm' | 'cps'> & { cps_raw: Omit<PairedCpsStats, 'p_holm'> }>,
): SolveContrast[] {
  const sfHolm = holmAdjusted(raws.map((r) => r.p_sign_flip));
  const bootHolm = holmAdjusted(raws.map((r) => r.p_boot_two_sided));
  const cpsHolm = holmAdjusted(raws.map((r) => r.cps_raw.p_boot_two_sided));
  return raws.map((r, i) => {
    const { cps_raw, ...rest } = r;
    return {
      ...rest,
      p_sign_flip_holm: round(sfHolm[i]!, 6),
      p_boot_holm: round(bootHolm[i]!, 6),
      cps: {
        ...cps_raw,
        p_holm: round(cpsHolm[i]!, 6),
      },
    };
  });
}

export function decideModel(
  modelId: ModelId | string,
  betterSingle: string,
  contrasts: readonly SolveContrast[],
  cells: Record<string, { cache: { delta_pp_vs_plain: number } }>,
) {
  const plainId = `${modelId}-plain`;
  const sgId = `${modelId}-stop-gate`;
  const mrId = `${modelId}-mem-review`;
  const byId = new Map(contrasts.map((c) => [c.id, c]));
  const clears = (c: SolveContrast) => {
    const solveWin = c.delta > 0 && c.p_sign_flip_holm < ALPHA && c.p_boot_holm < ALPHA;
    const niOk = c.delta >= -NI_MARGIN && c.p_non_inferiority_3pp !== null && c.p_non_inferiority_3pp < ALPHA;
    const cpsWin =
      c.cps.ratio.ratio !== null &&
      c.cps.ratio.ratio <= CPS_WIN_RATIO &&
      c.cps.p_holm < ALPHA;
    return { solve_win: solveWin, cost_efficiency_win: niOk && cpsWin, qualifies: solveWin || (niOk && cpsWin) };
  };

  const sgC = byId.get(`${sgId} vs ${plainId}`)!;
  const mrC = byId.get(`${mrId} vs ${plainId}`)!;
  const fullPlainC = byId.get(`${modelId}-ideal-full vs ${plainId}`)!;
  const fullSingleC = byId.get(`${modelId}-ideal-full vs ${betterSingle}`)!;

  const checks = {
    stop_gate_vs_plain: clears(sgC),
    mem_review_vs_plain: clears(mrC),
    ideal_full_vs_plain: clears(fullPlainC),
  };

  const cacheHitDeltaPp = cells[`${modelId}-ideal-full`]!.cache.delta_pp_vs_plain;
  const fullAddsCostWithoutLift =
    fullSingleC.delta <= 0 &&
    fullSingleC.cps.ratio.ratio !== null &&
    fullSingleC.cps.ratio.ratio > 1 &&
    fullSingleC.cps.p_holm < ALPHA;

  let recommendation: string;
  if (
    checks.ideal_full_vs_plain.qualifies &&
    fullSingleC.delta >= 0 &&
    !fullAddsCostWithoutLift &&
    cacheHitDeltaPp >= -15
  ) {
    recommendation = `SHIP ${modelId}-ideal-full`;
  } else if (checks.stop_gate_vs_plain.qualifies && checks.mem_review_vs_plain.qualifies) {
    recommendation = `SHIP ${betterSingle}`;
  } else if (checks.stop_gate_vs_plain.qualifies) {
    recommendation = `SHIP ${sgId}`;
  } else if (checks.mem_review_vs_plain.qualifies) {
    recommendation = `SHIP ${mrId}`;
  } else {
    recommendation = `KEEP ${plainId}`;
  }

  return {
    better_single: betterSingle,
    recommendation,
    checks,
    ideal_full_vs_better_single_cps_holm_p: fullSingleC.cps.p_holm,
    ideal_full_vs_better_single_cps_pct_change: fullSingleC.cps.pct_change,
  };
}

function fmtPct(x: number, d = 1): string {
  return `${(x * 100).toFixed(d)}%`;
}
function fmtPp(x: number, d = 1): string {
  const v = x * 100;
  return `${v >= 0 ? '+' : ''}${v.toFixed(d)} pp`;
}
function fmtUsd(x: number | null): string {
  return x === null ? 'n/a' : `$${x.toFixed(2)}`;
}
function fmtP(p: number): string {
  return p < 0.0001 ? '<0.0001' : p.toFixed(4);
}

export interface HeadroomSummary {
  tasks: number;
  all_pass: number;
  all_fail: number;
  uniform_mixed: number;
  discriminating: number;
  plain_both_pass: number;
  all_pass_tasks: string[];
  all_fail_tasks: string[];
  uniform_mixed_tasks: string[];
  discriminating_tasks: string[];
}

export function classifyHeadroom(
  byTaskMatrix: ReadonlyArray<Record<string, unknown> & { task: string }>,
  cellIds: readonly string[],
  plainCellId: string,
): HeadroomSummary {
  const allPassTasks: string[] = [];
  const allFailTasks: string[] = [];
  const uniformMixedTasks: string[] = [];
  const discriminatingTasks: string[] = [];
  let plainBothPass = 0;
  for (const row of byTaskMatrix) {
    const task = row.task;
    const plainCell = row[plainCellId] as { solves: number; trials: number };
    if (plainCell.solves === plainCell.trials) plainBothPass += 1;
    const solves = cellIds.map((cid) => (row[cid] as { solves: number; trials: number }).solves);
    const trialsList = cellIds.map((cid) => (row[cid] as { solves: number; trials: number }).trials);
    const maxSolves = trialsList.reduce((s, n) => s + n, 0);
    const sum = solves.reduce((a, b) => a + b, 0);
    if (sum === maxSolves) {
      allPassTasks.push(task);
    } else if (sum === 0) {
      allFailTasks.push(task);
    } else if (new Set(trialsList).size === 1 && new Set(solves).size === 1) {
      uniformMixedTasks.push(task);
    } else {
      discriminatingTasks.push(task);
    }
  }
  return {
    tasks: byTaskMatrix.length,
    all_pass: allPassTasks.length,
    all_fail: allFailTasks.length,
    uniform_mixed: uniformMixedTasks.length,
    discriminating: discriminatingTasks.length,
    plain_both_pass: plainBothPass,
    all_pass_tasks: allPassTasks,
    all_fail_tasks: allFailTasks,
    uniform_mixed_tasks: uniformMixedTasks,
    discriminating_tasks: discriminatingTasks,
  };
}

export function runAnalysis(args: {
  resultsDir: string;
  telemetryPath: string;
  refusalsPath: string;
  lookupFailsPath: string;
  outDir: string;
}) {
  const trialsPath = join(args.resultsDir, 'trials.jsonl');
  const manifestPath = join(args.resultsDir, 'manifest.json');
  const records = readJsonLines<TrialRecord>(trialsPath);
  const manifest = existsSync(manifestPath) ? readJsonFile<MatrixManifest>(manifestPath) : null;
  const problems = validateRecords(records, manifest);
  if (problems.length) {
    throw new Error(`validateRecords failed (${problems.length}): ${problems.slice(0, 5).join('; ')}`);
  }

  const telemetryRows = readJsonLines<TelemetryRow>(args.telemetryPath);
  const refusalsDoc = readJsonFile<RefusalsDoc>(args.refusalsPath);
  const lookupDoc = readJsonFile<LookupFailsDoc>(args.lookupFailsPath);
  const lookupFailSet = new Set(lookupDoc.trial_ids);
  const refusalSet = new Set(refusalsDoc.trial_ids);

  const telById = new Map<string, TelemetryRow>();
  for (const t of telemetryRows) {
    if (telById.has(t.trial_id)) {
      throw new Error(`duplicate telemetry trial_id: ${t.trial_id}`);
    }
    telById.set(t.trial_id, t);
  }
  if (telById.size !== records.length) {
    throw new Error(`telemetry count ${telById.size} != trials count ${records.length}`);
  }

  const joined: JoinedTrial[] = [];
  for (const rec of records) {
    const tel = telById.get(rec.trial_id);
    if (!tel) throw new Error(`missing telemetry for ${rec.trial_id}`);
    if (tel.cell !== rec.cell || tel.task !== rec.task) {
      throw new Error(`telemetry coordinate mismatch on ${rec.trial_id}: tel=(${tel.cell},${tel.task}) vs trial=(${rec.cell},${rec.task})`);
    }
    const recAttempt = (rec as unknown as { frontier?: { attempt?: number } }).frontier?.attempt;
    if (recAttempt !== undefined && tel.attempt !== recAttempt) {
      throw new Error(`telemetry attempt mismatch on ${rec.trial_id}: tel=${tel.attempt} vs trial=${recAttempt}`);
    }
    if (tel.timed_out !== (rec.termination === 'timeout')) {
      throw new Error(`telemetry timeout mismatch on ${rec.trial_id}: tel=${tel.timed_out} vs trial=${rec.termination}`);
    }
    const tv = trialValue(rec, 'verifier_decides');
    if (tv === null) throw new Error(`unexpected excluded termination for ${rec.trial_id}: ${rec.termination}`);
    if (!rec.usage || typeof rec.usage.usd !== 'number') {
      throw new Error(`missing usage.usd on ${rec.trial_id}`);
    }
    const usd = rec.usage.usd;
    if (
      !Number.isFinite(tel.proxy.main_usd) ||
      tel.proxy.main_usd < 0 ||
      !Number.isFinite(tel.proxy.observer_usd) ||
      tel.proxy.observer_usd < 0
    ) {
      throw new Error(`invalid telemetry USD on ${rec.trial_id}: main=${tel.proxy.main_usd} observer=${tel.proxy.observer_usd}`);
    }
    const telUsd = tel.proxy.main_usd + tel.proxy.observer_usd;
    if (!Number.isFinite(usd) || Math.abs(usd - telUsd) > 1e-4) {
      throw new Error(`USD mismatch on ${rec.trial_id}: trials=${usd} vs telemetry=${telUsd}`);
    }
    if (tel.safety.in_refusals_json !== refusalSet.has(rec.trial_id)) {
      throw new Error(`refusals.json parity mismatch on ${rec.trial_id}`);
    }
    const pass: 0 | 1 = lookupFailSet.has(rec.trial_id) ? 0 : tv;
    const passTimeoutAsFail: 0 | 1 = tel.timed_out ? 0 : pass;
    joined.push({ record: rec, telemetry: tel, pass, pass_timeout_as_fail: passTimeoutAsFail, usd });
  }
  joined.sort((a, b) => (a.record.trial_id < b.record.trial_id ? -1 : 1));

  const byCell = new Map<string, JoinedTrial[]>();
  for (const j of joined) {
    const arr = byCell.get(j.telemetry.cell) ?? [];
    arr.push(j);
    byCell.set(j.telemetry.cell, arr);
  }

  const cells: Record<string, ReturnType<typeof summarizeCell>> = {};
  for (const m of MODEL_SPECS) {
    const plainRows = byCell.get(`${m.prefix}-plain`)!;
    const pIn = plainRows.reduce((s, r) => s + r.telemetry.proxy.main_input_tokens, 0);
    const pCr = plainRows.reduce((s, r) => s + r.telemetry.proxy.main_cache_read_tokens, 0);
    const plainCacheHit = pIn > 0 ? (pCr / pIn) * 100 : 0;
    for (const arm of ARM_ORDER) {
      const cid = `${m.prefix}-${arm}`;
      cells[cid] = summarizeCell(cid, byCell.get(cid)!, plainCacheHit);
    }
  }

  const models: Record<string, unknown> = {};
  for (const m of MODEL_SPECS) {
    const sgId = `${m.prefix}-stop-gate`;
    const mrId = `${m.prefix}-mem-review`;
    const plId = `${m.prefix}-plain`;
    const fullId = `${m.prefix}-ideal-full`;
    const sgCell = cells[sgId]!;
    const mrCell = cells[mrId]!;

    let betterSingle = sgId;
    if (mrCell.solves > sgCell.solves) betterSingle = mrId;
    else if (mrCell.solves === sgCell.solves && mrCell.cost.usd_total < sgCell.cost.usd_total) betterSingle = mrId;

    const pairDefs: Array<[string, string, string]> = [
      [`${sgId} vs ${plId}`, plId, sgId],
      [`${mrId} vs ${plId}`, plId, mrId],
      [`${fullId} vs ${plId}`, plId, fullId],
      [`${fullId} vs ${betterSingle}`, betterSingle, fullId],
    ];

    const primary = attachHolm(
      pairDefs.map(([id, a, b]) => buildContrast(id, a, b, byCell.get(a)!, byCell.get(b)!)),
    );
    const decision = decideModel(m.id, betterSingle, primary, cells);

    const sensExclTerminalSafety = attachHolm(
      pairDefs.map(([id, a, b]) =>
        buildContrast(id, a, b, byCell.get(a)!, byCell.get(b)!, {
          filterFn: (x, y) => !x.telemetry.safety.terminal_safety_block && !y.telemetry.safety.terminal_safety_block,
        }),
      ),
    );
    const hasAnyProviderSafety = (r: JoinedTrial) =>
      r.telemetry.safety.any_main_safety_marker || r.telemetry.proxy.observer_refusal_requests > 0;
    const sensExclAnySafety = attachHolm(
      pairDefs.map(([id, a, b]) =>
        buildContrast(id, a, b, byCell.get(a)!, byCell.get(b)!, {
          filterFn: (x, y) => !hasAnyProviderSafety(x) && !hasAnyProviderSafety(y),
        }),
      ),
    );
    const sensExclAnyMainSafety = attachHolm(
      pairDefs.map(([id, a, b]) =>
        buildContrast(id, a, b, byCell.get(a)!, byCell.get(b)!, {
          filterFn: (x, y) => !x.telemetry.safety.any_main_safety_marker && !y.telemetry.safety.any_main_safety_marker,
        }),
      ),
    );
    const sensTimeoutAsFail = attachHolm(
      pairDefs.map(([id, a, b]) =>
        buildContrast(id, a, b, byCell.get(a)!, byCell.get(b)!, { useTimeoutAsFail: true }),
      ),
    );

    const drift: Record<string, unknown> = {};
    for (const arm of ARM_ORDER) {
      const cid = `${m.prefix}-${arm}`;
      const rows = byCell.get(cid)!;
      const byTask = new Map<string, { a1?: JoinedTrial; a2?: JoinedTrial }>();
      for (const r of rows) {
        const entry = byTask.get(r.telemetry.task) ?? {};
        if (r.telemetry.attempt === 1) entry.a1 = r;
        else entry.a2 = r;
        byTask.set(r.telemetry.task, entry);
      }
      const pairs: PairedItem[] = [...byTask.entries()]
        .sort(([x], [y]) => (x < y ? -1 : 1))
        .map(([task, e]) => ({ id: task, cluster: task, a: e.a1!.pass, b: e.a2!.pass }));
      const d = clusteredPairedDelta(pairs, { seed: SEED, draws: DRAWS });
      drift[cid] = {
        a1_pass_rate: round(d.mean_a, 6),
        a2_pass_rate: round(d.mean_b, 6),
        delta: round(d.delta, 6),
        ci95: d.ci95 ? [round(d.ci95[0], 6), round(d.ci95[1], 6)] : null,
        p_sign_flip: round(d.p_two_sided, 6),
      };
    }

    models[m.id] = {
      id: m.id,
      label: m.label,
      better_single: betterSingle,
      decision,
      primary_contrasts: primary,
      sensitivity_excluding_terminal_safety: sensExclTerminalSafety,
      sensitivity_excluding_any_safety: sensExclAnySafety,
      sensitivity_excluding_any_main_safety: sensExclAnyMainSafety,
      sensitivity_timeout_as_fail: sensTimeoutAsFail,
      attempt_drift: drift,
    };
  }

  const allTasks = [...new Set(joined.map((j) => j.telemetry.task))].sort();
  const byTaskMatrix = allTasks.map((task) => {
    const entry: Record<string, unknown> = { task };
    for (const m of MODEL_SPECS) {
      for (const arm of ARM_ORDER) {
        const cid = `${m.prefix}-${arm}`;
        const tr = byCell.get(cid)!.filter((r) => r.telemetry.task === task);
        entry[cid] = {
          solves: tr.reduce((s, r) => s + r.pass, 0),
          trials: tr.length,
          usd_mean: round(tr.reduce((s, r) => s + r.usd, 0) / tr.length, 6),
          timeouts: tr.filter((r) => r.telemetry.timed_out).length,
          terminal_safety_blocks: tr.filter((r) => r.telemetry.safety.terminal_safety_block).length,
          any_safety_markers: tr.filter((r) => r.telemetry.safety.any_main_safety_marker).length,
          checks_passed: tr.reduce((s, r) => s + r.telemetry.checks_passed, 0),
          checks_total: tr.reduce((s, r) => s + r.telemetry.checks_total, 0),
        };
      }
    }
    return entry;
  });

  const headroom: Record<string, HeadroomSummary> = {};
  for (const m of MODEL_SPECS) {
    const cellIds = ARM_ORDER.map((arm) => `${m.prefix}-${arm}`);
    headroom[m.id] = classifyHeadroom(
      byTaskMatrix as Array<Record<string, unknown> & { task: string }>,
      cellIds,
      `${m.prefix}-plain`,
    );
  }

  const plainRows = joined.filter((j) => j.telemetry.arm === 'plain');
  const activeRows = joined.filter((j) => j.telemetry.arm !== 'plain');
  const neonRows = joined.filter((j) => j.telemetry.model === 'neon');
  const stopGateRows = joined.filter((j) => j.telemetry.arm === 'stop-gate' || j.telemetry.arm === 'ideal-full');
  const remindedRows = stopGateRows.filter((j) => j.telemetry.exposure.stop_gate_reminded > 0);
  const invariants = {
    total_trials: joined.length,
    total_tasks: allTasks.length,
    lookup_fails_applied: lookupFailSet.size,
    plain_launch_check_ok: plainRows.filter((j) => j.telemetry.ideal_launch_check_ok === true).length,
    plain_exposure_files: plainRows.filter((j) => j.telemetry.exposure_file_exists).length,
    active_extension_loaded: activeRows.filter((j) => j.telemetry.exposure.extension_loaded > 0).length,
    total_effort_mismatch_requests: joined.reduce((s, j) => s + j.telemetry.proxy.effort_mismatch_requests, 0),
    neon_anthropic_requests: neonRows.reduce((s, j) => s + j.telemetry.proxy.anthropic_requests, 0),
    neon_observer_schema_matches: neonRows.reduce((s, j) => s + j.telemetry.proxy.observer_schema_matches, 0),
    neon_stop_gate_checks: neonRows.reduce((s, j) => s + j.telemetry.exposure.stop_gate_checks, 0),
    neon_non_observer_anthropic_requests: neonRows.reduce((s, j) => s + j.telemetry.proxy.neon_non_observer_anthropic, 0),
    total_stop_gate_checks: stopGateRows.reduce((s, j) => s + j.telemetry.exposure.stop_gate_checks, 0),
    total_stop_gate_reminded_trials: remindedRows.length,
    total_stop_gate_reminded_passes: remindedRows.filter((j) => j.pass === 1).length,
    total_stop_gate_observer_errors: stopGateRows.reduce((s, j) => s + j.telemetry.exposure.stop_gate_observer_errors, 0),
    total_stop_gate_observer_refusals: stopGateRows.reduce((s, j) => s + j.telemetry.proxy.observer_refusal_requests, 0),
    total_folding_compactions: joined.reduce((s, j) => s + j.telemetry.exposure.folding_compactions, 0),
    total_folding_prefix_preserved: joined.reduce((s, j) => s + j.telemetry.exposure.folding_prefix_preserved, 0),
    total_refusal_trials: refusalSet.size,
    total_any_provider_refusal_trials: joined.filter((j) => j.telemetry.safety.any_main_safety_marker || j.telemetry.proxy.observer_refusal_requests > 0).length,
  };

  const analysis = {
    schema: 'harness-evals/ideal-harness-v2-analysis/1',
    run_id: 'ideal-harness-v2-2026-12',
    config: {
      seed: SEED,
      draws: DRAWS,
      alpha: ALPHA,
      ni_margin: NI_MARGIN,
      cps_win_ratio: CPS_WIN_RATIO,
      holm_family_size: 4,
    },
    invariants,
    headroom,
    cells,
    models,
    by_task: byTaskMatrix,
  };

  const lines: string[] = [];
  lines.push('# ideal-harness-v2-2026-12: Deterministic Statistical Analysis', '');
  lines.push(`Generated by \`scripts/ideal-harness/analyze-v2.ts\` using \`runner/stats/paired.ts\` and \`runner/stats/frontier.ts\` (seed ${SEED}, ${DRAWS.toLocaleString('en-US')} task-clustered bootstrap draws, exact cluster sign-flip across 2^18 = 262,144 task sign patterns, Holm-of-4 per model on solve rate and separately on cost per solved task).`, '');

  lines.push('## Decisions', '');
  for (const m of MODEL_SPECS) {
    const md = (models[m.id] as { decision: ReturnType<typeof decideModel> }).decision;
    lines.push(`- **${m.label}:** \`${md.recommendation}\` (better single layer: \`${md.better_single}\`)`);
  }
  lines.push('');

  lines.push('## Headroom', '');
  for (const m of MODEL_SPECS) {
    const h = headroom[m.id]!;
    lines.push(`- **${m.label}:** ${h.discriminating}/${h.tasks} discriminating tasks (${h.all_pass} passed by every setup, ${h.all_fail} failed by every setup, ${h.uniform_mixed} uniform mixed across every setup; plain passed 2/2 on ${h.plain_both_pass}/${h.tasks} tasks).`);
  }
  lines.push('');

  lines.push('## Per-setup summary (all 288 counted trials)', '');
  lines.push('| Setup | Solves | Pass rate (95% CI) | pass^2 (95% CI) | pass@2 (95% CI) | Rerun flip (95% CI) | Cost/solve (95% CI) | Cost/trial | Median wall | Timeouts | Cache hit (vs plain) | Safety (term / main / any prov) |');
  lines.push('|---|---:|---|---|---|---|---|---:|---:|---:|---:|---:|');
  for (const m of MODEL_SPECS) {
    for (const arm of ARM_ORDER) {
      const c = cells[`${m.prefix}-${arm}`]!;
      const prCi = c.pass_rate_ci95 ? `[${fmtPct(c.pass_rate_ci95[0])}, ${fmtPct(c.pass_rate_ci95[1])}]` : 'n/a';
      const phCi = c.pass_hat_2_ci95 ? `[${fmtPct(c.pass_hat_2_ci95[0])}, ${fmtPct(c.pass_hat_2_ci95[1])}]` : 'n/a';
      const paCi = c.pass_at_2_ci95 ? `[${fmtPct(c.pass_at_2_ci95[0])}, ${fmtPct(c.pass_at_2_ci95[1])}]` : 'n/a';
      const rfCi = c.rerun_flip_ci95 ? `[${fmtPct(c.rerun_flip_ci95[0])}, ${fmtPct(c.rerun_flip_ci95[1])}]` : 'n/a';
      const cpsCi = c.cost.usd_per_solve_ci95 ? `[${fmtUsd(c.cost.usd_per_solve_ci95[0])}, ${fmtUsd(c.cost.usd_per_solve_ci95[1])}]` : 'n/a';
      const ch = arm === 'plain' ? `${c.cache.main_cache_hit_pct.toFixed(2)}%` : `${c.cache.main_cache_hit_pct.toFixed(2)}% (${c.cache.delta_pp_vs_plain >= 0 ? '+' : ''}${c.cache.delta_pp_vs_plain.toFixed(2)} pp)`;
      lines.push(
        `| ${c.cell} | ${c.solves}/${c.trials} | ${fmtPct(c.pass_rate)} ${prCi} | ${fmtPct(c.pass_hat_2)} ${phCi} | ${fmtPct(c.pass_at_2)} ${paCi} | ${fmtPct(c.rerun_flip)} ${rfCi} | ${fmtUsd(c.cost.usd_per_solve)} ${cpsCi} | ${fmtUsd(c.cost.usd_per_trial)} | ${c.timing.median_wall_s.toFixed(1)}s | ${c.timing.timeouts} | ${ch} | ${c.safety.terminal_safety_block_trials} / ${c.safety.any_marker_trials} / ${c.safety.any_provider_refusal_trials} |`,
      );
    }
  }
  lines.push('');

  for (const m of MODEL_SPECS) {
    const mod = models[m.id] as {
      label: string;
      primary_contrasts: SolveContrast[];
      sensitivity_excluding_terminal_safety: SolveContrast[];
      sensitivity_timeout_as_fail: SolveContrast[];
    };
    lines.push(`## Primary Holm-of-4 contrasts: ${mod.label}`, '');
    lines.push('| Contrast (B - A) | Solve delta (95% CI) | Tasks B>A / B<A / tied | Sign-flip p (Holm) | Boot p (Holm) | NI(-3pp) p | CPS B vs A | CPS ratio (95% CI) | CPS boot p (Holm) |');
    lines.push('|---|---|---|---:|---:|---:|---|---|---:|');
    for (const c of mod.primary_contrasts) {
      const dCi = c.ci95 ? `[${fmtPp(c.ci95[0])}, ${fmtPp(c.ci95[1])}]` : 'n/a';
      const rCi = c.cps.ratio.ci95 ? `[${c.cps.ratio.ci95[0].toFixed(2)}x, ${c.cps.ratio.ci95[1].toFixed(2)}x]` : 'n/a';
      const rVal = c.cps.ratio.ratio !== null ? `${c.cps.ratio.ratio.toFixed(2)}x` : 'n/a';
      lines.push(
        `| ${c.id} | ${fmtPp(c.delta)} ${dCi} | ${c.tasks_better} / ${c.tasks_worse} / ${c.tasks_tied} | ${fmtP(c.p_sign_flip)} (${fmtP(c.p_sign_flip_holm)}) | ${fmtP(c.p_boot_two_sided)} (${fmtP(c.p_boot_holm)}) | ${c.p_non_inferiority_3pp !== null ? fmtP(c.p_non_inferiority_3pp) : 'n/a'} | ${fmtUsd(c.cps.cps_b)} vs ${fmtUsd(c.cps.cps_a)} | ${rVal} ${rCi} | ${fmtP(c.cps.p_boot_two_sided)} (${fmtP(c.cps.p_holm)}) |`,
      );
    }
    lines.push('');

    lines.push(`### Sensitivity (excluding terminal safety-blocked trials): ${mod.label}`, '');
    lines.push('| Contrast (B - A) | Kept tasks (pairs) | Solve delta (95% CI) | Sign-flip p (Holm) | CPS ratio (95% CI) |');
    lines.push('|---|---:|---|---:|---|');
    for (const c of mod.sensitivity_excluding_terminal_safety) {
      const dCi = c.ci95 ? `[${fmtPp(c.ci95[0])}, ${fmtPp(c.ci95[1])}]` : 'n/a';
      const rCi = c.cps.ratio.ci95 ? `[${c.cps.ratio.ci95[0].toFixed(2)}x, ${c.cps.ratio.ci95[1].toFixed(2)}x]` : 'n/a';
      const rVal = c.cps.ratio.ratio !== null ? `${c.cps.ratio.ratio.toFixed(2)}x` : 'n/a';
      lines.push(
        `| ${c.id} | ${c.n_tasks} (${c.n_pairs}) | ${fmtPp(c.delta)} ${dCi} | ${fmtP(c.p_sign_flip)} (${fmtP(c.p_sign_flip_holm)}) | ${rVal} ${rCi} |`,
      );
    }
    lines.push('');

    lines.push(`### Sensitivity (counting timeout passes as fails): ${mod.label}`, '');
    lines.push('| Contrast (B - A) | Solve delta (95% CI) | Sign-flip p (Holm) | CPS ratio (95% CI) | CPS boot p (Holm) |');
    lines.push('|---|---|---:|---|---:|');
    for (const c of mod.sensitivity_timeout_as_fail) {
      const dCi = c.ci95 ? `[${fmtPp(c.ci95[0])}, ${fmtPp(c.ci95[1])}]` : 'n/a';
      const rCi = c.cps.ratio.ci95 ? `[${c.cps.ratio.ci95[0].toFixed(2)}x, ${c.cps.ratio.ci95[1].toFixed(2)}x]` : 'n/a';
      const rVal = c.cps.ratio.ratio !== null ? `${c.cps.ratio.ratio.toFixed(2)}x` : 'n/a';
      lines.push(
        `| ${c.id} | ${fmtPp(c.delta)} ${dCi} | ${fmtP(c.p_sign_flip)} (${fmtP(c.p_sign_flip_holm)}) | ${rVal} ${rCi} | ${fmtP(c.cps.p_boot_two_sided)} (${fmtP(c.cps.p_holm)}) |`,
      );
    }
    lines.push('');
  }

  lines.push('## Exposure and audit invariants', '');
  lines.push(`- Plain launch check ok: ${invariants.plain_launch_check_ok}/72; plain exposure files: ${invariants.plain_exposure_files}/72`);
  lines.push(`- Active extension loaded: ${invariants.active_extension_loaded}/216`);
  lines.push(`- Effort-pin mismatches across all forwarded calls: ${invariants.total_effort_mismatch_requests}`);
  lines.push(`- Neon Anthropic observer parity: ${invariants.neon_anthropic_requests} Anthropic calls = ${invariants.neon_observer_schema_matches} observer-schema matches = ${invariants.neon_stop_gate_checks} stop_gate_checked events (${invariants.neon_non_observer_anthropic_requests} non-observer calls)`);
  lines.push(`- Stop-gate reminders: ${invariants.total_stop_gate_reminded_passes}/${invariants.total_stop_gate_reminded_trials} reminded trials passed; observer errors: ${invariants.total_stop_gate_observer_errors}/${invariants.total_stop_gate_checks} (all ${invariants.total_stop_gate_observer_refusals} were Anthropic stop_reason:refusal on Neon dna-insert, fail-open)`);
  lines.push(`- Context folding: ${invariants.total_folding_compactions} compactions with ${invariants.total_folding_prefix_preserved} prefix-preserved turns`);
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
  const resultsDir = resolve(arg('--results', 'docs/benchmarks/2026-12-ideal-harness-v2/results/merged'));
  const telemetryPath = resolve(arg('--telemetry', join(resultsDir, 'telemetry.jsonl')));
  const refusalsPath = resolve(arg('--refusals', join(resultsDir, '..', 'refusals.json')));
  const lookupFailsPath = resolve(arg('--lookup-fails', join(resultsDir, '..', 'lookup-fails.json')));
  const outDir = resolve(arg('--out', join(resultsDir, '..', 'analysis')));
  const out = runAnalysis({ resultsDir, telemetryPath, refusalsPath, lookupFailsPath, outDir });
  console.log(`ANALYZE_V2: wrote ${join(outDir, 'analysis.json')} and analysis.md (${out.invariants.total_trials} trials)`);
}
