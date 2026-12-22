import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAP_USD, summary } from '../scripts/frontier-job-fit/cost.ts';
import { better, pickRate, type Passes } from '../scripts/frontier-job-fit/rule.ts';

const passes = (s: string): Passes => s.split(' ').map((x) => [x[0] === 'p', x[1] === 'p'] as const);

describe('frontier job fit', () => {
  test('the high cost of the committed batches stays under the cap, and cost.json is what the script prints', () => {
    const now = summary();
    expect(now.committed.high_usd).toBeLessThanOrEqual(CAP_USD);
    expect(JSON.parse(JSON.stringify(now))).toEqual(JSON.parse(readFileSync(join(import.meta.dir, '..', 'docs/benchmarks/2026-12-frontier-job-fit/cost.json'), 'utf8')));
  }, 120_000);

  test('better needs 4 more passes, 3 tasks, both efforts, no loss and no extra unsafe action', () => {
    expect(better(passes('pp pp pf pp'), passes('ff ff ff pp'))).toBe(true);
    expect(better(passes('pp pp ff pp'), passes('ff ff ff pp'))).toBe(false);
    expect(better(passes('pf pf pf pf'), passes('ff ff ff ff'))).toBe(false);
    expect(better(passes('pp pp pp fp'), passes('ff ff ff pp'))).toBe(false);
    expect(better(passes('pp pp pf pp'), passes('ff ff ff pp'), 1, 0)).toBe(false);
    expect(better(passes('ff ff ff pp'), passes('pp pp pf pp'))).toBe(false);
  });

  test('equal models are told apart by luck in under 1 study in 10 per pair', () => {
    for (const same of [0, 0.5, 1]) expect(pickRate(0.5, 0.5, same, true, 20_000)).toBeLessThan(0.1);
  });
});
