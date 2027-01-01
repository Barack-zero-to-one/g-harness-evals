import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { OPENROUTER_XAI_REASONING_CEILING, priceRequest, reservationUsd, usageCost, XAI_REASONING_CEILING } from '../runner/ledger/budget-ledger.ts';
import { PRICE_TABLE_FILE, canonicalLookup } from '../runner/pricing/model-pricing.ts';
import { MUSE_CODE_CATALOG, OPENROUTER_MODELS, UPSTREAM } from '../runner/proxy/metering-proxy.ts';
import { perCallReserveUsd, perTrialReserveUsd } from '../scripts/frontier-harbor/plan.ts';

/**
 * prices-2026-12-10 is prices-2026-11-29 with four fetched rows added:
 *  - openrouter:meta/muse-spark-1.3 (Meta endpoint on OpenRouter, $1.25/$4.25, cached $0.15)
 *  - openrouter:x-ai/grok-4.20 (xAI ZDR endpoint on OpenRouter, $1.25/$2.50, cached $0.20, >=200k $2.50/$5.00/$0.40)
 *  - xai:grok-4.20-0309-reasoning and xai:grok-4.20-0309-non-reasoning (xAI global endpoint, same $1.25/$2.50/$0.20 rates).
 * No existing rates changed.
 */
const read = (file: string) => JSON.parse(readFileSync(new URL('../runner/pricing/' + file, import.meta.url), 'utf8')) as { date: string; rows: Record<string, unknown>[] } & Record<string, unknown>;
const key = (r: Record<string, unknown>) => String(r.provider) + ':' + String(r.model);
const ADDED = new Set(['openrouter:meta/muse-spark-1.3', 'openrouter:x-ai/grok-4.20', 'xai:grok-4.20-0309-reasoning', 'xai:grok-4.20-0309-non-reasoning']);

describe('prices-2026-12-10', () => {
  test('is prices-2026-11-29 with the four Muse Spark 1.3 and Grok 4.20 rows added and no existing rates changed', () => {
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-11.json this test accepts every table that has replaced the one it covers
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-10.json this test accepts every table that has replaced the one it covers
    expect(['prices-2026-12-10.json', 'prices-2026-12-11.json', 'prices-2026-12-22.json', 'prices-2026-12-23.json', 'prices-2027-01-01.json']).toContain(PRICE_TABLE_FILE);
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-11-29.json the new table is checked against the table it replaces
    const before = read('prices-2026-11-29.json');
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-10.json this test reads and validates the 2026-12-10 table directly
    const now = read('prices-2026-12-10.json');
    const { date: _was, rows: beforeRows, ...beforeHeader } = before;
    const { date, rows, ...header } = now;
    expect(date).toBe('2026-12-10');
    expect(header).toEqual(beforeHeader);
    expect(rows.filter((r) => !ADDED.has(key(r)))).toEqual(beforeRows);
    expect(rows.filter((r) => ADDED.has(key(r)))).toHaveLength(4);
  });

  test('openrouter:meta/muse-spark-1.3 and openrouter:x-ai/grok-4.20 are pinned in OPENROUTER_MODELS and price cleanly', () => {
    expect(OPENROUTER_MODELS['meta/muse-spark-1.3']).toEqual({ only: 'meta', served: 'Meta' });
    expect(OPENROUTER_MODELS['x-ai/grok-4.20']).toEqual({ only: 'xai/zdr', served: 'xAI' });
    expect(MUSE_CODE_CATALOG.data.map((d) => d.id)).toContain('meta/muse-spark-1.3');
    expect(canonicalLookup('openrouter:meta/muse-spark-1.3')).toEqual({ input: 1.25, output: 4.25, cache_read: 0.15 });
    expect(canonicalLookup('openrouter:x-ai/grok-4.20')).toEqual({ input: 1.25, output: 2.5, cache_read: 0.2, long_prompt: { threshold_tokens: 199_999, input: 2.5, output: 5, cache_read: 0.4 } });
    const musePrice = priceRequest('https://openrouter.ai/api/v1/responses', {
      model: 'meta/muse-spark-1.3', max_output_tokens: 128_000, input: [{ role: 'user', content: 'hi' }],
      provider: { only: ['meta'], allow_fallbacks: false, max_price: { prompt: 1.25, completion: 4.25 } },
    })!;
    expect(musePrice).toMatchObject({ provider: 'openrouter', model: 'meta/muse-spark-1.3', input: 1.25, output: 4.25, cache_read: 0.15 });
    const settled = usageCost(musePrice, { usage: { input_tokens: 10_000, output_tokens: 1_000, input_tokens_details: { cached_tokens: 8_000 }, cost: 0.00795 } });
    expect(settled?.usd).toBeCloseTo((2_000 * 1.25 + 8_000 * 0.15 + 1_000 * 4.25) / 1e6, 12);
  });

  test('xai:grok-4.20-0309-reasoning and non-reasoning carry XAI_REASONING_CEILING and long-prompt pricing', () => {
    expect(XAI_REASONING_CEILING['grok-4.20-0309-reasoning']).toBe(1_000_000);
    expect(XAI_REASONING_CEILING['grok-4.20-0309-non-reasoning']).toBe(0);
    const pReason = priceRequest(UPSTREAM.xai + '/v1/responses', { model: 'grok-4.20-0309-reasoning', max_output_tokens: 4096, input: 'hi' })!;
    expect(pReason.maxOutputTokens).toBe(4096 + 1_000_000);
    expect(reservationUsd(pReason)).toBeGreaterThan(2.5);
    const pNon = priceRequest(UPSTREAM.xai + '/v1/chat/completions', { model: 'grok-4.20-0309-non-reasoning', max_completion_tokens: 4096, messages: [{ role: 'user', content: 'hi' }] })!;
    expect(pNon.maxOutputTokens).toBe(4096);
    // OpenRouter x-ai/grok-4.20 reserves the pinned 2,000,000 context-window reasoning ceiling and unmapped x-ai/ OpenRouter models fail closed.
    expect(OPENROUTER_XAI_REASONING_CEILING['x-ai/grok-4.20']).toBe(2_000_000);
    const pOr = priceRequest(UPSTREAM.openrouter + '/v1/chat/completions', {
      model: 'x-ai/grok-4.20', max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
      provider: { only: ['xai/zdr'], allow_fallbacks: false, max_price: { prompt: 1.25, completion: 2.5 } },
    })!;
    expect(pOr.maxOutputTokens).toBe(4096 + 2_000_000);
    expect(reservationUsd(pOr)).toBeGreaterThan(5);
    expect(() => priceRequest(UPSTREAM.openrouter + '/v1/chat/completions', {
      model: 'x-ai/grok-unmapped', max_tokens: 4096, messages: [{ role: 'user', content: 'hi' }],
      provider: { max_price: { prompt: 1.25, completion: 2.5 } },
    })).toThrow(/OPENROUTER_XAI_REASONING_CEILING/);
    // Harbor planner's perCallReserveUsd floor covers the ledger's long-prompt reservation for grok-4.20-0309-reasoning,
    // and perTrialReserveUsd for grok-build adds the concurrent grok-4.6 session-title reservation.
    const pLong = priceRequest(UPSTREAM.xai + '/v1/responses', { model: 'grok-4.20-0309-reasoning', max_output_tokens: 128_000, input: 'x'.repeat(600_000) })!;
    expect(perCallReserveUsd('xai:grok-4.20-0309-reasoning')).toBeGreaterThan(reservationUsd(pLong));
    expect(perTrialReserveUsd({ harness: 'grok-build', model: 'xai:grok-4.7' })).toBeGreaterThan(perCallReserveUsd('xai:grok-4.7') + 3);
  });
});
