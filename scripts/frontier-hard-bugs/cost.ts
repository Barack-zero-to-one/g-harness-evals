#!/usr/bin/env bun
// Projects what the 2026-12-frontier-hard-bugs study costs, from runs already recorded in docs/benchmarks. No network, no keys.
//   bun scripts/frontier-hard-bugs/cost.ts [--write docs/benchmarks/2026-12-frontier-hard-bugs/cost.json]
// Each of 20,000 seeded draws takes one recorded Opus 5.5 run in Pi for each bug and model, times that model's cost against Opus 5.5,
// one value for all of a model's runs. Likely is the middle draw, high the 95th percentile.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MACHINES_USD, MODELS, RATIOS } from '../frontier-job-fit/cost.ts';

export { MACHINES_USD };
/** Models, the machine, retries and refused requests together. */
export const CAP_USD = 55;
/** What stays set aside for each block that has not started, so all four can. */
export const LATER_BLOCK_USD = 10;
export const BUGS = ['microsoft__apm-1553', 'fallow-rs__fallow-821', 'tursodatabase__turso-7117', 'marimo-team__marimo-9754'] as const;

/** What each model cost against Opus 5.5 at high effort. The low end is what it cost at medium effort in Pi on the two GitHub tasks of
 *  the last study (garrytan/g-harness-evals#134), the high end what that study had expected at high effort. */
const MEDIUM = { 'gpt-6.3-astra': 0.71, 'gemini-4-neon': 1.57, 'claude-opus-5-6': 0.77 };
export const RATIO = Object.fromEntries(MODELS.map((m) => [m, [MEDIUM[m], RATIOS.software[m][1]] as const])) as Record<(typeof MODELS)[number], readonly [number, number]>;

const SHARDS = join(import.meta.dir, '../../docs/benchmarks/2026-11-16-frontier-shootout/results/shards');
interface Row { task: string; cell: string; usd?: number; usage?: { usd?: number } }
const recorded = readdirSync(SHARDS).flatMap((s) => readFileSync(join(SHARDS, s, 'trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row)).filter((r) => r.cell === 'swe-opus-pi');
export const opusRuns = (task: string) => recorded.filter((r) => r.task === task).map((r) => r.usd ?? r.usage?.usd ?? 0).filter((x) => x > 0);

function rng(a: number) {
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function summary(draws = 20_000) {
  const next = rng(20261223), got: Record<string, number[]> = { total: [] }, runs = BUGS.map(opusRuns);
  if (runs.some((xs) => !xs.length)) throw new Error('a bug has no recorded run to go by');
  for (let i = 0; i < draws; i++) {
    let total = MACHINES_USD;
    const by = MODELS.map((m) => { const [lo, hi] = RATIO[m]; return lo + (hi - lo) * next(); });
    for (const [t, bug] of BUGS.entries()) {
      const usd = by.reduce((n, x) => n + x * runs[t]![Math.floor(next() * runs[t]!.length)]!, 0);
      (got[`${bug}-shared-high`] ??= []).push(usd);
      total += usd;
    }
    got.total!.push(total);
  }
  const at = (xs: number[], q: number) => Math.round([...xs].sort((a, b) => a - b)[Math.floor(q * xs.length)]! * 100) / 100;
  const line = (xs: number[]) => ({ likely_usd: at(xs, 0.5), high_usd: at(xs, 0.95) });
  const { total, ...blocks } = got;
  return { schema_version: 1, cap_usd: CAP_USD, machines_usd: Math.round(MACHINES_USD * 100) / 100, later_block_usd: LATER_BLOCK_USD, draws, ratios: RATIO, runs: BUGS.length * MODELS.length, ...line(total!), blocks: Object.fromEntries(Object.entries(blocks).map(([k, xs]) => [k, line(xs)])) };
}

if (import.meta.main) {
  const text = JSON.stringify(summary(), null, 2) + '\n', at = process.argv.indexOf('--write');
  if (at > 0) writeFileSync(process.argv[at + 1]!, text);
  console.log(text);
}
