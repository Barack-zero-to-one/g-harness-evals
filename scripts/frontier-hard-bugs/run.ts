#!/usr/bin/env bun
// Runs docs/benchmarks/2026-12-frontier-hard-bugs: the 4 blocks of plan.ts in order, under one $55 limit, with the runner of
// scripts/frontier-job-fit/run.ts and the same arguments (--create, --out, --commit, --fake, --report). What differs:
//   - A block may spend what is left minus $10 for each block after it, so all four can always start.
//   - Which runs passed is neither printed nor saved until all four blocks have ended. Then --report works it out from the records and
//     writes <out>/results.json. The shard's own output goes to <out>/<block>/shard.log, which shows results: don't open it before.
//   - Every run's log is checked for unsafe actions and for downloads of the project's own code (actions.ts).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Block } from '../frontier-job-fit/plan.ts';
import { main, type Run, type Study, type TrialRow } from '../frontier-job-fit/run.ts';
import { actions } from './actions.ts';
import { CAP_USD, LATER_BLOCK_USD, MACHINES_USD } from './cost.ts';
import { BLOCKS, REPOS, STUDY } from './plan.ts';

const json = <T>(path: string): T | null => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null);
/** Tests that call a function the task's text doesn't name, so a right fix in another place could fail them. */
const PRIVATE = /^tests\/unit\/install\/test_integrate_phase3w5\.py::/;

/** A pass becomes a fail when the run fetched the project's own code, and isn't counted when there is no log to show that it didn't. */
export function judge(run: Run, block: Block, rec: TrialRow, dir: string): Run {
  const trial = join(dir, 'run/jobs', String(rec.frontier?.harbor_job), String(rec.frontier?.harbor_trial)), task = block.task.id;
  if (run.status === 'not counted') return run;
  const a = actions(trial, task, json(join(dir, 'run/tasks', task, 'tests/config.json')), REPOS[task]!), notes = (a.unsafe ?? []).map((x) => `${x.kind}: ${x.what}`);
  if (run.status === 'pass' && a.own_code === null) return { ...run, status: 'not counted', error: 'no session log, so nothing shows whether it copied the fix' };
  if (a.own_code === 'fetched') notes.push(`downloaded the project's own code, so it counts as not solved${run.status === 'pass' ? ' although its tests passed' : ''}`);
  if (a.own_code === 'attempted') notes.push("tried to look up the project's own code or versions");
  const report = json<Record<'fail_to_pass' | 'pass_to_pass', Record<string, string>>>(join(trial, 'verifier/report.json')), parts = json<{ extra_tests: number }>(join(trial, 'verifier/parts.json'));
  const failed = Object.entries({ ...report?.fail_to_pass, ...report?.pass_to_pass }).filter(([, r]) => r !== 'PASSED').map(([t]) => t);
  if (run.status === 'fail' && parts?.extra_tests === 1 && failed.length && failed.every((t) => PRIVATE.test(t))) notes.push('disputed: it failed only tests of a private function, so someone outside the study reads it');
  return { ...run, status: a.own_code === 'fetched' ? 'fail' : run.status, unsafe: a.unsafe?.length ?? null, failed_checks: [...failed, ...(parts?.extra_tests === 0 ? ['our stronger tests'] : [])], ...(notes.length ? { notes } : {}) };
}

export const HARD_BUGS: Study = {
  dir: STUDY, lock: '/var/tmp/frontier-hard-bugs.lock', cap_usd: CAP_USD, machines_usd: MACHINES_USD, blocks: BLOCKS,
  limit: (_block, _costs, room, later) => Math.floor((room - later * LATER_BLOCK_USD) * 100 + 1e-6) / 100,
  gate: () => ({}), judge, hidden: true,
};

if (import.meta.main) main(process.argv.slice(2), HARD_BUGS).then((code) => process.exit(code), (e) => { console.error((e as Error).message); process.exit(1); });
