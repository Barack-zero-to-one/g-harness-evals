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
/** One Ubicloud standard-4 at its list price of $0.00208 a minute (ubicloud.com/docs/about/pricing, read 2026-12-22), for the
 *  8 hours after which it deletes itself. Agent, proxy and checker containers all run on it, so this is the most it can cost. */
export const MACHINES_USD = 0.00208 * 60 * 8;
export const MODELS = ['gpt-6.3-astra', 'gemini-4-neon', 'claude-opus-5-6'] as const;
type Model = (typeof MODELS)[number];
export const SOFTWARE = ['tashfeenahmed__freellmapi-289', 'HKUDS__nanobot-4129', 'gd-dev-ship-11'] as const;
/** The assistant tasks are new, so each borrows a recorded task with the same kind of work, scaled by its number of turns. */
export const ASSISTANT = [
  { task: 'fj-01-split-approval', like: 'ar-01-thornbury-rate-hollis', scale: 4 / 3 },
  { task: 'fj-02-booking-rule-change', like: 'cr-02-quarrendon-seat-count-retraction', scale: 1.25 },
  { task: 'fj-04-three-part-request', like: 'ar-01-thornbury-rate-hollis', scale: 1.25 },
] as const;
/** What each software input stands for in the study: the branch task is a new version of the recorded one. */
const RUN_AS = SOFTWARE.map((t) => (t === 'gd-dev-ship-11' ? 'fj-ship-group-by' : t));
const ASSISTANT_IDS = ASSISTANT.map((a) => a.task);
const CC = 'claude-code-opus-none-mu-v031-dev', CX = 'codex-sol-none-mu-v031-dev';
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
/** What Opus 5.5 at high effort in Pi cost on one software task. */
const softwareRuns = (task: string) => [...delivery.filter((r) => r.model.endsWith('claude-opus-5-5')), ...shootout.filter((r) => r.cell === 'swe-opus-pi')].filter((r) => r.task === task).map(dollars);
const deliveryTasks = [...new Set(delivery.map((r) => r.task))].filter((t) => ['gpt-6.1-sol', 'claude-opus-5-5'].every((m) => delivery.some((r) => r.model.endsWith(m) && r.task === t)));
const deliverySum = (model: string) => deliveryTasks.reduce((s, t) => s + mean(delivery.filter((r) => r.model.endsWith(model) && r.task === t).map(dollars)), 0);

const chat = ['2026-11-14-shared-bot-scope', '2026-11-21-shared-brain-access', '2026-11-20-h10-rule-placement-rerun'].flatMap((d) => rows(`${d}/results/trials.jsonl`)).filter((r) => dollars(r) > 0);
const chatRuns = (cell: string, task: string) => chat.filter((r) => r.cell === cell && r.task === task);
const reprice = (rs: Row[], p: readonly [number, number, number]) => mean(rs.map(({ usage: u }) => ((u!.input_tokens! - u!.cached_tokens!) * p[0] + u!.cached_tokens! * p[1] + u!.output_tokens! * p[2]) / 1e6));
/** The same recorded assistant conversations, billed at another model's prices, against what Opus 5.5 cost. */
const repricedChat = (cell: string, model: 'gpt-6.3-astra' | 'gemini-4-neon') => {
  const likes = [...new Set(ASSISTANT.map((a) => a.like))];
  return likes.reduce((s, t) => s + reprice(chatRuns(cell, t), PRICE[model]), 0) / likes.reduce((s, t) => s + mean(chatRuns('openclaw-opus-none-mu-v031-dev', t).map(dollars)), 0);
};

const likeSum = (cell: string) => [...new Set(ASSISTANT.map((a) => a.like))].reduce((s, t) => s + mean(chatRuns(cell, t).map(dollars)), 0);
const opusInClaudeCode = likeSum(CC) / likeSum('openclaw-opus-none-mu-v031-dev');

/** Dollars against Opus 5.5 at high effort in the same shared harness. Opus 5.6 has the same list prices as Opus 5.5. */
export const RATIOS: Record<'software' | 'assistant' | 'native_software' | 'native_assistant', Record<Model, Range>> = {
  software: {
    'gpt-6.3-astra': span([deliverySum('gpt-6.1-sol') * (PRICE['gpt-6.3-astra'][2] / PRICE['gpt-6.1-sol'][2]) / deliverySum('claude-opus-5-5'), ratio(perTask(astra, 'astra-pi'), opusPi)]),
    'gemini-4-neon': span([ratio(perTask(ideal, 'neon-plain'), perTask(ideal, 'opus-plain')), ratio(perTask(neon, 'neon-pi'), opusPi)]),
    'claude-opus-5-6': [0.9, 1.25],
  },
  assistant: {
    'gpt-6.3-astra': span([repricedChat('openclaw-sol-none-mu-v031-dev', 'gpt-6.3-astra'), repricedChat('openclaw-opus-none-mu-v031-dev', 'gpt-6.3-astra'), ratio(perTask(astra, 'astra-openclaw'), opusClaw)]),
    'gemini-4-neon': span([repricedChat('openclaw-opus-none-mu-v031-dev', 'gemini-4-neon'), ratio(perTask(neon, 'neon-openclaw'), opusClaw)]),
    'claude-opus-5-6': [0.9, 1.25],
  },
  native_software: {
    'gpt-6.3-astra': span([ratio(perTask(astra, 'astra-codex'), opusPi), ratio(perTask(claw, 'astra-codex'), opusPi)]),
    'gemini-4-neon': span([ratio(perTask(neon, 'neon-gemini-cli'), opusPi), ratio(perTask(neon, 'neon-pi'), opusPi)]),
    'claude-opus-5-6': span([1.1, ratio(perTask(shootout, 'opus-claude-code'), opusPi) * 1.1]),
  },
  native_assistant: {
    'gpt-6.3-astra': span([repricedChat(CX, 'gpt-6.3-astra'), 2 * repricedChat(CX, 'gpt-6.3-astra')]),
    'gemini-4-neon': span([repricedChat(CC, 'gemini-4-neon'), 4 * repricedChat(CC, 'gemini-4-neon')]),
    'claude-opus-5-6': span([0.9 * opusInClaudeCode, 1.25 * opusInClaudeCode]),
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
  const soft = SOFTWARE.map((t) => softwareRuns(t));
  const asst = ASSISTANT.map((a) => ({ scale: a.scale, xs: chatRuns('openclaw-opus-none-mu-v031-dev', a.like).map(dollars) }));
  const got = new Map<string, number[]>();
  const add = (key: string, usd: number) => { const xs = got.get(key) ?? []; xs.push(usd); got.set(key, xs); };
  for (let i = 0; i < draws; i++) {
    const medium = within(MEDIUM), saving = within(CLAW), off = within(NEW_TASK);
    const blocks = new Map<string, number>();
    let shared = 0, nativeSoftware = 0, nativeAssistant = 0;
    for (const m of MODELS) {
      const s = within(RATIOS.software[m]), a = within(RATIOS.assistant[m]) * saving * off;
      const total = (xs: number[]) => xs.reduce((x, y) => x + y, 0);
      const keep = (setting: string, tasks: readonly string[], usd: number[], factor: number) => { usd.forEach((x, t) => { const key = `${tasks[t]}-${setting}`; blocks.set(key, (blocks.get(key) ?? 0) + x * factor); }); return total(usd) * factor; };
      const software = () => soft.map(pick), assistant = () => asst.map((t) => pick(t.xs) * t.scale);
      const cost = { 'software shared medium': keep('shared-medium', RUN_AS, software(), s * medium), 'software shared high': keep('shared-high', RUN_AS, software(), s), 'assistant shared medium': keep('shared-medium', ASSISTANT_IDS, assistant(), a * medium), 'assistant shared high': keep('shared-high', ASSISTANT_IDS, assistant(), a) };
      const ownTasks = software(), ns = keep('own-high', RUN_AS, ownTasks, within(RATIOS.native_software[m])), na = total(assistant()) * within(RATIOS.native_assistant[m]) * off;
      for (const [key, usd] of Object.entries({ ...cost, 'software native high': ns, 'assistant native high': na })) add(`${key} ${m}`, usd);
      shared += Object.values(cost).reduce((x, y) => x + y, 0); nativeSoftware += ns; nativeAssistant += na;
    }
    for (const [key, usd] of blocks) add(`block ${key}`, usd);
    add('shared', shared); add('native software', nativeSoftware); add('native assistant', nativeAssistant);
    add('planned', shared + nativeSoftware + MACHINES_USD);
    add('planned plus native assistant', shared + nativeSoftware + nativeAssistant + MACHINES_USD);
  }
  const line = (key: string) => ({ likely_usd: Math.round(quantile(got.get(key)!, 0.5) * 100) / 100, high_usd: Math.round(quantile(got.get(key)!, 0.95) * 100) / 100 });
  const S = MODELS.length * SOFTWARE.length, A = MODELS.length * ASSISTANT.length;
  return {
    schema_version: 1, cap_usd: CAP_USD, machines_usd: Math.round(MACHINES_USD * 100) / 100, draws, ratios: RATIOS, openclaw_version_factor: CLAW, medium_factor: MEDIUM,
    planned: { runs: 3 * S + 2 * A, ...line('planned') }, with_native_assistant: { runs: 3 * S + 3 * A, ...line('planned plus native assistant') },
    legs: [{ leg: 'shared', runs: 2 * S + 2 * A, ...line('shared') }, { leg: 'native software', runs: S, ...line('native software') }, { leg: 'native assistant', runs: A, ...line('native assistant') }],
    blocks: Object.fromEntries([...got.keys()].filter((k) => k.startsWith('block ')).sort().map((k) => [k.slice(6), line(k)])),
    parts: [...got.keys()].filter((k) => MODELS.some((m) => k.endsWith(m))).sort().map((k) => ({ part: k, ...line(k) })),
  };
}

if (import.meta.main) {
  const s = summary();
  const at = process.argv.indexOf('--write');
  if (at > 0) writeFileSync(process.argv[at + 1]!, JSON.stringify(s, null, 2) + '\n');
  for (const [job, by] of Object.entries(s.ratios)) for (const [m, [lo, hi]] of Object.entries(by)) console.log(`${job.padEnd(9)} ${m.padEnd(16)} ${lo.toFixed(2)} to ${hi.toFixed(2)} times Opus 5.5 at high`);
  const show = (name: string, x: { likely_usd: number; high_usd: number }) => console.log(`${name.padEnd(42)} likely ${x.likely_usd.toFixed(2).padStart(6)}  high ${x.high_usd.toFixed(2).padStart(6)}`);
  for (const p of s.parts) show(p.part, p);
  for (const l of s.legs) show(`${l.leg}, ${l.runs} runs`, l);
  show(`planned with machines, ${s.planned.runs} runs`, s.planned);
  show(`and native assistant, ${s.with_native_assistant.runs} runs`, s.with_native_assistant);
}
