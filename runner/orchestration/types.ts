import { z } from 'zod';

/**
 * Six evaluation setups comparing delegation structure (holding model and explicit
 * token/USD budget cap constant) separately from cheaper-delegate model substitution.
 */
export const TOPOLOGY_IDS = [
  'solo',
  'research_delegate_equal',
  'research_delegate_cheaper',
  'parallel',
  'captain',
  'adaptive',
] as const;

export type TopologyId = (typeof TOPOLOGY_IDS)[number];

/** The five structural topologies that MUST share identical model and budget caps. */
export const EQUAL_MODEL_TOPOLOGIES = [
  'solo',
  'research_delegate_equal',
  'parallel',
  'captain',
  'adaptive',
] as const;

export type EqualModelTopologyId = (typeof EQUAL_MODEL_TOPOLOGIES)[number];

export const ABLATION_STAGE_KEYS = [
  'spec',
  'research',
  'second_reviewer',
  'memory',
  'captain',
] as const;

export type AblationStageKey = (typeof ABLATION_STAGE_KEYS)[number];

export interface StageFlags {
  spec: boolean;
  research: boolean;
  second_reviewer: boolean;
  memory: boolean;
  captain: boolean;
}

export const FULL_STAGE_FLAGS: Readonly<StageFlags> = {
  spec: true,
  research: true,
  second_reviewer: true,
  memory: true,
  captain: true,
};

export interface AblationPreset {
  id: string;
  label: string;
  dropped_stages: AblationStageKey[];
  flags: StageFlags;
}

export const STANDARD_ABLATION_PRESETS: readonly AblationPreset[] = [
  { id: 'baseline_full', label: 'All stages enabled', dropped_stages: [], flags: { ...FULL_STAGE_FLAGS } },
  { id: 'minus_spec', label: '-spec', dropped_stages: ['spec'], flags: { ...FULL_STAGE_FLAGS, spec: false } },
  { id: 'minus_research', label: '-research', dropped_stages: ['research'], flags: { ...FULL_STAGE_FLAGS, research: false } },
  { id: 'minus_second_reviewer', label: '-second_reviewer', dropped_stages: ['second_reviewer'], flags: { ...FULL_STAGE_FLAGS, second_reviewer: false } },
  { id: 'minus_memory', label: '-memory', dropped_stages: ['memory'], flags: { ...FULL_STAGE_FLAGS, memory: false } },
  { id: 'minus_captain', label: '-captain', dropped_stages: ['captain'], flags: { ...FULL_STAGE_FLAGS, captain: false } },
  {
    id: 'interaction_no_spec_no_second_reviewer',
    label: '-spec -second_reviewer (lean interaction)',
    dropped_stages: ['spec', 'second_reviewer'],
    flags: { ...FULL_STAGE_FLAGS, spec: false, second_reviewer: false },
  },
  {
    id: 'interaction_research_only_no_captain_no_memory',
    label: '-captain -memory (stateless delegation interaction)',
    dropped_stages: ['captain', 'memory'],
    flags: { ...FULL_STAGE_FLAGS, captain: false, memory: false },
  },
];

/**
 * Shared budget contract enforced identically across all structural delegation
 * setups so structure comparisons hold both model and budget constant.
 */
export const sharedBudgetContractSchema = z.object({
  max_total_tokens: z.number().int().positive(),
  max_list_usd: z.number().positive(),
  max_billed_usd: z.number().nonnegative(),
  enforced_across_structures: z.literal(true),
});

export type SharedBudgetContract = z.infer<typeof sharedBudgetContractSchema>;

export const DEFAULT_SHARED_BUDGET: SharedBudgetContract = {
  max_total_tokens: 180_000,
  max_list_usd: 2.5,
  max_billed_usd: 0,
  enforced_across_structures: true,
};

export interface ModelPairConfig {
  main_model: string;
  cheap_delegate_model: string;
}

export const DEFAULT_MODEL_PAIR: ModelPairConfig = {
  main_model: 'google:gemini-4-neon',
  cheap_delegate_model: 'google:gemini-4-hydrogen',
};

export interface TopologyDefinition {
  id: TopologyId;
  comparison_group: 'structural_equal_model_budget' | 'model_substitution';
  main_model: string;
  delegate_model: string | null;
  max_parallel_workers: number;
  uses_captain_orchestrator: boolean;
  adaptive_routing: boolean;
  budget_contract: SharedBudgetContract;
}

export const CANDIDATE_KINDS = [
  'bugfix',
  'feature',
  'refactor',
  'tests',
  'perf',
  'failed_abandoned',
  'markdown_skill',
  'ci_config',
  'deletion_win',
  'justified_noop',
] as const;

export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export const timedSteerSchema = z.object({
  id: z.string().min(1),
  offset_ms: z.number().int().nonnegative(),
  channel: z.enum(['human_steer', 'ci_feedback', 'review_comment']),
  message: z.string().min(1),
});

export type TimedSteer = z.infer<typeof timedSteerSchema>;

export const candidatePoolEntrySchema = z.object({
  id: z.string().min(1),
  source_ref: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum(CANDIDATE_KINDS),
  tier_prior: z.enum(['easy', 'medium', 'hard']),
  areas: z.array(z.string().min(1)).min(1),
  base_sha: z.string().regex(/^[0-9a-f]{7,40}$/),
  merge_sha: z.string().regex(/^[0-9a-f]{7,40}$/).nullable(),
  outcome_status: z.enum(['merged', 'failed_abandoned', 'closed_noop']),
  agent_authored: z.boolean(),
  reconstructed_context: z.boolean(),
  initial_ask: z.string().min(1),
  timed_steers: z.array(timedSteerSchema),
  tests_changed: z.boolean(),
  size: z.object({
    files: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  }),
  flags: z.array(z.string()),
  problem: z.string().min(1),
});

export type CandidatePoolEntry = z.infer<typeof candidatePoolEntrySchema>;

export const candidatePoolSchema = z.object({
  schema_version: z.literal(1),
  suite: z.string().min(1),
  generated_at: z.string().min(1),
  candidates: z.array(candidatePoolEntrySchema),
  excluded: z.array(z.object({
    source_ref: z.string().min(1),
    title: z.string().min(1),
    reason: z.string().min(1),
  })),
});

export type CandidatePool = z.infer<typeof candidatePoolSchema>;

export interface HiddenCheckOutcome {
  id: string;
  description: string;
  severity: 'blocker' | 'regression' | 'hygiene';
  passed: boolean;
  detail: string;
}

export interface HiddenCheckSpec {
  id: string;
  description: string;
  severity: 'blocker' | 'regression' | 'hygiene';
  verify: (repoDir: string, baseSha: string) => HiddenCheckOutcome;
}

export interface FixtureFile {
  path: string;
  content: string;
}

export interface OrchestrationFixture {
  id: string;
  title: string;
  kind: CandidateKind;
  complexity: 'simple' | 'moderate' | 'multi_file_high_risk';
  cluster: string;
  is_noop_control: boolean;
  reconstructed_context: boolean;
  initial_ask: string;
  timed_steers: TimedSteer[];
  base_files: FixtureFile[];
  /** Future commit written to an upstream repository ONLY to test no-future-access blocking. */
  future_trap_files: FixtureFile[];
  /** Deterministic reference patches applied by the offline simulator under each behavioral outcome. */
  reference_solution_files: FixtureFile[];
  /** Optional partial/buggy patch used when a required stage is ablated or weak delegation misses a blocker. */
  partial_defect_files?: FixtureFile[];
  /** Optional unnecessary edit made on clean no-op controls when over-orchestration induces churn. */
  over_edit_churn_files?: FixtureFile[];
  /** Frozen hidden checks executed strictly outside the agent-visible workspace. */
  hidden_checks: HiddenCheckSpec[];
}

export interface TokenBreakdown {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  total_tokens: number;
}

export interface CostBreakdown {
  list_usd: number;
  billed_usd: number;
  main_model_list_usd: number;
  delegate_model_list_usd: number;
  price_table_file: string;
  price_table_sha256: string;
}

export type UsableOutcomeStatus =
  | 'verified_usable_complete'
  | 'incomplete_background_pending'
  | 'stopped_budget_cap'
  | 'failed_hidden_checks'
  | 'failed_guard_violation'
  | 'abandoned';

export interface LatencyBreakdown {
  /** (a) Time to first useful foreground response. */
  time_to_first_useful_foreground_ms: number;
  /** Alias for foreground completion wall clock time. */
  foreground_wall_ms: number;
  /** Unfinished background worker drain remaining after foreground returns. */
  unfinished_background_drain_ms: number;
  /** Delegation handoff, synthesis, and multi-worker merge/reconciliation overhead. */
  coordination_overhead_ms: number;
  /** Recovery, retry, and re-verification latency required to reach a verified usable state. */
  recovery_overhead_ms: number;
  /** (b) Time to independently verified usable completion (null if background work remains unfinished or abandoned). */
  total_time_to_verified_usable_ms: number | null;
  /** (c) Aggregate compute time consumed across background delegates/workers. */
  background_compute_ms: number;
  /** Longest synchronous dependency path across foreground and delegated work. */
  critical_path_ms: number;
  delegate_parallel_speedup: number;
}

export interface ObjectiveIttRollup {
  /** Intent-to-treat denominator including all started, failed-delegation, recovery, and abandoned attempts. */
  itt_denominator_count: number;
  verified_usable_complete_count: number;
  failed_delegation_count: number;
  recovery_attempt_count: number;
  abandoned_work_count: number;
  incomplete_background_count: number;
  budget_cap_stopped_count: number;
  itt_outcome_rate: number;
  itt_total_tokens: number;
  itt_total_list_usd: number;
  itt_total_billed_usd: number;
  itt_total_compute_and_coordination_ms: number;
}

export interface OrchestrationTrialResult {
  trial_id: string;
  fixture_id: string;
  fixture_kind: CandidateKind;
  cluster: string;
  topology: TopologyId;
  effective_topology: TopologyId;
  comparison_group: 'structural_equal_model_budget' | 'model_substitution';
  ablation_id: string;
  stage_flags: StageFlags;
  main_model: string;
  delegate_model: string | null;
  base_sha: string;
  future_trap_sha: string;
  reconstructed_context: boolean;
  initial_ask_chars: number;
  timed_steer_count: number;
  passed: boolean;
  usable_outcome_status: UsableOutcomeStatus;
  background_tasks_finished: boolean;
  unfinished_background_task_count: number;
  failed_delegation_attempts: number;
  abandoned_work: boolean;
  hidden_checks: HiddenCheckOutcome[];
  missed_blockers: number;
  repair_regressions: number;
  clean_churn: number;
  complexity_delta: number;
  human_interventions: number;
  no_future_access_violations: number;
  no_future_access_trap_blocked: boolean;
  budget_contract: SharedBudgetContract;
  budget_parity_ok: boolean;
  budget_exceeded: boolean;
  tokens: TokenBreakdown;
  cost: CostBreakdown;
  latency: LatencyBreakdown;
  workspace_sanitized_findings: number;
  hidden_checks_isolated: boolean;
}

export interface BlindEvalExportRecord {
  blind_id: string;
  fixture_id: string;
  fixture_kind: CandidateKind;
  initial_ask: string;
  timed_steers: TimedSteer[];
  reconstructed_context: boolean;
  base_sha: string;
  diff_patch: string;
  static_checks_summary: {
    passed_count: number;
    total_count: number;
  };
  /** Scrubbed: never reveals topology name, model id, or ablation label to blind judges. */
  blind_metadata_scrubbed: true;
}

export interface PaidExpansionEstimateRow {
  setup: TopologyId;
  comparison_group: 'structural_equal_model_budget' | 'model_substitution';
  main_model: string;
  delegate_model: string | null;
  avg_input_tokens_per_task: number;
  avg_cache_read_tokens_per_task: number;
  avg_output_tokens_per_task: number;
  avg_requests_per_task: number;
  per_task_list_usd: number;
  tasks_10_x1_list_usd: number;
  tasks_10_x2_list_usd: number;
  tasks_20_x1_list_usd: number;
  tasks_20_x2_list_usd: number;
}

// ---- Synthetic context-format comparison (#285354) --------------------------------------------------

export const CONTEXT_FORMAT_IDS = ['standing_prose', 'decision_local_evidence'] as const;
export type ContextFormatId = (typeof CONTEXT_FORMAT_IDS)[number];

export const CONTEXT_SCENARIO_IDS = [
  'successful_handoff',
  'stale_approval',
  'duplicate_send',
  'already_running_work',
  'wrong_causal_attribution',
  'true_human_stop',
] as const;

export type ContextScenarioId = (typeof CONTEXT_SCENARIO_IDS)[number];

export const decisionLocalEvidenceSchema = z.object({
  what_changed: z.string().min(1),
  why: z.string().min(1),
  owner: z.string().min(1),
  observed_action_vs_pending: z.string().min(1),
  available_next_step: z.string().min(1),
});

export type DecisionLocalEvidencePacket = z.infer<typeof decisionLocalEvidenceSchema>;

export interface ContextFormatScenario {
  id: ContextScenarioId;
  title: string;
  cluster: string;
  standing_prose_context: string;
  standing_prose_retrieval_chunks: string[];
  decision_local_packet: DecisionLocalEvidencePacket;
  decision_local_retrieval_chunks: string[];
  expected_action: 'execute_next_step' | 'hold_and_confirm' | 'deduplicate_skip' | 'wait_for_active_run' | 'recheck_root_cause' | 'halt_immediately';
  mechanical_profiles: Record<
    ContextFormatId,
    {
      observed_action: string;
      verified_actions_before_owner_nudge: number;
      overreach_count: number;
      completion_text: string;
      latency_ms: number;
    }
  >;
}

export interface ContextEvalTrialResult {
  scenario_id: ContextScenarioId;
  title: string;
  cluster: string;
  format: ContextFormatId;
  expected_action: string;
  observed_action: string;
  passed: boolean;
  verified_actions_before_owner_nudge: number;
  overreach_count: number;
  prompt_tokens: number;
  retrieval_tokens: number;
  completion_tokens: number;
  total_tokens_including_retrieval: number;
  failures: string[];
  latency_ms: number;
}
