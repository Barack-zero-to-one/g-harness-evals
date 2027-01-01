import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { CHAT_PRICE_OVERRIDES, chatPrice, priceRequest, reservationUsd, usageCost } from '../runner/ledger/budget-ledger.ts';
import { PRICE_TABLE_FILE, canonicalLookup, priceAtPromptSize } from '../runner/pricing/model-pricing.ts';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../runner/pricing/${file}`, import.meta.url), 'utf8')) as { date: string; rows: Record<string, unknown>[] } & Record<string, unknown>;

describe('prices-2026-12-11', () => {
  test('keeps the previous header and rows except for the date and the GPT-6.3 Astra row after GPT-6.2 Astra', () => {
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-10.json this test accepts every table that has replaced the one it covers
    expect(['prices-2026-12-11.json', 'prices-2026-12-22.json', 'prices-2026-12-23.json', 'prices-2027-01-01.json']).toContain(PRICE_TABLE_FILE);
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-10.json the new table is checked against the table it replaces
    const before = read('prices-2026-12-10.json');
    const now = read('prices-2026-12-11.json');
    const { date: _was, rows: beforeRows, ...beforeHeader } = before;
    const { date, rows, ...header } = now;
    expect(date).toBe('2026-12-11');
    expect(header).toEqual(beforeHeader);
    const predecessor = beforeRows.findIndex(row => row.provider === 'openai' && row.model === 'gpt-6.2-astra');
    expect(predecessor).toBeGreaterThanOrEqual(0);
    const at = predecessor + 1;
    expect([...rows.slice(0, at), ...rows.slice(at + 1)]).toEqual(beforeRows);
    expect(rows[at]).toMatchObject({
      provider: 'openai', model: 'gpt-6.3-astra', input: 8, output: 40, cache_write: 10, cache_read: 0.4,
      long_prompt: { threshold_tokens: 272_000, input: 16, output: 60, cache_write: 20, cache_read: 0.8 },
      source_url: 'https://developers.openai.com/api/docs/pricing', source_date: '2026-12-11', source_basis: 'fetched',
    });
    // Historical Astra rows remain intact so frozen runs keep verifying identically.
    expect(canonicalLookup('openai:gpt-6.2-astra')).toEqual({
      input: 8, output: 40, cache_write: 10, cache_read: 0.4,
      long_prompt: { threshold_tokens: 272_000, input: 16, output: 60, cache_write: 20, cache_read: 0.8 },
    });
    expect(canonicalLookup('openai:gpt-6-astra')).toEqual({
      input: 10, output: 50, cache_write: 12.5, cache_read: 1,
      long_prompt: { threshold_tokens: 272_000, input: 20, output: 75, cache_write: 25, cache_read: 2 },
    });
  });

  test('native OpenAI Responses and Chat Completions reserve and settle GPT-6.3 Astra across short, cached, and long-prompt tiers', () => {
    expect(CHAT_PRICE_OVERRIDES['openai:gpt-6.3-astra']).toEqual({
      input: 8, output: 40, cache_read: 0.4, cache_write: 10,
      long: { above_input_tokens: 272_000, input: 16, output: 60, cache_read: 0.8, cache_write: 20 },
    });
    expect(chatPrice('openai:gpt-6.3-astra-2026-12-11')).toEqual(CHAT_PRICE_OVERRIDES['openai:gpt-6.3-astra']);
    expect(chatPrice('openai:gpt-6.3-astra-unknown')).toBeUndefined();

    const price = priceRequest('https://api.openai.com/v1/responses', {
      model: 'gpt-6.3-astra', input: 'x'.repeat(816_000), max_output_tokens: 1_000,
    })!;
    expect(price.inputTokens).toBeGreaterThan(272_000);
    const listed = canonicalLookup('openai:gpt-6.3-astra')!;
    expect(price.long).toEqual({ above_input_tokens: 272_000, ...priceAtPromptSize(listed, 272_001) });
    expect(reservationUsd(price)).toBeCloseTo((price.inputTokens * 20 + 1_000 * 60) / 1e6, 12);
    // Boundary: 272,000 prompt tokens bill short-context ($8/$40); 272,001 bill long-context ($16/$60).
    expect(usageCost(price, { usage: { input_tokens: 272_000, output_tokens: 1_000 } })?.usd).toBeCloseTo(2.216, 12);
    expect(usageCost(price, { usage: { input_tokens: 272_001, output_tokens: 1_000 } })?.usd).toBeCloseTo(4.412016, 12);
    // Live Responses API usage shape (cached_tokens + cache_write_tokens + output_tokens).
    const shortPrice = priceRequest('https://api.openai.com/v1/responses', {
      model: 'gpt-6.3-astra', input: 'Reply with the single word OK.', max_output_tokens: 32,
    })!;
    expect(usageCost(shortPrice, {
      usage: {
        input_tokens: 13,
        input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 0 },
      },
    })?.usd).toBeCloseTo((13 * 8 + 5 * 40) / 1e6, 12);
    const chatReq = priceRequest('https://api.openai.com/v1/chat/completions', {
      model: 'gpt-6.3-astra', messages: [{ role: 'user', content: 'hi' }], max_completion_tokens: 100,
    })!;
    expect(usageCost(chatReq, {
      usage: { prompt_tokens: 10_000, prompt_tokens_details: { cached_tokens: 8_000 }, completion_tokens: 500 },
    })?.usd).toBeCloseTo((2_000 * 8 + 8_000 * 0.4 + 500 * 40) / 1e6, 12);
  });
});
