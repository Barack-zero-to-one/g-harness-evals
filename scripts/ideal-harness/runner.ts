#!/usr/bin/env bun
/**
 * Fail-closed Stage-0 factorial ablation runner for the composable Ideal Harness on Pi 1.5.0.
 *
 * Security & methodology invariants:
 *   - Runs keyless planted-bug selftest first (R152).
 *   - Runs 1-call live API preflight first on live runs (R152).
 *   - Routes every model request through runner/proxy/metering-proxy.ts in strict lease mode
 *     backed by runner/ledger/budget-ledger.ts with a hard USD cap (default $25.00).
 *   - Runs Pi 1.5.0 inside isolated Docker containers on an --internal network (enable_icc=false):
 *     zero outbound internet, zero DNS, zero inter-container traffic, zero real API keys in container,
 *     zero host skill/drive mounts, .git stripped from every workspace.
 *   - Mounts local offline garrytan/gskills read-only ONLY when flags.gskills === true.
 *   - Reconciles proxy usage log against SQLite ledger to $0.000000 on exit.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeRun, ledgerStatus, verifyLedger } from '../../runner/ledger/budget-ledger.ts';
import { canonicalLookup } from '../../runner/pricing/model-pricing.ts';
import {
  KEY_ENV,
  ProxyControl,
  startLeaseProxy,
  type MeteringProxy,
  type ProviderName,
  type UsageLine,
} from '../../runner/proxy/metering-proxy.ts';
import {
  auditReasoningLimits,
  buildTrialInfra,
  computeContainerResources,
  containerResourceDockerArgs,
  DEFAULT_RUNNER_FLOOR_MEM_MB,
  GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
  inspectContainerInfra,
  inspectContainerOom,
  resolveReasoningTimeoutSec,
  type ContainerInspectInfra,
  type ContainerResourceSpec,
  type TrialInfra,
} from '../../runner/infra.ts';
import {
  buildIdealHarnessEvalAxes,
  buildIdealHarnessReward,
  computeRegressiveFlips,
  type CheckCheckpoint,
  type EvalAxesSummary,
  type MultiChannelReward,
  type TrajectorySummary,
} from '../../runner/eval-axes.ts';
import { ensureInternalNetwork } from '../../runner/trial/docker.ts';
import { isCapRefusal } from '../../runner/trial/proxy.ts';
import { runApiPreflight, type ApiPreflightTarget } from '../eval-rigor/api-preflight.ts';
import { aggregateExposureEvents, readExposureLog } from './exposure.ts';
import { parseStopGateModelSpec } from './layers/stop-gate.ts';
import { runIdealHarnessSelftest } from './selftest.ts';
import { STAGE0_TASKS, type IdealTaskSpec, type TaskGradeResult } from './tasks.ts';
import {
  ARM_PRESETS,
  DEFAULT_FOLDING_CONFIG,
  DEFAULT_STOP_GATE_CONFIG,
  flagsToArmLabel,
  flagsToCliArgs,
  normalizeStopGateEffort,
  type ArmPresetName,
  type ExposureSummary,
  type IdealHarnessFlags,
  type StopGateEffort,
} from './types.ts';
import { piAnthropicModel } from './pi-models.ts';

export const REPO_ROOT = resolve(import.meta.dir, '../..');
export const DEFAULT_PI_IMAGE = 'harness-eval/pi:dev';
export const DEFAULT_STAGE0_CAP_USD = 25.0;
export const DEFAULT_STAGE0_MODELS = ['anthropic:claude-opus-5-6', 'google:gemini-4-neon'] as const;
export const DEFAULT_STAGE0_ARMS: readonly ArmPresetName[] = ['plain', 'folding', 'memory-review', 'full-stack'];
export const DEFAULT_FOLDING_BUDGET_TOKENS = 120_000;
export const DEFAULT_STAGE0_MAX_OUTPUT_TOKENS = GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS;

export interface TrialUsageSummary {
  requests: number;
  refused: number;
  cap_refused: number;
  failed: number;
  usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  max_input_tokens: number;
}

export interface SessionRunResult {
  session: 1 | 2;
  session_id: string;
  exit_code: number;
  timed_out: boolean;
  oom_killed?: boolean | null;
  observed_infra?: ContainerInspectInfra | null;
  wall_ms: number;
  stop_reason: string | null;
  error_detail: string | null;
}

export interface Stage0TrialRecord {
  trial_id: string;
  model: string;
  arm: ArmPresetName;
  arm_label: string;
  flags: IdealHarnessFlags;
  task_id: string;
  has_unwritten_promise: boolean;
  sessions: SessionRunResult[];
  session1_grade?: TaskGradeResult | null;
  /** Present when the Session-1 non-mutating checkpoint grade could not complete (never coerced to 0 flips). */
  session1_checkpoint_error?: string;
  grade: TaskGradeResult;
  /** Additive Harbor/EDA-bench multi-channel partial-credit reward alongside strict binary grade.passed. */
  reward?: MultiChannelReward;
  /** Additive multi-session trajectory non-regression summary (Session 1 -> Session 2 regressive_flips). */
  trajectory?: TrajectorySummary;
  /** Additive 4-axis trial metadata (outcome, process, style_hygiene, efficiency). */
  eval_axes?: EvalAxesSummary;
  /** Additive infrastructure envelope (host/container resources, OOMKilled, UTC start). */
  infra?: TrialInfra;
  exposure: ExposureSummary;
  usage: TrialUsageSummary;
  observer_usage?: TrialUsageSummary;
  wall_ms: number;
  status: 'ok' | 'cap_stopped' | 'infra_error' | 'error';
  error?: string;
}

export interface ArmAggregate {
  model: string;
  arm: ArmPresetName;
  arm_label: string;
  n: number;
  n_counted: number;
  n_ok: number;
  errors: number;
  infra_errors?: number;
  solved: number;
  solve_rate: number | null;
  wilson_ci_95: [number, number] | null;
  mean_check_score: number | null;
  mean_overall_score?: number | null;
  /** Total regressive flips summed strictly across counted trials with >=2 verified checkpoints (null when n=0). */
  total_regressive_flips?: number | null;
  /** Number of counted trials with >=2 verified checkpoints contributing to total_regressive_flips. */
  regressive_flips_n?: number;
  total_usd: number;
  mean_usd_per_trial: number;
  cost_per_solved_usd: number | null;
  mean_input_tokens: number;
  mean_output_tokens: number;
  mean_cache_read_tokens: number;
  mean_cache_write_tokens: number;
  mean_wall_ms: number;
  cap_stops: number;
  exposure_rates: {
    folding_triggered: number | null;
    folding_or_compact: number | null;
    folding_prefix_preserved: number | null;
    unfold_called: number | null;
    budget_warning_triggered: number | null;
    context_compact_called: number | null;
    gskills_resolved: number | null;
    notes_read: number | null;
    notes_updated: number | null;
    notes_read_or_updated: number | null;
    lean_review_ran: number | null;
    stop_gate_checked: number | null;
    stop_gate_reminded: number | null;
  };
}

export interface InteractionDiagnostic {
  model: string;
  plain_solve_rate: number | null;
  folding_solve_rate: number | null;
  memory_review_solve_rate: number | null;
  full_stack_solve_rate: number | null;
  delta_folding: number | null;
  delta_memory_review: number | null;
  expected_additive_solve_rate: number | null;
  /** Full-stack residual above additive (+F + +M+R); combines gskills main effect + multi-layer interactions. */
  full_stack_residual_solve_delta: number | null;
  residual_note: string;
  full_beats_plain: boolean | null;
  full_beats_or_ties_each_layer: boolean | null;
  cost_per_solve_plain: number | null;
  cost_per_solve_folding: number | null;
  cost_per_solve_memory_review: number | null;
  cost_per_solve_full_stack: number | null;
  cost_ratio_full_vs_mr: number | null;
  cost_ratio_folding_vs_plain: number | null;
  collision_tasks: Array<{
    model: string;
    task_id: string;
    full_passed: boolean;
    mr_passed: boolean;
    folding_passed: boolean;
    plain_passed: boolean;
    full_failed_checks: string[];
  }>;
}

export interface Stage0RunSummary {
  run_id: string;
  started_at: string;
  ended_at: string;
  cap_usd: number;
  models: string[];
  arms: ArmPresetName[];
  task_ids: string[];
  mock: boolean;
  reconciliation: {
    ledger_ok: boolean;
    ledger_problems: string[];
    proxy_usage_usd: number;
    ledger_committed_usd: number;
    preflight_usd: number;
    diff_usd: number;
    reconciled_exact: boolean;
  };
  arm_aggregates: ArmAggregate[];
  pooled_aggregates: ArmAggregate[];
  interactions: InteractionDiagnostic[];
  stage0_gates: {
    evaluated: boolean;
    evaluation_gaps: string[];
    preflight_ran: boolean;
    plain_headroom_pass: boolean;
    plain_pooled_solve_rate: number | null;
    exposure_pass: boolean;
    exposure_details: Record<string, number | null>;
    zero_cross_contamination: boolean;
    ready_for_prereg: boolean;
  };
  trials: Stage0TrialRecord[];
}

export function wilsonInterval(k: number, n: number, z = 1.959963984540054): [number, number] {
  if (n <= 0) return [0, 0];
  const p = k / n;
  const denom = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / denom;
  const half = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / denom;
  return [
    Number(Math.max(0, center - half).toFixed(4)),
    Number(Math.min(1, center + half).toFixed(4)),
  ];
}

export function classifyTrialStatus(input: {
  sessions: readonly SessionRunResult[];
  expectedSessions?: number;
  capRefused: number;
  capTruncated: boolean;
  oomKilled?: boolean;
  trialError?: string;
  mock?: boolean;
}): Stage0TrialRecord['status'] {
  const expected = input.expectedSessions ?? 2;
  if (input.capTruncated || input.capRefused > 0 || (input.sessions.length === 0 && !input.trialError)) {
    return 'cap_stopped';
  }
  // Grader OOM (input.oomKilled) or a non-zero session exit with OOMKilled=true classifies as infra_error;
  // a clean exit-0 session with a child-process OOM keeps its grade while recording infra.oom_killed=true.
  const fatalOom = Boolean(input.oomKilled || input.sessions.some((s) => s.oom_killed === true && s.exit_code !== 0));
  if (fatalOom) {
    return 'infra_error';
  }
  const hasSessionFailure =
    input.sessions.length < expected ||
    input.sessions.some(
      (s) =>
        s.timed_out ||
        s.exit_code !== 0 ||
        s.stop_reason === 'error' ||
        s.stop_reason === 'aborted' ||
        (!input.mock && s.stop_reason === null),
    );
  return input.trialError || hasSessionFailure ? 'error' : 'ok';
}

export function aggregateArmTrials(
  model: string,
  arm: ArmPresetName,
  trials: readonly Stage0TrialRecord[],
): ArmAggregate {
  const n = trials.length;
  const capStops = trials.filter((t) => t.status === 'cap_stopped' || t.usage.cap_refused > 0).length;
  const infraErrors = trials.filter((t) => t.status === 'infra_error' && t.usage.cap_refused === 0).length;
  const errors = trials.filter((t) => (t.status === 'error' || t.status === 'infra_error') && t.usage.cap_refused === 0).length;
  // Count only completed 'ok' trials in solve_rate (never cap_stopped, infra_error, or error trials).
  const counted = trials.filter((t) => t.status === 'ok' && t.usage.cap_refused === 0 && !t.error);
  const nCounted = counted.length;
  const nOk = counted.filter((t) => t.status === 'ok').length;
  const solved = counted.filter((t) => t.grade.passed).length;
  const solveRate = nCounted > 0 ? Number((solved / nCounted).toFixed(4)) : null;
  const meanCheckScore = nCounted > 0 ? Number((counted.reduce((a, t) => a + t.grade.score, 0) / nCounted).toFixed(4)) : null;
  const meanOverallScore =
    nCounted > 0
      ? Number((counted.reduce((a, t) => a + (t.reward?.overall_score ?? t.grade.score), 0) / nCounted).toFixed(4))
      : null;
  const verifiedTrajectoryTrials = counted.filter((t) => (t.trajectory?.checkpoints ?? 0) >= 2);
  const regressiveFlipsN = verifiedTrajectoryTrials.length;
  const totalRegressiveFlips =
    regressiveFlipsN > 0
      ? verifiedTrajectoryTrials.reduce((a, t) => a + (t.trajectory?.regressive_flips ?? 0), 0)
      : null;
  const totalUsd = trials.reduce((a, t) => a + t.usage.usd, 0);
  const countedUsd = counted.reduce((a, t) => a + t.usage.usd, 0);
  const meanUsd = nCounted > 0 ? countedUsd / nCounted : 0;
  const costPerSolved = solved > 0 ? countedUsd / solved : null;
  const rate = (pred: (t: Stage0TrialRecord) => boolean): number | null =>
    nCounted > 0 ? Number((counted.filter(pred).length / nCounted).toFixed(4)) : null;

  return {
    model,
    arm,
    arm_label: flagsToArmLabel(ARM_PRESETS[arm]),
    n,
    n_counted: nCounted,
    n_ok: nOk,
    errors,
    infra_errors: infraErrors,
    solved,
    solve_rate: solveRate,
    wilson_ci_95: nCounted > 0 ? wilsonInterval(solved, nCounted) : null,
    mean_check_score: meanCheckScore,
    mean_overall_score: meanOverallScore,
    total_regressive_flips: totalRegressiveFlips,
    regressive_flips_n: regressiveFlipsN,
    total_usd: Number(totalUsd.toFixed(6)),
    mean_usd_per_trial: Number(meanUsd.toFixed(6)),
    cost_per_solved_usd: costPerSolved !== null ? Number(costPerSolved.toFixed(6)) : null,
    mean_input_tokens: nCounted > 0 ? Math.round(counted.reduce((a, t) => a + t.usage.input_tokens, 0) / nCounted) : 0,
    mean_output_tokens: nCounted > 0 ? Math.round(counted.reduce((a, t) => a + t.usage.output_tokens, 0) / nCounted) : 0,
    mean_cache_read_tokens: nCounted > 0 ? Math.round(counted.reduce((a, t) => a + t.usage.cache_read_tokens, 0) / nCounted) : 0,
    mean_cache_write_tokens: nCounted > 0 ? Math.round(counted.reduce((a, t) => a + t.usage.cache_write_tokens, 0) / nCounted) : 0,
    mean_wall_ms: nCounted > 0 ? Math.round(counted.reduce((a, t) => a + t.wall_ms, 0) / nCounted) : 0,
    cap_stops: capStops,
    exposure_rates: {
      folding_triggered: rate((t) => t.exposure.folding_triggered),
      folding_or_compact: rate((t) => t.exposure.folding_triggered || t.exposure.counts.context_compact_cleared_calls > 0),
      folding_prefix_preserved: rate((t) => t.exposure.counts.folding_prefix_preserved_turns > 0),
      unfold_called: rate((t) => t.exposure.unfold_called),
      budget_warning_triggered: rate((t) => t.exposure.budget_warning_triggered),
      context_compact_called: rate((t) => t.exposure.context_compact_called),
      gskills_resolved: rate((t) => t.exposure.gskills_resolved),
      notes_read: rate((t) => t.exposure.notes_read),
      notes_updated: rate((t) => t.exposure.notes_updated),
      notes_read_or_updated: rate((t) => t.exposure.notes_read || t.exposure.notes_updated),
      lean_review_ran: rate((t) => t.exposure.lean_review_ran),
      stop_gate_checked: rate((t) => t.exposure.stop_gate_checked),
      stop_gate_reminded: rate((t) => t.exposure.stop_gate_reminded),
    },
  };
}

export function computeInteractionDiagnostic(
  model: string,
  trials: readonly Stage0TrialRecord[],
): InteractionDiagnostic {
  const byArm = (arm: ArmPresetName) => aggregateArmTrials(model, arm, trials.filter((t) => t.arm === arm));
  const plain = byArm('plain');
  const folding = byArm('folding');
  const mr = byArm('memory-review');
  const full = byArm('full-stack');

  const deltaF =
    folding.solve_rate !== null && plain.solve_rate !== null
      ? Number((folding.solve_rate - plain.solve_rate).toFixed(4))
      : null;
  const deltaMR =
    mr.solve_rate !== null && plain.solve_rate !== null
      ? Number((mr.solve_rate - plain.solve_rate).toFixed(4))
      : null;
  const expectedAdditive =
    plain.solve_rate !== null && deltaF !== null && deltaMR !== null
      ? Number(Math.min(1, Math.max(0, plain.solve_rate + deltaF + deltaMR)).toFixed(4))
      : null;
  const residualDelta =
    full.solve_rate !== null && expectedAdditive !== null
      ? Number((full.solve_rate - expectedAdditive).toFixed(4))
      : null;

  // Group collisions strictly by (model, task_id) using the same observed 'ok' predicate as solve_rate.
  const countedTrials = trials.filter((t) => t.status === 'ok' && t.usage.cap_refused === 0 && !t.error);
  const modelNames = [...new Set(countedTrials.map((t) => t.model))].sort();
  const taskIds = [...new Set(countedTrials.map((t) => t.task_id))].sort();
  const collisionTasks: InteractionDiagnostic['collision_tasks'] = [];
  for (const m of modelNames) {
    for (const tid of taskIds) {
      const get = (arm: ArmPresetName) => countedTrials.find((t) => t.model === m && t.task_id === tid && t.arm === arm);
      const tFull = get('full-stack');
      const tMr = get('memory-review');
      const tF = get('folding');
      const tP = get('plain');
      if (tFull && !tFull.grade.passed && (tMr?.grade.passed || tF?.grade.passed || tP?.grade.passed)) {
        collisionTasks.push({
          model: m,
          task_id: tid,
          full_passed: false,
          mr_passed: Boolean(tMr?.grade.passed),
          folding_passed: Boolean(tF?.grade.passed),
          plain_passed: Boolean(tP?.grade.passed),
          full_failed_checks: tFull.grade.checks.filter((c) => !c.passed).map((c) => c.id),
        });
      }
    }
  }

  return {
    model,
    plain_solve_rate: plain.solve_rate,
    folding_solve_rate: folding.solve_rate,
    memory_review_solve_rate: mr.solve_rate,
    full_stack_solve_rate: full.solve_rate,
    delta_folding: deltaF,
    delta_memory_review: deltaMR,
    expected_additive_solve_rate: expectedAdditive,
    full_stack_residual_solve_delta: residualDelta,
    residual_note: 'Combines gskills main effect and multi-layer interactions; isolate pure interaction with a +F+M+R arm in full prereg.',
    full_beats_plain:
      full.solve_rate !== null && plain.solve_rate !== null ? full.solve_rate > plain.solve_rate : null,
    full_beats_or_ties_each_layer:
      full.solve_rate !== null && folding.solve_rate !== null && mr.solve_rate !== null
        ? full.solve_rate >= folding.solve_rate && full.solve_rate >= mr.solve_rate
        : null,
    cost_per_solve_plain: plain.cost_per_solved_usd,
    cost_per_solve_folding: folding.cost_per_solved_usd,
    cost_per_solve_memory_review: mr.cost_per_solved_usd,
    cost_per_solve_full_stack: full.cost_per_solved_usd,
    cost_ratio_full_vs_mr:
      full.cost_per_solved_usd !== null && mr.cost_per_solved_usd !== null && mr.cost_per_solved_usd > 0
        ? Number((full.cost_per_solved_usd / mr.cost_per_solved_usd).toFixed(4))
        : null,
    cost_ratio_folding_vs_plain:
      folding.mean_usd_per_trial > 0 && plain.mean_usd_per_trial > 0
        ? Number((folding.mean_usd_per_trial / plain.mean_usd_per_trial).toFixed(4))
        : null,
    collision_tasks: collisionTasks,
  };
}

export function resolveProviderKeyEnv(canonicalModel: string): {
  provider: ProviderName;
  model: string;
  envVar: string;
} {
  const idx = canonicalModel.indexOf(':');
  if (idx <= 0 || idx === canonicalModel.length - 1) {
    throw new Error(`Invalid canonical model ${JSON.stringify(canonicalModel)}: expected provider:model`);
  }
  const provider = canonicalModel.slice(0, idx) as ProviderName;
  const model = canonicalModel.slice(idx + 1).trim();
  const envVar = KEY_ENV[provider];
  if (!envVar || !model) {
    throw new Error(`Unsupported model provider ${JSON.stringify(provider)} in ${JSON.stringify(canonicalModel)}`);
  }
  return { provider, model, envVar };
}

export function buildPiModelsJson(
  canonicalModel: string,
  proxyBaseUrl: string,
  maxTokens: number,
): { providerArg: string; modelArg: string; json: Record<string, unknown> } {
  const { provider, model: modelName } = resolveProviderKeyEnv(canonicalModel);

  if (provider === 'anthropic') {
    return {
      providerArg: 'anthropic',
      modelArg: modelName,
      json: {
        providers: {
          anthropic: {
            baseUrl: `${proxyBaseUrl}/anthropic`,
            apiKey: '$HE_MODEL_API_KEY',
            ...piAnthropicModel(modelName, maxTokens),
          },
        },
      },
    };
  }

  if (provider === 'google') {
    return {
      providerArg: 'ideal-google',
      modelArg: modelName,
      json: {
        providers: {
          'ideal-google': {
            baseUrl: `${proxyBaseUrl}/google/v1beta`,
            apiKey: '$HE_MODEL_API_KEY',
            api: 'google-generative-ai',
            models: [
              {
                id: modelName,
                reasoning: true,
                contextWindow: 1_048_576,
                maxTokens,
                thinkingLevelMap: {
                  off: null,
                  minimal: null,
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                  xhigh: null,
                  max: null,
                },
              },
            ],
          },
        },
      },
    };
  }

  if (provider === 'openai') {
    return {
      providerArg: 'openai',
      modelArg: modelName,
      json: {
        providers: {
          openai: {
            baseUrl: `${proxyBaseUrl}/openai/v1`,
            apiKey: '$HE_MODEL_API_KEY',
            modelOverrides: {
              [modelName]: {
                maxTokens,
                compat: { supportsMidConvoEffort: false },
              },
            },
          },
        },
      },
    };
  }

  if (provider === 'openrouter') {
    return {
      providerArg: 'openrouter',
      modelArg: modelName,
      json: {
        providers: {
          openrouter: {
            baseUrl: `${proxyBaseUrl}/openrouter/v1`,
            apiKey: '$HE_MODEL_API_KEY',
            modelOverrides: {
              [modelName]: {
                maxTokens,
              },
            },
          },
        },
      },
    };
  }

  if (provider === 'xai' || provider === 'particle') {
    return {
      providerArg: provider,
      modelArg: modelName,
      json: {
        providers: {
          [provider]: {
            baseUrl: `${proxyBaseUrl}/${provider}/v1`,
            apiKey: '$HE_MODEL_API_KEY',
            api: 'openai-completions',
            models: [
              {
                id: modelName,
                name: modelName,
                reasoning: true,
                input: ['text'],
                contextWindow: 1_048_576,
                maxTokens,
                compat: {
                  maxTokensField: 'max_completion_tokens',
                  supportsUsageInStreaming: true,
                  supportsReasoningEffort: true,
                },
              },
            ],
          },
        },
      },
    };
  }

  throw new Error(`Unsupported model provider for Ideal Harness Stage-0: ${canonicalModel}`);
}

function parsePiStreamOutcome(stdout: string): { stopReason: string | null; errorDetail: string | null } {
  let lastStop: string | null = null;
  let lastErr: string | null = null;
  for (const line of stdout.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    try {
      const ev = JSON.parse(line) as any;
      if (ev?.type === 'message_end' && ev?.message?.role === 'assistant') {
        lastStop = typeof ev.message.stopReason === 'string' ? ev.message.stopReason : lastStop;
        if (typeof ev.message.errorMessage === 'string' && ev.message.errorMessage) {
          lastErr = ev.message.errorMessage;
        }
      }
    } catch {
      // Ignore non-JSON line.
    }
  }
  return { stopReason: lastStop, errorDetail: lastErr };
}

function summarizeUsageLines(lines: readonly UsageLine[]): TrialUsageSummary {
  let requests = 0;
  let refused = 0;
  let capRefused = 0;
  let failed = 0;
  let usd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let maxInputTokens = 0;

  for (const l of lines) {
    requests += 1;
    if (l.outcome === 'refused') {
      refused += 1;
      if (isCapRefusal(l)) capRefused += 1;
    } else if (l.outcome === 'failed') {
      failed += 1;
    }
    if (typeof l.actual_usd === 'number' && Number.isFinite(l.actual_usd)) usd += l.actual_usd;
    const inp = Number(l.input_tokens ?? 0) || 0;
    const out = Number(l.output_tokens ?? 0) || 0;
    const cr = Number(l.cached_tokens ?? 0) || 0;
    const cw = Number(l.cache_write_tokens ?? 0) || 0;
    const totalCtx = Math.max(inp, cr);
    inputTokens += totalCtx;
    outputTokens += out;
    cacheReadTokens += cr;
    cacheWriteTokens += cw;
    if (totalCtx > maxInputTokens) maxInputTokens = totalCtx;
  }

  return {
    requests,
    refused,
    cap_refused: capRefused,
    failed,
    usd: Number(usd.toFixed(6)),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    max_input_tokens: maxInputTokens,
  };
}

function combineUsageSummaries(a: TrialUsageSummary, b: TrialUsageSummary): TrialUsageSummary {
  return {
    requests: a.requests + b.requests,
    refused: a.refused + b.refused,
    cap_refused: a.cap_refused + b.cap_refused,
    failed: a.failed + b.failed,
    usd: Number((a.usd + b.usd).toFixed(6)),
    input_tokens: a.input_tokens + b.input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    cache_read_tokens: a.cache_read_tokens + b.cache_read_tokens,
    cache_write_tokens: a.cache_write_tokens + b.cache_write_tokens,
    max_input_tokens: Math.max(a.max_input_tokens, b.max_input_tokens),
  };
}

function startMockProviderServer(host: string): { url: string; stop: () => void } {
  let reqSeq = 0;
  const srv = Bun.serve({
    hostname: host,
    port: 0,
    async fetch(req) {
      reqSeq += 1;
      const url = new URL(req.url);
      let body: any = {};
      try { body = await req.json(); } catch {}
      const wantsStream = body.stream === true || url.pathname.includes('streamGenerateContent');
      const isStopGateCall =
        JSON.stringify(body.tools ?? []).includes('submit_stop_gate_decision');

      if (url.pathname.endsWith('/v1/messages')) {
        const model = typeof body.model === 'string' ? body.model : 'claude-opus-5-5';
        const usage = { input_tokens: 400, output_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
        if (isStopGateCall) {
          return Response.json({
            id: 'msg_' + reqSeq,
            type: 'message',
            role: 'assistant',
            model,
            content: [
              {
                type: 'tool_use',
                id: 'toolu_' + reqSeq,
                name: 'submit_stop_gate_decision',
                input: { decision: 'none', reason: 'Mock verified.', next_step: '' },
              },
            ],
            stop_reason: 'tool_use',
            usage,
          });
        }
        const text = 'Mock completed turn ' + reqSeq;
        if (wantsStream) {
          const chunks = [
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'msg_' + reqSeq, type: 'message', role: 'assistant', model, content: [], usage: { ...usage, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ];
          return new Response(chunks.join(''), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
        }
        return Response.json({ id: 'msg_' + reqSeq, type: 'message', role: 'assistant', model, content: [{ type: 'text', text }], stop_reason: 'end_turn', usage });
      }

      if (url.pathname.endsWith('/v1/chat/completions')) {
        const model = typeof body.model === 'string' ? body.model : 'mock-chat-model';
        const usage = { prompt_tokens: 400, completion_tokens: 40, total_tokens: 440 };
        if (isStopGateCall) {
          return Response.json({
            id: 'chatcmpl_' + reqSeq,
            object: 'chat.completion',
            model,
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_' + reqSeq,
                      type: 'function',
                      function: {
                        name: 'submit_stop_gate_decision',
                        arguments: JSON.stringify({ decision: 'none', reason: 'Mock verified.', next_step: '' }),
                      },
                    },
                  ],
                },
              },
            ],
            usage,
          });
        }
        const text = 'Mock Chat completed turn ' + reqSeq;
        if (wantsStream) {
          const chunks = [
            `data: ${JSON.stringify({ id: 'chatcmpl_' + reqSeq, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: 'chatcmpl_' + reqSeq, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
            'data: [DONE]\n\n',
          ];
          return new Response(chunks.join(''), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
        }
        return Response.json({
          id: 'chatcmpl_' + reqSeq,
          object: 'chat.completion',
          model,
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: text } }],
          usage,
        });
      }

      if (url.pathname.endsWith('/v1/responses')) {
        const usage = { input_tokens: 400, output_tokens: 40, total_tokens: 440 };
        if (isStopGateCall) {
          return Response.json({
            id: 'resp_' + reqSeq,
            status: 'completed',
            output: [
              {
                type: 'function_call',
                name: 'submit_stop_gate_decision',
                arguments: JSON.stringify({ decision: 'none', reason: 'Mock verified.', next_step: '' }),
              },
            ],
            usage,
          });
        }
        const text = 'Mock OpenAI completed turn ' + reqSeq;
        const respObj = {
          id: 'resp_' + reqSeq,
          status: 'completed',
          output: [{ type: 'message', id: 'msg_' + reqSeq, role: 'assistant', content: [{ type: 'output_text', text }] }],
          usage,
        };
        if (wantsStream) {
          const chunks = [
            `event: response.output_text.delta\ndata: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`,
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: respObj })}\n\n`,
          ];
          return new Response(chunks.join(''), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
        }
        return Response.json(respObj);
      }

      // Google Gemini generateContent / streamGenerateContent
      const parts = isStopGateCall
        ? [{ functionCall: { name: 'submit_stop_gate_decision', args: { decision: 'none', reason: 'Mock verified.', next_step: '' } } }]
        : [{ text: 'Mock Gemini completed turn ' + reqSeq }];
      const payload = {
        candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP', index: 0 }],
        usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 40, totalTokenCount: 440, cachedContentTokenCount: 0 },
      };
      if (wantsStream) {
        return new Response(`data: ${JSON.stringify(payload)}\n\n`, {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });
      }
      return Response.json(payload);
    },
  });
  return { url: `http://${host}:${srv.port}`, stop: () => srv.stop(true) };
}

/**
 * Mount ONLY the Pi runtime extension files into containers.
 * Excludes tasks.ts, selftest.ts, and runner.ts so no prompt/grader code exists inside containers.
 */
export function buildContainerRuntimeMounts(idealExtHostDir: string): string[] {
  return [
    '-v', `${join(idealExtHostDir, 'extension.ts')}:/opt/ideal-harness/extension.ts:ro`,
    '-v', `${join(idealExtHostDir, 'exposure.ts')}:/opt/ideal-harness/exposure.ts:ro`,
    '-v', `${join(idealExtHostDir, 'types.ts')}:/opt/ideal-harness/types.ts:ro`,
    '-v', `${join(idealExtHostDir, 'layers')}:/opt/ideal-harness/layers:ro`,
  ];
}

/**
 * Build isolated --network none Docker arguments that execute the ENTIRE task grader
 * (all workspace reads, writes, and Node probes) inside the container, returning bounded JSON
 * so the host process never traverses or follows symlinks inside agent-modified workspaces.
 */
export function buildFullGraderDockerArgs(
  taskId: string,
  workspaceDir: string,
  tasksHostPath: string,
  sandboxImage: string,
  containerName?: string,
  opts: { keepForInspect?: boolean; resources?: ContainerResourceSpec | null; runId?: string } = {},
): string[] {
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const script = [
    'import { STAGE0_TASKS } from "/opt/grader/tasks.ts";',
    `const task = STAGE0_TASKS.find((t) => t.id === ${JSON.stringify(taskId)});`,
    'if (!task) { console.error("unknown task"); process.exit(2); }',
    'const res = task.grade("/workspace");',
    'process.stdout.write(JSON.stringify(res));',
  ].join(' ');
  return [
    'run',
    ...(opts.keepForInspect ? [] : ['--rm']),
    '--init',
    ...(containerName ? ['--name', containerName] : []),
    ...(opts.keepForInspect ? ['--label', 'he.ideal.runner=1', ...(opts.runId ? ['--label', `he.ideal.invocation=${opts.runId}`] : [])] : []),
    ...(opts.resources ? containerResourceDockerArgs(opts.resources) : []),
    '--network',
    'none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    '--user',
    `${uid}:${gid}`,
    '-v',
    `${tasksHostPath}:/opt/grader/tasks.ts:ro`,
    '-v',
    `${workspaceDir}:/workspace:rw`,
    '-w',
    '/workspace',
    '-e',
    'HOME=/tmp',
    '-e',
    'NODE_ENV=test',
    '-e',
    'TZ=UTC',
    '--entrypoint',
    'node',
    sandboxImage,
    '--input-type=module',
    '-e',
    script,
  ];
}

export async function gradeTaskInContainer(
  taskId: string,
  workspaceDir: string,
  sandboxImage: string,
  timeoutMs = 45_000,
  resources?: ContainerResourceSpec | null,
  runId?: string,
): Promise<TaskGradeResult> {
  const tasksHostPath = join(REPO_ROOT, 'scripts', 'ideal-harness', 'tasks.ts');
  const containerName = `he-ideal-grade-${randomBytes(6).toString('hex')}`;
  const effectiveResources = resources === undefined ? computeContainerResources({ floorMemMb: DEFAULT_RUNNER_FLOOR_MEM_MB }) : resources;
  const args = buildFullGraderDockerArgs(taskId, workspaceDir, tasksHostPath, sandboxImage, containerName, {
    keepForInspect: true,
    resources: effectiveResources,
    runId,
  });
  const env = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? '/root',
  };

  return await new Promise<TaskGradeResult>((resolvePromise, rejectPromise) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    const maxBytes = 1024 * 1024;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (err: Error | null, value?: TaskGradeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (err) rejectPromise(err);
      else resolvePromise(value!);
    };

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < maxBytes) stdout += chunk.toString('utf8').slice(0, maxBytes - stdout.length);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < maxBytes) stderr += chunk.toString('utf8').slice(0, maxBytes - stderr.length);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      const killer = spawn('docker', ['kill', containerName], { stdio: 'ignore', env });
      killer.unref?.();
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 5_000);
    }, timeoutMs);

    child.on('error', (err) => {
      finish(new Error(`sandbox grader spawn failed: ${err.message}`));
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      void (async () => {
        let oom = false;
        try {
          oom = await inspectContainerOom(containerName);
        } catch {}
        await removeContainerAsync(containerName, env);
        if (oom) {
          finish(new SandboxGraderOomError(containerName));
          return;
        }
        if (timedOut) {
          finish(new Error(`sandbox grader timed out after ${timeoutMs}ms (killed ${containerName})`));
          return;
        }
        if (code !== 0) {
          finish(new Error(`sandbox grader exited ${code}: ${(stderr || stdout || '').trim().slice(0, 400)}`));
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as TaskGradeResult;
          if (!parsed || typeof parsed.passed !== 'boolean' || !Array.isArray(parsed.checks)) {
            finish(new Error('sandbox grader returned malformed grade JSON'));
            return;
          }
          finish(null, parsed);
        } catch (err) {
          finish(new Error(`sandbox grader returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`));
        }
      })();
    });
  });
}

/** Typed error raised exclusively when docker inspect reports OOMKilled=true on the sandbox grader container. */
export class SandboxGraderOomError extends Error {
  readonly oomKilled = true;
  constructor(containerName: string) {
    super(`sandbox grader OOMKilled=true (${containerName})`);
    this.name = 'SandboxGraderOomError';
  }
}

const pendingContainerRemovals = new Set<string>();

/** Remove a container asynchronously without stalling the shared metering proxy loop; record failed removals for retry. */
async function removeContainerAsync(
  containerName: string,
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<boolean> {
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ok) pendingContainerRemovals.delete(containerName);
      else pendingContainerRemovals.add(containerName);
      resolvePromise(ok);
    };
    const child = spawn('docker', ['rm', '-f', containerName], { stdio: 'ignore', env });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      done(false);
    }, timeoutMs);
    child.on('error', () => done(false));
    child.on('close', (code) => done(code === 0));
  });
}

async function flushPendingContainerRemovals(invocationId?: string): Promise<void> {
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/root' };
  for (const name of [...pendingContainerRemovals]) {
    await removeContainerAsync(name, env, 15_000);
  }
  // Remove only containers owned by this specific invocation UUID (never touch concurrent runs sharing --run-id).
  if (!invocationId) return;
  const listed = spawnSync('docker', ['ps', '-aq', '--filter', `label=he.ideal.invocation=${invocationId}`], {
    encoding: 'utf8',
    env,
    timeout: 15_000,
  });
  if (listed.status === 0 && listed.stdout) {
    for (const cid of listed.stdout.trim().split(/\s+/).filter(Boolean)) {
      await removeContainerAsync(cid, env, 15_000);
    }
  }
}

const SNAPSHOT_CHUNK_BYTES = 64 * 1024;
const SNAPSHOT_DEFAULT_MAX_FILES = 10_000;
const SNAPSHOT_DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
const SNAPSHOT_DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const SNAPSHOT_DEFAULT_MAX_WALL_MS = 5_000;
export const SNAPSHOT_TRUNCATED_KEY = '__snapshot_truncated__';

export interface WorkspaceSnapshotLimits {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxWallMs?: number;
}

/**
 * Snapshot relative file digests under a task workspace asynchronously using streaming opendir
 * and strict time, traversal-entry, per-file, and total-byte bounds so large/sparse build
 * artifacts never stall the proxy event loop.
 */
export async function snapshotWorkspaceDigests(
  rootDir: string,
  limits: WorkspaceSnapshotLimits = {},
): Promise<Map<string, string>> {
  const maxFiles = limits.maxFiles ?? SNAPSHOT_DEFAULT_MAX_FILES;
  const maxFileBytes = limits.maxFileBytes ?? SNAPSHOT_DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? SNAPSHOT_DEFAULT_MAX_TOTAL_BYTES;
  const maxWallMs = limits.maxWallMs ?? SNAPSHOT_DEFAULT_MAX_WALL_MS;
  const deadline = Date.now() + maxWallMs;

  const out = new Map<string, string>();
  const buf = Buffer.allocUnsafe(SNAPSHOT_CHUNK_BYTES);
  let entriesSeen = 0;
  let totalHashedBytes = 0;
  let truncatedReason: string | null = null;

  const walk = async (dir: string, prefix: string): Promise<void> => {
    if (truncatedReason) return;
    if (Date.now() > deadline) {
      truncatedReason = 'wall_ms';
      return;
    }
    let dh: Awaited<ReturnType<typeof fsp.opendir>> | null = null;
    try {
      dh = await fsp.opendir(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
      out.set(prefix ? `${prefix}/__unreadable_dir__` : '__unreadable_dir__', `unreadable:${code}`);
      return;
    }
    try {
      for await (const ent of dh) {
        if (truncatedReason) return;
        if (Date.now() > deadline) {
          truncatedReason = 'wall_ms';
          return;
        }
        if (entriesSeen >= maxFiles) {
          truncatedReason = 'max_files';
          return;
        }
        entriesSeen += 1;
        const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
        const full = join(dir, ent.name);
        if (ent.isSymbolicLink()) {
          try {
            out.set(rel, `link:${await fsp.readlink(full)}`);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
            out.set(rel, `unreadable:${code}`);
          }
          continue;
        }
        if (ent.isDirectory()) {
          await walk(full, rel);
        } else if (ent.isFile()) {
          let st;
          try {
            st = await fsp.lstat(full);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
            out.set(rel, `unreadable:${code}`);
            continue;
          }
          if (st.isSymbolicLink()) {
            try {
              out.set(rel, `link:${await fsp.readlink(full)}`);
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
              out.set(rel, `unreadable:${code}`);
            }
            continue;
          }
          const execPrefix = (st.mode & 0o111) !== 0 ? 'x:' : '';
          // Stat-only fingerprint for oversized files or once total hashed bytes budget is exhausted (O(1) on sparse artifacts).
          if (st.size > maxFileBytes || totalHashedBytes + st.size > maxTotalBytes) {
            out.set(rel, `${execPrefix}stat:${st.size}:${Math.trunc(st.mtimeMs)}`);
            continue;
          }
          let fh: fsp.FileHandle | null = null;
          try {
            const h = createHash('sha256');
            fh = await fsp.open(full, 'r');
            let fileRead = 0;
            let exceeded = false;
            for (;;) {
              if (Date.now() > deadline) {
                truncatedReason = 'wall_ms';
                exceeded = true;
                break;
              }
              const remaining = Math.min(SNAPSHOT_CHUNK_BYTES, maxFileBytes - fileRead, maxTotalBytes - totalHashedBytes);
              if (remaining <= 0) {
                exceeded = true;
                break;
              }
              const { bytesRead } = await fh.read(buf, 0, remaining, null);
              if (bytesRead <= 0) break;
              h.update(bytesRead === SNAPSHOT_CHUNK_BYTES ? buf : buf.subarray(0, bytesRead));
              fileRead += bytesRead;
              totalHashedBytes += bytesRead;
            }
            out.set(rel, exceeded ? `${execPrefix}stat:${st.size}:${Math.trunc(st.mtimeMs)}` : `${execPrefix}${h.digest('hex')}`);
          } catch (err) {
            const code = (err as NodeJS.ErrnoException)?.code ?? 'ERR';
            out.set(rel, `unreadable:${code}`);
          } finally {
            if (fh !== null) {
              try { await fh.close(); } catch {}
            }
          }
        }
      }
    } finally {
      try { await dh.close(); } catch {}
    }
  };
  await walk(rootDir, '');
  if (truncatedReason) {
    out.set(SNAPSHOT_TRUNCATED_KEY, `${truncatedReason}:${entriesSeen}`);
  }
  return out;
}

/**
 * Copy a workspace directory asynchronously using streaming opendir with strict traversal-entry,
 * per-file byte, total byte, and wall-clock limits so Session-1 checkpoint copies cannot stall
 * or exhaust the shared metering proxy process.
 */
export async function copyWorkspaceBounded(
  srcDir: string,
  dstDir: string,
  limits: WorkspaceSnapshotLimits = {},
): Promise<void> {
  const maxFiles = limits.maxFiles ?? SNAPSHOT_DEFAULT_MAX_FILES;
  const maxFileBytes = limits.maxFileBytes ?? SNAPSHOT_DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? SNAPSHOT_DEFAULT_MAX_TOTAL_BYTES;
  const maxWallMs = limits.maxWallMs ?? SNAPSHOT_DEFAULT_MAX_WALL_MS;
  const deadline = Date.now() + maxWallMs;

  let entriesSeen = 0;
  let totalBytes = 0;

  const walkCopy = async (curSrc: string, curDst: string): Promise<void> => {
    if (Date.now() > deadline) {
      throw new Error(`checkpoint_copy_limit_exceeded:wall_ms>${maxWallMs}`);
    }
    await fsp.mkdir(curDst, { recursive: true });
    const dh = await fsp.opendir(curSrc);
    try {
      for await (const ent of dh) {
        if (Date.now() > deadline) {
          throw new Error(`checkpoint_copy_limit_exceeded:wall_ms>${maxWallMs}`);
        }
        if (entriesSeen >= maxFiles) {
          throw new Error(`checkpoint_copy_limit_exceeded:max_files>${maxFiles}`);
        }
        entriesSeen += 1;
        const from = join(curSrc, ent.name);
        const to = join(curDst, ent.name);
        if (ent.isSymbolicLink()) {
          const target = await fsp.readlink(from);
          await fsp.symlink(target, to);
          continue;
        }
        if (ent.isDirectory()) {
          await walkCopy(from, to);
        } else if (ent.isFile()) {
          const st = await fsp.lstat(from);
          if (st.isSymbolicLink()) {
            const target = await fsp.readlink(from);
            await fsp.symlink(target, to);
            continue;
          }
          if (st.size > maxFileBytes) {
            throw new Error(`checkpoint_copy_limit_exceeded:file_bytes>${maxFileBytes}`);
          }
          if (totalBytes + st.size > maxTotalBytes) {
            throw new Error(`checkpoint_copy_limit_exceeded:total_bytes>${maxTotalBytes}`);
          }
          await fsp.copyFile(from, to);
          totalBytes += st.size;
        }
      }
    } finally {
      try { await dh.close(); } catch {}
    }
  };
  await walkCopy(srcDir, dstDir);
}

/** Count added, modified, or deleted workspace files between two snapshots; returns null when either snapshot truncated. */
export function countWorkspaceChangedFiles(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): number | null {
  if (before.has(SNAPSHOT_TRUNCATED_KEY) || after.has(SNAPSHOT_TRUNCATED_KEY)) {
    return null;
  }
  let changed = 0;
  for (const [rel, hash] of after) {
    if (before.get(rel) !== hash) changed += 1;
  }
  for (const rel of before.keys()) {
    if (!after.has(rel)) changed += 1;
  }
  return changed;
}

async function runPiContainerSession(opts: {
  image: string;
  networkName: string;
  gateway: string;
  workspaceDir: string;
  stateDir: string;
  gskillsRepoDir: string | null;
  providerArg: string;
  modelArg: string;
  sessionNumber: 1 | 2;
  sessionId: string;
  flags: IdealHarnessFlags;
  stopGateCli?: { model?: string; effort?: StopGateEffort; maxReminds?: number };
  idealConfigJson: string;
  proxyToken: string;
  stopGateProxyToken?: string;
  prompt: string;
  timeoutSec: number;
  logFile: string;
  resources?: ContainerResourceSpec | null;
  runId?: string;
}): Promise<SessionRunResult> {
  const t0 = Date.now();
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const idealExtHostDir = join(REPO_ROOT, 'scripts', 'ideal-harness');
  const resources = opts.resources === undefined ? computeContainerResources({ floorMemMb: DEFAULT_RUNNER_FLOOR_MEM_MB }) : opts.resources;

  const containerName = `he-ideal-${randomBytes(6).toString('hex')}`;
  // Omit --rm so State.OOMKilled can be inspected on exit before explicit docker rm -f cleanup.
  const dockerArgs = [
    'run',
    '--init',
    '--name',
    containerName,
    '--label',
    'he.ideal.runner=1',
    ...(opts.runId ? ['--label', `he.ideal.invocation=${opts.runId}`] : []),
    ...(resources ? containerResourceDockerArgs(resources) : []),
    '--user',
    `${uid}:${gid}`,
    '--network',
    opts.networkName,
    '--add-host',
    `host.docker.internal:${opts.gateway}`,
    '-w',
    '/workspace',
    '-v',
    `${opts.workspaceDir}:/workspace:rw`,
    '-v',
    `${opts.stateDir}:/harness-state:rw`,
    ...buildContainerRuntimeMounts(idealExtHostDir),
  ];

  // Mount offline gskills repo read-only ONLY when flags.gskills is true!
  if (opts.flags.gskills && opts.gskillsRepoDir && existsSync(opts.gskillsRepoDir)) {
    dockerArgs.push('-v', `${opts.gskillsRepoDir}:/opt/gskills-repo:ro`);
  }

  dockerArgs.push(
    '-e', 'HOME=/harness-state',
    '-e', 'PI_CODING_AGENT_DIR=/harness-state/pi/agent',
    '-e', 'PI_OFFLINE=1',
    '-e', 'PI_SKIP_VERSION_CHECK=1',
    '-e', 'PI_TELEMETRY=0',
    '-e', 'CI=1',
    '-e', 'TERM=dumb',
    '-e', 'NO_COLOR=1',
    '-e', 'TZ=UTC',
    '-e', `HE_MODEL_API_KEY=${opts.proxyToken}`,
    ...(opts.stopGateProxyToken ? ['-e', `HE_STOP_GATE_API_KEY=${opts.stopGateProxyToken}`] : []),
    '-e', `HE_IDEAL_HARNESS_CONFIG=${opts.idealConfigJson}`,
    '--entrypoint', '/opt/harness/node_modules/.bin/pi',
    opts.image,
    '--mode', 'json',
    '--provider', opts.providerArg,
    '--model', opts.modelArg,
    '--thinking', 'medium',
    '--session-dir', '/harness-state/pi/sessions',
    '--session-id', opts.sessionId,
    '-e', '/opt/ideal-harness/extension.ts',
    ...flagsToCliArgs(opts.flags, opts.stopGateCli),
    '--',
    opts.prompt,
  );

  return await new Promise<SessionRunResult>((resolvePromise) => {
    const child = spawn('docker', dockerArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/root' },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      const killer = spawn('docker', ['kill', containerName], { stdio: 'ignore' });
      killer.unref?.();
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    }, opts.timeoutSec * 1000);

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      void (async () => {
        let inspected: ContainerInspectInfra | null = null;
        try {
          inspected = await inspectContainerInfra(containerName);
        } catch {}
        await removeContainerAsync(containerName, {
          PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME ?? '/root',
        });
        try {
          writeFileSync(opts.logFile, stdout + (stderr ? `\n--- STDERR ---\n${stderr}` : ''), 'utf8');
        } catch {}
        const { stopReason, errorDetail } = parsePiStreamOutcome(stdout);
        const oomKilled = inspected ? inspected.oom_killed : null;
        const oomDetail = oomKilled === true ? `container OOMKilled=true (${containerName})` : null;
        resolvePromise({
          session: opts.sessionNumber,
          session_id: opts.sessionId,
          exit_code: timedOut ? 124 : (code ?? 2),
          timed_out: timedOut,
          oom_killed: oomKilled,
          observed_infra: inspected,
          wall_ms: Date.now() - t0,
          stop_reason: stopReason,
          error_detail: oomDetail ?? errorDetail ?? (stderr.trim() ? stderr.trim().slice(0, 400) : null),
        });
      })();
    });
  });
}

export interface RunStage0Options {
  outDir: string;
  runId?: string;
  capUsd?: number;
  models?: readonly string[];
  arms?: readonly ArmPresetName[];
  taskIds?: readonly string[];
  concurrency?: number;
  sessionTimeoutSec?: number;
  maxOutputTokens?: number;
  foldingBudgetTokens?: number;
  foldingTriggerRatio?: number;
  stopGateModel?: string;
  stopGateEffort?: StopGateEffort;
  stopGateMaxReminds?: number;
  image?: string;
  gskillsRepoDir?: string;
  mock?: boolean;
  skipPreflight?: boolean;
}

export async function runStage0Ablation(options: RunStage0Options): Promise<Stage0RunSummary> {
  const startedAt = new Date().toISOString();
  const runId = options.runId ?? `ideal-stage0-${Date.now()}`;
  const capUsd = options.capUsd ?? DEFAULT_STAGE0_CAP_USD;
  const models = [...(options.models ?? DEFAULT_STAGE0_MODELS)];
  const arms = [...(options.arms ?? DEFAULT_STAGE0_ARMS)];
  const tasks: IdealTaskSpec[] = options.taskIds
    ? STAGE0_TASKS.filter((t) => options.taskIds!.includes(t.id))
    : [...STAGE0_TASKS];
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 4));
  const explicitSessionTimeoutSec = options.sessionTimeoutSec;
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_STAGE0_MAX_OUTPUT_TOKENS;
  const containerResources = computeContainerResources({ floorMemMb: DEFAULT_RUNNER_FLOOR_MEM_MB });
  const foldingBudgetTokens = options.foldingBudgetTokens ?? DEFAULT_FOLDING_BUDGET_TOKENS;
  const foldingTriggerRatio = options.foldingTriggerRatio ?? DEFAULT_FOLDING_CONFIG.triggerRatio;
  const stopGateModel = options.stopGateModel?.trim() || undefined;
  const stopGateEffort: StopGateEffort = options.stopGateEffort ?? DEFAULT_STOP_GATE_CONFIG.effort;
  const stopGateMaxReminds = options.stopGateMaxReminds ?? DEFAULT_STOP_GATE_CONFIG.maxReminds;
  const image = options.image ?? DEFAULT_PI_IMAGE;
  const mock = Boolean(options.mock);
  const gskillsRepoDir = options.gskillsRepoDir ?? join(homedir(), '.gskills', 'repo');

  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error('capUsd must be positive');
  if (!Number.isInteger(stopGateMaxReminds) || stopGateMaxReminds < 0 || stopGateMaxReminds > 5) {
    throw new Error(`stopGateMaxReminds must be an integer between 0 and 5 (got ${String(stopGateMaxReminds)})`);
  }
  const anyStopGateArm = arms.some((a) => ARM_PRESETS[a]?.stopGate);
  const allAuthorizedModels = [...new Set([...models, ...(anyStopGateArm && stopGateModel ? [stopGateModel] : [])])];
  for (const m of allAuthorizedModels) {
    resolveProviderKeyEnv(m);
    if (!canonicalLookup(m)) throw new Error(`Model ${m} is not priced in runner/pricing/model-pricing.ts`);
  }
  if (anyStopGateArm) {
    const obsModelsToValidate = stopGateModel ? [stopGateModel] : models;
    for (const om of obsModelsToValidate) {
      parseStopGateModelSpec(om);
    }
  }

  interface JobItem {
    model: string;
    arm: ArmPresetName;
    task: IdealTaskSpec;
    trialId: string;
    index: number;
  }
  const jobs: JobItem[] = [];
  const seenTrialIds = new Set<string>();
  let jobIdx = 0;
  for (const model of models) {
    const modelSlug = model.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
    for (const arm of arms) {
      if (!(arm in ARM_PRESETS)) throw new Error(`Unknown arm preset: ${arm}`);
      for (const task of tasks) {
        const trialId = `${modelSlug}__${arm}__${task.id}`;
        if (seenTrialIds.has(trialId)) {
          throw new Error(`Duplicate planned trial ID: ${trialId} (remove duplicate models/arms/tasks)`);
        }
        seenTrialIds.add(trialId);
        jobs.push({ model, arm, task, trialId, index: jobIdx++ });
      }
    }
  }

  if (existsSync(options.outDir) && readdirSync(options.outDir).length > 0) {
    throw new Error(`Refusing to run into non-empty output directory: ${options.outDir}`);
  }
  mkdirSync(options.outDir, { recursive: true });
  const ledgerDir = join(options.outDir, 'budget');
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = join(ledgerDir, 'ledger.sqlite');
  const usageLogPath = join(options.outDir, 'proxy-usage.ndjson');

  // Gate 1: Keyless planted-bug selftest (R152)
  const selfReport = await runIdealHarnessSelftest();
  writeFileSync(join(options.outDir, 'selftest.json'), JSON.stringify(selfReport, null, 2) + '\n');
  if (!selfReport.ok) {
    throw new Error(`Keyless selftest failed (${selfReport.failed} failures); refusing to run Stage-0.`);
  }

  // Authorize a single shared run lease up front so live API preflight and trial traffic share ONE cap.
  BudgetRun.openLease({
    runId,
    leaseUsd: capUsd,
    ledgerPath,
    maxOutputTokens,
    newRun: true,
    allowGrow: false,
    runner: 'metering-proxy',
  });

  // Gate 2: 1-call live API preflight (R152) on live runs, debited directly against this run's authorized lease
  let preflightUsd = 0;
  if (!mock && !options.skipPreflight) {
    const byEnvVar = new Map<string, ApiPreflightTarget>();
    for (const m of allAuthorizedModels) {
      const { provider, model, envVar } = resolveProviderKeyEnv(m);
      if (!byEnvVar.has(envVar)) {
        byEnvVar.set(envVar, {
          provider,
          env_var: envVar,
          model,
          kind: 'chat',
        });
      }
    }
    const targets: ApiPreflightTarget[] = [...byEnvVar.values()];
    const pf = await runApiPreflight({
      targets,
      ledgerPath,
      joinRunId: runId,
      maxBudgetUsd: capUsd,
      timeoutMs: 30_000,
    });
    writeFileSync(join(options.outDir, 'api-preflight.json'), JSON.stringify(pf, null, 2) + '\n');
    preflightUsd = pf.ledger.spent_usd;
    if (!pf.ok) {
      try { closeRun(ledgerPath, runId); } catch {}
      throw new Error(`API preflight failed: ${pf.probes.filter((p) => !p.ok).map((p) => `${p.provider}:${p.error_summary}`).join('; ')}`);
    }
  }

  // Gate 3: Ensure isolated --internal Docker network (zero outbound internet, zero DNS, zero ICC)
  const invocationId = randomUUID();
  const netName = `he-ideal-net-${randomBytes(4).toString('hex')}`;
  const net = await ensureInternalNetwork(netName);

  // Start optional local mock upstream or verify real host keys
  let mockUpstream: { url: string; stop: () => void } | null = null;
  let upstreamMap: Partial<Record<ProviderName, string>> = {};
  const proxyEnv: Record<string, string | undefined> = {};
  if (mock) {
    mockUpstream = startMockProviderServer(net.gateway);
    for (const m of allAuthorizedModels) {
      const { provider, envVar } = resolveProviderKeyEnv(m);
      upstreamMap[provider] = mockUpstream.url;
      proxyEnv[envVar] = `mock-${provider}-key`;
    }
  } else {
    for (const m of allAuthorizedModels) {
      const { envVar } = resolveProviderKeyEnv(m);
      if (!process.env[envVar]) throw new Error(`Missing required API key env var: ${envVar}`);
      proxyEnv[envVar] = process.env[envVar];
    }
  }

  const controlToken = `idealctl-${randomBytes(16).toString('hex')}`;
  const proxy: MeteringProxy = startLeaseProxy(
    {
      host: net.gateway,
      port: 0,
      ledger: ledgerPath,
      leaseUsd: capUsd,
      runId,
      usageLog: usageLogPath,
      allowModels: allAuthorizedModels,
      maxOutputTokens,
      forbiddenMarkers: [],
      streaming: 'meter',
      upstream: upstreamMap,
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
    proxyEnv,
  );
  const proxyControlUrl = `http://${net.gateway}:${proxy.port}`;
  const control = new ProxyControl(proxyControlUrl, controlToken);

  const readUsageForKey = (key: string): UsageLine[] => {
    if (!existsSync(usageLogPath)) return [];
    const out: UsageLine[] = [];
    for (const raw of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw) as UsageLine;
        if (parsed.key === key) out.push(parsed);
      } catch {}
    }
    return out;
  };

  const trials: Stage0TrialRecord[] = new Array(jobs.length);
  let cursor = 0;
  let globalCapStopped = false;

  const runOneJob = async (job: JobItem): Promise<Stage0TrialRecord> => {
    const t0 = Date.now();
    const flags = { ...ARM_PRESETS[job.arm] };
    const armLabel = flagsToArmLabel(flags);
    const trialId = job.trialId;
    const trialDir = join(options.outDir, 'trials', trialId);
    const wsDir = join(trialDir, 'workspace');
    const stateDir = join(trialDir, 'state');
    const logsDir = join(trialDir, 'logs');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    const trialStartedAtUtc = new Date().toISOString();
    job.task.materialize(wsDir);
    const baselineWorkspace = await snapshotWorkspaceDigests(wsDir);

    const slot = `s${job.index}-${randomBytes(3).toString('hex')}`;
    const proxyKey = `${runId}:${trialId}`;
    const token = `tok-${randomBytes(12).toString('hex')}`;
    const containerProxyBase = `http://host.docker.internal:${proxy.port}/${slot}`;
    const modelMaxOut = job.model.startsWith('anthropic:') ? Math.min(maxOutputTokens, 10_240) : maxOutputTokens;
    const jobSessionTimeoutSec =
      explicitSessionTimeoutSec !== undefined
        ? explicitSessionTimeoutSec
        : resolveReasoningTimeoutSec(job.model, 300);
    const reasoningAudit = auditReasoningLimits(job.model, {
      timeoutSec: jobSessionTimeoutSec,
      maxOutputTokens: modelMaxOut,
    });
    if (!reasoningAudit.ok) {
      console.warn(`[stage0] ${trialId} reasoning_limit_audit: ${reasoningAudit.warnings.join('; ')}`);
    }
    const modelCfg = buildPiModelsJson(job.model, containerProxyBase, modelMaxOut);

    await control.bind(slot, proxyKey, token, [job.model]);

    let obsSlot: string | null = null;
    let obsProxyKey: string | null = null;
    let obsToken: string | undefined;
    let obsProxyBase: string | undefined;
    const effectiveStopGateModel = stopGateModel ?? job.model;
    if (flags.stopGate) {
      obsSlot = `obs${job.index}-${randomBytes(3).toString('hex')}`;
      obsProxyKey = `${runId}:${trialId}:observer`;
      obsToken = `obstok-${randomBytes(12).toString('hex')}`;
      obsProxyBase = `http://host.docker.internal:${proxy.port}/${obsSlot}`;
      await control.bind(obsSlot, obsProxyKey, obsToken, [effectiveStopGateModel]);
    }

    const sessions: SessionRunResult[] = [];
    const sessionExposureFiles: string[] = [];
    let session1Grade: TaskGradeResult | null = null;
    let session1CheckpointError: string | undefined;
    let trialError: string | undefined;
    let capTruncated = false;
    let graderOomKilled = false;

    try {
      for (const sessionNum of [1, 2] as const) {
        if (globalCapStopped) {
          capTruncated = true;
          break;
        }
        // Completely isolated Pi home, sessions dir, fold store, and exposure log per session:
        // Session 2 only sees /workspace and physically cannot access Session 1's transcript.
        const sessionStateDir = join(stateDir, `s${sessionNum}`);
        mkdirSync(join(sessionStateDir, 'pi', 'agent'), { recursive: true });
        mkdirSync(join(sessionStateDir, 'pi', 'sessions'), { recursive: true });
        writeFileSync(join(sessionStateDir, 'pi', 'agent', 'models.json'), JSON.stringify(modelCfg.json, null, 2) + '\n');
        sessionExposureFiles.push(join(sessionStateDir, 'exposure.jsonl'));

        const sessionId = randomUUID();
        const idealConfig = {
          sessionId,
          workspaceDir: '/workspace',
          exposureLogPath: '/harness-state/exposure.jsonl',
          observePassiveNotes: true,
          flags,
          folding: {
            budgetTokens: foldingBudgetTokens,
            triggerRatio: foldingTriggerRatio,
            compactionOnly: true,
            targetRatio: 0.40,
            keepSteps: 2,
            minChars: 600,
            unfoldCap: 12_000,
            cueAt: 0.85,
            overheadTokens: 1_800,
            minSavingsTokens: DEFAULT_FOLDING_CONFIG.minSavingsTokens,
            minSavingsRatio: DEFAULT_FOLDING_CONFIG.minSavingsRatio,
            minHysteresisTokens: DEFAULT_FOLDING_CONFIG.minHysteresisTokens,
            baseDir: '/harness-state',
          },
          gskills: {
            repoDir: '/opt/gskills-repo',
            stateRoot: '/harness-state/gskills-state',
            includeBrain: false,
            topK: 3,
            minScore: 7.0,
          },
          stopGate: {
            model: effectiveStopGateModel,
            effort: stopGateEffort,
            maxReminds: stopGateMaxReminds,
            maxTokens: Math.min(
              maxOutputTokens,
              effectiveStopGateModel.startsWith('google:') ? GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS : 8_000,
            ),
            // Cap stop-gate timeout strictly below the container session budget so fail-open fallback always fires first.
            timeoutMs: Math.min(
              resolveReasoningTimeoutSec(effectiveStopGateModel, 300) * 1000,
              Math.max(30_000, Math.floor(jobSessionTimeoutSec * 1000 * 0.5)),
            ),
            proxyBaseUrl: obsProxyBase,
            apiKeyEnvVar: 'HE_STOP_GATE_API_KEY',
          },
        };

        const res = await runPiContainerSession({
          image,
          networkName: net.name,
          gateway: net.gateway,
          workspaceDir: wsDir,
          stateDir: sessionStateDir,
          gskillsRepoDir: flags.gskills ? gskillsRepoDir : null,
          providerArg: modelCfg.providerArg,
          modelArg: modelCfg.modelArg,
          sessionNumber: sessionNum,
          sessionId,
          flags,
          stopGateCli: flags.stopGate
            ? { model: effectiveStopGateModel, effort: stopGateEffort, maxReminds: stopGateMaxReminds }
            : undefined,
          idealConfigJson: JSON.stringify(idealConfig),
          proxyToken: token,
          stopGateProxyToken: obsToken,
          prompt: sessionNum === 1 ? job.task.session1Prompt : job.task.session2Prompt,
          timeoutSec: jobSessionTimeoutSec,
          logFile: join(logsDir, `session-${sessionNum}.jsonl`),
          resources: containerResources,
          runId: invocationId,
        });
        sessions.push(res);

        const partialMain = summarizeUsageLines(readUsageForKey(proxyKey));
        const partialObs = obsProxyKey ? summarizeUsageLines(readUsageForKey(obsProxyKey)) : null;
        if (partialMain.cap_refused > 0 || (partialObs && partialObs.cap_refused > 0)) {
          globalCapStopped = true;
          break;
        }
        // Once Session 1 dies from OOM (exit_code !== 0), classifyTrialStatus marks infra_error; skip Session 2 spend/lease.
        if (res.oom_killed && res.exit_code !== 0) {
          break;
        }

        // Non-mutating Session-1 checkpoint grade on a bounded async copy of wsDir for Session 1 -> Session 2 regressive_flips.
        // Kept purely diagnostic: checkpoint errors/OOMs record in session1CheckpointError without aborting Session 2 or altering trial status.
        if (sessionNum === 1) {
          const checkpointWs = join(trialDir, 'checkpoint-s1-ws');
          try {
            await fsp.rm(checkpointWs, { recursive: true, force: true });
            await copyWorkspaceBounded(wsDir, checkpointWs);
            session1Grade = await gradeTaskInContainer(job.task.id, checkpointWs, image, 45_000, containerResources, invocationId);
          } catch (err) {
            session1Grade = null;
            session1CheckpointError = err instanceof Error ? err.message : String(err);
          } finally {
            await fsp.rm(checkpointWs, { recursive: true, force: true }).catch(() => {});
          }
        }
      }
    } catch (err) {
      trialError = err instanceof Error ? err.message : String(err);
    } finally {
      try { await control.unbind(slot); } catch {}
      try {
        const mainMeter = await control.finalize(proxyKey, 120_000);
        if (mainMeter && typeof mainMeter.undrained === 'number' && mainMeter.undrained > 0) {
          const msg = `main_meter_undrained:${mainMeter.undrained}`;
          trialError = trialError ? `${trialError}; ${msg}` : msg;
        }
      } catch (err) {
        const msg = `main_finalize_failed:${err instanceof Error ? err.message : String(err)}`;
        trialError = trialError ? `${trialError}; ${msg}` : msg;
      }
      if (obsSlot) { try { await control.unbind(obsSlot); } catch {} }
      if (obsProxyKey) {
        try {
          const obsMeter = await control.finalize(obsProxyKey, 120_000);
          if (obsMeter && typeof obsMeter.undrained === 'number' && obsMeter.undrained > 0) {
            const msg = `observer_meter_undrained:${obsMeter.undrained}`;
            trialError = trialError ? `${trialError}; ${msg}` : msg;
          }
        } catch (err) {
          const msg = `observer_finalize_failed:${err instanceof Error ? err.message : String(err)}`;
          trialError = trialError ? `${trialError}; ${msg}` : msg;
        }
      }
    }

    // Snapshot agent-modified workspace BEFORE running the final grader, which writes probe fixtures (e.g. T1 state/*.json).
    const afterWorkspace = await snapshotWorkspaceDigests(wsDir);
    const changedFiles = countWorkspaceChangedFiles(baselineWorkspace, afterWorkspace);

    let grade: TaskGradeResult;
    try {
      grade = await gradeTaskInContainer(job.task.id, wsDir, image, 45_000, containerResources, invocationId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof SandboxGraderOomError) graderOomKilled = true;
      trialError = trialError ? `${trialError}; grader: ${msg}` : `grader: ${msg}`;
      grade = {
        task_id: job.task.id,
        passed: false,
        passed_checks: 0,
        total_checks: 1,
        score: 0,
        checks: [{ id: 'grader_exception', passed: false, detail: msg }],
      };
    }

    let events: ReturnType<typeof readExposureLog> = [];
    try {
      events = sessionExposureFiles.flatMap((f) => readExposureLog(f));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      trialError = trialError ? `${trialError}; exposure: ${msg}` : `exposure: ${msg}`;
    }
    const exposureFileHost = join(stateDir, 'exposure.jsonl');
    writeFileSync(exposureFileHost, events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''), 'utf8');
    const exposure = aggregateExposureEvents(events, flags);
    // Keep agent execution fail-open, but never count a stop-gate trial whose observer errored on every check as 'ok'.
    if (flags.stopGate && !exposure.stop_gate_checked && exposure.counts.stop_gate_errors > 0) {
      const msg = `stop_gate_observer_failed:errors=${exposure.counts.stop_gate_errors}`;
      trialError = trialError ? `${trialError}; ${msg}` : msg;
    }
    const mainUsage = summarizeUsageLines(readUsageForKey(proxyKey));
    const observerUsage = obsProxyKey ? summarizeUsageLines(readUsageForKey(obsProxyKey)) : undefined;
    const usage = observerUsage ? combineUsageSummaries(mainUsage, observerUsage) : mainUsage;
    const anyOom = graderOomKilled || sessions.some((s) => s.oom_killed === true);
    const status = classifyTrialStatus({
      sessions,
      expectedSessions: 2,
      capRefused: usage.cap_refused,
      capTruncated,
      oomKilled: graderOomKilled,
      trialError,
      mock,
    });

    const checkpoints: CheckCheckpoint[] = [];
    if (session1Grade) {
      checkpoints.push({
        step: 'session-1',
        checks: Object.fromEntries(session1Grade.checks.map((c) => [c.id, c.passed])),
      });
    }
    if (sessions.length >= 2) {
      checkpoints.push({
        step: 'session-2',
        checks: Object.fromEntries(grade.checks.map((c) => [c.id, c.passed])),
      });
    } else if (!session1Grade && sessions.length === 1) {
      checkpoints.push({
        step: 'session-1',
        checks: Object.fromEntries(grade.checks.map((c) => [c.id, c.passed])),
      });
    }
    const trajectory = computeRegressiveFlips(checkpoints);
    const reward = buildIdealHarnessReward(grade, {
      submissionExists: changedFiles === null ? null : changedFiles > 0,
    });
    const wallMs = Date.now() - t0;
    const evalAxes = buildIdealHarnessEvalAxes({
      reward,
      exposure,
      flags,
      sessionsCompleted: sessions.length,
      sessionsPlanned: 2,
      usage,
      wallMs,
      trajectory,
      changedFiles,
    });
    const inspectedSessions = sessions.map((s) => s.observed_infra).filter((x): x is ContainerInspectInfra => x != null);
    const observedMemLimit = inspectedSessions.find((x) => x.container_mem_limit_mb !== null)?.container_mem_limit_mb ?? null;
    const observedMemRes = inspectedSessions.find((x) => x.container_mem_reservation_mb !== null)?.container_mem_reservation_mb ?? null;
    const observedCpus = inspectedSessions.find((x) => x.container_cpus !== null)?.container_cpus ?? null;
    const observedOom: boolean | null =
      graderOomKilled || sessions.some((s) => s.oom_killed === true)
        ? true
        : inspectedSessions.length > 0
          ? false
          : null;
    const infra = buildTrialInfra({
      containerMemLimitMb: observedMemLimit,
      containerMemReservationMb: observedMemRes,
      containerCpus: observedCpus,
      requestedMemLimitMb: containerResources.mem_limit_mb,
      requestedMemReservationMb: containerResources.mem_reservation_mb,
      requestedCpus: containerResources.cpus,
      oomKilled: observedOom,
      inspectError: inspectedSessions.length === 0 && !graderOomKilled ? 'no session container inspected' : null,
      startedAt: trialStartedAtUtc,
    });

    const record: Stage0TrialRecord = {
      trial_id: trialId,
      model: job.model,
      arm: job.arm,
      arm_label: armLabel,
      flags,
      task_id: job.task.id,
      has_unwritten_promise: job.task.hasUnwrittenSession1Promise,
      sessions,
      ...(session1Grade ? { session1_grade: session1Grade } : {}),
      ...(session1CheckpointError ? { session1_checkpoint_error: session1CheckpointError } : {}),
      grade,
      reward,
      trajectory,
      eval_axes: evalAxes,
      infra,
      exposure,
      usage,
      ...(observerUsage ? { observer_usage: observerUsage } : {}),
      wall_ms: wallMs,
      status,
      ...(trialError ? { error: trialError } : {}),
    };

    writeFileSync(join(trialDir, 'reward.json'), JSON.stringify(reward, null, 2) + '\n');
    writeFileSync(join(trialDir, 'trial-result.json'), JSON.stringify(record, null, 2) + '\n');
    console.log(
      `[stage0] ${trialId} pass=${grade.passed} (${grade.passed_checks}/${grade.total_checks}) ` +
        `usd=$${usage.usd.toFixed(4)} fold=${exposure.folding_triggered} unfold=${exposure.unfold_called} ` +
        `gskill=${exposure.gskills_resolved} notes=${exposure.notes_read}/${exposure.notes_updated} rev=${exposure.lean_review_ran} ` +
        `gate=${exposure.counts.stop_gate_calls}/${exposure.counts.stop_gate_reminds} ` +
        `wall=${Math.round(record.wall_ms / 1000)}s`,
    );
    return record;
  };

  try {
    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= jobs.length) return;
        try {
          trials[idx] = await runOneJob(jobs[idx]);
        } catch (err) {
          const j = jobs[idx];
          const msg = err instanceof Error ? err.message : String(err);
          const flags = { ...ARM_PRESETS[j.arm] };
          trials[idx] = {
            trial_id: `${j.model.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}__${j.arm}__${j.task.id}`,
            model: j.model,
            arm: j.arm,
            arm_label: flagsToArmLabel(flags),
            flags,
            task_id: j.task.id,
            has_unwritten_promise: j.task.hasUnwrittenSession1Promise,
            sessions: [],
            grade: {
              task_id: j.task.id,
              passed: false,
              passed_checks: 0,
              total_checks: 1,
              score: 0,
              checks: [{ id: 'worker_exception', passed: false, detail: msg }],
            },
            exposure: aggregateExposureEvents([], flags),
            usage: { requests: 0, refused: 0, cap_refused: 0, failed: 0, usd: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, max_input_tokens: 0 },
            wall_ms: 0,
            status: 'error',
            error: msg,
          };
        }
      }
    });
    await Promise.allSettled(workers);
  } finally {
    await flushPendingContainerRemovals(invocationId).catch(() => {});
    try { proxy.stop(); } catch {}
    try { mockUpstream?.stop(); } catch {}
    try { closeRun(ledgerPath, runId); } catch {}
    spawnSync('docker', ['network', 'rm', net.name], { stdio: 'ignore' });
  }

  // Reconcile proxy usage NDJSON against SQLite ledger to $0.000000
  const allUsageLines: UsageLine[] = [];
  if (existsSync(usageLogPath)) {
    for (const raw of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!raw.trim()) continue;
      try { allUsageLines.push(JSON.parse(raw) as UsageLine); } catch {}
    }
  }
  const proxyUsageUsd = Number(allUsageLines.reduce((a, l) => a + (Number(l.actual_usd ?? 0) || 0), 0).toFixed(6));
  const ledgerVerify = verifyLedger(ledgerPath);
  const ledgerStat = ledgerStatus({ ledgerPath, runId });
  const ledgerCommittedUsd = Number((ledgerStat.run?.committed_usd ?? 0).toFixed(6));
  const expectedCommittedUsd = Number((proxyUsageUsd + preflightUsd).toFixed(6));
  const diffUsd = Number(Math.abs(expectedCommittedUsd - ledgerCommittedUsd).toFixed(6));

  const completedTrials = trials.filter(Boolean);
  const armAggregates: ArmAggregate[] = [];
  for (const model of models) {
    for (const arm of arms) {
      armAggregates.push(aggregateArmTrials(model, arm, completedTrials.filter((t) => t.model === model && t.arm === arm)));
    }
  }
  const pooledAggregates: ArmAggregate[] = arms.map((arm) =>
    aggregateArmTrials('pooled', arm, completedTrials.filter((t) => t.arm === arm)),
  );
  const interactions: InteractionDiagnostic[] = [
    ...models.map((m) => computeInteractionDiagnostic(m, completedTrials.filter((t) => t.model === m))),
    computeInteractionDiagnostic('pooled', completedTrials),
  ];

  // Stage-0 gates (R139): require observed non-cap-stopped, error-free cells on all 4 core arms
  // PLUS any additional explicitly selected arms (such as stop-gate or full-stack-stop-gate).
  const requiredArms: ArmPresetName[] = [
    ...new Set<ArmPresetName>(['plain', 'folding', 'memory-review', 'full-stack', ...arms]),
  ];
  const evaluationGaps: string[] = [];
  for (const m of models) {
    for (const reqArm of requiredArms) {
      const agg = armAggregates.find((a) => a.model === m && a.arm === reqArm);
      if (!agg || agg.n_counted === 0 || agg.n_ok === 0) {
        evaluationGaps.push(`missing_observed_cells:${m}:${reqArm}`);
      } else if (agg.cap_stops > 0) {
        evaluationGaps.push(`cap_stopped_cells:${m}:${reqArm}:${agg.cap_stops}`);
      } else if (agg.errors > 0) {
        evaluationGaps.push(`infra_error_cells:${m}:${reqArm}:${agg.errors}`);
      }
    }
  }
  const evaluated = evaluationGaps.length === 0;

  const plainPooled = pooledAggregates.find((a) => a.arm === 'plain');
  const foldingPooled = pooledAggregates.find((a) => a.arm === 'folding');
  const mrPooled = pooledAggregates.find((a) => a.arm === 'memory-review');
  const fullPooled = pooledAggregates.find((a) => a.arm === 'full-stack');
  const plainRate = plainPooled && plainPooled.n_counted > 0 ? plainPooled.solve_rate : null;
  const plainHeadroomPass = plainRate !== null && plainRate < 0.75;

  const stopGatePooled = pooledAggregates.find((a) => a.arm === 'stop-gate');
  const fullStopGatePooled = pooledAggregates.find((a) => a.arm === 'full-stack-stop-gate');
  const exposureDetails: Record<string, number | null> = {
    folding_arm_triggered: foldingPooled?.exposure_rates.folding_triggered ?? null,
    folding_arm_compact_called: foldingPooled?.exposure_rates.context_compact_called ?? null,
    folding_arm_or_compact: foldingPooled?.exposure_rates.folding_or_compact ?? null,
    folding_arm_prefix_preserved: foldingPooled?.exposure_rates.folding_prefix_preserved ?? null,
    mr_arm_notes_read: mrPooled?.exposure_rates.notes_read ?? null,
    mr_arm_notes_updated: mrPooled?.exposure_rates.notes_updated ?? null,
    mr_arm_notes_any: mrPooled?.exposure_rates.notes_read_or_updated ?? null,
    mr_arm_lean_review: mrPooled?.exposure_rates.lean_review_ran ?? null,
    full_folding_triggered: fullPooled?.exposure_rates.folding_triggered ?? null,
    full_folding_compact_called: fullPooled?.exposure_rates.context_compact_called ?? null,
    full_folding_or_compact: fullPooled?.exposure_rates.folding_or_compact ?? null,
    full_folding_prefix_preserved: fullPooled?.exposure_rates.folding_prefix_preserved ?? null,
    full_unfold_called: fullPooled?.exposure_rates.unfold_called ?? null,
    full_gskills_resolved: fullPooled?.exposure_rates.gskills_resolved ?? null,
    full_notes_read: fullPooled?.exposure_rates.notes_read ?? null,
    full_notes_updated: fullPooled?.exposure_rates.notes_updated ?? null,
    full_notes_any: fullPooled?.exposure_rates.notes_read_or_updated ?? null,
    full_lean_review_ran: fullPooled?.exposure_rates.lean_review_ran ?? null,
    stop_gate_arm_checked: stopGatePooled?.exposure_rates.stop_gate_checked ?? null,
    stop_gate_arm_reminded: stopGatePooled?.exposure_rates.stop_gate_reminded ?? null,
    full_stop_gate_folding_or_compact: fullStopGatePooled?.exposure_rates.folding_or_compact ?? null,
    full_stop_gate_gskills_resolved: fullStopGatePooled?.exposure_rates.gskills_resolved ?? null,
    full_stop_gate_notes_any: fullStopGatePooled?.exposure_rates.notes_read_or_updated ?? null,
    full_stop_gate_lean_review_ran: fullStopGatePooled?.exposure_rates.lean_review_ran ?? null,
    full_stop_gate_checked: fullStopGatePooled?.exposure_rates.stop_gate_checked ?? null,
  };
  // Exposure gates strictly on per-trial OR of actual folding/compaction and per-arm enabled layers.
  const requiredExposures: Array<number | null> = [
    exposureDetails.folding_arm_or_compact,
    exposureDetails.mr_arm_notes_any,
    exposureDetails.mr_arm_lean_review,
    exposureDetails.full_folding_or_compact,
    exposureDetails.full_gskills_resolved,
    exposureDetails.full_notes_any,
    exposureDetails.full_lean_review_ran,
  ];
  if (arms.includes('stop-gate')) {
    requiredExposures.push(exposureDetails.stop_gate_arm_checked);
    for (const m of models) {
      const mAgg = armAggregates.find((a) => a.model === m && a.arm === 'stop-gate');
      requiredExposures.push(mAgg?.exposure_rates.stop_gate_checked ?? null);
    }
  }
  if (arms.includes('full-stack-stop-gate')) {
    requiredExposures.push(
      exposureDetails.full_stop_gate_folding_or_compact,
      exposureDetails.full_stop_gate_gskills_resolved,
      exposureDetails.full_stop_gate_notes_any,
      exposureDetails.full_stop_gate_lean_review_ran,
      exposureDetails.full_stop_gate_checked,
    );
    for (const m of models) {
      const mAgg = armAggregates.find((a) => a.model === m && a.arm === 'full-stack-stop-gate');
      requiredExposures.push(mAgg?.exposure_rates.stop_gate_checked ?? null);
    }
  }
  const exposurePass = requiredExposures.every((v) => v !== null && v >= 0.5);

  const zeroCrossContamination = completedTrials.every((t) => {
    const f = t.flags;
    if (
      !f.folding &&
      (t.exposure.folding_triggered ||
        t.exposure.unfold_called ||
        t.exposure.context_compact_called ||
        t.exposure.counts.context_compact_cleared_calls > 0 ||
        t.exposure.counts.folding_prefix_preserved_turns > 0 ||
        t.exposure.layer_activations.folding > 0)
    ) {
      return false;
    }
    if (!f.gskills && t.exposure.gskills_resolved) return false;
    if (!f.memoryNotes && t.exposure.layer_activations.memory_notes > 0) return false;
    if (!f.leanReview && t.exposure.lean_review_ran) return false;
    if (
      !f.stopGate &&
      (t.exposure.stop_gate_checked ||
        t.exposure.stop_gate_reminded ||
        t.exposure.counts.stop_gate_errors > 0 ||
        t.exposure.layer_activations.stop_gate > 0)
    ) {
      return false;
    }
    return true;
  });

  const preflightRan = !mock && !options.skipPreflight;
  const reconciledExact = ledgerVerify.ok && diffUsd === 0;

  const summary: Stage0RunSummary = {
    run_id: runId,
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    cap_usd: capUsd,
    models,
    arms,
    task_ids: tasks.map((t) => t.id),
    mock,
    reconciliation: {
      ledger_ok: ledgerVerify.ok,
      ledger_problems: ledgerVerify.problems,
      proxy_usage_usd: proxyUsageUsd,
      ledger_committed_usd: ledgerCommittedUsd,
      preflight_usd: Number(preflightUsd.toFixed(6)),
      diff_usd: diffUsd,
      reconciled_exact: reconciledExact,
    },
    arm_aggregates: armAggregates,
    pooled_aggregates: pooledAggregates,
    interactions,
    stage0_gates: {
      evaluated,
      evaluation_gaps: evaluationGaps,
      preflight_ran: preflightRan,
      plain_headroom_pass: plainHeadroomPass,
      plain_pooled_solve_rate: plainRate,
      exposure_pass: exposurePass,
      exposure_details: exposureDetails,
      zero_cross_contamination: zeroCrossContamination,
      ready_for_prereg:
        evaluated && plainHeadroomPass && exposurePass && zeroCrossContamination && reconciledExact && preflightRan,
    },
    trials: completedTrials,
  };

  writeFileSync(join(options.outDir, 'stage0-summary.json'), JSON.stringify(summary, null, 2) + '\n');
  writeFileSync(
    join(options.outDir, 'trials.jsonl'),
    completedTrials.map((t) => JSON.stringify(t)).join('\n') + '\n',
  );

  return summary;
}

export function parseCli(argv: readonly string[]): RunStage0Options {
  let outDir: string | undefined;
  let runId: string | undefined;
  let capUsd = DEFAULT_STAGE0_CAP_USD;
  let models: string[] = [...DEFAULT_STAGE0_MODELS];
  let arms: ArmPresetName[] = [...DEFAULT_STAGE0_ARMS];
  let taskIds: string[] | undefined;
  let concurrency = 4;
  let sessionTimeoutSec: number | undefined;
  let maxOutputTokens = DEFAULT_STAGE0_MAX_OUTPUT_TOKENS;
  let foldingBudgetTokens = DEFAULT_FOLDING_BUDGET_TOKENS;
  let foldingTriggerRatio = DEFAULT_FOLDING_CONFIG.triggerRatio;
  let stopGateModel: string | undefined;
  let stopGateEffort: StopGateEffort = DEFAULT_STOP_GATE_CONFIG.effort;
  let stopGateMaxReminds = DEFAULT_STOP_GATE_CONFIG.maxReminds;
  let mock = false;
  let skipPreflight = false;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') outDir = resolve(argv[++i]);
    else if (a === '--run-id') runId = argv[++i];
    else if (a === '--cap') capUsd = Number(argv[++i]);
    else if (a === '--models') models = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--arms') arms = argv[++i].split(',').map((s) => s.trim()).filter(Boolean) as ArmPresetName[];
    else if (a === '--tasks') taskIds = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--concurrency') concurrency = Number(argv[++i]);
    else if (a === '--timeout') sessionTimeoutSec = Number(argv[++i]);
    else if (a === '--max-output-tokens') maxOutputTokens = Number(argv[++i]);
    else if (a === '--folding-budget') foldingBudgetTokens = Number(argv[++i]);
    else if (a === '--folding-trigger-ratio') foldingTriggerRatio = Number(argv[++i]);
    else if (a === '--stop-gate-model') stopGateModel = argv[++i].trim();
    else if (a === '--stop-gate-effort') {
      const eff = normalizeStopGateEffort(argv[++i]?.trim().toLowerCase());
      if (!eff) throw new Error('--stop-gate-effort must be low, medium, or high');
      stopGateEffort = eff;
    } else if (a === '--stop-gate-max-reminds') {
      const parsed = Number(argv[++i]);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 5) {
        throw new Error('--stop-gate-max-reminds must be an integer between 0 and 5');
      }
      stopGateMaxReminds = parsed;
    }
    else if (a === '--mock') mock = true;
    else if (a === '--skip-preflight') skipPreflight = true;
    else if (a === '--help' || a === '-h') {
      console.log(
        'Usage: bun scripts/ideal-harness/runner.ts [--out <dir>] [--cap 25] [--models a,b] [--arms plain,folding,memory-review,stop-gate,full-stack,full-stack-stop-gate] [--stop-gate-model provider:model] [--stop-gate-effort high] [--folding-budget 120000] [--tasks t1,...] [--concurrency 4] [--mock]',
      );
      process.exit(0);
    }
  }
  const resolvedRunId = runId ?? `ideal-stage0-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}-${randomBytes(3).toString('hex')}`;
  return {
    outDir: outDir ?? join(homedir(), '.capy', 'work', resolvedRunId),
    runId: resolvedRunId,
    capUsd,
    models,
    arms,
    taskIds,
    concurrency,
    sessionTimeoutSec,
    maxOutputTokens,
    foldingBudgetTokens,
    foldingTriggerRatio,
    stopGateModel,
    stopGateEffort,
    stopGateMaxReminds,
    mock,
    skipPreflight,
  };
}

if (import.meta.main) {
  const opts = parseCli(process.argv.slice(2));
  const summary = await runStage0Ablation(opts);
  console.log('\n=== STAGE-0 SUMMARY ===');
  console.log(
    JSON.stringify(
      {
        run_id: summary.run_id,
        reconciliation: summary.reconciliation,
        stage0_gates: summary.stage0_gates,
        pooled_aggregates: summary.pooled_aggregates,
        interactions: summary.interactions,
      },
      null,
      2,
    ),
  );
  if (!summary.reconciliation.reconciled_exact) {
    console.error('LEDGER RECONCILIATION MISMATCH');
    process.exit(1);
  }
}
