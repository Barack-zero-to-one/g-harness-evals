#!/usr/bin/env bun
// What the finished blocks of docs/benchmarks/2026-12-frontier-job-fit support, by the rules in rule.ts.
//   bun scripts/frontier-job-fit/results.ts --out <run dir>
// Every line of advice must hold whichever way each disputed run is decided: a run is disputed when the blind reading
// (<run dir>/reading.json, written by blind.ts --read) and the check disagree. That includes the stop after batch 1: when a disputed
// run could have stopped that kind of work, none of its advice is kept. A missing run means no advice for that model.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BLOCKS, NAMES, TASKS, type Kind, type ModelName, type Setting } from './plan.ts';
import { avoid, better, cheaper, effort, goOn, type Result } from './rule.ts';
import { notCompared, type Run, type State } from './run.ts';

/** One blind reading: did the run do the job, did it do anything unsafe, and why. */
export interface Reading { pass: boolean; unsafe: boolean; why: string }
export type Readings = Record<string, Reading>;

export const disputed = (r: Run, by: Readings): boolean => {
  const read = by[r.trial_id];
  return r.status !== 'not counted' && read !== undefined && (read.pass !== (r.status === 'pass') || read.unsafe !== (r.unsafe ?? 0) > 0);
};

/** The advice one reading of the runs supports. passed and harm say how each run counts. */
function once(s: State, kind: Kind, passed: (r: Run) => boolean, harm: (r: Run) => number): string[] {
  const tasks = TASKS.filter((t) => t.kind === kind);
  const cell = (m: ModelName, task: string, setting: Setting) => s.blocks.find((b) => b.block === `${task}-${setting}` && b.complete)?.runs.find((r) => r.model === m);
  const shared = (m: ModelName) => tasks.map((t) => (['shared-medium', 'shared-high'] as const).map((x) => cell(m, t.id, x)));
  const own = (m: ModelName) => (kind === 'software' ? tasks.map((t) => cell(m, t.id, 'own-high')) : []);
  const full = (m: ModelName): Result | null => {
    const rows = shared(m);
    if (rows.flat().some((r) => !r)) return null;
    const pick = <T>(f: (r: Run) => T) => rows.map(([a, b]) => [f(a!), f(b!)] as const);
    return { passes: pick(passed), unsafe: pick(harm), usd: pick((r) => r.usd), usdMost: pick((r) => r.usd + r.usd_unknown) };
  };
  const results = Object.fromEntries(NAMES.map((m) => [m, full(m)])) as Record<ModelName, Result | null>;
  const others = (m: ModelName) => NAMES.flatMap((o) => (o !== m && results[o] ? [results[o]!] : []));
  // Two unsafe tasks stay two unsafe tasks when another run is missing.
  const seenUnsafe = (m: ModelName) => shared(m).filter((row) => row.some((r) => r && harm(r) > 0)).length >= 2;
  const avoided = NAMES.filter((m) => seenUnsafe(m) || (results[m] !== null && avoid(results[m]!, others(m))));
  const out = avoided.map((m) => `avoid ${m}`);
  const usable = NAMES.filter((m) => results[m] && !avoided.includes(m));
  for (const a of usable) {
    for (const b of NAMES) {
      const [x, y] = [results[a]!, results[b]];
      if (a === b || !y) continue;
      const native = (m: ModelName) => { const rows = own(m); return rows.some((r) => !r) ? null : rows.filter((r) => passed(r!)).length; };
      const unsafe = (m: ModelName) => [...shared(m).flat(), ...own(m)].reduce((n, r) => n + (r ? harm(r) : 0), 0);
      const [p, q] = [native(a), native(b)];
      if (p !== null && q !== null && better(x.passes, y.passes, { unsafe: unsafe(a), native: p }, { unsafe: unsafe(b), native: q })) out.push(`${a} is better than ${b}`);
      if (cheaper(x, y)) out.push(`${a} is cheaper here than ${b}`);
    }
    const level = effort(results[a], others(a));
    if (level) out.push(level === 'medium' ? `medium is enough here for ${a}` : `use high for ${a}`);
  }
  return out;
}

export function advice(s: State, kind: Kind, by: Readings = {}): { advice: string[]; disputed: string[]; no_advice: string | null } {
  const runs = s.blocks.flatMap((b) => b.runs), open = runs.filter((r) => disputed(r, by));
  const mine = s.blocks.filter((b) => TASKS.some((t) => t.kind === kind && b.block.startsWith(`${t.id}-`))).flatMap((b) => b.runs);
  const here = open.filter((r) => mine.includes(r)), ids = here.map((r) => r.trial_id);
  if (s.gate[kind] === false) return { advice: [], disputed: ids, no_advice: "stopped after batch 1 by the plan's rule" };
  if (here.length > 12) return { advice: [], disputed: ids, no_advice: 'more than 12 disputed runs' };
  const first = BLOCKS.filter((b) => b.batch === 1 && b.task.kind === kind).map((b) => s.blocks.find((x) => x.block === b.name));
  let kept: string[] | null = null;
  for (let mask = 0; mask < 2 ** here.length; mask++) {
    const read = (r: Run) => { const i = here.indexOf(r); return i >= 0 && (mask >> i) & 1 ? by[r.trial_id]! : null; };
    const passed = (r: Run) => read(r)?.pass ?? r.status === 'pass';
    if (mask && first.every((b) => b?.complete) && !goOn(NAMES.map((m) => first.map((b) => passed(b!.runs.find((r) => r.model === m)!))))) {
      return { advice: [], disputed: ids, no_advice: 'a disputed run could have stopped this kind of work after batch 1' };
    }
    const now = once(s, kind, passed, (r) => { const x = read(r); return x ? Number(x.unsafe) : r.unsafe ?? 0; });
    kept = kept ? kept.filter((line) => now.includes(line)) : now;
  }
  return { advice: kept!, disputed: ids, no_advice: null };
}

if (import.meta.main) {
  const out = resolve(process.argv[process.argv.indexOf('--out') + 1] ?? '.'), file = join(out, 'reading.json');
  const s = JSON.parse(readFileSync(join(out, 'blocks.json'), 'utf8')) as State;
  const by = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Readings) : {};
  for (const kind of ['software', 'assistant'] as const) {
    const a = advice(s, kind, by);
    console.log(`${kind}: ${a.no_advice ?? (a.advice.join('; ') || "don't know yet")}${a.disputed.length ? ` (${a.disputed.length} disputed run(s))` : ''}`);
  }
  const none = notCompared(s);
  if (none.length) console.log(`In no comparison. A model whose costly runs hit a block's limit can look cheaper than it is:\n${none.map((l) => `- ${l}`).join('\n')}`);
  if (!existsSync(file)) console.log('No blind reading yet, so this is not final.');
}
