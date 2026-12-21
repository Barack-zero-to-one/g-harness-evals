/**
 * Shared types, immutable defaults, error classes, and hard paid-call lock
 * for the isolated single-baseline pre-billing cost guard.
 */

import { RunnerError } from '../../runner/errors.ts';

/**
 * Unconditional code-level hard lock preventing any live external LLM API call
 * or cloud VM dispatch until explicit authorization unlocks this constant.
 */
export const STAGE0_PAID_CALLS_LOCKED = true as const;

export const STAGE0_LOCK_SCHEMA = 'stage0-cost-guard-lock/1' as const;
export const STAGE0_STATUS_SCHEMA = 'stage0-cost-guard-status/1' as const;

export const STAGE0_EXIT_CODES = {
  OK: 0,
  USAGE_ERROR: 2,
  PAID_CALLS_LOCKED: 10,
  BUDGET_EXCEEDED: 20,
  STOPPED_LATCH: 21,
  INTEGRITY_ERROR: 22,
} as const;

export interface Stage0EnforcerConfig {
  /** Shared hard ceiling in USD covering API calls, retries, failures, unresolved reservations, and VM/host overhead. */
  hardCeilingUsd: number;
  /** Maximum committed USD per evaluated case (inclusive of transport retries inside the case). */
  maxCaseUsd: number;
  /** Maximum committed USD for the single API preflight probe. */
  preflightCapUsd: number;
  /** Explicit VM/host overhead allowance reserved within hardCeilingUsd. */
  vmOverheadBudgetUsd: number;
  /** Maximum distinct non-preflight cases admitted in this run. */
  caseCount: number;
  /** Maximum non-retry model turns permitted per case. */
  maxTurnsPerCase: number;
  /** Wall-clock limit per case in seconds. */
  maxWallSecondsPerCase: number;
  /** Maximum output tokens permitted per API call. */
  maxOutputTokensPerCall: number;
  /** Maximum task-level retries permitted (0 = no full-task retries). */
  maxTaskRetries: number;
  /** Maximum transient HTTP 429/5xx transport retries permitted per turn inside the same case cap. */
  maxTransportRetriesPerCall: number;
  /** Exact allowlisted provider:model IDs (must all exist in runner/pricing/prices-2026-12-11.json). */
  allowedModels: readonly string[];
  /** Wire reasoning effort pinned for the baseline adapter. */
  wireEffort: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

/**
 * Default baseline run configuration:
 *   1 preflight probe (<= $0.05) + 18 cases (14 defects + 4 controls, <= $4.50 each) = $81.05 max API
 *   + $2.00 explicit host/VM overhead allowance = $83.05 <= $100.00 shared ceiling ($16.95 headroom).
 */
export const STAGE0_DEFAULT_CONFIG: Stage0EnforcerConfig = {
  hardCeilingUsd: 100.0,
  maxCaseUsd: 4.5,
  preflightCapUsd: 0.05,
  vmOverheadBudgetUsd: 2.0,
  caseCount: 18,
  maxTurnsPerCase: 30,
  maxWallSecondsPerCase: 300,
  maxOutputTokensPerCall: 16384,
  maxTaskRetries: 0,
  maxTransportRetriesPerCall: 2,
  allowedModels: ['anthropic:claude-opus-5-5'],
  wireEffort: 'high',
};

export interface Stage0LockRecord {
  schema: typeof STAGE0_LOCK_SCHEMA;
  run_id: string;
  guard_db_path: string;
  ledger_path: string;
  hard_ceiling_usd: number;
  max_case_usd: number;
  preflight_cap_usd: number;
  vm_overhead_budget_usd: number;
  case_count: number;
  max_turns_per_case: number;
  max_wall_seconds_per_case: number;
  max_output_tokens_per_call: number;
  max_task_retries: number;
  max_transport_retries_per_call: number;
  allowed_models: string[];
  wire_effort: string;
  pricing_table_file: string;
  pricing_table_sha256: string;
  created_at: string;
}

export interface OpenEnforcerOptions {
  runDir: string;
  runId: string;
  resume?: boolean;
  config?: Partial<Stage0EnforcerConfig>;
}

export interface LiveDispatchCheck {
  mode: 'offline' | 'live';
  provider?: string;
  modelId?: string;
  allowLive?: boolean;
  authorizationToken?: string;
}

export interface ReserveInput {
  caseId: string;
  modelId: string;
  /** Conservative upper-bound input tokens for this call. */
  maxInputTokens: number;
  /** Output token cap requested for this call (defaults to config.maxOutputTokensPerCall). */
  maxOutputTokens?: number;
  /** Optional explicit per-call VM/provider overhead reservation in USD (default 0). */
  vmOverheadUsd?: number;
  /** Optional explicit minimum worst-case API reservation override (must be >= priced worst-case). */
  minReservationUsd?: number;
  /** True for the single preflight probe (capped at preflightCapUsd). */
  isPreflight?: boolean;
  /** True when reserving a transient HTTP 429/5xx transport retry inside the same case cap. */
  isRetry?: boolean;
  /** 1-based task attempt number (must be 1 when maxTaskRetries === 0). */
  taskAttempt?: number;
  /** 0-based transport retry index for this turn (must be <= maxTransportRetriesPerCall). */
  transportRetryAttempt?: number;
  /** Execution mode: 'live' is unconditionally refused while STAGE0_PAID_CALLS_LOCKED === true. */
  mode?: 'offline' | 'live';
  /** Explicit >=16-char authorization token required for live mode once STAGE0_PAID_CALLS_LOCKED is lifted. */
  authorizationToken?: string;
  description?: string;
}

export interface ReserveResult {
  reservation_id: string;
  ledger_entry_id: string | null;
  case_id: string;
  is_preflight: boolean;
  is_retry: boolean;
  model_id: string;
  reserved_api_usd: number;
  reserved_vm_usd: number;
  reserved_total_usd: number;
  case_committed_usd: number;
  case_cap_usd: number;
  case_remaining_usd: number;
  total_committed_usd: number;
  hard_ceiling_usd: number;
  total_remaining_usd: number;
  status: 'reserved';
}

export interface TokenUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  cache_write_1h_tokens?: number;
}

export interface AnthropicRequestUpperBound {
  modelId: string;
  rawBodyBytes: number;
  inputTokensUpperBound: number;
  maxOutputTokens: number;
  inputRateUpperBoundPerMtok: number;
  outputRatePerMtok: number;
  maxPossibleCallUsd: number;
}

export interface SettleInput {
  reservationId: string;
  modelId: string;
  /** Provider-reported token usage. Omit only when usageUnknown or unbilledError is true. */
  usage?: TokenUsage | null;
  /** True on timeout, truncated stream, or unconfirmed provider billing: charges worst-case and latches STOPPED. */
  usageUnknown?: boolean;
  /** True ONLY for verified unbilled provider 4xx refusals that settle at $0.00. */
  unbilledError?: boolean;
  /** Optional provider-reported USD figure (if larger than reservation on unknown usage, max is charged). */
  reportedCostUsd?: number;
  /** Actual VM overhead USD for this reservation (defaults to reserved_vm_usd). */
  actualVmUsd?: number;
  reason?: string;
}

export interface SettleResult {
  reservation_id: string;
  case_id: string;
  status: 'reconciled' | 'charged-reservation' | 'overage-reconciled' | 'unbilled-zero';
  reserved_total_usd: number;
  actual_api_usd: number;
  actual_vm_usd: number;
  actual_total_usd: number;
  overshoot_usd: number;
  stopped: boolean;
  stop_code: string | null;
  stop_reason: string | null;
  total_committed_usd: number;
  total_remaining_usd: number;
}

export type OverheadCategory = 'vm_compute' | 'host_overhead' | 'provider_fee' | 'retry_overhead' | 'other';

export interface RecordVmOverheadInput {
  amountUsd: number;
  category: OverheadCategory;
  description: string;
  caseId?: string | null;
  idempotencyKey?: string | null;
}

export interface RecordVmOverheadResult {
  charge_id: string;
  idempotent_replay: boolean;
  category: OverheadCategory;
  case_id: string | null;
  amount_usd: number;
  stopped: boolean;
  stop_code: string | null;
  total_committed_usd: number;
  total_remaining_usd: number;
}

export interface HaltUnknownCostInput {
  reason: string;
  code?: string;
  reservationId?: string | null;
  caseId?: string | null;
  worstCaseUsd?: number;
}

export interface HaltUnknownCostResult {
  stopped: true;
  stop_code: string;
  stop_reason: string;
  stopped_at: string;
  charged_liability_usd: number;
  reservation_id: string | null;
  total_committed_usd: number;
  total_remaining_usd: number;
}

export interface CaseBudgetSnapshot {
  case_id: string;
  is_preflight: boolean;
  cap_usd: number;
  turns_count: number;
  retries_count: number;
  settled_usd: number;
  unresolved_usd: number;
  overhead_usd: number;
  unknown_liability_usd: number;
  committed_usd: number;
  remaining_usd: number;
}

export interface EnforcerStatus {
  schema: typeof STAGE0_STATUS_SCHEMA;
  run_id: string;
  run_dir: string;
  paid_calls_locked: boolean;
  stopped: boolean;
  stop_code: string | null;
  stop_reason: string | null;
  stopped_at: string | null;
  hard_ceiling_usd: number;
  max_case_usd: number;
  preflight_cap_usd: number;
  vm_overhead_budget_usd: number;
  case_count_limit: number;
  active_case_count: number;
  max_turns_per_case: number;
  max_output_tokens_per_call: number;
  max_task_retries: number;
  max_transport_retries_per_call: number;
  allowed_models: string[];
  wire_effort: string;
  settled_api_usd: number;
  unresolved_reservations_usd: number;
  vm_overhead_usd: number;
  unknown_cost_liability_usd: number;
  total_committed_usd: number;
  ledger_committed_usd: number;
  remaining_usd: number;
  open_reservations_count: number;
  total_reservations_count: number;
  cases: Record<string, CaseBudgetSnapshot>;
  pricing_table_file: string;
  pricing_table_sha256: string;
  ledger_verified: boolean;
  integrity_ok: boolean;
}

/** Environment variable names that enable offline/mock shortcuts and are unconditionally forbidden in live launches. */
export const FORBIDDEN_LIVE_MOCK_ENV_VARS = [
  'HE_STAGE0_OFFLINE_MOCK',
  'STAGE0_ALLOW_MOCK',
  'STAGE0_OFFLINE_MOCK',
  'HE_ALLOW_OFFLINE_MOCK',
  'STAGE0_BYPASS_ENFORCER',
] as const;

export interface LiveStage0AdapterLaunchEnv {
  HE_THINKING_LEVEL?: string;
  HE_MAX_OUTPUT_TOKENS?: string;
  HE_MODEL_NAME?: string;
  HE_TIME_BUDGET_S?: string;
  HE_REQUIRE_CLEAN_WORKSPACE?: string;
  HE_PROXY_UNIX_SOCKET?: string;
  HE_MODEL_BASE_URL?: string;
  [key: string]: string | undefined;
}

/** Environment variable read by CLI/launcher for live authorization token (never logged). */
export const STAGE0_LIVE_AUTH_TOKEN_ENV = 'HE_STAGE0_AUTHORIZATION_TOKEN' as const;

export interface LiveStage0LaunchValidationResult {
  ok: true;
  launch_config_valid: true;
  enforcement_verified: true;
  offline_mock_forbidden_verified: true;
  adapter_config_verified: boolean;
  authorization_token_present: boolean;
  paid_calls_locked: boolean;
  can_bind_live: boolean;
  run_id: string;
  run_dir: string;
  ledger_path: string;
  case_id: string;
  is_preflight: boolean;
  slot_id: string;
  allowed_path: string;
  socket_path: string;
  upstream_host: string;
  upstream_port: number;
}

export class Stage0PaidCallsLockedError extends RunnerError {
  readonly exitCode = STAGE0_EXIT_CODES.PAID_CALLS_LOCKED;
  constructor(message: string, code = 'HE-STAGE0-LOCKED') {
    super(code, message);
    this.name = 'Stage0PaidCallsLockedError';
  }
}

export class Stage0BudgetExceededError extends RunnerError {
  readonly exitCode = STAGE0_EXIT_CODES.BUDGET_EXCEEDED;
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'Stage0BudgetExceededError';
  }
}

export class Stage0StoppedError extends RunnerError {
  readonly exitCode = STAGE0_EXIT_CODES.STOPPED_LATCH;
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'Stage0StoppedError';
  }
}

export class Stage0IntegrityError extends RunnerError {
  readonly exitCode = STAGE0_EXIT_CODES.INTEGRITY_ERROR;
  constructor(code: string, message: string) {
    super(code, message);
    this.name = 'Stage0IntegrityError';
  }
}
