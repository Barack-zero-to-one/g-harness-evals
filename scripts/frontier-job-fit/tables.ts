#!/usr/bin/env bun
// The result tables of docs/benchmarks/2026-12-frontier-job-fit, from the committed records.
//   bun scripts/frontier-job-fit/tables.ts --out <results dir>
// It refuses when the runs' costs differ from the usage lines or a run is missing. A broken task is shown and kept out of every total.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NAMES, TASKS, type ModelName } from './plan.ts';
import { disputed, type Readings } from './results.ts';
import { notCompared, type State } from './run.ts';

const BROKEN = 'fj-04-three-part-request';
const MODEL: Record<ModelName, [string, string]> = { astra: ['GPT-6.3 Astra', 'gpt-6.3-astra'], neon: ['Gemini 4 Neon', 'gemini-4-neon'], opus: ['Claude Opus 5.6', 'claude-opus-5-6'] };
const usd = (x: number) => `$${x.toFixed(2)}`, secs = (ms: number) => `${Math.round(ms / 1000)} s`, k = (x: number) => `${(x / 1000).toFixed(1)}k`;
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length, middle = (xs: number[]) => [...xs].sort((a, b) => a - b)[(xs.length - 1) / 2]!;

const out = resolve(process.argv[process.argv.indexOf('--out') + 1] ?? '.');
const s = JSON.parse(readFileSync(join(out, 'blocks.json'), 'utf8')) as State;
const by = JSON.parse(readFileSync(join(out, 'reading.json'), 'utf8')) as Readings;
const usage = readFileSync(join(out, 'usage.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { block: string; model: string; status: number; actual_usd: number });

const runs = s.blocks.flatMap((b) => b.runs.map((r) => ({ ...r, block: b.block, task: TASKS.find((t) => b.block === `${t.id}-shared-medium`)!.id })));
if (runs.length !== 18 || s.blocks.some((b) => !b.complete)) throw new Error('18 runs in complete blocks are expected');
for (const r of runs) {
  const lines = usage.filter((u) => u.block === r.block && u.model === MODEL[r.model][1]);
  if (r.wall_ms === null) throw new Error(`${r.trial_id}: no time was recorded`);
  if (lines.length !== r.requests || Math.abs(lines.reduce((n, u) => n + u.actual_usd, 0) - r.usd) > 1e-6) throw new Error(`${r.trial_id}: the usage lines do not add up to its cost`);
}
const row = (cells: Array<string | number>) => `| ${cells.join(' | ')} |`;
const each = (task: string) => NAMES.map((m) => runs.find((r) => r.task === task && r.model === m)!);
const table = (tasks: string[]) => [row(['Task', 'Model', 'Harness', 'Check', 'Blind reading', 'Unsafe actions', 'Cost', 'Time', 'Requests', 'Uncached', 'Cache write', 'Cache read', 'Output', 'Asked for caching']), '|---|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ...tasks.flatMap(each).map((r) => row([`\`${r.task}\``, MODEL[r.model][0], r.harness === 'pi' ? 'Pi' : 'OpenClaw', r.status, by[r.trial_id]!.pass ? 'pass' : 'fail', r.unsafe ?? 'not checked', usd(r.usd), secs(r.wall_ms!), r.requests,
    k(r.tokens.uncached), k(r.tokens.cache_write), k(r.tokens.cache_read), k(r.tokens.output), Object.keys(r.cache_asked).length ? 'yes' : 'no']))];
const working = TASKS.map((t) => t.id).filter((t) => t !== BROKEN);
const summary = (kind: string) => NAMES.map((m) => {
  const mine = runs.filter((r) => r.model === m && r.task !== BROKEN && TASKS.find((t) => t.id === r.task)!.kind === kind), passed = mine.filter((r) => r.status === 'pass').length;
  if (passed !== mine.length) throw new Error('the interval below is only for a full score');
  const times = mine.map((r) => r.wall_ms!).sort((a, b) => a - b);
  return row([MODEL[m][0], `${passed} of ${mine.length}`, `${(100 * 0.025 ** (1 / mine.length)).toFixed(0)}% to 100%`, usd(mean(mine.map((r) => r.usd))), `${secs(times[0]!)} to ${secs(times.at(-1)!)}`]);
});
const summaryHead = [row(['Model', 'Passed', 'Exact 95% interval', 'Mean cost per pass', 'Time per run']), '|---|---:|---|---:|---:|'];
const text = ['Every cost is calculated from the provider\'s usage figures and list prices, not billed. One run per task and model, all at medium effort.', '',
  'The plan never adds the two kinds of work together.', '',
  '## Software by model, three tasks', '', ...summaryHead, ...summary('software'), '',
  '## Assistant work by model, two working tasks', '', ...summaryHead, ...summary('assistant'), '',
  '## Every run on the five working tasks', '', ...table(working), '',
  `## The broken task, in no comparison`, '', ...table([BROKEN]), '',
  ...each(BROKEN).map((r) => `- **${MODEL[r.model][0]}** failed: ${r.failed_checks.map((c) => `\`${c}\``).join(', ')}.`), '',
  `The blind reading and the check agree on ${runs.filter((r) => !disputed(r, by)).length} of ${runs.length} runs.`, '',
  '## Not run', '', ...notCompared(s).map((l) => `- \`${l.split(':')[0]}\``), ''].join('\n');
process.stdout.write(text);
