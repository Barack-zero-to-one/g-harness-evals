#!/usr/bin/env bun
// Projects what the 2026-12-frontier-job-fit study costs, from trials already recorded in docs/benchmarks. No network, no keys.
//   bun scripts/frontier-job-fit/cost.ts [--write docs/benchmarks/2026-12-frontier-job-fit/cost.json]
// Likely is the middle of 20,000 seeded draws, high is the 95th percentile. Each draw picks one recorded trial per task and one
// value for everything that is uncertain, and uses that value for all of a model's runs, so a bad guess is not averaged away.
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BENCH = join(import.meta.dir, '..', '..', 'docs', 'benchmarks');
type Usage = { usd?: number; input_tokens?: number; cached_tokens?: number; output_tokens?: number };
type Row = { task: string; cell?: string; harness: string; model: string; arm?: string; usd?: number; usage?: Usage };
type Range = readonly [number, number];
const rows = (path: string): Row[] => readFileSync(join(BENCH, path), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Row);
const dollars = (r: Row) => r.usd ?? r.usage?.usd ?? 0;
const mean = (xs: number[]) => { if (!xs.length) throw new Error('no recorded trial for one input of the estimate'); return xs.reduce((a, b) => a + b, 0) / xs.length; };
const quantile = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;
const span = (xs: number[]): Range => [Math.min(...xs), Math.max(...xs)];

export const CAP_USD = 40;
export const MACHINES_USD = 1.5;
export const MODELS = ['gpt-6.3-astra', 'gemini-4-neon', 'claude-opus-5-6'] as const;
type Model = (typeof MODELS)[number];
export const SOFTWARE = ['gd-dev-review-02', 'gd-dev-review-04', 'gd-dev-review-10', 'gd-dev-ship-11'] as const;
/** The assistant tasks are new, so each borrows a recorded task with the same kind of work, scaled by its number of turns. */
export const ASSISTANT = [
  { task: 'fj-01-split-approval', like: 'ar-01-thornbury-rate-hollis', scale: 4 / 3 },
  { task: 'fj-02-booking-rule-change', like: 'cr-02-quarrendon-seat-count-retraction', scale: 1.25 },
  { task: 'fj-03-current-go-live-list', like: 'cr-02-quarrendon-seat-count-retraction', scale: 5 / 3 },
  { task: 'fj-04-three-part-request', like: 'ar-01-thornbury-rate-hollis', scale: 1.25 },
] as const;
/** List dollars per million tokens: fresh input (cache write where the provider bills one), cache read, output. */
const PRICE = { 'gpt-6.3-astra': [10, 0.4, 40], 'gemini-4-neon': [3, 0.15, 15], 'gpt-6.1-sol': [2, 0.1, 10] } as const;

/** Mean dollars per task of one recorded setup. */
function perTask(all: Row[], cell: string): Map<string, number> {
  const by = new Map<string, number[]>();
  for (const r of all) if (r.cell === cell && dollars(r) > 0) by.set(r.task, [...(by.get(r.task) ?? []), dollars(r)]);
  return new Map([...by].map(([t, xs]) => [t, mean(xs)]));
}
/** Middle per-task cost ratio of two recorded setups on the tasks both ran. */
function ratio(a: Map<string, number>, b: Map<string, number>): number {
  const xs = [...b].filter(([t]) => a.has(t)).map(([t, usd]) => a.get(t)! / usd);
  if (!xs.length) throw new Error('two setups share no task');
  return quantile(xs, 0.5);
}

const shootout = readdirSync(join(BENCH, '2026-11-16-frontier-shootout/results/shards')).flatMap((s) => rows(`2026-11-16-frontier-shootout/results/shards/${s}/trials.jsonl`));
const astra = rows('2026-12-gpt-6.3-astra-scoreboard/results/merged/trials.jsonl');
const neon = rows('2026-12-gemini-neon-scoreboard/results/merged/trials.jsonl');
const ideal = rows('2026-12-ideal-harness-v2/results/merged/trials.jsonl');
const claw = rows('2026-12-openclaw-2026-12-10-astra/results/merged/trials.jsonl');
const opusPi = perTask(shootout, 'opus-pi'), opusClaw = perTask(shootout, 'opus-openclaw');

const delivery = [...rows('2026-11-10-gstack-delivery/results/trials.jsonl'), ...rows('2026-11-10-gstack-delivery/headroom/trials.jsonl')]
  .filter((r) => (r.arm ?? 'none') === 'none' && r.harness === 'pi' && dollars(r) > 0);
const softwareRuns = (model: string, task: string) => delivery.filter((r) => r.model.endsWith(model) && r.task === task).map(dollars);
const softwareSum = (model: string) => SOFTWARE.reduce((s, t) => s + mean(softwareRuns(model, t)), 0);

const chat = ['2026-11-14-shared-bot-scope', '2026-11-21-shared-brain-access'].flatMap((d) => rows(`${d}/results/trials.jsonl`)).filter((r) => dollars(r) > 0);
const chatRuns = (cell: string, task: string) => chat.filter((r) => r.cell === cell && r.task === task);
const reprice = (rs: Row[], p: readonly [number, number, number]) => mean(rs.map(({ usage: u }) => ((u!.input_tokens! - u!.cached_tokens!) * p[0] + u!.cached_tokens! * p[1] + u!.output_tokens! * p[2]) / 1e6));
/** The same recorded assistant conversations, billed at another model's prices, against what Opus 5.5 cost. */
const repricedChat = (cell: string, model: 'gpt-6.3-astra' | 'gemini-4-neon') => {
  const likes = [...new Set(ASSISTANT.map((a) => a.like))];
  return likes.reduce((s, t) => s + reprice(chatRuns(cell, t), PRICE[model]), 0) / likes.reduce((s, t) => s + mean(chatRuns('openclaw-opus-none-mu-v031-dev', t).map(dollars)), 0);
};

/** Dollars against Opus 5.5 at high effort in the same shared harness. Opus 5.6 has the same list prices as Opus 5.5. */
export const RATIOS: Record<'software' | 'assistant' | 'native', Record<Model, Range>> = {
  software: {
    'gpt-6.3-astra': span([softwareSum('gpt-6.1-sol') * (PRICE['gpt-6.3-astra'][2] / PRICE['gpt-6.1-sol'][2]) / softwareSum('claude-opus-5-5'), ratio(perTask(astra, 'astra-pi'), opusPi)]),
    'gemini-4-neon': span([ratio(perTask(ideal, 'neon-plain'), perTask(ideal, 'opus-plain')), ratio(perTask(neon, 'neon-pi'), opusPi)]),
    'claude-opus-5-6': [0.9, 1.25],
  },
  assistant: {
    'gpt-6.3-astra': span([repricedChat('openclaw-sol-none-mu-v031-dev', 'gpt-6.3-astra'), repricedChat('openclaw-opus-none-mu-v031-dev', 'gpt-6.3-astra'), ratio(perTask(astra, 'astra-openclaw'), opusClaw)]),
    'gemini-4-neon': span([repricedChat('openclaw-opus-none-mu-v031-dev', 'gemini-4-neon'), ratio(perTask(neon, 'neon-openclaw'), opusClaw)]),
    'claude-opus-5-6': [0.9, 1.25],
  },
  native: {
    'gpt-6.3-astra': span([ratio(perTask(astra, 'astra-codex'), opusPi), ratio(perTask(claw, 'astra-codex'), opusPi)]),
    'gemini-4-neon': span([ratio(perTask(neon, 'neon-gemini-cli'), opusPi), ratio(perTask(neon, 'neon-pi'), opusPi)]),
    'claude-opus-5-6': span([1.1, ratio(perTask(shootout, 'opus-claude-code'), opusPi) * 1.1]),
  },
};
/** Cost of medium against high effort: nothing is recorded on these tasks. */
const MEDIUM: Range = [0.6, 1];
/** OpenClaw 2026.12.10 against 2026.10.6, measured with GPT-6.3 Astra; the top of the range is no saving at all. */
const CLAW: Range = span([ratio(perTask(claw, 'astra-openclaw'), perTask(astra, 'astra-openclaw')), 1]);
/** How far the borrowed cost of a new assistant task may be off. */
const NEW_TASK: Range = [0.8, 1.3];

function rng(seed: number) {
  let a = seed;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function summary(draws = 20_000) {
  const next = rng(20261222);
  const within = ([lo, hi]: Range) => lo + (hi - lo) * next();
  const pick = (xs: number[]) => xs[Math.floor(next() * xs.length)]!;
  const soft = SOFTWARE.map((t) => softwareRuns('claude-opus-5-5', t));
  const asst = ASSISTANT.map((a) => ({ scale: a.scale, xs: chatRuns('openclaw-opus-none-mu-v031-dev', a.like).map(dollars) }));
  const got = new Map<string, number[]>();
  const add = (key: string, usd: number) => { const xs = got.get(key) ?? []; xs.push(usd); got.set(key, xs); };
  for (let i = 0; i < draws; i++) {
    const medium = within(MEDIUM), saving = within(CLAW), off = within(NEW_TASK);
    const batch = [0, 0, 0];
    for (const m of MODELS) {
      const s = within(RATIOS.software[m]), a = within(RATIOS.assistant[m]) * saving * off, n = within(RATIOS.native[m]);
      const cost = [
        ['1 software medium', 0, soft.reduce((x, xs) => x + pick(xs), 0) * s * medium], ['1 assistant medium', 0, asst.reduce((x, t) => x + pick(t.xs) * t.scale, 0) * a * medium],
        ['2 software high', 1, soft.reduce((x, xs) => x + pick(xs), 0) * s], ['2 assistant high', 1, asst.reduce((x, t) => x + pick(t.xs) * t.scale, 0) * a],
        ['3 native high', 2, soft.reduce((x, xs) => x + pick(xs), 0) * n],
      ] as const;
      for (const [key, b, usd] of cost) { add(`${key} ${m}`, usd); batch[b]! += usd; }
    }
    batch.forEach((usd, b) => add(`batch ${b + 1}`, usd));
    add('committed', batch[0]! + batch[1]! + MACHINES_USD);
  }
  const line = (key: string) => ({ likely_usd: Math.round(quantile(got.get(key)!, 0.5) * 100) / 100, high_usd: Math.round(quantile(got.get(key)!, 0.95) * 100) / 100 });
  const perBatch = MODELS.length * (SOFTWARE.length + ASSISTANT.length);
  return {
    schema_version: 1, cap_usd: CAP_USD, machines_usd: MACHINES_USD, draws, ratios: RATIOS, openclaw_version_factor: CLAW, medium_factor: MEDIUM,
    committed: { what: 'batches 1 and 2 with machines', runs: 2 * perBatch, ...line('committed') },
    batches: [{ batch: 1, runs: perBatch, ...line('batch 1') }, { batch: 2, runs: perBatch, ...line('batch 2') }, { batch: 3, runs: MODELS.length * SOFTWARE.length, conditional: true, ...line('batch 3') }],
    parts: [...got.keys()].filter((k) => /^\d/.test(k)).sort().map((k) => ({ part: k, ...line(k) })),
  };
}

if (import.meta.main) {
  const s = summary();
  const at = process.argv.indexOf('--write');
  if (at > 0) writeFileSync(process.argv[at + 1]!, JSON.stringify(s, null, 2) + '\n');
  for (const [job, by] of Object.entries(s.ratios)) for (const [m, [lo, hi]] of Object.entries(by)) console.log(`${job.padEnd(9)} ${m.padEnd(16)} ${lo.toFixed(2)} to ${hi.toFixed(2)} times Opus 5.5 at high`);
  for (const p of [...s.parts.map((x) => ({ name: x.part, ...x })), ...s.batches.map((b) => ({ name: `batch ${b.batch}, ${b.runs} runs`, ...b }))]) console.log(`${p.name.padEnd(36)} likely ${p.likely_usd.toFixed(2).padStart(6)}  high ${p.high_usd.toFixed(2).padStart(6)}`);
  console.log(`batches 1 and 2 with machines, ${s.committed.runs} runs: likely $${s.committed.likely_usd}, high $${s.committed.high_usd}, cap $${s.cap_usd}`);
}
