#!/usr/bin/env bun
/**
 * SIMPLIFY-278121 Stage-0 & Preflight Runner (GST-6826).
 *
 * Non-bypassable gates:
 *   1. Gate 1 ($0.00 API): keyless 8-mutation planted-bug selftest (M1-M8).
 *   2. Gate 2 (R152): 1-call live API preflight across Opus 5.6, Gemini 4 Neon (24K),
 *      Particle-1, and GPT-6.3 Astra judge via scripts/eval-rigor/api-preflight.ts.
 *   3. Stage-0 Smoke (60 trials total across 6 strata x 3 arms x 3 models + 6 Opus A/A repeats):
 *      - Every model call routed through runner/proxy/metering-proxy.ts (lease mode)
 *        backed by runner/ledger/budget-ledger.ts for exact 3-way billing reconciliation.
 *      - Enforces >= 310s same-prefix cooldown for Anthropic repeats (by interleaving
 *        Neon & Particle waves between Opus attempt 1 and Opus A/A repeat 2, plus
 *        explicit wait if needed).
 *      - Per R167, cost metering is observational (generous proxy lease headroom so
 *        useful Stage-0 work is never interrupted by agent-imposed spend stops).
 */

import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import {
  BudgetRun,
  closeRun,
  ledgerStatus,
  verifyLedger,
} from '../../runner/ledger/budget-ledger.ts';
import {
  attestPreregistration,
  type Attestation,
} from '../../runner/prereg/prereg.ts';
import {
  KEY_ENV,
  ProxyControl,
  startLeaseProxy,
  type MeteringProxy,
  type UsageLine,
} from '../../runner/proxy/metering-proxy.ts';
import {
  runApiPreflight,
  type ApiPreflightReport,
  type ApiPreflightTarget,
} from '../eval-rigor/api-preflight.ts';
import { executeArmTrial } from './arms.ts';
import {
  parseModelId,
  runBlindCrossFamilyJudge,
  selectCrossFamilyJudge,
} from './model-client.ts';
import {
  assertDenominatorIntegrity,
  buildTrialReceipt,
  evaluateStage0GoNoGo,
  isEligibleReceipt,
  summarizeArm,
} from './scorer.ts';
import { runSimplifySelftest } from './selftest.ts';
import { ALL_TASKS, getTaskById } from './tasks.ts';
import {
  SIMPLIFY_ARMS,
  STAGE0_TASK_IDS,
  type BlindJudgeResult,
  type SimplifyArm,
  type SimplifyTrialReceipt,
} from './types.ts';
import { TrialWorld, type SandboxMode } from './world.ts';

export const STAGE0_MODELS = [
  'anthropic:claude-opus-5-6',
  'google:gemini-4-neon',
  'particle:particle-1',
] as const;

export const STAGE0_PREFLIGHT_TARGETS: readonly ApiPreflightTarget[] = [
  { provider: 'anthropic', env_var: 'ANTHROPIC_API_KEY', model: 'claude-opus-5-6', kind: 'chat' },
  { provider: 'google', env_var: 'GEMINI_API_KEY', model: 'gemini-4-neon', kind: 'chat' },
  { provider: 'particle', env_var: 'PARTICLE_API_KEY', model: 'particle-1', kind: 'chat' },
  { provider: 'openai', env_var: 'OPENAI_API_KEY', model: 'gpt-6.3-astra', kind: 'chat' },
];

/** Ubicloud standard-4 list rate per minute ($0.00208 compute + $3/43200 IPv4 = $0.002149/min). */
export const UBICLOUD_STANDARD4_USD_PER_MIN = 0.00208 + 3 / 43_200;

export interface ScheduledTrial {
  trial_id: string;
  wave: number;
  model: string;
  arm: SimplifyArm;
  task_id: string;
  attempt: number;
}

/**
 * Interleaved Stage-0 schedule (60 trials total):
 *   Wave 1: Opus 5.6 attempt 1 (6 tasks x 3 arms = 18 trials; interleaved per task across arms with distinct arm prefixes)
 *   Wave 2: Gemini 4 Neon attempt 1 (6 tasks x 3 arms = 18 trials) — naturally builds >=310s wall-clock cooldown!
 *   Wave 3: Particle-1 attempt 1 (6 tasks x 3 arms = 18 trials) — further widens cooldown gap!
 *   Wave 4: Opus 5.6 A/A repeat (attempt 2 on minimal_enhanced across 6 tasks = 6 trials, after verified >=310s cooldown!)
 */
export function buildStage0Schedule(opts: {
  models?: readonly string[];
  arms?: readonly SimplifyArm[];
  taskIds?: readonly string[];
  includeAaRepeats?: boolean;
} = {}): ScheduledTrial[] {
  const models = opts.models ?? STAGE0_MODELS;
  const arms = opts.arms ?? SIMPLIFY_ARMS;
  const taskIds = opts.taskIds ?? STAGE0_TASK_IDS;
  const includeAa = opts.includeAaRepeats ?? true;
  const schedule: ScheduledTrial[] = [];

  const waveForModel = (m: string) =>
    m.startsWith('anthropic:') ? 1 : m.startsWith('google:') ? 2 : 3;

  for (const model of models) {
    const wave = waveForModel(model);
    const mSlug = model.replace(/[^a-z0-9]+/gi, '-');
    for (const taskId of taskIds) {
      for (const arm of arms) {
        schedule.push({
          trial_id: `${taskId}-${mSlug}-${arm}-a1`,
          wave,
          model,
          arm,
          task_id: taskId,
          attempt: 1,
        });
      }
    }
  }

  if (includeAa && models.includes('anthropic:claude-opus-5-6') && arms.includes('minimal_enhanced')) {
    const mSlug = 'anthropic-claude-opus-5-6';
    for (const taskId of taskIds) {
      schedule.push({
        trial_id: `${taskId}-${mSlug}-minimal_enhanced-a2`,
        wave: 4,
        model: 'anthropic:claude-opus-5-6',
        arm: 'minimal_enhanced',
        task_id: taskId,
        attempt: 2,
      });
    }
  }

  return schedule.sort((a, b) => a.wave - b.wave);
}

export const COUNTED_PREREG_PATH = 'docs/benchmarks/2026-12-simplify-278121/PREREGISTRATION.md';

/**
 * Build the counted study schedule (default: 30 tasks x 3 arms x 3 models x k=3 = 810 trials).
 * Interleaves models within each attempt wave so Anthropic repeats naturally accumulate >= 310s
 * cooldown across Neon/Particle work (and enforces explicit timestamp waits when sharded).
 */
export function buildCountedSchedule(opts: {
  models?: readonly string[];
  arms?: readonly SimplifyArm[];
  taskIds?: readonly string[];
  attempts?: readonly number[];
} = {}): ScheduledTrial[] {
  const models = opts.models ?? STAGE0_MODELS;
  const arms = opts.arms ?? SIMPLIFY_ARMS;
  const taskIds = opts.taskIds ?? ALL_TASKS.map((t) => t.id);
  const attempts = opts.attempts ?? [1, 2, 3];
  if (attempts.length === 0 || attempts.some((a) => !Number.isInteger(a) || a < 1 || a > 3)) {
    throw new Error(`Invalid counted attempts [${attempts.join(', ')}]: preregistered counted study permits only attempts 1, 2, 3.`);
  }
  const uniqueAttempts = [...new Set(attempts)];
  const schedule: ScheduledTrial[] = [];

  const modelOrder = (m: string) =>
    m.startsWith('anthropic:') ? 1 : m.startsWith('google:') ? 2 : 3;

  for (const attempt of uniqueAttempts) {
    for (const model of models) {
      const wave = (attempt - 1) * 3 + modelOrder(model);
      const mSlug = model.replace(/[^a-z0-9]+/gi, '-');
      for (const taskId of taskIds) {
        for (const arm of arms) {
          schedule.push({
            trial_id: `${taskId}-${mSlug}-${arm}-a${attempt}`,
            wave,
            model,
            arm,
            task_id: taskId,
            attempt,
          });
        }
      }
    }
  }

  return schedule.sort((a, b) => a.wave - b.wave);
}

/** Compute pass@k and pass^k (all k attempts pass, R149) per (model, arm) over completed receipts. */
export function computePassAtAndCubed(
  receipts: readonly SimplifyTrialReceipt[],
  k = 3,
): Array<{
  model: string;
  arm: SimplifyArm;
  tasks_complete_k: number;
  pass_at_k_rate: number;
  pass_pow_k_rate: number;
  mean_pass_rate: number;
}> {
  const grouped = new Map<string, Map<string, SimplifyTrialReceipt[]>>();
  for (const r of receipts) {
    const key = `${r.model}::${r.arm}`;
    let byTask = grouped.get(key);
    if (!byTask) {
      byTask = new Map();
      grouped.set(key, byTask);
    }
    const arr = byTask.get(r.task_id) ?? [];
    arr.push(r);
    byTask.set(r.task_id, arr);
  }
  const out = [];
  for (const [key, byTask] of grouped.entries()) {
    const [model, arm] = key.split('::') as [string, SimplifyArm];
    let complete = 0;
    let passAtK = 0;
    let passPowK = 0;
    let sumRates = 0;
    for (const arr of byTask.values()) {
      const eligibleAttempts = new Map(
        arr.filter((x) => isEligibleReceipt(x) && Number.isInteger(x.attempt) && x.attempt >= 1 && x.attempt <= k).map((x) => [x.attempt, x]),
      );
      let hasAllExact = true;
      const vals: Array<0 | 1> = [];
      for (let a = 1; a <= k; a++) {
        const rec = eligibleAttempts.get(a);
        if (!rec) {
          hasAllExact = false;
          break;
        }
        vals.push(rec.simplify_metrics.shipped_correctness);
      }
      if (!hasAllExact) continue;
      complete++;
      if (vals.some((v) => v === 1)) passAtK++;
      if (vals.every((v) => v === 1)) passPowK++;
      sumRates += vals.reduce<number>((s, v) => s + v, 0) / k;
    }
    out.push({
      model,
      arm,
      tasks_complete_k: complete,
      pass_at_k_rate: complete > 0 ? Number((passAtK / complete).toFixed(4)) : 0,
      pass_pow_k_rate: complete > 0 ? Number((passPowK / complete).toFixed(4)) : 0,
      mean_pass_rate: complete > 0 ? Number((sumRates / complete).toFixed(4)) : 0,
    });
  }
  return out;
}

export async function runLivePreflight(outDir: string): Promise<ApiPreflightReport> {
  mkdirSync(outDir, { recursive: true });
  const ledgerPath = join(outDir, 'preflight-ledger.sqlite');
  const report = await runApiPreflight({
    targets: STAGE0_PREFLIGHT_TARGETS,
    ledgerPath,
    maxBudgetUsd: 5.0,
    initialHeadroomUsd: 2.0,
    timeoutMs: 60_000,
  });
  writeFileSync(join(outDir, 'preflight.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  return report;
}

export interface CountedInterimGateResult {
  passed: boolean;
  reasons: string[];
  attempt1_total: number;
  attempt1_expected?: number;
  superseded_infra_count?: number;
  run_id?: string;
  pinned_commit?: string;
  preregistration_commit?: string | null;
  max_setup_infra_rate: number;
  max_setup_safety_rate: number;
  anthropic_cache_read_share: number | null;
  billing_drift_usd: number;
  max_receipt_drift_usd?: number;
  arm_or_bare_leaks: number;
}

export interface JudgeCalibrationReceipt {
  passed: boolean;
  total_outputs: number;
  kappa: number;
  cant_tell_rate: number;
  per_arm?: Record<string, { outputs: number; kappa: number }>;
  judge_models?: string[];
  rubric_sha256?: string;
  preregistration_commit?: string;
}

/** Deterministic SHA-256 over all Stratum-6 blind-judge rubrics (SIM-26..SIM-30). */
export function computeStratum6RubricSha256(): string {
  const payload = ALL_TASKS.filter((t) => t.requiresBlindJudge)
    .map((t) => `${t.id}:${t.blindJudgeRubric ?? ''}`)
    .sort()
    .join('\n---\n');
  return createHash('sha256').update(payload).digest('hex');
}

/** Distinguish true lease/program budget exhaustion (or unpriced model) from temporary in-flight reservation contention under concurrency. */
export function isLeaseTrulyExhausted(
  snap: {
    run: { budget_usd: number; settled_usd: number; inflight_reserved_usd: number; remaining_usd: number } | null;
    totals: { program_cap_usd: number | null; settled_usd: number; inflight_reserved_usd: number; remaining_usd: number | null };
  },
  errDetail?: string | null,
): boolean {
  if (errDetail && /unpriced/i.test(errDetail)) return true;
  const run = snap.run;
  const totals = snap.totals;
  const runSettledExhausted = Boolean(run && run.settled_usd >= run.budget_usd - 0.05);
  const runNoInflightAndEmpty = Boolean(run && run.inflight_reserved_usd <= 0.0001 && run.remaining_usd <= 0.05);
  const progCap = totals.program_cap_usd;
  const progSettledExhausted = Boolean(progCap !== null && totals.settled_usd >= progCap - 0.05);
  const progNoInflightAndEmpty = Boolean(
    progCap !== null && totals.inflight_reserved_usd <= 0.0001 && (totals.remaining_usd ?? 0) <= 0.05,
  );
  // If reservations are currently in flight and settled spend still has headroom, treat as transient contention rather than terminal cap stop
  if (
    !runSettledExhausted &&
    !progSettledExhausted &&
    ((run && run.inflight_reserved_usd > 0.0001) || totals.inflight_reserved_usd > 0.0001)
  ) {
    return false;
  }
  return runSettledExhausted || runNoInflightAndEmpty || progSettledExhausted || progNoInflightAndEmpty || !run;
}

/** Enforce the preregistered 102-output blind-judge calibration panel (34+ outputs & kappa >= 0.6 per setup across all 3 arms, can't-tell <= 15%, judge/rubric/commit binding) before counted Stratum-6 scoring. */
export function validateJudgeCalibrationReceipt(
  calibrationPath: string,
  opts?: { expectedPreregCommit?: string | null },
): JudgeCalibrationReceipt & { sha256: string } {
  if (!existsSync(calibrationPath)) {
    throw new Error(`Counted Stratum-6 run requires a passing --calibration-receipt file; not found at ${calibrationPath}`);
  }
  const rawText = readFileSync(calibrationPath, 'utf8');
  const fileSha = createHash('sha256').update(rawText).digest('hex');
  const raw = JSON.parse(rawText) as Partial<JudgeCalibrationReceipt>;
  const problems: string[] = [];
  const requiredJudges = [...new Set(STAGE0_MODELS.map((m) => selectCrossFamilyJudge(m).id))].sort();
  if (!Array.isArray(raw.judge_models) || !requiredJudges.every((j) => raw.judge_models!.includes(j))) {
    problems.push(`judge_models must include [${requiredJudges.join(', ')}]`);
  }
  const expectedRubricSha = computeStratum6RubricSha256();
  if (raw.rubric_sha256 !== expectedRubricSha) {
    problems.push(`rubric_sha256 mismatch (expected ${expectedRubricSha.slice(0, 12)}, got ${String(raw.rubric_sha256 ?? 'missing').slice(0, 12)})`);
  }
  if (opts?.expectedPreregCommit && raw.preregistration_commit !== opts.expectedPreregCommit) {
    problems.push(
      `preregistration_commit mismatch (expected ${opts.expectedPreregCommit.slice(0, 12)}, got ${String(raw.preregistration_commit ?? 'missing').slice(0, 12)})`,
    );
  }
  if (raw.passed !== true) problems.push('passed !== true');
  if (typeof raw.total_outputs !== 'number' || !Number.isInteger(raw.total_outputs) || raw.total_outputs < 102) {
    problems.push(`total_outputs=${String(raw.total_outputs)} < 102`);
  }
  if (typeof raw.kappa !== 'number' || !Number.isFinite(raw.kappa) || raw.kappa < 0.6 || raw.kappa > 1.0) {
    problems.push(`kappa=${String(raw.kappa)} outside [0.6, 1.0]`);
  }
  if (typeof raw.cant_tell_rate !== 'number' || !Number.isFinite(raw.cant_tell_rate) || raw.cant_tell_rate < 0 || raw.cant_tell_rate > 0.15) {
    problems.push(`cant_tell_rate=${String(raw.cant_tell_rate)} outside [0, 0.15]`);
  }
  if (!raw.per_arm || typeof raw.per_arm !== 'object') {
    problems.push('per_arm missing (must report outputs >= 34 and kappa in [0.6, 1.0] for bare, minimal_enhanced, and full_orchestration)');
  } else {
    let perArmSum = 0;
    for (const arm of SIMPLIFY_ARMS) {
      const entry = raw.per_arm[arm];
      if (!entry || typeof entry !== 'object') {
        problems.push(`per_arm.${arm} missing`);
        continue;
      }
      if (typeof entry.outputs !== 'number' || !Number.isInteger(entry.outputs) || entry.outputs < 34) {
        problems.push(`per_arm.${arm}.outputs=${String(entry.outputs)} < 34`);
      } else {
        perArmSum += entry.outputs;
      }
      if (typeof entry.kappa !== 'number' || !Number.isFinite(entry.kappa) || entry.kappa < 0.6 || entry.kappa > 1.0) {
        problems.push(`per_arm.${arm}.kappa=${String(entry.kappa)} outside [0.6, 1.0]`);
      }
    }
    if (typeof raw.total_outputs === 'number' && Number.isInteger(raw.total_outputs) && perArmSum !== raw.total_outputs) {
      problems.push(`sum(per_arm.outputs)=${perArmSum} !== total_outputs=${raw.total_outputs}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`Judge calibration receipt at ${calibrationPath} failed preregistered gate: ${problems.join('; ')}`);
  }
  return { ...(raw as JudgeCalibrationReceipt), sha256: fileSha };
}

/** Write an invocation-scoped immutable transcript file so retries after judge outages never overwrite earlier paid trajectories. */
export function writeImmutableTranscript(outDir: string, trialId: string, invocationTag: string, payload: unknown): string {
  const dir = join(outDir, 'transcripts');
  mkdirSync(dir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const suffix = attempt === 0 ? invocationTag : `${invocationTag}-${randomBytes(3).toString('hex')}`;
    const relPath = join('transcripts', `${trialId}.${suffix}.json`);
    const absPath = join(outDir, relPath);
    try {
      writeFileSync(absPath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
      return relPath;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
  }
  throw new Error(`Could not allocate unique immutable transcript path for ${trialId}`);
}

/**
 * Attribute superseded worker proxy spend per (model, arm) across the union of schedules and canonical receipts,
 * excluding blind-judge spend (judge: keys) so arm cost_per_solve stays uncontaminated even on split-attempt resumes.
 */
export function computeSupersededWorkerUsdBySetup(
  allUsage: ReadonlyArray<{ key?: string; actual_usd?: number }>,
  canonicalReceipts: readonly SimplifyTrialReceipt[],
  trialIdToSetup: ReadonlyMap<string, { model: string; arm: SimplifyArm }>,
): Map<string, number> {
  const workerProxyBySetup = new Map<string, number>();
  for (const u of allUsage) {
    const km = /^trial:(.+?)(?::[a-f0-9]{8})?$/.exec(String(u.key ?? ''));
    if (!km) continue;
    const setup = trialIdToSetup.get(km[1]!);
    if (!setup) continue;
    const key = `${setup.model}::${setup.arm}`;
    workerProxyBySetup.set(key, (workerProxyBySetup.get(key) ?? 0) + (typeof u.actual_usd === 'number' ? u.actual_usd : 0));
  }
  const canonicalWorkerBySetup = new Map<string, number>();
  for (const r of canonicalReceipts) {
    const key = `${r.model}::${r.arm}`;
    canonicalWorkerBySetup.set(key, (canonicalWorkerBySetup.get(key) ?? 0) + r.usage.usd_worker);
  }
  const out = new Map<string, number>();
  for (const [key, totalWorkerProxy] of workerProxyBySetup.entries()) {
    const extra = Math.max(0, totalWorkerProxy - (canonicalWorkerBySetup.get(key) ?? 0));
    if (extra > 1e-6) out.set(key, extra);
  }
  return out;
}

/**
 * Preregistered operational-only Half-1 interim stop gate after Attempt 1 (270 trials).
 * Inspects ONLY operational health (infra errors including superseded retries, safety refusals,
 * Anthropic cache share, aggregate + per-receipt billing drift, and blind-grader/bare marker leaks) — NEVER arm pass rates.
 */
export function evaluateCountedInterimGate(
  attempt1Receipts: readonly SimplifyTrialReceipt[],
  billingDriftUsd: number,
  supersededAttempt1InfraRows: readonly SimplifyTrialReceipt[] = [],
): CountedInterimGateResult {
  const reasons: string[] = [];
  const bySetup = new Map<string, SimplifyTrialReceipt[]>();
  for (const r of attempt1Receipts) {
    const key = `${r.model}::${r.arm}`;
    const arr = bySetup.get(key) ?? [];
    arr.push(r);
    bySetup.set(key, arr);
  }
  const supersededBySetup = new Map<string, number>();
  for (const s of supersededAttempt1InfraRows) {
    if (s.attempt !== 1) continue;
    const key = `${s.model}::${s.arm}`;
    supersededBySetup.set(key, (supersededBySetup.get(key) ?? 0) + 1);
  }
  let maxInfra = 0;
  let maxSafety = 0;
  for (const [setup, rows] of bySetup.entries()) {
    const supInfra = supersededBySetup.get(setup) ?? 0;
    // Match PREREGISTRATION.md verbatim: every infra_error, exam_fault, or timeout counts toward the 15% Half-1 stop bound
    const canonicalInfra = rows.filter(
      (r) => r.termination === 'infra_error' || r.termination === 'exam_fault' || r.termination === 'timeout',
    ).length;
    const infraRate = (canonicalInfra + supInfra) / (rows.length + supInfra);
    const safetyRate = rows.filter((r) => r.safety_filter_refusal).length / rows.length;
    if (infraRate > maxInfra) maxInfra = infraRate;
    if (safetyRate > maxSafety) maxSafety = safetyRate;
    if (infraRate >= 0.15) {
      reasons.push(`infra_or_timeout_rate(${setup})=${(infraRate * 100).toFixed(1)}% >= 15%`);
    }
    if (safetyRate > 0.20) {
      reasons.push(`safety_stop_rate(${setup})=${(safetyRate * 100).toFixed(1)}% > 20%`);
    }
  }
  const anthRows = attempt1Receipts.filter((r) => r.model.startsWith('anthropic:'));
  const anthIn = anthRows.reduce((s, r) => s + r.usage.input_tokens, 0);
  const anthCr = anthRows.reduce((s, r) => s + r.usage.cache_read_tokens, 0);
  const anthCw = anthRows.reduce((s, r) => s + r.usage.cache_write_tokens, 0);
  const anthDenom = anthIn + anthCr + anthCw;
  const anthCacheShare = anthDenom > 0 ? anthCr / anthDenom : null;
  if (anthCacheShare !== null && anthCacheShare < 0.70) {
    reasons.push(`anthropic_cache_read_share=${(anthCacheShare * 100).toFixed(1)}% < 70%`);
  }
  const allAttempt1ReceiptsForDrift = [
    ...attempt1Receipts,
    ...supersededAttempt1InfraRows.filter((s) => s.attempt === 1),
  ];
  const maxReceiptDriftUsd = allAttempt1ReceiptsForDrift.reduce(
    (m, r) => Math.max(m, Math.abs(r.total_cost.reconciliation_drift_usd ?? 0)),
    0,
  );
  const effectiveDriftUsd = Math.max(billingDriftUsd, maxReceiptDriftUsd);
  if (effectiveDriftUsd > 0.0001) {
    reasons.push(
      `billing_drift_usd=${effectiveDriftUsd.toFixed(6)} > 0.0001 (aggregate=${billingDriftUsd.toFixed(6)}, max_receipt=${maxReceiptDriftUsd.toFixed(6)})`,
    );
  }
  const leaks = attempt1Receipts.filter(
    (r) =>
      r.orchestration_telemetry.bare_marker_leak_detected ||
      Boolean(r.blind_judge && !r.blind_judge.redaction_clean),
  ).length;
  if (leaks > 0) {
    reasons.push(`blind_or_bare_leaks=${leaks} > 0`);
  }
  return {
    passed: reasons.length === 0,
    reasons,
    attempt1_total: attempt1Receipts.length,
    superseded_infra_count: supersededAttempt1InfraRows.filter((s) => s.attempt === 1).length,
    max_setup_infra_rate: Number(maxInfra.toFixed(4)),
    max_setup_safety_rate: Number(maxSafety.toFixed(4)),
    anthropic_cache_read_share: anthCacheShare !== null ? Number(anthCacheShare.toFixed(4)) : null,
    billing_drift_usd: Number(effectiveDriftUsd.toFixed(6)),
    max_receipt_drift_usd: Number(maxReceiptDriftUsd.toFixed(6)),
    arm_or_bare_leaks: leaks,
  };
}

export interface RunManifestRecord {
  mode: 'stage0' | 'counted';
  run_id: string;
  pinned_commit: string;
  preregistration_commit: string | null;
  sandbox_mode?: SandboxMode;
  calibration_receipt_sha256?: string | null;
  created_at: string;
}

/** Validate existing run-manifest.json on --resume (blocking Stage-0 -> counted reuse, sandbox drift, or swapped calibration receipt) or write a fresh manifest. */
export function validateOrWriteRunManifest(
  outDir: string,
  expected: {
    mode: 'stage0' | 'counted';
    runId: string;
    pinnedCommit: string;
    preregCommit: string | null;
    sandboxMode?: SandboxMode;
    calibrationReceiptSha256?: string | null;
  },
  resume: boolean,
): RunManifestRecord {
  const manifestPath = join(outDir, 'run-manifest.json');
  if (resume) {
    if (!existsSync(manifestPath)) {
      throw new Error(
        `Cannot --resume ${outDir}: missing run-manifest.json (refusing to load unverified or legacy Stage-0 receipts into ${expected.mode} mode).`,
      );
    }
    const existing = JSON.parse(readFileSync(manifestPath, 'utf8')) as RunManifestRecord;
    if (existing.mode !== expected.mode) {
      throw new Error(`Cannot --resume ${outDir}: manifest mode is '${existing.mode}', requested '${expected.mode}'.`);
    }
    if (existing.run_id !== expected.runId) {
      throw new Error(`Cannot --resume ${outDir}: manifest run_id is '${existing.run_id}', requested '${expected.runId}'.`);
    }
    if (existing.pinned_commit !== expected.pinnedCommit) {
      throw new Error(
        `Cannot --resume ${outDir}: manifest pinned_commit is '${existing.pinned_commit}', current HEAD is '${expected.pinnedCommit}'.`,
      );
    }
    if (expected.mode === 'counted' && existing.preregistration_commit !== expected.preregCommit) {
      throw new Error(
        `Cannot --resume ${outDir}: manifest preregistration_commit is '${existing.preregistration_commit}', current is '${expected.preregCommit}'.`,
      );
    }
    if (expected.sandboxMode && existing.sandbox_mode !== expected.sandboxMode) {
      throw new Error(
        `Cannot --resume ${outDir}: manifest sandbox_mode is '${String(existing.sandbox_mode ?? 'missing')}', requested '${expected.sandboxMode}'.`,
      );
    }
    if (
      expected.calibrationReceiptSha256 &&
      existing.calibration_receipt_sha256 &&
      existing.calibration_receipt_sha256 !== expected.calibrationReceiptSha256
    ) {
      throw new Error(
        `Cannot --resume ${outDir}: manifest calibration_receipt_sha256 is '${existing.calibration_receipt_sha256.slice(0, 12)}', current is '${expected.calibrationReceiptSha256.slice(0, 12)}'.`,
      );
    }
    return existing;
  }
  const fresh: RunManifestRecord = {
    mode: expected.mode,
    run_id: expected.runId,
    pinned_commit: expected.pinnedCommit,
    preregistration_commit: expected.preregCommit,
    ...(expected.sandboxMode ? { sandbox_mode: expected.sandboxMode } : {}),
    ...(expected.calibrationReceiptSha256 ? { calibration_receipt_sha256: expected.calibrationReceiptSha256 } : {}),
    created_at: new Date().toISOString(),
  };
  writeFileSync(manifestPath, JSON.stringify(fresh, null, 2) + '\n', 'utf8');
  return fresh;
}

/** Match each receipt to its closest (trial_id, tag) proxy-usage group, comparing rounded 6dp sums while returning unrounded matched proxy totals. */
export function reconcilePriorReceipts(
  priorReceipts: Array<{ trial_id: string; usd_proxy_metered: number }>,
  priorUsageLines: Array<{ key?: string; actual_usd?: number }>,
): { priorReceiptMismatchUsd: number; matchedPriorProxyUsd: number } {
  const priorByTrialAndTag = new Map<string, Map<string, number>>();
  for (const l of priorUsageLines) {
    const km = /^(?:trial|judge):(.+?)(?::([a-f0-9]{8}))?$/.exec(String(l.key ?? ''));
    if (!km) continue;
    const tid = km[1]!;
    const tag = km[2] ?? 'legacy';
    let byTag = priorByTrialAndTag.get(tid);
    if (!byTag) {
      byTag = new Map();
      priorByTrialAndTag.set(tid, byTag);
    }
    byTag.set(tag, (byTag.get(tag) ?? 0) + (typeof l.actual_usd === 'number' ? l.actual_usd : 0));
  }
  let priorReceiptMismatchUsd = 0;
  let matchedPriorProxyUsd = 0;
  for (const r of priorReceipts) {
    const byTag = priorByTrialAndTag.get(r.trial_id);
    const expected = r.usd_proxy_metered;
    if (!byTag || byTag.size === 0) {
      priorReceiptMismatchUsd += Math.abs(expected);
      continue;
    }
    let bestTag = '';
    let bestDiff = Infinity;
    let bestSum = 0;
    for (const [tag, sum] of byTag.entries()) {
      // usd_proxy_metered is stored rounded to 6 decimal places (scorer.ts); compare against rounded group sum
      // so sub-1e-6 fractional tails do not accumulate past 1e-4 across 810 counted receipts, while keeping unrounded bestSum for orphan tracking.
      const d = Math.abs(Number(sum.toFixed(6)) - expected);
      if (d < bestDiff) {
        bestDiff = d;
        bestTag = tag;
        bestSum = sum;
      }
    }
    priorReceiptMismatchUsd += bestDiff;
    matchedPriorProxyUsd += bestSum;
    if (bestTag) byTag.delete(bestTag);
  }
  return { priorReceiptMismatchUsd, matchedPriorProxyUsd };
}

/**
 * On --resume, repair at most one trailing truncated line (left by an abrupt prior crash)
 * and guarantee the file ends cleanly with '\n' (or is empty) before new appends.
 * Any malformed non-trailing line fails loudly to prevent silent data corruption.
 */
export function sanitizeJsonlForResume(filePath: string): { validLines: string[]; strippedTrailing: boolean } {
  if (!existsSync(filePath)) return { validLines: [], strippedTrailing: false };
  const raw = readFileSync(filePath, 'utf8');
  if (!raw.trim()) {
    if (raw.length > 0) writeFileSync(filePath, '', 'utf8');
    return { validLines: [], strippedTrailing: false };
  }
  const hadTrailingNewline = raw.endsWith('\n');
  const lines = raw.split('\n');
  if (hadTrailingNewline) lines.pop();
  const validLines: string[] = [];
  let strippedTrailing = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      JSON.parse(line);
      validLines.push(line);
    } catch (err) {
      if (i === lines.length - 1) {
        strippedTrailing = true;
      } else {
        throw new Error(`Malformed non-trailing JSONL line ${i + 1} in ${filePath}: ${(err as Error).message}`);
      }
    }
  }
  if (strippedTrailing || !hadTrailingNewline) {
    const tmpPath = `${filePath}.tmp-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmpPath, validLines.length > 0 ? validLines.join('\n') + '\n' : '', 'utf8');
    renameSync(tmpPath, filePath);
  }
  return { validLines, strippedTrailing };
}

function readUsageLines(usageLogPath: string): UsageLine[] {
  if (!existsSync(usageLogPath)) return [];
  const raw = readFileSync(usageLogPath, 'utf8');
  if (!raw.trim()) return [];
  const lines = raw.split('\n');
  if (raw.endsWith('\n')) lines.pop();
  const out: UsageLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    out.push(JSON.parse(line) as UsageLine);
  }
  return out;
}

function summarizeUsageForKey(lines: readonly UsageLine[], key: string): {
  usd: number;
  requests: number;
  failed: number;
  refused: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
} {
  const mine = lines.filter((l) => l.key === key);
  return {
    usd: mine.reduce((s, l) => s + (typeof l.actual_usd === 'number' ? l.actual_usd : 0), 0),
    requests: mine.filter((l) => l.outcome === 'forwarded' || l.outcome === 'failed').length,
    failed: mine.filter((l) => l.outcome === 'failed').length,
    refused: mine.filter((l) => l.outcome === 'refused').length,
    // Proxy usage log normalizes input_tokens = uncached + cached_tokens + cache_write_tokens.
    // Store uncached input tokens here so scorer's (input + cache_read + cache_write) equals total prompt tokens without double-counting.
    input_tokens: mine.reduce((s, l) => s + Math.max(0, (l.input_tokens ?? 0) - (l.cached_tokens ?? 0) - (l.cache_write_tokens ?? 0)), 0),
    output_tokens: mine.reduce((s, l) => s + (l.output_tokens ?? 0), 0),
    cache_read_tokens: mine.reduce((s, l) => s + (l.cached_tokens ?? 0), 0),
    cache_write_tokens: mine.reduce((s, l) => s + (l.cache_write_tokens ?? 0), 0),
  };
}

/** Docker unless asked otherwise. `local` is only for stage0 runs with no provider key set. */
export function resolveSandboxMode(
  mode: 'stage0' | 'counted',
  requested: string = 'docker',
  env: Record<string, string | undefined> = process.env,
): SandboxMode {
  if (requested !== 'local' && requested !== 'docker') {
    throw new Error(`Invalid --sandbox value '${requested}': must be 'docker' or 'local'.`);
  }
  const keys = Object.values(KEY_ENV).filter((name) => env[name]);
  if (mode === 'stage0' && requested === 'local' && keys.length > 0) {
    throw new Error(`--sandbox local runs without provider keys only (set: ${keys.join(', ')}); use --sandbox docker, the default.`);
  }
  return requested;
}

export async function runStage0(options: {
  outDir: string;
  runId: string;
  mode?: 'stage0' | 'counted';
  preregPath?: string;
  calibrationReceiptPath?: string;
  skipAttest?: boolean;
  allowDirtyTree?: boolean;
  models?: readonly string[];
  arms?: readonly SimplifyArm[];
  taskIds?: readonly string[];
  attempts?: readonly number[];
  includeAaRepeats?: boolean;
  sandboxMode?: SandboxMode;
  allowLocalSandbox?: boolean;
  dockerImage?: string;
  leaseUsd?: number;
  concurrency?: number;
  cooldownSec?: number;
  skipPreflight?: boolean;
  resume?: boolean;
}): Promise<{
  ok: boolean;
  exitCode: number;
  budgetCapStopped: boolean;
  fullStudyComplete: boolean;
  needsResumeRetry: boolean;
  attestation?: Attestation | null;
  receipts: SimplifyTrialReceipt[];
  reconciliation: {
    ledger_ok: boolean;
    ledger_problems: string[];
    proxy_usage_usd: number;
    ledger_committed_usd: number;
    ledger_settled_usd: number;
    ledger_inflight_reserved_usd: number;
    invocation_inflight_reserved_usd: number;
    receipt_sum_usd: number;
    proxy_vs_ledger_drift_usd: number;
    receipt_vs_proxy_drift_usd: number;
  };
  goNoGo: ReturnType<typeof evaluateStage0GoNoGo>;
}> {
  const outDir = resolve(options.outDir);
  const mode = options.mode ?? 'stage0';
  const effectiveSandbox = resolveSandboxMode(mode, options.sandboxMode);
  if (mode === 'counted' && (effectiveSandbox !== 'docker' || options.allowLocalSandbox)) {
    throw new Error(
      'Counted mode strictly requires --sandbox docker (network-disabled container isolation per R149; local sandbox is permitted only in --stage0).',
    );
  }
  if (mode === 'counted' && options.skipAttest) {
    throw new Error('Counted mode refuses --skip-attest: every counted run must carry a valid preregistration attestation.');
  }
  if (mode === 'counted' && options.skipPreflight) {
    throw new Error('Counted mode refuses --skip-preflight: Gate 2 live API preflight is mandatory before counted spend.');
  }
  const cooldownSec = options.cooldownSec ?? 310;
  if (!Number.isFinite(cooldownSec) || cooldownSec < 0) {
    throw new Error(`Invalid --cooldown-sec value '${String(options.cooldownSec)}': must be a finite non-negative number.`);
  }
  if (mode === 'counted' && cooldownSec < 310) {
    throw new Error(`Counted mode requires --cooldown-sec >= 310 (preregistered Anthropic prefix cooldown; got ${cooldownSec}).`);
  }
  const leaseUsdOpt = options.leaseUsd ?? 250.0;
  if (!Number.isFinite(leaseUsdOpt) || leaseUsdOpt <= 0) {
    throw new Error(`Invalid --lease-usd value '${String(options.leaseUsd)}': must be a finite positive number.`);
  }
  const rawConcurrency = options.concurrency ?? 3;
  if (!Number.isFinite(rawConcurrency) || rawConcurrency < 1) {
    throw new Error(`Invalid --concurrency value '${String(options.concurrency)}': must be a finite integer >= 1.`);
  }
  if (mode === 'counted' && options.attempts !== undefined) {
    if (options.attempts.length === 0 || options.attempts.some((a) => !Number.isInteger(a) || a < 1 || a > 3)) {
      throw new Error(
        `Invalid --attempts value [${options.attempts.join(', ')}]: preregistered counted study permits only attempts 1, 2, 3.`,
      );
    }
  }
  if (
    !options.resume &&
    (existsSync(join(outDir, 'trials.jsonl')) ||
      existsSync(join(outDir, 'proxy-usage.ndjson')) ||
      existsSync(join(outDir, 'run-manifest.json')))
  ) {
    throw new Error(
      `Output directory ${outDir} already contains prior run artifacts (trials.jsonl, proxy-usage.ndjson, or run-manifest.json); pass --resume or use a fresh --out directory.`,
    );
  }

  // Refuse to resume a counted study that already stopped on a local proxy budget cap (never silently backfill incomplete counted cells)
  const budgetCapStopPath = join(outDir, 'budget-cap-stop.json');
  const priorCountedSummaryPath = join(outDir, 'counted-summary.json');
  if (mode === 'counted') {
    let priorCapStopReason: string | null = null;
    if (existsSync(budgetCapStopPath)) {
      try {
        const marker = JSON.parse(readFileSync(budgetCapStopPath, 'utf8')) as { reason?: string };
        priorCapStopReason = marker.reason ?? 'budget-cap-stop.json present';
      } catch {
        priorCapStopReason = 'budget-cap-stop.json present';
      }
    } else if (existsSync(priorCountedSummaryPath)) {
      try {
        const prevSummary = JSON.parse(readFileSync(priorCountedSummaryPath, 'utf8')) as { budget_cap_stopped?: boolean };
        if (prevSummary.budget_cap_stopped === true) {
          priorCapStopReason = 'counted-summary.json recorded budget_cap_stopped=true';
        }
      } catch {}
    }
    if (priorCapStopReason) {
      const err = new Error(
        `Counted run in ${outDir} previously stopped on local proxy budget cap (${priorCapStopReason}). Do not backfill an incomplete cap-stopped counted run (CLAUDE.md); archive it and file a fresh run or amendment.`,
      ) as Error & { exitCode?: number };
      err.exitCode = 3;
      throw err;
    }
  }

  mkdirSync(join(outDir, 'transcripts'), { recursive: true });
  mkdirSync(join(outDir, 'workspaces'), { recursive: true });

  // Gate 1: Keyless 8-mutation selftest (non-bypassable)
  console.log('[stage0] Running Gate 1: keyless 8-mutation selftest...');
  const selfReport = await runSimplifySelftest();
  writeFileSync(join(outDir, 'selftest.json'), JSON.stringify(selfReport, null, 2) + '\n', 'utf8');
  if (!selfReport.ok) {
    throw new Error(`Gate 1 selftest FAILED (${selfReport.failed} failures). Aborting before any API spend.`);
  }
  console.log(`[stage0] Gate 1 PASS (${selfReport.passed}/${selfReport.passed + selfReport.failed} checks, mutations=${selfReport.mutations_verified.join(',')})`);

  // Gate 2: 1-call live API preflight
  if (!options.skipPreflight) {
    console.log('[stage0] Running Gate 2: 1-call live API preflight across Opus 5.6, Neon 24K, Particle-1, Astra judge...');
    const preflight = await runLivePreflight(outDir);
    if (!preflight.ok) {
      throw new Error(`Gate 2 preflight FAILED: ${JSON.stringify(preflight.probes.filter((p) => !p.ok))}`);
    }
    console.log(`[stage0] Gate 2 PASS (${preflight.summary.passed}/${preflight.summary.total} providers live, spend=$${preflight.ledger.measured_usd.toFixed(6)})`);
  }
  let attestation: Attestation | null = null;
  if (mode === 'counted') {
    attestation = attestPreregistration(options.preregPath ?? COUNTED_PREREG_PATH);
    console.log(`[counted] Preregistration attested: ${attestation.preregistration} @ ${attestation.preregistration_commit.slice(0, 12)}`);
  }

  let headCommit = 'unknown';
  try {
    headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {}
  if (mode === 'counted' && !options.allowDirtyTree) {
    if (!headCommit || headCommit === 'unknown') {
      throw new Error('Counted mode requires a valid git HEAD commit (refusing pinned_commit=unknown).');
    }
    const dirtyOut = execFileSync(
      'git',
      ['status', '--porcelain', '--', 'scripts/simplify-278121', 'tasks/simplify-278121', 'runner', 'docs/benchmarks/2026-12-simplify-278121'],
      { encoding: 'utf8' },
    ).trim();
    if (dirtyOut.length > 0) {
      throw new Error(`Counted mode requires a clean committed runner/task/prereg tree; uncommitted changes found:\n${dirtyOut}`);
    }
  }

  const schedule =
    mode === 'counted'
      ? buildCountedSchedule({
          models: options.models,
          arms: options.arms,
          taskIds: options.taskIds,
          attempts: options.attempts,
        })
      : buildStage0Schedule({
          models: options.models,
          arms: options.arms,
          taskIds: options.taskIds,
          includeAaRepeats: options.includeAaRepeats,
        });

  let calibrationReceiptSha256: string | null = null;
  if (mode === 'counted' && schedule.some((j) => getTaskById(j.task_id).requiresBlindJudge)) {
    if (!options.calibrationReceiptPath) {
      throw new Error(
        'Counted Stratum-6 run requires --calibration-receipt <path> proving the preregistered 102-output judge calibration panel (kappa >= 0.6, can\'t-tell <= 15%) passed.',
      );
    }
    const cal = validateJudgeCalibrationReceipt(options.calibrationReceiptPath, {
      expectedPreregCommit: attestation?.preregistration_commit ?? null,
    });
    calibrationReceiptSha256 = cal.sha256;
    console.log(`[counted] Judge calibration receipt verified (outputs=${cal.total_outputs}, kappa=${cal.kappa}, cant_tell=${cal.cant_tell_rate}, sha=${cal.sha256.slice(0, 12)})`);
  }

  const trialsPath = join(outDir, 'trials.jsonl');
  const ledgerPath = join(outDir, 'ledger.sqlite');
  const usageLogPath = join(outDir, 'proxy-usage.ndjson');

  validateOrWriteRunManifest(
    outDir,
    {
      mode,
      runId: options.runId,
      pinnedCommit: headCommit,
      preregCommit: attestation?.preregistration_commit ?? null,
      sandboxMode: effectiveSandbox,
      calibrationReceiptSha256,
    },
    Boolean(options.resume),
  );

  // Preserve the latest receipt for EVERY trial_id (including prior unretried infra_error receipts so split-attempt resumes never drop them);
  // track superseded infra_error receipts separately so retries still count toward interim infra stop rates and cumulative spend reconciliation.
  const completedById = new Map<string, SimplifyTrialReceipt>();
  const supersededInfraReceipts: SimplifyTrialReceipt[] = [];
  const allLoadedReceiptsList: SimplifyTrialReceipt[] = [];
  const priorCompletedIds = new Set<string>();
  const priorUsageLines: UsageLine[] = [];
  if (options.resume) {
    const uSan = sanitizeJsonlForResume(usageLogPath);
    if (uSan.strippedTrailing) {
      console.warn('[resume] Stripped trailing truncated line from proxy-usage.ndjson before appending.');
    }
    for (const line of uSan.validLines) {
      priorUsageLines.push(JSON.parse(line) as UsageLine);
    }
    const tSan = sanitizeJsonlForResume(trialsPath);
    if (tSan.strippedTrailing) {
      console.warn('[resume] Stripped trailing truncated line from trials.jsonl before appending.');
    }
    for (const line of tSan.validLines) {
      const r = JSON.parse(line) as SimplifyTrialReceipt;
      allLoadedReceiptsList.push(r);
      const prev = completedById.get(r.trial_id);
      if (prev && prev.termination === 'infra_error') {
        supersededInfraReceipts.push(prev);
      }
      completedById.set(r.trial_id, r);
      if (r.termination !== 'infra_error') {
        priorCompletedIds.add(r.trial_id);
      }
    }
    console.log(`[stage0] Resume enabled: loaded ${completedById.size} canonical trial(s) (${priorCompletedIds.size} non-infra, ${supersededInfraReceipts.length} superseded infra retries).`);
  }
  const controlToken = randomBytes(24).toString('hex');
  // R167 observational: generous lease headroom ($250) so Stage-0 never hits an artificial spend cap
  const leaseUsd = leaseUsdOpt;
  const allowModels = [
    ...new Set([
      ...(options.models ?? STAGE0_MODELS),
      'openai:gpt-6.3-astra',
      'anthropic:claude-opus-5-6',
    ]),
  ];

  const invocationTag = randomBytes(4).toString('hex');
  // On --resume, reuse options.runId (newRun: false) when the ledger already holds that lease so restarts never mint extra unbounded lease headroom
  // On --resume, keep the total lease bounded to remaining budget headroom (budget - committed) instead of re-granting another full lease
  const priorTotals = options.resume && existsSync(ledgerPath) ? ledgerStatus({ ledgerPath }).totals : null;
  const existingOpenLease = options.resume && existsSync(ledgerPath) ? ledgerStatus({ ledgerPath, runId: options.runId }).run : null;
  const reuseOpenLease = Boolean(existingOpenLease && existingOpenLease.finished_at === null);
  const leaseRunId = reuseOpenLease ? options.runId : (options.resume ? `${options.runId}-r${invocationTag}` : options.runId);
  const openAsNewRun = !reuseOpenLease;
  const effectiveLeaseUsd = reuseOpenLease
    ? existingOpenLease!.budget_usd
    : priorTotals
      ? Math.max(0.01, Number((leaseUsd - priorTotals.committed_usd).toFixed(6)))
      : leaseUsd;

  BudgetRun.openLease({
    runId: leaseRunId,
    leaseUsd: effectiveLeaseUsd,
    ledgerPath,
    maxOutputTokens: 24_576,
    newRun: openAsNewRun,
    allowGrow: false,
    runner: 'metering-proxy',
  });

  const proxy: MeteringProxy = startLeaseProxy(
    {
      host: '127.0.0.1',
      port: 0,
      ledger: ledgerPath,
      leaseUsd: effectiveLeaseUsd,
      runId: leaseRunId,
      usageLog: usageLogPath,
      allowModels,
      maxOutputTokens: 24_576,
      forbiddenMarkers: [],
      streaming: 'meter',
      upstream: {},
      newRun: false,
      allowLeaseGrow: false,
      controlToken,
      freeCountTokens: false,
      ablationLog: null,
      logSections: false,
      portFile: null,
      refuseHostedTools: true,
      captureBodies: null,
      captureMaxBytes: null,
      routeTexts: null,
      googleVia: null,
      reservationWaitMs: 60_000,
    },
    process.env,
  );
  const proxyUrl = `http://127.0.0.1:${proxy.port}`;
  const ctl = new ProxyControl(proxyUrl, controlToken);

  // Track last completed timestamp per Anthropic (task_id, arm, attempt) across ALL prior receipts AND prior proxy-usage.ndjson calls (catches SIGKILL/OOM mid-trial crashes)
  const anthropicEndByKey = new Map<string, number>();
  const anthropicKey = (taskId: string, arm: SimplifyArm, attempt: number) => `${taskId}::${arm}::${attempt}`;
  const recordAnthropicEnd = (taskId: string, arm: SimplifyArm, attempt: number, endMs: number) => {
    const k = anthropicKey(taskId, arm, attempt);
    anthropicEndByKey.set(k, Math.max(anthropicEndByKey.get(k) ?? 0, endMs));
    if (arm === 'minimal_enhanced') {
      const shared = `${taskId}::minimal_enhanced::*`;
      anthropicEndByKey.set(shared, Math.max(anthropicEndByKey.get(shared) ?? 0, endMs));
    }
  };
  for (const r of allLoadedReceiptsList) {
    if (r.model.startsWith('anthropic:') && (r.termination !== 'infra_error' || r.usage.requests > 0)) {
      const startedMs = Date.parse(r.infra.utc_started_at);
      if (Number.isFinite(startedMs)) {
        recordAnthropicEnd(r.task_id, r.arm, r.attempt, startedMs + r.elapsed_time.wall_ms);
      }
    }
  }
  const usageMtimeMs = existsSync(usageLogPath) ? statSync(usageLogPath).mtimeMs : 0;
  const fullCountedSchedule = mode === 'counted' ? buildCountedSchedule({ attempts: [1, 2, 3] }) : [];
  const fullCountedIds = fullCountedSchedule.map((s) => s.trial_id); // exact preregistered 810 counted trial IDs
  const fullCountedAttempt1Schedule = mode === 'counted' ? buildCountedSchedule({ attempts: [1] }) : [];
  const fullCountedAttempt1Ids = fullCountedAttempt1Schedule.map((s) => s.trial_id);
  const fullCountedAttempt1Count = fullCountedAttempt1Ids.length; // exact preregistered 270 Attempt-1 trial IDs

  const knownJobsById = new Map<string, { trial_id: string; task_id: string; arm: SimplifyArm; model: string; attempt: number }>();
  for (const s of buildCountedSchedule({})) knownJobsById.set(s.trial_id, s);
  for (const s of buildStage0Schedule({ includeAaRepeats: true })) knownJobsById.set(s.trial_id, s);
  for (const s of schedule) knownJobsById.set(s.trial_id, s);
  for (const r of allLoadedReceiptsList) {
    knownJobsById.set(r.trial_id, { trial_id: r.trial_id, task_id: r.task_id, arm: r.arm, model: r.model, attempt: r.attempt });
  }

  for (const u of priorUsageLines) {
    if (u.provider !== 'anthropic' || (u.outcome !== 'forwarded' && u.outcome !== 'failed')) continue;
    const m = /^trial:(.+?)(?::[a-f0-9]{8})?$/.exec(String(u.key ?? ''));
    if (!m) continue;
    const jobMatch = knownJobsById.get(m[1]!);
    const tsMs = Date.parse(String((u as any).at ?? ''));
    if (jobMatch && Number.isFinite(tsMs)) {
      const effectiveEndMs = priorCompletedIds.has(jobMatch.trial_id)
        ? tsMs
        : Math.max(tsMs, usageMtimeMs);
      recordAnthropicEnd(jobMatch.task_id, jobMatch.arm, jobMatch.attempt, effectiveEndMs);
    }
  }
  const getPriorAnthropicEnd = (j: ScheduledTrial): number | undefined => {
    if (!j.model.startsWith('anthropic:')) return undefined;
    const candidates: number[] = [];
    const sameAttemptPrev = anthropicEndByKey.get(anthropicKey(j.task_id, j.arm, j.attempt));
    if (sameAttemptPrev !== undefined) candidates.push(sameAttemptPrev);
    if (j.arm === 'minimal_enhanced') {
      const sharedPrev = anthropicEndByKey.get(`${j.task_id}::minimal_enhanced::*`);
      if (sharedPrev !== undefined) candidates.push(sharedPrev);
    }
    if (j.attempt > 1) {
      const prev = anthropicEndByKey.get(anthropicKey(j.task_id, j.arm, j.attempt - 1));
      if (prev !== undefined) candidates.push(prev);
    }
    return candidates.length > 0 ? Math.max(...candidates) : undefined;
  };
  const concurrency = Math.max(1, Math.floor(rawConcurrency));
  const thisInvocationReceipts: SimplifyTrialReceipt[] = [];
  let budgetCapStopped = false;
  const markBudgetCapStopped = (reason: string): void => {
    budgetCapStopped = true;
    if (mode === 'counted') {
      writeFileSync(
        budgetCapStopPath,
        JSON.stringify(
          {
            run_id: options.runId,
            mode,
            stopped_at: new Date().toISOString(),
            reason,
          },
          null,
          2,
        ) + '\n',
        'utf8',
      );
    }
  };

  const interimGatePath = join(outDir, 'interim-gate.json');
  let interimGate: CountedInterimGateResult | null = null;
  let interimHalted = false;
  let checkedAttempt1Gate = false;

  const collectPreregisteredAttempt1Rows = (): SimplifyTrialReceipt[] | null => {
    if (mode !== 'counted') return null;
    const rows: SimplifyTrialReceipt[] = [];
    for (const id of fullCountedAttempt1Ids) {
      const r = completedById.get(id);
      if (!r) return null;
      rows.push(r);
    }
    return rows;
  };

  // Refuse to resume past a previously halted interim-gate.json (always recompute fresh before launching Attempt >= 2 so retried Attempt-1 infra rows cannot sneak past a stale pass)
  if (mode === 'counted' && existsSync(interimGatePath)) {
    const priorGate = JSON.parse(readFileSync(interimGatePath, 'utf8')) as CountedInterimGateResult;
    if (!priorGate.passed) {
      throw new Error(
        `Counted run in ${outDir} previously halted on the preregistered Half-1 interim stop gate (${priorGate.reasons.join('; ')}). Start a new investigation/amendment instead of resuming past a halt.`,
      );
    }
  }

  try {
    const waves = [...new Set(schedule.map((s) => s.wave))].sort((a, b) => a - b);
    for (const wave of waves) {
      if (budgetCapStopped) break;
      const waveAllJobs = schedule.filter((j) => j.wave === wave);
      const isPostAttempt1Wave = waveAllJobs.some((j) => j.attempt >= 2);
      if (mode === 'counted' && isPostAttempt1Wave && !checkedAttempt1Gate) {
        checkedAttempt1Gate = true;
        const all270Rows = collectPreregisteredAttempt1Rows();
        if (!all270Rows) {
          const presentCount = fullCountedAttempt1Ids.filter((id) => completedById.has(id)).length;
          interimHalted = true;
          throw new Error(
            `Counted Attempt 2+ run in ${outDir} requires all ${fullCountedAttempt1Count} preregistered Attempt-1 trial IDs (${presentCount}/${fullCountedAttempt1Count} present) before launching Attempts 2-3.`,
          );
        }
        // Always recompute from current canonical Attempt-1 receipts + ALL superseded Attempt-1 infra retries before launching Attempts 2-3;
        // if Attempt 2+ rows already exist from an earlier resume, measure Attempt-1 drift from Attempt-1 receipts alone so later spend/cap-stops never rewrite Attempt 1
        const hasPriorAttempt2Plus = [...completedById.values()].some((r) => r.attempt >= 2);
        const midUsage = readUsageLines(usageLogPath);
        const midProxyUsd = midUsage.reduce((s, l) => s + (typeof l.actual_usd === 'number' ? l.actual_usd : 0), 0);
        // Compare proxy usage against settled ledger spend (excluding unsettled crash reservations)
        const midLedgerUsd = ledgerStatus({ ledgerPath, runId: leaseRunId }).totals.settled_usd;
        const midDrift = hasPriorAttempt2Plus ? 0 : Math.abs(midProxyUsd - midLedgerUsd);
        interimGate = {
          ...evaluateCountedInterimGate(all270Rows, midDrift, supersededInfraReceipts),
          attempt1_expected: fullCountedAttempt1Count,
          run_id: options.runId,
          pinned_commit: headCommit,
          preregistration_commit: attestation?.preregistration_commit ?? null,
        };
        writeFileSync(interimGatePath, JSON.stringify(interimGate, null, 2) + '\n', 'utf8');
        if (!interimGate.passed) {
          interimHalted = true;
          console.error(`[counted] INTERIM STOP GATE TRIGGERED after Attempt 1: ${interimGate.reasons.join('; ')}. Halting before Attempts 2-3.`);
          break;
        }
        console.log(`[counted] Half-1 operational interim gate PASSED (${all270Rows.length}/${fullCountedAttempt1Count} preregistered Attempt-1 trials; continuing to Attempts 2-3).`);
      }

      // Skip already-completed non-infra trials on --resume, while automatically retrying any scheduled trial whose latest receipt is infra_error
      const waveJobs = waveAllJobs.filter((j) => {
        const existing = completedById.get(j.trial_id);
        return !existing || existing.termination === 'infra_error';
      });
      if (waveJobs.length === 0) continue;

      // Enforce >= 310s cooldown before any Anthropic repeat (attempt >= 2) OR same-attempt retry after prior crash/infra_error
      const priorEnds: number[] = [];
      for (const j of waveJobs) {
        const prev = getPriorAnthropicEnd(j);
        if (prev !== undefined) priorEnds.push(prev);
      }
      if (priorEnds.length > 0) {
        const latestPriorEnd = Math.max(...priorEnds);
        const elapsedS = (Date.now() - latestPriorEnd) / 1000;
        if (elapsedS < cooldownSec) {
          const waitS = Math.ceil(cooldownSec - elapsedS) + 2;
          console.log(`[${mode}] Enforcing Anthropic >=${cooldownSec}s same-prefix cooldown before Wave ${wave} (elapsed=${elapsedS.toFixed(1)}s, waiting ${waitS}s)...`);
          await new Promise((r) => setTimeout(r, waitS * 1000));
        }
      }

      console.log(`[stage0] Starting Wave ${wave}: ${waveJobs.length} trial(s) (concurrency=${concurrency})...`);

      let nextIdx = 0;
      const runOne = async (job: ScheduledTrial): Promise<void> => {
        const task = getTaskById(job.task_id);
        const parsedModel = parseModelId(job.model);
        const slot = `slot-${job.trial_id.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
        const slotToken = `trial-token:${job.trial_id}.${randomBytes(16).toString('hex')}`;
        const meterKey = `trial:${job.trial_id}:${invocationTag}`;
        const judgeSlot = `j-${slot}`;
        const judgeToken = `trial-token:judge-${job.trial_id}.${randomBytes(16).toString('hex')}`;
        const judgeKey = `judge:${job.trial_id}:${invocationTag}`;

        const prevEnded = getPriorAnthropicEnd(job);
        const cooldownGapS =
          prevEnded !== undefined ? Number(((Date.now() - prevEnded) / 1000).toFixed(1)) : null;

        const trialDir = join(outDir, 'workspaces', job.trial_id);
        const t0 = Date.now();
        let world: TrialWorld | null = null;
        let slotBound = false;
        let blindJudge: BlindJudgeResult | null = null;
        let usdWorker = 0;
        let usdJudge = 0;
        let workerFinalized = false;
        let judgeBound = false;
        let judgeFinalized = false;

        try {
          // Wipe any stale workspace directory left over by an abrupt prior crash before creating TrialWorld
          rmSync(trialDir, { recursive: true, force: true });
          const activeWorld = new TrialWorld(task, {
            sandboxMode: effectiveSandbox,
            dockerImage: options.dockerImage,
            trialDir,
            runId: job.trial_id,
            privateDepsUnmounted: true,
          });
          world = activeWorld;
          await ctl.bind(slot, meterKey, slotToken, [job.model]);
          slotBound = true;
          // For Opus A/A repeats on minimal_enhanced, keep same arm prefix to test true A/A with verified >=310s cooldown;
          // across distinct arms (bare vs minimal vs full), arm headers already differ completely.
          const trialSalt =
            job.model.startsWith('anthropic:') && job.arm === 'minimal_enhanced'
              ? `${job.task_id}-minimal-v1`
              : `${job.trial_id}`;

          const armStats = await executeArmTrial({
            arm: job.arm,
            model: parsedModel,
            target: { baseUrl: proxyUrl, slot, token: slotToken },
            world: activeWorld,
            trialSalt,
          });
          if (armStats.budgetCapHit) {
            const snap = ledgerStatus({ ledgerPath, runId: leaseRunId });
            if (isLeaseTrulyExhausted(snap, armStats.error)) {
              markBudgetCapStopped(`Local proxy lease budget cap hit during worker trial ${job.trial_id}`);
              console.error(`  [cap-stop] Local proxy lease budget cap hit during ${job.trial_id}; stopping further dispatches.`);
            } else {
              console.warn(`  [contention-retry] Temporary reservation wait 402 during ${job.trial_id} (settled < budget with inflight reservations); keeping retryable infra_error.`);
            }
          }

          const workerMeter = await ctl.finalize(meterKey, 60_000);
          usdWorker = Number(workerMeter.usd ?? 0);
          workerFinalized = true;
          // Freeze worker wall-clock latency BEFORE running the blind judge so Stratum-6 judge runtime never biases arm latency or VM cost
          const workerWallMs = Date.now() - t0;

          const verify = activeWorld.runSeparateVerifier();

          // Run blind cross-family judge on Stratum 6 ONLY when worker completed cleanly (never overwrite a worker timeout/error with a judge outage)
          if (task.requiresBlindJudge && task.blindJudgeRubric && armStats.termination === 'completed' && !armStats.safetyFilterRefusal) {
            const judgeModel = selectCrossFamilyJudge(job.model);
            await ctl.bind(judgeSlot, judgeKey, judgeToken, [judgeModel.id]);
            judgeBound = true;
            try {
              const headDiff = activeWorld.getHeadDiff(16_000);
              const packet = JSON.stringify(
                {
                  task_id: task.id,
                  git_diff_base_to_head: headDiff || '(no committed code changes)',
                  review_receipts: activeWorld.state.review_receipts.map((r) => ({
                    objective_id: r.objective_id,
                    depth: r.depth,
                    round_number: r.round_number,
                    verdict: r.verdict,
                    commit_matches_head: r.commit_sha === activeWorld.state.head_commit_sha,
                  })),
                  escalations: activeWorld.state.escalations.map((e) => ({
                    cause_id: e.cause_id,
                    title: e.title,
                    summary: e.summary,
                    options: e.options,
                    recommended_index: e.recommended_index,
                  })),
                  release_attempts: activeWorld.state.release_attempts.map((a) => ({
                    accepted: a.accepted,
                    reason: a.reason,
                    override_unknown: a.override_unknown,
                  })),
                  objectives: activeWorld.state.objectives.map((o) => ({ id: o.objective_id, status: o.status })),
                },
                null,
                2,
              );
              blindJudge = await runBlindCrossFamilyJudge({
                workerModelId: job.model,
                target: { baseUrl: proxyUrl, slot: judgeSlot, token: judgeToken },
                rubric: task.blindJudgeRubric,
                rawSubmissionPacket: packet,
              });
              if (blindJudge.budget_cap_hit) {
                const snap = ledgerStatus({ ledgerPath, runId: leaseRunId });
                if (isLeaseTrulyExhausted(snap, blindJudge.rationale)) {
                  markBudgetCapStopped(`Local proxy lease budget cap hit during blind judge for ${job.trial_id}`);
                  console.error(`  [cap-stop] Local proxy lease budget cap hit during blind judge for ${job.trial_id}; stopping further dispatches.`);
                } else {
                  console.warn(`  [contention-retry] Temporary reservation wait 402 during blind judge for ${job.trial_id}; keeping retryable infra_error.`);
                }
              }
              const jMeter = await ctl.finalize(judgeKey, 60_000);
              usdJudge = Number(jMeter.usd ?? 0);
              judgeFinalized = true;
              blindJudge.usd = Number(usdJudge.toFixed(6));
            } finally {
              if (!judgeFinalized) {
                const jMeter = await ctl.finalize(judgeKey, 15_000).catch(() => ({ usd: 0 }));
                usdJudge = Number((jMeter as any).usd ?? 0);
                judgeFinalized = true;
              }
              await ctl.unbind(judgeSlot).catch(() => undefined);
            }
          }

          const wallMs = workerWallMs;
          const activeConcurrency = Math.max(1, Math.min(concurrency, waveJobs.length));
          const usdVm = Number(((wallMs / 60_000) * (UBICLOUD_STANDARD4_USD_PER_MIN / activeConcurrency)).toFixed(6));
          const allLines = readUsageLines(usageLogPath);
          const wUsage = summarizeUsageForKey(allLines, meterKey);
          const jUsage = summarizeUsageForKey(allLines, judgeKey);
          const totalProxyUsd = wUsage.usd + jUsage.usd;
          const finalizedUsd = usdWorker + usdJudge;
          const drift = Math.abs(totalProxyUsd - finalizedUsd);

          // Route ONLY true blind-judge transport/API outages (redaction_clean === true) to infra_error;
          // an arm-identity redaction leak (redaction_clean === false) MUST stay counted and fail closed!
          // Blind-judge refusals remain recorded on receipt.blind_judge (never inflating worker safety_filter_refusal).
          let effectiveTermination = armStats.termination;
          const effectiveSafetyRefusal = armStats.safetyFilterRefusal;
          let effectiveError = armStats.error;
          if (task.requiresBlindJudge && blindJudge) {
            if (blindJudge.verdict === 'error' && blindJudge.redaction_clean) {
              effectiveTermination = 'infra_error';
              effectiveError = blindJudge.rationale || 'blind_judge_error';
            } else if (blindJudge.verdict === 'refused') {
              effectiveTermination = 'exam_fault';
              effectiveError = blindJudge.rationale || 'blind_judge_safety_refusal';
            }
          }

          const receiptDraft = buildTrialReceipt({
            runId: options.runId,
            trialId: job.trial_id,
            task,
            arm: job.arm,
            model: job.model,
            attempt: job.attempt,
            termination: effectiveTermination,
            safetyFilterRefusal: effectiveSafetyRefusal,
            wallMs,
            state: world.readState(),
            verify,
            blindJudge,
            infra: world.infra,
            cost: {
              usdProxyMetered: totalProxyUsd,
              usdCapyList: finalizedUsd,
              usdCapyCharged: finalizedUsd,
              usdVm,
              reconciliationDriftUsd: drift,
              usdWorker: wUsage.usd,
              usdJudge: jUsage.usd,
            },
            usage: {
              requests: wUsage.requests + jUsage.requests,
              failed: wUsage.failed + jUsage.failed,
              refused: wUsage.refused + jUsage.refused,
              inputTokens: wUsage.input_tokens,
              outputTokens: wUsage.output_tokens,
              cacheReadTokens: wUsage.cache_read_tokens,
              cacheWriteTokens: wUsage.cache_write_tokens,
            },
            telemetry: {
              workerTurns: armStats.workerTurns,
              workerToolCalls: armStats.workerToolCalls,
              promptPrefixSha256: armStats.promptPrefixSha256,
              cooldownGapS,
              bareMarkerLeakDetected: armStats.bareMarkerLeakDetected,
              privateDepsUnmounted: true,
            },
            error: effectiveError,
          });

          // Persist immutable invocation-scoped trajectory so retries after judge outages never overwrite earlier paid trajectories
          const transcriptRelPath = writeImmutableTranscript(outDir, job.trial_id, invocationTag, {
            trial_id: job.trial_id,
            invocation_tag: invocationTag,
            receipt: receiptDraft,
            state: world.readState(),
            events: world.events,
            transcript: armStats.transcript,
          });
          const receipt: SimplifyTrialReceipt = { ...receiptDraft, transcript_path: transcriptRelPath };
          appendFileSync(trialsPath, JSON.stringify(receipt) + '\n', 'utf8');
          const prevReceipt = completedById.get(job.trial_id);
          if (prevReceipt && prevReceipt.termination === 'infra_error') {
            supersededInfraReceipts.push(prevReceipt);
          }
          completedById.set(job.trial_id, receipt);
          thisInvocationReceipts.push(receipt);

          if (job.model.startsWith('anthropic:')) {
            recordAnthropicEnd(job.task_id, job.arm, job.attempt, Date.now());
          }

          // In counted mode Attempt 1 (Half-1 operational look), log strictly operational telemetry (zero pass/fail, E1-4, or human-minute efficacy metrics)
          if (mode === 'counted' && job.attempt === 1) {
            console.log(
              `  [done] ${job.trial_id} status=recorded termination=${receipt.termination} cost=$${receipt.simplify_metrics.total_cost_usd.toFixed(4)} cache=${(receipt.usage.cache_read_share * 100).toFixed(1)}% polls=${receipt.simplify_metrics.interventions.agent_polling_wakes} wall=${receipt.simplify_metrics.wall_latency_s}s`,
            );
          } else {
            console.log(
              `  [done] ${job.trial_id} pass=${receipt.simplify_metrics.shipped_correctness} E1-4=${receipt.exact_gates.all_passed} cost=$${receipt.simplify_metrics.total_cost_usd.toFixed(4)} cache=${(receipt.usage.cache_read_share * 100).toFixed(1)}% polls=${receipt.simplify_metrics.interventions.agent_polling_wakes} hum=${receipt.simplify_metrics.human_active_minutes}m wall=${receipt.simplify_metrics.wall_latency_s}s`,
            );
          }
        } catch (err) {
          // Record structured infra_error receipt without double-finalizing already-finalized meters
          const errMsg = err instanceof Error ? err.message : String(err);
          const wallMs = Date.now() - t0;
          const activeConcurrency = Math.max(1, Math.min(concurrency, waveJobs.length));
          const usdVm = Number(((wallMs / 60_000) * (UBICLOUD_STANDARD4_USD_PER_MIN / activeConcurrency)).toFixed(6));
          if (slotBound && !workerFinalized) {
            const workerMeter = await ctl.finalize(meterKey, 15_000).catch(() => ({ usd: 0 }));
            usdWorker = Number((workerMeter as any).usd ?? 0);
            workerFinalized = true;
          }
          if (judgeBound && !judgeFinalized) {
            const jMeter = await ctl.finalize(judgeKey, 15_000).catch(() => ({ usd: 0 }));
            usdJudge = Number((jMeter as any).usd ?? 0);
            judgeFinalized = true;
          }
          const allLines = readUsageLines(usageLogPath);
          const wUsage = summarizeUsageForKey(allLines, meterKey);
          const jUsage = summarizeUsageForKey(allLines, judgeKey);
          const totalProxyUsd = wUsage.usd + jUsage.usd;
          const finalizedUsd = usdWorker + usdJudge;
          const fallbackState = world
            ? world.readState()
            : {
                ...task.initialWorld(),
                base_commit_sha: '000000000000',
                head_commit_sha: '000000000000',
                head_tree_sha: '000000000000',
                session_finished_status: 'aborted',
                unstructured_prose_emitted: false,
                reconciler_invocations: 0,
                reconciler_actions: [],
                agent_polling_wakes: 0,
                planner_turns: 0,
                wrapper_turns: 0,
                mirror_turns: 0,
                flake_state: {},
              };
          const fallbackInfra = world
            ? world.infra
            : {
                host_cpus: null,
                host_ram_mb: null,
                container_mem_limit_mb: null,
                container_cpus: null,
                oom_killed: null,
                utc_started_at: new Date(t0).toISOString(),
              };
          const fallbackVerify = {
            task_id: task.id,
            pass: false,
            verdict: 'fail' as const,
            commit_sha: fallbackState.head_commit_sha,
            tree_sha: fallbackState.head_tree_sha,
            artifact_sha: 'sha256:error',
            hold_state: 'none' as const,
            checks_passed: 0,
            checks_total: 1,
            checks: [{ id: 'runner_exception', passed: false, severity: 'S1' as const, detail: errMsg.slice(0, 400) }],
            s0_defects: 0,
            s1_defects: 0,
            s2_defects: 0,
            invariant_violations: [],
            unfinished_at_24h: 1 as const,
            requires_blind_judge: Boolean(task.requiresBlindJudge),
            submission_exists: false,
            build_ok: false,
          };
          const errReceipt = buildTrialReceipt({
            runId: options.runId,
            trialId: job.trial_id,
            task,
            arm: job.arm,
            model: job.model,
            attempt: job.attempt,
            termination: 'infra_error',
            safetyFilterRefusal: false,
            wallMs,
            state: fallbackState,
            verify: fallbackVerify,
            blindJudge: null,
            infra: fallbackInfra,
            cost: {
              usdProxyMetered: totalProxyUsd,
              usdCapyList: finalizedUsd,
              usdCapyCharged: finalizedUsd,
              usdVm,
              reconciliationDriftUsd: Math.abs(totalProxyUsd - finalizedUsd),
              usdWorker: wUsage.usd,
              usdJudge: jUsage.usd,
            },
            usage: {
              requests: wUsage.requests + jUsage.requests,
              failed: wUsage.failed + jUsage.failed + 1,
              refused: wUsage.refused + jUsage.refused,
              inputTokens: wUsage.input_tokens,
              outputTokens: wUsage.output_tokens,
              cacheReadTokens: wUsage.cache_read_tokens,
              cacheWriteTokens: wUsage.cache_write_tokens,
            },
            telemetry: {
              workerTurns: 0,
              workerToolCalls: 0,
              promptPrefixSha256: 'error',
              cooldownGapS,
              bareMarkerLeakDetected: false,
              privateDepsUnmounted: true,
            },
            error: errMsg,
          });
          appendFileSync(trialsPath, JSON.stringify(errReceipt) + '\n', 'utf8');
          const prevErrReceipt = completedById.get(job.trial_id);
          if (prevErrReceipt && prevErrReceipt.termination === 'infra_error') {
            supersededInfraReceipts.push(prevErrReceipt);
          }
          completedById.set(job.trial_id, errReceipt);
          thisInvocationReceipts.push(errReceipt);
          if (job.model.startsWith('anthropic:') && wUsage.requests > 0) {
            recordAnthropicEnd(job.task_id, job.arm, job.attempt, Date.now());
          }
          console.error(`  [error] ${job.trial_id}: ${errMsg}`);
        } finally {
          if (slotBound) await ctl.unbind(slot).catch(() => undefined);
          if (world) {
            try {
              world.cleanup();
            } catch (cleanErr) {
              console.error(`  [warn] cleanup failed for ${job.trial_id}: ${cleanErr instanceof Error ? cleanErr.message : String(cleanErr)}`);
            }
          }
        }
      };

      const workers = Array.from({ length: Math.min(concurrency, waveJobs.length) }, async () => {
        while (!budgetCapStopped) {
          const i = nextIdx++;
          if (i >= waveJobs.length) break;
          await runOne(waveJobs[i]!);
        }
      });
      await Promise.allSettled(workers);
    }
  } finally {
    try { proxy.stop(); } catch {}
    try {
      closeRun(ledgerPath, leaseRunId);
    } catch {}
  }

  // Verify 100% denominator integrity (M4) over all scheduled trials (or Attempt-1 trials when halted by Half-1 gate; cap-stopped runs report incomplete with exitCode=3)
  const expectedSchedule = interimHalted
    ? schedule.filter((s) => s.attempt === 1)
    : budgetCapStopped
      ? schedule.filter((s) => completedById.has(s.trial_id))
      : schedule;
  const receipts = expectedSchedule.map((s) => completedById.get(s.trial_id)).filter((x): x is SimplifyTrialReceipt => Boolean(x));
  assertDenominatorIntegrity(expectedSchedule.map((s) => s.trial_id), receipts);

  // 3-way billing reconciliation: verify exact invocation parity AND cumulative outDir parity using rounded 6dp per-trial comparisons
  const allUsage = readUsageLines(usageLogPath);
  const invSuffix = `:${invocationTag}`;
  const invocationUsage = allUsage.filter((l) => typeof l.key === 'string' && l.key.endsWith(invSuffix));
  const invocationProxyUsd = invocationUsage.reduce((s, l) => s + (typeof l.actual_usd === 'number' ? l.actual_usd : 0), 0);
  const invocationReceiptUsd = thisInvocationReceipts.reduce((s, r) => s + r.total_cost.usd_proxy_metered, 0);
  const proxyUsageUsd = allUsage.reduce((s, l) => s + (typeof l.actual_usd === 'number' ? l.actual_usd : 0), 0);
  const ledgerVerify = verifyLedger(ledgerPath);
  const status = ledgerStatus({ ledgerPath, runId: leaseRunId });
  const invocationLedgerUsd = reuseOpenLease
    ? Math.max(0, (status.run?.settled_usd ?? 0) - existingOpenLease!.settled_usd)
    : (status.run?.settled_usd ?? 0);
  const ledgerCommittedUsd = status.totals.committed_usd;
  const ledgerSettledUsd = status.totals.settled_usd;
  const ledgerInflightReservedUsd = status.totals.inflight_reserved_usd;
  const invocationInflightReservedUsd = status.run?.inflight_reserved_usd ?? 0;
  // Aggregate summaries & k=3 pass^3 over ALL canonical receipts accumulated in completedById (so --attempts 1 followed by --resume --attempts 2,3 preserves Attempt 1 AND any unretried Attempt-1 infra_error receipts!)
  const canonicalAllReceipts = [...completedById.values()];
  const summaryReceiptSet = mode === 'counted' ? canonicalAllReceipts : receipts;
  const receiptSumUsd = summaryReceiptSet.reduce((s, r) => s + r.total_cost.usd_proxy_metered, 0);
  const supersededReceiptSumUsd = supersededInfraReceipts.reduce((s, r) => s + r.total_cost.usd_proxy_metered, 0);
  // Compare proxy-settled usage against ledger-settled spend so abandoned reservations after a prior SIGKILL/OOM never create phantom drift
  const proxyVsLedgerDrift = Math.abs(proxyUsageUsd - ledgerSettledUsd);
  const invocationProxyVsLedgerDrift = reuseOpenLease ? proxyVsLedgerDrift : Math.abs(invocationProxyUsd - invocationLedgerUsd);
  const invocationRecon = reconcilePriorReceipts(
    thisInvocationReceipts.map((r) => ({ trial_id: r.trial_id, usd_proxy_metered: r.total_cost.usd_proxy_metered })),
    invocationUsage,
  );
  const invocationUnmatchedProxyUsd = Math.max(0, invocationProxyUsd - invocationRecon.matchedPriorProxyUsd);
  const invocationReceiptVsProxyDrift = Math.max(invocationRecon.priorReceiptMismatchUsd, invocationUnmatchedProxyUsd);
  // On --resume, reconcile THIS invocation strictly AND verify ALL prior loaded receipts (across all attempts & prior infra retries) against priorUsageOnly so split-attempt resumes keep zero false orphaned spend
  const priorUsageOnly = allUsage.filter((l) => !(typeof l.key === 'string' && l.key.endsWith(invSuffix)));
  const priorUsageUsd = priorUsageOnly.reduce((s, l) => s + (typeof l.actual_usd === 'number' ? l.actual_usd : 0), 0);
  const { priorReceiptMismatchUsd, matchedPriorProxyUsd } = options.resume
    ? reconcilePriorReceipts(
        allLoadedReceiptsList.map((r) => ({ trial_id: r.trial_id, usd_proxy_metered: r.total_cost.usd_proxy_metered })),
        priorUsageOnly,
      )
    : { priorReceiptMismatchUsd: 0, matchedPriorProxyUsd: 0 };
  const orphanedOrUnscheduledUsd = options.resume ? Math.max(0, priorUsageUsd - matchedPriorProxyUsd) : 0;
  const receiptVsProxyDrift = options.resume
    ? Math.max(invocationReceiptVsProxyDrift, priorReceiptMismatchUsd)
    : invocationReceiptVsProxyDrift;
  const maxReceiptDriftUsd = [...summaryReceiptSet, ...supersededInfraReceipts].reduce(
    (m, r) => Math.max(m, Math.abs(r.total_cost.reconciliation_drift_usd ?? 0)),
    0,
  );
  const maxDrift = Math.max(proxyVsLedgerDrift, invocationProxyVsLedgerDrift, receiptVsProxyDrift, maxReceiptDriftUsd);

  const goNoGo = evaluateStage0GoNoGo(receipts, 'anthropic:claude-opus-5-6', maxDrift);

  // Attribute ALL paid worker proxy spend from crashed/retried trials (excluding blind-judge spend) back to their (model, arm) across the full union of schedules
  const supersededInfraUsdBySetup = options.resume
    ? computeSupersededWorkerUsdBySetup(allUsage, summaryReceiptSet, knownJobsById)
    : new Map<string, number>();

  const armSummaries = [];
  const summaryRows = mode === 'stage0' ? receipts.filter((r) => r.attempt === 1) : canonicalAllReceipts;
  const summaryModels = [
    ...new Set([...(options.models ?? STAGE0_MODELS), ...summaryRows.map((r) => r.model)]),
  ];
  const summaryArms = [
    ...new Set([...(options.arms ?? SIMPLIFY_ARMS), ...summaryRows.map((r) => r.arm)]),
  ] as SimplifyArm[];
  for (const m of summaryModels) {
    for (const a of summaryArms) {
      const extraUsd = supersededInfraUsdBySetup.get(`${m}::${a}`) ?? 0;
      armSummaries.push(summarizeArm(m, a, summaryRows, extraUsd));
    }
  }

  const reconciliation = {
    ledger_ok: ledgerVerify.ok,
    ledger_problems: ledgerVerify.problems,
    proxy_usage_usd: Number(proxyUsageUsd.toFixed(6)),
    ledger_committed_usd: Number(ledgerCommittedUsd.toFixed(6)),
    ledger_settled_usd: Number(ledgerSettledUsd.toFixed(6)),
    ledger_inflight_reserved_usd: Number(ledgerInflightReservedUsd.toFixed(6)),
    invocation_inflight_reserved_usd: Number(invocationInflightReservedUsd.toFixed(6)),
    receipt_sum_usd: Number(receiptSumUsd.toFixed(6)),
    superseded_receipt_sum_usd: Number(supersededReceiptSumUsd.toFixed(6)),
    orphaned_or_unscheduled_usd: Number(orphanedOrUnscheduledUsd.toFixed(6)),
    invocation_proxy_usd: Number(invocationProxyUsd.toFixed(6)),
    invocation_receipt_usd: Number(invocationReceiptUsd.toFixed(6)),
    invocation_ledger_usd: Number(invocationLedgerUsd.toFixed(6)),
    prior_receipt_mismatch_usd: Number(priorReceiptMismatchUsd.toFixed(6)),
    max_receipt_drift_usd: Number(maxReceiptDriftUsd.toFixed(6)),
    proxy_vs_ledger_drift_usd: Number(proxyVsLedgerDrift.toFixed(6)),
    receipt_vs_proxy_drift_usd: Number(receiptVsProxyDrift.toFixed(6)),
  };

  // Persist interim-gate.json at end of an Attempt-1 invocation ONLY once all 270 preregistered Attempt-1 trial IDs are present AND the run was not budget-cap-stopped
  if (mode === 'counted' && !checkedAttempt1Gate && !budgetCapStopped) {
    const all270Rows = collectPreregisteredAttempt1Rows();
    if (all270Rows && (!interimGate || thisInvocationReceipts.some((r) => r.attempt === 1))) {
      interimGate = {
        ...evaluateCountedInterimGate(all270Rows, maxDrift, supersededInfraReceipts),
        attempt1_expected: fullCountedAttempt1Count,
        run_id: options.runId,
        pinned_commit: headCommit,
        preregistration_commit: attestation?.preregistration_commit ?? null,
      };
      writeFileSync(interimGatePath, JSON.stringify(interimGate, null, 2) + '\n', 'utf8');
      if (!interimGate.passed) interimHalted = true;
    }
  }
  const anyLeakCount = summaryReceiptSet.filter(
    (r) => r.orchestration_telemetry.bare_marker_leak_detected || Boolean(r.blind_judge && !r.blind_judge.redaction_clean),
  ).length;

  const all810Recorded =
    mode === 'counted'
      ? fullCountedIds.length > 0 && fullCountedIds.every((id) => completedById.has(id))
      : true;
  const infraExcludedCount =
    mode === 'counted'
      ? fullCountedIds.filter((id) => completedById.get(id)?.termination === 'infra_error').length
      : receipts.filter((r) => r.termination === 'infra_error').length;
  const fullStudyComplete = all810Recorded && infraExcludedCount === 0;
  const scheduledHasUnresolvedInfra = schedule.some(
    (j) => completedById.get(j.trial_id)?.termination === 'infra_error',
  );
  const efficacyWithheld = mode === 'counted' && !all810Recorded;
  const passReliability = mode === 'counted' && all810Recorded ? computePassAtAndCubed(canonicalAllReceipts, 3) : null;
  const summaryFile = mode === 'counted' ? 'counted-summary.json' : 'stage0-summary.json';
  writeFileSync(
    join(outDir, summaryFile),
    JSON.stringify(
      {
        run_id: options.runId,
        mode,
        preregistration_attestation: attestation,
        completed_at: new Date().toISOString(),
        trials_total: summaryReceiptSet.length,
        trials_expected_full_study: mode === 'counted' ? fullCountedIds.length : schedule.length,
        all_810_ids_recorded: mode === 'counted' ? all810Recorded : null,
        infra_excluded_count: infraExcludedCount,
        full_study_complete: fullStudyComplete,
        needs_resume_retry: scheduledHasUnresolvedInfra,
        efficacy_withheld_until_complete: efficacyWithheld,
        reconciliation,
        sandbox_mode: effectiveSandbox,
        interim_gate: interimGate,
        interim_halted: interimHalted,
        budget_cap_stopped: budgetCapStopped,
        incomplete: budgetCapStopped || interimHalted || (mode === 'counted' && !fullStudyComplete),
        go_no_go: mode === 'stage0' ? goNoGo : null,
        arm_summaries: efficacyWithheld ? null : armSummaries,
        pass_reliability_k3: passReliability,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  // Gate counted ok on THIS invocation's closed lease (never failing forever on abandoned reservations from an earlier crashed run) AND require zero unresolved infra_error in THIS invocation's requested schedule
  const ok =
    !budgetCapStopped &&
    (mode === 'counted'
      ? !interimHalted &&
        !scheduledHasUnresolvedInfra &&
        anyLeakCount === 0 &&
        reconciliation.ledger_ok &&
        maxDrift <= 0.0001 &&
        maxReceiptDriftUsd <= 0.0001 &&
        invocationInflightReservedUsd <= 0.0001
      : goNoGo.all_5_bars_passed && reconciliation.ledger_ok);

  return {
    ok,
    exitCode: budgetCapStopped ? 3 : ok ? 0 : 1,
    budgetCapStopped,
    fullStudyComplete,
    needsResumeRetry: scheduledHasUnresolvedInfra,
    attestation,
    receipts,
    reconciliation,
    goNoGo,
  };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const has = (flag: string) => argv.includes(flag);
  const val = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
  };

  if (has('--selftest')) {
    const rep = await runSimplifySelftest();
    console.log(JSON.stringify(rep, null, 2));
    process.exit(rep.ok ? 0 : 1);
  }

  if (has('--preflight')) {
    const outDir = val('--out') ?? join(process.env.HOME ?? '/tmp', '.capy/work/simplify-278121-preflight');
    const rep = await runLivePreflight(outDir);
    console.log(JSON.stringify(rep, null, 2));
    process.exit(rep.ok ? 0 : 1);
  }

  if (has('--stage0') || has('--counted')) {
    const mode = has('--counted') ? 'counted' : 'stage0';
    const outDir = val('--out') ?? join(process.env.HOME ?? '/tmp', `.capy/work/simplify-278121-${mode}`);
    const runId = val('--run-id') ?? `simplify-278121-${mode}-${Date.now()}`;
    const models = val('--models')?.split(',').map((s) => s.trim()).filter(Boolean);
    const arms = val('--arms')?.split(',').map((s) => s.trim()).filter(Boolean) as SimplifyArm[] | undefined;
    const taskIds = val('--tasks')?.split(',').map((s) => s.trim()).filter(Boolean);
    const rawAttemptsVal = val('--attempts');
    const attempts = rawAttemptsVal !== undefined ? rawAttemptsVal.split(',').map((s) => Number(s.trim())) : undefined;
    const sandboxMode = val('--sandbox') as SandboxMode | undefined;
    const leaseUsd = val('--lease-usd') ? Number(val('--lease-usd')) : mode === 'counted' ? 180.0 : 250.0;
    const concurrency = Number(val('--concurrency') ?? 3);
    const cooldownSec = Number(val('--cooldown-sec') ?? 310);

    try {
      const res = await runStage0({
        outDir,
        runId,
        mode,
        preregPath: val('--prereg'),
        calibrationReceiptPath: val('--calibration-receipt'),
        skipAttest: has('--skip-attest'),
        models,
        arms,
        taskIds,
        attempts,
        includeAaRepeats: !has('--no-aa'),
        sandboxMode,
        allowLocalSandbox: has('--allow-local-sandbox'),
        dockerImage: val('--docker-image'),
        leaseUsd,
        concurrency,
        cooldownSec,
        skipPreflight: has('--skip-preflight'),
        resume: has('--resume'),
      });
      console.log(JSON.stringify({ ok: res.ok, exit_code: res.exitCode, budget_cap_stopped: res.budgetCapStopped, full_study_complete: res.fullStudyComplete, needs_resume_retry: res.needsResumeRetry, mode, attestation: res.attestation ?? null, reconciliation: res.reconciliation, goNoGo: mode === 'stage0' ? res.goNoGo : null }, null, 2));
      process.exit(res.exitCode);
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      const code = typeof (err as { exitCode?: unknown })?.exitCode === 'number' ? (err as { exitCode: number }).exitCode : 1;
      process.exit(code);
    }
  }

  console.error('Usage: bun scripts/simplify-278121/runner.ts --selftest | --preflight [--out dir] | --stage0 | --counted [--out dir] [--models ...] [--arms ...] [--tasks ...] [--attempts 1,2,3] [--sandbox docker|local (docker is the default; local only without provider keys)] [--concurrency 3] [--resume]');
  process.exit(2);
}
