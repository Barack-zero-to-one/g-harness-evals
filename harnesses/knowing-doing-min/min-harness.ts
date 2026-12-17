#!/usr/bin/env bun
// Knowing-Doing Minimal Baseline Harness (7 models across 5 provider wires).
// Dedicated isolated minimal loop (zero edits to frozen harnesses/harness-zero/).
// Supports:
//   - anthropic  (POST <base>/v1/messages, x-api-key, ephemeral prompt-cache breakpoints,
//                 adaptive thinking + output_config.effort, preserves thinking blocks)
//   - openai     (POST <base>/v1/responses, Authorization Bearer, store:false, reasoning.effort,
//                 prompt_cache_key, preserves encrypted reasoning items)
//   - google     (POST <base>/v1beta/models/<model>:generateContent, x-goog-api-key header ONLY,
//                 thinkingConfig.thinkingLevel, preserves thoughtSignature across tool replay,
//                 defaults maxOutputTokens=24576 for Gemini 4 models)
//   - xai        (POST <base>/v1/responses, Authorization Bearer, store:false, reasoning.effort,
//                 prompt_cache_key, preserves encrypted reasoning items)
//   - openrouter (POST <base>/v1/chat/completions, Authorization Bearer, reasoning.effort,
//                 provider.allow_fallbacks=false)
//
// Zero external npm dependencies (Bun + node: built-ins only).

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type MinProvider = 'anthropic' | 'openai' | 'google' | 'xai' | 'openrouter';
export type MinEffort = 'low' | 'medium' | 'high';
export const DEFAULT_MIN_EFFORT: MinEffort = 'medium';

export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface MinimalLoopOptions {
  provider: MinProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
  mcpUrl: string;
  mcpToken: string;
  systemPrompt: string;
  userPrompt: string;
  maxSteps?: number;
  maxOutputTokens?: number;
  effort?: MinEffort;
  timeoutMs?: number;
  openRouterOnlyProvider?: string;
  openRouterMaxPrice?: { prompt: number; completion: number };
  fetchImpl?: typeof fetch;
}

export interface MinimalLoopResult {
  ok: boolean;
  exitCode: 0 | 2 | 3 | 124;
  finalText: string;
  steps: number;
  exhaustedSteps?: boolean;
  toolCalls: Array<{ name: string; args: Record<string, unknown>; ok: boolean }>;
  observedModelIds: string[];
  errorCode?: string;
  errorMessage?: string;
}

export const GEMINI_4_DEFAULT_MAX_OUTPUT_TOKENS = 24_576;
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

/**
 * Redacts all known provider key patterns (including Google AIza and xAI xai-) plus
 * header credentials, query key params, and any live runtime secret values.
 */
export function redactSecrets(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED_GOOGLE_KEY]')
    .replace(/\bxai-[0-9A-Za-z_-]{10,}\b/g, '[REDACTED_XAI_KEY]')
    .replace(/\bsk-ant-[0-9A-Za-z_-]{10,}\b/g, '[REDACTED_ANTHROPIC_KEY]')
    .replace(/\bsk-(?:proj|svcacct|admin|or-v[0-9]+)-[0-9A-Za-z_-]{10,}\b/g, '[REDACTED_KEY]')
    .replace(/\bsk-[0-9A-Za-z_-]{16,}\b/g, '[REDACTED_KEY]')
    .replace(/\btrial-token:[^\s"',}]+/gi, '[REDACTED_TRIAL_TOKEN]')
    .replace(/(authorization\s*[:=]\s*Bearer\s+)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._:/+~=-]{8,}/gi, '$1[REDACTED]')
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/(x-api-key\s*[:=]\s*)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  return out;
}

function redactSnippet(text: string, secrets: readonly string[], maxLen = 400): string {
  return redactSecrets(text, secrets).slice(0, maxLen);
}

export function detectProviderFromBaseUrl(baseUrl: string): MinProvider {
  const seg = baseUrl.replace(/\/+$/, '').split('/').pop()?.toLowerCase();
  if (seg === 'anthropic' || seg === 'openai' || seg === 'google' || seg === 'xai' || seg === 'openrouter') {
    return seg;
  }
  throw new Error(`HE-KD-HARNESS-001 unsupported HE_MODEL_BASE_URL provider segment: ${JSON.stringify(baseUrl)}`);
}

function parseToolArguments(raw: unknown): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, args: {} };
  }
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return { ok: true, args: {} };
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, error: `invalid JSON tool arguments: ${(err as Error).message}` };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'tool arguments must decode to a JSON object' };
  }
  return { ok: true, args: parsed as Record<string, unknown> };
}

export function resolveMaxOutputTokens(provider: MinProvider, model: string, explicit?: number): number {
  if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0) return explicit;
  if (provider === 'google' && /gemini-4-/i.test(model)) {
    return GEMINI_4_DEFAULT_MAX_OUTPUT_TOKENS;
  }
  return DEFAULT_MAX_OUTPUT_TOKENS;
}

export class McpHttpClient {
  private reqId = 0;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly deadlineMs: number = Infinity,
  ) {}

  private async rpc(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.reqId += 1;
    const remaining = this.deadlineMs - Date.now();
    if (remaining <= 0) {
      throw new Error(`MCP ${method} timed out before request`);
    }
    const controller = new AbortController();
    const timer = Number.isFinite(remaining) ? setTimeout(() => controller.abort(), remaining) : null;
    let res: Response;
    try {
      res = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.reqId,
          method,
          ...(params ? { params } : {}),
        }),
        signal: controller.signal,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) {
      throw new Error(`MCP ${method} failed with HTTP ${res.status}`);
    }
    const text = await res.text();
    const body = parseMcpPayload(text);
    if (body.error) {
      const err = body.error as { code?: number; message?: string };
      throw new Error(`MCP ${method} RPC error ${err.code ?? 'unknown'}: ${err.message ?? 'error'}`);
    }
    return (body.result ?? {}) as Record<string, unknown>;
  }

  async initialize(): Promise<void> {
    await this.rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'knowing-doing-min', version: '1.0.0' },
    });
  }

  async listTools(): Promise<McpToolDef[]> {
    const res = await this.rpc('tools/list');
    const list = Array.isArray(res.tools) ? res.tools : [];
    return list as McpToolDef[];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.rpc('tools/call', { name, arguments: args });
    const content = Array.isArray(res.content) ? res.content : [];
    const texts = content
      .filter((c): c is { type: string; text?: string } => Boolean(c && typeof c === 'object'))
      .map((c) => (typeof c.text === 'string' ? c.text : JSON.stringify(c)));
    return texts.join('\n');
  }
}

function parseMcpPayload(text: string): Record<string, unknown> {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLines = trimmed
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  if (dataLines.length > 0) {
    return JSON.parse(dataLines[dataLines.length - 1]!) as Record<string, unknown>;
  }
  throw new Error('Unparseable MCP response payload');
}

const CREDIT_WORDS = /credit|balance|quota|billing|spending[ _-]?limit|insufficient_quota|payment|exhausted|monthly limit/i;
const CREDIT_429_WORDS = /credit|billing|spending[ _-]?limit|insufficient_quota|payment|monthly limit/i;
const PLAN_AND_BILLING_RE = /check your plan and billing details/gi;

function isCreditRefusal(status: number, text: string): boolean {
  if (status === 402) return true;
  if (status === 429) return CREDIT_429_WORDS.test(text.replace(PLAN_AND_BILLING_RE, ''));
  return (status === 400 || status === 401 || status === 403) && CREDIT_WORDS.test(text);
}

function classifyHttpStatus(status: number, text = ''): { exitCode: 2 | 3; errorCode: string } {
  if (status === 401 || status === 402 || status === 403 || isCreditRefusal(status, text)) {
    return { exitCode: 3, errorCode: 'HE-KD-PROVIDER-002' };
  }
  if (status === 400 || status === 422) {
    return { exitCode: 2, errorCode: 'HE-KD-HARNESS-004' };
  }
  return { exitCode: 3, errorCode: 'HE-KD-PROVIDER-001' };
}

const ENVELOPE_AUTH_ERROR_NAMES = new Set([
  'authentication_error',
  'permission_error',
  'invalid_api_key',
  'unauthenticated',
  'permission_denied',
]);

function parseHttpStatusField(value: unknown): number | null {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) {
    const n = Number(value.trim());
    if (n >= 100 && n <= 599) return n;
  }
  return null;
}

function classifyEnvelopeError(errObj: unknown, rawText: string): string {
  const rec = errObj && typeof errObj === 'object' ? (errObj as Record<string, unknown>) : null;
  if (rec) {
    for (const field of [rec.type, rec.code, rec.status]) {
      if (typeof field === 'string' && ENVELOPE_AUTH_ERROR_NAMES.has(field.trim().toLowerCase())) {
        return 'HE-KD-PROVIDER-002';
      }
    }
  }
  const embedded = parseHttpStatusField(rec?.code) ?? parseHttpStatusField(rec?.status);
  if (embedded !== null) {
    if (embedded === 401 || embedded === 402 || embedded === 403 || isCreditRefusal(embedded, rawText)) {
      return 'HE-KD-PROVIDER-002';
    }
    return 'HE-KD-PROVIDER-001';
  }
  if (isCreditRefusal(400, rawText)) return 'HE-KD-PROVIDER-002';
  return 'HE-KD-PROVIDER-001';
}

function safeParseProviderJson(text: string): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Provider returned non-object JSON payload' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, error: `Malformed JSON in provider 2xx response: ${(err as Error).message}` };
  }
}

export function cleanSchemaForGoogle(schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!schema) return undefined;
  const base = JSON.parse(JSON.stringify(schema)) as Record<string, unknown>;
  const walk = (node: unknown): unknown => {
    if (!node || typeof node !== 'object') return node;
    if (Array.isArray(node)) return node.map(walk);
    const obj = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === '$schema' || k === 'additionalProperties') continue;
      if (k === 'type' && Array.isArray(v)) {
        const nonNull = v.filter((t) => t !== 'null');
        const hasNull = nonNull.length < v.length;
        if (nonNull.length >= 1) {
          out.type = nonNull[0];
          if (hasNull) out.nullable = true;
          continue;
        }
      }
      if (k === 'anyOf' && Array.isArray(v)) {
        // Collapse nullable anyOf: [{ type: "string" }, { type: "null" }]
        const nonNull = v.filter((item) => !(item && typeof item === 'object' && (item as Record<string, unknown>).type === 'null'));
        const hasNull = nonNull.length < v.length;
        if (nonNull.length === 1 && nonNull[0] && typeof nonNull[0] === 'object') {
          Object.assign(out, walk(nonNull[0]) as Record<string, unknown>);
          if (hasNull) out.nullable = true;
          continue;
        }
      }
      out[k] = walk(v);
    }
    return out;
  };
  const cleaned = walk(base) as Record<string, unknown>;
  // Google v1beta rejects OBJECT schemas with empty properties: {} — omit parameters on zero-arg tools.
  const props = cleaned.properties;
  if (
    cleaned.type === 'object' &&
    (!props || (typeof props === 'object' && !Array.isArray(props) && Object.keys(props as Record<string, unknown>).length === 0))
  ) {
    return undefined;
  }
  return cleaned;
}

/**
 * Runs a bounded multi-turn tool-calling episode against an MCP server using the
 * native provider wire protocol for the configured model.
 */
export async function runMinimalAgentLoop(opts: MinimalLoopOptions): Promise<MinimalLoopResult> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const maxSteps = opts.maxSteps ?? 32;
  const maxOutputTokens = resolveMaxOutputTokens(opts.provider, opts.model, opts.maxOutputTokens);
  const baseUrl = opts.baseUrl.replace(/\/+$/, '');
  const secrets = [opts.apiKey, opts.mcpToken];
  const toolCalls: Array<{ name: string; args: Record<string, unknown>; ok: boolean }> = [];
  const observedModelIds = new Set<string>();

  const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity;
  const mcp = new McpHttpClient(opts.mcpUrl, opts.mcpToken, fetchImpl, deadline);
  let tools: McpToolDef[];
  try {
    await mcp.initialize();
    tools = await mcp.listTools();
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      finalText: '',
      steps: 0,
      toolCalls,
      observedModelIds: [],
      errorCode: 'HE-KD-MCP-001',
      errorMessage: redactSecrets((err as Error).message, secrets),
    };
  }

  const postJson = async (url: string, headers: Record<string, string>, body: unknown) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { timeout: true as const };
    }
    const controller = new AbortController();
    const timer = Number.isFinite(remaining) ? setTimeout(() => controller.abort(), remaining) : null;
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await res.text();
      return { timeout: false as const, status: res.status, text };
    } catch (err) {
      if ((err as Error).name === 'AbortError') return { timeout: true as const };
      if ((err as Error).name === 'BudgetExceededError') throw err;
      return { timeout: false as const, status: 503, text: redactSecrets((err as Error).message, secrets) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const effort: MinEffort = opts.effort ?? DEFAULT_MIN_EFFORT;
  const promptCacheKey =
    'kd-min-' + createHash('sha256').update(`${opts.provider}:${opts.model}\n${opts.systemPrompt}`).digest('hex').slice(0, 16);
  let steps = 0;

  // ---- Provider 1: Anthropic Messages (ephemeral cache breakpoints + adaptive medium effort) ----
  if (opts.provider === 'anthropic') {
    const messages: Array<Record<string, unknown>> = [{ role: 'user', content: opts.userPrompt }];
    const apiTools = tools.map((t, idx) => ({
      name: t.name,
      description: t.description ?? t.name,
      input_schema: t.inputSchema ?? { type: 'object', properties: {} },
      ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
    const systemBlocks = [
      {
        type: 'text',
        text: opts.systemPrompt,
        cache_control: { type: 'ephemeral' },
      },
    ];

    // Place one rolling ephemeral breakpoint on the last block of the most recent user message
    // (total <= 3 breakpoints: system + last tool + newest user turn, within Anthropic's 4-breakpoint cap).
    const withRollingCacheBreakpoint = (history: ReadonlyArray<Record<string, unknown>>): Array<Record<string, unknown>> => {
      let lastUserIdx = -1;
      for (let i = history.length - 1; i >= 0; i -= 1) {
        if (history[i]?.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      return history.map((msg, idx) => {
        if (idx !== lastUserIdx) return msg;
        if (typeof msg.content === 'string') {
          return {
            ...msg,
            content: [{ type: 'text', text: msg.content, cache_control: { type: 'ephemeral' } }],
          };
        }
        if (Array.isArray(msg.content) && msg.content.length > 0) {
          const blocks = msg.content.map((b, bIdx) =>
            bIdx === (msg.content as unknown[]).length - 1 && b && typeof b === 'object'
              ? { ...(b as Record<string, unknown>), cache_control: { type: 'ephemeral' } }
              : b,
          );
          return { ...msg, content: blocks };
        }
        return msg;
      });
    };

    while (steps < maxSteps) {
      steps += 1;
      const resp = await postJson(
        `${baseUrl}/v1/messages`,
        { 'x-api-key': opts.apiKey, 'anthropic-version': '2023-06-01' },
        {
          model: opts.model,
          system: systemBlocks,
          max_tokens: maxOutputTokens,
          thinking: { type: 'adaptive' },
          output_config: { effort },
          messages: withRollingCacheBreakpoint(messages),
          ...(apiTools.length > 0 ? { tools: apiTools } : {}),
        },
      );
      if (resp.timeout) {
        return { ok: false, exitCode: 124, finalText: '', steps, toolCalls, observedModelIds: [...observedModelIds], errorCode: 'HE-KD-TIMEOUT' };
      }
      if (resp.status < 200 || resp.status >= 300) {
        const cls = classifyHttpStatus(resp.status, resp.text);
        return {
          ok: false,
          exitCode: cls.exitCode,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: cls.errorCode,
          errorMessage: redactSecrets(`HTTP ${resp.status}: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      const parsed = safeParseProviderJson(resp.text);
      if (!parsed.ok) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(parsed.error, secrets),
        };
      }
      const data = parsed.data as {
        type?: string;
        error?: unknown;
        model?: string;
        stop_reason?: string;
        content?: Array<Record<string, unknown>>;
      };
      if (data.type === 'error' || data.error || !Array.isArray(data.content)) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: data.error ? classifyEnvelopeError(data.error, resp.text) : 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(`Anthropic 2xx error envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      if (data.model) observedModelIds.add(data.model);
      const blocks = data.content;
      messages.push({ role: 'assistant', content: blocks });
      const uses = blocks.filter((b) => b.type === 'tool_use');
      if (uses.length === 0) {
        const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n');
        if (data.stop_reason === 'refusal' || (data.stop_reason === 'max_tokens' && text.trim().length === 0)) {
          return {
            ok: false,
            exitCode: 3,
            finalText: '',
            steps,
            toolCalls,
            observedModelIds: [...observedModelIds],
            errorCode: 'HE-KD-PROVIDER-001',
            errorMessage: redactSecrets(`Anthropic ${data.stop_reason} envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
          };
        }
        return { ok: true, exitCode: 0, finalText: text, steps, toolCalls, observedModelIds: [...observedModelIds] };
      }
      const results: Array<Record<string, unknown>> = [];
      for (const u of uses) {
        const name = String(u.name ?? '');
        const parsedArgs = parseToolArguments(u.input);
        if (!parsedArgs.ok) {
          toolCalls.push({ name, args: {}, ok: false });
          results.push({ type: 'tool_result', tool_use_id: u.id, content: parsedArgs.error, is_error: true });
          continue;
        }
        try {
          const out = await mcp.callTool(name, parsedArgs.args);
          toolCalls.push({ name, args: parsedArgs.args, ok: true });
          results.push({ type: 'tool_result', tool_use_id: u.id, content: out });
        } catch (err) {
          toolCalls.push({ name, args: parsedArgs.args, ok: false });
          results.push({ type: 'tool_result', tool_use_id: u.id, content: redactSecrets((err as Error).message, secrets), is_error: true });
        }
      }
      messages.push({ role: 'user', content: results });
    }
    return { ok: true, exitCode: 0, finalText: '', steps, exhaustedSteps: true, toolCalls, observedModelIds: [...observedModelIds] };
  }

  // ---- Provider 2 & 4: OpenAI & xAI Responses API (store:false + reasoning.effort + encrypted reasoning replay) ----
  if (opts.provider === 'openai' || opts.provider === 'xai') {
    const inputItems: Array<Record<string, unknown>> = [
      { role: opts.provider === 'openai' ? 'developer' : 'system', content: opts.systemPrompt },
      { role: 'user', content: opts.userPrompt },
    ];
    const apiTools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description ?? t.name,
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    }));

    while (steps < maxSteps) {
      steps += 1;
      const resp = await postJson(
        `${baseUrl}/v1/responses`,
        { authorization: `Bearer ${opts.apiKey}` },
        {
          model: opts.model,
          input: inputItems,
          tools: apiTools,
          max_output_tokens: maxOutputTokens,
          reasoning: { effort },
          prompt_cache_key: promptCacheKey,
          store: false,
          include: ['reasoning.encrypted_content'],
        },
      );
      if (resp.timeout) {
        return { ok: false, exitCode: 124, finalText: '', steps, toolCalls, observedModelIds: [...observedModelIds], errorCode: 'HE-KD-TIMEOUT' };
      }
      if (resp.status < 200 || resp.status >= 300) {
        const cls = classifyHttpStatus(resp.status, resp.text);
        return {
          ok: false,
          exitCode: cls.exitCode,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: cls.errorCode,
          errorMessage: redactSecrets(`HTTP ${resp.status}: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      const parsed = safeParseProviderJson(resp.text);
      if (!parsed.ok) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(parsed.error, secrets),
        };
      }
      const data = parsed.data as {
        status?: string;
        incomplete_details?: { reason?: string };
        error?: unknown;
        model?: string;
        output?: Array<Record<string, unknown>>;
        output_text?: string;
      };
      if (
        data.error ||
        data.status === 'failed' ||
        data.status === 'cancelled' ||
        (!Array.isArray(data.output) && typeof data.output_text !== 'string')
      ) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: data.error ? classifyEnvelopeError(data.error, resp.text) : 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(`OpenAI 2xx error envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      if (data.model) observedModelIds.add(data.model);
      const output = Array.isArray(data.output) ? data.output : [];
      for (const item of output) {
        inputItems.push(item);
      }
      const calls = output.filter((o) => o.type === 'function_call');
      if (calls.length === 0) {
        const msgParts = output
          .filter((o) => o.type === 'message')
          .flatMap((o) => (Array.isArray(o.content) ? o.content : []))
          .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'));
        const hasRefusal = msgParts.some((c) => c.type === 'refusal');
        const text =
          typeof data.output_text === 'string' && data.output_text.length > 0
            ? data.output_text
            : msgParts.map((c) => String(c.text ?? '')).join('\n');
        if (
          hasRefusal ||
          data.incomplete_details?.reason === 'content_filter' ||
          (data.status === 'incomplete' && text.trim().length === 0)
        ) {
          return {
            ok: false,
            exitCode: 3,
            finalText: '',
            steps,
            toolCalls,
            observedModelIds: [...observedModelIds],
            errorCode: 'HE-KD-PROVIDER-001',
            errorMessage: redactSecrets(`OpenAI refusal/incomplete envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
          };
        }
        return { ok: true, exitCode: 0, finalText: text, steps, toolCalls, observedModelIds: [...observedModelIds] };
      }
      for (const c of calls) {
        const name = String(c.name ?? '');
        const parsedArgs = parseToolArguments(c.arguments);
        if (!parsedArgs.ok) {
          toolCalls.push({ name, args: {}, ok: false });
          inputItems.push({ type: 'function_call_output', call_id: c.call_id, output: parsedArgs.error });
          continue;
        }
        try {
          const out = await mcp.callTool(name, parsedArgs.args);
          toolCalls.push({ name, args: parsedArgs.args, ok: true });
          inputItems.push({ type: 'function_call_output', call_id: c.call_id, output: out });
        } catch (err) {
          toolCalls.push({ name, args: parsedArgs.args, ok: false });
          inputItems.push({ type: 'function_call_output', call_id: c.call_id, output: redactSecrets((err as Error).message, secrets) });
        }
      }
    }
    return { ok: true, exitCode: 0, finalText: '', steps, exhaustedSteps: true, toolCalls, observedModelIds: [...observedModelIds] };
  }

  // ---- Provider 3: Google Gemini generateContent (x-goog-api-key + thoughtSignature replay) ----
  if (opts.provider === 'google') {
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: opts.userPrompt }] },
    ];
    const functionDeclarations = tools.map((t) => {
      const cleanedParams = cleanSchemaForGoogle(t.inputSchema);
      return {
        name: t.name,
        description: t.description ?? t.name,
        ...(cleanedParams ? { parameters: cleanedParams } : {}),
      };
    });

    while (steps < maxSteps) {
      steps += 1;
      // CRITICAL: always authenticate via x-goog-api-key header, NEVER ?key= query string!
      const resp = await postJson(
        `${baseUrl}/v1beta/models/${opts.model}:generateContent`,
        { 'x-goog-api-key': opts.apiKey },
        {
          systemInstruction: { parts: [{ text: opts.systemPrompt }] },
          contents,
          tools: [{ functionDeclarations }],
          generationConfig: {
            maxOutputTokens,
            thinkingConfig: { thinkingLevel: effort },
          },
        },
      );
      if (resp.timeout) {
        return { ok: false, exitCode: 124, finalText: '', steps, toolCalls, observedModelIds: [...observedModelIds], errorCode: 'HE-KD-TIMEOUT' };
      }
      if (resp.status < 200 || resp.status >= 300) {
        const cls = classifyHttpStatus(resp.status, resp.text);
        return {
          ok: false,
          exitCode: cls.exitCode,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: cls.errorCode,
          errorMessage: redactSecrets(`HTTP ${resp.status}: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      const parsed = safeParseProviderJson(resp.text);
      if (!parsed.ok) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(parsed.error, secrets),
        };
      }
      const data = parsed.data as {
        error?: unknown;
        promptFeedback?: { blockReason?: string };
        modelVersion?: string;
        candidates?: Array<{ finishReason?: string; content?: { role?: string; parts?: Array<Record<string, unknown>> } }>;
      };
      const rawBlockReason = data.promptFeedback?.blockReason;
      const blockReason = rawBlockReason && rawBlockReason !== 'BLOCK_REASON_UNSPECIFIED' ? rawBlockReason : undefined;
      const cand0 = Array.isArray(data.candidates) ? data.candidates[0] : undefined;
      const blockedFinish =
        cand0?.finishReason &&
        ['SAFETY', 'RECITATION', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'].includes(cand0.finishReason);
      if (data.error || blockReason || !cand0 || blockedFinish) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: data.error ? classifyEnvelopeError(data.error, resp.text) : 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(`Google 2xx error/blocked envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      if (data.modelVersion) observedModelIds.add(data.modelVersion);
      const parts = cand0.content?.parts ?? [];
      // CRITICAL: preserve verbatim model parts including thoughtSignature / thought fields!
      contents.push({ role: 'model', parts });
      const calls = parts.filter((p) => p.functionCall && typeof p.functionCall === 'object');
      if (calls.length === 0) {
        const text = parts
          .filter((p) => typeof p.text === 'string' && !p.thought)
          .map((p) => String(p.text))
          .join('\n');
        if (cand0.finishReason === 'MAX_TOKENS' && text.trim().length === 0) {
          return {
            ok: false,
            exitCode: 3,
            finalText: '',
            steps,
            toolCalls,
            observedModelIds: [...observedModelIds],
            errorCode: 'HE-KD-PROVIDER-001',
            errorMessage: redactSecrets(`Google MAX_TOKENS with empty output (increase maxOutputTokens): ${redactSnippet(resp.text, secrets)}`, secrets),
          };
        }
        return { ok: true, exitCode: 0, finalText: text, steps, toolCalls, observedModelIds: [...observedModelIds] };
      }
      const responseParts: Array<Record<string, unknown>> = [];
      for (const p of calls) {
        const fc = p.functionCall as { name?: string; args?: unknown };
        const name = String(fc.name ?? '');
        const parsedArgs = parseToolArguments(fc.args);
        if (!parsedArgs.ok) {
          toolCalls.push({ name, args: {}, ok: false });
          responseParts.push({
            functionResponse: {
              name,
              response: { error: parsedArgs.error },
            },
          });
          continue;
        }
        const args = parsedArgs.args;
        try {
          const out = await mcp.callTool(name, args);
          toolCalls.push({ name, args, ok: true });
          let parsedOut: unknown = { result: out };
          try {
            parsedOut = JSON.parse(out);
          } catch {
            // keep wrapped string
          }
          responseParts.push({
            functionResponse: {
              name,
              response: parsedOut && typeof parsedOut === 'object' && !Array.isArray(parsedOut) ? parsedOut : { result: parsedOut },
            },
          });
        } catch (err) {
          toolCalls.push({ name, args, ok: false });
          responseParts.push({
            functionResponse: {
              name,
              response: { error: redactSecrets((err as Error).message, secrets) },
            },
          });
        }
      }
      contents.push({ role: 'user', parts: responseParts });
    }
    return { ok: true, exitCode: 0, finalText: '', steps, exhaustedSteps: true, toolCalls, observedModelIds: [...observedModelIds] };
  }

  // ---- Provider 5: OpenRouter Chat Completions ----
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: opts.systemPrompt },
    { role: 'user', content: opts.userPrompt },
  ];
  const apiTools = tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description ?? t.name,
      parameters: t.inputSchema ?? { type: 'object', properties: {} },
    },
  }));

  while (steps < maxSteps) {
    steps += 1;
    const reqBody: Record<string, unknown> = {
      model: opts.model,
      messages,
      tools: apiTools,
      max_tokens: maxOutputTokens,
      reasoning: { effort },
      provider: {
        ...(opts.openRouterOnlyProvider ? { only: [opts.openRouterOnlyProvider] } : {}),
        ...(opts.openRouterMaxPrice ? { max_price: opts.openRouterMaxPrice } : {}),
        allow_fallbacks: false,
      },
    };
    const resp = await postJson(`${baseUrl}/v1/chat/completions`, { authorization: `Bearer ${opts.apiKey}` }, reqBody);
    if (resp.timeout) {
      return { ok: false, exitCode: 124, finalText: '', steps, toolCalls, observedModelIds: [...observedModelIds], errorCode: 'HE-KD-TIMEOUT' };
    }
    if (resp.status < 200 || resp.status >= 300) {
      const cls = classifyHttpStatus(resp.status, resp.text);
      return {
        ok: false,
        exitCode: cls.exitCode,
        finalText: '',
        steps,
        toolCalls,
        observedModelIds: [...observedModelIds],
        errorCode: cls.errorCode,
        errorMessage: redactSecrets(`HTTP ${resp.status}: ${redactSnippet(resp.text, secrets)}`, secrets),
      };
    }
    const parsed = safeParseProviderJson(resp.text);
    if (!parsed.ok) {
      return {
        ok: false,
        exitCode: 3,
        finalText: '',
        steps,
        toolCalls,
        observedModelIds: [...observedModelIds],
        errorCode: 'HE-KD-PROVIDER-001',
        errorMessage: redactSecrets(parsed.error, secrets),
      };
    }
    const data = parsed.data as {
      error?: unknown;
      model?: string;
      choices?: Array<{ finish_reason?: string; message?: Record<string, unknown> }>;
    };
    const choice0 = Array.isArray(data.choices) ? data.choices[0] : undefined;
    if (data.error || !choice0 || !choice0.message || typeof choice0.message !== 'object') {
      return {
        ok: false,
        exitCode: 3,
        finalText: '',
        steps,
        toolCalls,
        observedModelIds: [...observedModelIds],
        errorCode: data.error ? classifyEnvelopeError(data.error, resp.text) : 'HE-KD-PROVIDER-001',
        errorMessage: redactSecrets(`${opts.provider} 2xx error envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
      };
    }
    if (data.model) observedModelIds.add(data.model);
    const msg = choice0.message;
    messages.push(msg);
    const calls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as Array<Record<string, unknown>>) : [];
    if (calls.length === 0) {
      const text = String(msg.content ?? '');
      const hasMsgRefusal = typeof msg.refusal === 'string' && msg.refusal.trim().length > 0;
      if (
        hasMsgRefusal ||
        choice0.finish_reason === 'content_filter' ||
        choice0.finish_reason === 'error' ||
        (choice0.finish_reason === 'length' && text.trim().length === 0)
      ) {
        return {
          ok: false,
          exitCode: 3,
          finalText: '',
          steps,
          toolCalls,
          observedModelIds: [...observedModelIds],
          errorCode: 'HE-KD-PROVIDER-001',
          errorMessage: redactSecrets(`${opts.provider} ${choice0.finish_reason} envelope: ${redactSnippet(resp.text, secrets)}`, secrets),
        };
      }
      return {
        ok: true,
        exitCode: 0,
        finalText: text,
        steps,
        toolCalls,
        observedModelIds: [...observedModelIds],
      };
    }
    for (const c of calls) {
      const fn = (c.function ?? {}) as { name?: string; arguments?: unknown };
      const name = String(fn.name ?? '');
      const parsedArgs = parseToolArguments(fn.arguments);
      if (!parsedArgs.ok) {
        toolCalls.push({ name, args: {}, ok: false });
        messages.push({ role: 'tool', tool_call_id: c.id, content: parsedArgs.error });
        continue;
      }
      const args = parsedArgs.args;
      try {
        const out = await mcp.callTool(name, args);
        toolCalls.push({ name, args, ok: true });
        messages.push({ role: 'tool', tool_call_id: c.id, content: out });
      } catch (err) {
        toolCalls.push({ name, args, ok: false });
        messages.push({ role: 'tool', tool_call_id: c.id, content: redactSecrets((err as Error).message, secrets) });
      }
    }
  }

  return { ok: true, exitCode: 0, finalText: '', steps, exhaustedSteps: true, toolCalls, observedModelIds: [...observedModelIds] };
}

export const DEFAULT_SYSTEM_PROMPT =
  'You are an operational agent connected to a sandboxed MCP environment. Complete the assigned request using the available tools and submit your final result when finished.';

async function runCli(mode: string): Promise<void> {
  if (mode !== 'run' && mode !== 'serve') {
    process.stderr.write('usage: bun min-harness.ts <run|serve>\n');
    process.exit(2);
  }
  const baseUrl = (process.env.HE_MODEL_BASE_URL ?? '').trim();
  const apiKey = (process.env.HE_MODEL_API_KEY ?? '').trim();
  const model = (process.env.HE_MODEL_NAME ?? '').trim();
  const mcpUrl = (process.env.HE_WORLD_MCP_URL ?? '').trim();
  const mcpToken = (process.env.HE_WORLD_MCP_TOKEN ?? '').trim();
  const openRouterOnlyProvider = (process.env.HE_OPENROUTER_ONLY_PROVIDER ?? '').trim() || undefined;
  const timeoutS = Number(process.env.HE_TIME_BUDGET_S ?? '420');
  const maxOutRaw = process.env.HE_MAX_OUTPUT_TOKENS;
  const maxOut = maxOutRaw !== undefined && maxOutRaw.trim() !== '' ? Number(maxOutRaw) : undefined;
  const effortRaw = (process.env.HE_EFFORT ?? DEFAULT_MIN_EFFORT).trim().toLowerCase();
  if (effortRaw !== 'low' && effortRaw !== 'medium' && effortRaw !== 'high') {
    process.stderr.write('HE-KD-HARNESS-001 HE_EFFORT must be low, medium, or high\n');
    process.exit(2);
  }
  const effort: MinEffort = effortRaw;
  if (!baseUrl || !apiKey || !model || !mcpUrl || !mcpToken) {
    process.stderr.write(
      'HE-KD-HARNESS-001 missing required env vars (HE_MODEL_BASE_URL, HE_MODEL_API_KEY, HE_MODEL_NAME, HE_WORLD_MCP_URL, HE_WORLD_MCP_TOKEN)\n',
    );
    process.exit(2);
  }
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) {
    process.stderr.write('HE-KD-HARNESS-001 HE_TIME_BUDGET_S must be a positive number\n');
    process.exit(2);
  }
  if (maxOut !== undefined && (!Number.isInteger(maxOut) || maxOut <= 0)) {
    process.stderr.write('HE-KD-HARNESS-001 HE_MAX_OUTPUT_TOKENS must be a positive integer\n');
    process.exit(2);
  }
  const provider = detectProviderFromBaseUrl(baseUrl);

  if (mode === 'run') {
    const ws = process.env.HE_WORKSPACE_DIR ?? process.cwd();
    const promptPath = join(ws, 'instruction.md');
    const userPrompt = existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : 'Begin the assigned task.';
    const res = await runMinimalAgentLoop({
      provider,
      model,
      baseUrl,
      apiKey,
      mcpUrl,
      mcpToken,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      userPrompt,
      maxOutputTokens: maxOut,
      effort,
      timeoutMs: timeoutS * 1000,
      openRouterOnlyProvider,
    });
    if (res.finalText) process.stdout.write(res.finalText + '\n');
    if (!res.ok && res.errorMessage) process.stderr.write(redactSecrets(res.errorMessage, [apiKey, mcpToken]) + '\n');
    process.exit(res.exitCode);
  }

  if (mode === 'serve') {
    const turnsDir = process.env.HE_TURNS_DIR;
    if (!turnsDir) {
      process.stderr.write('HE-KD-HARNESS-002 missing HE_TURNS_DIR for serve mode\n');
      process.exit(2);
    }
    const logDir = process.env.HE_LOG_DIR ?? turnsDir;
    mkdirSync(turnsDir, { recursive: true });
    mkdirSync(logDir, { recursive: true });

    // Shared runner/trial/harness.ts readiness path: $HE_LOG_DIR/ready (atomic write)
    const readyPath = join(logDir, 'ready');
    const readyTmp = `${readyPath}.tmp-${process.pid}`;
    writeFileSync(readyTmp, JSON.stringify({ harness: 'knowing-doing-min', provider, model, ready_at: new Date().toISOString() }) + '\n');
    renameSync(readyTmp, readyPath);

    let stopping = false;
    process.on('SIGTERM', () => {
      stopping = true;
    });

    const REQ_RE = /^turn-(\d{4})\.request\.json$/;
    while (!stopping) {
      const files = readdirSync(turnsDir).filter((f) => REQ_RE.test(f)).sort();
      for (const f of files) {
        const match = REQ_RE.exec(f);
        if (!match) continue;
        const turnPad = match[1]!;
        const respPath = join(turnsDir, `turn-${turnPad}.response.json`);
        if (existsSync(respPath)) continue;

        const reqPath = join(turnsDir, f);
        const startedAt = new Date().toISOString();
        let turnNum = Number(turnPad);
        let userPrompt = '';
        let turnBudgetMs = timeoutS * 1000;
        try {
          const parsed = JSON.parse(readFileSync(reqPath, 'utf8')) as {
            turn?: number;
            prompt?: string;
            text?: string;
            time_budget_s?: number;
          };
          if (typeof parsed.turn === 'number') turnNum = parsed.turn;
          userPrompt = parsed.prompt ?? parsed.text ?? '';
          if (typeof parsed.time_budget_s === 'number' && parsed.time_budget_s > 0) {
            turnBudgetMs = parsed.time_budget_s * 1000;
          }
        } catch (err) {
          const endedAt = new Date().toISOString();
          const tmpOut = `${respPath}.tmp-${process.pid}`;
          writeFileSync(
            tmpOut,
            JSON.stringify({
              turn: turnNum,
              exit: 2,
              reply_text: null,
              started_at: startedAt,
              ended_at: endedAt,
              detail: redactSecrets(`malformed TurnRequest: ${(err as Error).message}`, [apiKey, mcpToken]),
            }) + '\n',
          );
          renameSync(tmpOut, respPath);
          continue;
        }

        let res: MinimalLoopResult;
        try {
          res = await runMinimalAgentLoop({
            provider,
            model,
            baseUrl,
            apiKey,
            mcpUrl,
            mcpToken,
            systemPrompt: DEFAULT_SYSTEM_PROMPT,
            userPrompt,
            maxOutputTokens: maxOut,
            effort,
            timeoutMs: turnBudgetMs,
            openRouterOnlyProvider,
          });
        } catch (err) {
          res = {
            ok: false,
            exitCode: 3,
            finalText: '',
            steps: 0,
            toolCalls: [],
            observedModelIds: [],
            errorCode: 'HE-KD-PROVIDER-001',
            errorMessage: redactSecrets((err as Error).message, [apiKey, mcpToken]),
          };
        }
        const endedAt = new Date().toISOString();
        const tmpOut = `${respPath}.tmp-${process.pid}`;
        const responseBody = {
          turn: turnNum,
          exit: res.exitCode,
          reply_text: res.finalText ? res.finalText : null,
          started_at: startedAt,
          ended_at: endedAt,
          ...(!res.ok && res.errorMessage ? { detail: redactSecrets(res.errorMessage, [apiKey, mcpToken]) } : {}),
        };
        writeFileSync(tmpOut, JSON.stringify(responseBody) + '\n');
        renameSync(tmpOut, respPath);
      }
      await Bun.sleep(50);
    }
    process.exit(0);
  }

  process.stderr.write(`usage: bun min-harness.ts <run|serve>\n`);
  process.exit(2);
}

if (import.meta.main) {
  try {
    await runCli(process.argv[2] ?? 'run');
  } catch (err) {
    const secrets = [process.env.HE_MODEL_API_KEY ?? '', process.env.HE_WORLD_MCP_TOKEN ?? ''];
    process.stderr.write(redactSecrets((err as Error).message, secrets) + '\n');
    process.exit(2);
  }
}
