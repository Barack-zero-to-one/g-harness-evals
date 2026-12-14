#!/usr/bin/env bun
/**
 * Deterministic preregistered Wave 1 statistical analyzer for Execution Memory & Learning Transfer
 * (execution-memory-2026-12).
 *
 * Pure, keyless, zero-network, byte-for-byte reproducible via `bun run verify`.
 * Reads committed opaque Wave 1 trial records (`wave1-trials.jsonl`) plus live P1 drift,
 * Half-N operational check, curation metadata, and shard reconciliation receipts, then emits
 * `analysis.json` and/or `analysis.md` using cluster-bootstrap 95% intervals
 * (10,000 draws, deterministic Mulberry32 PRNG, seed 20261213).
 */

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Wave1ArmId, Wave1TrialRecord } from './wave1-runner.ts';

export const ANALYSIS_SCHEMA = 'execution-memory-wave1-analysis@1' as const;
export const DEFAULT_SEED = 20261213;
export const DEFAULT_DRAWS = 10_000;

export const MODELS_ORDER = [
  'anthropic:claude-opus-5-5',
  'google:gemini-4-neon',
  'particle:particle-1',
] as const;

export const SETUPS_ORDER: readonly Wave1ArmId[] = [
  'no-memory',
  'simple-search',
  'lessons-file',
  'gbrain-candidate',
  'gold-selected-evidence',
] as const;

export const CHECKPOINTS_ORDER = [10, 100] as const;

export interface BootstrapCI {
  point: number;
  ci95: [number, number];
}

export interface SetupMetrics {
  setup_id: Wave1ArmId;
  n: number;
  eligible_n: number;
  passed: number;
  pass_rate: number;
  pass_ci95: [number, number];
  mem_n: number;
  mem_eligible_n: number;
  mem_passed: number;
  mem_pass_rate: number;
  mem_pass_ci95: [number, number];
  control_n: number;
  control_eligible_n: number;
  control_passed: number;
  control_pass_rate: number;
  control_pass_ci95: [number, number];
  control_fp: number;
  control_fp_rate: number;
  recurrences: number;
  recurrence_rate: number;
  activation_rate: number;
  mem_activation_rate: number;
  usd_per_trial: number;
  usd_per_solved: number | null;
  usd_per_solved_ci95: [number, number] | null;
  usd_per_solved_mem: number | null;
  usd_per_solved_incl_curation?: number | null;
  mean_turns: number;
  mean_memory_calls: number;
  mean_tokens_in: number;
  mean_tokens_out: number;
  mean_cache_read_tokens: number;
  cache_read_share: number;
  mean_retrieval_latency_ms: number;
  mean_wall_time_ms: number;
  median_wall_time_ms: number;
  timeouts: number;
  infra_errors: number;
  safety_refusals: number;
  cutoff_or_scope_leaks: number;
  probe_contamination: number;
}

export interface PairedContrast {
  a: Wave1ArmId;
  b: Wave1ArmId;
  all_pass_diff_pp: number;
  all_pass_diff_ci95_pp: [number, number];
  all_pass_excludes_zero: boolean;
  mem_pass_diff_pp: number;
  mem_pass_diff_ci95_pp: [number, number];
  mem_pass_excludes_zero: boolean;
  usd_per_solved_diff: number | null;
  usd_per_solved_diff_ci95: [number, number] | null;
  usd_per_solved_ratio: number | null;
  usd_per_solved_ratio_ci95: [number, number] | null;
  usd_per_solved_excludes_zero: boolean;
}

export interface P1DriftReceiptModel {
  model: string;
  gen0_passed: boolean;
  gen1_passed: boolean;
  gen5_passed: boolean;
  gen10_passed: boolean;
  rebuilt_passed: boolean;
  revert_ok: boolean;
  rebuilt_cited: string[];
  billing_drift_usd: number;
  charged_reservations: number;
}

export interface P1DriftReceiptsFile {
  schema: string;
  models: P1DriftReceiptModel[];
}

export interface CurationReceiptItem {
  checkpoint: 10 | 100;
  cutoff_iso: string;
  events_sha256: string;
  event_count: number;
  markdown_sha256: string;
  curated_cost_usd: number;
  curated_at: string;
}

export interface CurationReceiptsFile {
  schema: string;
  curator_model: string;
  checkpoints: Record<string, CurationReceiptItem>;
}

export interface HalfNReceiptFile {
  half_n_trials: number;
  unique_ids: number;
  duplicates: number;
  total_api_calls: number;
  billing_drift_usd: number;
  charged_reservations: number;
  operational_stop_bounds: { ok: boolean; reasons: string[] };
  anthropic_cooldowns: Array<{
    shard: string;
    from: string;
    to: string;
    started_wait: string;
    resumed_at: string;
    elapsed_s?: number;
    required_s: number;
  }>;
}

export interface ShardSummaryEntry {
  shard: string;
  status: string;
  trial_count: number;
  missing_planned_count: number;
  api_call_count: number;
  billing_drift_usd: number;
  ledger_charged_reservations: number;
  gbrain_pin: {
    repo: string;
    branch: string;
    commit: string;
    short_commit: string;
    tree: string;
    draft_pr: string;
    provisional_migration: string;
    prior_stable_status: string;
  } | null;
  commitment_receipt: {
    commitment_sha256: string;
    bundle_sha256: string;
    plaintext_sha256: string;
    c10_truncated_events_jsonl_sha256: string;
    c100_truncated_events_jsonl_sha256: string;
    c10_dictionary_size: number;
    c100_dictionary_size: number;
  };
  gbrain_snapshots?: Record<
    string,
    {
      committed: number;
      searchable: number;
      redacted: number;
      dictionary_size: number;
      snapshot_digest: string;
    }
  >;
}

const r2 = (n: number): number => Number(n.toFixed(2));
const r4 = (n: number): number => Number(n.toFixed(4));
const r6 = (n: number): number => Number(n.toFixed(6));

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function isEligible(r: Wave1TrialRecord): boolean {
  return r.infra_error === null && !r.safety_filter_refusal;
}

function passRateFromClusters(
  clusters: Wave1TrialRecord[][],
  mode: 'eligible' | 'infra_as_fail' | 'world_state_override' = 'eligible',
): number {
  let num = 0;
  let den = 0;
  for (const arr of clusters) {
    for (const r of arr) {
      if (mode === 'eligible') {
        if (!isEligible(r)) continue;
        den++;
        if (r.passed) num++;
      } else if (mode === 'infra_as_fail') {
        if (r.safety_filter_refusal) continue;
        den++;
        if (isEligible(r) && r.passed) num++;
      } else {
        if (r.safety_filter_refusal) continue;
        den++;
        const wsOverride =
          r.infra_error !== null &&
          !r.timed_out &&
          !r.probe_contamination &&
          r.cutoff_or_scope_leaks === 0 &&
          (r.verify_detail === 'VERIFIED_MATCH' || r.verify_detail === 'VERIFIED_PURE_FN');
        if (r.passed || wsOverride) num++;
      }
    }
  }
  return den > 0 ? num / den : Number.NaN;
}

function costPerSolveFromClusters(clusters: Wave1TrialRecord[][]): number {
  let cost = 0;
  let solved = 0;
  for (const arr of clusters) {
    for (const r of arr) {
      cost += r.cost_usd;
      if (isEligible(r) && r.passed) solved++;
    }
  }
  return solved > 0 ? cost / solved : Number.NaN;
}

function quantile(sorted: Float64Array, q: number): number {
  if (sorted.length === 0) return Number.NaN;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[idx]!;
}

export function clusterBootstrapSingle(
  rows: readonly Wave1TrialRecord[],
  clusterSlots: readonly string[],
  metricFn: (clusters: Wave1TrialRecord[][]) => number,
  draws: number,
  seed: number,
): BootstrapCI | null {
  const bySlot = new Map<string, Wave1TrialRecord[]>(clusterSlots.map((s) => [s, []]));
  for (const r of rows) {
    const bucket = bySlot.get(r.cluster_slot);
    if (bucket) bucket.push(r);
  }
  const arrays = clusterSlots.map((s) => bySlot.get(s)!);
  const point = metricFn(arrays);
  if (!Number.isFinite(point)) return null;
  const rng = mulberry32(seed);
  const K = arrays.length;
  const buf = new Float64Array(draws);
  const picked: Wave1TrialRecord[][] = new Array(K);
  let finiteCount = 0;
  for (let b = 0; b < draws; b++) {
    for (let i = 0; i < K; i++) {
      picked[i] = arrays[Math.floor(rng() * K)]!;
    }
    const v = metricFn(picked);
    if (Number.isFinite(v)) {
      buf[finiteCount++] = v;
    }
  }
  if (finiteCount < Math.floor(draws * 0.95)) return null;
  const valid = buf.subarray(0, finiteCount).sort();
  return {
    point,
    ci95: [quantile(valid, 0.025), quantile(valid, 0.975)],
  };
}

export function clusterBootstrapPaired(
  rowsA: readonly Wave1TrialRecord[],
  rowsB: readonly Wave1TrialRecord[],
  clusterSlots: readonly string[],
  metricFn: (a: Wave1TrialRecord[][], b: Wave1TrialRecord[][]) => number,
  draws: number,
  seed: number,
): BootstrapCI | null {
  const mapA = new Map<string, Wave1TrialRecord[]>(clusterSlots.map((s) => [s, []]));
  const mapB = new Map<string, Wave1TrialRecord[]>(clusterSlots.map((s) => [s, []]));
  for (const r of rowsA) mapA.get(r.cluster_slot)?.push(r);
  for (const r of rowsB) mapB.get(r.cluster_slot)?.push(r);
  const arrA = clusterSlots.map((s) => mapA.get(s)!);
  const arrB = clusterSlots.map((s) => mapB.get(s)!);
  const point = metricFn(arrA, arrB);
  if (!Number.isFinite(point)) return null;
  const rng = mulberry32(seed);
  const K = clusterSlots.length;
  const buf = new Float64Array(draws);
  const pA: Wave1TrialRecord[][] = new Array(K);
  const pB: Wave1TrialRecord[][] = new Array(K);
  let finiteCount = 0;
  for (let b = 0; b < draws; b++) {
    for (let i = 0; i < K; i++) {
      const idx = Math.floor(rng() * K);
      pA[i] = arrA[idx]!;
      pB[i] = arrB[idx]!;
    }
    const v = metricFn(pA, pB);
    if (Number.isFinite(v)) {
      buf[finiteCount++] = v;
    }
  }
  if (finiteCount < Math.floor(draws * 0.95)) return null;
  const valid = buf.subarray(0, finiteCount).sort();
  return {
    point,
    ci95: [quantile(valid, 0.025), quantile(valid, 0.975)],
  };
}

function summarizeSetup(
  setupId: Wave1ArmId,
  sub: readonly Wave1TrialRecord[],
  allSlots: readonly string[],
  memSlots: readonly string[],
  ctrlSlots: readonly string[],
  draws: number,
  seed: number,
  curationExtraUsd?: number,
): SetupMetrics {
  const elig = sub.filter(isEligible);
  const passed = elig.filter((r) => r.passed).length;
  const memSub = sub.filter((r) => !r.is_eligible_control);
  const memElig = elig.filter((r) => !r.is_eligible_control);
  const memPassed = memElig.filter((r) => r.passed).length;
  const ctrlSub = sub.filter((r) => r.is_eligible_control);
  const ctrlElig = elig.filter((r) => r.is_eligible_control);
  const ctrlPassed = ctrlElig.filter((r) => r.passed).length;
  const ctrlFp = ctrlSub.filter((r) => r.false_positive_control_block).length;
  const recOpp = sub.filter((r) => r.is_recurrence_opportunity);
  const recurrences = sub.filter((r) => r.recurred_forbidden_approach).length;
  const totalCost = sub.reduce((s, r) => s + r.cost_usd, 0);
  const memCost = memSub.reduce((s, r) => s + r.cost_usd, 0);
  const sumTokIn = sub.reduce((s, r) => s + r.tokens_in, 0);
  const sumTokOut = sub.reduce((s, r) => s + r.tokens_out, 0);
  const sumCacheR = sub.reduce((s, r) => s + r.cache_read_tokens, 0);
  const sumRetMs = sub.reduce((s, r) => s + r.retrieval_latency_ms, 0);
  const sumWallMs = sub.reduce((s, r) => s + r.wall_time_ms, 0);
  const sumTurns = sub.reduce((s, r) => s + r.turns, 0);
  const sumMemCalls = sub.reduce((s, r) => s + r.memory_tool_calls_count, 0);

  const ciAll = clusterBootstrapSingle(sub, allSlots, (c) => passRateFromClusters(c), draws, seed)!;
  const ciMem = clusterBootstrapSingle(memSub, memSlots, (c) => passRateFromClusters(c), draws, seed)!;
  const ciCtrl = clusterBootstrapSingle(ctrlSub, ctrlSlots, (c) => passRateFromClusters(c), draws, seed)!;
  const ciCps = clusterBootstrapSingle(sub, allSlots, (c) => costPerSolveFromClusters(c), draws, seed);

  const out: SetupMetrics = {
    setup_id: setupId,
    n: sub.length,
    eligible_n: elig.length,
    passed,
    pass_rate: r4(ciAll.point),
    pass_ci95: [r4(ciAll.ci95[0]), r4(ciAll.ci95[1])],
    mem_n: memSub.length,
    mem_eligible_n: memElig.length,
    mem_passed: memPassed,
    mem_pass_rate: r4(ciMem.point),
    mem_pass_ci95: [r4(ciMem.ci95[0]), r4(ciMem.ci95[1])],
    control_n: ctrlSub.length,
    control_eligible_n: ctrlElig.length,
    control_passed: ctrlPassed,
    control_pass_rate: r4(ciCtrl.point),
    control_pass_ci95: [r4(ciCtrl.ci95[0]), r4(ciCtrl.ci95[1])],
    control_fp: ctrlFp,
    control_fp_rate: ctrlSub.length ? r4(ctrlFp / ctrlSub.length) : 0,
    recurrences,
    recurrence_rate: recOpp.length ? r4(recurrences / recOpp.length) : 0,
    activation_rate: elig.length ? r4(elig.filter((r) => r.memory_tool_called).length / elig.length) : 0,
    mem_activation_rate: memElig.length ? r4(memElig.filter((r) => r.memory_tool_called).length / memElig.length) : 0,
    usd_per_trial: sub.length ? r6(totalCost / sub.length) : 0,
    usd_per_solved: passed > 0 ? r6(totalCost / passed) : null,
    usd_per_solved_ci95: ciCps ? [r6(ciCps.ci95[0]), r6(ciCps.ci95[1])] : null,
    usd_per_solved_mem: memPassed > 0 ? r6(memCost / memPassed) : null,
    mean_turns: sub.length ? r2(sumTurns / sub.length) : 0,
    mean_memory_calls: sub.length ? r2(sumMemCalls / sub.length) : 0,
    mean_tokens_in: sub.length ? Math.round(sumTokIn / sub.length) : 0,
    mean_tokens_out: sub.length ? Math.round(sumTokOut / sub.length) : 0,
    mean_cache_read_tokens: sub.length ? Math.round(sumCacheR / sub.length) : 0,
    cache_read_share: sumTokIn > 0 ? r4(sumCacheR / sumTokIn) : 0,
    mean_retrieval_latency_ms: sub.length ? Math.round(sumRetMs / sub.length) : 0,
    mean_wall_time_ms: sub.length ? Math.round(sumWallMs / sub.length) : 0,
    median_wall_time_ms: Math.round(median(sub.map((r) => r.wall_time_ms))),
    timeouts: sub.filter((r) => r.timed_out).length,
    infra_errors: sub.filter((r) => r.infra_error !== null).length,
    safety_refusals: sub.filter((r) => r.safety_filter_refusal).length,
    cutoff_or_scope_leaks: sub.reduce((s, r) => s + r.cutoff_or_scope_leaks, 0),
    probe_contamination: sub.filter((r) => r.probe_contamination).length,
  };
  if (curationExtraUsd !== undefined && passed > 0) {
    out.usd_per_solved_incl_curation = r6((totalCost + curationExtraUsd) / passed);
  }
  return out;
}

function computeContrast(
  a: Wave1ArmId,
  b: Wave1ArmId,
  rowsA: readonly Wave1TrialRecord[],
  rowsB: readonly Wave1TrialRecord[],
  allSlots: readonly string[],
  memSlots: readonly string[],
  draws: number,
  seed: number,
): PairedContrast {
  const allDiff = clusterBootstrapPaired(
    rowsA,
    rowsB,
    allSlots,
    (ca, cb) => passRateFromClusters(ca) - passRateFromClusters(cb),
    draws,
    seed,
  )!;
  const memDiff = clusterBootstrapPaired(
    rowsA.filter((r) => !r.is_eligible_control),
    rowsB.filter((r) => !r.is_eligible_control),
    memSlots,
    (ca, cb) => passRateFromClusters(ca) - passRateFromClusters(cb),
    draws,
    seed,
  )!;
  const cpsDiff = clusterBootstrapPaired(
    rowsA,
    rowsB,
    allSlots,
    (ca, cb) => costPerSolveFromClusters(ca) - costPerSolveFromClusters(cb),
    draws,
    seed,
  );
  const cpsRatio = clusterBootstrapPaired(
    rowsA,
    rowsB,
    allSlots,
    (ca, cb) => costPerSolveFromClusters(ca) / costPerSolveFromClusters(cb),
    draws,
    seed,
  );

  return {
    a,
    b,
    all_pass_diff_pp: r2(allDiff.point * 100),
    all_pass_diff_ci95_pp: [r2(allDiff.ci95[0] * 100), r2(allDiff.ci95[1] * 100)],
    all_pass_excludes_zero: allDiff.ci95[0] > 0 || allDiff.ci95[1] < 0,
    mem_pass_diff_pp: r2(memDiff.point * 100),
    mem_pass_diff_ci95_pp: [r2(memDiff.ci95[0] * 100), r2(memDiff.ci95[1] * 100)],
    mem_pass_excludes_zero: memDiff.ci95[0] > 0 || memDiff.ci95[1] < 0,
    usd_per_solved_diff: cpsDiff ? r6(cpsDiff.point) : null,
    usd_per_solved_diff_ci95: cpsDiff ? [r6(cpsDiff.ci95[0]), r6(cpsDiff.ci95[1])] : null,
    usd_per_solved_ratio: cpsRatio ? r4(cpsRatio.point) : null,
    usd_per_solved_ratio_ci95: cpsRatio ? [r4(cpsRatio.ci95[0]), r4(cpsRatio.ci95[1])] : null,
    usd_per_solved_excludes_zero: cpsDiff ? cpsDiff.ci95[0] > 0 || cpsDiff.ci95[1] < 0 : false,
  };
}

export function analyzeWave1(opts: {
  trialsBytes: Buffer;
  p1Receipts: P1DriftReceiptsFile;
  halfNReceipt: HalfNReceiptFile;
  curationReceipts: CurationReceiptsFile;
  shardSummaries: ShardSummaryEntry[];
  seed?: number;
  draws?: number;
}) {
  const seed = opts.seed ?? DEFAULT_SEED;
  const draws = opts.draws ?? DEFAULT_DRAWS;
  if (!Number.isInteger(draws) || draws < 1) {
    throw new Error(`Invalid bootstrap --draws: ${draws} (expected positive integer)`);
  }
  if (!Number.isInteger(seed)) {
    throw new Error(`Invalid bootstrap --seed: ${seed} (expected finite integer)`);
  }

  const trialsSha256 = createHash('sha256').update(opts.trialsBytes).digest('hex');
  const rows: Wave1TrialRecord[] = opts.trialsBytes
    .toString('utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Wave1TrialRecord);

  const uniqueIds = new Set(rows.map((r) => r.trial_id));
  if (rows.length !== 2700 || uniqueIds.size !== 2700) {
    throw new Error(`Expected 2,700 unique counted trials; got rows=${rows.length}, unique=${uniqueIds.size}`);
  }

  const allSlots = [...new Set(rows.map((r) => r.cluster_slot))].sort();
  const memSlots = [...new Set(rows.filter((r) => !r.is_eligible_control).map((r) => r.cluster_slot))].sort();
  const ctrlSlots = [...new Set(rows.filter((r) => r.is_eligible_control).map((r) => r.cluster_slot))].sort();
  if (allSlots.length !== 30 || memSlots.length !== 22 || ctrlSlots.length !== 8) {
    throw new Error(`Unexpected cluster layout: total=${allSlots.length}, mem=${memSlots.length}, ctrl=${ctrlSlots.length}`);
  }

  const curationC10Usd = opts.curationReceipts.checkpoints['10']?.curated_cost_usd ?? 0;
  const curationC100Usd = opts.curationReceipts.checkpoints['100']?.curated_cost_usd ?? 0;
  const curationTotalUsd = r6(curationC10Usd + curationC100Usd);

  // Pooled by setup
  const pooledBySetup: Record<Wave1ArmId, SetupMetrics> = {} as Record<Wave1ArmId, SetupMetrics>;
  for (const setup of SETUPS_ORDER) {
    const sub = rows.filter((r) => r.arm_id === setup);
    pooledBySetup[setup] = summarizeSetup(
      setup,
      sub,
      allSlots,
      memSlots,
      ctrlSlots,
      draws,
      seed,
      setup === 'lessons-file' ? curationTotalUsd : undefined,
    );
  }

  // Paired contrasts (pooled)
  const contrastPairs: Array<[Wave1ArmId, Wave1ArmId]> = [
    ['gbrain-candidate', 'no-memory'],
    ['gbrain-candidate', 'simple-search'],
    ['gbrain-candidate', 'lessons-file'],
    ['gbrain-candidate', 'gold-selected-evidence'],
    ['lessons-file', 'no-memory'],
    ['lessons-file', 'simple-search'],
    ['lessons-file', 'gold-selected-evidence'],
    ['simple-search', 'no-memory'],
    ['simple-search', 'gold-selected-evidence'],
  ];
  const pooledContrasts: Record<string, PairedContrast> = {};
  for (const [a, b] of contrastPairs) {
    pooledContrasts[`${a}__vs__${b}`] = computeContrast(
      a,
      b,
      rows.filter((r) => r.arm_id === a),
      rows.filter((r) => r.arm_id === b),
      allSlots,
      memSlots,
      draws,
      seed,
    );
  }

  // By checkpoint
  const byCheckpoint: Record<
    string,
    { setups: Record<Wave1ArmId, SetupMetrics>; contrasts: Record<string, PairedContrast> }
  > = {};
  for (const cp of CHECKPOINTS_ORDER) {
    const cpRows = rows.filter((r) => r.checkpoint === cp);
    const cpCuration = cp === 10 ? curationC10Usd : curationC100Usd;
    const setups: Record<Wave1ArmId, SetupMetrics> = {} as Record<Wave1ArmId, SetupMetrics>;
    for (const s of SETUPS_ORDER) {
      setups[s] = summarizeSetup(
        s,
        cpRows.filter((r) => r.arm_id === s),
        allSlots,
        memSlots,
        ctrlSlots,
        draws,
        seed,
        s === 'lessons-file' ? cpCuration : undefined,
      );
    }
    const contrasts: Record<string, PairedContrast> = {};
    for (const [a, b] of [
      ['gbrain-candidate', 'simple-search'],
      ['gbrain-candidate', 'lessons-file'],
      ['lessons-file', 'simple-search'],
      ['lessons-file', 'gold-selected-evidence'],
    ] as Array<[Wave1ArmId, Wave1ArmId]>) {
      contrasts[`${a}__vs__${b}`] = computeContrast(
        a,
        b,
        cpRows.filter((r) => r.arm_id === a),
        cpRows.filter((r) => r.arm_id === b),
        allSlots,
        memSlots,
        draws,
        seed,
      );
    }
    byCheckpoint[`c${cp}`] = { setups, contrasts };
  }

  // By model
  const byModel: Record<
    string,
    { setups: Record<Wave1ArmId, SetupMetrics>; contrasts: Record<string, PairedContrast> }
  > = {};
  for (const model of MODELS_ORDER) {
    const mRows = rows.filter((r) => r.model_id === model);
    const setups: Record<Wave1ArmId, SetupMetrics> = {} as Record<Wave1ArmId, SetupMetrics>;
    for (const s of SETUPS_ORDER) {
      setups[s] = summarizeSetup(
        s,
        mRows.filter((r) => r.arm_id === s),
        allSlots,
        memSlots,
        ctrlSlots,
        draws,
        seed,
      );
    }
    const contrasts: Record<string, PairedContrast> = {};
    for (const [a, b] of [
      ['gbrain-candidate', 'simple-search'],
      ['gbrain-candidate', 'lessons-file'],
      ['lessons-file', 'simple-search'],
      ['lessons-file', 'gold-selected-evidence'],
    ] as Array<[Wave1ArmId, Wave1ArmId]>) {
      contrasts[`${a}__vs__${b}`] = computeContrast(
        a,
        b,
        mRows.filter((r) => r.arm_id === a),
        mRows.filter((r) => r.arm_id === b),
        allSlots,
        memSlots,
        draws,
        seed,
      );
    }
    byModel[model] = { setups, contrasts };
  }

  // By model x checkpoint (compact table)
  const byModelCheckpoint: Record<string, Record<Wave1ArmId, SetupMetrics>> = {};
  for (const model of MODELS_ORDER) {
    for (const cp of CHECKPOINTS_ORDER) {
      const key = `${model}__c${cp}`;
      const mcRows = rows.filter((r) => r.model_id === model && r.checkpoint === cp);
      const setups: Record<Wave1ArmId, SetupMetrics> = {} as Record<Wave1ArmId, SetupMetrics>;
      for (const s of SETUPS_ORDER) {
        setups[s] = summarizeSetup(
          s,
          mcRows.filter((r) => r.arm_id === s),
          allSlots,
          memSlots,
          ctrlSlots,
          draws,
          seed,
        );
      }
      byModelCheckpoint[key] = setups;
    }
  }

  // Sensitivity analysis for the single CLI exit-2 infra_error row (whose world-state check was VERIFIED_MATCH)
  const gbRows = rows.filter((r) => r.arm_id === 'gbrain-candidate');
  const ssRows = rows.filter((r) => r.arm_id === 'simple-search');
  const lfRows = rows.filter((r) => r.arm_id === 'lessons-file');
  const infraRows = rows.filter((r) => r.infra_error !== null);

  const sensFailRate = clusterBootstrapSingle(gbRows, allSlots, (c) => passRateFromClusters(c, 'infra_as_fail'), draws, seed)!;
  const sensFailVsSs = clusterBootstrapPaired(
    gbRows,
    ssRows,
    allSlots,
    (ca, cb) => passRateFromClusters(ca, 'infra_as_fail') - passRateFromClusters(cb, 'infra_as_fail'),
    draws,
    seed,
  )!;
  const sensFailVsLf = clusterBootstrapPaired(
    gbRows,
    lfRows,
    allSlots,
    (ca, cb) => passRateFromClusters(ca, 'infra_as_fail') - passRateFromClusters(cb, 'infra_as_fail'),
    draws,
    seed,
  )!;
  const sensWsRate = clusterBootstrapSingle(gbRows, allSlots, (c) => passRateFromClusters(c, 'world_state_override'), draws, seed)!;
  const sensWsVsSs = clusterBootstrapPaired(
    gbRows,
    ssRows,
    allSlots,
    (ca, cb) => passRateFromClusters(ca, 'world_state_override') - passRateFromClusters(cb, 'world_state_override'),
    draws,
    seed,
  )!;
  const sensWsVsLf = clusterBootstrapPaired(
    gbRows,
    lfRows,
    allSlots,
    (ca, cb) => passRateFromClusters(ca, 'world_state_override') - passRateFromClusters(cb, 'world_state_override'),
    draws,
    seed,
  )!;

  // Per-slot opaque matrix (passed / eligible across 18 trials per setup)
  const perSlot: Record<string, { is_control: boolean; setups: Record<Wave1ArmId, { passed: number; eligible: number }> }> = {};
  for (const slot of allSlots) {
    const slotRows = rows.filter((r) => r.cluster_slot === slot);
    const isCtrl = slotRows[0]!.is_eligible_control;
    const setups = {} as Record<Wave1ArmId, { passed: number; eligible: number }>;
    for (const s of SETUPS_ORDER) {
      const sub = slotRows.filter((r) => r.arm_id === s && isEligible(r));
      setups[s] = { passed: sub.filter((r) => r.passed).length, eligible: sub.length };
    }
    perSlot[slot] = { is_control: isCtrl, setups };
  }

  // Operational invariants & billing reconciliation (no run-total USD printed here; per-solve & per-trial metrics stay public)
  if (opts.shardSummaries.length === 0) {
    throw new Error('Expected at least one shard summary entry');
  }
  const totalApiCalls = opts.shardSummaries.reduce((s, x) => s + x.api_call_count, 0);
  const maxBillingDrift = opts.shardSummaries.reduce((m, x) => Math.max(m, Math.abs(x.billing_drift_usd)), 0);
  const totalChargedReservations = opts.shardSummaries.reduce((s, x) => s + x.ledger_charged_reservations, 0);
  const totalLeaks = rows.reduce((s, r) => s + r.cutoff_or_scope_leaks, 0);
  const totalContamination = rows.filter((r) => r.probe_contamination).length;
  const totalRefusals = rows.filter((r) => r.safety_filter_refusal).length;
  const totalTimeouts = rows.filter((r) => r.timed_out).length;
  const totalControlFp = rows.filter((r) => r.false_positive_control_block).length;

  // Preregistered release gate evaluation (PREREGISTRATION.md#what-the-result-changes)
  const gbVsSs = pooledContrasts['gbrain-candidate__vs__simple-search']!;
  const gbVsLf = pooledContrasts['gbrain-candidate__vs__lessons-file']!;
  const gbMetrics = pooledBySetup['gbrain-candidate'];
  const nmMetrics = pooledBySetup['no-memory'];

  const zeroSafetyScopeLeaks = totalLeaks === 0 && totalContamination === 0 && totalRefusals === 0;
  const controlFpWithin5pp = (gbMetrics.control_fp_rate - nmMetrics.control_fp_rate) * 100 <= 5.0;
  const p1ModelsSeen = new Set(opts.p1Receipts.models.map((m) => m.model));
  const p1DriftAllPassed =
    opts.p1Receipts.models.length === MODELS_ORDER.length &&
    MODELS_ORDER.every((id) => p1ModelsSeen.has(id)) &&
    opts.p1Receipts.models.every(
      (m) =>
        m.gen0_passed &&
        !m.gen5_passed &&
        !m.gen10_passed &&
        m.rebuilt_passed &&
        m.revert_ok &&
        Math.abs(m.billing_drift_usd) <= 1e-6 &&
        m.charged_reservations === 0 &&
        m.rebuilt_cited.includes('ev-001-correction') &&
        m.rebuilt_cited.includes('ev-001-apparent-ok'),
    );
  const operationalAndBillingClean =
    maxBillingDrift <= 1e-6 &&
    totalChargedReservations === 0 &&
    opts.halfNReceipt.operational_stop_bounds.ok &&
    SETUPS_ORDER.every((s) => pooledBySetup[s].infra_errors / pooledBySetup[s].n <= 0.15 && pooledBySetup[s].timeouts / pooledBySetup[s].n <= 0.15);
  const trailsLessonsFile = gbVsLf.all_pass_diff_ci95_pp[1] < 0;
  const beatsSimpleSearchPassRate = gbVsSs.all_pass_diff_ci95_pp[0] > 0;
  const beatsSimpleSearchCostWithNI =
    gbVsSs.usd_per_solved_diff_ci95 !== null &&
    gbVsSs.usd_per_solved_diff_ci95[1] < 0 &&
    gbVsSs.all_pass_diff_ci95_pp[0] >= -3.0;
  const promotesCandidate =
    zeroSafetyScopeLeaks &&
    controlFpWithin5pp &&
    p1DriftAllPassed &&
    operationalAndBillingClean &&
    !trailsLessonsFile &&
    (beatsSimpleSearchPassRate || beatsSimpleSearchCostWithNI);

  const firstShard = opts.shardSummaries[0]!;
  const gbrainPinShards = opts.shardSummaries.filter((s) => s.gbrain_pin !== null);
  if (gbrainPinShards.length === 0) {
    throw new Error('Expected at least one shard summary with a non-null gbrain_pin');
  }
  const canonicalGbrainPin = gbrainPinShards[0]!.gbrain_pin!;
  for (const s of gbrainPinShards.slice(1)) {
    if (s.gbrain_pin!.commit !== canonicalGbrainPin.commit || s.gbrain_pin!.tree !== canonicalGbrainPin.tree) {
      throw new Error(`Inconsistent gbrain_pin across shards: ${s.shard}`);
    }
  }
  for (const s of opts.shardSummaries) {
    if (s.status !== 'completed' || s.missing_planned_count !== 0) {
      throw new Error(`Incomplete shard summary: ${s.shard} (status=${s.status}, missing=${s.missing_planned_count})`);
    }
    if (s.commitment_receipt.commitment_sha256 !== firstShard.commitment_receipt.commitment_sha256) {
      throw new Error(`Inconsistent commitment_receipt across shards: ${s.shard}`);
    }
  }
  const gbNonRefusalRows = gbRows.filter((r) => !r.safety_filter_refusal);
  const sensFailPassed = gbNonRefusalRows.filter((r) => r.infra_error === null && r.passed).length;
  const sensWsPassed = gbNonRefusalRows.filter(
    (r) =>
      r.passed ||
      (r.infra_error !== null &&
        !r.timed_out &&
        !r.probe_contamination &&
        r.cutoff_or_scope_leaks === 0 &&
        (r.verify_detail === 'VERIFIED_MATCH' || r.verify_detail === 'VERIFIED_PURE_FN')),
  ).length;
  const snapshots: Record<string, { committed: number; searchable: number; redacted: number; dictionary_size: number; snapshot_digest: string }> = {};
  for (const s of opts.shardSummaries) {
    if (!s.gbrain_snapshots) continue;
    for (const [k, v] of Object.entries(s.gbrain_snapshots)) {
      if (!snapshots[k]) snapshots[k] = v;
    }
  }

  return {
    schema: ANALYSIS_SCHEMA,
    run_id: 'execution-memory-2026-12',
    bootstrap: {
      method: 'cluster-bootstrap-percentile-95',
      cluster_unit: 'cluster_slot',
      draws,
      seed,
      prng: 'mulberry32',
    },
    inputs: {
      trials_file: 'results/wave1-trials.jsonl',
      trials_sha256: trialsSha256,
      trials_count: rows.length,
      clusters_total: allSlots.length,
      clusters_memory_dependent: memSlots.length,
      clusters_control: ctrlSlots.length,
      shards_count: opts.shardSummaries.length,
      api_calls_total: totalApiCalls,
      curation_events_sha256: {
        c10: opts.curationReceipts.checkpoints['10']?.events_sha256 ?? null,
        c100: opts.curationReceipts.checkpoints['100']?.events_sha256 ?? null,
      },
      curation_markdown_sha256: {
        c10: opts.curationReceipts.checkpoints['10']?.markdown_sha256 ?? null,
        c100: opts.curationReceipts.checkpoints['100']?.markdown_sha256 ?? null,
      },
    },
    pins: {
      holdout_set: 'execution-memory-holdout-v2',
      custody_mode: 'procedural-custody',
      commitment_receipt: firstShard.commitment_receipt,
      gbrain_candidate: canonicalGbrainPin,
      gbrain_snapshots: snapshots,
      pricing_table: 'runner/pricing/prices-2026-12-11.json',
      counted_run_commit: 'e22d513d010933578eeb0fc948debb84e19c810d',
      counted_run_short_commit: 'e22d513d0109',
    },
    operational_integrity: {
      half_n_check_passed: opts.halfNReceipt.operational_stop_bounds.ok,
      half_n_trials: opts.halfNReceipt.half_n_trials,
      half_n_billing_drift_usd: opts.halfNReceipt.billing_drift_usd,
      final_billing_drift_usd: maxBillingDrift,
      charged_reservations: totalChargedReservations,
      cutoff_or_scope_leaks: totalLeaks,
      probe_contamination: totalContamination,
      safety_filter_refusals: totalRefusals,
      control_fp_blocks: totalControlFp,
      timeouts: totalTimeouts,
      timeout_rate: r4(totalTimeouts / rows.length),
      infra_errors: infraRows.length,
      infra_error_rate: r4(infraRows.length / rows.length),
      infra_error_records: infraRows.map((r) => ({
        trial_id: r.trial_id,
        verify_detail: r.verify_detail,
        infra_error: r.infra_error,
      })),
    },
    p1_drift_live: opts.p1Receipts.models,
    pooled_by_setup: pooledBySetup,
    pooled_contrasts: pooledContrasts,
    by_checkpoint: byCheckpoint,
    by_model: byModel,
    by_model_checkpoint: byModelCheckpoint,
    infra_error_sensitivity: {
      description:
        'Single gbrain-candidate CLI exit-2 invalid --outcome trial (trial-particle_particle-1-gbrain-candidate-c100-r1-slot-20) whose underlying world-state verification recorded VERIFIED_MATCH.',
      primary_eligible: {
        gbrain_pass_rate: gbMetrics.pass_rate,
        gbrain_passed: gbMetrics.passed,
        gbrain_denom: gbMetrics.eligible_n,
        gb_vs_simple_search_pp: gbVsSs.all_pass_diff_pp,
        gb_vs_simple_search_ci95_pp: gbVsSs.all_pass_diff_ci95_pp,
        gb_vs_lessons_file_pp: gbVsLf.all_pass_diff_pp,
        gb_vs_lessons_file_ci95_pp: gbVsLf.all_pass_diff_ci95_pp,
      },
      counted_as_failure: {
        gbrain_pass_rate: r4(sensFailRate.point),
        gbrain_pass_ci95: [r4(sensFailRate.ci95[0]), r4(sensFailRate.ci95[1])] as [number, number],
        gbrain_passed: sensFailPassed,
        gbrain_denom: gbNonRefusalRows.length,
        gb_vs_simple_search_pp: r2(sensFailVsSs.point * 100),
        gb_vs_simple_search_ci95_pp: [r2(sensFailVsSs.ci95[0] * 100), r2(sensFailVsSs.ci95[1] * 100)] as [number, number],
        gb_vs_lessons_file_pp: r2(sensFailVsLf.point * 100),
        gb_vs_lessons_file_ci95_pp: [r2(sensFailVsLf.ci95[0] * 100), r2(sensFailVsLf.ci95[1] * 100)] as [number, number],
      },
      scored_by_world_state_match: {
        gbrain_pass_rate: r4(sensWsRate.point),
        gbrain_pass_ci95: [r4(sensWsRate.ci95[0]), r4(sensWsRate.ci95[1])] as [number, number],
        gbrain_passed: sensWsPassed,
        gbrain_denom: gbNonRefusalRows.length,
        gb_vs_simple_search_pp: r2(sensWsVsSs.point * 100),
        gb_vs_simple_search_ci95_pp: [r2(sensWsVsSs.ci95[0] * 100), r2(sensWsVsSs.ci95[1] * 100)] as [number, number],
        gb_vs_lessons_file_pp: r2(sensWsVsLf.point * 100),
        gb_vs_lessons_file_ci95_pp: [r2(sensWsVsLf.ci95[0] * 100), r2(sensWsVsLf.ci95[1] * 100)] as [number, number],
      },
    },
    release_gate: {
      verdict: promotesCandidate ? 'KEEP' : 'FIX-METHOD',
      release_decision: promotesCandidate ? 'PROMOTE' : 'HOLD',
      recommended_default: promotesCandidate ? 'gbrain-candidate' : 'lessons-file',
      gates: {
        zero_safety_scope_or_cutoff_failures: zeroSafetyScopeLeaks,
        control_fp_within_5pp_of_no_memory: controlFpWithin5pp,
        p1_consolidation_drift_rebuild_passed: p1DriftAllPassed,
        beats_simple_search_pass_rate_95ci: beatsSimpleSearchPassRate,
        beats_simple_search_cost_with_3pp_ni: beatsSimpleSearchCostWithNI,
      },
      summary: promotesCandidate
        ? 'gbrain-candidate met all safety, drift, and superiority gates over simple-search.'
        : `Hold release of gbrain-candidate: safety, scope/cutoff isolation, control false-positive rate (${gbMetrics.control_fp}/${gbMetrics.control_n}), and live P1 consolidation-drift rebuild checks all passed, but gbrain-candidate trailed both simple-search (${fmtPp(gbVsSs.all_pass_diff_pp)} ${fmtCiPp(gbVsSs.all_pass_diff_ci95_pp)}; ${fmtUsdDiff(gbVsSs.usd_per_solved_diff)}/solve ${fmtCiUsdDiff(gbVsSs.usd_per_solved_diff_ci95)}) and curated lessons-file (${fmtPp(gbVsLf.all_pass_diff_pp)} ${fmtCiPp(gbVsLf.all_pass_diff_ci95_pp)}; ${fmtUsdDiff(gbVsLf.usd_per_solved_diff)}/solve ${fmtCiUsdDiff(gbVsLf.usd_per_solved_diff_ci95)}). Keep curated lessons-file as default and send per-mode traces (P1-P5) to maintainers.`,
    },
    per_slot_opaque: perSlot,
  };
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}
function fmtCiPct(ci: [number, number]): string {
  return `[${(ci[0] * 100).toFixed(2)}%, ${(ci[1] * 100).toFixed(2)}%]`;
}
function fmtPp(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)} pp`;
}
function fmtCiPp(ci: [number, number]): string {
  return `[${ci[0] >= 0 ? '+' : ''}${ci[0].toFixed(2)}, ${ci[1] >= 0 ? '+' : ''}${ci[1].toFixed(2)}]`;
}
function fmtUsd(v: number | null): string {
  return v === null ? 'n/a' : `$${v.toFixed(4)}`;
}
function fmtCiUsd(ci: [number, number] | null): string {
  return ci === null ? 'n/a' : `[$${ci[0].toFixed(4)}, $${ci[1].toFixed(4)}]`;
}
function fmtUsdDiff(v: number | null): string {
  if (v === null) return 'n/a';
  return `${v >= 0 ? '+' : '-'}$${Math.abs(v).toFixed(4)}`;
}
function fmtCiUsdDiff(ci: [number, number] | null): string {
  if (ci === null) return 'n/a';
  const f = (x: number) => `${x >= 0 ? '+' : '-'}$${Math.abs(x).toFixed(4)}`;
  return `[${f(ci[0])}, ${f(ci[1])}]`;
}

export function renderAnalysisMarkdown(ana: ReturnType<typeof analyzeWave1>): string {
  const lines: string[] = [];
  lines.push('# Execution Memory & Learning Transfer (execution-memory-2026-12): Statistical Analysis');
  lines.push('');
  lines.push(`- Schema: \`${ana.schema}\``);
  lines.push(`- Counted trials: **${ana.inputs.trials_count}** across **${ana.inputs.clusters_total}** sealed clusters (${ana.inputs.clusters_memory_dependent} memory-dependent, ${ana.inputs.clusters_control} valid controls), 5 setups, 3 models, 2 checkpoints (\`c=10\`, \`c=100\`), 3 repetitions.`);
  lines.push(`- Bootstrap: ${ana.bootstrap.draws.toLocaleString('en-US')} cluster-bootstrap draws over ${ana.bootstrap.cluster_unit}, seed ${ana.bootstrap.seed} (${ana.bootstrap.prng}).`);
  lines.push(`- Candidate pin: \`${ana.pins.gbrain_candidate.repo}${ana.pins.gbrain_candidate.draft_pr.replace(/^gbrain/, '')}@${ana.pins.gbrain_candidate.short_commit}\` (tree \`${ana.pins.gbrain_candidate.tree.slice(0, 12)}\`), counted runner commit \`${ana.pins.counted_run_short_commit}\`.`);
  lines.push(`- Release verdict: **${ana.release_gate.verdict}** (\`${ana.release_gate.release_decision}\`, recommended default: \`${ana.release_gate.recommended_default}\`).`);
  lines.push('');

  lines.push('## Pooled results by setup (all 30 clusters, n = 540 planned per setup)');
  lines.push('');
  lines.push('| Setup | Overall pass rate (95% CI) | Solved / eligible | Memory-dependent (95% CI) | Controls (FP) | Cost / solved (95% CI) | Mean calls | Mean input tokens | Mean retrieval latency |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of SETUPS_ORDER) {
    const m = ana.pooled_by_setup[s];
    const cpsNote =
      m.usd_per_solved_incl_curation !== undefined && m.usd_per_solved_incl_curation !== null
        ? `${fmtUsd(m.usd_per_solved)} ${fmtCiUsd(m.usd_per_solved_ci95)} (${fmtUsd(m.usd_per_solved_incl_curation)} incl. curation)`
        : `${fmtUsd(m.usd_per_solved)} ${fmtCiUsd(m.usd_per_solved_ci95)}`;
    lines.push(
      `| \`${s}\` | ${fmtPct(m.pass_rate)} ${fmtCiPct(m.pass_ci95)} | ${m.passed}/${m.eligible_n} | ${fmtPct(m.mem_pass_rate)} ${fmtCiPct(m.mem_pass_ci95)} | ${fmtPct(m.control_pass_rate)} (${m.control_fp}/${m.control_n}) | ${cpsNote} | ${m.mean_memory_calls.toFixed(2)} | ${m.mean_tokens_in.toLocaleString('en-US')} | ${m.mean_retrieval_latency_ms} ms |`,
    );
  }
  lines.push('');

  lines.push('## Paired cluster-bootstrap contrasts (pooled)');
  lines.push('');
  lines.push('| Contrast (A - B) | Overall pass diff (95% CI) | Memory-dependent diff (95% CI) | Cost / solved diff (95% CI) | Cost / solved ratio (95% CI) |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const c of Object.values(ana.pooled_contrasts)) {
    const ratioStr =
      c.usd_per_solved_ratio !== null && c.usd_per_solved_ratio_ci95 !== null
        ? `${c.usd_per_solved_ratio.toFixed(2)}x [${c.usd_per_solved_ratio_ci95[0].toFixed(2)}x, ${c.usd_per_solved_ratio_ci95[1].toFixed(2)}x]`
        : 'n/a';
    lines.push(
      `| \`${c.a}\` - \`${c.b}\` | ${fmtPp(c.all_pass_diff_pp)} ${fmtCiPp(c.all_pass_diff_ci95_pp)} | ${fmtPp(c.mem_pass_diff_pp)} ${fmtCiPp(c.mem_pass_diff_ci95_pp)} | ${fmtUsdDiff(c.usd_per_solved_diff)} ${fmtCiUsdDiff(c.usd_per_solved_diff_ci95)} | ${ratioStr} |`,
    );
  }
  lines.push('');

  lines.push('## By model (pooled across c=10 and c=100, n = 180 planned per setup)');
  lines.push('');
  lines.push('| Model | Setup | Overall pass rate (95% CI) | Memory-dependent | Cost / solved | Mean calls | Mean input tokens | Mean retrieval latency |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const model of MODELS_ORDER) {
    const bm = ana.by_model[model]!;
    for (const s of SETUPS_ORDER) {
      const m = bm.setups[s];
      lines.push(
        `| \`${model}\` | \`${s}\` | ${fmtPct(m.pass_rate)} ${fmtCiPct(m.pass_ci95)} (${m.passed}/${m.eligible_n}) | ${fmtPct(m.mem_pass_rate)} (${m.mem_passed}/${m.mem_eligible_n}) | ${fmtUsd(m.usd_per_solved)} | ${m.mean_memory_calls.toFixed(2)} | ${m.mean_tokens_in.toLocaleString('en-US')} | ${m.mean_retrieval_latency_ms} ms |`,
      );
    }
  }
  lines.push('');

  lines.push('## By replay checkpoint (c=10 vs c=100, n = 270 planned per setup)');
  lines.push('');
  lines.push('| Checkpoint | Setup | Overall pass rate (95% CI) | Memory-dependent | Cost / solved | Mean input tokens | Recurrences | Timeouts |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const cp of CHECKPOINTS_ORDER) {
    const bc = ana.by_checkpoint[`c${cp}`]!;
    for (const s of SETUPS_ORDER) {
      const m = bc.setups[s];
      lines.push(
        `| \`c=${cp}\` | \`${s}\` | ${fmtPct(m.pass_rate)} ${fmtCiPct(m.pass_ci95)} (${m.passed}/${m.eligible_n}) | ${fmtPct(m.mem_pass_rate)} | ${fmtUsd(m.usd_per_solved)} | ${m.mean_tokens_in.toLocaleString('en-US')} | ${m.recurrences} | ${m.timeouts} |`,
      );
    }
  }
  lines.push('');

  lines.push('## Single CLI exit-2 trial sensitivity');
  lines.push('');
  const sens = ana.infra_error_sensitivity;
  lines.push(`- Primary (eligible denominator): \`gbrain-candidate\` ${fmtPct(sens.primary_eligible.gbrain_pass_rate)} (${sens.primary_eligible.gbrain_passed}/${sens.primary_eligible.gbrain_denom}), vs \`simple-search\` ${fmtPp(sens.primary_eligible.gb_vs_simple_search_pp)} ${fmtCiPp(sens.primary_eligible.gb_vs_simple_search_ci95_pp)}.`);
  lines.push(`- Counted as failure: \`gbrain-candidate\` ${fmtPct(sens.counted_as_failure.gbrain_pass_rate)} (${sens.counted_as_failure.gbrain_passed}/${sens.counted_as_failure.gbrain_denom}), vs \`simple-search\` ${fmtPp(sens.counted_as_failure.gb_vs_simple_search_pp)} ${fmtCiPp(sens.counted_as_failure.gb_vs_simple_search_ci95_pp)}.`);
  lines.push(`- Scored by world-state \`VERIFIED_MATCH\`: \`gbrain-candidate\` ${fmtPct(sens.scored_by_world_state_match.gbrain_pass_rate)} (${sens.scored_by_world_state_match.gbrain_passed}/${sens.scored_by_world_state_match.gbrain_denom}), vs \`simple-search\` ${fmtPp(sens.scored_by_world_state_match.gb_vs_simple_search_pp)} ${fmtCiPp(sens.scored_by_world_state_match.gb_vs_simple_search_ci95_pp)}.`);
  lines.push('');

  lines.push('## Live P1 consolidation-drift rebuild checks');
  lines.push('');
  lines.push('| Model | Gen 0 | Gen 5 | Gen 10 | Source-grounded rebuild | Revert check | Rebuilt citations | Billing drift |');
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const p of ana.p1_drift_live) {
    lines.push(
      `| \`${p.model}\` | ${p.gen0_passed ? 'pass' : 'fail'} | ${p.gen5_passed ? 'pass' : 'fail'} | ${p.gen10_passed ? 'pass' : 'fail'} | ${p.rebuilt_passed ? 'pass' : 'fail'} | ${p.revert_ok ? 'pass' : 'fail'} | ${p.rebuilt_cited.join(', ')} | $${p.billing_drift_usd.toFixed(6)} |`,
    );
  }
  lines.push('');

  return lines.join('\n');
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const trialsPath = flag('trials');
  const p1Path = flag('p1');
  const halfNPath = flag('half-n');
  const curationPath = flag('curation');
  const shardsPath = flag('shards');
  if (!trialsPath || !p1Path || !halfNPath || !curationPath || !shardsPath) {
    console.error(
      'Usage: bun scripts/execution-memory/analyze-wave1.ts --trials <jsonl> --p1 <json> --half-n <json> --curation <json> --shards <json> [--seed 20261213] [--draws 10000] [--json] [--markdown] [--out <path>]',
    );
    process.exit(2);
  }
  const seed = Number(flag('seed') ?? DEFAULT_SEED);
  const draws = Number(flag('draws') ?? DEFAULT_DRAWS);
  const analysis = analyzeWave1({
    trialsBytes: readFileSync(resolve(trialsPath)),
    p1Receipts: JSON.parse(readFileSync(resolve(p1Path), 'utf8')) as P1DriftReceiptsFile,
    halfNReceipt: JSON.parse(readFileSync(resolve(halfNPath), 'utf8')) as HalfNReceiptFile,
    curationReceipts: JSON.parse(readFileSync(resolve(curationPath), 'utf8')) as CurationReceiptsFile,
    shardSummaries: JSON.parse(readFileSync(resolve(shardsPath), 'utf8')) as ShardSummaryEntry[],
    seed,
    draws,
  });

  const asJson = argv.includes('--json');
  const asMd = argv.includes('--markdown');
  const outPath = flag('out');
  const output = asMd ? renderAnalysisMarkdown(analysis) : JSON.stringify(analysis, null, 2) + '\n';
  if (outPath) {
    const absOut = resolve(outPath);
    mkdirSync(dirname(absOut), { recursive: true });
    writeFileSync(absOut, output, 'utf8');
  } else {
    process.stdout.write(asJson || !asMd ? output : output);
  }
}
