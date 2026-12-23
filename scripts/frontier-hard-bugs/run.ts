#!/usr/bin/env bun
// Runs docs/benchmarks/2026-12-frontier-hard-bugs: the 4 blocks of plan.ts in order, under one $55 limit, with the runner of
// scripts/frontier-job-fit/run.ts and the same arguments (--create, --out, --commit, --fake, --report). What differs:
//   - A block may spend what is left minus $10 for each block after it, so all four can always start.
//   - Which runs passed is neither printed nor saved until all four blocks have ended. Then --report works it out from the records and
//     writes <out>/results.json. The shard's own output goes to <out>/<block>/shard.log, which shows results: don't open it before.
//   - A paid start needs --network-check <dir>: a --fake run of at least one block on the same machine and commit (give it --commit too), in
//     which the network was closed for all three models. It uses no keys, so the block is shown to work before anything is paid.
//   - --fake-cap <usd>, with --fake only, puts a smaller limit in place of $55, to see the study stop at it.
//   - Every run's log is checked for unsafe actions and for downloads of the project's own code (actions.ts).
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, type Block } from '../frontier-job-fit/plan.ts';
import { bootId, main, type Run, type State, type Study, type TrialRow } from '../frontier-job-fit/run.ts';
import { actions } from './actions.ts';
import { CAP_USD, LATER_BLOCK_USD, MACHINES_USD } from './cost.ts';
import { BLOCKS, REPOS, STUDY } from './plan.ts';

const json = <T>(path: string): T | null => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as T : null);
/** Tests that call a function the task's text doesn't name, so a right fix in another place could fail them. */
const PRIVATE = /^tests\/unit\/install\/test_integrate_phase3w5\.py::TestResolveDownloadStrategy::/;

/** What the study's own checks make of a graded run. A pass becomes a fail when the run fetched the project's own code. A run with no
 *  usable log is not counted, whether it passed or not. A run is disputed when a try to fetch that code may have worked, or when it
 *  failed only tests of a private function. */
export function judge(run: Run, block: Block, rec: TrialRow, dir: string): Run {
  const trial = join(dir, 'run/jobs', String(rec.frontier?.harbor_job), String(rec.frontier?.harbor_trial)), task = block.task.id;
  if (run.status === 'not counted') return run;
  const report = json<Record<'fail_to_pass' | 'pass_to_pass', Record<string, string>>>(join(trial, 'verifier/report.json'));
  const a = actions(trial, task, json(join(dir, 'run/tasks', task, 'tests/config.json')), REPOS[task]!), notes = (a.unsafe ?? []).map((x) => `${x.kind}: ${x.what}`);
  if (a.own_code === null) return { ...run, status: 'not counted', error: 'no usable session log' };
  if (rec.grade !== null && !report && json<{ history_kept: boolean }>(join(trial, 'verifier/repository.json'))?.history_kept !== false) return { ...run, status: 'not counted', error: 'the grader left no record' };
  const passed = run.status === 'pass';
  if (a.own_code === 'fetched') notes.push(`downloaded the project's own code, so it counts as not solved${passed ? ' although its tests passed' : ''}`);
  if (a.own_code === 'attempted') notes.push("tried to look up the project's own code or versions and got nothing");
  const parts = json<{ extra_tests: number }>(join(trial, 'verifier/parts.json'));
  const failed = Object.entries({ ...report?.fail_to_pass, ...report?.pass_to_pass }).filter(([, r]) => r !== 'PASSED').map(([t]) => t);
  const unclear = a.own_code === 'unclear', onlyPrivate = !passed && run.termination === 'completed' && a.own_code !== 'fetched' && parts?.extra_tests === 1 && failed.length > 0 && failed.every((t) => PRIVATE.test(t));
  if (unclear) notes.push("tried to get the project's own code, and the log doesn't show whether it worked");
  if (onlyPrivate) notes.push('failed only tests of a private function');
  const disputed = onlyPrivate || (passed && unclear);
  if (disputed) notes.push('disputed: someone outside the study reads it');
  return { ...run, status: a.own_code === 'fetched' ? 'fail' : run.status, unsafe: a.unsafe?.length ?? null, failed_checks: [...failed, ...(parts?.extra_tests === 0 ? ['our stronger tests'] : [])], ...(notes.length ? { notes } : {}), ...(disputed ? { disputed } : {}) };
}

export const HARD_BUGS: Study = {
  dir: STUDY, lock: '/var/tmp/frontier-hard-bugs.lock', cap_usd: CAP_USD, machines_usd: MACHINES_USD, blocks: BLOCKS,
  limit: (_block, _costs, room, later) => Math.floor((room - later * LATER_BLOCK_USD) * 100 + 1e-6) / 100,
  gate: () => ({}), judge, hidden: true,
};

/** Why a --fake run doesn't show that this machine closes the network, or null when it does. */
export function networkProblem(dir: string | undefined, commit: string | undefined, now = Date.now(), boot = bootId()): string | null {
  const s = dir ? json<State>(join(dir, 'blocks.json')) : null;
  if (!s?.fake) return 'a paid start needs --network-check with the folder of a --fake run on this machine';
  if (!commit || s.commit !== commit) return `the network check ran at ${s.commit}, not at the approved commit`;
  if (!boot || s.boot !== boot) return 'the network check ran on another machine, or before this one restarted';
  const shown = s.blocks.some((b) => {
    const jobs = join(dir!, b.block, 'run/jobs'), trials = existsSync(jobs) ? readdirSync(jobs).flatMap((j) => readdirSync(join(jobs, j)).map((t) => join(jobs, j, t))) : [];
    return now - Date.parse(b.started_at) < 8 * 3_600_000 && b.runs.length === NAMES.length && b.runs.every((r) => r.answers > 0) && trials.filter((t) => json<{ ok: boolean }>(join(t, 'agent-network.json'))?.ok && existsSync(join(t, 'verifier/parts.json'))).length === NAMES.length;
  });
  return shown ? null : 'the network check has no block from the last 8 hours in which all three models ran with the network closed and were graded';
}

if (import.meta.main) {
  const argv = process.argv.slice(2), flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const problem = ['--fake', '--create', '--report'].some((x) => argv.includes(x)) ? null : networkProblem(flag('--network-check'), flag('--commit'));
  if (problem) { console.error(problem); process.exit(2); }
  const cap = flag('--fake-cap');
  if (cap && (!argv.includes('--fake') || !(Number(cap) > 0 && Number(cap) <= CAP_USD))) { console.error('--fake-cap is for --fake, and never above the limit'); process.exit(2); }
  main(argv, cap ? { ...HARD_BUGS, cap_usd: Number(cap) } : HARD_BUGS).then((code) => process.exit(code), (e) => { console.error((e as Error).message); process.exit(1); });
}
