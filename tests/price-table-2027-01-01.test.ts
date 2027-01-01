import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { PRICE_TABLE_FILE, canonicalLookup } from '../runner/pricing/model-pricing.ts';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../runner/pricing/${file}`, import.meta.url), 'utf8')) as { date: string; rows: Record<string, unknown>[] } & Record<string, unknown>;

test('prices-2027-01-01 adds Grok Build\'s OpenRouter model and changes nothing else', () => {
  expect(PRICE_TABLE_FILE).toBe('prices-2027-01-01.json');
  // pregate-literal: PRICE_TABLE_FILE=prices-2026-12-23.json the new table is checked against the table it replaces
  const { date: _was, rows: beforeRows, ...beforeHeader } = read('prices-2026-12-23.json');
  const { date, rows, ...header } = read('prices-2027-01-01.json');
  expect(date).toBe('2027-01-01');
  expect(header).toEqual(beforeHeader);
  expect(rows.slice(0, -1)).toEqual(beforeRows);
  expect(rows.at(-1)!.model).toBe('x-ai/grok-4.7');
  expect(canonicalLookup('openrouter:x-ai/grok-4.7')).toMatchObject({ input: 2, output: 6, cache_read: 0.5 });
});
