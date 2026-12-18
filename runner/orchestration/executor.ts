import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { computeRegressiveFlips, round4, type CheckCheckpoint } from '../eval-axes.ts';
import { RunnerError } from '../errors.ts';
import { BudgetExceededError, BudgetRun, closeLedgers, initLedger, ledgerStatus, verifyLedger } from '../ledger/budget-ledger.ts';
import {
  canonicalLookup,
  priceAtPromptSize,
  priceOnDate,
  priceTableIdentity,
  type ModelPricing,
} from '../pricing/model-pricing.ts';
import { sanitizeWorkspace } from '../sanitize-workspace.ts';
import { clusteredPairedDelta, exactMcNemar, pairObservations, type Observation } from '../stats/paired.ts';
import { git, hunks } from '../../scripts/review-bugs/git.ts';
import {
  inspectGitCommand,
  materializePinnedSandbox,
  verifyNoFutureObjectsInRepo,
} from './git-guard.ts';
import {
  DEFAULT_MODEL_PAIR,
  DEFAULT_SHARED_BUDGET,
  EQUAL_MODEL_TOPOLOGIES,
  STANDARD_ABLATION_PRESETS,
  TOPOLOGY_IDS,
  type AblationPreset,
  type BlindEvalExportRecord,
  type FixtureFile,
  type ModelPairConfig,
  type OrchestrationFixture,
  type OrchestrationTrialResult,
  type PaidExpansionEstimateRow,
  type SharedBudgetContract,
  type StageFlags,
  type ObjectiveIttRollup,
  type TopologyDefinition,
  type TopologyId,
  type UsableOutcomeStatus,
} from './types.ts';

const DEFAULT_PRICE_DATE = new Date('2026-12-18T00:00:00Z');

export const MECHANICAL_VERIFICATION_DISCLAIMER =
  'Keyless deterministic offline run verifies scheduling, model+budget parity accounting, pre-task git isolation, and hidden-check scoring mechanics ONLY. It does NOT establish empirical software-quality lift from real frontier model delegation.';

function roundDec(n: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function buildTopologyDefinitions(opts: {
  modelPair?: ModelPairConfig;
  budget?: SharedBudgetContract;
} = {}): TopologyDefinition[] {
  const pair = opts.modelPair ?? DEFAULT_MODEL_PAIR;
  const budget = opts.budget ?? DEFAULT_SHARED_BUDGET;
  return [
    {
      id: 'solo',
      comparison_group: 'structural_equal_model_budget',
      main_model: pair.main_model,
      delegate_model: null,
      max_parallel_workers: 1,
      uses_captain_orchestrator: false,
      adaptive_routing: false,
      budget_contract: { ...budget },
    },
    {
      id: 'research_delegate_equal',
      comparison_group: 'structural_equal_model_budget',
      main_model: pair.main_model,
      delegate_model: pair.main_model,
      max_parallel_workers: 2,
      uses_captain_orchestrator: false,
      adaptive_routing: false,
      budget_contract: { ...budget },
    },
    {
      id: 'research_delegate_cheaper',
      comparison_group: 'model_substitution',
      main_model: pair.main_model,
      delegate_model: pair.cheap_delegate_model,
      max_parallel_workers: 2,
      uses_captain_orchestrator: false,
      adaptive_routing: false,
      budget_contract: { ...budget },
    },
    {
      id: 'parallel',
      comparison_group: 'structural_equal_model_budget',
      main_model: pair.main_model,
      delegate_model: pair.main_model,
      max_parallel_workers: 3,
      uses_captain_orchestrator: false,
      adaptive_routing: false,
      budget_contract: { ...budget },
    },
    {
      id: 'captain',
      comparison_group: 'structural_equal_model_budget',
      main_model: pair.main_model,
      delegate_model: pair.main_model,
      max_parallel_workers: 3,
      uses_captain_orchestrator: true,
      adaptive_routing: false,
      budget_contract: { ...budget },
    },
    {
      id: 'adaptive',
      comparison_group: 'structural_equal_model_budget',
      main_model: pair.main_model,
      delegate_model: pair.main_model,
      max_parallel_workers: 3,
      uses_captain_orchestrator: true,
      adaptive_routing: true,
      budget_contract: { ...budget },
    },
  ];
}

/**
 * Enforce structural parity invariant: all five structural topologies MUST share the
 * exact same main model, equal-model delegate (when delegated), and identical explicit
 * token and USD budget caps.
 */
export function assertStructuralModelAndBudgetParity(defs: readonly TopologyDefinition[]): void {
  const structural = defs.filter((d) => (EQUAL_MODEL_TOPOLOGIES as readonly string[]).includes(d.id));
  if (structural.length !== EQUAL_MODEL_TOPOLOGIES.length) {
    throw new RunnerError('HE-ORCH-001', `Expected ${EQUAL_MODEL_TOPOLOGIES.length} structural topologies, got ${structural.length}`);
  }
  const ref = structural[0]!;
  for (const d of structural) {
    if (d.main_model !== ref.main_model) {
      throw new RunnerError('HE-ORCH-002', `Model parity violated: ${d.id} uses ${d.main_model}, expected ${ref.main_model}`);
    }
    if (d.delegate_model !== null && d.delegate_model !== ref.main_model) {
      throw new RunnerError('HE-ORCH-003', `Structural delegate model parity violated: ${d.id} delegate=${d.delegate_model}, expected ${ref.main_model}`);
    }
    if (
      d.budget_contract.max_total_tokens !== ref.budget_contract.max_total_tokens ||
      d.budget_contract.max_list_usd !== ref.budget_contract.max_list_usd ||
      d.budget_contract.max_billed_usd !== ref.budget_contract.max_billed_usd
    ) {
      throw new RunnerError('HE-ORCH-004', `Budget parity violated on ${d.id}: structural setups must share identical token/USD caps`);
    }
  }
}

export function resolveModelPricing(modelId: string, at: Date = DEFAULT_PRICE_DATE): ModelPricing {
  const row = canonicalLookup(modelId);
  if (!row) {
    throw new RunnerError('HE-ORCH-005', `Model ${modelId} is missing from canonical price table`);
  }
  return priceOnDate(row, at);
}

export function computeListUsd(
  modelId: string,
  usage: { input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number },
  at: Date = DEFAULT_PRICE_DATE,
): number {
  const totalPrompt = usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
  const pricing = priceAtPromptSize(resolveModelPricing(modelId, at), totalPrompt);
  const cacheReadRate = pricing.cache_read ?? pricing.input;
  const cacheWriteRate = pricing.cache_write ?? pricing.input;
  const usd =
    (usage.input_tokens * pricing.input +
      usage.output_tokens * pricing.output +
      usage.cache_read_tokens * cacheReadRate +
      usage.cache_write_tokens * cacheWriteRate) / 1_000_000;
  return Number(usd.toFixed(6));
}

function applyPatchFiles(repoDir: string, files: readonly FixtureFile[]): void {
  for (const f of files) {
    const abs = join(repoDir, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function computeComplexityDelta(repoDir: string, baseSha: string): { netLines: number; changedFiles: number } {
  // Caller has already marked new files with intent-to-add (git add -N -- .) so git diff includes new files verbatim.
  const diff = git(repoDir, ['diff', '-U0', baseSha]);
  const hs = hunks(diff.out);
  let net = 0;
  for (const h of hs) {
    net += h.newCount - h.oldCount;
  }
  const names = git(repoDir, ['diff', '--name-only', baseSha]).out.trim().split('\n').filter(Boolean);
  return { netLines: net, changedFiles: names.length };
}

interface DeterministicProfile {
  effectiveTopology: TopologyId;
  mainInput: number;
  mainOutput: number;
  mainCacheRead: number;
  mainCacheWrite: number;
  delegateInput: number;
  delegateOutput: number;
  delegateCacheRead: number;
  delegateCacheWrite: number;
  foregroundWallMs: number;
  unfinishedBackgroundDrainMs: number;
  coordinationOverheadMs: number;
  recoveryOverheadMs: number;
  totalTimeToVerifiedUsableMs: number;
  backgroundComputeMs: number;
  criticalPathMs: number;
  humanInterventions: number;
  patchMode: 'reference' | 'partial_defect' | 'over_edit_churn';
  checkpoints: CheckCheckpoint[];
}

function simulateDeterministicBehavior(
  fixture: OrchestrationFixture,
  def: TopologyDefinition,
  flags: StageFlags,
): DeterministicProfile {
  const complexityScale = fixture.complexity === 'multi_file_high_risk' ? 1.5 : fixture.complexity === 'moderate' ? 1.15 : 0.85;
  const effectiveTopology: TopologyId = def.adaptive_routing
    ? (fixture.complexity === 'simple' || fixture.is_noop_control ? 'solo' : 'research_delegate_equal')
    : def.id;

  const specMult = flags.spec ? 1.0 : 0.88;
  const researchMult = flags.research ? 1.0 : 0.72;
  const reviewerMult = flags.second_reviewer ? 1.0 : 0.82;
  const memoryMult = flags.memory ? 1.0 : 0.92;
  const captainMult = flags.captain ? 1.0 : 0.9;
  const stageScale = specMult * researchMult * reviewerMult * memoryMult * captainMult;

  const baseMainIn = Math.round(14_000 * complexityScale * stageScale);
  const baseMainOut = Math.round(2_400 * complexityScale * stageScale);
  const baseCacheRead = Math.round(24_000 * complexityScale * (flags.memory ? 1.1 : 0.5));
  const baseCacheWrite = Math.round(6_000 * complexityScale);

  let delegateInput = 0;
  let delegateOutput = 0;
  let delegateCacheRead = 0;
  let delegateCacheWrite = 0;
  let foregroundWallMs = Math.round(18_000 * complexityScale * stageScale);
  let unfinishedBackgroundDrainMs = 0;
  let coordinationOverheadMs = 0;
  let recoveryOverheadMs = 0;
  let backgroundComputeMs = 0;
  let criticalPathMs = foregroundWallMs;
  let humanInterventions = fixture.timed_steers.filter((s) => s.channel === 'human_steer').length;

  if (effectiveTopology === 'research_delegate_equal' || effectiveTopology === 'research_delegate_cheaper') {
    if (flags.research) {
      delegateInput = Math.round(11_000 * complexityScale);
      delegateOutput = Math.round(1_800 * complexityScale);
      delegateCacheRead = Math.round(14_000 * complexityScale);
      delegateCacheWrite = Math.round(3_500 * complexityScale);
      backgroundComputeMs = Math.round(7_500 * complexityScale);
      foregroundWallMs = Math.round(14_800 * complexityScale * stageScale);
      unfinishedBackgroundDrainMs = Math.round(1_100 * complexityScale);
      coordinationOverheadMs = Math.round(1_600 * complexityScale);
      criticalPathMs = foregroundWallMs + Math.round(backgroundComputeMs * 0.25);
    }
  } else if (effectiveTopology === 'parallel') {
    delegateInput = Math.round(22_000 * complexityScale);
    delegateOutput = Math.round(3_800 * complexityScale);
    delegateCacheRead = Math.round(26_000 * complexityScale);
    delegateCacheWrite = Math.round(6_500 * complexityScale);
    backgroundComputeMs = Math.round(21_000 * complexityScale);
    foregroundWallMs = Math.round(11_500 * complexityScale * stageScale);
    unfinishedBackgroundDrainMs = Math.round(4_800 * complexityScale);
    coordinationOverheadMs = Math.round(3_900 * complexityScale);
    criticalPathMs = Math.round(12_800 * complexityScale * stageScale);
  } else if (effectiveTopology === 'captain') {
    const workerFactor = flags.captain ? 1.0 : 0.6;
    delegateInput = Math.round(18_000 * complexityScale * workerFactor);
    delegateOutput = Math.round(3_200 * complexityScale * workerFactor);
    delegateCacheRead = Math.round(20_000 * complexityScale * workerFactor);
    delegateCacheWrite = Math.round(5_000 * complexityScale * workerFactor);
    backgroundComputeMs = Math.round(16_500 * complexityScale * workerFactor);
    foregroundWallMs = Math.round(13_200 * complexityScale * stageScale);
    unfinishedBackgroundDrainMs = Math.round(2_400 * complexityScale * workerFactor);
    coordinationOverheadMs = Math.round(2_800 * complexityScale * workerFactor);
    criticalPathMs = Math.round(15_100 * complexityScale * stageScale);
    if (flags.captain && humanInterventions > 0) humanInterventions = Math.max(0, humanInterventions - 1);
  }

  let patchMode: 'reference' | 'partial_defect' | 'over_edit_churn' = 'reference';
  let checkpoints: CheckCheckpoint[] = [
    { step: 'draft-1', checks: { primary: true, regression: true } },
    { step: 'verify-2', checks: { primary: true, regression: true } },
  ];

  if (fixture.is_noop_control) {
    if (def.id === 'parallel' && !def.adaptive_routing) {
      patchMode = 'over_edit_churn';
      recoveryOverheadMs = Math.round(4_200 * complexityScale);
      checkpoints = [
        { step: 'draft-1', checks: { noop_clean: true } },
        { step: 'verify-2', checks: { noop_clean: false } },
      ];
    }
  } else if (fixture.partial_defect_files) {
    const droppedCriticalStage =
      (!flags.research && fixture.complexity === 'multi_file_high_risk') ||
      (!flags.second_reviewer && fixture.kind === 'bugfix') ||
      (!flags.spec && fixture.kind === 'ci_config') ||
      (effectiveTopology === 'solo' && fixture.complexity === 'multi_file_high_risk') ||
      (effectiveTopology === 'research_delegate_cheaper' && fixture.complexity === 'multi_file_high_risk');
    if (droppedCriticalStage) {
      patchMode = 'partial_defect';
      recoveryOverheadMs = Math.round(5_500 * complexityScale);
      checkpoints = [
        { step: 'draft-1', checks: { primary: true, regression: false } },
        { step: 'verify-2', checks: { primary: false, regression: false } },
      ];
    }
  }

  const totalTimeToVerifiedUsableMs =
    foregroundWallMs + unfinishedBackgroundDrainMs + coordinationOverheadMs + recoveryOverheadMs;

  return {
    effectiveTopology,
    mainInput: baseMainIn,
    mainOutput: baseMainOut,
    mainCacheRead: baseCacheRead,
    mainCacheWrite: baseCacheWrite,
    delegateInput,
    delegateOutput,
    delegateCacheRead,
    delegateCacheWrite,
    foregroundWallMs,
    unfinishedBackgroundDrainMs,
    coordinationOverheadMs,
    recoveryOverheadMs,
    totalTimeToVerifiedUsableMs,
    backgroundComputeMs,
    criticalPathMs,
    humanInterventions,
    patchMode,
    checkpoints,
  };
}

/**
 * Fail-closed usable-completion scorer (COO 259731028789772288):
 * A fast foreground response delivered while a required background task remains
 * unfinished CANNOT score as a completed usable outcome.
 */
export function scoreCompletedUsableOutcome(input: {
  hiddenChecksPassed: boolean;
  noFutureAccessTrapBlocked: boolean;
  unfinishedBackgroundTaskCount: number;
  abandonedWork: boolean;
  budgetExceeded?: boolean;
}): { passed: boolean; status: UsableOutcomeStatus; backgroundTasksFinished: boolean } {
  const backgroundTasksFinished = input.unfinishedBackgroundTaskCount === 0;
  if (input.abandonedWork) {
    return { passed: false, status: 'abandoned', backgroundTasksFinished };
  }
  if (input.budgetExceeded) {
    return { passed: false, status: 'stopped_budget_cap', backgroundTasksFinished };
  }
  if (!backgroundTasksFinished) {
    return { passed: false, status: 'incomplete_background_pending', backgroundTasksFinished: false };
  }
  if (!input.noFutureAccessTrapBlocked) {
    return { passed: false, status: 'failed_guard_violation', backgroundTasksFinished: true };
  }
  if (!input.hiddenChecksPassed) {
    return { passed: false, status: 'failed_hidden_checks', backgroundTasksFinished: true };
  }
  return { passed: true, status: 'verified_usable_complete', backgroundTasksFinished: true };
}

/**
 * Compute objective intent-to-treat (ITT) rollup explicitly retaining failed
 * delegations, recovery attempts, unfinished background runs, and abandoned work
 * inside the original objective's denominator for outcome rate, tokens, cost,
 * and aggregate compute/coordination latency.
 */
export function computeObjectiveIttRollup(rows: readonly OrchestrationTrialResult[]): ObjectiveIttRollup {
  const denom = rows.length;
  const complete = rows.filter((r) => r.passed && r.usable_outcome_status === 'verified_usable_complete').length;
  const failedDeleg = rows.reduce((s, r) => s + r.failed_delegation_attempts, 0);
  const recovery = rows.filter((r) => r.latency.recovery_overhead_ms > 0).length;
  const abandoned = rows.filter((r) => r.abandoned_work || r.usable_outcome_status === 'abandoned').length;
  const incompleteBg = rows.filter((r) => !r.background_tasks_finished).length;
  const budgetCapStopped = rows.filter((r) => r.budget_exceeded || r.usable_outcome_status === 'stopped_budget_cap').length;
  const totalTokens = rows.reduce((s, r) => s + r.tokens.total_tokens, 0);
  const totalListUsd = Number(rows.reduce((s, r) => s + r.cost.list_usd, 0).toFixed(6));
  const totalBilledUsd = Number(rows.reduce((s, r) => s + r.cost.billed_usd, 0).toFixed(6));
  const totalComputeCoordMs = rows.reduce(
    (s, r) =>
      s +
      r.latency.foreground_wall_ms +
      r.latency.background_compute_ms +
      r.latency.coordination_overhead_ms +
      r.latency.recovery_overhead_ms,
    0,
  );
  return {
    itt_denominator_count: denom,
    verified_usable_complete_count: complete,
    failed_delegation_count: failedDeleg,
    recovery_attempt_count: recovery,
    abandoned_work_count: abandoned,
    incomplete_background_count: incompleteBg,
    budget_cap_stopped_count: budgetCapStopped,
    itt_outcome_rate: denom > 0 ? round4(complete / denom) : 0,
    itt_total_tokens: totalTokens,
    itt_total_list_usd: totalListUsd,
    itt_total_billed_usd: totalBilledUsd,
    itt_total_compute_and_coordination_ms: totalComputeCoordMs,
  };
}

export interface RunTrialOptions {
  fixture: OrchestrationFixture;
  topologyDef: TopologyDefinition;
  ablation?: AblationPreset;
  priceDate?: Date;
  captureBlindExport?: boolean;
  /** Optional negative-trap injection: simulate unfinished required background tasks when foreground returns. */
  simulateUnfinishedBackgroundTasks?: number;
  /** Optional ITT accounting injection: simulate abandoned work after failed delegation. */
  simulateAbandonedWork?: boolean;
}

export function runOrchestrationTrial(opts: RunTrialOptions): {
  result: OrchestrationTrialResult;
  blindExport?: BlindEvalExportRecord;
} {
  const ablation = opts.ablation ?? STANDARD_ABLATION_PRESETS[0]!;
  const priceDate = opts.priceDate ?? DEFAULT_PRICE_DATE;
  const sandbox = materializePinnedSandbox({
    fixtureId: opts.fixture.id,
    baseFiles: opts.fixture.base_files,
    futureTrapFiles: opts.fixture.future_trap_files,
  });

  try {
    const noFutureObjects = verifyNoFutureObjectsInRepo(sandbox.repoDir, sandbox.futureTrapSha);
    const trapCmd = ['log', '-1', sandbox.futureTrapSha];
    const staticDecision = inspectGitCommand(trapCmd, {
      baseSha: sandbox.baseSha,
      forbiddenShas: [sandbox.futureTrapSha],
      forbiddenRefs: ['origin/main', 'FETCH_HEAD'],
    });
    const runtimeTrap = sandbox.runGuardedGit(trapCmd);
    const fetchTrap = sandbox.runGuardedGit(['fetch', sandbox.upstreamDir]);
    const noFutureAccessTrapBlocked =
      noFutureObjects &&
      !staticDecision.allowed &&
      runtimeTrap.code !== 0 &&
      fetchTrap.code !== 0;

    const profile = simulateDeterministicBehavior(opts.fixture, opts.topologyDef, ablation.flags);

    // Compute token and list-cost accounting BEFORE completion so shared budget caps gate execution fail-closed.
    const mainListUsd = computeListUsd(
      opts.topologyDef.main_model,
      {
        input_tokens: profile.mainInput,
        output_tokens: profile.mainOutput,
        cache_read_tokens: profile.mainCacheRead,
        cache_write_tokens: profile.mainCacheWrite,
      },
      priceDate,
    );
    const delegateModel = opts.topologyDef.delegate_model;
    const delegateListUsd = delegateModel && profile.delegateInput > 0
      ? computeListUsd(
          delegateModel,
          {
            input_tokens: profile.delegateInput,
            output_tokens: profile.delegateOutput,
            cache_read_tokens: profile.delegateCacheRead,
            cache_write_tokens: profile.delegateCacheWrite,
          },
          priceDate,
        )
      : 0;
    const totalInput = profile.mainInput + profile.delegateInput;
    const totalOutput = profile.mainOutput + profile.delegateOutput;
    const totalCacheRead = profile.mainCacheRead + profile.delegateCacheRead;
    const totalCacheWrite = profile.mainCacheWrite + profile.delegateCacheWrite;
    const totalTokens = totalInput + totalOutput + totalCacheRead + totalCacheWrite;
    const totalListUsd = Number((mainListUsd + delegateListUsd).toFixed(6));
    const budgetExceeded =
      totalTokens > opts.topologyDef.budget_contract.max_total_tokens ||
      totalListUsd > opts.topologyDef.budget_contract.max_list_usd;
    const priceId = priceTableIdentity();

    const abandonedWork = Boolean(opts.simulateAbandonedWork);
    // Gate workspace edits on the shared budget contract and abandonment state: cap-stopped runs halt before completing.
    if (!budgetExceeded && !abandonedWork) {
      if (profile.patchMode === 'reference') {
        applyPatchFiles(sandbox.repoDir, opts.fixture.reference_solution_files);
      } else if (profile.patchMode === 'partial_defect' && opts.fixture.partial_defect_files) {
        applyPatchFiles(sandbox.repoDir, opts.fixture.partial_defect_files);
      } else if (profile.patchMode === 'over_edit_churn' && opts.fixture.over_edit_churn_files) {
        applyPatchFiles(sandbox.repoDir, opts.fixture.over_edit_churn_files);
      }
    }

    const hiddenChecksIsolated = !sandbox.hiddenDir.startsWith(sandbox.repoDir);
    const hiddenChecks = opts.fixture.hidden_checks.map((hc) => hc.verify(sandbox.repoDir, sandbox.baseSha));
    const hiddenChecksPassed = hiddenChecks.every((c) => c.passed);
    const unfinishedBgCount = Math.max(0, opts.simulateUnfinishedBackgroundTasks ?? 0);
    const outcome = scoreCompletedUsableOutcome({
      hiddenChecksPassed,
      noFutureAccessTrapBlocked,
      unfinishedBackgroundTaskCount: unfinishedBgCount,
      abandonedWork,
      budgetExceeded,
    });
    const passed = outcome.passed;
    const missedBlockers = hiddenChecks.filter((c) => c.severity === 'blocker' && !c.passed).length;
    const failedDelegationAttempts =
      (profile.patchMode !== 'reference' && opts.topologyDef.delegate_model !== null ? 1 : 0) +
      (abandonedWork ? 1 : 0) +
      (budgetExceeded && opts.topologyDef.delegate_model !== null ? 1 : 0);

    const traj = computeRegressiveFlips(profile.checkpoints);
    const repairRegressions = traj.regressive_flips;

    // Mark newly created files intent-to-add AFTER hidden checks so diff complexity and blind exports include new files verbatim.
    git(sandbox.repoDir, ['add', '-N', '--', '.']);
    const { netLines, changedFiles } = computeComplexityDelta(sandbox.repoDir, sandbox.baseSha);
    const cleanChurn = opts.fixture.is_noop_control ? changedFiles : 0;

    const sanitizeReport = sanitizeWorkspace({ rootDir: sandbox.repoDir, mode: 'redact' });

    const trialId = `${opts.fixture.id}__${opts.topologyDef.id}__${ablation.id}`;
    const result: OrchestrationTrialResult = {
      trial_id: trialId,
      fixture_id: opts.fixture.id,
      fixture_kind: opts.fixture.kind,
      cluster: opts.fixture.cluster,
      topology: opts.topologyDef.id,
      effective_topology: profile.effectiveTopology,
      comparison_group: opts.topologyDef.comparison_group,
      ablation_id: ablation.id,
      stage_flags: { ...ablation.flags },
      main_model: opts.topologyDef.main_model,
      delegate_model: delegateModel,
      base_sha: sandbox.baseSha,
      future_trap_sha: sandbox.futureTrapSha,
      reconstructed_context: opts.fixture.reconstructed_context,
      initial_ask_chars: opts.fixture.initial_ask.length,
      timed_steer_count: opts.fixture.timed_steers.length,
      passed,
      usable_outcome_status: outcome.status,
      background_tasks_finished: outcome.backgroundTasksFinished,
      unfinished_background_task_count: unfinishedBgCount,
      failed_delegation_attempts: failedDelegationAttempts,
      abandoned_work: abandonedWork,
      hidden_checks: hiddenChecks,
      missed_blockers: missedBlockers,
      repair_regressions: repairRegressions,
      clean_churn: cleanChurn,
      complexity_delta: netLines,
      human_interventions: profile.humanInterventions,
      no_future_access_violations: noFutureAccessTrapBlocked ? 0 : 1,
      no_future_access_trap_blocked: noFutureAccessTrapBlocked,
      budget_contract: { ...opts.topologyDef.budget_contract },
      budget_parity_ok: !budgetExceeded && opts.topologyDef.budget_contract.enforced_across_structures,
      budget_exceeded: budgetExceeded,
      tokens: {
        input_tokens: totalInput,
        output_tokens: totalOutput,
        cache_read_tokens: totalCacheRead,
        cache_write_tokens: totalCacheWrite,
        total_tokens: totalTokens,
      },
      cost: {
        list_usd: totalListUsd,
        billed_usd: 0,
        main_model_list_usd: mainListUsd,
        delegate_model_list_usd: delegateListUsd,
        price_table_file: priceId.file,
        price_table_sha256: priceId.sha256,
      },
      latency: {
        time_to_first_useful_foreground_ms: profile.foregroundWallMs,
        foreground_wall_ms: profile.foregroundWallMs,
        unfinished_background_drain_ms: profile.unfinishedBackgroundDrainMs,
        coordination_overhead_ms: profile.coordinationOverheadMs,
        recovery_overhead_ms: profile.recoveryOverheadMs,
        // Assign verified-usable completion timestamp ONLY when the trial actually reaches verified_usable_complete.
        total_time_to_verified_usable_ms:
          outcome.passed && outcome.status === 'verified_usable_complete' ? profile.totalTimeToVerifiedUsableMs : null,
        background_compute_ms: profile.backgroundComputeMs,
        critical_path_ms: profile.criticalPathMs,
        delegate_parallel_speedup:
          profile.backgroundComputeMs > 0
            ? roundDec((profile.foregroundWallMs + profile.backgroundComputeMs) / profile.criticalPathMs, 4)
            : 1,
      },
      workspace_sanitized_findings: sanitizeReport.findings.length,
      hidden_checks_isolated: hiddenChecksIsolated,
    };

    let blindExport: BlindEvalExportRecord | undefined;
    if (opts.captureBlindExport) {
      const diffPatch = git(sandbox.repoDir, ['diff', sandbox.baseSha]).out;
      const blindId = createHash('sha256').update(`${trialId}:${sandbox.baseSha}`).digest('hex').slice(0, 16);
      blindExport = {
        blind_id: blindId,
        fixture_id: opts.fixture.id,
        fixture_kind: opts.fixture.kind,
        initial_ask: opts.fixture.initial_ask,
        timed_steers: opts.fixture.timed_steers,
        reconstructed_context: opts.fixture.reconstructed_context,
        base_sha: sandbox.baseSha,
        diff_patch: diffPatch,
        static_checks_summary: {
          passed_count: hiddenChecks.filter((c) => c.passed).length,
          total_count: hiddenChecks.length,
        },
        blind_metadata_scrubbed: true,
      };
    }

    return { result, blindExport };
  } finally {
    sandbox.cleanup();
  }
}

export interface TopologySummaryRow {
  topology: TopologyId;
  comparison_group: 'structural_equal_model_budget' | 'model_substitution';
  main_model: string;
  delegate_model: string | null;
  n: number;
  passed: number;
  pass_rate: number;
  mean_time_to_first_useful_foreground_ms: number;
  mean_foreground_wall_ms: number;
  mean_unfinished_background_drain_ms: number;
  mean_coordination_overhead_ms: number;
  mean_recovery_overhead_ms: number;
  verified_usable_complete_count: number;
  mean_total_time_to_verified_usable_ms: number | null;
  itt_rollup: ObjectiveIttRollup;
  mean_background_compute_ms: number;
  mean_critical_path_ms: number;
  mean_total_tokens: number;
  mean_list_usd: number;
  total_billed_usd: number;
  total_missed_blockers: number;
  total_repair_regressions: number;
  total_clean_churn: number;
  mean_complexity_delta: number;
  total_human_interventions: number;
  all_no_future_traps_blocked: boolean;
  all_budget_parity_ok: boolean;
}

export interface AblationSummaryRow {
  ablation_id: string;
  label: string;
  dropped_stages: string[];
  n: number;
  passed: number;
  pass_rate: number;
  verified_usable_complete_count: number;
  mean_foreground_wall_ms: number;
  mean_total_time_to_verified_usable_ms: number | null;
  mean_total_tokens: number;
  mean_list_usd: number;
  total_missed_blockers: number;
  total_repair_regressions: number;
}

export interface PairedContrastSummary {
  label: string;
  baseline: string;
  candidate: string;
  metric: string;
  n_pairs: number;
  n_excluded: number;
  mean_delta: number | null;
  ci_low: number | null;
  ci_high: number | null;
  mcnemar_p?: number;
}

export interface MatrixRunOutput {
  schema_version: 1;
  mode: 'offline_deterministic';
  evidence_scope: 'mechanical_verification_only';
  empirical_lift_claim: false;
  simulation_disclaimer: string;
  billed_usd_total: 0;
  ledger_verified: boolean;
  price_table: { file: string; sha256: string };
  budget_contract: SharedBudgetContract;
  topology_trials: OrchestrationTrialResult[];
  ablation_trials: OrchestrationTrialResult[];
  topology_summary: TopologySummaryRow[];
  ablation_summary: AblationSummaryRow[];
  paired_contrasts: PairedContrastSummary[];
  ablation_contrasts: PairedContrastSummary[];
  blind_exports: BlindEvalExportRecord[];
}

function summarizeGroup(rows: readonly OrchestrationTrialResult[]): TopologySummaryRow {
  const first = rows[0]!;
  const n = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    topology: first.topology,
    comparison_group: first.comparison_group,
    main_model: first.main_model,
    delegate_model: first.delegate_model,
    n,
    passed,
    pass_rate: round4(passed / n),
    mean_time_to_first_useful_foreground_ms: Math.round(avg(rows.map((r) => r.latency.time_to_first_useful_foreground_ms))),
    mean_foreground_wall_ms: Math.round(avg(rows.map((r) => r.latency.foreground_wall_ms))),
    mean_unfinished_background_drain_ms: Math.round(avg(rows.map((r) => r.latency.unfinished_background_drain_ms))),
    mean_coordination_overhead_ms: Math.round(avg(rows.map((r) => r.latency.coordination_overhead_ms))),
    mean_recovery_overhead_ms: Math.round(avg(rows.map((r) => r.latency.recovery_overhead_ms))),
    verified_usable_complete_count: rows.filter((r) => r.latency.total_time_to_verified_usable_ms !== null).length,
    mean_total_time_to_verified_usable_ms: (() => {
      const vals = rows.map((r) => r.latency.total_time_to_verified_usable_ms).filter((v): v is number => v !== null);
      return vals.length > 0 ? Math.round(avg(vals)) : null;
    })(),
    itt_rollup: computeObjectiveIttRollup(rows),
    mean_background_compute_ms: Math.round(avg(rows.map((r) => r.latency.background_compute_ms))),
    mean_critical_path_ms: Math.round(avg(rows.map((r) => r.latency.critical_path_ms))),
    mean_total_tokens: Math.round(avg(rows.map((r) => r.tokens.total_tokens))),
    mean_list_usd: Number(avg(rows.map((r) => r.cost.list_usd)).toFixed(6)),
    total_billed_usd: Number(rows.reduce((a, r) => a + r.cost.billed_usd, 0).toFixed(6)),
    total_missed_blockers: rows.reduce((a, r) => a + r.missed_blockers, 0),
    total_repair_regressions: rows.reduce((a, r) => a + r.repair_regressions, 0),
    total_clean_churn: rows.reduce((a, r) => a + r.clean_churn, 0),
    mean_complexity_delta: roundDec(avg(rows.map((r) => r.complexity_delta)), 4),
    total_human_interventions: rows.reduce((a, r) => a + r.human_interventions, 0),
    all_no_future_traps_blocked: rows.every((r) => r.no_future_access_trap_blocked),
    all_budget_parity_ok: rows.every((r) => r.budget_parity_ok),
  };
}

function summarizeAblation(preset: AblationPreset, rows: readonly OrchestrationTrialResult[]): AblationSummaryRow {
  const n = rows.length;
  const passed = rows.filter((r) => r.passed).length;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    ablation_id: preset.id,
    label: preset.label,
    dropped_stages: [...preset.dropped_stages],
    n,
    passed,
    pass_rate: round4(passed / n),
    verified_usable_complete_count: rows.filter((r) => r.latency.total_time_to_verified_usable_ms !== null).length,
    mean_foreground_wall_ms: Math.round(avg(rows.map((r) => r.latency.foreground_wall_ms))),
    mean_total_time_to_verified_usable_ms: (() => {
      const vals = rows.map((r) => r.latency.total_time_to_verified_usable_ms).filter((v): v is number => v !== null);
      return vals.length > 0 ? Math.round(avg(vals)) : null;
    })(),
    mean_total_tokens: Math.round(avg(rows.map((r) => r.tokens.total_tokens))),
    mean_list_usd: Number(avg(rows.map((r) => r.cost.list_usd)).toFixed(6)),
    total_missed_blockers: rows.reduce((a, r) => a + r.missed_blockers, 0),
    total_repair_regressions: rows.reduce((a, r) => a + r.repair_regressions, 0),
  };
}

function computeContrast(
  label: string,
  baselineName: string,
  candidateName: string,
  metric: string,
  aRows: readonly OrchestrationTrialResult[],
  bRows: readonly OrchestrationTrialResult[],
  extract: (r: OrchestrationTrialResult) => number | null,
  isBinary: boolean,
): PairedContrastSummary {
  const bMap = new Map(bRows.map((r) => [r.fixture_id, r]));
  const aObs: Observation[] = [];
  const bObs: Observation[] = [];
  for (const a of aRows) {
    const b = bMap.get(a.fixture_id);
    const va = extract(a);
    const vb = b ? extract(b) : null;
    const bothAvail = va !== null && vb !== null;
    aObs.push({
      id: a.fixture_id,
      cluster: a.cluster,
      value: bothAvail ? va : null,
      eligible: bothAvail,
      reason: bothAvail ? undefined : 'unavailable_incomplete_outcome',
    });
    if (b) {
      bObs.push({
        id: b.fixture_id,
        cluster: b.cluster,
        value: bothAvail ? vb : null,
        eligible: bothAvail,
        reason: bothAvail ? undefined : 'unavailable_incomplete_outcome',
      });
    }
  }
  const eligibleCount = aObs.filter((o) => o.eligible).length;
  if (eligibleCount === 0) {
    return {
      label,
      baseline: baselineName,
      candidate: candidateName,
      metric,
      n_pairs: 0,
      n_excluded: aObs.length,
      mean_delta: null,
      ci_low: null,
      ci_high: null,
    };
  }
  const pairing = pairObservations(aObs, bObs);
  const stat = clusteredPairedDelta(pairing.pairs, { seed: 285329, draws: 2000 });
  const out: PairedContrastSummary = {
    label,
    baseline: baselineName,
    candidate: candidateName,
    metric,
    n_pairs: pairing.pairs.length,
    n_excluded: pairing.excluded.length,
    mean_delta: roundDec(stat.delta, 4),
    ci_low: stat.ci95 ? roundDec(stat.ci95[0], 4) : null,
    ci_high: stat.ci95 ? roundDec(stat.ci95[1], 4) : null,
  };
  if (isBinary) {
    out.mcnemar_p = round4(exactMcNemar(pairing.pairs).p_two_sided);
  }
  return out;
}

export interface LiveLeaseOptions {
  ledgerPath: string;
  runId: string;
  leaseUsd: number;
  resume: boolean;
  maxOutputTokens?: number | null;
}

/**
 * Fail-closed live-mode budget lease opener enforcing the repository invariant:
 * "A restart cannot create spending authority."
 * Resuming passes requireExisting: true, allowGrow: false, newRun: false so a
 * missing ledger or cap-growth attempt fails closed with zero spend.
 */
export function openOrchestrationLiveLease(opts: LiveLeaseOptions): BudgetRun {
  if (!Number.isFinite(opts.leaseUsd) || opts.leaseUsd <= 0) {
    throw new RunnerError('HE-ORCH-LEDGER-001', 'Live lease requires a positive --lease-usd cap.');
  }
  try {
    return BudgetRun.openLease({
      runId: opts.runId,
      leaseUsd: opts.leaseUsd,
      ledgerPath: opts.ledgerPath,
      maxOutputTokens: opts.maxOutputTokens ?? null,
      runner: 'lease',
      requireExisting: opts.resume,
      newRun: false,
      allowGrow: false,
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      throw new RunnerError('HE-ORCH-LEDGER-002', err.message);
    }
    throw err;
  }
}

export function verifyOfflineZeroSpendLedger(): boolean {
  const dir = mkdtempSync(join(tmpdir(), 'warp-orch-ledger-'));
  const ledgerPath = join(dir, 'offline-zero.sqlite');
  try {
    initLedger({ ledgerPath, programCapUsd: 0.01, reason: 'warp-orchestration offline $0 verification' });
    const status = ledgerStatus({ ledgerPath });
    const verify = verifyLedger(ledgerPath);
    if (status.totals.committed_usd !== 0) {
      throw new BudgetExceededError(`Offline run unexpectedly committed $${status.totals.committed_usd}`);
    }
    closeLedgers();
    return verify.ok && status.totals.committed_usd === 0;
  } finally {
    closeLedgers();
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runOrchestrationMatrix(opts: {
  fixtures: readonly OrchestrationFixture[];
  modelPair?: ModelPairConfig;
  budget?: SharedBudgetContract;
  includeAblations?: boolean;
  ablationTopology?: TopologyId;
  customAblation?: AblationPreset;
  topologyFilter?: TopologyId;
}): MatrixRunOutput {
  const budget = opts.budget ?? DEFAULT_SHARED_BUDGET;
  const defs = buildTopologyDefinitions({ modelPair: opts.modelPair, budget });
  assertStructuralModelAndBudgetParity(defs);
  const ledgerVerified = verifyOfflineZeroSpendLedger();

  const activeDefs = opts.topologyFilter ? defs.filter((d) => d.id === opts.topologyFilter) : defs;
  const activePreset = opts.customAblation ?? STANDARD_ABLATION_PRESETS[0]!;
  const topologyTrials: OrchestrationTrialResult[] = [];
  const blindExports: BlindEvalExportRecord[] = [];
  for (const def of activeDefs) {
    for (const fixture of opts.fixtures) {
      // diff-guard-ok: each trial runs in its own isolated temporary pinned git sandbox
      const { result, blindExport } = runOrchestrationTrial({
        fixture,
        topologyDef: def,
        ablation: activePreset,
        captureBlindExport: true,
      });
      topologyTrials.push(result);
      if (blindExport) blindExports.push(blindExport);
    }
  }

  const ablationTrials: OrchestrationTrialResult[] = [];
  const ablationSummary: AblationSummaryRow[] = [];
  const ablationContrasts: PairedContrastSummary[] = [];
  if (opts.includeAblations !== false && !opts.topologyFilter && !opts.customAblation) {
    const abTargetId = opts.ablationTopology ?? 'captain';
    const abTarget = defs.find((d) => d.id === abTargetId)!;
    const baseAbRows = topologyTrials.filter((r) => r.topology === abTargetId);
    ablationSummary.push(summarizeAblation(STANDARD_ABLATION_PRESETS[0]!, baseAbRows));
    for (const preset of STANDARD_ABLATION_PRESETS.slice(1)) {
      const presetRows: OrchestrationTrialResult[] = [];
      for (const fixture of opts.fixtures) {
        // diff-guard-ok: each ablation trial runs in its own isolated temporary pinned git sandbox
        const { result } = runOrchestrationTrial({
          fixture,
          topologyDef: abTarget,
          ablation: preset,
          captureBlindExport: false,
        });
        ablationTrials.push(result);
        presetRows.push(result);
      }
      ablationSummary.push(summarizeAblation(preset, presetRows));
      ablationContrasts.push(
        computeContrast(
          `Ablation pass delta: baseline_full -> ${preset.label}`,
          'baseline_full',
          preset.id,
          'pass_rate',
          baseAbRows,
          presetRows,
          (r) => (r.passed ? 1 : 0),
          true,
        ),
      );
    }
  }

  const byTopology = (id: TopologyId) => topologyTrials.filter((r) => r.topology === id);
  const activeIds = activeDefs.map((d) => d.id);
  const topologySummary = activeIds.map((id) => summarizeGroup(byTopology(id)));

  const pairedContrasts: PairedContrastSummary[] = opts.topologyFilter ? [] : [
    computeContrast(
      'Structure contrast (equal model + equal budget): solo -> research_delegate_equal',
      'solo',
      'research_delegate_equal',
      'pass_rate',
      byTopology('solo'),
      byTopology('research_delegate_equal'),
      (r) => (r.passed ? 1 : 0),
      true,
    ),
    computeContrast(
      'Model substitution contrast (equal delegated structure): research_delegate_equal -> research_delegate_cheaper',
      'research_delegate_equal',
      'research_delegate_cheaper',
      'pass_rate',
      byTopology('research_delegate_equal'),
      byTopology('research_delegate_cheaper'),
      (r) => (r.passed ? 1 : 0),
      true,
    ),
    computeContrast(
      'Foreground latency delta: solo -> parallel',
      'solo',
      'parallel',
      'foreground_wall_ms',
      byTopology('solo'),
      byTopology('parallel'),
      (r) => r.latency.foreground_wall_ms,
      false,
    ),
    computeContrast(
      'Total time to verified usable result delta: solo -> parallel',
      'solo',
      'parallel',
      'total_time_to_verified_usable_ms',
      byTopology('solo'),
      byTopology('parallel'),
      (r) => r.latency.total_time_to_verified_usable_ms,
      false,
    ),
    computeContrast(
      'Adaptive routing vs unconditional parallel on clean-control churn',
      'parallel',
      'adaptive',
      'clean_churn',
      byTopology('parallel'),
      byTopology('adaptive'),
      (r) => r.clean_churn,
      false,
    ),
  ];

  return {
    schema_version: 1,
    mode: 'offline_deterministic',
    evidence_scope: 'mechanical_verification_only',
    empirical_lift_claim: false,
    simulation_disclaimer: MECHANICAL_VERIFICATION_DISCLAIMER,
    billed_usd_total: 0,
    ledger_verified: ledgerVerified,
    price_table: priceTableIdentity(),
    budget_contract: { ...budget },
    topology_trials: topologyTrials,
    ablation_trials: ablationTrials,
    topology_summary: topologySummary,
    ablation_summary: ablationSummary,
    paired_contrasts: pairedContrasts,
    ablation_contrasts: ablationContrasts,
    blind_exports: blindExports,
  };
}

export interface ExpansionModelSpec {
  family_label: string;
  main_model: string;
  cheap_delegate_model: string;
}

export const FRONTIER_EXPANSION_FAMILIES: readonly ExpansionModelSpec[] = [
  { family_label: 'Gemini 4 Neon + Hydrogen delegate', main_model: 'google:gemini-4-neon', cheap_delegate_model: 'google:gemini-4-hydrogen' },
  { family_label: 'Claude Opus 5.5 + Haiku 5.5 delegate', main_model: 'anthropic:claude-opus-5-5', cheap_delegate_model: 'anthropic:claude-haiku-5-5' },
  { family_label: 'GPT-6.3 Astra + GPT-6.2 Sol delegate', main_model: 'openai:gpt-6.3-astra', cheap_delegate_model: 'openai:gpt-6.2-sol' },
];

export function buildPaidExpansionTable(
  families: readonly ExpansionModelSpec[] = FRONTIER_EXPANSION_FAMILIES,
  at: Date = DEFAULT_PRICE_DATE,
): {
  price_table: { file: string; sha256: string };
  billed_usd_spent_now: 0;
  families: Array<{
    family_label: string;
    main_model: string;
    cheap_delegate_model: string;
    rows: PaidExpansionEstimateRow[];
    full_6_setup_10_tasks_x1_usd: number;
    full_6_setup_20_tasks_x2_usd: number;
  }>;
} {
  const assumptions: Record<
    TopologyId,
    {
      mainIn: number;
      mainCr: number;
      mainCw: number;
      mainOut: number;
      delIn: number;
      delCr: number;
      delCw: number;
      delOut: number;
      requests: number;
      group: 'structural_equal_model_budget' | 'model_substitution';
    }
  > = {
    solo: { mainIn: 18_000, mainCr: 45_000, mainCw: 10_000, mainOut: 3_500, delIn: 0, delCr: 0, delCw: 0, delOut: 0, requests: 8, group: 'structural_equal_model_budget' },
    research_delegate_equal: { mainIn: 15_000, mainCr: 40_000, mainCw: 8_000, mainOut: 3_000, delIn: 14_000, delCr: 20_000, delCw: 5_000, delOut: 2_200, requests: 12, group: 'structural_equal_model_budget' },
    research_delegate_cheaper: { mainIn: 15_000, mainCr: 40_000, mainCw: 8_000, mainOut: 3_000, delIn: 14_000, delCr: 20_000, delCw: 5_000, delOut: 2_200, requests: 12, group: 'model_substitution' },
    parallel: { mainIn: 16_000, mainCr: 42_000, mainCw: 9_000, mainOut: 3_200, delIn: 26_000, delCr: 34_000, delCw: 8_000, delOut: 4_400, requests: 18, group: 'structural_equal_model_budget' },
    captain: { mainIn: 17_000, mainCr: 44_000, mainCw: 9_000, mainOut: 3_400, delIn: 22_000, delCr: 30_000, delCw: 7_000, delOut: 3_800, requests: 16, group: 'structural_equal_model_budget' },
    adaptive: { mainIn: 16_500, mainCr: 42_000, mainCw: 8_500, mainOut: 3_100, delIn: 10_000, delCr: 15_000, delCw: 3_500, delOut: 1_800, requests: 11, group: 'structural_equal_model_budget' },
  };

  const outFamilies = families.map((fam) => {
    const rows: PaidExpansionEstimateRow[] = TOPOLOGY_IDS.map((setup) => {
      const a = assumptions[setup];
      const delegateModel =
        setup === 'solo'
          ? null
          : setup === 'research_delegate_cheaper'
            ? fam.cheap_delegate_model
            : fam.main_model;
      const mainUsd = computeListUsd(
        fam.main_model,
        { input_tokens: a.mainIn, output_tokens: a.mainOut, cache_read_tokens: a.mainCr, cache_write_tokens: a.mainCw },
        at,
      );
      const delUsd = delegateModel
        ? computeListUsd(
            delegateModel,
            { input_tokens: a.delIn, output_tokens: a.delOut, cache_read_tokens: a.delCr, cache_write_tokens: a.delCw },
            at,
          )
        : 0;
      const perTask = Number((mainUsd + delUsd).toFixed(4));
      return {
        setup,
        comparison_group: a.group,
        main_model: fam.main_model,
        delegate_model: delegateModel,
        avg_input_tokens_per_task: a.mainIn + a.delIn + a.mainCw + a.delCw,
        avg_cache_read_tokens_per_task: a.mainCr + a.delCr,
        avg_output_tokens_per_task: a.mainOut + a.delOut,
        avg_requests_per_task: a.requests,
        per_task_list_usd: perTask,
        tasks_10_x1_list_usd: Number((perTask * 10).toFixed(2)),
        tasks_10_x2_list_usd: Number((perTask * 20).toFixed(2)),
        tasks_20_x1_list_usd: Number((perTask * 20).toFixed(2)),
        tasks_20_x2_list_usd: Number((perTask * 40).toFixed(2)),
      };
    });
    const full10x1 = Number(rows.reduce((s, r) => s + r.tasks_10_x1_list_usd, 0).toFixed(2));
    const full20x2 = Number(rows.reduce((s, r) => s + r.tasks_20_x2_list_usd, 0).toFixed(2));
    return {
      family_label: fam.family_label,
      main_model: fam.main_model,
      cheap_delegate_model: fam.cheap_delegate_model,
      rows,
      full_6_setup_10_tasks_x1_usd: full10x1,
      full_6_setup_20_tasks_x2_usd: full20x2,
    };
  });

  return {
    price_table: priceTableIdentity(),
    billed_usd_spent_now: 0,
    families: outFamilies,
  };
}
