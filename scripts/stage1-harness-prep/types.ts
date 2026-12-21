/**
 * Shared types, locked dual-model symmetric frontier defaults (600s / 32768 output tokens),
 * termination/functional separation schema, and unconditional paid-call lock.
 */

import { STAGE0_PAID_CALLS_LOCKED } from '../stage0-cost-guard/index.ts';

/**
 * Unconditional code-level hard lock preventing any live paid Stage-1 API call
 * or cloud VM dispatch until explicit authorization unlocks this constant.
 */
export const STAGE1_PAID_CALLS_LOCKED = true as const;

export const STAGE1_SYMMETRIC_TIMEOUT_SECONDS = 600 as const;
export const STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS = 32_768 as const;

export type Stage1Provider = 'anthropic' | 'openai';

export interface Stage1ModelProfile {
  modelId: string;
  provider: Stage1Provider;
  modelName: string;
  endpointPathTemplate: string;
  wireEffort: 'high';
  effortWireField: string;
  requestedMaxOutputTokens: number;
  modelHardMaxOutputTokens: number;
  effectiveMaxOutputTokens: number;
  timeoutSeconds: number;
  longPromptThresholdTokens: number | null;
}

export const STAGE1_MODEL_PROFILES: readonly Stage1ModelProfile[] = [
  {
    modelId: 'anthropic:claude-opus-5-5',
    provider: 'anthropic',
    modelName: 'claude-opus-5-5',
    endpointPathTemplate: '/<slot>/anthropic/v1/messages',
    wireEffort: 'high',
    effortWireField: 'output_config.effort="high" (adaptive thinking inside max_tokens)',
    requestedMaxOutputTokens: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
    modelHardMaxOutputTokens: 128_000,
    effectiveMaxOutputTokens: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
    timeoutSeconds: STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
    longPromptThresholdTokens: null,
  },
  {
    modelId: 'openai:gpt-6.3-astra',
    provider: 'openai',
    modelName: 'gpt-6.3-astra',
    endpointPathTemplate: '/<slot>/openai/v1/responses',
    wireEffort: 'high',
    effortWireField: 'reasoning.effort="high" (Responses API max_output_tokens)',
    requestedMaxOutputTokens: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
    modelHardMaxOutputTokens: 128_000,
    effectiveMaxOutputTokens: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
    timeoutSeconds: STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
    longPromptThresholdTokens: 272_000,
  },
] as const;

export type TerminationClass =
  | 'completed'
  | 'output_length_truncation'
  | 'timeout'
  | 'budget_refused'
  | 'provider_error'
  | 'harness_error'
  | 'interrupted';

export type FunctionalResult =
  | 'pass'
  | 'fail'
  | 'not_evaluated_timeout'
  | 'not_evaluated_output_length_truncation'
  | 'not_evaluated_budget_refused'
  | 'not_evaluated_interrupted'
  | 'not_evaluated_error'
  | 'pending_grader';

export interface PreservedIntermediatePatchSummary {
  checkpoints: string[];
  stash_recovered: boolean;
  stash_count: number;
  patch_sha256: string | null;
  diff_bytes: number;
  working_tree_diff_bytes: number;
  stash_diff_bytes: number;
  teardown_error: string | null;
}

export interface SessionTerminationClassification {
  strict_completion: boolean;
  termination_class: TerminationClass;
  infra_failure_class: Exclude<TerminationClass, 'completed'> | null;
  functional_result: FunctionalResult;
  exit_code: number;
  truncated: boolean;
  policy_abstention_detected: boolean;
  zero_diff_clean: boolean;
  preserved_intermediate_patch_used: boolean;
  stop_reason: string | null;
  detail: string;
  assistant_turns: number;
  tool_calls: number;
}

export interface InstructionIsolationEntry {
  relPath: string;
  quarantinePath: string;
  type: 'file' | 'dir';
  sha256: string | null;
  gitTracked: boolean;
}

export interface InstructionIsolationManifest {
  workspace: string;
  quarantineDir: string;
  isolatedAt: string;
  entries: InstructionIsolationEntry[];
}

export interface StashCheckpointEntry {
  index: number;
  ref: string;
  commit: string | null;
  subject: string;
  patch_file: string;
  diff_bytes: number;
  sha256: string;
}

export interface WorkspaceCheckpointManifest {
  captured_at: string;
  reason: string;
  workspace: string;
  patch_file: string;
  patch_sha256: string;
  working_tree_diff_bytes: number;
  stash_count: number;
  stash_diff_bytes: number;
  effective_recovered_diff_bytes: number;
  stash_entries: StashCheckpointEntry[];
  untracked_files: Array<{ rel_path: string; bytes: number; sha256: string }>;
}

export interface Stage1CellSpec {
  cellId: string;
  modelId: string;
  arm: 'minimal_unaided' | 'shipped_gstack';
  blindDefectCount: number;
  cleanControlCount: number;
  perCaseCapUsd: number;
}

export interface Stage1BudgetScenarioInput {
  scenarioName: string;
  cells: readonly Stage1CellSpec[];
  preflightCapUsdByModel: Record<string, number>;
  preflightMode?: 'per_cell' | 'per_model';
  maxTurnsPerCase?: number;
  maxOutputTokensPerCall?: number;
  timeoutSeconds?: number;
  maxTaskRetries?: number;
  maxTransportRetriesPerCall?: number;
  expectedApiUsd?: number;
  expectedVmHours?: number;
  maxVmHours?: number;
  vmExpectedHourlyRateUsd?: number;
  vmReserveHourlyRateUsd?: number;
  reviewBudgetUsd: number;
  capyVmRuntimeUsd: number;
  dockerComputeUsd: number;
  restartCrashAllowanceUsd?: number;
  outstandingPriorChargesUsd?: number;
  outstandingCarryBufferUsd: number;
  contingencyBufferUsd: number;
}

export interface PerModelRequestUpperBoundRow {
  model_id: string;
  standard_rates_per_mtok: { input: number; dearest_input: number; output: number; cache_read: number; cache_write: number | null };
  long_prompt_tier: { threshold_tokens: number; input: number; dearest_input: number; output: number; cache_read: number; cache_write: number | null } | null;
  max_output_tokens: number;
  max_output_only_standard_usd: number;
  max_output_only_long_usd: number | null;
  formula_standard: string;
  formula_long: string | null;
  sample_bounds_usd: Record<string, number>;
}

export interface Stage1BudgetModelOutput {
  schema: 'stage1-budget-model/1';
  scenario_name: string;
  stage1_paid_calls_locked: boolean;
  stage0_paid_calls_locked: boolean;
  stage0_carryover_usd: 0;
  pricing_table_file: string;
  pricing_table_sha256: string;
  symmetric_timeout_seconds: number;
  symmetric_max_output_tokens: number;
  symmetric_max_turns_per_case: number;
  counts: {
    cell_count: number;
    blind_defects_total: number;
    clean_controls_total: number;
    evaluated_sessions: number;
    preflight_sessions: number;
    total_sessions: number;
  };
  vm_tariff: {
    expected_hourly_rate_usd: number;
    reserve_hourly_rate_usd: number;
    expected_vm_hours: number;
    max_vm_hours: number;
    expected_vm_usd: number;
    max_vm_cap_usd: number;
  };
  per_model_request_bounds: PerModelRequestUpperBoundRow[];
  cells: Array<{
    cell_id: string;
    model_id: string;
    arm: string;
    cases: number;
    blind_defects: number;
    clean_controls: number;
    per_case_cap_usd: number;
    cell_worst_case_usd: number;
  }>;
  expected_summary_usd: {
    expected_api_usd: number | null;
    expected_vm_usd: number;
    expected_all_in_usd: number | null;
  };
  components_usd: {
    evaluated_cases_worst_case_usd: number;
    preflights_worst_case_usd: number;
    worst_case_api_total_usd: number;
    task_retry_reserve_usd: number;
    transport_retries_incremental_usd: number;
    review_budget_usd: number;
    capy_vm_runtime_usd: number;
    docker_compute_usd: number;
    infra_total_usd: number;
    restart_crash_allowance_usd: number;
    outstanding_prior_charges_usd: number;
    outstanding_carry_buffer_usd: number;
    enforceable_sum_before_unallocated_buffer_usd: number;
    contingency_buffer_usd: number;
    enforceable_ceiling_usd: number;
  };
  invariant: string;
  invariant_holds: boolean;
}

export function assertStage1ConstantsLocked(): void {
  if (STAGE1_PAID_CALLS_LOCKED !== true || STAGE0_PAID_CALLS_LOCKED !== true) {
    throw new Error('Paid-call locks must remain true during offline prep.');
  }
}
