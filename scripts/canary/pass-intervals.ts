#!/usr/bin/env bun
// Task-clustered 95% intervals for a canary baseline's pass rates, per model: each arm's rate, and the new release minus the
// previous one and minus the plain arm, paired by task and attempt.
//
//   bun scripts/canary/pass-intervals.ts --tasks-dir <dir> --trials <suite>=<trials.jsonl> [--trials ...] [--out <file.json>]
//
// It scores the tasks on the list in --tasks-dir with decide.ts's own passed(), and resamples whole tasks (runner/stats/, seed 65,
// 10,000 draws). An arm that passes nearly every trial gets a narrow interval that says little about small differences.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clusteredRate } from '../../runner/stats/clustered-rate.ts';
import { clusteredPairedDelta } from '../../runner/stats/paired.ts';
import { isExcluded, passed, readTrials, type Arm, type CanaryTrial, type ModelKey, type TasksFile } from './decide.ts';

const OPTIONS = { seed: 65, draws: 10_000 };

export function passIntervals(suite: string, trials: readonly CanaryTrial[], tasks: TasksFile) {
  return (Object.keys(tasks.models) as ModelKey[]).flatMap((model) => {
    const rows = trials.filter((t) => t.canary.model_key === model && tasks.models[model]!.tasks.includes(t.canary.task) && !isExcluded(t));
    if (!rows.length) return [];
    const arm = (a: Arm) => rows.filter((t) => t.canary.arm === a).map((t) => ({ id: `${t.canary.task}#${t.canary.attempt}`, cluster: t.canary.task, value: passed(t) ? 1 : 0 }));
    const rate = (a: Arm) => { const r = clusteredRate(arm(a).map((x) => ({ cluster: x.cluster, num: x.value, den: 1 })), OPTIONS); return { pass: r.num, n: r.den, ci95: r.ci95 }; };
    const delta = (from: Arm) => {
      const before = new Map(arm(from).map((x) => [x.id, x.value]));
      const r = clusteredPairedDelta(arm('new').flatMap((x) => (before.has(x.id) ? [{ id: x.id, cluster: x.cluster, a: before.get(x.id)!, b: x.value }] : [])), OPTIONS);
      return { delta: r.delta, ci95: r.ci95, pairs: r.n_pairs };
    };
    return [{ suite, model, tasks: tasks.models[model]!.tasks.length, plain: rate('plain'), prev: rate('prev'), new: rate('new'), new_minus_prev: delta('prev'), new_minus_plain: delta('plain') }];
  });
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const all = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] ? [argv[i + 1]!] : []));
  const [tasksDir] = all('--tasks-dir'), [out] = all('--out'), trials = all('--trials');
  if (!tasksDir || !trials.length) { console.error('pass-intervals: --tasks-dir and --trials are required'); process.exit(2); }
  const rows = trials.flatMap((spec) => {
    const [suite, file] = spec.split('=') as [string, string];
    const got = passIntervals(suite, readTrials([file]), JSON.parse(readFileSync(join(tasksDir, `tasks-${suite}.json`), 'utf8')) as TasksFile);
    const uneven = got.some((r) => !r.new.n || r.prev.n !== r.new.n || r.plain.n !== r.new.n || r.new_minus_prev.pairs !== r.new.n || r.new_minus_plain.pairs !== r.new.n);
    if (!got.length || uneven) { console.error(`pass-intervals: ${file} has no scored ${suite} trials, or its arms don't hold the same tries`); process.exit(2); }
    return got;
  });
  const text = JSON.stringify({ schema: 'canary-pass-intervals/1', ...OPTIONS, rows }, null, 2) + '\n';
  if (out) writeFileSync(out, text); else process.stdout.write(text);
}
