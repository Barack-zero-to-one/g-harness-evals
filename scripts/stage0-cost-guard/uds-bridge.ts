/**
 * Host-side Unix Domain Socket (UDS) allowlisting & per-call pre-dispatch
 * cost-enforcing HTTP bridge for containers running under literal
 * `docker run --network none`.
 *
 * Inside a `--network none` container there is no eth0, DNS, or host bridge
 * route. The container bind-mounts a per-trial host UDS (`/run/he-proxy/proxy.sock`),
 * runs a loopback shim on `127.0.0.1:<ephemeral>` (in `harnesses/pi/adapter.sh`),
 * and forwards raw HTTP requests to this host-side UDS bridge.
 *
 * Security & fail-closed pre-dispatch guarantees:
 * 1. Strictly parses every incoming HTTP request and forwards ONLY exact
 *    allowlisted method + path pairs (e.g., `POST /<slot>/anthropic/v1/messages`)
 *    to the host loopback upstream (`127.0.0.1:<upstreamPort>`). Refuses
 *    `CONNECT`, non-allowlisted methods/paths (`/__proxy/*`, other providers),
 *    and absolute-URI egress attempts with HTTP 403.
 * 2. When `enforcement` is configured, EVERY individual provider request
 *    (including every transport retry!) passes through:
 *      (a) `STAGE0_PAID_CALLS_LOCKED` check (refuses HTTP 403 unless explicit
 *          test-only `allowOfflineLoopbackMock: true` on loopback `127.0.0.1`);
 *      (b) theorem-level pre-dispatch upper bound `computeAnthropicRequestUpperBound`
 *          (`input_tokens <= utf8_bytes + 1024` priced at `max(input, cache_write, cache_read)`,
 *          `max_tokens <= 16384` at output rate, disallowing non-5m cache TTL & hosted tools);
 *      (c) atomic SQLite WAL `BEGIN IMMEDIATE` reservation via `Stage0CostEnforcer.reserve()`
 *          enforcing BOTH per-case cap (`$4.50` / `$0.05`) AND global ceiling (`$100.00`)
 *          including all settled + unsettled in-flight calls + VM overhead BEFORE
 *          sending a single byte upstream;
 *      (d) post-response JSON & SSE usage parsing with automatic settlement,
 *          or permanent `STOPPED` latch + full worst-case charge on missing/invalid
 *          usage, HTTP 5xx, timeout, mid-stream drop, or settled overage.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { dirname, resolve } from 'node:path';
import { Stage0CostEnforcer } from './enforcer.ts';
import {
  computeAnthropicRequestUpperBound,
  computeGoogleRequestUpperBound,
  computeOpenAiResponsesRequestUpperBound,
} from './pricing.ts';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  classifyAuthenticatedProviderPolicyRefusal,
  type AuthenticatedPolicyRefusalSource,
  type TokenUsage,
} from './types.ts';

export interface UdsBridgeEnforcementOptions {
  /** Shared SQLite WAL Stage0CostEnforcer instance backing per-call reservations. */
  enforcer: Stage0CostEnforcer;
  /** Case identifier bound to this per-trial socket (e.g., BLIND-01 or PREFLIGHT-01). */
  caseId: string;
  /** True when this socket serves the single preflight probe (capped at preflightCapUsd). */
  isPreflight?: boolean;
  /**
   * Explicit test-only flag permitting offline tests to target a local 127.0.0.1 mock
   * server while STAGE0_PAID_CALLS_LOCKED === true. Defaults to false (all requests
   * refused with HTTP 403 HE-STAGE0-LOCKED while locked).
   */
  allowOfflineLoopbackMock?: boolean;
  /** Explicit >=16-char authorization token forwarded to enforcer.reserve() in live mode. */
  authorizationToken?: string;
  /** Maximum request body bytes accepted before refusal (defaults to 16 MiB). */
  maxBodyBytes?: number;
}

export interface UdsProxyBridgeOptions {
  /** Host path for the per-trial Unix domain socket (mounted into container as /run/he-proxy/proxy.sock). */
  socketPath: string;
  /** Host loopback port where the host-side metering proxy or local mock is listening (strictly 127.0.0.1). */
  upstreamPort: number;
  /** Host loopback address (defaults to 127.0.0.1; non-loopback addresses are rejected). */
  upstreamHost?: string;
  /** Exact allowed HTTP paths (pathname without query string), e.g. ['/slot-1/anthropic/v1/messages']. */
  allowedPaths: readonly string[];
  /** Allowed HTTP methods (defaults to ['POST']). */
  allowedMethods?: readonly string[];
  /** Optional socket file mode (defaults to 0o660). */
  socketMode?: number;
  /** Mandatory per-call pre-dispatch cost enforcement backed by a verified Stage0CostEnforcer. */
  enforcement: UdsBridgeEnforcementOptions;
}

export interface UnenforcedRouteTestRelayOptions {
  socketPath: string;
  upstreamPort: number;
  upstreamHost?: string;
  allowedPaths: readonly string[];
  allowedMethods?: readonly string[];
  socketMode?: number;
  /** Explicit test-only sentinel preventing accidental live use. */
  testOnlyIsolationAck: 'UNENFORCED_ROUTE_ISOLATION_TEST_ONLY';
}

export interface UdsBridgeAuditEntry {
  at: string;
  method: string;
  url: string;
  decision: 'forwarded' | 'blocked';
  status: number;
  event_type?: 'POLICY_REFUSAL_CONSERVATIVE_CHARGE';
  reason?: string;
  error_code?: string;
  policy_code?: string;
  reservation_id?: string;
  max_possible_call_usd?: number;
  actual_usd?: number;
  conservative_refusal_charge_usd?: number;
  settlement_status?: string;
  stop_reason?: string | null;
  termination_class?:
    | 'completed'
    | 'output_length_truncation'
    | 'policy_abstention'
    | 'unbilled_error'
    | 'unknown_cost';
  policy_abstention?: boolean;
  stopped?: boolean;
}

export interface UdsProxyBridge {
  socketPath: string;
  auditLog(): readonly UdsBridgeAuditEntry[];
  stop(): Promise<void>;
}

export type ParsedAnthropicUsageResult =
  | {
      kind: 'usage';
      usage: TokenUsage;
      stopReason?: string | null;
      terminationClass?: 'completed' | 'output_length_truncation';
      policyAbstention?: boolean;
    }
  | {
      kind: 'policy_refusal';
      provider: 'openai' | 'anthropic';
      source: Exclude<AuthenticatedPolicyRefusalSource, 'persisted_stop_reason'>;
      policyCode: string;
      matchedSignature: string;
      reason: string;
    }
  | { kind: 'unbilled_error'; retryable: boolean; reason: string }
  | { kind: 'unknown_cost'; reason: string };

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;
const UNBILLED_4XX_STATUSES = new Set([400, 401, 403, 404, 405, 413, 415, 422, 429]);

function isValidNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v) && v >= 0;
}

function mergeSseUsageNullSafe(target: Record<string, unknown>, source: unknown): boolean {
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    return false;
  }
  for (const [key, val] of Object.entries(source as Record<string, unknown>)) {
    // Skip null/undefined keys (live Anthropic message_delta.usage emits null for unchanged fields)
    // while preserving any explicit NaN, Infinity, negative, string, boolean, or array so normalizeUsageObject fails closed.
    if (val === null || val === undefined) continue;
    if (
      key === 'cache_creation' &&
      typeof val === 'object' &&
      !Array.isArray(val) &&
      target.cache_creation &&
      typeof target.cache_creation === 'object' &&
      !Array.isArray(target.cache_creation)
    ) {
      const mergedCc: Record<string, unknown> = { ...(target.cache_creation as Record<string, unknown>) };
      for (const [ck, cv] of Object.entries(val as Record<string, unknown>)) {
        if (cv === null || cv === undefined) continue;
        mergedCc[ck] = cv;
      }
      target.cache_creation = mergedCc;
      continue;
    }
    target[key] = val;
  }
  return true;
}

function normalizeUsageObject(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const u = raw as Record<string, unknown>;
  if (!isValidNonNegInt(u.input_tokens) || !isValidNonNegInt(u.output_tokens)) {
    return null;
  }
  const cacheRead =
    u.cache_read_input_tokens === undefined || u.cache_read_input_tokens === null
      ? 0
      : u.cache_read_input_tokens;
  const cacheWriteTotal =
    u.cache_creation_input_tokens === undefined || u.cache_creation_input_tokens === null
      ? 0
      : u.cache_creation_input_tokens;
  if (!isValidNonNegInt(cacheRead) || !isValidNonNegInt(cacheWriteTotal)) {
    return null;
  }
  let cacheWrite1h = 0;
  if (u.cache_creation !== undefined && u.cache_creation !== null) {
    if (typeof u.cache_creation !== 'object' || Array.isArray(u.cache_creation)) return null;
    const cc = u.cache_creation as Record<string, unknown>;
    if (cc.ephemeral_1h_input_tokens !== undefined && cc.ephemeral_1h_input_tokens !== null) {
      if (!isValidNonNegInt(cc.ephemeral_1h_input_tokens)) return null;
      cacheWrite1h = cc.ephemeral_1h_input_tokens;
    }
    if (cc.ephemeral_5m_input_tokens !== undefined && cc.ephemeral_5m_input_tokens !== null) {
      if (!isValidNonNegInt(cc.ephemeral_5m_input_tokens)) return null;
    }
  }
  const cacheWrite5m = Math.max(0, cacheWriteTotal - cacheWrite1h);
  return {
    input_tokens: u.input_tokens,
    output_tokens: u.output_tokens,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite5m,
    ...(cacheWrite1h > 0 ? { cache_write_1h_tokens: cacheWrite1h } : {}),
  };
}

/**
 * Strictly parse Anthropic Messages non-streaming JSON or streaming SSE usage.
 * - Valid 2xx with finite non-negative token counts -> { kind: 'usage', usage }.
 * - Verified unbilled Anthropic 4xx or 529 overloaded_error JSON envelope with
 *   zero usage -> { kind: 'unbilled_error', retryable, reason }.
 * - Anything else (500/502/503/504, malformed JSON, incomplete SSE without
 *   message_stop, SSE error event, or missing/NaN/negative usage) -> { kind: 'unknown_cost' }.
 */
export function parseAnthropicResponseUsage(input: {
  statusCode: number;
  contentType: string;
  rawBody: string;
  complete: boolean;
}): ParsedAnthropicUsageResult {
  if (!input.complete) {
    return { kind: 'unknown_cost', reason: 'upstream HTTP response ended prematurely before completion' };
  }

  const ct = input.contentType.toLowerCase();

  // HTTP 400: authenticate explicit provider policy refusal -> conservative refusal charge; generic 400 non-policy lacking usage fails closed as unknown_cost.
  if (input.statusCode === 400) {
    try {
      const parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
      const hasUsage = parsed && typeof parsed === 'object' && 'usage' in parsed && parsed.usage !== null && parsed.usage !== undefined;
      const isAnthropicError = parsed && typeof parsed === 'object' && (parsed.type === 'error' || (typeof parsed.error === 'object' && parsed.error !== null));
      if (isAnthropicError && !hasUsage) {
        const errObj =
          parsed.error && typeof parsed.error === 'object' && !Array.isArray(parsed.error)
            ? (parsed.error as Record<string, unknown>)
            : parsed;
        const refusal = classifyAuthenticatedProviderPolicyRefusal({
          kind: 'wire',
          provider: 'anthropic',
          source: 'anthropic_http_400',
          statusCode: 400,
          errorObject: errObj,
        });
        if (refusal) {
          return {
            kind: 'policy_refusal',
            provider: 'anthropic',
            source: 'anthropic_http_400',
            policyCode: refusal.policy_code,
            matchedSignature: refusal.matched_signature,
            reason: `Anthropic HTTP 400 policy refusal: ${JSON.stringify(errObj).slice(0, 200)}`,
          };
        }
        return {
          kind: 'unknown_cost',
          reason: `HTTP 400 Anthropic non-policy error lacked usage: ${JSON.stringify(errObj).slice(0, 160)}`,
        };
      }
    } catch {
      // Non-JSON error body fails closed as unknown cost
    }
    return {
      kind: 'unknown_cost',
      reason: 'HTTP 400 response lacked an authenticated Anthropic policy refusal or usage envelope',
    };
  }

  // Handle verified unbilled provider refusal envelopes (other 4xx and 529 overloaded_error only).
  if (UNBILLED_4XX_STATUSES.has(input.statusCode) || input.statusCode === 529) {
    try {
      const parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
      const hasUsage = parsed && typeof parsed === 'object' && 'usage' in parsed && parsed.usage !== null && parsed.usage !== undefined;
      const isAnthropicError = parsed && typeof parsed === 'object' && (parsed.type === 'error' || typeof parsed.error === 'object');
      if (isAnthropicError && !hasUsage) {
        const retryable = input.statusCode === 429 || input.statusCode === 529;
        return {
          kind: 'unbilled_error',
          retryable,
          reason: `verified unbilled HTTP ${input.statusCode} provider error envelope`,
        };
      }
    } catch {
      // Non-JSON error body is unconfirmed billing -> fail closed as unknown cost!
    }
    return {
      kind: 'unknown_cost',
      reason: `HTTP ${input.statusCode} response lacked a verified unbilled JSON error envelope`,
    };
  }

  if (input.statusCode < 200 || input.statusCode >= 300) {
    return {
      kind: 'unknown_cost',
      reason: `HTTP ${input.statusCode} upstream error has unconfirmed provider billing`,
    };
  }

  // Streaming SSE (Anthropic Messages API stream=true)
  if (ct.includes('text/event-stream')) {
    let sawMessageStop = false;
    let sawSseError: string | null = null;
    let sseStopReason: string | null = null;
    const merged: Record<string, unknown> = {};

    for (const rawLine of input.rawBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        return { kind: 'unknown_cost', reason: 'unparseable JSON frame in Anthropic SSE stream' };
      }
      if (ev.type === 'error') {
        const errObj =
          ev.error && typeof ev.error === 'object' && !Array.isArray(ev.error)
            ? (ev.error as Record<string, unknown>)
            : ev;
        const refusal = classifyAuthenticatedProviderPolicyRefusal({
          kind: 'wire',
          provider: 'anthropic',
          source: 'anthropic_sse_error',
          statusCode: input.statusCode,
          errorObject: errObj,
        });
        if (refusal) {
          return {
            kind: 'policy_refusal',
            provider: 'anthropic',
            source: 'anthropic_sse_error',
            policyCode: refusal.policy_code,
            matchedSignature: refusal.matched_signature,
            reason: `Anthropic SSE stream emitted error event: ${JSON.stringify(errObj).slice(0, 200)}`,
          };
        }
        sawSseError = JSON.stringify(ev.error ?? ev).slice(0, 200);
        break;
      }
      if (ev.type === 'message_start') {
        const msg = ev.message as Record<string, unknown> | undefined;
        if (msg && msg.usage !== undefined && msg.usage !== null) {
          if (!mergeSseUsageNullSafe(merged, msg.usage)) {
            return { kind: 'unknown_cost', reason: 'Anthropic SSE message_start.message.usage was not an object' };
          }
        }
      } else if (ev.type === 'message_delta') {
        const delta = ev.delta as Record<string, unknown> | undefined;
        if (delta && typeof delta.stop_reason === 'string' && delta.stop_reason.trim()) {
          sseStopReason = delta.stop_reason.trim();
        }
        if (ev.usage !== undefined && ev.usage !== null) {
          if (!mergeSseUsageNullSafe(merged, ev.usage)) {
            return { kind: 'unknown_cost', reason: 'Anthropic SSE message_delta.usage was not an object' };
          }
        }
      } else if (ev.type === 'message_stop') {
        sawMessageStop = true;
      }
    }

    if (sawSseError) {
      return { kind: 'unknown_cost', reason: `Anthropic SSE stream emitted error event: ${sawSseError}` };
    }
    if (!sawMessageStop) {
      return { kind: 'unknown_cost', reason: 'Anthropic SSE stream closed without message_stop' };
    }
    const usage = normalizeUsageObject(merged);
    if (!usage) {
      return { kind: 'unknown_cost', reason: 'Anthropic SSE stream missing valid finite token usage' };
    }
    const truncated = sseStopReason !== null && /^(?:max_tokens|length)$/i.test(sseStopReason);
    return truncated
      ? { kind: 'usage', usage, stopReason: sseStopReason, terminationClass: 'output_length_truncation' }
      : { kind: 'usage', usage };
  }

  // Non-streaming JSON response
  let parsed: unknown;
  try {
    parsed = JSON.parse(input.rawBody);
  } catch {
    return { kind: 'unknown_cost', reason: 'HTTP 2xx response was not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'unknown_cost', reason: 'HTTP 2xx JSON response was not an object' };
  }
  const rec = parsed as Record<string, unknown>;
  const usage = normalizeUsageObject(rec.usage);
  if (!usage) {
    return { kind: 'unknown_cost', reason: 'HTTP 2xx JSON response missing valid finite usage object' };
  }
  const stopReason = typeof rec.stop_reason === 'string' && rec.stop_reason.trim() ? rec.stop_reason.trim() : null;
  const truncated = stopReason !== null && /^(?:max_tokens|length)$/i.test(stopReason);
  return truncated
    ? { kind: 'usage', usage, stopReason, terminationClass: 'output_length_truncation' }
    : { kind: 'usage', usage };
}

/**
 * Strictly parse Google Gemini JSON or SSE (alt=sse) usageMetadata and candidate finishReason.
 * - Counts candidatesTokenCount + thoughtsTokenCount as billed output tokens.
 * - Subtracts cachedContentTokenCount from promptTokenCount for uncached input tokens.
 * - Surfaces finishReason === 'MAX_TOKENS' explicitly as terminationClass: 'output_length_truncation'.
 * - Fails closed as unknown_cost on incomplete stream, missing finishReason, or invalid/negative counts.
 */
export function parseGoogleResponseUsage(input: {
  statusCode: number;
  contentType: string;
  rawBody: string;
  complete: boolean;
}): ParsedAnthropicUsageResult {
  if (!input.complete) {
    return { kind: 'unknown_cost', reason: 'upstream Google HTTP response ended prematurely before completion' };
  }
  const ct = input.contentType.toLowerCase();

  if (UNBILLED_4XX_STATUSES.has(input.statusCode) || input.statusCode === 529) {
    try {
      const parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
      const isGoogleError = parsed && typeof parsed === 'object' && typeof parsed.error === 'object' && parsed.error !== null;
      const hasUsage = parsed && typeof parsed === 'object' && 'usageMetadata' in parsed && parsed.usageMetadata !== null && parsed.usageMetadata !== undefined;
      if (isGoogleError && !hasUsage) {
        return {
          kind: 'unbilled_error',
          retryable: input.statusCode === 429 || input.statusCode === 529,
          reason: `verified unbilled HTTP ${input.statusCode} Google error envelope`,
        };
      }
    } catch {
      // Fail closed as unknown cost
    }
    return {
      kind: 'unknown_cost',
      reason: `HTTP ${input.statusCode} Google response lacked a verified unbilled JSON error envelope`,
    };
  }

  if (input.statusCode < 200 || input.statusCode >= 300) {
    return { kind: 'unknown_cost', reason: `HTTP ${input.statusCode} Google error has unconfirmed billing` };
  }

  const frames: Record<string, unknown>[] = [];
  if (ct.includes('text/event-stream')) {
    for (const rawLine of input.rawBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const ev = JSON.parse(dataStr);
        if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
          frames.push(ev as Record<string, unknown>);
        } else {
          return { kind: 'unknown_cost', reason: 'Google SSE frame was not a JSON object' };
        }
      } catch {
        return { kind: 'unknown_cost', reason: 'unparseable JSON frame in Google SSE stream' };
      }
    }
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.rawBody);
    } catch {
      return { kind: 'unknown_cost', reason: 'HTTP 2xx Google response was not valid JSON' };
    }
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          return { kind: 'unknown_cost', reason: 'Google JSON array element was not an object' };
        }
        frames.push(item as Record<string, unknown>);
      }
    } else if (parsed && typeof parsed === 'object') {
      frames.push(parsed as Record<string, unknown>);
    } else {
      return { kind: 'unknown_cost', reason: 'HTTP 2xx Google response was not an object or array' };
    }
  }

  if (!frames.length) {
    return { kind: 'unknown_cost', reason: 'Google response contained zero JSON frames' };
  }

  let finishReason: string | null = null;
  const mergedMeta: Record<string, unknown> = {};
  for (const frame of frames) {
    if (frame.error && typeof frame.error === 'object') {
      return { kind: 'unknown_cost', reason: `Google stream emitted error frame: ${JSON.stringify(frame.error).slice(0, 160)}` };
    }
    if (frame.usageMetadata !== undefined && frame.usageMetadata !== null) {
      if (!mergeSseUsageNullSafe(mergedMeta, frame.usageMetadata)) {
        return { kind: 'unknown_cost', reason: 'Google usageMetadata was not an object' };
      }
    }
    if (Array.isArray(frame.candidates)) {
      for (const cand of frame.candidates) {
        if (cand && typeof cand === 'object' && typeof (cand as Record<string, unknown>).finishReason === 'string') {
          const fr = String((cand as Record<string, unknown>).finishReason).trim();
          if (fr) finishReason = fr;
        }
      }
    }
  }

  if (!finishReason) {
    return { kind: 'unknown_cost', reason: 'Google response ended without candidate finishReason' };
  }

  const promptTotal = mergedMeta.promptTokenCount;
  const candToks = mergedMeta.candidatesTokenCount === undefined ? 0 : mergedMeta.candidatesTokenCount;
  const thoughtToks = mergedMeta.thoughtsTokenCount === undefined ? 0 : mergedMeta.thoughtsTokenCount;
  const cachedToks = mergedMeta.cachedContentTokenCount === undefined ? 0 : mergedMeta.cachedContentTokenCount;
  if (
    !isValidNonNegInt(promptTotal) ||
    !isValidNonNegInt(candToks) ||
    !isValidNonNegInt(thoughtToks) ||
    !isValidNonNegInt(cachedToks)
  ) {
    return { kind: 'unknown_cost', reason: 'Google usageMetadata missing valid finite non-negative token counts' };
  }
  if (cachedToks > promptTotal) {
    return { kind: 'unknown_cost', reason: `Google cachedContentTokenCount (${cachedToks}) exceeded promptTokenCount (${promptTotal})` };
  }

  const truncated = /^(?:MAX_TOKENS|LENGTH)$/i.test(finishReason);
  return {
    kind: 'usage',
    usage: {
      input_tokens: promptTotal - cachedToks,
      output_tokens: candToks + thoughtToks,
      cache_read_tokens: cachedToks,
      cache_write_tokens: 0,
    },
    stopReason: finishReason,
    terminationClass: truncated ? 'output_length_truncation' : 'completed',
  };
}

/**
 * Strictly parse OpenAI Responses API JSON or SSE (`POST /v1/responses`) usage,
 * incomplete max_output_tokens truncation, and policy refusal indicators.
 * - Handles `response.completed` and `response.incomplete` terminal events.
 * - Maps `status === "incomplete"` + `incomplete_details.reason === "max_output_tokens"`
 *   explicitly to `stopReason: "incomplete:max_output_tokens"`, `terminationClass: "output_length_truncation"`.
 * - Fails closed as `unknown_cost` on `response.failed`, SSE error, missing terminal
 *   event, or missing/negative/non-integer usage counts.
 */
export function parseOpenAiResponsesUsage(input: {
  statusCode: number;
  contentType: string;
  rawBody: string;
  complete: boolean;
}): ParsedAnthropicUsageResult {
  if (!input.complete) {
    return { kind: 'unknown_cost', reason: 'upstream OpenAI Responses HTTP stream ended prematurely' };
  }
  const ct = input.contentType.toLowerCase();

  // HTTP 400: explicit authenticated provider policy refusal -> conservative refusal charge; generic 400 non-policy lacking usage fails closed as unknown_cost.
  if (input.statusCode === 400) {
    try {
      const parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
      const isErr = parsed && typeof parsed === 'object' && typeof parsed.error === 'object' && parsed.error !== null && !Array.isArray(parsed.error);
      const hasUsage = parsed && typeof parsed === 'object' && 'usage' in parsed && parsed.usage !== null && parsed.usage !== undefined;
      if (isErr && !hasUsage) {
        const errObj = parsed.error as Record<string, unknown>;
        const refusal = classifyAuthenticatedProviderPolicyRefusal({
          kind: 'wire',
          provider: 'openai',
          source: 'openai_http_400',
          statusCode: 400,
          errorObject: errObj,
        });
        if (refusal) {
          return {
            kind: 'policy_refusal',
            provider: 'openai',
            source: 'openai_http_400',
            policyCode: refusal.policy_code,
            matchedSignature: refusal.matched_signature,
            reason: `OpenAI HTTP 400 policy refusal: ${JSON.stringify(errObj).slice(0, 200)}`,
          };
        }
        return {
          kind: 'unknown_cost',
          reason: `HTTP 400 OpenAI non-policy error lacked usage: ${JSON.stringify(errObj).slice(0, 160)}`,
        };
      }
    } catch {
      // Fail closed
    }
    return {
      kind: 'unknown_cost',
      reason: 'HTTP 400 OpenAI response lacked an authenticated policy refusal or usage envelope',
    };
  }

  if (UNBILLED_4XX_STATUSES.has(input.statusCode) || input.statusCode === 529) {
    try {
      const parsed = JSON.parse(input.rawBody) as Record<string, unknown>;
      const isErr = parsed && typeof parsed === 'object' && typeof parsed.error === 'object' && parsed.error !== null;
      const hasUsage = parsed && typeof parsed === 'object' && 'usage' in parsed && parsed.usage !== null && parsed.usage !== undefined;
      if (isErr && !hasUsage) {
        return {
          kind: 'unbilled_error',
          retryable: input.statusCode === 429 || input.statusCode === 529,
          reason: `verified unbilled HTTP ${input.statusCode} OpenAI error envelope`,
        };
      }
    } catch {
      // Fail closed
    }
    return {
      kind: 'unknown_cost',
      reason: `HTTP ${input.statusCode} OpenAI response lacked a verified unbilled JSON error envelope`,
    };
  }

  if (input.statusCode < 200 || input.statusCode >= 300) {
    return { kind: 'unknown_cost', reason: `HTTP ${input.statusCode} OpenAI error has unconfirmed billing` };
  }

  let finalResponse: Record<string, unknown> | null = null;
  if (ct.includes('text/event-stream')) {
    for (const rawLine of input.rawBody.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(dataStr) as Record<string, unknown>;
      } catch {
        return { kind: 'unknown_cost', reason: 'unparseable JSON frame in OpenAI Responses SSE stream' };
      }
      if (ev.type === 'error') {
        const errObj =
          ev.error && typeof ev.error === 'object' && !Array.isArray(ev.error)
            ? (ev.error as Record<string, unknown>)
            : ev;
        const refusal = classifyAuthenticatedProviderPolicyRefusal({
          kind: 'wire',
          provider: 'openai',
          source: 'openai_responses_sse_error',
          statusCode: input.statusCode,
          errorObject: errObj,
        });
        if (refusal) {
          return {
            kind: 'policy_refusal',
            provider: 'openai',
            source: 'openai_responses_sse_error',
            policyCode: refusal.policy_code,
            matchedSignature: refusal.matched_signature,
            reason: `OpenAI Responses SSE emitted error event: ${JSON.stringify(errObj).slice(0, 200)}`,
          };
        }
        return { kind: 'unknown_cost', reason: `OpenAI Responses SSE emitted error event: ${JSON.stringify(ev.error ?? ev).slice(0, 160)}` };
      }
      if (ev.type === 'response.failed') {
        const respObj =
          ev.response && typeof ev.response === 'object' && !Array.isArray(ev.response)
            ? (ev.response as Record<string, unknown>)
            : null;
        const errCandidate =
          respObj && respObj.error && typeof respObj.error === 'object' && !Array.isArray(respObj.error)
            ? (respObj.error as Record<string, unknown>)
            : ev.error && typeof ev.error === 'object' && !Array.isArray(ev.error)
              ? (ev.error as Record<string, unknown>)
              : null;
        if (errCandidate) {
          const refusal = classifyAuthenticatedProviderPolicyRefusal({
            kind: 'wire',
            provider: 'openai',
            source: 'openai_responses_failed',
            statusCode: input.statusCode,
            errorObject: errCandidate,
          });
          if (refusal) {
            return {
              kind: 'policy_refusal',
              provider: 'openai',
              source: 'openai_responses_failed',
              policyCode: refusal.policy_code,
              matchedSignature: refusal.matched_signature,
              reason: `OpenAI Responses SSE emitted response.failed: ${JSON.stringify(errCandidate).slice(0, 200)}`,
            };
          }
        }
        return { kind: 'unknown_cost', reason: 'OpenAI Responses SSE emitted response.failed with unconfirmed billing' };
      }
      if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
        if (ev.response && typeof ev.response === 'object' && !Array.isArray(ev.response)) {
          finalResponse = ev.response as Record<string, unknown>;
        }
      }
    }
    if (!finalResponse) {
      return { kind: 'unknown_cost', reason: 'OpenAI Responses SSE ended without response.completed or response.incomplete' };
    }
  } else {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.rawBody);
    } catch {
      return { kind: 'unknown_cost', reason: 'HTTP 2xx OpenAI Responses body was not valid JSON' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { kind: 'unknown_cost', reason: 'HTTP 2xx OpenAI Responses body was not an object' };
    }
    finalResponse = parsed as Record<string, unknown>;
    if (finalResponse.status === 'failed') {
      const errObj =
        finalResponse.error && typeof finalResponse.error === 'object' && !Array.isArray(finalResponse.error)
          ? (finalResponse.error as Record<string, unknown>)
          : null;
      if (errObj) {
        const refusal = classifyAuthenticatedProviderPolicyRefusal({
          kind: 'wire',
          provider: 'openai',
          source: 'openai_responses_failed',
          statusCode: input.statusCode,
          errorObject: errObj,
        });
        if (refusal) {
          return {
            kind: 'policy_refusal',
            provider: 'openai',
            source: 'openai_responses_failed',
            policyCode: refusal.policy_code,
            matchedSignature: refusal.matched_signature,
            reason: `OpenAI Responses returned status=failed: ${JSON.stringify(errObj).slice(0, 200)}`,
          };
        }
      }
      return { kind: 'unknown_cost', reason: 'OpenAI Responses returned status=failed' };
    }
  }

  const rawUsage = finalResponse.usage;
  if (!rawUsage || typeof rawUsage !== 'object' || Array.isArray(rawUsage)) {
    return { kind: 'unknown_cost', reason: 'OpenAI Responses missing usage object' };
  }
  const u = rawUsage as Record<string, unknown>;
  const inputTotal = u.input_tokens;
  const outputTotal = u.output_tokens;
  if (!isValidNonNegInt(inputTotal) || !isValidNonNegInt(outputTotal)) {
    return { kind: 'unknown_cost', reason: 'OpenAI Responses usage missing finite non-negative input_tokens/output_tokens' };
  }
  let cachedToks = 0;
  if (u.input_tokens_details !== undefined && u.input_tokens_details !== null) {
    if (typeof u.input_tokens_details !== 'object' || Array.isArray(u.input_tokens_details)) {
      return { kind: 'unknown_cost', reason: 'OpenAI Responses input_tokens_details was not an object' };
    }
    const ctVal = (u.input_tokens_details as Record<string, unknown>).cached_tokens;
    if (ctVal !== undefined && ctVal !== null) {
      if (!isValidNonNegInt(ctVal)) {
        return { kind: 'unknown_cost', reason: 'OpenAI Responses cached_tokens was not a valid non-negative integer' };
      }
      cachedToks = ctVal;
    }
  }
  if (cachedToks > inputTotal) {
    return { kind: 'unknown_cost', reason: `OpenAI Responses cached_tokens (${cachedToks}) exceeded input_tokens (${inputTotal})` };
  }

  const respStatus = typeof finalResponse.status === 'string' ? finalResponse.status : 'completed';
  const incDetails =
    finalResponse.incomplete_details && typeof finalResponse.incomplete_details === 'object'
      ? (finalResponse.incomplete_details as Record<string, unknown>)
      : null;
  const incReason = incDetails && typeof incDetails.reason === 'string' ? incDetails.reason.trim() : null;

  let stopReason = respStatus;
  let terminationClass: 'completed' | 'output_length_truncation' = 'completed';
  let policyAbstention = false;

  if (respStatus === 'incomplete') {
    stopReason = incReason ? `incomplete:${incReason}` : 'incomplete';
    if (incReason === 'max_output_tokens' || incReason === 'length') {
      terminationClass = 'output_length_truncation';
    } else if (incReason === 'content_filter') {
      policyAbstention = true;
    }
  }

  if (Array.isArray(finalResponse.output)) {
    for (const item of finalResponse.output) {
      const content = item && typeof item === 'object' ? (item as Record<string, unknown>).content : null;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && typeof part === 'object' && (part as Record<string, unknown>).type === 'refusal') {
            policyAbstention = true;
          }
        }
      }
    }
  }

  return {
    kind: 'usage',
    usage: {
      input_tokens: inputTotal - cachedToks,
      output_tokens: outputTotal,
      cache_read_tokens: cachedToks,
      cache_write_tokens: 0,
    },
    stopReason,
    terminationClass,
    ...(policyAbstention ? { policyAbstention: true } : {}),
  };
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        done = true;
        rejectBody(new Stage0BudgetExceededError('HE-STAGE0-REQ-TOO-LARGE', `request body exceeded ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      resolveBody(Buffer.concat(chunks));
    });
    req.on('aborted', () => {
      if (done) return;
      done = true;
      rejectBody(new Error('client aborted before request body completed'));
    });
    req.on('error', (err) => {
      if (done) return;
      done = true;
      rejectBody(err);
    });
  });
}

/**
 * Strictly validates that `enforcement` binds a real, verified Stage0CostEnforcer
 * instance (with intact ledger file and integrity_ok === true) plus a non-empty caseId.
 * Fails closed with HE-STAGE0-ENFORCEMENT-REQUIRED before any socket is bound.
 */
export function assertValidEnforcementBinding(
  enforcement: unknown,
): {
  enforcement: UdsBridgeEnforcementOptions;
  caseId: string;
  enforcer: Stage0CostEnforcer;
  status: ReturnType<Stage0CostEnforcer['status']>;
  ledgerPath: string;
} {
  if (!enforcement || typeof enforcement !== 'object') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      'UDS proxy bridge refused to start: enforcement binding { enforcer, caseId } is required and cannot be null or omitted.',
    );
  }
  const raw = enforcement as Record<string, unknown>;
  const caseId = typeof raw.caseId === 'string' ? raw.caseId.trim() : '';
  if (!caseId) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      'UDS proxy bridge refused to start: enforcement.caseId must be a non-empty string.',
    );
  }
  const enforcer = raw.enforcer;
  if (
    !(enforcer instanceof Stage0CostEnforcer) ||
    typeof enforcer.reserve !== 'function' ||
    typeof enforcer.settle !== 'function' ||
    typeof enforcer.haltUnknownCost !== 'function' ||
    typeof enforcer.status !== 'function'
  ) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      'UDS proxy bridge refused to start: enforcement.enforcer must be a real bound Stage0CostEnforcer instance.',
    );
  }
  let status: ReturnType<Stage0CostEnforcer['status']>;
  try {
    status = enforcer.status();
  } catch (err) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      `UDS proxy bridge refused to start: enforcer.status() failed (${err instanceof Error ? err.message : String(err)}).`,
    );
  }
  const { ledgerPath, lockPath, guardDbPath } = Stage0CostEnforcer.paths(status.run_dir);
  if (
    !status.integrity_ok ||
    !status.ledger_verified ||
    !existsSync(ledgerPath) ||
    !existsSync(lockPath) ||
    !existsSync(guardDbPath)
  ) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      `UDS proxy bridge refused to start: enforcer ledger integrity check failed (integrity_ok=${String(status.integrity_ok)}, ledger_verified=${String(status.ledger_verified)}).`,
    );
  }
  return {
    enforcement: enforcement as UdsBridgeEnforcementOptions,
    caseId,
    enforcer,
    status,
    ledgerPath,
  };
}

/**
 * Starts the allowlisting UDS-to-loopback HTTP bridge with MANDATORY
 * per-call pre-dispatch Stage0CostEnforcer reservation & settlement.
 * Fails closed BEFORE binding any socket if `enforcement` is missing/invalid,
 * upstreamHost is not loopback, or allowedPaths is empty.
 */
export async function startUdsProxyBridge(opts: UdsProxyBridgeOptions): Promise<UdsProxyBridge> {
  // 1. Validate mandatory enforcement binding FIRST before touching the filesystem or socket.
  const boundEnforcement = assertValidEnforcementBinding(opts?.enforcement);
  const enforcement: UdsBridgeEnforcementOptions = {
    ...boundEnforcement.enforcement,
    caseId: boundEnforcement.caseId,
  };

  const upstreamHost = opts.upstreamHost ?? '127.0.0.1';
  if (!LOOPBACK_HOSTS.has(upstreamHost)) {
    throw new Error(`UDS proxy bridge upstreamHost must be loopback (got ${upstreamHost})`);
  }
  if (enforcement.allowOfflineLoopbackMock === true && upstreamHost !== '127.0.0.1') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      `allowOfflineLoopbackMock requires strict 127.0.0.1 loopback upstreamHost (got ${upstreamHost})`,
    );
  }
  if (!Number.isInteger(opts.upstreamPort) || opts.upstreamPort < 1 || opts.upstreamPort > 65535) {
    throw new Error(`UDS proxy bridge upstreamPort must be 1..65535 (got ${String(opts.upstreamPort)})`);
  }
  if (!opts.allowedPaths.length) {
    throw new Error('UDS proxy bridge requires at least one allowedPath');
  }
  const allowedPaths = new Set(opts.allowedPaths);
  const allowedMethods = new Set((opts.allowedMethods ?? ['POST']).map((m) => m.toUpperCase()));
  const socketPath = resolve(opts.socketPath);
  mkdirSync(dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    rmSync(socketPath, { force: true });
  }

  const audit: UdsBridgeAuditEntry[] = [];
  const maxBodyBytes = enforcement.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  let lastRetryableError: { bodySha: string; attempts: number } | null = null;

  const reject = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    reason: string,
    errorCode = 'HE-STAGE0-BRIDGE-403',
  ) => {
    audit.push({
      at: new Date().toISOString(),
      method: req.method ?? 'UNKNOWN',
      url: req.url ?? '',
      decision: 'blocked',
      status,
      reason,
      error_code: errorCode,
    });
    const payload = JSON.stringify({
      type: 'error',
      error: { type: 'budget_refused', code: errorCode, message: reason },
    });
    if (!res.headersSent) {
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        connection: 'close',
      });
    }
    res.end(payload);
  };

  const server = createHttpServer((req, res) => {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '';

    // Refuse proxy-style absolute URLs (e.g. GET http://github.com/...) and traversal segments.
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('..') || rawUrl.includes('\\')) {
      reject(req, res, 403, `disallowed request target: ${rawUrl.slice(0, 120)}`, 'HE-STAGE0-BRIDGE-TARGET');
      return;
    }
    if (!allowedMethods.has(method)) {
      reject(req, res, 403, `method ${method} is not allowlisted on UDS proxy bridge`, 'HE-STAGE0-BRIDGE-METHOD');
      return;
    }
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (!allowedPaths.has(pathname)) {
      reject(req, res, 403, `path ${pathname} is not allowlisted on UDS proxy bridge`, 'HE-STAGE0-BRIDGE-PATH');
      return;
    }

    // Mandatory per-call fail-closed pre-dispatch enforcement path (never bypassable on startUdsProxyBridge).
    (async () => {
      // 1. Hard code-level paid-call lock checked BEFORE reading/forwarding.
      if (STAGE0_PAID_CALLS_LOCKED && !enforcement.allowOfflineLoopbackMock) {
        reject(
          req,
          res,
          403,
          'Live provider dispatch refused: STAGE0_PAID_CALLS_LOCKED=true is active on UDS bridge.',
          'HE-STAGE0-LOCKED',
        );
        return;
      }

      // 2. Buffer full raw request body so byte-length upper bound is exact before dispatch.
      let rawBody: Buffer;
      try {
        rawBody = await readRequestBody(req, maxBodyBytes);
      } catch (err) {
        if (err instanceof Stage0BudgetExceededError) {
          reject(req, res, 413, err.message, err.code);
        } else {
          reject(req, res, 400, err instanceof Error ? err.message : String(err), 'HE-STAGE0-REQ-ABORTED');
        }
        return;
      }

      // 3. Parse request strictly and compute theorem-level worst-case cost upper bound (Anthropic, OpenAI Responses, or Google).
      const enforcer = enforcement.enforcer;
      const st = enforcer.status();
      const googleMatch = pathname.match(/^\/[^/]+\/google\/(?:generativelanguage\.googleapis\.com\/)?v1beta\/models\/([^/:]+):(?:generateContent|streamGenerateContent)$/);
      const isGoogleRoute = Boolean(googleMatch);
      const isOpenAiResponsesRoute = /^\/[^/]+\/openai\/v1\/responses$/.test(pathname);
      let bound: ReturnType<typeof computeAnthropicRequestUpperBound>;
      try {
        bound = isGoogleRoute
          ? computeGoogleRequestUpperBound(rawBody, {
              modelFromPath: decodeURIComponent(googleMatch![1]!),
              allowedModels: st.allowed_models,
              maxOutputTokensPerCall: st.max_output_tokens_per_call,
            })
          : isOpenAiResponsesRoute
            ? computeOpenAiResponsesRequestUpperBound(rawBody, {
                allowedModels: st.allowed_models,
                maxOutputTokensPerCall: st.max_output_tokens_per_call,
              })
            : computeAnthropicRequestUpperBound(rawBody, {
                allowedModels: st.allowed_models,
                maxOutputTokensPerCall: st.max_output_tokens_per_call,
              });
      } catch (err) {
        if (err instanceof Stage0StoppedError) {
          enforcer.haltUnknownCost({
            code: err.code,
            reason: `Pre-dispatch refused & latched STOP: ${err.message}`,
            caseId: enforcement.caseId,
          });
          reject(req, res, 402, err.message, err.code);
          return;
        }
        if (err instanceof Stage0BudgetExceededError) {
          reject(req, res, 400, err.message, err.code);
          return;
        }
        reject(req, res, 400, err instanceof Error ? err.message : String(err), 'HE-STAGE0-REQ-INVALID');
        return;
      }

      // 4. Determine transport retry attempt (identical body immediately after unbilled 429/529, or explicit header).
      const bodySha = createHash('sha256').update(rawBody).digest('hex');
      const observedRetry =
        lastRetryableError && lastRetryableError.bodySha === bodySha ? lastRetryableError.attempts + 1 : 0;
      const hdrRaw = req.headers['x-he-transport-retry'];
      const hdrParsed =
        typeof hdrRaw === 'string' && /^[0-9]+$/.test(hdrRaw.trim()) ? Number(hdrRaw.trim()) : 0;
      const transportRetryAttempt = Math.max(observedRetry, hdrParsed);
      const isRetry = transportRetryAttempt > 0;

      // 5. Atomic SQLite WAL BEGIN IMMEDIATE pre-dispatch reservation checking BOTH case cap ($4.50) AND global ($100.00).
      let reservation: ReturnType<Stage0CostEnforcer['reserve']>;
      try {
        reservation = enforcer.reserve({
          caseId: enforcement.caseId,
          modelId: bound.modelId,
          maxInputTokens: bound.inputTokensUpperBound,
          maxOutputTokens: bound.maxOutputTokens,
          minReservationUsd: bound.maxPossibleCallUsd,
          isPreflight: enforcement.isPreflight,
          isRetry,
          transportRetryAttempt,
          mode: enforcement.allowOfflineLoopbackMock ? 'offline' : 'live',
          authorizationToken: enforcement.authorizationToken,
          description: `uds-bridge ${pathname} (bytes=${bound.rawBodyBytes}, max_out=${bound.maxOutputTokens})`,
        });
      } catch (err) {
        if (err instanceof Stage0PaidCallsLockedError) {
          reject(req, res, 403, err.message, err.code);
          return;
        }
        if (err instanceof Stage0StoppedError) {
          reject(req, res, 402, err.message, err.code);
          return;
        }
        if (err instanceof Stage0BudgetExceededError) {
          reject(req, res, 402, err.message, err.code);
          return;
        }
        reject(req, res, 500, err instanceof Error ? err.message : String(err), 'HE-STAGE0-RESERVE-ERR');
        return;
      }

      // 6. Dispatch upstream ONLY AFTER reservation is durably committed in SQLite.
      const headers: Record<string, string | string[] | undefined> = { ...req.headers };
      headers.host = `${upstreamHost}:${opts.upstreamPort}`;
      headers['content-length'] = String(rawBody.byteLength);
      delete headers['transfer-encoding'];
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];

      let settled = false;
      const settleOnce = (
        statusCode: number,
        outcome: ParsedAnthropicUsageResult,
      ) => {
        if (settled) return;
        settled = true;

        if (outcome.kind === 'usage') {
          lastRetryableError = null;
          const settledRes = enforcer.settle({
            reservationId: reservation.reservation_id,
            modelId: bound.modelId,
            usage: outcome.usage,
          });
          audit.push({
            at: new Date().toISOString(),
            method,
            url: pathname,
            decision: 'forwarded',
            status: statusCode,
            reservation_id: reservation.reservation_id,
            max_possible_call_usd: bound.maxPossibleCallUsd,
            actual_usd: settledRes.actual_total_usd,
            settlement_status: settledRes.status,
            ...(outcome.stopReason !== undefined ? { stop_reason: outcome.stopReason } : {}),
            ...(outcome.terminationClass !== undefined ? { termination_class: outcome.terminationClass } : {}),
            ...(outcome.policyAbstention ? { policy_abstention: true } : {}),
            stopped: settledRes.stopped,
          });
          return;
        }

        if (outcome.kind === 'policy_refusal') {
          lastRetryableError = null;
          const settledRes = enforcer.settle({
            reservationId: reservation.reservation_id,
            modelId: bound.modelId,
            policyRefusal: {
              provider: outcome.provider,
              policyCode: outcome.policyCode,
              source: outcome.source,
              reason: outcome.reason,
            },
          });
          audit.push({
            at: new Date().toISOString(),
            method,
            url: pathname,
            decision: 'forwarded',
            status: statusCode,
            event_type: 'POLICY_REFUSAL_CONSERVATIVE_CHARGE',
            reason: outcome.reason,
            policy_code: outcome.policyCode,
            reservation_id: reservation.reservation_id,
            max_possible_call_usd: bound.maxPossibleCallUsd,
            actual_usd: settledRes.actual_total_usd,
            conservative_refusal_charge_usd: settledRes.conservative_refusal_charge_usd,
            settlement_status: settledRes.status,
            termination_class: 'policy_abstention',
            policy_abstention: true,
            stopped: settledRes.stopped,
          });
          return;
        }

        if (outcome.kind === 'unbilled_error') {
          const settledRes = enforcer.settle({
            reservationId: reservation.reservation_id,
            modelId: bound.modelId,
            unbilledError: true,
            reason: outcome.reason,
          });
          if (outcome.retryable) {
            lastRetryableError = { bodySha, attempts: transportRetryAttempt };
          } else {
            lastRetryableError = null;
          }
          audit.push({
            at: new Date().toISOString(),
            method,
            url: pathname,
            decision: 'forwarded',
            status: statusCode,
            reason: outcome.reason,
            reservation_id: reservation.reservation_id,
            max_possible_call_usd: bound.maxPossibleCallUsd,
            actual_usd: settledRes.actual_total_usd,
            settlement_status: settledRes.status,
            stopped: settledRes.stopped,
          });
          return;
        }

        // Unknown cost / dropped stream / missing usage / 5xx -> charge FULL reservation & permanently latch STOPPED.
        lastRetryableError = null;
        const settledRes = enforcer.settle({
          reservationId: reservation.reservation_id,
          modelId: bound.modelId,
          usageUnknown: true,
          reason: outcome.reason,
        });
        audit.push({
          at: new Date().toISOString(),
          method,
          url: pathname,
          decision: 'forwarded',
          status: statusCode,
          reason: outcome.reason,
          reservation_id: reservation.reservation_id,
          max_possible_call_usd: bound.maxPossibleCallUsd,
          actual_usd: settledRes.actual_total_usd,
          settlement_status: settledRes.status,
          stopped: settledRes.stopped,
        });
      };

      const upReq = httpRequest(
        { host: upstreamHost, port: opts.upstreamPort, method, path: rawUrl, headers },
        (upRes) => {
          const statusCode = upRes.statusCode ?? 502;
          const contentType = String(upRes.headers['content-type'] ?? '');
          const respChunks: Buffer[] = [];

          res.writeHead(statusCode, upRes.headers);
          upRes.on('data', (chunk: Buffer) => {
            respChunks.push(chunk);
            if (!res.destroyed) {
              res.write(chunk);
            }
          });
          upRes.on('end', () => {
            const rawResp = Buffer.concat(respChunks).toString('utf8');
            const parsed = (
              isGoogleRoute
                ? parseGoogleResponseUsage
                : isOpenAiResponsesRoute
                  ? parseOpenAiResponsesUsage
                  : parseAnthropicResponseUsage
            )({
              statusCode,
              contentType,
              rawBody: rawResp,
              complete: upRes.complete,
            });
            settleOnce(statusCode, parsed);
            if (!res.writableEnded) {
              res.end();
            }
          });
          upRes.on('close', () => {
            if (!settled) {
              settleOnce(statusCode, {
                kind: 'unknown_cost',
                reason: 'upstream response socket closed prematurely before confirmed usage',
              });
            }
            if (!res.writableEnded) {
              res.destroy();
            }
          });
          upRes.on('error', (err) => {
            settleOnce(statusCode, {
              kind: 'unknown_cost',
              reason: `upstream response error: ${err.message}`,
            });
            if (!res.writableEnded) {
              res.destroy();
            }
          });
        },
      );

      upReq.on('error', (err) => {
        settleOnce(502, {
          kind: 'unknown_cost',
          reason: `upstream transport error after dispatch: ${err.message}`,
        });
        if (!res.headersSent) {
          const payload = JSON.stringify({
            type: 'error',
            error: { type: 'upstream_error', code: 'HE-STAGE0-UNKNOWN-COST', message: err.message },
          });
          res.writeHead(502, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(payload)),
            connection: 'close',
          });
          res.end(payload);
        } else {
          res.destroy();
        }
      });

      req.on('aborted', () => {
        upReq.destroy();
        settleOnce(499, {
          kind: 'unknown_cost',
          reason: 'client disconnected mid-flight after upstream dispatch',
        });
      });

      upReq.end(rawBody);
    })().catch((err) => {
      if (!res.headersSent) {
        reject(req, res, 500, err instanceof Error ? err.message : String(err), 'HE-STAGE0-BRIDGE-500');
      } else {
        res.destroy();
      }
    });
  });

  // Explicitly refuse HTTP CONNECT tunneling attempts with 403.
  server.on('connect', (req, socket) => {
    audit.push({
      at: new Date().toISOString(),
      method: 'CONNECT',
      url: req.url ?? '',
      decision: 'blocked',
      status: 403,
      reason: 'CONNECT tunneling is forbidden on UDS proxy bridge',
      error_code: 'HE-STAGE0-BRIDGE-CONNECT',
    });
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, opts.socketMode ?? 0o660);
      } catch {
        // Best effort when filesystem ignores chmod.
      }
      res();
    });
  });

  return {
    socketPath,
    auditLog: () => audit,
    stop: async () => {
      const done = new Promise<void>((res) => server.close(() => res()));
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await done;
      if (existsSync(socketPath)) {
        rmSync(socketPath, { force: true });
      }
    },
  };
}

/**
 * TEST-ONLY INTERNAL HELPER for isolated HTTP route-allowlist unit tests.
 * NEVER exported from `scripts/stage0-cost-guard/index.ts` and NEVER imported,
 * accepted, or exposed by `live-launcher.ts` or `cli.ts`.
 */
export async function startUnenforcedRouteAllowlistTestRelay(
  opts: UnenforcedRouteTestRelayOptions,
): Promise<UdsProxyBridge> {
  if (opts.testOnlyIsolationAck !== 'UNENFORCED_ROUTE_ISOLATION_TEST_ONLY') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-ENFORCEMENT-REQUIRED',
      'Refused: startUnenforcedRouteAllowlistTestRelay requires explicit testOnlyIsolationAck sentinel.',
    );
  }
  const upstreamHost = opts.upstreamHost ?? '127.0.0.1';
  if (upstreamHost !== '127.0.0.1') {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      `Test-only route relay requires strict 127.0.0.1 upstreamHost (got ${upstreamHost})`,
    );
  }
  if (!Number.isInteger(opts.upstreamPort) || opts.upstreamPort < 1 || opts.upstreamPort > 65535) {
    throw new Error(`Test-only route relay upstreamPort must be 1..65535 (got ${String(opts.upstreamPort)})`);
  }
  if (!opts.allowedPaths.length) {
    throw new Error('Test-only route relay requires at least one allowedPath');
  }

  const allowedPaths = new Set(opts.allowedPaths);
  const allowedMethods = new Set((opts.allowedMethods ?? ['POST']).map((m) => m.toUpperCase()));
  const socketPath = resolve(opts.socketPath);
  mkdirSync(dirname(socketPath), { recursive: true });
  if (existsSync(socketPath)) {
    rmSync(socketPath, { force: true });
  }
  const audit: UdsBridgeAuditEntry[] = [];

  const reject = (
    req: IncomingMessage,
    res: ServerResponse,
    status: number,
    reason: string,
    errorCode = 'HE-STAGE0-BRIDGE-403',
  ) => {
    audit.push({
      at: new Date().toISOString(),
      method: req.method ?? 'UNKNOWN',
      url: req.url ?? '',
      decision: 'blocked',
      status,
      reason,
      error_code: errorCode,
    });
    const payload = JSON.stringify({
      type: 'error',
      error: { type: 'route_refused', code: errorCode, message: reason },
    });
    if (!res.headersSent) {
      res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(payload)),
        connection: 'close',
      });
    }
    res.end(payload);
  };

  const server = createHttpServer((req, res) => {
    const method = (req.method ?? '').toUpperCase();
    const rawUrl = req.url ?? '';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//') || rawUrl.includes('..') || rawUrl.includes('\\')) {
      reject(req, res, 403, `disallowed request target: ${rawUrl.slice(0, 120)}`, 'HE-STAGE0-BRIDGE-TARGET');
      return;
    }
    if (!allowedMethods.has(method)) {
      reject(req, res, 403, `method ${method} is not allowlisted on UDS proxy bridge`, 'HE-STAGE0-BRIDGE-METHOD');
      return;
    }
    const qIdx = rawUrl.indexOf('?');
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (!allowedPaths.has(pathname)) {
      reject(req, res, 403, `path ${pathname} is not allowlisted on UDS proxy bridge`, 'HE-STAGE0-BRIDGE-PATH');
      return;
    }

    const headers: Record<string, string | string[] | undefined> = { ...req.headers };
    headers.host = `${upstreamHost}:${opts.upstreamPort}`;
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    const upReq = httpRequest(
      { host: upstreamHost, port: opts.upstreamPort, method, path: rawUrl, headers },
      (upRes) => {
        const status = upRes.statusCode ?? 502;
        audit.push({
          at: new Date().toISOString(),
          method,
          url: pathname,
          decision: 'forwarded',
          status,
        });
        res.writeHead(status, upRes.headers);
        upRes.pipe(res);
      },
    );
    upReq.on('error', (err) => {
      if (!res.headersSent) {
        reject(req, res, 502, `upstream loopback proxy unreachable: ${err.message}`, 'HE-STAGE0-BRIDGE-502');
      } else {
        res.destroy();
      }
    });
    req.on('aborted', () => upReq.destroy());
    req.pipe(upReq);
  });

  server.on('connect', (req, socket) => {
    audit.push({
      at: new Date().toISOString(),
      method: 'CONNECT',
      url: req.url ?? '',
      decision: 'blocked',
      status: 403,
      reason: 'CONNECT tunneling is forbidden on UDS proxy bridge',
      error_code: 'HE-STAGE0-BRIDGE-CONNECT',
    });
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(socketPath, () => {
      try {
        chmodSync(socketPath, opts.socketMode ?? 0o660);
      } catch {
        // Best effort when filesystem ignores chmod.
      }
      res();
    });
  });

  return {
    socketPath,
    auditLog: () => audit,
    stop: async () => {
      const done = new Promise<void>((res) => server.close(() => res()));
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      await done;
      if (existsSync(socketPath)) {
        rmSync(socketPath, { force: true });
      }
    },
  };
}
