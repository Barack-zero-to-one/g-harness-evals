import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { chatPrice, priceRequest, reservationUsd, usageCost } from '../runner/ledger/budget-ledger.ts';
import { PRICE_TABLE_FILE, canonicalLookup } from '../runner/pricing/model-pricing.ts';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../runner/pricing/${file}`, import.meta.url), 'utf8')) as { date: string; rows: Record<string, unknown>[] } & Record<string, unknown>;
const RATES = { input: 4, output: 20, cache_read: 0.2, cache_write: 5 };

describe('prices-2026-12-22', () => {
  test('keeps the previous header and rows except for the date and the Claude Opus 5.6 row', () => {
    expect(['prices-2026-12-22.json', 'prices-2026-12-23.json', 'prices-2027-01-01.json']).toContain(PRICE_TABLE_FILE);
    // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-11.json the new table is checked against the table it replaces
    const { date: _was, rows: beforeRows, ...beforeHeader } = read('prices-2026-12-11.json');
    const { date, rows, ...header } = read('prices-2026-12-22.json');
    expect(date).toBe('2026-12-22');
    expect(header).toEqual(beforeHeader);
    expect(rows.filter((r) => r.model !== 'claude-opus-5-6')).toEqual(beforeRows);
    expect(rows.filter((r) => r.model === 'claude-opus-5-6')).toEqual([expect.objectContaining({
      provider: 'anthropic', ...RATES, long_prompt: null, source_url: 'https://platform.claude.com/docs/en/about-claude/pricing', source_date: '2026-12-22',
    })]);
  });

  test('the ledger reserves and settles Opus 5.6 at its list rates, cache reads and both cache-write lifetimes included', () => {
    expect(canonicalLookup('anthropic:claude-opus-5-6')).toEqual(RATES);
    expect(chatPrice('anthropic:claude-opus-5-6')).toEqual(RATES);
    expect(chatPrice('anthropic:claude-opus-5-6-20261221')).toEqual(RATES);
    const price = priceRequest('https://api.anthropic.com/v1/messages', { model: 'claude-opus-5-6', max_tokens: 1_000, messages: [{ role: 'user', content: 'hi' }] })!;
    expect(reservationUsd(price)).toBeGreaterThanOrEqual((1_000 * 20) / 1e6);
    expect(usageCost(price, { usage: { input_tokens: 1_000, cache_read_input_tokens: 10_000, cache_creation_input_tokens: 3_000,
      cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 1_000 }, output_tokens: 500 } })?.usd)
      .toBeCloseTo((1_000 * 4 + 10_000 * 0.2 + 2_000 * 5 + 1_000 * 8 + 500 * 20) / 1e6, 12);
    expect(usageCost(price, { usage: { input_tokens: 400_000, output_tokens: 1_000 } })?.usd).toBeCloseTo((400_000 * 4 + 1_000 * 20) / 1e6, 12);
  });
});
