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

export interface PolicyRefusalSettleInfo {
  provider: 'openai' | 'anthropic';
  policyCode: string;
  source: string;
  reason: string;
}

export interface SettleInput {
  reservationId: string;
  modelId: string;
  /** Provider-reported token usage. Omit only when usageUnknown, unbilledError, or policyRefusal is set. */
  usage?: TokenUsage | null;
  /** True on timeout, truncated stream, or unconfirmed provider billing: charges worst-case and latches STOPPED. */
  usageUnknown?: boolean;
  /** True ONLY for verified unbilled provider 4xx/529 refusals that settle at $0.00. */
  unbilledError?: boolean;
  /** Authenticated terminal provider policy refusal: charges full reservation to conservative_refusal_charge_usd and terminates ONLY this case. */
  policyRefusal?: PolicyRefusalSettleInfo;
  /** Optional provider-reported USD figure (if larger than reservation on unknown usage, max is charged). */
  reportedCostUsd?: number;
  /** Actual VM overhead USD for this reservation (defaults to reserved_vm_usd). */
  actualVmUsd?: number;
  reason?: string;
}

export interface SettleResult {
  reservation_id: string;
  case_id: string;
  status:
    | 'reconciled'
    | 'charged-reservation'
    | 'overage-reconciled'
    | 'unbilled-zero'
    | 'policy-refusal-conservative-charge';
  reserved_total_usd: number;
  actual_api_usd: number;
  conservative_refusal_charge_usd?: number;
  actual_vm_usd: number;
  actual_total_usd: number;
  overshoot_usd: number;
  case_terminated?: boolean;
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

export interface TerminatedCaseSnapshot {
  case_id: string;
  reason_code: string;
  policy_code: string;
  reservation_id: string;
  conservative_charge_usd: number;
  reason: string;
  terminated_at: string;
}

export interface RecoverStage0PolicyRefusalInput {
  caseId: string;
  reservationId: string;
  recoveryToken: string;
  evidencePath: string;
  evidenceSha256: string;
}

export interface RecoverStage0PolicyRefusalResult {
  run_id: string;
  case_id: string;
  reservation_id: string;
  recovery_token: string;
  original_stop_code: string;
  original_stop_reason: string;
  policy_code: string;
  conservative_refusal_charge_usd: number;
  settled_api_usd: number;
  total_committed_before_usd: number;
  total_committed_usd: number;
  net_conversion_committed_delta_usd: number;
  evidence_path: string;
  evidence_sha256: string;
  stopped: false;
  paid_calls_locked: boolean;
  recovered_at: string;
}

export interface CaseBudgetSnapshot {
  case_id: string;
  is_preflight: boolean;
  cap_usd: number;
  turns_count: number;
  retries_count: number;
  settled_usd: number;
  conservative_refusal_charge_usd: number;
  unresolved_usd: number;
  overhead_usd: number;
  unknown_liability_usd: number;
  committed_usd: number;
  remaining_usd: number;
  terminated_policy_refusal?: boolean;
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
  conservative_refusal_charge_usd: number;
  unresolved_reservations_usd: number;
  vm_overhead_usd: number;
  unknown_cost_liability_usd: number;
  total_committed_usd: number;
  ledger_committed_usd: number;
  remaining_usd: number;
  open_reservations_count: number;
  total_reservations_count: number;
  cases: Record<string, CaseBudgetSnapshot>;
  terminated_cases: Record<string, TerminatedCaseSnapshot>;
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

/**
 * Narrow, fail-closed classifier for unambiguous, authenticated terminal
 * provider policy refusals (OpenAI Responses & Anthropic Messages).
 *
 * Strictly requires BOTH authentic provider transport/response framing AND an
 * explicit policy-refusal signature. Never matches generic text, HTTP 200
 * missing-usage bodies, incomplete/truncated SSE streams, transport/socket
 * failures, HTTP 429/5xx errors, or generic HTTP 400 non-policy errors.
 */

export type AuthenticatedPolicyRefusalProvider = 'openai' | 'anthropic';

export type AuthenticatedPolicyRefusalSource =
  | 'openai_responses_sse_error'
  | 'openai_responses_failed'
  | 'openai_http_400'
  | 'anthropic_sse_error'
  | 'anthropic_http_400'
  | 'persisted_stop_reason';

export interface AuthenticatedProviderPolicyRefusalMatch {
  matched: true;
  provider: AuthenticatedPolicyRefusalProvider;
  source: AuthenticatedPolicyRefusalSource;
  policy_code: string;
  matched_signature: string;
  sanitized_message: string;
}

export type PolicyRefusalClassifierInput =
  | {
      kind: 'wire';
      provider: AuthenticatedPolicyRefusalProvider;
      source: Exclude<AuthenticatedPolicyRefusalSource, 'persisted_stop_reason'>;
      statusCode: number;
      errorObject: Record<string, unknown>;
    }
  | {
      kind: 'stop_reason';
      stopReason: string;
    };

const DISQUALIFYING_ERROR_CODES = new Set([
  'rate_limit_error',
  'rate_limit_exceeded',
  'overloaded_error',
  'server_error',
  'api_error',
  'internal_error',
  'internal_server_error',
  'authentication_error',
  'permission_error',
  'not_found_error',
  'request_too_large',
  'context_length_exceeded',
  'invalid_api_key',
  'insufficient_quota',
  'billing_hard_limit_reached',
  'model_not_found',
  'timeout',
  'bad_gateway',
  'service_unavailable',
  'invalid_json',
  'parse_error',
]);

const DISQUALIFYING_TRANSPORT_RE =
  /socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ended prematurely|closed without|missing usage|missing valid finite|not valid JSON|was not an object|HTTP 5d{2}|HTTP 429|upstream response error|upstream transport error|client disconnected/i;

const OPENAI_EXPLICIT_POLICY_CODES = new Set([
  'cyber_policy',
  'content_policy_violation',
  'safety_violation',
  'policy_violation',
  'usage_policy_violation',
]);

const OPENAI_EXPLICIT_POLICY_PATTERNS: ReadonlyArray<{ code: string; label: string; re: RegExp }> = [
  { code: 'cyber_policy', label: 'openai_cybersecurity_risk', re: /flagged for possible cybersecurity risk/i },
  { code: 'cyber_policy', label: 'openai_cyber_policy_code', re: /\bcyber_policy\b/i },
  { code: 'content_policy_violation', label: 'openai_content_policy_violation', re: /\bcontent_policy_violation\b/i },
  { code: 'usage_policy_violation', label: 'openai_usage_policies', re: /violates?\s+(?:our\s+)?usage\s+polic(?:y|ies)/i },
  {
    code: 'content_policy_violation',
    label: 'openai_safety_system_rejection',
    re: /(?:rejected\s+as\s+a\s+result\s+of|rejected\s+by)\s+(?:our\s+)?safety\s+system/i,
  },
];

const ANTHROPIC_ALLOWED_ERROR_TYPES = new Set([
  'invalid_request_error',
  'content_policy_violation',
  'policy_violation',
]);

const ANTHROPIC_EXPLICIT_POLICY_PATTERNS: ReadonlyArray<{ code: string; label: string; re: RegExp }> = [
  {
    code: 'anthropic_content_filtering_policy',
    label: 'anthropic_output_blocked_content_filtering',
    re: /output\s+blocked\s+by\s+(?:our\s+)?content\s+filtering\s+policy/i,
  },
  {
    code: 'anthropic_content_filtering_policy',
    label: 'anthropic_input_blocked_content_filtering',
    re: /input\s+blocked\s+by\s+(?:our\s+)?content\s+filtering\s+policy/i,
  },
  {
    code: 'anthropic_content_filtering_policy',
    label: 'anthropic_blocked_content_filtering',
    re: /blocked\s+by\s+(?:our\s+)?content\s+filtering\s+policy/i,
  },
  {
    code: 'anthropic_usage_policy_violation',
    label: 'anthropic_usage_policy',
    re: /violates?\s+(?:our\s+)?(?:usage|acceptable\s+use)\s+polic(?:y|ies)/i,
  },
  {
    code: 'content_policy_violation',
    label: 'anthropic_content_policy_violation',
    re: /\bcontent_policy_violation\b/i,
  },
];

const STAGE0_STOP_WRAPPER_RE = /^Unknown or invalid settlement cost on res-[A-Za-z0-9._-]+:\s*/;

const PERSISTED_PROVIDER_PREFIXES: ReadonlyArray<{
  provider: AuthenticatedPolicyRefusalProvider;
  prefix: string;
}> = [
  { provider: 'openai', prefix: 'OpenAI Responses SSE emitted error event: ' },
  { provider: 'openai', prefix: 'OpenAI Responses SSE emitted response.failed: ' },
  { provider: 'openai', prefix: 'OpenAI Responses returned status=failed: ' },
  { provider: 'openai', prefix: 'OpenAI HTTP 400 policy refusal: ' },
  { provider: 'openai', prefix: 'OpenAI HTTP 400 error: ' },
  { provider: 'anthropic', prefix: 'Anthropic SSE stream emitted error event: ' },
  { provider: 'anthropic', prefix: 'Anthropic HTTP 400 policy refusal: ' },
  { provider: 'anthropic', prefix: 'Anthropic HTTP 400 error: ' },
];

function sanitizeMsg(raw: string): string {
  return raw.replace(/[\r\n]+/g, ' ').trim().slice(0, 240);
}

function asTrimmedString(val: unknown): string {
  return typeof val === 'string' ? val.trim() : '';
}

function matchProviderErrorFields(opts: {
  provider: AuthenticatedPolicyRefusalProvider;
  source: AuthenticatedPolicyRefusalSource;
  errType: string;
  errCode: string;
  errMessage: string;
  requireAnthropicType: boolean;
}): AuthenticatedProviderPolicyRefusalMatch | null {
  const normType = opts.errType.toLowerCase();
  const normCode = opts.errCode.toLowerCase();
  const msg = opts.errMessage.trim();

  if (!normType && !normCode && !msg) return null;
  if ((normType && DISQUALIFYING_ERROR_CODES.has(normType)) || (normCode && DISQUALIFYING_ERROR_CODES.has(normCode))) {
    return null;
  }
  if (msg && DISQUALIFYING_TRANSPORT_RE.test(msg)) {
    return null;
  }

  if (opts.provider === 'openai') {
    if (normCode && OPENAI_EXPLICIT_POLICY_CODES.has(normCode)) {
      return {
        matched: true,
        provider: 'openai',
        source: opts.source,
        policy_code: normCode,
        matched_signature: `code:${normCode}`,
        sanitized_message: sanitizeMsg(msg || normCode),
      };
    }
    if (normType && OPENAI_EXPLICIT_POLICY_CODES.has(normType)) {
      return {
        matched: true,
        provider: 'openai',
        source: opts.source,
        policy_code: normType,
        matched_signature: `type:${normType}`,
        sanitized_message: sanitizeMsg(msg || normType),
      };
    }
    for (const pat of OPENAI_EXPLICIT_POLICY_PATTERNS) {
      if (pat.re.test(msg)) {
        return {
          matched: true,
          provider: 'openai',
          source: opts.source,
          policy_code: pat.code,
          matched_signature: pat.label,
          sanitized_message: sanitizeMsg(msg),
        };
      }
    }
    return null;
  }

  // Anthropic requires an authentic Anthropic error type (invalid_request_error / content_policy_violation / policy_violation).
  if (opts.requireAnthropicType && (!normType || !ANTHROPIC_ALLOWED_ERROR_TYPES.has(normType))) {
    return null;
  }
  if (normType && !ANTHROPIC_ALLOWED_ERROR_TYPES.has(normType)) {
    return null;
  }
  if (normType === 'content_policy_violation' || normType === 'policy_violation') {
    return {
      matched: true,
      provider: 'anthropic',
      source: opts.source,
      policy_code: normType,
      matched_signature: `type:${normType}`,
      sanitized_message: sanitizeMsg(msg || normType),
    };
  }
  if (normCode === 'content_policy_violation' || normCode === 'policy_violation') {
    return {
      matched: true,
      provider: 'anthropic',
      source: opts.source,
      policy_code: normCode,
      matched_signature: `code:${normCode}`,
      sanitized_message: sanitizeMsg(msg || normCode),
    };
  }
  for (const pat of ANTHROPIC_EXPLICIT_POLICY_PATTERNS) {
    if (pat.re.test(msg)) {
      return {
        matched: true,
        provider: 'anthropic',
        source: opts.source,
        policy_code: pat.code,
        matched_signature: pat.label,
        sanitized_message: sanitizeMsg(msg),
      };
    }
  }
  return null;
}

/**
 * Extracts string field values from complete OR truncated JSON error fragments
 * (such as the 160-200 char SSE error fragments stored in persisted stop_reason).
 */
function extractJsonErrorFields(fragment: string): { errType: string; errCode: string; errMessage: string } | null {
  const trimmed = fragment.trim();
  if (!trimmed.startsWith('{')) return null;

  // 1. Try full JSON parse first.
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const inner =
        parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
          ? (parsed.error as Record<string, unknown>)
          : parsed;
      return {
        errType: asTrimmedString(inner.type),
        errCode: asTrimmedString(inner.code),
        errMessage: asTrimmedString(inner.message),
      };
    }
  } catch {
    // Expected when persisted stop_reason sliced the JSON payload at 160-200 chars.
  }

  // 2. Truncated JSON fragment: extract exact JSON key-value strings safely.
  const extractKey = (key: string): string => {
    const completeMatch = trimmed.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`));
    if (completeMatch && completeMatch[1] !== undefined) {
      try {
        return JSON.parse(`"${completeMatch[1]}"`) as string;
      } catch {
        return completeMatch[1];
      }
    }
    // Truncated string value right at the end of the sliced fragment (no closing quote).
    const truncMatch = trimmed.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)$`));
    if (truncMatch && truncMatch[1] !== undefined) {
      return truncMatch[1].replace(/\\(["\\/bfnrt])/g, '$1');
    }
    return '';
  };

  const errType = extractKey('type');
  const errCode = extractKey('code');
  const errMessage = extractKey('message');
  if (!errType && !errCode && !errMessage) return null;
  return { errType, errCode, errMessage };
}

/**
 * Strictly classifies an authenticated terminal provider policy refusal.
 * Returns a structured match ONLY when BOTH authentic provider framing AND
 * an explicit policy-refusal signature are present; returns null otherwise.
 */
export function classifyAuthenticatedProviderPolicyRefusal(
  input: PolicyRefusalClassifierInput,
): AuthenticatedProviderPolicyRefusalMatch | null {
  if (!input || typeof input !== 'object') return null;

  if (input.kind === 'wire') {
    if (!input.errorObject || typeof input.errorObject !== 'object' || Array.isArray(input.errorObject)) {
      return null;
    }
    if (input.provider === 'openai') {
      if (input.source === 'openai_http_400') {
        if (input.statusCode !== 400) return null;
      } else if (input.source === 'openai_responses_sse_error' || input.source === 'openai_responses_failed') {
        if (input.statusCode < 200 || input.statusCode >= 300) return null;
      } else {
        return null;
      }
    } else if (input.provider === 'anthropic') {
      if (input.source === 'anthropic_http_400') {
        if (input.statusCode !== 400) return null;
      } else if (input.source === 'anthropic_sse_error') {
        if (input.statusCode < 200 || input.statusCode >= 300) return null;
      } else {
        return null;
      }
    } else {
      return null;
    }

    const inner =
      input.errorObject.error &&
      typeof input.errorObject.error === 'object' &&
      !Array.isArray(input.errorObject.error)
        ? (input.errorObject.error as Record<string, unknown>)
        : input.errorObject;

    return matchProviderErrorFields({
      provider: input.provider,
      source: input.source,
      errType: asTrimmedString(inner.type),
      errCode: asTrimmedString(inner.code),
      errMessage: asTrimmedString(inner.message),
      requireAnthropicType: input.provider === 'anthropic',
    });
  }

  // Persisted stop_reason classification (strictly for audited single-use recovery).
  const raw = typeof input.stopReason === 'string' ? input.stopReason.trim() : '';
  if (!raw || DISQUALIFYING_TRANSPORT_RE.test(raw)) return null;

  const unwrapped = raw.replace(STAGE0_STOP_WRAPPER_RE, '');
  for (const { provider, prefix } of PERSISTED_PROVIDER_PREFIXES) {
    if (!unwrapped.startsWith(prefix)) continue;
    const jsonFragment = unwrapped.slice(prefix.length).trim();
    const fields = extractJsonErrorFields(jsonFragment);
    if (!fields) return null;
    return matchProviderErrorFields({
      provider,
      source: 'persisted_stop_reason',
      errType: fields.errType,
      errCode: fields.errCode,
      errMessage: fields.errMessage,
      requireAnthropicType: provider === 'anthropic',
    });
  }

  return null;
}
