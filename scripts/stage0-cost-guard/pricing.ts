/**
 * Strict fail-closed pricing calculator backed directly by
 * runner/pricing/model-pricing.ts (prices-2026-12-11.json).
 *
 * Unknown model IDs, missing price entries, or invalid/NaN/negative token
 * counts always fail closed; zero fallback prices are permitted.
 */

import {
  canonicalLookup,
  priceAtPromptSize,
  priceTableIdentity,
  type ModelPricing,
} from '../../runner/pricing/model-pricing.ts';
import { Stage0StoppedError, type TokenUsage } from './types.ts';

export const MICRODOLLAR = 1_000_000;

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
  const dearestInputRate = Math.max(tier.input, tier.cache_write ?? tier.input);
  const rawUsd = (maxIn * dearestInputRate + maxOut * tier.output) / 1_000_000;
  return ceilMicroUsd(rawUsd);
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

  const totalPromptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const tier = priceAtPromptSize(pricing, totalPromptTokens);
  const inputRate = tier.input;
  const outputRate = tier.output;
  const cacheReadRate = tier.cache_read ?? tier.input;
  const cacheWriteRate = tier.cache_write ?? tier.input;

  const rawUsd =
    (inputTokens * inputRate +
      outputTokens * outputRate +
      cacheReadTokens * cacheReadRate +
      cacheWriteTokens * cacheWriteRate) /
    1_000_000;

  return {
    usd: ceilMicroUsd(rawUsd),
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
  };
}
