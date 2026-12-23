/**
 * Local metering proxy + SQLite budget-ledger harness for quick-eval.
 *
 * Reuses runner/proxy/metering-proxy.ts (real HTTP metering proxy in lease mode) and
 * runner/ledger/budget-ledger.ts (real SQLite WAL ledger with worst-case pre-reservation).
 * In --mock mode, routes provider upstreams to a deterministic loopback mock server so the
 * full HTTP proxy, credential isolation, reservation, settlement, HTTP 402 cap refusal, and
 * ledger reconciliation execute locally with $0 paid API spend.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  closeRun,
  ledgerStatus,
  verifyLedger,
} from '../../runner/ledger/budget-ledger.ts';
import { canonicalLookup } from '../../runner/pricing/model-pricing.ts';
import {
  KEY_ENV,
  OPENROUTER_MODELS,
  ProxyControl,
  startLeaseProxy,
  type MeteringProxy,
  type ProviderName,
  type UsageLine,
} from '../../runner/proxy/metering-proxy.ts';
import { isCapRefusal } from '../../runner/trial/proxy.ts';

export const DEFAULT_QUICK_EVAL_MODEL = 'anthropic:claude-opus-5-6';
export const DEFAULT_LIVE_MAX_OUTPUT_TOKENS = 128_000;
export const DEFAULT_MOCK_MAX_OUTPUT_TOKENS = 4096;
export const DEFAULT_MAX_OUTPUT_TOKENS = DEFAULT_LIVE_MAX_OUTPUT_TOKENS;

export const SUPPORTED_PROVIDERS: readonly ProviderName[] = ['anthropic', 'openai', 'google', 'xai', 'openrouter'];

export interface TaskProxyBinding {
  slot: string;
  key: string;
  token: string;
  env: Record<string, string>;
}

export interface TaskMeterSummary {
  requests: number;
  forwarded: number;
  refused: number;
  capRefused: number;
  failed: number;
  undrainedRequests: number;
  meteringErrors: number;
  servedElsewhere?: number;
  openrouterLimitCount?: number;
  openrouterLimitSource?: string | null;
  unaccountedContextRequests: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheHitRate: number;
  maxInputTokens: number;
  usd: number;
  usdReserved: number;
  models: string[];
  capRefusalReason: string | null;
}

export interface LedgerReconciliation {
  ledgerPath: string;
  usageLogPath: string;
  runId: string;
  capUsd: number;
  settledUsd: number;
  committedUsd: number;
  usageLogSumUsd: number;
  reconcileDeltaUsd: number;
  withinCap: boolean;
  ledgerVerified: boolean;
  ledgerProblems: string[];
  totalRequests: number;
  capRefusals: number;
  undrainedRequests: number;
  meteringErrors: number;
}

export interface MockUpstreamHandle {
  url: string;
  stop: () => void;
  requestCount: () => number;
}

/** Deterministic loopback HTTP server simulating Anthropic, OpenAI, and Gemini JSON APIs. */
export function startMockUpstream(): MockUpstreamHandle {
  let requests = 0;

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (req.method !== 'POST') {
        return Response.json({ error: { message: 'mock upstream accepts POST only' } }, { status: 405 });
      }
      requests++;

      let body: Record<string, unknown> = {};
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return Response.json({ error: { message: 'invalid JSON body' } }, { status: 400 });
      }

      const bodyText = JSON.stringify(body);
      const bodyBytes = Buffer.byteLength(bodyText, 'utf8');
      const isWarmTurn = /\bturn\s*[:=]?\s*2\b/i.test(bodyText);
      const isHeavyCall = /\b(?:overspend|stress-budget)\b/i.test(bodyText);
      const isOver64k = /\bsimulate-context-breach\b/i.test(bodyText);

      // Respect the physical invariant (1 token >= 1 byte; output <= requested max_tokens) so
      // worst-case pre-reservation in MeteringProxy always bounds actual settlement cleanly.
      const maxPromptTokens = Math.max(64, Math.floor(bodyBytes * 0.9));
      const requestedMax = Math.max(
        1,
        Number(
          body.max_tokens ??
            body.max_completion_tokens ??
            body.max_output_tokens ??
            (body.generationConfig as { maxOutputTokens?: number } | undefined)?.maxOutputTokens ??
            1024,
        ),
      );

      let rawPromptTokens: number;
      let cacheReadTokens: number;
      let cacheWriteTokens: number;
      let outputTokens: number;

      if (isOver64k) {
        rawPromptTokens = Math.min(maxPromptTokens, 66_000);
        cacheReadTokens = 0;
        cacheWriteTokens = 0;
        outputTokens = Math.min(requestedMax, 380);
      } else if (isHeavyCall) {
        rawPromptTokens = Math.min(maxPromptTokens, 1_200);
        cacheReadTokens = 0;
        cacheWriteTokens = 0;
        outputTokens = Math.min(requestedMax, 2_400);
      } else if (isWarmTurn) {
        cacheReadTokens = Math.floor(maxPromptTokens * 0.72);
        rawPromptTokens = Math.max(32, maxPromptTokens - cacheReadTokens);
        cacheWriteTokens = 0;
        outputTokens = Math.min(requestedMax, 280);
      } else {
        cacheWriteTokens = Math.floor(maxPromptTokens * 0.5);
        rawPromptTokens = Math.max(32, maxPromptTokens - cacheWriteTokens);
        cacheReadTokens = 0;
        outputTokens = Math.min(requestedMax, 340);
      }

      const wantsStream = body.stream === true;
      const sseResponse = (chunks: string[]) =>
        new Response(chunks.join(''), {
          status: 200,
          headers: { 'content-type': 'text/event-stream; charset=utf-8' },
        });

      // 1. Anthropic Messages API (JSON + SSE streaming)
      if (url.pathname === '/v1/messages') {
        const model = typeof body.model === 'string' ? body.model : 'claude-opus-5-5';
        const text = JSON.stringify({ ok: true, provider: 'anthropic', turn: isWarmTurn ? 2 : 1 });
        const usage = {
          input_tokens: rawPromptTokens,
          output_tokens: outputTokens,
          cache_creation_input_tokens: cacheWriteTokens,
          cache_read_input_tokens: cacheReadTokens,
        };
        if (wantsStream) {
          return sseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `msg_mock_${requests}`, type: 'message', role: 'assistant', model, content: [], usage: { ...usage, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          ]);
        }
        return Response.json({
          id: `msg_mock_${requests}`,
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text }],
          stop_reason: 'end_turn',
          usage,
        });
      }

      // 2. OpenAI / xAI / OpenRouter Chat Completions API (JSON + SSE streaming)
      if (url.pathname === '/v1/chat/completions') {
        const model = typeof body.model === 'string' ? body.model : 'gpt-6.2-sol';
        const orPin = Object.prototype.hasOwnProperty.call(OPENROUTER_MODELS, model) ? OPENROUTER_MODELS[model] : undefined;
        const mockProvider = orPin ? 'openrouter' : model.startsWith('grok-') ? 'xai' : 'openai';
        const promptTotal = rawPromptTokens + cacheReadTokens;
        const text = JSON.stringify({ ok: true, provider: mockProvider, turn: isWarmTurn ? 2 : 1 });
        const usage = {
          prompt_tokens: promptTotal,
          completion_tokens: outputTokens,
          total_tokens: promptTotal + outputTokens,
          prompt_tokens_details: {
            cached_tokens: cacheReadTokens,
          },
        };
        const pinFields = orPin
          ? { provider: orPin.served, ...(orPin.service_tier ? { service_tier: orPin.service_tier } : {}) }
          : {};
        const reqId = orPin ? `gen-mock-${requests}` : `chatcmpl_mock_${requests}`;
        if (wantsStream) {
          return sseResponse([
            `data: ${JSON.stringify({ id: reqId, ...pinFields, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
            `data: ${JSON.stringify({ id: reqId, ...pinFields, object: 'chat.completion.chunk', model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
            'data: [DONE]\n\n',
          ]);
        }
        return Response.json({
          id: reqId,
          ...pinFields,
          object: 'chat.completion',
          model,
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: text,
              },
              finish_reason: 'stop',
            },
          ],
          usage,
        });
      }

      // 3. OpenAI / xAI / OpenRouter Responses API (JSON + SSE streaming)
      if (url.pathname === '/v1/responses') {
        const model = typeof body.model === 'string' ? body.model : 'gpt-6.2-sol';
        const orPin = Object.prototype.hasOwnProperty.call(OPENROUTER_MODELS, model) ? OPENROUTER_MODELS[model] : undefined;
        const mockProvider = orPin ? 'openrouter' : model.startsWith('grok-') ? 'xai' : 'openai';
        const promptTotal = rawPromptTokens + cacheReadTokens;
        const text = JSON.stringify({ ok: true, provider: mockProvider, turn: isWarmTurn ? 2 : 1 });
        const usage = {
          input_tokens: promptTotal,
          output_tokens: outputTokens,
          input_tokens_details: {
            cached_tokens: cacheReadTokens,
          },
        };
        const responseObj = {
          id: orPin ? `gen-mock-${requests}` : `resp_mock_${requests}`,
          ...(orPin ? { provider: orPin.served } : {}),
          object: 'response',
          model,
          status: 'completed',
          output: [
            {
              type: 'message',
              role: 'assistant',
              content: [{ type: 'output_text', text }],
            },
          ],
          usage,
        };
        if (wantsStream) {
          return sseResponse([
            `event: response.completed\ndata: ${JSON.stringify({ type: 'response.completed', response: responseObj })}\n\n`,
          ]);
        }
        return Response.json(responseObj);
      }

      // 4. Google Gemini generateContent / streamGenerateContent API
      const geminiMatch = url.pathname.match(/^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/);
      if (geminiMatch) {
        const promptTotal = rawPromptTokens + cacheReadTokens;
        const payload = {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [{ text: JSON.stringify({ ok: true, provider: 'google', turn: isWarmTurn ? 2 : 1 }) }],
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: {
            promptTokenCount: promptTotal,
            candidatesTokenCount: outputTokens,
            totalTokenCount: promptTotal + outputTokens,
            cachedContentTokenCount: cacheReadTokens,
          },
        };
        if (geminiMatch[2] === 'streamGenerateContent') {
          return sseResponse([`data: ${JSON.stringify(payload)}\n\n`]);
        }
        return Response.json(payload);
      }

      return Response.json({ error: { message: `mock upstream has no route ${url.pathname}` } }, { status: 404 });
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    stop: () => {
      server.stop(true);
    },
    requestCount: () => requests,
  };
}

export function resolveModelProvider(canonicalModel: string): ProviderName | null {
  const idx = canonicalModel.indexOf(':');
  if (idx <= 0) return null;
  const prov = canonicalModel.slice(0, idx) as ProviderName;
  return SUPPORTED_PROVIDERS.includes(prov) && prov in KEY_ENV ? prov : null;
}

export function validateCanonicalModel(canonicalModel: string): { ok: boolean; error?: string } {
  const prov = resolveModelProvider(canonicalModel);
  if (!prov) {
    return {
      ok: false,
      error: `model "${canonicalModel}" must use a supported quick-eval provider prefix (${SUPPORTED_PROVIDERS.join(', ')}; for example anthropic:claude-opus-5-6, openai:gpt-6.2-sol, google:gemini-4-neon, xai:grok-4.7, or openrouter:meta/muse-spark-1.3)`,
    };
  }
  const priced = canonicalLookup(canonicalModel);
  if (!priced) {
    return {
      ok: false,
      error: `model "${canonicalModel}" is not in runner/pricing/model-pricing.ts; the metering proxy fails closed on unpriced models`,
    };
  }
  if (prov === 'openrouter') {
    const bare = canonicalModel.slice(canonicalModel.indexOf(':') + 1);
    if (!Object.prototype.hasOwnProperty.call(OPENROUTER_MODELS, bare)) {
      return {
        ok: false,
        error: `OpenRouter model "${canonicalModel}" is not pinned in runner/proxy/metering-proxy.ts OPENROUTER_MODELS (pinned: ${Object.keys(OPENROUTER_MODELS).map((m) => 'openrouter:' + m).join(', ')})`,
      };
    }
  }
  return { ok: true };
}

export interface StartQuickEvalProxyOptions {
  outDir: string;
  runId: string;
  capUsd: number;
  model: string;
  mock: boolean;
  maxOutputTokens?: number;
  hostEnv?: Record<string, string | undefined>;
}

export interface QuickEvalProxySession {
  runId: string;
  port: number;
  baseUrl: string;
  ledgerPath: string;
  usageLogPath: string;
  allowModels: string[];
  bindTask: (taskSlug: string) => Promise<TaskProxyBinding>;
  finalizeTask: (slot: string, key: string) => Promise<TaskMeterSummary>;
  stopAndReconcile: () => LedgerReconciliation;
}

export function startQuickEvalProxy(options: StartQuickEvalProxyOptions): QuickEvalProxySession {
  if (!Number.isFinite(options.capUsd) || options.capUsd <= 0) {
    throw new Error('--cap must be a positive USD number');
  }
  const modelCheck = validateCanonicalModel(options.model);
  if (!modelCheck.ok) {
    throw new Error(modelCheck.error);
  }

  const budgetDir = join(options.outDir, 'budget');
  mkdirSync(budgetDir, { recursive: true });
  const ledgerPath = join(budgetDir, 'ledger.sqlite');
  const usageLogPath = join(options.outDir, 'proxy-usage.ndjson');
  const controlToken = `qectl-${randomBytes(16).toString('hex')}`;
  const maxOutputTokens =
    options.maxOutputTokens ?? (options.mock ? DEFAULT_MOCK_MAX_OUTPUT_TOKENS : DEFAULT_LIVE_MAX_OUTPUT_TOKENS);

  // Enforce identical single-model allowlist in --mock and live runs so wrappers ignoring QUICK_EVAL_MODEL fail early.
  const allowModels = [options.model];

  let mockUpstream: MockUpstreamHandle | null = null;
  let upstreamMap: Partial<Record<ProviderName, string>> = {};
  let proxyEnv: Record<string, string | undefined>;

  if (options.mock) {
    mockUpstream = startMockUpstream();
    upstreamMap = {
      anthropic: mockUpstream.url,
      openai: mockUpstream.url,
      google: mockUpstream.url,
      xai: mockUpstream.url,
      openrouter: mockUpstream.url,
    };
    proxyEnv = Object.fromEntries(
      (['anthropic', 'openai', 'google', 'xai', 'openrouter'] as const).map((provider) => [KEY_ENV[provider], 'mock']),
    );
  } else {
    const sourceEnv = options.hostEnv ?? process.env;
    const prov = resolveModelProvider(options.model)!;
    const requiredEnv = KEY_ENV[prov];
    if (!sourceEnv[requiredEnv]) {
      throw new Error(
        `missing ${requiredEnv} for live model ${options.model}; set ${requiredEnv} or run with --mock / --dry-run`,
      );
    }
    proxyEnv = { [requiredEnv]: sourceEnv[requiredEnv]! };
  }

  const proxy: MeteringProxy = startLeaseProxy(
    {
      host: '127.0.0.1',
      port: 0,
      ledger: ledgerPath,
      leaseUsd: options.capUsd,
      runId: options.runId,
      usageLog: usageLogPath,
      allowModels,
      maxOutputTokens,
      forbiddenMarkers: [],
      streaming: 'meter',
      upstream: upstreamMap,
      newRun: false,
      allowLeaseGrow: false,
      controlToken,
      freeCountTokens: false,
      ablationLog: null,
      logSections: false,
      portFile: null,
      refuseHostedTools: true,
      captureBodies: null,
      captureMaxBytes: null,
      routeTexts: null,
      googleVia: null,
      reservationWaitMs: 60_000,
    },
    proxyEnv,
  );

  const baseUrl = `http://127.0.0.1:${proxy.port}`;
  const control = new ProxyControl(baseUrl, controlToken);
  let stopped = false;
  let totalUndrainedRequests = 0;
  let totalMeteringErrors = 0;

  const readKeyLines = (key: string): UsageLine[] => {
    if (!existsSync(usageLogPath)) return [];
    const lines: UsageLine[] = [];
    for (const raw of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!raw.trim()) continue;
      try {
        const parsed = JSON.parse(raw) as UsageLine;
        if (parsed.key === key) lines.push(parsed);
      } catch {
        // Ignore truncated trailing line if any.
      }
    }
    return lines;
  };

  return {
    runId: options.runId,
    port: proxy.port,
    baseUrl,
    ledgerPath,
    usageLogPath,
    allowModels,

    async bindTask(taskSlug: string): Promise<TaskProxyBinding> {
      const nonce = randomBytes(4).toString('hex');
      const slot = `${taskSlug.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 32)}-${nonce}`;
      const key = `${options.runId}:${taskSlug}:${nonce}`;
      const token = `qe-slot-${randomBytes(16).toString('hex')}`;
      await control.bind(slot, key, token, allowModels);
      return {
        slot,
        key,
        token,
        env: {
          OPENAI_BASE_URL: `${baseUrl}/${slot}/openai/v1`,
          ANTHROPIC_BASE_URL: `${baseUrl}/${slot}/anthropic`,
          GEMINI_BASE_URL: `${baseUrl}/${slot}/google`,
          GOOGLE_GEMINI_BASE_URL: `${baseUrl}/${slot}/google`,
          XAI_BASE_URL: `${baseUrl}/${slot}/xai/v1`,
          OPENROUTER_BASE_URL: `${baseUrl}/${slot}/openrouter/v1`,
          OPENAI_API_KEY: token,
          ANTHROPIC_API_KEY: token,
          GEMINI_API_KEY: token,
          XAI_API_KEY: token,
          OPENROUTER_API_KEY: token,
        },
      };
    },

    async finalizeTask(slot: string, key: string): Promise<TaskMeterSummary> {
      try {
        await control.unbind(slot);
      } catch {
        // Slot may already be unbound if proxy is shutting down.
      }
      const meter = await control.finalize(key);
      const undrainedRequests = Number(meter.undrained ?? 0);
      const meteringErrors = Number((meter as { metering_errors?: number }).metering_errors ?? 0);
      totalUndrainedRequests += undrainedRequests;
      totalMeteringErrors += meteringErrors;
      const lines = readKeyLines(key);

      let forwarded = 0;
      let refused = 0;
      let capRefused = 0;
      let failed = 0;
      let servedElsewhere = 0;
      let openrouterLimitCount = 0;
      let openrouterLimitSource: string | null = null;
      let unaccountedContextRequests = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let cacheReadTokens = 0;
      let cacheWriteTokens = 0;
      let maxInputTokens = 0;
      let usdReserved = 0;
      let capRefusalReason: string | null = null;
      const models = new Set<string>();

      for (const line of lines) {
        if (line.model) models.add(`${line.provider}:${line.model}`);
        if (line.outcome === 'forwarded') {
          forwarded++;
          if (line.served_elsewhere) servedElsewhere++;
          if (line.openrouter_limit_source) {
            openrouterLimitCount++;
            if (!openrouterLimitSource) openrouterLimitSource = line.openrouter_limit_source;
          }
          // budget-ledger.ts usageCost() already normalizes input_tokens to include Anthropic
          // cache_creation_input_tokens and cache_read_input_tokens; cache_write_1h_tokens is a
          // subset of cache_write_tokens. Never add cached tokens on top of input_tokens again.
          const inTok = Number(line.input_tokens ?? 0);
          const outTok = Number(line.output_tokens ?? 0);
          const readTok = Number(line.cached_tokens ?? 0);
          const writeTok = Number(line.cache_write_tokens ?? 0);
          const totalReqInput = Math.max(inTok, readTok);
          inputTokens += totalReqInput;
          outputTokens += outTok;
          cacheReadTokens += readTok;
          cacheWriteTokens += writeTok;
          if (totalReqInput > maxInputTokens) maxInputTokens = totalReqInput;
          if (line.usage_unknown || totalReqInput <= 0) {
            unaccountedContextRequests++;
          }
          if (line.usage_unknown) usdReserved += Number(line.actual_usd ?? 0);
        } else if (line.outcome === 'refused') {
          refused++;
          if (isCapRefusal(line)) {
            capRefused++;
            if (!capRefusalReason) capRefusalReason = line.reason ?? 'HTTP 402 spend cap reached';
          }
        } else if (line.outcome === 'failed') {
          failed++;
          usdReserved += Number(line.actual_usd ?? 0);
        }
      }

      const cacheHitRate = inputTokens > 0 ? Math.min(1, cacheReadTokens / inputTokens) : 0;

      return {
        requests: lines.length,
        forwarded,
        refused,
        capRefused,
        failed,
        undrainedRequests,
        meteringErrors,
        servedElsewhere,
        openrouterLimitCount,
        openrouterLimitSource,
        unaccountedContextRequests,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        cacheHitRate,
        maxInputTokens,
        usd: meter.usd,
        usdReserved,
        models: [...models].sort(),
        capRefusalReason,
      };
    },

    stopAndReconcile(): LedgerReconciliation {
      if (!stopped) {
        stopped = true;
        try {
          proxy.stop();
        } finally {
          mockUpstream?.stop();
        }
        try {
          closeRun(ledgerPath, options.runId);
        } catch {
          // Run may already be closed.
        }
      }

      const status = ledgerStatus({ ledgerPath, runId: options.runId });
      const verify = verifyLedger(ledgerPath);

      let usageLogSumUsd = 0;
      let totalRequests = 0;
      let capRefusals = 0;
      if (existsSync(usageLogPath)) {
        for (const raw of readFileSync(usageLogPath, 'utf8').split('\n')) {
          if (!raw.trim()) continue;
          try {
            const line = JSON.parse(raw) as UsageLine;
            if (!line.key.startsWith(`${options.runId}:`)) continue;
            totalRequests++;
            usageLogSumUsd += Number(line.actual_usd ?? 0);
            if (isCapRefusal(line)) {
              capRefusals++;
            }
          } catch {
            // Ignore malformed line.
          }
        }
      }

      const settledUsd = status.run?.settled_usd ?? 0;
      const committedUsd = status.run?.committed_usd ?? 0;
      const reconcileDeltaUsd = Math.abs(settledUsd - usageLogSumUsd);

      const problems = [...verify.problems];
      if (totalUndrainedRequests > 0) {
        problems.push(`${totalUndrainedRequests} in-flight proxy request(s) remained undrained at finalize`);
      }
      if (totalMeteringErrors > 0) {
        problems.push(`${totalMeteringErrors} proxy metering error(s) fell back to reservation charging`);
      }

      return {
        ledgerPath,
        usageLogPath,
        runId: options.runId,
        capUsd: options.capUsd,
        settledUsd,
        committedUsd,
        usageLogSumUsd,
        reconcileDeltaUsd,
        withinCap: committedUsd <= options.capUsd + 1e-6 && settledUsd <= options.capUsd + 1e-6,
        ledgerVerified: verify.ok && totalUndrainedRequests === 0 && totalMeteringErrors === 0,
        ledgerProblems: problems,
        totalRequests,
        capRefusals,
        undrainedRequests: totalUndrainedRequests,
        meteringErrors: totalMeteringErrors,
      };
    },
  };
}
