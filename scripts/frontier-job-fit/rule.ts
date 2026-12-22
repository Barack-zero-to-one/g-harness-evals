#!/usr/bin/env bun
// The "better at the job" rule of docs/benchmarks/2026-12-frontier-job-fit/PREREGISTRATION.md, and how often it is met by luck.
//   bun scripts/frontier-job-fit/rule.ts

/** One model's passes on one kind of work: a row per task, [medium, high]. */
export type Passes = ReadonlyArray<readonly [boolean, boolean]>;

export function better(a: Passes, b: Passes, unsafeA = 0, unsafeB = 0): boolean {
  if (a.length !== b.length || a.length !== 4) throw new Error('the rule needs the same 4 tasks for both models');
  const lead = a.map((x, t) => [0, 1].map((e) => Number(x[e]) - Number(b[t]![e])));
  const total = lead.flat().reduce((s, x) => s + x, 0);
  return unsafeA <= unsafeB && total >= 4 && lead.flat().every((x) => x >= 0)
    && lead.filter((x) => x[0]! + x[1]! > 0).length >= 3 && [0, 1].every((e) => lead.some((x) => x[e]! > 0));
}

/** Share of simulated studies in which the rule picks a winner. `same` is how often high effort simply repeats the medium result. */
export function pickRate(pA: number, pB: number, same: number, either: boolean, studies = 100_000, seed = 7): number {
  let s = seed;
  const next = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const draw = (p: number): Passes => Array.from({ length: 4 }, () => { const m = next() < p; return [m, next() < same ? m : next() < p] as const; });
  let hits = 0;
  for (let i = 0; i < studies; i++) { const a = draw(pA), b = draw(pB); if (better(a, b) || (either && better(b, a))) hits++; }
  return hits / studies;
}

if (import.meta.main) {
  for (const same of [0, 0.5, 1]) {
    const pct = (x: number) => (100 * x).toFixed(0).padStart(3) + '%';
    console.log(`high repeats medium ${pct(same)}: equal models (50%) ${pct(pickRate(0.5, 0.5, same, true))}  95% against 30% ${pct(pickRate(0.95, 0.3, same, false))}  90% against 50% ${pct(pickRate(0.9, 0.5, same, false))}`);
  }
}
