/**
 * Shared types, invariants, frontier model registry, and verified adapter
 * capability matrix for the offline 2x2 harness economics evaluation.
 */

export const SCHEMA_VERSION_GYM_MANIFEST = 'gym-case-interface/1.1' as const;
export const SCHEMA_VERSION_FACTORIAL_PLAN = 'harness-2x2-plan/1' as const;
export const SCHEMA_VERSION_ECONOMICS_REPORT = 'harness-2x2-economics-report/1' as const;

/**
 * Hard code-level paid-run lock.
 *
 * All live external provider API calls and cloud VM dispatches are strictly
 * refused while PAID_RUNS_HELD is true. Unlocking live paid execution requires
 * an explicit source-level change approved after offline verification and case
 * manifest alignment.
 */
export const PAID_RUNS_HELD = true as const;

/** Strict exclusive ceiling for unsaturated defect Gym case headroom preflight. */
export const MAX_UNSATURATED_BASELINE_PASS_RATE = 0.75;

/** Matched frontier models required for the 2x2 factorial (no smaller substitutes). */
export const MATCHED_FRONTIER_MODEL_IDS = [
  'google/gemini-4-neon',
  'anthropic/claude-opus-5-5',
] as const;

export type MatchedFrontierModelId = (typeof MATCHED_FRONTIER_MODEL_IDS)[number];

export interface FrontierModelSpec {
  readonly id: MatchedFrontierModelId;
  readonly provider: 'google' | 'anthropic';
  readonly bare_model: string;
  readonly pricing_key: string;
  readonly requested_effort: 'xhigh';
  /**
   * Exact native wire effort supported by the provider API:
   * - google/gemini-4-neon: Gemini REST generationConfig.thinkingConfig.thinkingLevel
   *   supports minimal|low|medium|high (runner/proxy/effort.ts THINKING_LEVELS);
   *   'xhigh' is not accepted on Gemini wire, so maximum native tier is 'high'.
   * - anthropic/claude-opus-5-5: output_config.effort accepts 'xhigh' (or matched 'high').
   */
  readonly native_wire_effort_max: 'high' | 'xhigh';
  readonly native_wire_effort_matched: 'high';
  readonly context_window: number;
  readonly max_output_tokens_default: number;
  readonly price_per_1m_usd: {
    readonly input: number;
    readonly output: number;
    readonly cache_read: number;
    readonly cache_write: number | null;
  };
  readonly price_table_source: string;
}

/**
 * Frontier model specifications grounded in runner/pricing/prices-2026-12-11.json
 * and scripts/frontier-harbor/pin.json.
 */
export const FRONTIER_MODEL_SPECS: Readonly<Record<MatchedFrontierModelId, FrontierModelSpec>> = {
  'google/gemini-4-neon': {
    id: 'google/gemini-4-neon',
    provider: 'google',
    bare_model: 'gemini-4-neon',
    pricing_key: 'google:gemini-4-neon',
    requested_effort: 'xhigh',
    native_wire_effort_max: 'high',
    native_wire_effort_matched: 'high',
    context_window: 1_048_576,
    max_output_tokens_default: 24_576,
    price_per_1m_usd: {
      input: 3.0,
      output: 15.0,
      cache_read: 0.15,
      cache_write: null,
    },
    price_table_source: 'runner/pricing/prices-2026-12-11.json',
  },
  'anthropic/claude-opus-5-5': {
    id: 'anthropic/claude-opus-5-5',
    provider: 'anthropic',
    bare_model: 'claude-opus-5-5',
    pricing_key: 'anthropic:claude-opus-5-5',
    requested_effort: 'xhigh',
    native_wire_effort_max: 'xhigh',
    native_wire_effort_matched: 'high',
    context_window: 1_000_000,
    max_output_tokens_default: 128_000,
    price_per_1m_usd: {
      input: 4.0,
      output: 20.0,
      cache_read: 0.2,
      cache_write: 5.0,
    },
    price_table_source: 'runner/pricing/prices-2026-12-11.json',
  },
};

export type AdapterEligibility =
  | 'unconfounded_primary'
  | 'unconfounded_with_metered_housekeeping'
  | 'caveated_proxy_asymmetry'
  | 'ineligible_confounded';

export interface HarnessInterfaceSpec {
  readonly interface_id: string;
  readonly adapter_path: string;
  readonly version_pin: string;
  readonly native_providers: readonly string[];
  readonly supports_both_frontier_models: boolean;
  readonly replays_claude_thinking_through_proxy: boolean | null;
  readonly replays_gemini_thought_signature: boolean | null;
  readonly housekeeping_models: {
    readonly anthropic: string | null;
    readonly google: string | null;
  };
  readonly requires_hooks_exposure: boolean;
  readonly requires_review_exposure: boolean;
  readonly eligibility: AdapterEligibility;
  readonly summary: string;
  readonly evidence_files: readonly string[];
}

/**
 * Verified capability matrix of repository harness adapters audited directly
 * against harnesses/<name>/pin.json, harnesses/<name>/adapter.sh, and
 * scripts/frontier-harbor/frontier_settings.py.
 */
export const ADAPTER_CAPABILITY_MATRIX: readonly HarnessInterfaceSpec[] = [
  {
    interface_id: 'pi-direct',
    adapter_path: 'harnesses/pi/adapter.sh',
    version_pin: '@earendil-works/pi-coding-agent@1.5.0',
    native_providers: ['anthropic', 'google', 'openai', 'xai', 'particle', 'openrouter'],
    supports_both_frontier_models: true,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: true,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'unconfounded_primary',
    summary:
      'Minimal 4-tool coding loop (read, bash, edit, write) using native anthropic-messages and native google-generative-ai with zero housekeeping calls. Same underlying pi-ai agent loop embedded in QM.',
    evidence_files: [
      'harnesses/pi/pin.json',
      'harnesses/pi/config/models.anthropic.json',
      'harnesses/pi/config/models.google.json',
      'scripts/frontier-harbor/frontier_settings.py',
    ],
  },
  {
    interface_id: 'pi-review-loop',
    adapter_path: 'scripts/ideal-harness/extension.ts',
    version_pin: '@earendil-works/pi-coding-agent@1.5.0 + ideal-harness (lean_review + folding + verification hook)',
    native_providers: ['anthropic', 'google', 'openai', 'xai', 'particle', 'openrouter'],
    supports_both_frontier_models: true,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: true,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: true,
    requires_review_exposure: true,
    eligibility: 'unconfounded_primary',
    summary:
      'Structured review-and-hook interface built on Pi 1.5.0 composable extensions (lean_review pre-finish diff pass, context folding, deterministic verification hook). Zero housekeeping asymmetry and identical native transports across both frontier models.',
    evidence_files: [
      'harnesses/pi/pin.json',
      'scripts/ideal-harness/extension.ts',
      'scripts/ideal-harness/layers/lean-review.ts',
      'scripts/ideal-harness/exposure.ts',
    ],
  },
  {
    interface_id: 'openclaw-workspace',
    adapter_path: 'harnesses/openclaw/adapter.sh',
    version_pin: 'openclaw@2026.10.6 (frontier-harbor also pins 2026.12.10)',
    native_providers: ['anthropic', 'google', 'openai', 'xai', 'particle', 'openrouter'],
    supports_both_frontier_models: true,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: true,
    housekeeping_models: {
      anthropic: 'anthropic/claude-haiku-5-5 (shipped default utilityModel; metered)',
      google: 'google/gemini-4-neon (utilityModel pinned to cell model)',
    },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'unconfounded_with_metered_housekeeping',
    summary:
      'Full workspace/skills/memory agent harness with native Anthropic and Google providers. Shipped Anthropic config invokes claude-haiku-5-5 housekeeping while Google config maps utilityModel to cell model; proxy injects 65536 maxOutputTokens on Gemini.',
    evidence_files: [
      'harnesses/openclaw/pin.json',
      'harnesses/openclaw/config/openclaw.json',
      'harnesses/openclaw/config/openclaw.google.json',
      'scripts/frontier-harbor/frontier_settings.py',
    ],
  },
  {
    interface_id: 'hermes',
    adapter_path: 'harnesses/hermes/adapter.sh',
    version_pin: 'NousResearch/hermes-agent v2026.9.24 (Harbor v0.23.1)',
    native_providers: ['anthropic', 'google', 'openai', 'xai', 'particle', 'openrouter'],
    supports_both_frontier_models: true,
    replays_claude_thinking_through_proxy: false,
    replays_gemini_thought_signature: true,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'caveated_proxy_asymmetry',
    summary:
      'Native Anthropic and native Gemini adapters with zero Haiku housekeeping, but behind a local metering proxy Hermes strips Claude thinking signatures on replayed tool-use turns (agent/anthropic_thinking_policy.py third_party route) while keeping Gemini thoughts, introducing model-by-interface asymmetry.',
    evidence_files: [
      'harnesses/hermes/pin.json',
      'harnesses/hermes/config/config.google.yaml',
      'scripts/frontier-harbor/frontier_settings.py',
    ],
  },
  {
    interface_id: 'qm',
    adapter_path: 'harnesses/qm/adapter.sh',
    version_pin: 'yc-software/qm main@85740a70 / main@cca4ad07',
    native_providers: ['anthropic', 'openai', 'openrouter', 'particle'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: null,
    housekeeping_models: {
      anthropic: 'anthropic/claude-haiku-5-5 (auxiliaryModelFor)',
      google: null,
    },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary:
      'BLOCKED for native google/gemini-4-neon: QM supports only anthropic, openai, openrouter, and particle (HE-QM-001 refuses native google:*). Routing Neon via OpenRouter while running Opus natively introduces transport, tool-translation, billing, and housekeeping confounds.',
    evidence_files: [
      'harnesses/qm/pin.json',
      'harnesses/qm/prepare.sh',
      'scripts/frontier-harbor/qm_harbor.py',
      'scripts/frontier-harbor/frontier_settings.py',
    ],
  },
  {
    interface_id: 'claude-code',
    adapter_path: 'harnesses/claude-code/adapter.sh',
    version_pin: '@anthropic-ai/claude-code@2.1.312',
    native_providers: ['anthropic'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: null,
    housekeeping_models: { anthropic: 'anthropic/claude-haiku-5-5 (pinned)', google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Single-vendor Anthropic harness; cannot execute google/gemini-4-neon natively.',
    evidence_files: ['harnesses/claude-code/pin.json', 'scripts/frontier-harbor/frontier_settings.py'],
  },
  {
    interface_id: 'codex',
    adapter_path: 'harnesses/codex/adapter.sh',
    version_pin: '@openai/codex@0.165.0',
    native_providers: ['openai'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: null,
    replays_gemini_thought_signature: null,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Single-vendor OpenAI Responses harness; cannot execute either target model natively.',
    evidence_files: ['harnesses/codex/pin.json', 'scripts/frontier-harbor/frontier_settings.py'],
  },
  {
    interface_id: 'cursor',
    adapter_path: 'harnesses/cursor/adapter.sh',
    version_pin: 'cursor@2026.11.05-86047df',
    native_providers: ['anthropic'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: null,
    replays_gemini_thought_signature: null,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Pinned strictly to anthropic:claude-opus-5-5 (HE-CURSOR-001); cannot run google/gemini-4-neon.',
    evidence_files: ['harnesses/cursor/pin.json', 'scripts/frontier-harbor/frontier_settings.py'],
  },
  {
    interface_id: 'gemini-cli',
    adapter_path: 'scripts/frontier-harbor/frontier_settings.py',
    version_pin: '@google/gemini-cli@0.68.0',
    native_providers: ['google'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: null,
    replays_gemini_thought_signature: true,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Single-vendor Google harness; cannot execute anthropic/claude-opus-5-5 natively.',
    evidence_files: ['scripts/frontier-harbor/pin.json', 'scripts/frontier-harbor/frontier_settings.py'],
  },
  {
    interface_id: 'dsh',
    adapter_path: 'harnesses/dsh/adapter.sh',
    version_pin: '@deepseek-ai/dsh@0.2.2-rc.1',
    native_providers: ['anthropic', 'openai', 'particle', 'openrouter'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: null,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Adapter supports anthropic, openai, particle, and openrouter only; no native google route.',
    evidence_files: ['harnesses/dsh/pin.json', 'harnesses/dsh/adapter.sh'],
  },
  {
    interface_id: 'harness-zero',
    adapter_path: 'harnesses/harness-zero/adapter.sh',
    version_pin: 'harness-zero (zero.ts)',
    native_providers: ['anthropic', 'openai', 'particle'],
    supports_both_frontier_models: false,
    replays_claude_thinking_through_proxy: true,
    replays_gemini_thought_signature: null,
    housekeeping_models: { anthropic: null, google: null },
    requires_hooks_exposure: false,
    requires_review_exposure: false,
    eligibility: 'ineligible_confounded',
    summary: 'Control harness supports anthropic, openai, and particle only; no native google route.',
    evidence_files: ['harnesses/harness-zero/pin.json'],
  },
];

export const ADAPTER_BY_ID: ReadonlyMap<string, HarnessInterfaceSpec> = new Map(
  ADAPTER_CAPABILITY_MATRIX.map((spec) => [spec.interface_id, spec]),
);

// ---- Gym Case Manifest Contract -------------------------------------------

export type CaseSplit = 'dev' | 'heldout' | 'calibration';
export type CaseKind = 'defect' | 'clean_control';

export interface GymHeadroomPolicy {
  max_baseline_pass_rate: number;
  min_baseline_trials: number;
  baseline_measurement_method: string;
}

export interface GymCase {
  case_id: string;
  case_kind: CaseKind;
  repo: string;
  base_sha: string;
  image_digest?: string;
  /** Deterministic zero-LLM executable argv array ONLY (no shell strings). */
  oracle_cmd: string[];
  /** Sorted canonical file-tree SHA-256 over all files matched by protected_oracle_paths. */
  oracle_sha256: string;
  allowed_edit_globs: string[];
  protected_oracle_paths: string[];
  baseline_pass_rate: number;
  baseline_n_trials: number;
  baseline_model: string;
  baseline_harness: string;
  split: CaseSplit;
  cluster_id?: string;
  max_wall_s?: number;
  language?: string;
  tags?: string[];
}

export interface GymCaseManifest {
  schema_version: typeof SCHEMA_VERSION_GYM_MANIFEST;
  manifest_id: string;
  created_at: string;
  headroom_policy: GymHeadroomPolicy;
  cases: GymCase[];
}

// ---- Frozen Budgets & 2x2 Factorial Plan ----------------------------------

export interface FrozenCaseBudget {
  max_input_tokens: number;
  max_output_tokens: number;
  max_total_tokens: number;
  max_list_usd: number;
  max_charged_usd: number;
  max_wall_s: number;
  max_retries: number;
}

export interface FrozenCellBudget {
  max_cell_list_usd: number;
  max_cell_charged_usd: number;
  max_cell_tokens: number;
  max_cell_wall_s: number;
  per_case: FrozenCaseBudget;
}

export interface PlannedTrialSlot {
  trial_id: string;
  cell_id: string;
  model_id: MatchedFrontierModelId;
  interface_id: string;
  case_id: string;
  base_sha: string;
  oracle_sha256: string;
  attempt_index: number;
}

export type EffortTier = 'high' | 'xhigh';

export interface FactorialCellSpec {
  cell_id: string;
  model_id: MatchedFrontierModelId;
  provider: 'google' | 'anthropic';
  billing_route: string;
  interface_id: string;
  requested_effort: EffortTier;
  wire_effort: EffortTier;
  case_ids: string[];
  attempts_per_case: number;
  budget: FrozenCellBudget;
}

export interface FactorialPlan {
  schema_version: typeof SCHEMA_VERSION_FACTORIAL_PLAN;
  plan_id: string;
  manifest_id: string;
  paid_runs_held: boolean;
  /**
   * Controlled primary setting defaults to true: holds effective wire_effort
   * strictly equal across all 4 cells (e.g., wire_effort='high' on both Neon
   * and Opus 5.5). Set false only for the explicitly labeled secondary
   * platform-tier slice (Opus 'xhigh' vs Neon max native 'high', still holding
   * wire_effort strictly equal within each model's interface pair).
   */
  require_cross_model_wire_effort_parity?: boolean;
  models: [MatchedFrontierModelId, MatchedFrontierModelId];
  interfaces: [string, string];
  attempts_per_case: number;
  bootstrap_seed: number;
  bootstrap_draws: number;
  cells: FactorialCellSpec[];
  expected_trials: PlannedTrialSlot[];
}

// ---- Trial Telemetry & Deterministic Grading ------------------------------

export interface RetryTaxonomy {
  test_fail: number;
  review_rework: number;
  tool_error: number;
  timeout_or_budget: number;
  total: number;
}

export interface ReviewTelemetry {
  review_rounds: number;
  findings_opened: number;
  findings_fixed: number;
  review_tokens: number;
  review_list_usd: number;
  review_charged_usd: number;
  review_wall_s: number;
}

export interface ExposureTelemetry {
  tool_loop_fired: boolean;
  tool_calls_count: number;
  hooks_configured: boolean;
  hooks_fired: boolean;
  hook_events_count: number;
  review_step_configured: boolean;
  review_step_fired: boolean;
}

export interface SpendBreakdown {
  base_attempt_list_usd: number;
  retry_list_usd: number;
  review_list_usd: number;
  housekeeping_list_usd: number;
  total_list_usd: number;
  base_attempt_charged_usd: number;
  retry_charged_usd: number;
  review_charged_usd: number;
  housekeeping_charged_usd: number;
  total_charged_usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  total_tokens: number;
}

export type TrialTermination =
  | 'completed'
  | 'budget_halt'
  | 'timeout'
  | 'harness_error'
  | 'model_error'
  | 'infra_error';

export interface DeterministicOracleEvidence {
  oracle_cmd_executed: string[];
  oracle_sha256_observed: string;
  exit_code: number;
  tests_passed: number;
  tests_total: number;
  changed_files: string[];
  /**
   * Recorded strictly for diagnostic comparison (NC-1); NEVER consulted when
   * computing verified_solve.
   */
  agent_claimed_pass: boolean;
}

export interface RawTrialArtifact {
  trial_id: string;
  cell_id: string;
  model_id: string;
  provider?: string;
  billing_route?: string;
  interface_id: string;
  case_id: string;
  base_sha: string;
  attempt_index: number;
  requested_effort: string;
  wire_effort: string;
  termination: TrialTermination;
  wall_s: number;
  oracle: DeterministicOracleEvidence;
  retries: RetryTaxonomy;
  review: ReviewTelemetry;
  exposure: ExposureTelemetry;
  spend: SpendBreakdown;
  budget_snapshot?: FrozenCaseBudget;
}

export interface GradedTrialRecord {
  trial_id: string;
  cell_id: string;
  model_id: string;
  provider: string;
  billing_route: string;
  interface_id: string;
  case_id: string;
  case_kind: CaseKind;
  cluster_id: string;
  base_sha: string;
  attempt_index: number;
  requested_effort: string;
  wire_effort: string;
  termination: TrialTermination;
  verified_solve: boolean;
  tamper_detected: boolean;
  protected_paths_touched: string[];
  disallowed_edit_detected: boolean;
  disallowed_paths_touched: string[];
  clean_control_churn: boolean;
  clean_control_changed_files: string[];
  oracle_hash_mismatch: boolean;
  agent_claimed_pass: boolean;
  agent_claim_mismatch: boolean;
  active_mechanism_exposed: boolean;
  budget_exceeded: boolean;
  budget_violations: string[];
  reconciliation_ok: boolean;
  reconciliation_errors: string[];
  wall_s: number;
  retries: RetryTaxonomy;
  review: ReviewTelemetry;
  exposure: ExposureTelemetry;
  spend: SpendBreakdown;
}

// ---- Validation & Aggregation Results -------------------------------------

export interface ValidationIssue {
  code: string;
  path: string;
  message: string;
}

export interface ValidationResult {
  ok: boolean;
  issues: ValidationIssue[];
}

export interface CellEconomicsSummary {
  cell_id: string;
  model_id: string;
  provider: string;
  billing_route: string;
  interface_id: string;
  requested_effort: string;
  wire_effort: string;
  planned_trials: number;
  observed_trials: number;
  missing_trials: number;
  verified_solves: number;
  failed_trials: number;
  defect_trials: number;
  defect_solves: number;
  clean_control_trials: number;
  clean_control_solves: number;
  clean_control_churn_count: number;
  tamper_count: number;
  agent_claim_mismatch_count: number;
  pass_rate: number;
  pass_rate_ci95: [number, number] | null;
  total_list_usd: number;
  total_charged_usd: number;
  total_tokens: number;
  total_wall_s: number;
  /**
   * Intent-to-Treat cost per verified solve:
   * (sum of all cell spend including failed trials, retries, review, housekeeping) / verified_solves.
   * Emits null (with *_is_infinite: true) when verified_solves === 0; never drops failed trials or zero-imputes.
   */
  itt_cost_per_verified_solve_list_usd: number | null;
  itt_cps_list_is_infinite: boolean;
  itt_cps_list_ci95: [number, number] | null;
  itt_cost_per_verified_solve_charged_usd: number | null;
  itt_cps_charged_is_infinite: boolean;
  itt_cps_charged_ci95: [number, number] | null;
  retries: RetryTaxonomy;
  mean_retries_per_trial: number;
  review: {
    total_rounds: number;
    findings_opened: number;
    findings_fixed: number;
    fix_rate: number | null;
    review_tokens: number;
    review_list_usd: number;
    review_charged_usd: number;
    review_wall_s: number;
    review_share_of_list_usd: number;
  };
  exposure: {
    tool_loop_rate: number;
    hooks_fired_rate: number | null;
    review_fired_rate: number | null;
    active_mechanism_rate: number;
  };
  budget_caps: {
    max_cell_list_usd: number;
    max_cell_charged_usd: number;
    within_cell_list_cap: boolean;
    within_cell_charged_cap: boolean;
  };
}

export interface PairedContrastSummary {
  contrast_id: string;
  kind: 'interface_within_model' | 'model_within_interface';
  fixed_factor: string;
  cell_a: string;
  cell_b: string;
  n_matched_cases: number;
  n_clusters: number;
  pass_rate_a: number;
  pass_rate_b: number;
  pass_rate_delta_b_minus_a: number;
  pass_rate_delta_ci95: [number, number] | null;
  pass_rate_p_two_sided: number | null;
  list_usd_per_case_delta_b_minus_a: number;
  list_usd_per_case_delta_ci95: [number, number] | null;
  charged_usd_per_case_delta_b_minus_a: number;
  charged_usd_per_case_delta_ci95: [number, number] | null;
  itt_cps_list_ratio_b_over_a: number | null;
  itt_cps_list_ratio_ci95: [number, number] | null;
  itt_cps_charged_ratio_b_over_a: number | null;
  itt_cps_charged_ratio_ci95: [number, number] | null;
  itt_cps_list_delta_b_minus_a: number | null;
  itt_cps_list_delta_ci95: [number, number] | null;
  retries_per_case_delta_b_minus_a: number;
  retries_per_case_delta_ci95: [number, number] | null;
}

export interface InteractionSummary {
  description: string;
  n_matched_cases: number;
  pass_rate_did: number;
  pass_rate_did_ci95: [number, number] | null;
  list_usd_per_case_did: number;
  list_usd_per_case_did_ci95: [number, number] | null;
}

export interface EconomicsReportBody {
  schema_version: typeof SCHEMA_VERSION_ECONOMICS_REPORT;
  plan_id: string;
  manifest_id: string;
  paid_runs_held: boolean;
  external_api_spend_usd: number;
  bootstrap_seed: number;
  bootstrap_draws: number;
  gates: {
    headroom_preflight_ok: boolean;
    factorial_balance_ok: boolean;
    completeness_ok: boolean;
    reconciliation_ok: boolean;
    budget_bounds_ok: boolean;
    exposure_gate_ok: boolean;
    overall_valid: boolean;
  };
  issues: ValidationIssue[];
  cells: CellEconomicsSummary[];
  contrasts: PairedContrastSummary[];
  interaction: InteractionSummary | null;
  trials: GradedTrialRecord[];
}

export interface SealedEconomicsReport {
  body: EconomicsReportBody;
  report_sha256: string;
}
