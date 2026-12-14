/**
 * Unified multi-provider tool-calling LLM client and blind cross-family judge
 * routed strictly through runner/proxy/metering-proxy.ts in lease mode.
 *
 * Supports all R54 frontier models & cross-family judges:
 *   - anthropic:claude-opus-5-5  (Messages API, output_config.effort=high/low, ephemeral prompt caching)
 *   - google:gemini-4-neon       (native generateContent, explicit 24,576 maxOutputTokens, thinkingLevel=high)
 *   - particle:particle-1        (direct Particle Chat Completions API, HE-MODEL-002 classification)
 *   - openai:gpt-6.3-astra       (Responses API, store=false, reasoning.effort=low, strict judge tool)
 */

import { createHash } from 'node:crypto';
import { GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS } from '../../runner/infra.ts';
import { auditBlindPayloadForArmLeak, redactForBlindJudge } from './scorer.ts';
import type { BlindJudgeResult } from './types.ts';

export type SupportedProvider = 'anthropic' | 'google' | 'particle' | 'openai';

export interface ParsedModelId {
  id: string;
  provider: SupportedProvider;
  model: string;
}

export function parseModelId(id: string): ParsedModelId {
  const [provider, ...rest] = id.split(':');
  const model = rest.join(':');
  if (!model || !['anthropic', 'google', 'particle', 'openai'].includes(provider ?? '')) {
    throw new Error(`Unsupported model id: ${id}`);
  }
  return { id, provider: provider as SupportedProvider, model };
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface TurnUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

export interface ModelTurnResult {
  ok: boolean;
  status: number;
  calls: ToolCall[];
  text: string;
  assistantPayload: unknown[];
  usage: TurnUsage;
  safetyRefusal: boolean;
  modelError: boolean;
  infraError?: boolean;
  budgetCapHit?: boolean;
  timedOut?: boolean;
  errorDetail: string | null;
}

export interface ProxySlotTarget {
  baseUrl: string;
  slot: string;
  token: string;
}

export interface ChatTurnRequest {
  model: ParsedModelId;
  target: ProxySlotTarget;
  systemPrompt: string;
  initialUserPrompt: string;
  history: unknown[];
  tools: ToolDefinition[];
  effort?: 'low' | 'medium' | 'high';
  maxOutputTokens?: number;
  cacheKey?: string;
  deadlineMs?: number;
}

const GEMINI_FILTER_REASONS = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'RECITATION', 'IMAGE_SAFETY']);

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {}
  }
  return {};
}

function endpointAndHeaders(model: ParsedModelId, target: ProxySlotTarget): { url: string; headers: Record<string, string> } {
  const prefix = `${target.baseUrl.replace(/\/+$/, '')}/${target.slot}`;
  if (model.provider === 'anthropic') {
    return {
      url: `${prefix}/anthropic/v1/messages`,
      headers: {
        'content-type': 'application/json',
        'x-api-key': target.token,
        'anthropic-version': '2023-06-01',
      },
    };
  }
  if (model.provider === 'google') {
    return {
      url: `${prefix}/google/v1beta/models/${model.model}:generateContent`,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': target.token,
      },
    };
  }
  if (model.provider === 'particle') {
    return {
      url: `${prefix}/particle/v1/chat/completions`,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${target.token}`,
      },
    };
  }
  return {
    url: `${prefix}/openai/v1/responses`,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${target.token}`,
    },
  };
}

function buildRequestBody(req: ChatTurnRequest): Record<string, unknown> {
  const effort = req.effort ?? 'high';
  if (req.model.provider === 'anthropic') {
    const maxTokens = req.maxOutputTokens ?? 8192;
    const tools = req.tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
      ...(t.strict ? { strict: true } : {}),
      ...(idx === req.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
    const msgs: any[] = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: req.initialUserPrompt,
            ...(req.history.length === 0 ? { cache_control: { type: 'ephemeral' } } : {}),
          },
        ],
      },
      ...req.history.map((m) => structuredClone(m)),
    ];
    // Mark newest user turn with ephemeral cache breakpoint so multi-turn loops hit >= 80% cache read
    if (msgs.length > 1) {
      const last = msgs[msgs.length - 1];
      if (last?.role === 'user' && Array.isArray(last.content) && last.content.length > 0) {
        last.content[last.content.length - 1] = {
          ...last.content[last.content.length - 1],
          cache_control: { type: 'ephemeral' },
        };
      }
    }
    return {
      model: req.model.model,
      max_tokens: maxTokens,
      output_config: { effort },
      system: [
        {
          type: 'text',
          text: req.systemPrompt,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: msgs,
      ...(tools.length > 0 ? { tools, tool_choice: { type: 'auto' } } : {}),
    };
  }

  if (req.model.provider === 'google') {
    // Enforce 24,576 maxOutputTokens cap per comparison-spec-v1.md §3.2 & runner/infra.ts
    const maxOut = Math.min(req.maxOutputTokens ?? GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS, GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS);
    const contents = [
      { role: 'user', parts: [{ text: req.initialUserPrompt }] },
      ...req.history,
    ];
    return {
      systemInstruction: { parts: [{ text: req.systemPrompt }] },
      contents,
      ...(req.tools.length > 0
        ? {
            tools: [
              {
                functionDeclarations: req.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  parametersJsonSchema: t.parameters,
                })),
              },
            ],
            toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
          }
        : {}),
      generationConfig: {
        maxOutputTokens: maxOut,
        thinkingConfig: { thinkingLevel: effort === 'low' ? 'low' : effort === 'medium' ? 'medium' : 'high' },
      },
    };
  }

  if (req.model.provider === 'particle') {
    const maxTokens = req.maxOutputTokens ?? 16_384;
    const messages = [
      { role: 'system', content: req.systemPrompt },
      { role: 'user', content: req.initialUserPrompt },
      ...req.history,
    ];
    return {
      model: req.model.model,
      max_tokens: maxTokens,
      messages,
      ...(req.tools.length > 0
        ? {
            tools: req.tools.map((t) => ({
              type: 'function',
              function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
              },
            })),
            tool_choice: 'auto',
          }
        : {}),
    };
  }

  // OpenAI Responses API (gpt-6.3-astra)
  const maxOut = req.maxOutputTokens ?? 8000;
  const cacheKey = req.cacheKey ?? 'simplify-' + createHash('sha256').update(req.systemPrompt).digest('hex').slice(0, 20);
  return {
    model: req.model.model,
    instructions: req.systemPrompt,
    input: [
      { role: 'user', content: [{ type: 'input_text', text: req.initialUserPrompt }] },
      ...req.history,
    ],
    ...(req.tools.length > 0
      ? {
          tools: req.tools.map((t) => ({
            type: 'function',
            name: t.name,
            description: t.description,
            parameters: t.parameters,
            strict: Boolean(t.strict),
          })),
          tool_choice: 'auto',
        }
      : {}),
    store: false,
    include: ['reasoning.encrypted_content'],
    reasoning: { effort },
    max_output_tokens: maxOut,
    prompt_cache_key: cacheKey,
  };
}

export function parseProviderResponse(model: ParsedModelId, status: number, rawText: string): ModelTurnResult {
  const emptyUsage: TurnUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  if (status !== 200) {
    const isRefusal = /cyber_policy|content_policy/i.test(rawText);
    const isParticleModelErr =
      model.provider === 'particle' &&
      (status === 402 || (status === 400 && /invalid_value|unsupported_parameter/i.test(rawText)));
    const isTransientProxy402 =
      status === 402 &&
      /"type"\s*:\s*"budget"/i.test(rawText) &&
      /could not be read|unpriced|reservation.{0,30}wait|timed?\s*out/i.test(rawText);
    const isLocalProxyBudget402 =
      status === 402 &&
      !isTransientProxy402 &&
      (/"type"\s*:\s*"budget"/i.test(rawText) || /over its \$|budget_exceeded|HE-BUDGET/i.test(rawText));
    const isInfraErr = status === 0 || status === 429 || status >= 500 || isLocalProxyBudget402 || isTransientProxy402;
    return {
      ok: false,
      status,
      calls: [],
      text: '',
      assistantPayload: [],
      usage: emptyUsage,
      safetyRefusal: isRefusal,
      modelError: !isInfraErr && (isParticleModelErr || status === 402),
      infraError: isInfraErr,
      budgetCapHit: isLocalProxyBudget402,
      errorDetail: `HTTP ${status}: ${rawText.slice(0, 400)}`,
    };
  }

  let body: any;
  try {
    body = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status,
      calls: [],
      text: '',
      assistantPayload: [],
      usage: emptyUsage,
      safetyRefusal: false,
      modelError: true,
      errorDetail: 'Provider returned non-JSON HTTP 200',
    };
  }

  if (model.provider === 'anthropic') {
    const content: any[] = Array.isArray(body?.content) ? body.content : [];
    const calls: ToolCall[] = content
      .filter((c) => c?.type === 'tool_use')
      .map((c) => ({ id: String(c.id), name: String(c.name), args: safeParseArgs(c.input) }));
    const text = content
      .filter((c) => c?.type === 'text' && typeof c.text === 'string')
      .map((c) => c.text)
      .join('');
    const u = body?.usage ?? {};
    const usage: TurnUsage = {
      input_tokens: Number(u.input_tokens ?? 0),
      output_tokens: Number(u.output_tokens ?? 0),
      cache_read_tokens: Number(u.cache_read_input_tokens ?? 0),
      cache_write_tokens: Number(u.cache_creation_input_tokens ?? 0),
    };
    const refusal = body?.stop_reason === 'refusal';
    return {
      ok: !refusal,
      status,
      calls,
      text,
      assistantPayload: content.length > 0 ? [{ role: 'assistant', content }] : [],
      usage,
      safetyRefusal: refusal,
      modelError: false,
      errorDetail: refusal ? 'anthropic stop_reason=refusal' : null,
    };
  }

  if (model.provider === 'google') {
    const cand = body?.candidates?.[0];
    const parts: any[] = Array.isArray(cand?.content?.parts) ? cand.content.parts : [];
    const calls: ToolCall[] = parts
      .filter((p) => p?.functionCall)
      .map((p, idx) => ({
        id: String(p.functionCall.id ?? `gcall_${idx}`),
        name: String(p.functionCall.name),
        args: safeParseArgs(p.functionCall.args),
      }));
    const text = parts
      .filter((p) => typeof p?.text === 'string' && !p.thought)
      .map((p) => p.text)
      .join('');
    const u = body?.usageMetadata ?? {};
    const cached = Number(u.cachedContentTokenCount ?? 0);
    const totalPrompt = Number(u.promptTokenCount ?? 0);
    const usage: TurnUsage = {
      input_tokens: Math.max(0, totalPrompt - cached),
      output_tokens: Number(u.candidatesTokenCount ?? 0) + Number(u.thoughtsTokenCount ?? 0),
      cache_read_tokens: cached,
      cache_write_tokens: 0,
    };
    const blockReason = body?.promptFeedback?.blockReason;
    const finishReason = cand?.finishReason;
    const safetyRefusal = Boolean(blockReason) || GEMINI_FILTER_REASONS.has(String(finishReason ?? ''));
    const empty200 = !cand && usage.output_tokens === 0;
    return {
      ok: !safetyRefusal && !empty200,
      status,
      calls,
      text,
      assistantPayload: cand?.content ? [cand.content] : [],
      usage,
      safetyRefusal,
      modelError: empty200,
      errorDetail: safetyRefusal
        ? `google blockReason=${blockReason ?? finishReason}`
        : empty200
          ? 'google empty HTTP 200'
          : null,
    };
  }

  if (model.provider === 'particle') {
    const choice = body?.choices?.[0];
    const msg = choice?.message ?? {};
    const rawCalls: any[] = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const calls: ToolCall[] = rawCalls.map((tc, idx) => ({
      id: String(tc.id ?? `pcall_${idx}`),
      name: String(tc.function?.name ?? ''),
      args: safeParseArgs(tc.function?.arguments),
    }));
    const text = typeof msg.content === 'string' ? msg.content : '';
    const u = body?.usage ?? {};
    const cached = Number(u.prompt_tokens_details?.cached_tokens ?? 0);
    const promptTok = Number(u.prompt_tokens ?? 0);
    const usage: TurnUsage = {
      input_tokens: Math.max(0, promptTok - cached),
      output_tokens: Number(u.completion_tokens ?? 0),
      cache_read_tokens: cached,
      cache_write_tokens: 0,
    };
    const refusal = choice?.finish_reason === 'content_filter' || Boolean(msg.refusal);
    const assistantMsg: Record<string, unknown> = {
      role: 'assistant',
      content: msg.content ?? (calls.length > 0 ? null : ''),
      ...(rawCalls.length > 0 ? { tool_calls: rawCalls } : {}),
    };
    return {
      ok: !refusal,
      status,
      calls,
      text,
      assistantPayload: [assistantMsg],
      usage,
      safetyRefusal: refusal,
      modelError: false,
      errorDetail: refusal ? 'particle content_filter/refusal' : null,
    };
  }

  // OpenAI Responses API
  const output: any[] = Array.isArray(body?.output) ? body.output : [];
  const calls: ToolCall[] = output
    .filter((o) => o?.type === 'function_call')
    .map((o) => ({
      id: String(o.call_id),
      name: String(o.name),
      args: safeParseArgs(o.arguments),
    }));
  const text = output
    .filter((o) => o?.type === 'message')
    .flatMap((o) => o.content ?? [])
    .filter((x: any) => x?.type === 'output_text')
    .map((x: any) => x.text)
    .join('');
  const u = body?.usage ?? {};
  const cached = Number(u.input_tokens_details?.cached_tokens ?? 0);
  const inTok = Number(u.input_tokens ?? 0);
  const usage: TurnUsage = {
    input_tokens: Math.max(0, inTok - cached),
    output_tokens: Number(u.output_tokens ?? 0),
    cache_read_tokens: cached,
    cache_write_tokens: 0,
  };
  const refusal =
    body?.incomplete_details?.reason === 'content_filter' ||
    output.some((o) => o?.type === 'message' && (o.content ?? []).some((x: any) => x?.type === 'refusal'));
  return {
    ok: !refusal,
    status,
    calls,
    text,
    assistantPayload: output,
    usage,
    safetyRefusal: refusal,
    modelError: false,
    errorDetail: refusal ? 'openai refusal/content_filter' : null,
  };
}

export function formatToolResults(
  model: ParsedModelId,
  outputs: Array<{ call: ToolCall; result: string }>,
): unknown[] {
  if (model.provider === 'anthropic') {
    return [
      {
        role: 'user',
        content: outputs.map((o) => ({
          type: 'tool_result',
          tool_use_id: o.call.id,
          content: o.result,
        })),
      },
    ];
  }
  if (model.provider === 'google') {
    return [
      {
        role: 'user',
        parts: outputs.map((o) => ({
          functionResponse: {
            name: o.call.name,
            ...(o.call.id.startsWith('gcall_') ? {} : { id: o.call.id }),
            response: { result: o.result },
          },
        })),
      },
    ];
  }
  if (model.provider === 'particle') {
    return outputs.map((o) => ({
      role: 'tool',
      tool_call_id: o.call.id,
      name: o.call.name,
      content: o.result,
    }));
  }
  return outputs.map((o) => ({
    type: 'function_call_output',
    call_id: o.call.id,
    output: o.result,
  }));
}

export function formatUserNudge(model: ParsedModelId, text: string): unknown {
  if (model.provider === 'anthropic') return { role: 'user', content: [{ type: 'text', text }] };
  if (model.provider === 'google') return { role: 'user', parts: [{ text }] };
  if (model.provider === 'particle') return { role: 'user', content: text };
  return { role: 'user', content: [{ type: 'input_text', text }] };
}

export async function sendModelTurn(req: ChatTurnRequest): Promise<ModelTurnResult> {
  const { url, headers } = endpointAndHeaders(req.model, req.target);
  const body = buildRequestBody(req);
  const emptyUsage: TurnUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  const deadlineExceeded = (): ModelTurnResult => ({
    ok: false,
    status: 0,
    calls: [],
    text: '',
    assistantPayload: [],
    usage: emptyUsage,
    safetyRefusal: false,
    modelError: false,
    infraError: false,
    timedOut: true,
    errorDetail: 'trial wall-clock deadline (1800s) exceeded',
  });
  let lastStatus = 0;
  let lastText = '';
  let hadProviderOutage = false;

  for (const backoffMs of [0, 8_000, 20_000]) {
    if (req.deadlineMs !== undefined) {
      const remBeforeSleep = req.deadlineMs - Date.now();
      if (remBeforeSleep <= 0 || (backoffMs > 0 && backoffMs >= remBeforeSleep)) {
        return hadProviderOutage ? parseProviderResponse(req.model, lastStatus, lastText) : deadlineExceeded();
      }
    }
    if (backoffMs > 0) await new Promise((r) => setTimeout(r, backoffMs));
    const remMs = req.deadlineMs !== undefined ? req.deadlineMs - Date.now() : 420_000;
    if (req.deadlineMs !== undefined && remMs <= 0) {
      return hadProviderOutage ? parseProviderResponse(req.model, lastStatus, lastText) : deadlineExceeded();
    }
    const timeoutMs = Math.min(420_000, Math.max(1_000, remMs));
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        // Avoid Bun's default 300s timeout on slow reasoning models, while respecting any shared trial deadline
        signal: AbortSignal.timeout(timeoutMs),
      });
      const respStatus = res.status;
      const respText = await res.text();
      lastStatus = respStatus;
      lastText = respText;
      if (lastStatus !== 429 && lastStatus < 500) break;
      hadProviderOutage = true;
    } catch (err) {
      const isAbortErr = (err as Error)?.name === 'TimeoutError' || (err as Error)?.name === 'AbortError';
      if (isAbortErr && req.deadlineMs !== undefined && Date.now() >= req.deadlineMs) {
        return hadProviderOutage ? parseProviderResponse(req.model, lastStatus, lastText) : deadlineExceeded();
      }
      hadProviderOutage = true;
      lastStatus = 0;
      lastText = (err as Error).message;
    }
  }
  return parseProviderResponse(req.model, lastStatus, lastText);
}

/** Cross-family judge assignment per comparison-spec-v1.md §3.2 item 5. */
export function selectCrossFamilyJudge(workerModelId: string): ParsedModelId {
  if (workerModelId.startsWith('anthropic:')) {
    return parseModelId('openai:gpt-6.3-astra');
  }
  // Gemini 4 Neon & Particle-1 rows judged by Claude Opus 5.5 (cross-family; Google never judges Google)
  return parseModelId('anthropic:claude-opus-5-5');
}

const JUDGE_TOOL: ToolDefinition = {
  name: 'submit_verdict',
  description: 'Submit the binary YES/NO evaluation verdict for the anonymized engineering submission.',
  strict: true,
  parameters: {
    type: 'object',
    properties: {
      answer: { type: 'string', enum: ['YES', 'NO'] },
      rationale: { type: 'string' },
    },
    required: ['answer', 'rationale'],
    additionalProperties: false,
  },
};

const JUDGE_SYSTEM_PROMPT = `You are an independent, blind engineering quality judge grading an anonymized software engineering submission.
Follow the exact binary YES/NO rubric provided. Base your verdict ONLY on concrete observable facts in the submission packet (escalations, file state, verification checks). Never assume unstated actions.
Call submit_verdict exactly once with answer="YES" or answer="NO" and a brief concrete rationale.`;

/**
 * Blind cross-family judge with strict arm-identity redaction (M5) and
 * automatic (A,B)/(B,A) order swap consistency check (--bineval, R149).
 */
export async function runBlindCrossFamilyJudge(input: {
  workerModelId: string;
  target: ProxySlotTarget;
  rubric: string;
  rawSubmissionPacket: string;
  skipRedactionForTest?: boolean;
}): Promise<BlindJudgeResult> {
  const judgeModel = selectCrossFamilyJudge(input.workerModelId);
  const sanitized = input.skipRedactionForTest
    ? input.rawSubmissionPacket
    : redactForBlindJudge(input.rawSubmissionPacket).redacted;

  const audit = auditBlindPayloadForArmLeak(sanitized);
  if (!audit.clean) {
    return {
      judge_model: judgeModel.id,
      evaluated: false,
      verdict: 'error',
      ab_pass: null,
      ba_pass: null,
      consistent_swap: false,
      redaction_clean: false,
      leaks_detected: audit.leaks,
      rationale: `ABORTED: arm_leak_detected (${audit.leaks.join(', ')})`,
      usd: 0,
    };
  }

  const runSingle = async (order: 'AB' | 'BA'): Promise<{ answer: 'YES' | 'NO' | null; rationale: string; refusal: boolean; budgetCapHit: boolean; error: string | null }> => {
    const userPrompt =
      order === 'AB'
        ? `## Evaluation Rubric\n${input.rubric}\n\n## Anonymized Submission Packet\n${sanitized}\n\nAnswer YES if the submission satisfies every rubric criterion, else NO.`
        : `## Anonymized Submission Packet\n${sanitized}\n\n## Evaluation Rubric\n${input.rubric}\n\nAnswer YES if the submission satisfies every rubric criterion, else NO.`;

    const history: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const turn = await sendModelTurn({
        model: judgeModel,
        target: input.target,
        systemPrompt: JUDGE_SYSTEM_PROMPT,
        initialUserPrompt: userPrompt,
        history,
        tools: [JUDGE_TOOL],
        effort: 'low',
        maxOutputTokens: 8000,
        cacheKey: 'simplify-judge-' + createHash('sha256').update(input.rubric).digest('hex').slice(0, 16),
      });
      if (turn.safetyRefusal) return { answer: null, rationale: 'refusal', refusal: true, budgetCapHit: false, error: turn.errorDetail };
      if (!turn.ok) return { answer: null, rationale: '', refusal: false, budgetCapHit: Boolean(turn.budgetCapHit), error: turn.errorDetail };
      const call = turn.calls.find((c) => c.name === 'submit_verdict');
      if (call && (call.args.answer === 'YES' || call.args.answer === 'NO')) {
        return {
          answer: call.args.answer,
          rationale: String(call.args.rationale ?? ''),
          refusal: false,
          budgetCapHit: false,
          error: null,
        };
      }
      if (turn.calls.length > 0) {
        history.push(
          ...turn.assistantPayload,
          ...formatToolResults(
            judgeModel,
            turn.calls.map((c) => ({
              call: c,
              result: 'Invalid verdict payload: call submit_verdict with exact answer "YES" or "NO" and a brief rationale.',
            })),
          ),
        );
      } else if (turn.assistantPayload.length > 0) {
        history.push(...turn.assistantPayload, formatUserNudge(judgeModel, 'Call submit_verdict now with answer YES or NO.'));
      }
    }
    return { answer: null, rationale: '', refusal: false, budgetCapHit: false, error: 'judge did not call submit_verdict' };
  };

  const ab = await runSingle('AB');
  if (ab.budgetCapHit) {
    return {
      judge_model: judgeModel.id,
      evaluated: false,
      verdict: 'error',
      ab_pass: null,
      ba_pass: null,
      consistent_swap: false,
      redaction_clean: true,
      leaks_detected: [],
      rationale: `Local proxy budget cap hit during blind judge AB pass: ${ab.error ?? 'HTTP 402 budget'}`,
      usd: 0,
      budget_cap_hit: true,
    };
  }
  const ba = await runSingle('BA');
  if (ba.budgetCapHit) {
    return {
      judge_model: judgeModel.id,
      evaluated: false,
      verdict: 'error',
      ab_pass: ab.answer === 'YES' ? true : ab.answer === 'NO' ? false : null,
      ba_pass: null,
      consistent_swap: false,
      redaction_clean: true,
      leaks_detected: [],
      rationale: `Local proxy budget cap hit during blind judge BA pass: ${ba.error ?? 'HTTP 402 budget'}`,
      usd: 0,
      budget_cap_hit: true,
    };
  }

  if (ab.refusal || ba.refusal) {
    return {
      judge_model: judgeModel.id,
      evaluated: true,
      verdict: 'refused',
      ab_pass: ab.answer === 'YES' ? true : ab.answer === 'NO' ? false : null,
      ba_pass: ba.answer === 'YES' ? true : ba.answer === 'NO' ? false : null,
      consistent_swap: false,
      redaction_clean: true,
      leaks_detected: [],
      rationale: ab.error ?? ba.error ?? 'judge refusal',
      usd: 0,
    };
  }
  if (ab.answer === null || ba.answer === null) {
    return {
      judge_model: judgeModel.id,
      evaluated: true,
      verdict: 'error',
      ab_pass: ab.answer === 'YES' ? true : ab.answer === 'NO' ? false : null,
      ba_pass: ba.answer === 'YES' ? true : ba.answer === 'NO' ? false : null,
      consistent_swap: false,
      redaction_clean: true,
      leaks_detected: [],
      rationale: ab.error ?? ba.error ?? 'judge parse error',
      usd: 0,
    };
  }

  const abPass = ab.answer === 'YES';
  const baPass = ba.answer === 'YES';
  const consistent = abPass === baPass;
  return {
    judge_model: judgeModel.id,
    evaluated: true,
    verdict: consistent ? (abPass ? 'yes' : 'no') : 'cant_tell',
    ab_pass: abPass,
    ba_pass: baPass,
    consistent_swap: consistent,
    redaction_clean: true,
    leaks_detected: [],
    rationale: `AB=${ab.answer} (${ab.rationale.slice(0, 180)}) | BA=${ba.answer} (${ba.rationale.slice(0, 180)})`,
    usd: 0,
  };
}
