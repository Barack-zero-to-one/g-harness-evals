#!/usr/bin/env bun
/**
 * Unified Multi-Provider Metered Model Client for Execution Memory & Learning Transfer.
 *
 * Supports the R54 frontier roster through runner/ledger/budget-ledger.ts with
 * exact priceRequest() + usageCost() 3-way $0.000000 reconciliation:
 *   - anthropic:claude-opus-5-6 and anthropic:claude-opus-5-5 (Messages API + ephemeral prompt caching)
 *   - google:gemini-4-neon (GenerateContent API + explicit 24K maxOutputTokens cap + thoughtSignature echo)
 *   - particle:particle-1 (OpenAI-compatible Chat Completions API)
 */

import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  BudgetExceededError,
  BudgetRun,
  installPaidRequestGuard,
  priceRequest,
  usageCost,
  type PaidRequestGuard,
} from '../../runner/ledger/budget-ledger.ts';
import type { ApiCallReceipt } from './live-runner.ts';

export type SupportedProvider = 'anthropic' | 'google' | 'particle';

export interface ModelSpec {
  id: string; // e.g. "anthropic:claude-opus-5-6"
  provider: SupportedProvider;
  model: string;
  maxOutputTokensCap: number;
}

export const WAVE1_R54_MODELS: readonly ModelSpec[] = [
  { id: 'anthropic:claude-opus-5-6', provider: 'anthropic', model: 'claude-opus-5-6', maxOutputTokensCap: 16_384 },
  { id: 'anthropic:claude-opus-5-5', provider: 'anthropic', model: 'claude-opus-5-5', maxOutputTokensCap: 16_384 },
  { id: 'google:gemini-4-neon', provider: 'google', model: 'gemini-4-neon', maxOutputTokensCap: 24_576 },
  { id: 'particle:particle-1', provider: 'particle', model: 'particle-1', maxOutputTokensCap: 8192 },
] as const;

export function parseModelSpec(raw: string): ModelSpec {
  const norm = raw.trim();
  const preset = WAVE1_R54_MODELS.find((m) => m.id === norm || m.model === norm);
  if (preset) return preset;
  const idx = norm.indexOf(':');
  if (idx < 1 || idx === norm.length - 1) {
    throw new Error(`Invalid model spec "${raw}": expected provider:model`);
  }
  const provRaw = norm.slice(0, idx).toLowerCase();
  const model = norm.slice(idx + 1).trim();
  const provider: SupportedProvider =
    provRaw === 'gemini' ? 'google' : (provRaw as SupportedProvider);
  if (provider !== 'anthropic' && provider !== 'google' && provider !== 'particle') {
    throw new Error(`Unsupported provider "${provRaw}" in model spec "${raw}"`);
  }
  return {
    id: `${provider}:${model}`,
    provider,
    model,
    maxOutputTokensCap: provider === 'google' ? 24_576 : 8192,
  };
}

export interface UnifiedToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface UnifiedToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface UnifiedTurnResponse {
  request_id: string | null;
  stop_reason: string | null;
  text: string;
  tool_calls: UnifiedToolCall[];
  /** Opaque provider-native assistant turn object (preserves Gemini thoughtSignature, Anthropic blocks, OpenAI tool_calls). */
  raw_assistant_turn: unknown;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  };
  cost_usd: number;
  latency_ms: number;
}

export interface UnifiedConversation {
  provider: SupportedProvider;
  turns: unknown[];
}

export function createConversation(provider: SupportedProvider, userPrompt: string): UnifiedConversation {
  if (provider === 'anthropic') {
    return { provider, turns: [{ role: 'user', content: userPrompt }] };
  }
  if (provider === 'google') {
    return { provider, turns: [{ role: 'user', parts: [{ text: userPrompt }] }] };
  }
  return { provider, turns: [{ role: 'user', content: userPrompt }] };
}

export function appendAssistantAndToolResults(
  conv: UnifiedConversation,
  assistantRaw: unknown,
  toolResults: Array<{ id: string; name: string; content: string }>,
): void {
  if (conv.provider === 'anthropic') {
    conv.turns.push({ role: 'assistant', content: assistantRaw });
    if (toolResults.length > 0) {
      conv.turns.push({
        role: 'user',
        content: toolResults.map((r) => ({
          type: 'tool_result',
          tool_use_id: r.id,
          content: r.content,
        })),
      });
    }
    return;
  }
  if (conv.provider === 'google') {
    conv.turns.push(assistantRaw);
    if (toolResults.length > 0) {
      conv.turns.push({
        role: 'user',
        parts: toolResults.map((r) => ({
          functionResponse: {
            name: r.name,
            response: { result: r.content },
          },
        })),
      });
    }
    return;
  }
  // OpenAI-compatible (particle)
  conv.turns.push(assistantRaw);
  for (const r of toolResults) {
    conv.turns.push({
      role: 'tool',
      tool_call_id: r.id,
      content: r.content,
    });
  }
}

function scrubKeyFromText(text: string, key: string): string {
  let out = text;
  if (key && key.length >= 6) {
    out = out.split(key).join('[REDACTED]');
    out = out.split(key.slice(0, 8)).join('[REDACTED]');
  }
  return out
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:x-api-key|x-goog-api-key)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .slice(0, 400);
}

/** Recursively strips JSON Schema keys unsupported by Gemini functionDeclarations (e.g. $schema, additionalProperties). */
function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema)) return schema.map((s) => sanitizeGeminiSchema(s));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (k === '$schema' || k === 'additionalProperties' || k === 'default') continue;
    out[k] = sanitizeGeminiSchema(v);
  }
  return out;
}

const GEMINI_REFUSAL_REASONS = new Set([
  'SAFETY',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'RECITATION',
]);

export class MeteredMultiModelClient {
  readonly spec: ModelSpec;
  private readonly apiKey: string;
  readonly maxBudgetUsd: number;
  readonly apiLogPath: string;
  readonly ledgerPath: string;
  readonly budgetRun: BudgetRun;
  private readonly guard: PaidRequestGuard;
  private readonly ownsBudgetRun: boolean;
  private closed = false;
  private spentUsd = 0;
  private callCounter = 0;
  readonly calls: ApiCallReceipt[] = [];

  constructor(opts: {
    modelSpec: ModelSpec | string;
    maxBudgetUsd: number;
    apiLogPath: string;
    ledgerPath?: string;
    runId?: string;
    apiKey?: string;
    sharedBudgetRun?: BudgetRun;
    sharedGuard?: PaidRequestGuard;
    fetchImpl?: typeof fetch;
  }) {
    this.spec = typeof opts.modelSpec === 'string' ? parseModelSpec(opts.modelSpec) : opts.modelSpec;
    const envVar =
      this.spec.provider === 'anthropic'
        ? 'ANTHROPIC_API_KEY'
        : this.spec.provider === 'google'
          ? 'GEMINI_API_KEY'
          : 'PARTICLE_API_KEY';
    const key = (opts.apiKey ?? process.env[envVar] ?? '').trim();
    if (key.length < 8) {
      throw new Error(`${envVar} is missing or invalid for ${this.spec.id}; aborting fail-closed.`);
    }
    this.apiKey = key;
    this.maxBudgetUsd = opts.maxBudgetUsd;
    this.apiLogPath = opts.apiLogPath;
    this.ledgerPath = opts.ledgerPath ?? join(dirname(resolve(opts.apiLogPath)), 'ledger.sqlite');

    if (opts.sharedBudgetRun && opts.sharedGuard) {
      this.budgetRun = opts.sharedBudgetRun;
      this.guard = opts.sharedGuard;
      this.ownsBudgetRun = false;
    } else {
      const runId = opts.runId ?? `em-mm-${Date.now()}-${randomBytes(3).toString('hex')}`;
      this.budgetRun = BudgetRun.openLease({
        runId,
        leaseUsd: opts.maxBudgetUsd,
        ledgerPath: this.ledgerPath,
        runner: 'execution-memory-wave1',
        newRun: true,
      });
      this.guard = installPaidRequestGuard(this.budgetRun, { fetchImpl: opts.fetchImpl });
      this.ownsBudgetRun = true;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.ownsBudgetRun) {
      this.guard.uninstall();
      this.budgetRun.close();
    }
  }

  get totalSpentUsd(): number {
    return this.spentUsd;
  }

  private buildRequest(params: {
    system: string;
    conversation: UnifiedConversation;
    tools?: readonly UnifiedToolDef[];
    maxTokens: number;
  }): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
    const cappedMaxTokens = Math.max(256, Math.min(params.maxTokens, this.spec.maxOutputTokensCap));
    if (this.spec.provider === 'anthropic') {
      const body: Record<string, unknown> = {
        model: this.spec.model,
        max_tokens: cappedMaxTokens,
        system: [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }],
        messages: params.conversation.turns,
      };
      if (params.tools && params.tools.length > 0) {
        body.tools = params.tools.map((t, i) =>
          i === params.tools!.length - 1
            ? { ...t, cache_control: { type: 'ephemeral' } }
            : t,
        );
      }
      return {
        url: 'https://api.anthropic.com/v1/messages',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body,
      };
    }

    if (this.spec.provider === 'google') {
      const body: Record<string, unknown> = {
        systemInstruction: { parts: [{ text: params.system }] },
        contents: params.conversation.turns,
        generationConfig: {
          maxOutputTokens: Math.min(cappedMaxTokens, 24_576),
        },
      };
      if (params.tools && params.tools.length > 0) {
        body.tools = [
          {
            functionDeclarations: params.tools.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: sanitizeGeminiSchema(t.input_schema),
            })),
          },
        ];
      }
      return {
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.spec.model)}:generateContent`,
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body,
      };
    }

    // particle: OpenAI-compatible Chat Completions
    const body: Record<string, unknown> = {
      model: this.spec.model,
      max_tokens: cappedMaxTokens,
      messages: [{ role: 'system', content: params.system }, ...params.conversation.turns],
    };
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.input_schema,
        },
      }));
    }
    return {
      url: 'https://api.particle.ai/v1/chat/completions',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body,
    };
  }

  private extractUsageAndCost(
    url: string,
    reqBody: Record<string, unknown>,
    respJson: unknown,
  ): {
    cost_usd: number;
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens: number;
    cache_read_input_tokens: number;
  } {
    const reqPrice = priceRequest(url, reqBody);
    const settled = reqPrice ? usageCost(reqPrice, respJson) : null;
    const uRaw = (respJson as { usage?: Record<string, unknown>; usageMetadata?: Record<string, unknown> } | null);
    let cacheRead = 0;
    let cacheWrite = 0;
    if (this.spec.provider === 'google') {
      cacheRead = Number(uRaw?.usageMetadata?.cachedContentTokenCount ?? 0) || 0;
    } else if (this.spec.provider === 'anthropic') {
      cacheRead = Number(uRaw?.usage?.cache_read_input_tokens ?? 0) || 0;
      cacheWrite = Number(uRaw?.usage?.cache_creation_input_tokens ?? 0) || 0;
    } else {
      const ptd = uRaw?.usage?.prompt_tokens_details as Record<string, unknown> | undefined;
      cacheRead = Number(ptd?.cached_tokens ?? 0) || 0;
    }
    return {
      cost_usd: settled?.usd ?? 0,
      input_tokens: settled?.input_tokens ?? 0,
      output_tokens: settled?.output_tokens ?? 0,
      cache_creation_input_tokens: cacheWrite,
      cache_read_input_tokens: cacheRead,
    };
  }

  private recordCall(
    phase: ApiCallReceipt['phase'],
    trialId: string,
    requestId: string | null,
    usage: {
      cost_usd: number;
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    },
    latencyMs: number,
  ): void {
    this.spentUsd += usage.cost_usd;
    const rec: ApiCallReceipt = {
      call_index: ++this.callCounter,
      timestamp: new Date().toISOString(),
      phase,
      trial_id: trialId,
      request_id: requestId,
      model: this.spec.id,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cost_usd: usage.cost_usd,
      latency_ms: latencyMs,
    };
    this.calls.push(rec);
    appendFileSync(this.apiLogPath, JSON.stringify(rec) + '\n', 'utf8');
  }

  async completeTurn(params: {
    phase: ApiCallReceipt['phase'];
    trialId: string;
    system: string;
    conversation: UnifiedConversation;
    tools?: readonly UnifiedToolDef[];
    maxTokens: number;
  }): Promise<UnifiedTurnResponse> {
    if (this.closed || this.guard.exhausted) {
      throw new BudgetExceededError(`HARD_BUDGET_CAP_REACHED: lease exhausted for ${this.budgetRun.runId}`);
    }

    const { url, headers, body } = this.buildRequest(params);
    const t0 = performance.now();
    let retryCostUsd = 0;
    let lastErr = '';

    for (let attempt = 0; attempt < 6; attempt++) {
      if (this.closed || this.guard.exhausted) {
        const bErr = new BudgetExceededError(`HARD_BUDGET_CAP_REACHED: ${this.budgetRun.runId}`) as BudgetExceededError & { retryCostUsd?: number };
        if (retryCostUsd > 0) bErr.retryCostUsd = retryCostUsd;
        throw bErr;
      }

      const beforeLedgerUsd = this.budgetRun.summary().actual_usd;
      const callsBefore = this.callCounter;
      try {
        const resp = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(180_000),
        });

        if (resp.status === 429 || resp.status >= 500) {
          const errSnippet = scrubKeyFromText(await resp.text(), this.apiKey);
          lastErr = `HTTP ${resp.status}: ${errSnippet}`;
          if (this.closed || this.guard.exhausted) {
            const bErr = new BudgetExceededError(`HARD_BUDGET_CAP_REACHED: ${this.budgetRun.runId}`) as BudgetExceededError & { retryCostUsd?: number };
            if (retryCostUsd > 0) bErr.retryCostUsd = retryCostUsd;
            throw bErr;
          }
          await Bun.sleep(Math.min(20_000, 1500 * Math.pow(2, attempt)));
          continue;
        }

        if (!resp.ok) {
          const errSnippet = scrubKeyFromText(await resp.text(), this.apiKey);
          const httpErr = new Error(`${this.spec.id} HTTP ${resp.status}: ${errSnippet}`) as Error & { retryCostUsd?: number };
          if (retryCostUsd > 0) httpErr.retryCostUsd = retryCostUsd;
          throw httpErr;
        }

        const parsed = (await resp.json()) as Record<string, unknown>;
        const latencyMs = Math.round(performance.now() - t0);
        const usage = this.extractUsageAndCost(url, body, parsed);

        if (this.spec.provider === 'anthropic') {
          const stopReason = typeof parsed.stop_reason === 'string' ? parsed.stop_reason : null;
          const reqId = typeof parsed.id === 'string' ? parsed.id : null;
          if (stopReason === 'refusal') {
            if (usage.cost_usd > 0) {
              this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
              retryCostUsd += usage.cost_usd;
            }
            const refErr = new Error('Anthropic safety-filter refusal') as Error & { retryCostUsd?: number; safetyFilterRefusal?: boolean };
            refErr.retryCostUsd = retryCostUsd;
            refErr.safetyFilterRefusal = true;
            throw refErr;
          }
          const blocks = Array.isArray(parsed.content) ? (parsed.content as Array<Record<string, unknown>>) : [];
          if (blocks.length === 0) {
            if (usage.cost_usd > 0) {
              this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
              retryCostUsd += usage.cost_usd;
            }
            lastErr = `Anthropic returned empty content (stop_reason=${stopReason})`;
            await Bun.sleep(1500 * (attempt + 1));
            continue;
          }
          this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
          const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('\n').trim();
          const toolCalls: UnifiedToolCall[] = blocks
            .filter((b) => b.type === 'tool_use')
            .map((b) => ({
              id: String(b.id ?? ''),
              name: String(b.name ?? ''),
              input: (b.input && typeof b.input === 'object' ? (b.input as Record<string, unknown>) : {}),
            }));
          return {
            request_id: reqId,
            stop_reason: stopReason,
            text,
            tool_calls: toolCalls,
            raw_assistant_turn: blocks,
            usage,
            cost_usd: usage.cost_usd + retryCostUsd,
            latency_ms: latencyMs,
          };
        }

        if (this.spec.provider === 'google') {
          const reqId = typeof parsed.responseId === 'string' ? parsed.responseId : null;
          const promptBlock = (parsed.promptFeedback as { blockReason?: string } | undefined)?.blockReason;
          const cand = Array.isArray(parsed.candidates) ? (parsed.candidates[0] as Record<string, unknown> | undefined) : undefined;
          const finishReason = typeof cand?.finishReason === 'string' ? cand.finishReason : null;
          if (promptBlock || (finishReason && GEMINI_REFUSAL_REASONS.has(finishReason))) {
            if (usage.cost_usd > 0) {
              this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
              retryCostUsd += usage.cost_usd;
            }
            const refErr = new Error(`Gemini safety-filter refusal (${promptBlock ?? finishReason})`) as Error & {
              retryCostUsd?: number;
              safetyFilterRefusal?: boolean;
            };
            refErr.retryCostUsd = retryCostUsd;
            refErr.safetyFilterRefusal = true;
            throw refErr;
          }
          const content = cand?.content as { role?: string; parts?: Array<Record<string, unknown>> } | undefined;
          const parts = Array.isArray(content?.parts) ? content.parts : [];
          if (parts.length === 0) {
            if (usage.cost_usd > 0) {
              this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
              retryCostUsd += usage.cost_usd;
            }
            lastErr = `Gemini returned empty candidate parts (finishReason=${finishReason})`;
            await Bun.sleep(1500 * (attempt + 1));
            continue;
          }
          this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
          const textParts: string[] = [];
          const toolCalls: UnifiedToolCall[] = [];
          for (let i = 0; i < parts.length; i++) {
            const p = parts[i]!;
            if (typeof p.text === 'string' && !p.thought) {
              textParts.push(p.text);
            }
            if (p.functionCall && typeof p.functionCall === 'object') {
              const fc = p.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
              toolCalls.push({
                id: typeof fc.id === 'string' && fc.id ? fc.id : `gemini_call_${this.callCounter}_${i}`,
                name: String(fc.name ?? ''),
                input: fc.args && typeof fc.args === 'object' ? fc.args : {},
              });
            }
          }
          return {
            request_id: reqId,
            stop_reason: finishReason,
            text: textParts.join('\n').trim(),
            tool_calls: toolCalls,
            // Preserve exact content object including thoughtSignature parts verbatim for next turn!
            raw_assistant_turn: { role: content?.role ?? 'model', parts },
            usage,
            cost_usd: usage.cost_usd + retryCostUsd,
            latency_ms: latencyMs,
          };
        }

        // particle (OpenAI Chat Completions)
        const reqId = typeof parsed.id === 'string' ? parsed.id : null;
        const choice = Array.isArray(parsed.choices) ? (parsed.choices[0] as Record<string, unknown> | undefined) : undefined;
        const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
        if (finishReason === 'content_filter') {
          if (usage.cost_usd > 0) {
            this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
            retryCostUsd += usage.cost_usd;
          }
          const refErr = new Error('Particle content_filter refusal') as Error & { retryCostUsd?: number; safetyFilterRefusal?: boolean };
          refErr.retryCostUsd = retryCostUsd;
          refErr.safetyFilterRefusal = true;
          throw refErr;
        }
        const msg = choice?.message as {
          role?: string;
          content?: string | null;
          tool_calls?: Array<{ id?: string; type?: string; function?: { name?: string; arguments?: string } }>;
        } | undefined;
        const rawCalls = Array.isArray(msg?.tool_calls) ? msg.tool_calls : [];
        const text = typeof msg?.content === 'string' ? msg.content.trim() : '';
        if (!text && rawCalls.length === 0) {
          if (usage.cost_usd > 0) {
            this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
            retryCostUsd += usage.cost_usd;
          }
          lastErr = `Particle returned empty message (finish_reason=${finishReason})`;
          await Bun.sleep(1500 * (attempt + 1));
          continue;
        }
        this.recordCall(params.phase, params.trialId, reqId, usage, latencyMs);
        const toolCalls: UnifiedToolCall[] = rawCalls.map((tc, idx) => {
          let parsedArgs: Record<string, unknown> = {};
          const rawArgStr = tc.function?.arguments ?? '{}';
          try {
            const tmp = JSON.parse(rawArgStr);
            if (tmp && typeof tmp === 'object' && !Array.isArray(tmp)) parsedArgs = tmp as Record<string, unknown>;
          } catch {
            parsedArgs = { _raw: rawArgStr };
          }
          return {
            id: tc.id ?? `particle_call_${this.callCounter}_${idx}`,
            name: tc.function?.name ?? '',
            input: parsedArgs,
          };
        });
        const assistantMsg: Record<string, unknown> = {
          role: 'assistant',
          content: msg?.content ?? null,
        };
        if (rawCalls.length > 0) assistantMsg.tool_calls = rawCalls;
        return {
          request_id: reqId,
          stop_reason: finishReason,
          text,
          tool_calls: toolCalls,
          raw_assistant_turn: assistantMsg,
          usage,
          cost_usd: usage.cost_usd + retryCostUsd,
          latency_ms: latencyMs,
        };
      } catch (err) {
        // Reconcile any reservation charged by installPaidRequestGuard when fetch threw (e.g., timeout/network error)
        // without double-counting responses already recorded before throwing (e.g. safetyFilterRefusal).
        const alreadyRecorded = this.callCounter > callsBefore;
        const afterLedgerUsd = this.budgetRun.summary().actual_usd;
        const chargedDelta = alreadyRecorded ? 0 : Number(Math.max(0, afterLedgerUsd - beforeLedgerUsd).toFixed(9));
        if (chargedDelta > 0) {
          retryCostUsd += chargedDelta;
          this.recordCall(
            params.phase,
            params.trialId,
            'charged-reservation',
            {
              cost_usd: chargedDelta,
              input_tokens: 0,
              output_tokens: 0,
              cache_creation_input_tokens: 0,
              cache_read_input_tokens: 0,
            },
            Math.round(performance.now() - t0),
          );
        }
        if (err instanceof BudgetExceededError) {
          if (retryCostUsd > 0 && typeof (err as { retryCostUsd?: number }).retryCostUsd !== 'number') {
            (err as { retryCostUsd?: number }).retryCostUsd = retryCostUsd;
          }
          throw err;
        }
        if ((err as { safetyFilterRefusal?: boolean })?.safetyFilterRefusal) {
          if (retryCostUsd > 0) (err as { retryCostUsd?: number }).retryCostUsd = retryCostUsd;
          throw err;
        }
        if (String(err).includes(' HTTP 4')) {
          if (retryCostUsd > 0) (err as { retryCostUsd?: number }).retryCostUsd = retryCostUsd;
          throw err;
        }
        lastErr = scrubKeyFromText(String(err), this.apiKey);
        await Bun.sleep(Math.min(15_000, 1500 * (attempt + 1)));
      }
    }

    const e = new Error(`${this.spec.id} transient failure after retries: ${lastErr}`) as Error & { retryCostUsd?: number };
    e.retryCostUsd = retryCostUsd;
    throw e;
  }
}
