#!/usr/bin/env bun
// What docs/benchmarks/2026-12-frontier-hard-bugs may conclude from its 12 runs. Fixed before any of them.
//   bun scripts/frontier-hard-bugs/rule.ts --out <run dir>     after run.ts --report has written results.json
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { NAMES, type ModelName } from '../frontier-job-fit/plan.ts';
import type { State } from '../frontier-job-fit/run.ts';

/** One bug: whether each model fixed it, or null when its block is left out. */
export type Outcome = Record<ModelName, boolean> | null;
export type Verdict = { second_round: boolean; why: string };

/** A second round can be asked for only when the first can tell the models apart: all 12 runs count, 3 to 9 pass, and at least 2 bugs
 *  were fixed by one model and not by another. It still needs its own approval. */
export function secondRound(bugs: readonly Outcome[]): Verdict {
  const done = bugs.filter((b): b is Record<ModelName, boolean> => b !== null);
  if (done.length < 4) return { second_round: false, why: `only ${done.length} of 4 bugs have a result from all three models` };
  const passes = done.reduce((n, b) => n + NAMES.filter((m) => b[m]).length, 0), split = done.filter((b) => new Set(NAMES.map((m) => b[m])).size === 2).length;
  if (passes === 12) return { second_round: false, why: 'all 12 runs passed: these bugs are too easy to tell the models apart, which does not show that the models are equally good' };
  if (passes > 9) return { second_round: false, why: `${passes} of 12 runs passed: too easy to tell the models apart` };
  if (passes < 3) return { second_round: false, why: `${passes} of 12 runs passed: too hard to tell the models apart` };
  if (split < 2) return { second_round: false, why: `the models differed on ${split} of 4 bugs, and it takes 2` };
  return { second_round: true, why: `${passes} of 12 runs passed and the models differed on ${split} of 4 bugs` };
}

/** A run that fetched the project's own code did not solve the bug, whatever its tests say. */
export const outcomes = (s: State): Outcome[] => s.blocks.map((b) => (b.complete ? (Object.fromEntries(b.runs.map((r) => [r.model, r.status === 'pass'])) as Record<ModelName, boolean>) : null));

if (import.meta.main) {
  const s = JSON.parse(readFileSync(join(resolve(process.argv[process.argv.indexOf('--out') + 1] ?? '.'), 'results.json'), 'utf8')) as State;
  const v = secondRound(outcomes(s));
  console.log(`Second round: ${v.second_round ? 'worth asking for' : 'no'}; ${v.why}.`);
}
