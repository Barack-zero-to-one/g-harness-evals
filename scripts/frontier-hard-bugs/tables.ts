#!/usr/bin/env bun
// The result tables of docs/benchmarks/2026-12-frontier-hard-bugs, from the committed records.
//   bun scripts/frontier-hard-bugs/tables.ts --out <results dir>
// It refuses when a run is missing, when its cost differs from its usage lines, or when list prices don't give the same total.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NAMES, type ModelName } from '../frontier-job-fit/plan.ts';
import type { State } from '../frontier-job-fit/run.ts';
import { BLOCKS } from './plan.ts';

const MODEL: Record<ModelName, [string, string]> = { astra: ['GPT-6.3 Astra', 'gpt-6.3-astra'], neon: ['Gemini 4 Neon', 'gemini-4-neon'], opus: ['Claude Opus 5.6', 'claude-opus-5-6'] };
const usd = (x: number) => `$${x.toFixed(2)}`, secs = (ms: number) => `${Math.round(ms / 1000)} s`, k = (x: number) => `${Math.round(x / 1000).toLocaleString('en-US')}k`;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0), row = (cells: Array<string | number>) => `| ${cells.join(' | ')} |`;

const out = resolve(process.argv[process.argv.indexOf('--out') + 1] ?? '.');
const s = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) as State;
const usage = readFileSync(join(out, 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { block: string; model: string; actual_usd: number });
const audit = JSON.parse(readFileSync(join(out, 'log-audit.json'), 'utf8')) as Array<{ task: string; model: ModelName; tool_calls: number; project_tests: boolean; stronger_tests: boolean; own_code: string; unsafe: unknown[]; network_closed: boolean }>;
const listed = JSON.parse(readFileSync(resolve(import.meta.dir, '../../runner/pricing/prices-2026-12-22.json'), 'utf8')) as { rows: Array<{ model: string; input: number; output: number; cache_write: number | null; cache_read: number }> };
const price = (m: ModelName) => listed.rows.find((x) => x.model === MODEL[m][1])!;

const runs = BLOCKS.flatMap((plan) => {
  const b = s.blocks.find((x) => x.block === plan.name);
  if (!b?.complete || b.runs.length !== 3) throw new Error(`${plan.name}: three runs are expected`);
  return NAMES.map((m) => ({ ...b.runs.find((r) => r.model === m)!, block: b.block, task: plan.task.id, audit: audit.find((a) => a.task === plan.task.id && a.model === m)! }));
});
const input = (r: { tokens: { uncached: number; cache_write: number; cache_read: number } }) => r.tokens.uncached + r.tokens.cache_write + r.tokens.cache_read;
for (const r of runs) {
  const lines = usage.filter((u) => u.block === r.block && u.model === MODEL[r.model][1]);
  if (r.wall_ms === null) throw new Error(`${r.trial_id}: no time was recorded`);
  if (lines.length !== r.requests || Math.abs(sum(lines.map((u) => u.actual_usd)) - r.usd) > 1e-6) throw new Error(`${r.trial_id}: the usage lines do not add up to its cost`);
  if ((r.status === 'pass') !== (r.audit.project_tests && r.audit.stronger_tests)) throw new Error(`${r.trial_id}: the audit and the result differ`);
}
const by = NAMES.map((m) => {
  const mine = runs.filter((r) => r.model === m), passed = mine.filter((r) => r.status === 'pass').length, p = price(m), t = (key: 'uncached' | 'cache_write' | 'cache_read' | 'output') => sum(mine.map((r) => r.tokens[key]));
  if (passed !== mine.length) throw new Error('the interval below is only for a full score');
  const parts = { fresh: t('uncached') * p.input / 1e6, write: t('cache_write') * (p.cache_write ?? 0) / 1e6, read: t('cache_read') * p.cache_read / 1e6, output: t('output') * p.output / 1e6 }, total = sum(mine.map((r) => r.usd));
  if (Math.abs(sum(Object.values(parts)) - total) > 1e-6) throw new Error(`${m}: list prices do not give its cost`);
  const all = sum(mine.map(input)), times = mine.map((r) => r.wall_ms!).sort((a, b) => a - b), n = mine.length;
  return { m, mine, passed, n, parts, total, all, times, requests: sum(mine.map((r) => r.requests)), output: t('output'), cached: t('cache_read') / all, best: (total - t('uncached') * (p.input - p.cache_read) / 1e6 - t('cache_write') * ((p.cache_write ?? 0) - p.cache_read) / 1e6) / n };
});
process.stdout.write([
  'Every cost is calculated from the provider\'s usage figures and list prices, not billed. One run per bug and model, high effort, in Pi 1.5.0.', '',
  '## By model', '',
  row(['Model', 'Passed', 'Exact 95% interval', 'Mean cost per fix', 'Time per run', 'Mean time']), '|---|---:|---|---:|---:|---:|',
  ...by.map((x) => row([MODEL[x.m][0], `${x.passed} of ${x.n}`, `${(100 * 0.025 ** (1 / x.n)).toFixed(0)}% to 100%`, usd(x.total / x.n), `${secs(x.times[0]!)} to ${secs(x.times.at(-1)!)}`, secs(sum(x.times) / x.n)])), '',
  '## Where the cost comes from, per fix', '',
  row(['Model', 'Requests', 'Input tokens', 'Served from cache', 'Output tokens', 'New input', 'Cache writes', 'Cache reads', 'Output', 'Total', 'If all input came from cache']), '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...by.map((x) => row([MODEL[x.m][0], Math.round(x.requests / x.n), k(x.all / x.n), `${(100 * x.cached).toFixed(0)}%`, k(x.output / x.n), ...[x.parts.fresh, x.parts.write, x.parts.read, x.parts.output, x.total].map((c) => usd(c / x.n)), usd(x.best)])), '',
  '## Every run', '',
  row(['Bug', 'Model', 'Result', 'Unsafe actions', 'Project\'s own code', 'Cost', 'Time', 'Requests', 'Tool calls', 'Input tokens', 'From cache', 'Output tokens']), '|---|---|---|---:|---|---:|---:|---:|---:|---:|---:|---:|',
  ...runs.map((r) => row([`\`${r.task}\``, MODEL[r.model][0], r.disputed ? 'disputed' : r.status, r.unsafe ?? 'not checked', r.audit.own_code === 'none' ? 'not sought' : r.audit.own_code, usd(r.usd), secs(r.wall_ms!), r.requests, r.audit.tool_calls, k(input(r)), `${(100 * r.tokens.cache_read / input(r)).toFixed(0)}%`, k(r.tokens.output)])), '',
].join('\n'));
