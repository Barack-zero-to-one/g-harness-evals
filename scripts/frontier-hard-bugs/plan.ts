#!/usr/bin/env bun
// The 4 blocks of docs/benchmarks/2026-12-frontier-hard-bugs in the order they run, and the plan files scripts/frontier-harbor reads.
//   bun scripts/frontier-hard-bugs/plan.ts [--write]
// A block is one real bug on the three models, one run each, at high effort in Pi. The models, limits and runner are the ones of
// docs/benchmarks/2026-12-frontier-job-fit; what is new is in run.ts, actions.ts and rule.ts beside this file.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { requireEffort } from '../../runner/proxy/effort.ts';
import { sharedOrder } from '../frontier-harbor/materialize.ts';
import { cellId, FIRST_REQUEST_TOKENS, MAX_OUTPUT_TOKENS, MODELS, NAMES, preregOf, REPO, type Block, type Task } from '../frontier-job-fit/plan.ts';
import { CAP_USD, MACHINES_USD } from './cost.ts';

export const STUDY = 'docs/benchmarks/2026-12-frontier-hard-bugs';
export const RUN_ID = 'frontier-hard-bugs-2026-12';
export const SEED = 'frontier-hard-bugs-2026-12-23';
/** Each bug and where its repository is in its image. */
export const REPOS: Record<string, string> = {
  'microsoft__apm-1553': '/apm', 'fallow-rs__fallow-821': '/fallow', 'gleam-lang__gleam-5798': '/gleam', 'marimo-team__marimo-9754': '/marimo',
};
export const TASKS: readonly Task[] = Object.keys(REPOS).map((id) => ({ id, kind: 'software', source: 'swe' }));
/** The seeded order, with gleam moved to the end: its text was still being checked when the study was to start, so it can be left out. */
const LAST = 'gleam-lang__gleam-5798', seeded = sharedOrder(TASKS.map((t) => t.id), SEED);
export const BLOCKS: readonly Block[] = [...seeded.filter((id) => id !== LAST), LAST]
  .map((id) => ({ name: `${id}-shared-high`, batch: 1, setting: 'shared-high', effort: 'high', task: TASKS.find((t) => t.id === id)! }));
const LEASE_USD = Math.floor((CAP_USD - MACHINES_USD) * 100) / 100;

const harborPlan = ({ name, setting, effort, task }: Block) => ({
  schema: 'frontier-harbor/1', run_id: `${RUN_ID}-${task.id.replace(/^.*__/, '')}`,
  task_list: { file: 'scripts/frontier-harbor/pin-swe-rebench-07-2026.json' }, extra_checks: 'scripts/frontier-hard-bugs/checks', agent_network: 'proxy-only',
  shared_order_seed: SEED, cap_usd: CAP_USD, reserve_usd: Math.round((CAP_USD - LEASE_USD) * 100) / 100, concurrency: 1, parallel_cells: true,
  limits: { max_output_tokens: MAX_OUTPUT_TOKENS, first_request_tokens: FIRST_REQUEST_TOKENS, one_budget: true, charge_refusals: true },
  cells: NAMES.map((m) => ({
    id: cellId(task.id, setting, m), model: MODELS[m], harness: 'pi', attempts: 1, effort: requireEffort(MODELS[m], effort),
    tasks: { subset: `${STUDY}/swe-tasks.json`, key: task.id }, stage: 'core', priority: 1,
  })),
  shards: [{ name, cells: NAMES.map((m) => cellId(task.id, setting, m)), lease_usd: LEASE_USD }],
});

export const FILES: Record<string, () => unknown> = {
  ...Object.fromEntries(BLOCKS.map((b) => [preregOf(b.task), () => harborPlan(b)])),
  'swe-tasks.json': () => ({ subsets: Object.fromEntries(TASKS.map((t) => [t.id, { tasks: [t.id] }])) }),
};
export const render = (name: string) => JSON.stringify(FILES[name]!(), null, 1) + '\n';

if (import.meta.main) {
  for (const name of Object.keys(FILES)) {
    const path = join(REPO, STUDY, name);
    if (process.argv.includes('--write')) writeFileSync(path, render(name));
    else if (readFileSync(path, 'utf8') !== render(name)) { console.error(`${name} is not what this file writes; run it with --write`); process.exitCode = 1; }
  }
  for (const [i, b] of BLOCKS.entries()) console.log(`${i + 1}  ${b.name}`);
}
