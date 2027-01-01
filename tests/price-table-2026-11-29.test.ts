import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { priceRequest, reservationUsd, usageCost } from '../runner/ledger/budget-ledger.ts';
import { PRICE_TABLE_FILE, canonicalLookup } from '../runner/pricing/model-pricing.ts';

/**
 * prices-2026-11-29 is prices-2026-11-26 with one row added after openrouter:deepseek/deepseek-v4.1-flash-1017:
 * openrouter:particle-ai/particle-1, Particle AI's own endpoint on OpenRouter (read 2026-11-29), the row the metering proxy
 * prices particle-1 at on OpenRouter's Messages route (review-proven-bugs H4, Claude Code on particle-1). No rate changes.
 */
const read = (file: string) => JSON.parse(readFileSync(new URL('../runner/pricing/' + file, import.meta.url), 'utf8')) as { date: string; rows: Record<string, unknown>[] } & Record<string, unknown>;
const key = (r: Record<string, unknown>) => r.provider + ':' + r.model;

describe('prices-2026-11-29', () => {
  test('is prices-2026-11-26 with the openrouter:particle-ai/particle-1 row added after the DeepSeek OpenRouter row', () => {
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-11-29.json this test accepts every table that has replaced the one it covers
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-10.json this test accepts every table that has replaced the one it covers
    expect(['prices-2026-11-29.json', 'prices-2026-12-10.json', 'prices-2026-12-11.json', 'prices-2026-12-22.json', 'prices-2026-12-23.json', 'prices-2027-01-01.json']).toContain(PRICE_TABLE_FILE);
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-11-26.json the new table is checked against the table it replaces
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-11-29.json this test reads and validates the 2026-11-29 table directly
    const before = read('prices-2026-11-26.json'), now = read('prices-2026-11-29.json');
    const { date: _was, rows: beforeRows, ...beforeHeader } = before;
    const { date, rows, ...header } = now;
    expect(date).toBe('2026-11-29');
    expect(header).toEqual(beforeHeader);
    const at = beforeRows.findIndex((r) => key(r) === 'openrouter:deepseek/deepseek-v4.1-flash-1017') + 1;
    expect(at).toBeGreaterThan(0);
    expect([...rows.slice(0, at), ...rows.slice(at + 1)]).toEqual(beforeRows);
    expect(rows[at]).toMatchObject({
      provider: 'openrouter', model: 'particle-ai/particle-1', input: 0.07, output: 0.5, cache_write: null, cache_read: 0.03, long_prompt: null,
      source_url: 'https://openrouter.ai/api/v1/models/particle-ai/particle-1/endpoints', source_date: '2026-11-29', source_basis: 'fetched',
    });
    expect(rows[at]).not.toHaveProperty('rate_change');
  });

  test('an Anthropic Messages request for particle-1 on OpenRouter reserves and settles at the row, cache reads at $0.03', () => {
    expect(canonicalLookup('openrouter:particle-ai/particle-1')).toMatchObject({ input: 0.07, output: 0.5, cache_read: 0.03 });
    const body = { model: 'particle-ai/particle-1', max_tokens: 32_000, system: 'Review the diff.', messages: [{ role: 'user', content: 'Find the bug.' }],
      provider: { only: ['particle-ai'], allow_fallbacks: false, max_price: { prompt: 0.07, completion: 0.5 } } };
    const price = priceRequest('https://openrouter.ai/api/v1/messages', body)!;
    expect(price).toMatchObject({ provider: 'openrouter', model: 'particle-ai/particle-1', input: 0.07, output: 0.5, cache_read: 0.03, rowPriced: true, maxOutputTokens: 32_000 });
    expect(reservationUsd(price)).toBeCloseTo((price.inputTokens * 0.07 + 32_000 * 0.5) / 1e6, 12);
    const usage = { input_tokens: 330, output_tokens: 17, cache_creation_input_tokens: null, cache_read_input_tokens: 8960, cost: 0.000297396 };
    expect(usageCost(price, { usage })).toEqual({ usd: (330 * 0.07 + 8960 * 0.03 + 17 * 0.5) / 1e6, input_tokens: 9290, output_tokens: 17, reported_usd: 0.000297396 });
    expect(() => priceRequest('https://openrouter.ai/api/v1/messages', { ...body, provider: { only: ['particle-ai'], max_price: { prompt: 0.1, completion: 0.5 } } })).toThrow('above its price row');
  });
});
