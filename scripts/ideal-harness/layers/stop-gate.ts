/**
 * Layer 5 (--stop-gate): Clean-room turn-termination stop-gate on Pi 1.5.0's native
 * agent_before_settle boundary hook.
 *
 * Design principles (grounded in docs/harness-anatomy/muse-code.md wire architecture):
 * - Zero turn-1 system prompt bloat and zero extra tools registered on the main agent.
 * - Fires ONLY when the main agent attempts to settle (outcome === 'completed').
 * - Evaluates goal completeness AND post-edit executable verification with an evidence-quote
 *   rubric requiring observed tool output after the final edit.
 * - Supports same-model OR cross-family supervision (--stop-gate-model provider:model),
 *   configurable effort (--stop-gate-effort low|medium|high, default 'high'), and capped
 *   deduplicated reminders (default max 2 per session via <reminder-state><already-reminded>).
 * - Appends reminders strictly at the conversation tail as a custom_message <system-reminder>,
 *   keeping the entire prior conversation prefix byte-identical for prompt caching.
 * - Fails open to settlement on API/network/parse errors; never logs or exposes API keys.
 * - Registers ZERO hooks and makes ZERO calls when flags.stopGate === false.
 */

import * as http from 'node:http';
import * as https from 'node:https';
import type { ExposureRecorder } from '../exposure.ts';
import type {
  IdealHarnessConfig,
  PiExtensionLike,
  StopGateDecision,
  StopGateEffort,
  StopGateLayerConfig,
} from '../types.ts';

export interface StopGateVerdict {
  decision: StopGateDecision;
  reason: string;
  next_step: string;
}

export interface StopGateReminderRecord {
  round: number;
  next_step: string;
  reason: string;
}

export interface StopGateTarget {
  provider: 'anthropic' | 'google' | 'openai' | 'openrouter' | 'xai';
  modelId: string;
  canonical: string;
}

export interface StopGateEvalInput {
  target: StopGateTarget;
  effort: StopGateEffort;
  systemPrompt: string;
  userPrompt: string;
  round: number;
  config: StopGateLayerConfig;
  ctx?: any;
}

export type StopGateEvaluatorFn = (input: StopGateEvalInput) => Promise<StopGateVerdict>;

export interface StopGateController {
  readonly remindsIssued: number;
  readonly checksRun: number;
  readonly alreadyReminded: readonly StopGateReminderRecord[];
  evaluateBeforeSettle(event: any, ctx?: any): Promise<{ entries: any[]; continue: boolean } | undefined>;
}

export const STOP_GATE_SYSTEM_PROMPT = [
  'You are an independent turn-termination verification gate reviewing a coding agent right before it finishes.',
  'Your job is to decide whether the agent may stop now ("none") or must continue ("remind") to close a real gap.',
  '',
  'Audit EVERY explicit requirement in <original-user-request> against <execution-trace>:',
  '1. Goal completeness: every requested file, function/export, CLI interface, output schema, constraint, and edge case was addressed.',
  '2. Post-edit executable verification: every code, config, script, or service change was verified by a real tool execution AFTER the final edit or cleanup/reset.',
  '   - Cite the exact post-edit tool output proving each requirement in your reason.',
  '   - Do NOT trust claims in <proposed-final-reply> unless backed by observed post-edit tool output.',
  '   - If a cleanup, reset, or edit occurred after the last test/command, or if any tool output showed an error, mismatch, or unverified constraint, issue decision="remind".',
  '3. Strict deduplication & discipline:',
  '   - Check <reminder-state><already-reminded>: never repeat an identical reminder that was already addressed.',
  '   - Never invent new scope outside <original-user-request>.',
  '   - When decision="remind", provide one concrete, actionable next_step naming the exact unverified requirement or broken check to run/fix.',
  '   - When decision="none", set next_step to "".',
  '',
  'Always respond by calling submit_stop_gate_decision.',
].join('\n');

export const STOP_GATE_TOOL_NAME = 'submit_stop_gate_decision';

export const STOP_GATE_TOOL_DESCRIPTION =
  'Submit the stop-gate verification decision: "none" to allow finishing or "remind" with one concrete next_step.';

export const STOP_GATE_TOOL_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    decision: {
      type: 'string',
      enum: ['none', 'remind'],
      description: '"none" when all requirements have post-edit tool verification evidence; "remind" otherwise.',
    },
    reason: {
      type: 'string',
      description: 'Concise justification citing observed post-edit tool output or the exact unverified gap.',
    },
    next_step: {
      type: 'string',
      description: 'Concrete next verification or fix action when decision is "remind"; empty string when "none".',
    },
  },
  required: ['decision', 'reason', 'next_step'],
} as const;

const SUPPORTED_PROVIDERS = new Set(['anthropic', 'google', 'openai', 'openrouter', 'xai']);

export function normalizeProviderName(raw: string): StopGateTarget['provider'] | null {
  const cleaned = raw.trim().toLowerCase();
  if (cleaned === 'ideal-google' || cleaned === 'google-generative-ai' || cleaned === 'gemini') {
    return 'google';
  }
  if (SUPPORTED_PROVIDERS.has(cleaned)) {
    return cleaned as StopGateTarget['provider'];
  }
  return null;
}

export function parseStopGateModelSpec(spec: string): StopGateTarget {
  const idx = spec.indexOf(':');
  if (idx <= 0 || idx === spec.length - 1) {
    throw new Error(`Invalid --stop-gate-model ${JSON.stringify(spec)}: expected provider:model`);
  }
  const provider = normalizeProviderName(spec.slice(0, idx));
  const modelId = spec.slice(idx + 1).trim();
  if (!provider || !modelId) {
    throw new Error(`Unsupported stop-gate provider in ${JSON.stringify(spec)}`);
  }
  return { provider, modelId, canonical: `${provider}:${modelId}` };
}

/** Self-contained reasoning-model defaults for Pi container execution (no runner/ mount inside container). */
export const GEMINI_4_STOP_GATE_RECOMMENDED_MAX_TOKENS = 24_576;
export const GEMINI_4_STOP_GATE_MIN_TIMEOUT_MS = 300_000;
export const GEMINI_4_NEON_STOP_GATE_TIMEOUT_MS = 420_000;

/** Effective stop-gate HTTP timeout: raises the 300s default to 420s for Gemini 4 Neon while honoring explicit overrides. */
export function resolveEffectiveStopGateTimeoutMs(target: StopGateTarget, configuredTimeoutMs: number): number {
  const isNeon = target.provider === 'google' && /gemini-4-neon/i.test(target.modelId);
  if (isNeon && configuredTimeoutMs === 300_000) return GEMINI_4_NEON_STOP_GATE_TIMEOUT_MS;
  return configuredTimeoutMs;
}

export function resolveStopGateTarget(cfg: StopGateLayerConfig, ctx?: any): StopGateTarget | null {
  if (cfg.model && cfg.model.trim()) {
    return parseStopGateModelSpec(cfg.model.trim());
  }
  const active = ctx?.model;
  if (active && typeof active.provider === 'string' && typeof active.id === 'string') {
    const provider = normalizeProviderName(active.provider);
    if (provider && active.id.trim()) {
      return { provider, modelId: active.id.trim(), canonical: `${provider}:${active.id.trim()}` };
    }
  }
  return null;
}

function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 80) return text.slice(0, maxChars);
  const head = Math.floor(maxChars * 0.45);
  const tail = Math.max(0, maxChars - head - 32);
  return text.slice(0, head) + '\n... [truncated ' + (text.length - head - tail) + ' chars] ...\n' + text.slice(-tail);
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'toolCall' || b.type === 'tool_use') {
      const name = String(b.name ?? 'tool');
      const argsRaw = b.arguments ?? b.input ?? {};
      const argsStr = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw);
      parts.push(`[tool_call ${name}: ${truncateMiddle(argsStr, 600)}]`);
    }
  }
  return parts.join('\n');
}

export function buildStopGateUserPrompt(
  messages: readonly any[],
  alreadyReminded: readonly StopGateReminderRecord[],
  maxTranscriptChars = 36_000,
): string {
  const userPrompts: string[] = [];
  const traceLines: string[] = [];
  let proposedFinalReply = '';

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    const role = String(m.role ?? '');
    if (role === 'user') {
      const text = extractTextContent(m.content).trim();
      if (text) userPrompts.push(text);
    } else if (role === 'custom' && m.customType === 'stop-gate-reminder') {
      const text = extractTextContent(m.content).trim();
      if (text) traceLines.push(`[prior_stop_gate_reminder] ${truncateMiddle(text, 800)}`);
    } else if (role === 'assistant') {
      const blocks = Array.isArray(m.content) ? m.content : [];
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      if (typeof m.content === 'string') {
        textParts.push(m.content);
      } else {
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            textParts.push(b.text.trim());
          } else if (b.type === 'toolCall' || b.type === 'tool_use') {
            const name = String(b.name ?? 'tool');
            const argsRaw = b.arguments ?? b.input ?? {};
            const argsStr = typeof argsRaw === 'string' ? argsRaw : JSON.stringify(argsRaw);
            toolCalls.push(`${name}(${truncateMiddle(argsStr, 500)})`);
          }
        }
      }
      if (toolCalls.length > 0) {
        traceLines.push(`[step ${i} assistant tool_calls] ${toolCalls.join(' ; ')}`);
      }
      if (textParts.length > 0) {
        const joined = textParts.join('\n');
        proposedFinalReply = joined;
        if (toolCalls.length > 0) {
          traceLines.push(`[step ${i} assistant note] ${truncateMiddle(joined, 400)}`);
        }
      }
    } else if (role === 'toolResult') {
      const toolName = String(m.toolName ?? 'tool');
      const body = extractTextContent(m.content).trim();
      const errTag = m.isError ? ' ERROR' : '';
      // Preserve tail-end tool outputs more generously so post-edit verification output is visible.
      const isTail = i >= messages.length - 8;
      const limit = isTail ? 2_400 : 700;
      traceLines.push(`[step ${i} tool_result ${toolName}${errTag}]\n${truncateMiddle(body, limit)}`);
    }
  }

  const origReq = truncateMiddle(userPrompts.join('\n\n---\n\n') || '(no user prompt captured)', Math.floor(maxTranscriptChars * 0.30));
  const finalReply = truncateMiddle(proposedFinalReply || '(empty final reply)', Math.floor(maxTranscriptChars * 0.15));
  const traceBudget = Math.max(2_000, Math.floor(maxTranscriptChars * 0.50));
  let traceBody = traceLines.join('\n');
  if (traceBody.length > traceBudget) {
    // Keep the beginning (early exploration) and prioritize the ending (latest edits + verification).
    const headBudget = Math.floor(traceBudget * 0.25);
    const tailBudget = traceBudget - headBudget - 48;
    traceBody =
      traceBody.slice(0, headBudget) +
      `\n... [omitted ${traceBody.length - headBudget - tailBudget} middle trace chars] ...\n` +
      traceBody.slice(-tailBudget);
  }

  const remindedBlock =
    alreadyReminded.length === 0
      ? 'none'
      : alreadyReminded
          .map(
            (r) =>
              `- Round ${r.round}: next_step=${JSON.stringify(r.next_step)} | reason=${JSON.stringify(r.reason)}`,
          )
          .join('\n');

  return [
    '<original-user-request>',
    origReq,
    '</original-user-request>',
    '',
    '<execution-trace>',
    traceBody || '(no tool calls executed)',
    '</execution-trace>',
    '',
    '<proposed-final-reply>',
    finalReply,
    '</proposed-final-reply>',
    '',
    '<reminder-state>',
    '<already-reminded>',
    remindedBlock,
    '</already-reminded>',
    '</reminder-state>',
  ].join('\n');
}

export function buildProviderStopGateRequest(
  target: StopGateTarget,
  effort: StopGateEffort,
  systemPrompt: string,
  userPrompt: string,
  config: StopGateLayerConfig,
  apiKey: string,
  fallbackBaseUrl?: string,
): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const proxyBase = config.proxyBaseUrl?.replace(/\/+$/, '');

  if (target.provider === 'anthropic') {
    const url = proxyBase
      ? `${proxyBase}/anthropic/v1/messages`
      : fallbackBaseUrl
        ? `${fallbackBaseUrl.replace(/\/+$/, '')}/v1/messages`
        : 'https://api.anthropic.com/v1/messages';
    return {
      url,
      headers: {
        'content-type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: {
        model: target.modelId,
        max_tokens: config.maxTokens,
        thinking: { type: 'adaptive' },
        output_config: { effort },
        system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }],
        tools: [
          {
            name: STOP_GATE_TOOL_NAME,
            description: STOP_GATE_TOOL_DESCRIPTION,
            strict: true,
            input_schema: STOP_GATE_TOOL_SCHEMA,
          },
        ],
        tool_choice: { type: 'auto' },
        messages: [{ role: 'user', content: userPrompt }],
      },
    };
  }

  if (target.provider === 'google') {
    const base = proxyBase
      ? `${proxyBase}/google/v1beta`
      : fallbackBaseUrl
        ? fallbackBaseUrl.replace(/\/+$/, '')
        : 'https://generativelanguage.googleapis.com/v1beta';
    const url = `${base}/models/${encodeURIComponent(target.modelId)}:generateContent`;
    return {
      url,
      headers: {
        'content-type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: {
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
        tools: [
          {
            functionDeclarations: [
              {
                name: STOP_GATE_TOOL_NAME,
                description: STOP_GATE_TOOL_DESCRIPTION,
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    decision: { type: 'STRING', enum: ['none', 'remind'] },
                    reason: { type: 'STRING' },
                    next_step: { type: 'STRING' },
                  },
                  required: ['decision', 'reason', 'next_step'],
                },
              },
            ],
          },
        ],
        toolConfig: {
          functionCallingConfig: {
            mode: 'AUTO',
          },
        },
        generationConfig: {
          maxOutputTokens: config.maxTokens,
          thinkingConfig: { thinkingLevel: effort },
        },
      },
    };
  }

  if (target.provider === 'openai') {
    const url = proxyBase
      ? `${proxyBase}/openai/v1/responses`
      : fallbackBaseUrl
        ? `${fallbackBaseUrl.replace(/\/+$/, '')}/responses`
        : 'https://api.openai.com/v1/responses';
    return {
      url,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: {
        model: target.modelId,
        instructions: systemPrompt,
        input: userPrompt,
        reasoning: { effort },
        max_output_tokens: config.maxTokens,
        store: false,
        tools: [
          {
            type: 'function',
            name: STOP_GATE_TOOL_NAME,
            description: STOP_GATE_TOOL_DESCRIPTION,
            strict: true,
            parameters: STOP_GATE_TOOL_SCHEMA,
          },
        ],
        tool_choice: 'auto',
      },
    };
  }

  // openrouter / xai (OpenAI-compatible chat completions)
  const url = proxyBase
    ? `${proxyBase}/${target.provider}/v1/chat/completions`
    : fallbackBaseUrl
      ? `${fallbackBaseUrl.replace(/\/+$/, '')}/chat/completions`
      : target.provider === 'openrouter'
        ? 'https://openrouter.ai/api/v1/chat/completions'
        : 'https://api.x.ai/v1/chat/completions';
  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: {
      model: target.modelId,
      max_tokens: config.maxTokens,
      ...(target.provider === 'openrouter' ? { reasoning: { effort } } : { reasoning_effort: effort }),
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: STOP_GATE_TOOL_NAME,
            description: STOP_GATE_TOOL_DESCRIPTION,
            parameters: STOP_GATE_TOOL_SCHEMA,
          },
        },
      ],
      tool_choice: 'auto',
    },
  };
}

function coerceVerdict(raw: unknown): StopGateVerdict | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const dec = obj.decision === 'remind' ? 'remind' : obj.decision === 'none' ? 'none' : null;
  if (!dec) return null;
  return {
    decision: dec,
    reason: typeof obj.reason === 'string' ? obj.reason.trim() : '',
    next_step: typeof obj.next_step === 'string' ? obj.next_step.trim() : '',
  };
}

function tryParseJsonFromText(text: string): StopGateVerdict | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return coerceVerdict(JSON.parse(candidate));
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return coerceVerdict(JSON.parse(candidate.slice(start, end + 1)));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export function parseProviderStopGateResponse(
  provider: StopGateTarget['provider'],
  payload: any,
): StopGateVerdict | null {
  if (!payload || typeof payload !== 'object') return null;

  if (provider === 'anthropic') {
    const blocks = Array.isArray(payload.content) ? payload.content : [];
    for (const b of blocks) {
      if (b?.type === 'tool_use' && b?.name === STOP_GATE_TOOL_NAME) {
        const v = coerceVerdict(b.input);
        if (v) return v;
      }
    }
    const text = blocks.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n');
    return tryParseJsonFromText(text);
  }

  if (provider === 'google') {
    const parts = payload?.candidates?.[0]?.content?.parts;
    if (Array.isArray(parts)) {
      for (const p of parts) {
        if (p?.functionCall?.name === STOP_GATE_TOOL_NAME) {
          const v = coerceVerdict(p.functionCall.args);
          if (v) return v;
        }
      }
      const text = parts.filter((p: any) => typeof p?.text === 'string' && !p?.thought).map((p: any) => p.text).join('\n');
      return tryParseJsonFromText(text);
    }
    return null;
  }

  if (provider === 'openai') {
    const output = Array.isArray(payload.output) ? payload.output : [];
    for (const item of output) {
      if (item?.type === 'function_call' && item?.name === STOP_GATE_TOOL_NAME) {
        const args = typeof item.arguments === 'string' ? JSON.parse(item.arguments) : item.arguments;
        const v = coerceVerdict(args);
        if (v) return v;
      }
    }
    const text = output
      .filter((o: any) => o?.type === 'message' && Array.isArray(o.content))
      .flatMap((o: any) => o.content)
      .filter((c: any) => typeof c?.text === 'string')
      .map((c: any) => c.text)
      .join('\n');
    return tryParseJsonFromText(text);
  }

  // openrouter / xai
  const msg = payload?.choices?.[0]?.message;
  if (Array.isArray(msg?.tool_calls)) {
    for (const tc of msg.tool_calls) {
      if (tc?.function?.name === STOP_GATE_TOOL_NAME) {
        const args = typeof tc.function.arguments === 'string' ? JSON.parse(tc.function.arguments) : tc.function.arguments;
        const v = coerceVerdict(args);
        if (v) return v;
      }
    }
  }
  if (typeof msg?.content === 'string') {
    return tryParseJsonFromText(msg.content);
  }
  return null;
}

const PROVIDER_FALLBACK_ENV: Record<StopGateTarget['provider'], string> = {
  anthropic: 'ANTHROPIC_API_KEY',
  google: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  xai: 'XAI_API_KEY',
};

async function resolveApiKey(
  target: StopGateTarget,
  cfg: StopGateLayerConfig,
  ctx?: any,
  capturedProxyToken?: string | null,
): Promise<string | null> {
  const envVar = cfg.apiKeyEnvVar || 'HE_STOP_GATE_API_KEY';
  // Proxy mode: strictly fail closed on missing scoped proxy token; NEVER fall through to
  // real provider credentials (ctx.modelRegistry or PROVIDER_FALLBACK_ENV).
  if (cfg.proxyBaseUrl?.trim()) {
    if (capturedProxyToken?.trim()) return capturedProxyToken.trim();
    if (process.env[envVar]?.trim()) return process.env[envVar]!.trim();
    return null;
  }
  // Direct provider mode (no proxyBaseUrl configured):
  if (process.env[envVar]?.trim()) return process.env[envVar]!.trim();
  const activeProv = ctx?.model?.provider ? normalizeProviderName(String(ctx.model.provider)) : null;
  if (activeProv === target.provider && ctx?.modelRegistry?.getApiKey && ctx?.model) {
    try {
      const k = await ctx.modelRegistry.getApiKey(ctx.model);
      if (typeof k === 'string' && k.trim()) return k.trim();
    } catch {
      // Fall through to env lookup.
    }
  }
  const fallbackVar = PROVIDER_FALLBACK_ENV[target.provider];
  if (process.env[fallbackVar]?.trim()) return process.env[fallbackVar]!.trim();
  return null;
}

export interface StopGateHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

const STOP_GATE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * POST JSON with an explicit wall-clock deadline via node:http / node:https.
 * Avoids Node undici global fetch's hardcoded 300s headersTimeout (UND_ERR_HEADERS_TIMEOUT)
 * so long non-streaming reasoning observer calls (e.g. 420s for Gemini 4 Neon) are honored end to end.
 */
export function postJsonWithDeadline(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<StopGateHttpResponse> {
  const deadlineMs = Math.max(1, Math.floor(timeoutMs));
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported stop-gate HTTP protocol: ${parsed.protocol}`));
  }
  const payload = Buffer.from(body, 'utf8');
  const reqHeaders: Record<string, string> = { ...headers };
  const lowerKeys = new Set(Object.keys(reqHeaders).map((k) => k.toLowerCase()));
  if (!lowerKeys.has('content-length')) {
    reqHeaders['content-length'] = String(payload.byteLength);
  }
  if (!lowerKeys.has('accept-encoding')) {
    reqHeaders['accept-encoding'] = 'identity';
  }

  return new Promise<StopGateHttpResponse>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const transport = parsed.protocol === 'https:' ? https : http;
    const req = transport.request(
      parsed,
      {
        method: 'POST',
        headers: reqHeaders,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > STOP_GATE_MAX_RESPONSE_BYTES) {
            req.destroy();
            finish(() => reject(new Error(`Stop-gate HTTP response exceeded ${STOP_GATE_MAX_RESPONSE_BYTES} bytes`)));
            return;
          }
          chunks.push(buf);
        });
        res.on('end', () => {
          const status = res.statusCode ?? 0;
          const rawBuf = Buffer.concat(chunks);
          finish(() =>
            resolve({
              ok: status >= 200 && status < 300,
              status,
              json: async () => JSON.parse(rawBuf.toString('utf8')),
            }),
          );
        });
        res.on('aborted', () => {
          finish(() => reject(new Error('Stop-gate HTTP response aborted before completion')));
        });
        res.on('error', (err) => {
          finish(() => reject(err));
        });
        res.on('close', () => {
          if (!settled && !res.complete) {
            finish(() => reject(new Error('Stop-gate HTTP response closed before completion')));
          }
        });
      },
    );

    const onTimeout = () => {
      const err = new Error(`Stop-gate HTTP request timed out after ${deadlineMs} ms`);
      finish(() => reject(err));
      req.destroy(err);
    };
    const timer = setTimeout(onTimeout, deadlineMs);
    req.setTimeout(deadlineMs, onTimeout);

    req.on('error', (err) => {
      finish(() => reject(err));
    });

    req.end(payload);
  });
}

export function createDefaultHttpStopGateEvaluator(
  fetchImpl?: typeof fetch,
  capturedProxyToken?: string | null,
): StopGateEvaluatorFn {
  return async (input: StopGateEvalInput): Promise<StopGateVerdict> => {
    const apiKey = await resolveApiKey(input.target, input.config, input.ctx, capturedProxyToken);
    if (!apiKey) {
      throw new Error(`No API/proxy token available for stop-gate target ${input.target.canonical}`);
    }
    const activeProv = input.ctx?.model?.provider ? normalizeProviderName(String(input.ctx.model.provider)) : null;
    const fallbackBaseUrl =
      activeProv === input.target.provider && typeof input.ctx?.model?.baseUrl === 'string'
        ? input.ctx.model.baseUrl
        : undefined;
    const reqSpec = buildProviderStopGateRequest(
      input.target,
      input.effort,
      input.systemPrompt,
      input.userPrompt,
      input.config,
      apiKey,
      fallbackBaseUrl,
    );

    const effectiveTimeoutMs = resolveEffectiveStopGateTimeoutMs(input.target, input.config.timeoutMs);
    const deadlineMs = Math.max(5_000, effectiveTimeoutMs);
    const bodyText = JSON.stringify(reqSpec.body);

    const ac = fetchImpl !== undefined ? new AbortController() : null;
    const timer = ac ? setTimeout(() => ac.abort(), deadlineMs) : null;
    try {
      const resp: StopGateHttpResponse =
        fetchImpl !== undefined
          ? await fetchImpl(reqSpec.url, {
              method: 'POST',
              headers: reqSpec.headers,
              body: bodyText,
              signal: ac!.signal,
            })
          : await postJsonWithDeadline(reqSpec.url, reqSpec.headers, bodyText, deadlineMs);

      if (!resp.ok) {
        // R60 secret safety: NEVER persist raw upstream response text (which may echo credentials).
        // Extract only an allowlisted short alphanumeric error type/code if JSON.
        let safeCode = '';
        try {
          const parsed = (await resp.json()) as any;
          const rawCode = parsed?.error?.code ?? parsed?.error?.type ?? parsed?.error?.status ?? parsed?.code;
          if (typeof rawCode === 'string' && /^[A-Za-z0-9_.-]{1,48}$/.test(rawCode)) {
            safeCode = ` (${rawCode})`;
          }
        } catch {
          // Discard raw body without logging or persisting it.
        }
        throw new Error(`HTTP ${resp.status} from stop-gate ${input.target.canonical}${safeCode}`);
      }
      const json = await resp.json();
      const verdict = parseProviderStopGateResponse(input.target.provider, json);
      if (!verdict) {
        throw new Error(`Could not parse stop-gate decision from ${input.target.canonical}`);
      }
      return verdict;
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
}

export function formatStopGateReminderMessage(round: number, maxReminds: number, verdict: StopGateVerdict): string {
  return [
    '<system-reminder>',
    `Stop-gate verification check (round ${round}/${maxReminds}):`,
    verdict.next_step,
    ...(verdict.reason ? ['', `Reason: ${verdict.reason}`] : []),
    '',
    'Run the required verification command or fix now, and confirm with post-edit tool output before finishing.',
    '</system-reminder>',
  ].join('\n');
}

function normalizeDedupKey(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function registerStopGateLayer(
  pi: PiExtensionLike,
  config: IdealHarnessConfig,
  recorder: ExposureRecorder,
  evaluatorOverride?: StopGateEvaluatorFn,
): StopGateController | null {
  if (!config.flags.stopGate) return null;

  // In proxied mode, snapshot the scoped observer proxy token into closure memory at load time
  // and scrub it from process.env as defense-in-depth against accidental env inheritance in child tools.
  let capturedProxyToken: string | null = null;
  if (config.stopGate.proxyBaseUrl?.trim()) {
    const envVar = config.stopGate.apiKeyEnvVar || 'HE_STOP_GATE_API_KEY';
    if (process.env[envVar]?.trim()) {
      capturedProxyToken = process.env[envVar]!.trim();
      delete process.env[envVar];
    }
  }

  const evaluator = evaluatorOverride ?? createDefaultHttpStopGateEvaluator(undefined, capturedProxyToken);
  const alreadyReminded: StopGateReminderRecord[] = [];
  const seenNextSteps = new Set<string>();
  let remindsIssued = 0;
  let checksRun = 0;

  const evaluateBeforeSettle = async (event: any, ctx?: any): Promise<{ entries: any[]; continue: boolean } | undefined> => {
    if (!event) return undefined;
    if (event.outcome && event.outcome !== 'completed') {
      recorder.record('stop_gate_skipped', 'stop_gate', { reason: 'outcome_' + String(event.outcome) });
      return undefined;
    }
    if (event.continue === true) {
      recorder.record('stop_gate_skipped', 'stop_gate', { reason: 'already_continuing' });
      return undefined;
    }
    // Note: in Pi 1.5.0, event.context.canContinue is false BEFORE a handler appends a
    // custom_message entry (because the last message is the assistant turn attempting to settle).
    // Once we return a custom_message entry with continue: true, Pi rebuilds context and continues.
    if (remindsIssued >= config.stopGate.maxReminds) {
      recorder.record('stop_gate_cap_reached', 'stop_gate', {
        reminds_issued: remindsIssued,
        max_reminds: config.stopGate.maxReminds,
      });
      return undefined;
    }

    let target: StopGateTarget | null = null;
    try {
      target = resolveStopGateTarget(config.stopGate, ctx);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      checksRun += 1;
      recorder.record('stop_gate_checked', 'stop_gate', {
        round: checksRun,
        decision: 'none',
        effort: config.stopGate.effort,
        error: msg,
      });
      return undefined;
    }
    if (!target) {
      recorder.record('stop_gate_skipped', 'stop_gate', { reason: 'no_model_resolved' });
      return undefined;
    }

    const messages = Array.isArray(event.context?.contextMessages)
      ? event.context.contextMessages
      : Array.isArray(event.context?.llmMessages)
        ? event.context.llmMessages
        : [];
    const userPrompt = buildStopGateUserPrompt(messages, alreadyReminded, config.stopGate.maxTranscriptChars);
    const round = checksRun + 1;
    const t0 = performance.now();

    try {
      const verdict = await evaluator({
        target,
        effort: config.stopGate.effort,
        systemPrompt: STOP_GATE_SYSTEM_PROMPT,
        userPrompt,
        round,
        config: config.stopGate,
        ctx,
      });
      checksRun += 1;
      const latencyMs = Number((performance.now() - t0).toFixed(1));
      const dedupKey = normalizeDedupKey(verdict.next_step);
      const isDuplicate = verdict.decision === 'remind' && (!dedupKey || seenNextSteps.has(dedupKey));
      const effectiveDecision: StopGateDecision =
        verdict.decision === 'remind' && !isDuplicate ? 'remind' : 'none';

      recorder.record('stop_gate_checked', 'stop_gate', {
        round: checksRun,
        model: target.canonical,
        effort: config.stopGate.effort,
        decision: effectiveDecision,
        raw_decision: verdict.decision,
        deduplicated: isDuplicate,
        latency_ms: latencyMs,
        reason: verdict.reason.slice(0, 400),
        next_step: verdict.next_step.slice(0, 400),
      });

      if (effectiveDecision === 'remind') {
        remindsIssued += 1;
        seenNextSteps.add(dedupKey);
        alreadyReminded.push({
          round: remindsIssued,
          next_step: verdict.next_step,
          reason: verdict.reason,
        });
        recorder.record('stop_gate_reminded', 'stop_gate', {
          remind_number: remindsIssued,
          max_reminds: config.stopGate.maxReminds,
          model: target.canonical,
          effort: config.stopGate.effort,
          next_step: verdict.next_step.slice(0, 400),
          reason: verdict.reason.slice(0, 400),
        });
        const priorEntries = Array.isArray(event.entries) ? event.entries : [];
        return {
          entries: [
            ...priorEntries,
            {
              type: 'custom_message',
              customType: 'stop-gate-reminder',
              content: formatStopGateReminderMessage(remindsIssued, config.stopGate.maxReminds, verdict),
              display: true,
            },
          ],
          continue: true,
        };
      }
      return undefined;
    } catch (err) {
      checksRun += 1;
      const msg = err instanceof Error ? err.message : String(err);
      recorder.record('stop_gate_checked', 'stop_gate', {
        round: checksRun,
        model: target.canonical,
        effort: config.stopGate.effort,
        decision: 'none',
        latency_ms: Number((performance.now() - t0).toFixed(1)),
        error: msg.slice(0, 400),
      });
      return undefined;
    }
  };

  pi.on('agent_before_settle', evaluateBeforeSettle);

  return {
    get remindsIssued() {
      return remindsIssued;
    },
    get checksRun() {
      return checksRun;
    },
    get alreadyReminded() {
      return alreadyReminded;
    },
    evaluateBeforeSettle,
  };
}
