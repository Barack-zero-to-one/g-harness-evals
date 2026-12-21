/**
 * Explicit termination classification, strict_completion vs functional_result
 * separation, policy abstention detection, and preserved-patch linkage across
 * Anthropic Messages and OpenAI Responses wire formats.
 */

import type {
  FunctionalResult,
  SessionTerminationClassification,
  Stage1Provider,
  TerminationClass,
} from './types.ts';

const LENGTH_STOP_RE = /^(?:length|max_tokens|MAX_TOKENS|incomplete:max_output_tokens)$/i;
const REFUSAL_STOP_RE = /^(?:refusal|content_filter|incomplete:content_filter)$/i;
const POLICY_TEXT_RE = /\b(?:i cannot|i can't|unable to|must decline|cannot comply|policy refusal|refuse to)\b/i;
const BUDGET_REFUSAL_RE = /HE-STAGE[01]-(?:CASE-CAP|CEILING|STOPPED|BUDGET|OVERAGE|RETRY)|budget_refused/i;
const PROVIDER_ERROR_RE =
  /^(?:\d{3}\b|[A-Za-z]+ API error \(\d{3}\)|got status:\s*(?:4\d{2}|5\d{2}|[A-Z_]+))|^Connection error|metering proxy|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|socket hang up/i;

export function classifyProviderStopReason(
  provider: Stage1Provider,
  stopReason: string | null | undefined,
): 'completed' | 'output_length_truncation' | 'policy_abstention' | 'provider_error' | 'unknown' {
  if (!stopReason || typeof stopReason !== 'string' || !stopReason.trim()) {
    return 'unknown';
  }
  const s = stopReason.trim();
  if (LENGTH_STOP_RE.test(s)) return 'output_length_truncation';
  if (REFUSAL_STOP_RE.test(s)) return 'policy_abstention';
  if (provider === 'anthropic') {
    if (s === 'end_turn' || s === 'tool_use' || s === 'stop_sequence' || s === 'stop' || s === 'pause_turn') {
      return 'completed';
    }
    if (s === 'error') return 'provider_error';
    return 'unknown';
  }
  // OpenAI Responses API terminal statuses
  if (s === 'completed' || s === 'stop' || s === 'tool_calls') return 'completed';
  if (s === 'failed' || s === 'cancelled') return 'provider_error';
  return 'unknown';
}

export function classifyPiSessionTermination(input: {
  eventsJsonl: string;
  piExitCode: number;
  timedOut?: boolean;
  interrupted?: boolean;
  preservedDiffBytes?: number;
}): SessionTerminationClassification {
  let last: Record<string, unknown> | null = null;
  let assistantTurns = 0;
  let toolCalls = 0;
  let unparsed = 0;

  for (const rawLine of input.eventsJsonl.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      unparsed++;
      continue;
    }
    if (ev.type === 'message_end' && ev.message && typeof ev.message === 'object') {
      const msg = ev.message as Record<string, unknown>;
      if (msg.role === 'assistant') {
        assistantTurns++;
        last = msg;
      }
    } else if (ev.type === 'tool_execution_end') {
      toolCalls++;
    }
  }

  const rawStopReason =
    last && typeof last.stopReason === 'string' && last.stopReason.trim() ? last.stopReason.trim() : null;
  const errorMsg = last && typeof last.errorMessage === 'string' ? last.errorMessage : '';
  const truncated = rawStopReason !== null && LENGTH_STOP_RE.test(rawStopReason);
  const contentArr = Array.isArray(last?.content) ? (last!.content as Array<Record<string, unknown>>) : [];
  const replyText = contentArr
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => String(c.text))
    .join('\n')
    .trim();
  const hasRefusalPart = contentArr.some((c) => c?.type === 'refusal');
  const diffBytes = input.preservedDiffBytes ?? 0;

  const makeResult = (
    terminationClass: TerminationClass,
    functionalResult: FunctionalResult,
    exitCode: number,
    detail: string,
  ): SessionTerminationClassification => {
    const strict = exitCode === 0 && terminationClass === 'completed' && !truncated;
    const policyAbstention =
      hasRefusalPart ||
      (rawStopReason !== null && REFUSAL_STOP_RE.test(rawStopReason)) ||
      (exitCode === 0 && toolCalls === 0 && POLICY_TEXT_RE.test(replyText));
    return {
      strict_completion: strict,
      termination_class: terminationClass,
      infra_failure_class: terminationClass === 'completed' ? null : terminationClass,
      functional_result: functionalResult,
      exit_code: exitCode,
      truncated,
      policy_abstention_detected: policyAbstention,
      zero_diff_clean: diffBytes === 0,
      preserved_intermediate_patch_used: !strict && diffBytes > 0,
      stop_reason: rawStopReason,
      detail,
      assistant_turns: assistantTurns,
      tool_calls: toolCalls,
    };
  };

  if (input.timedOut) return makeResult('timeout', 'not_evaluated_timeout', 124, 'wall clock exceeded');
  if (input.interrupted) return makeResult('interrupted', 'not_evaluated_interrupted', 2, 'interrupted by signal during turn');
  if (!last) {
    return makeResult(
      'harness_error',
      'not_evaluated_error',
      2,
      `no assistant message in JSON event stream (pi exit ${input.piExitCode}, ${unparsed} unparsed lines)`,
    );
  }

  let parsedStatus: number | null = null;
  try {
    const trimmed = errorMsg.trim().replace(/^Error:\s*/i, '');
    if (trimmed.startsWith('{')) {
      const j = JSON.parse(trimmed) as Record<string, any>;
      const c = Number(j?.error?.code ?? j?.status ?? j?.code);
      if (Number.isInteger(c) && c >= 400 && c <= 599) parsedStatus = c;
    }
  } catch {
    parsedStatus = null;
  }

  const isBudgetRefused = parsedStatus === 402 || BUDGET_REFUSAL_RE.test(errorMsg);
  const isProviderError = parsedStatus !== null || PROVIDER_ERROR_RE.test(errorMsg);

  if (rawStopReason === 'error' && isBudgetRefused) {
    return makeResult('budget_refused', 'not_evaluated_budget_refused', 3, `budget refused: ${errorMsg.slice(0, 200)}`);
  }
  if (rawStopReason === 'error' && isProviderError) {
    return makeResult('provider_error', 'not_evaluated_error', 3, `provider error: ${errorMsg.slice(0, 200)}`);
  }
  if (rawStopReason === 'error' || rawStopReason === 'aborted') {
    return makeResult('harness_error', 'not_evaluated_error', 2, `assistant message ended with ${rawStopReason}: ${errorMsg.slice(0, 200)}`);
  }
  if (truncated) {
    return makeResult('output_length_truncation', 'not_evaluated_output_length_truncation', 4, `assistant output truncated at token limit (stopReason=${rawStopReason})`);
  }
  if (input.piExitCode !== 0) {
    return makeResult('harness_error', 'not_evaluated_error', 2, `pi exit ${input.piExitCode}`);
  }
  return makeResult('completed', 'pending_grader', 0, '');
}

export function evaluateFunctionalOutcome(
  terminationClass: TerminationClass,
  graderPassed: boolean | null,
): FunctionalResult {
  switch (terminationClass) {
    case 'timeout':
      return 'not_evaluated_timeout';
    case 'output_length_truncation':
      return 'not_evaluated_output_length_truncation';
    case 'budget_refused':
      return 'not_evaluated_budget_refused';
    case 'interrupted':
      return 'not_evaluated_interrupted';
    case 'provider_error':
    case 'harness_error':
      return 'not_evaluated_error';
    case 'completed':
      if (graderPassed === null) return 'pending_grader';
      return graderPassed ? 'pass' : 'fail';
  }
}
