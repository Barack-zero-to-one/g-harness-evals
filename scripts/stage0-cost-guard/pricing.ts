/**
 * Strict fail-closed pricing calculator backed directly by
 * runner/pricing/model-pricing.ts (prices-2026-12-11.json).
 *
 * Unknown model IDs, missing price entries, or invalid/NaN/negative token
 * counts always fail closed; zero fallback prices are permitted.
 */

import {
  ANTHROPIC_CACHE_WRITE_1H_MULT,
  canonicalLookup,
  priceAtPromptSize,
  priceTableIdentity,
  type ModelPricing,
} from '../../runner/pricing/model-pricing.ts';
import {
  Stage0BudgetExceededError,
  Stage0StoppedError,
  type AnthropicRequestUpperBound,
  type TokenUsage,
} from './types.ts';

export const MICRODOLLAR = 1_000_000;

/** Protocol/framing token margin added above raw UTF-8 request byte count. */
export const INPUT_TOKEN_FRAMING_MARGIN = 1024;

/** Google Gemini synchronous combined output + thinking token hardware ceiling. */
export const GEMINI_HARD_MAX_OUTPUT_TOKENS = 65_536;

/** OpenAI Responses API hardware output ceiling for frontier reasoning models. */
export const OPENAI_RESPONSES_HARD_MAX_OUTPUT_TOKENS = 128_000;

/** Round UP to the nearest microdollar so reservations and charges never undercount. */
export function ceilMicroUsd(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-COST', `invalid non-finite or negative USD value: ${String(usd)}`);
  }
  return Math.ceil(Math.round(usd * 1e9) / 1e3) / MICRODOLLAR;
}

export function roundMicroUsd(usd: number): number {
  if (!Number.isFinite(usd)) {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-COST', `invalid non-finite USD value: ${String(usd)}`);
  }
  return Math.round(usd * MICRODOLLAR) / MICRODOLLAR;
}

export function getPricingTableIdentity(): { file: string; sha256: string } {
  return priceTableIdentity();
}

export function assertFiniteNonNegInt(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
    throw new Stage0StoppedError(
      'HE-STAGE0-UNKNOWN-COST',
      `invalid token count for ${name}: expected non-negative integer, got ${String(value)}`,
    );
  }
  return value;
}

export function assertFiniteNonNegUsd(name: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Stage0StoppedError(
      'HE-STAGE0-UNKNOWN-COST',
      `invalid USD amount for ${name}: expected finite non-negative number, got ${String(value)}`,
    );
  }
  return value;
}

/**
 * Look up a canonical provider:model row from runner/pricing/prices-2026-12-11.json.
 * Refuses any unknown model ID or bare ID without an explicit price entry.
 */
export function lookupStrictModelPrice(modelId: string): ModelPricing {
  if (typeof modelId !== 'string' || !modelId.includes(':') || modelId.trim() !== modelId) {
    throw new Stage0StoppedError(
      'HE-STAGE0-UNKNOWN-PRICE',
      `unknown or malformed model id ${JSON.stringify(modelId)}: expected canonical provider:model in price table`,
    );
  }
  const pricing = canonicalLookup(modelId);
  if (!pricing) {
    throw new Stage0StoppedError(
      'HE-STAGE0-UNKNOWN-PRICE',
      `unpriced model ${JSON.stringify(modelId)}: no canonical row in ${priceTableIdentity().file}`,
    );
  }
  return pricing;
}

/**
 * Compute conservative worst-case API reservation USD for one call.
 * Prices input at the dearest applicable input/cache-write rate and output at
 * the full output token ceiling, rounded UP to the microdollar.
 */
export function computeWorstCaseReservationUsd(input: {
  modelId: string;
  maxInputTokens: number;
  maxOutputTokens: number;
}): number {
  const pricing = lookupStrictModelPrice(input.modelId);
  const maxIn = assertFiniteNonNegInt('maxInputTokens', input.maxInputTokens);
  const maxOut = assertFiniteNonNegInt('maxOutputTokens', input.maxOutputTokens);
  if (maxOut < 1) {
    throw new Stage0StoppedError(
      'HE-STAGE0-UNKNOWN-COST',
      `maxOutputTokens must be >= 1 to bound worst-case reservation (got ${maxOut})`,
    );
  }
  const tier = priceAtPromptSize(pricing, maxIn);
  const dearestInputRate = Math.max(tier.input, tier.cache_write ?? 0, tier.cache_read ?? 0);
  const rawUsd = (maxIn * dearestInputRate + maxOut * tier.output) / 1_000_000;
  return ceilMicroUsd(rawUsd);
}

function findDisallowedCacheTtl(value: unknown, depth = 0): string | null {
  if (depth > 32 || value === null || value === undefined || typeof value !== 'object') {
    return null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findDisallowedCacheTtl(item, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  if (obj.cache_control && typeof obj.cache_control === 'object' && !Array.isArray(obj.cache_control)) {
    const cc = obj.cache_control as Record<string, unknown>;
    if (cc.ttl !== undefined && cc.ttl !== null && cc.ttl !== '5m') {
      return String(cc.ttl);
    }
  }
  for (const child of Object.values(obj)) {
    const hit = findDisallowedCacheTtl(child, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function findHostedServerTool(body: Record<string, unknown>): string | null {
  if (!Array.isArray(body.tools)) return null;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== 'object') continue;
    const t = String((tool as Record<string, unknown>).type ?? '');
    if (t && t !== 'custom') {
      return t;
    }
  }
  return null;
}

/**
 * Theorem-level pre-dispatch upper bound for a raw Anthropic Messages POST body:
 *   - Rejects invalid JSON, missing/non-positive/over-cap max_tokens, non-5m
 *     cache_control.ttl (e.g. 1h 2x input tier), and provider-hosted server tools.
 *   - Rejects unknown/unpriced models with Stage0StoppedError (HE-STAGE0-UNKNOWN-PRICE).
 *   - Bounds input_tokens <= Buffer.byteLength(rawBody, 'utf8') + 1024 (no BPE
 *     tokenizer can emit > 1 token per UTF-8 byte, plus 1024 framing margin).
 *   - Prices every input token at max(input, cache_write, cache_read) and every
 *     output token (including Anthropic thinking tokens inside max_tokens) at output rate.
 */
export function computeAnthropicRequestUpperBound(
  rawBody: Buffer | string,
  limits: {
    allowedModels: readonly string[];
    maxOutputTokensPerCall: number;
  },
): AnthropicRequestUpperBound {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const rawBodyBytes = buf.byteLength;
  if (rawBodyBytes === 0) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'empty request body refused before dispatch');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      `malformed JSON request body refused before dispatch: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'request body must be a JSON object');
  }
  const body = parsed as Record<string, unknown>;

  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-PRICE', 'missing model field in request body');
  }
  const rawModel = body.model.trim();
  const modelId = rawModel.includes(':') ? rawModel : `anthropic:${rawModel}`;

  // Strictly lookup model price FIRST so unknown/unpriced models trigger permanent STOP latch.
  const pricing = lookupStrictModelPrice(modelId);

  if (!limits.allowedModels.includes(modelId)) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-MODEL-REFUSED',
      `model ${modelId} is not in allowlisted models [${limits.allowedModels.join(', ')}]`,
    );
  }

  const maxTokens = body.max_tokens;
  if (typeof maxTokens !== 'number' || !Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `request max_tokens must be a positive integer (got ${String(maxTokens)})`,
    );
  }
  if (maxTokens > limits.maxOutputTokensPerCall) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `request max_tokens=${maxTokens} exceeds locked cap ${limits.maxOutputTokensPerCall}`,
    );
  }

  const badTtl = findDisallowedCacheTtl(body);
  if (badTtl !== null) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-CACHE-TTL-REFUSED',
      `disallowed cache_control.ttl=${JSON.stringify(badTtl)}: only 5m ephemeral caching is permitted under the locked rate bound`,
    );
  }

  const hostedTool = findHostedServerTool(body);
  if (hostedTool !== null) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-HOSTED-TOOL-REFUSED',
      `provider-hosted server tool ${JSON.stringify(hostedTool)} is refused before dispatch`,
    );
  }

  const inputTokensUpperBound = rawBodyBytes + INPUT_TOKEN_FRAMING_MARGIN;
  const tier = priceAtPromptSize(pricing, inputTokensUpperBound);
  const inputRateUpperBoundPerMtok = Math.max(tier.input, tier.cache_write ?? 0, tier.cache_read ?? 0);
  const outputRatePerMtok = tier.output;
  const maxPossibleCallUsd = ceilMicroUsd(
    (inputTokensUpperBound * inputRateUpperBoundPerMtok + maxTokens * outputRatePerMtok) / 1_000_000,
  );

  return {
    modelId,
    rawBodyBytes,
    inputTokensUpperBound,
    maxOutputTokens: maxTokens,
    inputRateUpperBoundPerMtok,
    outputRatePerMtok,
    maxPossibleCallUsd,
  };
}

const GOOGLE_HOSTED_TOOL_KEYS = [
  'googleSearch',
  'google_search',
  'googleSearchRetrieval',
  'google_search_retrieval',
  'codeExecution',
  'code_execution',
  'urlContext',
  'url_context',
  'googleMaps',
  'google_maps',
  'fileSearch',
  'file_search',
];

function findGoogleHostedServerTool(body: Record<string, unknown>): string | null {
  if (!Array.isArray(body.tools)) return null;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
    const obj = tool as Record<string, unknown>;
    for (const key of GOOGLE_HOSTED_TOOL_KEYS) {
      if (obj[key] !== undefined && obj[key] !== null) {
        return key;
      }
    }
  }
  return null;
}

/**
 * Theorem-level pre-dispatch upper bound for a raw Google Gemini generateContent /
 * streamGenerateContent POST body:
 *   - Rejects invalid JSON, disallowed/unpriced models (Stage0StoppedError),
 *     candidateCount > 1, provider-hosted tools (Google Search/Maps/Code Execution/URL Context),
 *     and missing/non-positive/over-cap generationConfig.maxOutputTokens or thinkingBudget.
 *   - Bounds input_tokens <= Buffer.byteLength(rawBody, 'utf8') + 1024 at dearest input rate.
 *   - Prices combined output + thinking tokens at max(maxOutputTokens, explicitThinkingBudget)
 *     multiplied by tier.output (rounded UP to the microdollar).
 */
export function computeGoogleRequestUpperBound(
  rawBody: Buffer | string,
  limits: {
    modelFromPath: string;
    allowedModels: readonly string[];
    maxOutputTokensPerCall: number;
  },
): AnthropicRequestUpperBound {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const rawBodyBytes = buf.byteLength;
  if (rawBodyBytes === 0) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'empty request body refused before dispatch');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      `malformed JSON request body refused before dispatch: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'request body must be a JSON object');
  }
  const body = parsed as Record<string, unknown>;

  const rawModel = limits.modelFromPath.trim();
  if (!rawModel) {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-PRICE', 'missing Gemini model name in request path');
  }
  const modelId = rawModel.includes(':') ? rawModel : `google:${rawModel}`;

  // Strictly lookup model price FIRST so unpriced models trigger permanent STOP latch.
  const pricing = lookupStrictModelPrice(modelId);

  if (!limits.allowedModels.includes(modelId)) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-MODEL-REFUSED',
      `model ${modelId} is not in allowlisted models [${limits.allowedModels.join(', ')}]`,
    );
  }

  const hostedTool = findGoogleHostedServerTool(body);
  if (hostedTool !== null) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-HOSTED-TOOL-REFUSED',
      `provider-hosted Google tool ${JSON.stringify(hostedTool)} is refused before dispatch`,
    );
  }

  const genRaw = (body.generationConfig ?? body.generation_config) as Record<string, unknown> | undefined;
  const gen = genRaw && typeof genRaw === 'object' && !Array.isArray(genRaw) ? genRaw : {};

  const candCount = gen.candidateCount ?? gen.candidate_count;
  if (candCount !== undefined && candCount !== 1) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      `multi-candidate Gemini request candidateCount=${String(candCount)} is refused`,
    );
  }

  const rawMaxOut = gen.maxOutputTokens ?? gen.max_output_tokens;
  if (typeof rawMaxOut !== 'number' || !Number.isInteger(rawMaxOut) || rawMaxOut < 1) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `Gemini generationConfig.maxOutputTokens must be a positive integer (got ${String(rawMaxOut)})`,
    );
  }
  const effectiveCap = Math.min(limits.maxOutputTokensPerCall, GEMINI_HARD_MAX_OUTPUT_TOKENS);
  if (rawMaxOut > effectiveCap) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `Gemini maxOutputTokens=${rawMaxOut} exceeds locked cap ${effectiveCap}`,
    );
  }

  const tcRaw = (gen.thinkingConfig ?? gen.thinking_config) as Record<string, unknown> | undefined;
  const tc = tcRaw && typeof tcRaw === 'object' && !Array.isArray(tcRaw) ? tcRaw : {};
  const tbRaw = tc.thinkingBudget ?? tc.thinking_budget;
  let explicitThinkingBudget = 0;
  if (tbRaw !== undefined && tbRaw !== null) {
    if (typeof tbRaw !== 'number' || !Number.isInteger(tbRaw) || tbRaw < 0) {
      throw new Stage0BudgetExceededError(
        'HE-STAGE0-OUTPUT-CAP',
        `Gemini thinkingBudget must be a non-negative integer (got ${String(tbRaw)})`,
      );
    }
    if (tbRaw > effectiveCap) {
      throw new Stage0BudgetExceededError(
        'HE-STAGE0-OUTPUT-CAP',
        `Gemini thinkingBudget=${tbRaw} exceeds locked cap ${effectiveCap}`,
      );
    }
    explicitThinkingBudget = tbRaw;
  }

  const maxOutputTokens = Math.max(rawMaxOut, explicitThinkingBudget);
  const inputTokensUpperBound = rawBodyBytes + INPUT_TOKEN_FRAMING_MARGIN;
  const tier = priceAtPromptSize(pricing, inputTokensUpperBound);
  const inputRateUpperBoundPerMtok = Math.max(tier.input, tier.cache_write ?? 0, tier.cache_read ?? 0);
  const outputRatePerMtok = tier.output;
  const maxPossibleCallUsd = ceilMicroUsd(
    (inputTokensUpperBound * inputRateUpperBoundPerMtok + maxOutputTokens * outputRatePerMtok) / 1_000_000,
  );

  return {
    modelId,
    rawBodyBytes,
    inputTokensUpperBound,
    maxOutputTokens,
    inputRateUpperBoundPerMtok,
    outputRatePerMtok,
    maxPossibleCallUsd,
  };
}

const OPENAI_HOSTED_TOOL_TYPES = new Set([
  'web_search',
  'web_search_preview',
  'web_search_preview_2025_03_11',
  'file_search',
  'code_interpreter',
  'computer_use_preview',
  'image_generation',
  'mcp',
]);

function findOpenAiHostedServerTool(body: Record<string, unknown>): string | null {
  if (!Array.isArray(body.tools)) return null;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) continue;
    const t = String((tool as Record<string, unknown>).type ?? '').trim();
    if (t && t !== 'function' && (OPENAI_HOSTED_TOOL_TYPES.has(t) || t !== 'custom')) {
      return t;
    }
  }
  return null;
}

/**
 * Theorem-level pre-dispatch upper bound for a raw OpenAI Responses API POST body
 * (`POST /<slot>/openai/v1/responses`):
 *   - Rejects invalid JSON, missing/unpriced/disallowed model (Stage0StoppedError),
 *     previous_response_id chaining, provider-hosted tools (web_search, file_search,
 *     code_interpreter, etc.), and missing/non-positive/over-cap max_output_tokens.
 *   - Bounds input_tokens <= Buffer.byteLength(rawBody, 'utf8') + 1024 and applies
 *     long_prompt pricing automatically via priceAtPromptSize (>272,000 tokens for
 *     openai:gpt-6.3-astra: $16/$60/$20/$0.80 vs $8/$40/$10/$0.40 standard).
 *   - Prices every input token at max(tier.input, tier.cache_write, tier.cache_read)
 *     and every output/reasoning token at tier.output (rounded UP to microdollar).
 */
export function computeOpenAiResponsesRequestUpperBound(
  rawBody: Buffer | string,
  limits: {
    allowedModels: readonly string[];
    maxOutputTokensPerCall: number;
  },
): AnthropicRequestUpperBound {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const rawBodyBytes = buf.byteLength;
  if (rawBodyBytes === 0) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'empty OpenAI Responses body refused before dispatch');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (err) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      `malformed JSON OpenAI Responses body refused: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Stage0BudgetExceededError('HE-STAGE0-REQ-INVALID', 'OpenAI Responses body must be a JSON object');
  }
  const body = parsed as Record<string, unknown>;

  if (typeof body.model !== 'string' || !body.model.trim()) {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-PRICE', 'missing model field in OpenAI Responses body');
  }
  const rawModel = body.model.trim();
  const modelId = rawModel.includes(':') ? rawModel : `openai:${rawModel}`;

  // Strictly lookup model price FIRST so unknown/unpriced models latch STOPPED.
  const pricing = lookupStrictModelPrice(modelId);

  if (!limits.allowedModels.includes(modelId)) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-MODEL-REFUSED',
      `model ${modelId} is not in allowlisted models [${limits.allowedModels.join(', ')}]`,
    );
  }

  if (body.store !== false) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      `OpenAI Responses request must explicitly set store: false (got ${JSON.stringify(body.store ?? null)}; missing or true refused fail-closed)`,
    );
  }

  if (body.previous_response_id !== undefined && body.previous_response_id !== null) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-REQ-INVALID',
      'OpenAI Responses previous_response_id is forbidden (stateless per-call metering required)',
    );
  }

  const hostedTool = findOpenAiHostedServerTool(body);
  if (hostedTool !== null) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-HOSTED-TOOL-REFUSED',
      `provider-hosted OpenAI tool ${JSON.stringify(hostedTool)} is refused before dispatch`,
    );
  }

  const maxOut = body.max_output_tokens;
  if (typeof maxOut !== 'number' || !Number.isInteger(maxOut) || maxOut < 1) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `OpenAI Responses max_output_tokens must be a positive integer (got ${String(maxOut)})`,
    );
  }
  const effectiveCap = Math.min(limits.maxOutputTokensPerCall, OPENAI_RESPONSES_HARD_MAX_OUTPUT_TOKENS);
  if (maxOut > effectiveCap) {
    throw new Stage0BudgetExceededError(
      'HE-STAGE0-OUTPUT-CAP',
      `OpenAI Responses max_output_tokens=${maxOut} exceeds locked cap ${effectiveCap}`,
    );
  }

  const inputTokensUpperBound = rawBodyBytes + INPUT_TOKEN_FRAMING_MARGIN;
  const tier = priceAtPromptSize(pricing, inputTokensUpperBound);
  const inputRateUpperBoundPerMtok = Math.max(tier.input, tier.cache_write ?? 0, tier.cache_read ?? 0);
  const outputRatePerMtok = tier.output;
  const maxPossibleCallUsd = ceilMicroUsd(
    (inputTokensUpperBound * inputRateUpperBoundPerMtok + maxOut * outputRatePerMtok) / 1_000_000,
  );

  return {
    modelId,
    rawBodyBytes,
    inputTokensUpperBound,
    maxOutputTokens: maxOut,
    inputRateUpperBoundPerMtok,
    outputRatePerMtok,
    maxPossibleCallUsd,
  };
}

/**
 * Compute exact settled API cost USD from provider-reported token counts.
 * Fails closed on any missing, NaN, null, undefined, non-integer, or negative count.
 */
export function computeSettledApiCostUsd(input: {
  modelId: string;
  usage: TokenUsage | null | undefined;
}): {
  usd: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_write_1h_tokens: number;
} {
  const pricing = lookupStrictModelPrice(input.modelId);
  if (!input.usage || typeof input.usage !== 'object') {
    throw new Stage0StoppedError('HE-STAGE0-UNKNOWN-COST', 'missing usage object on settlement');
  }
  const inputTokens = assertFiniteNonNegInt('usage.input_tokens', input.usage.input_tokens);
  const outputTokens = assertFiniteNonNegInt('usage.output_tokens', input.usage.output_tokens);
  const cacheReadTokens =
    input.usage.cache_read_tokens === undefined
      ? 0
      : assertFiniteNonNegInt('usage.cache_read_tokens', input.usage.cache_read_tokens);
  const cacheWriteTokens =
    input.usage.cache_write_tokens === undefined
      ? 0
      : assertFiniteNonNegInt('usage.cache_write_tokens', input.usage.cache_write_tokens);
  const cacheWrite1hTokens =
    input.usage.cache_write_1h_tokens === undefined
      ? 0
      : assertFiniteNonNegInt('usage.cache_write_1h_tokens', input.usage.cache_write_1h_tokens);

  const totalPromptTokens = inputTokens + cacheReadTokens + cacheWriteTokens + cacheWrite1hTokens;
  const tier = priceAtPromptSize(pricing, totalPromptTokens);
  const inputRate = tier.input;
  const outputRate = tier.output;
  const cacheReadRate = tier.cache_read ?? tier.input;
  const cacheWriteRate = tier.cache_write ?? tier.input;
  const cacheWrite1hRate = tier.input * ANTHROPIC_CACHE_WRITE_1H_MULT;

  const rawUsd =
    (inputTokens * inputRate +
      outputTokens * outputRate +
      cacheReadTokens * cacheReadRate +
      cacheWriteTokens * cacheWriteRate +
      cacheWrite1hTokens * cacheWrite1hRate) /
    1_000_000;

  return {
    usd: ceilMicroUsd(rawUsd),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    cache_write_1h_tokens: cacheWrite1hTokens,
  };
}
