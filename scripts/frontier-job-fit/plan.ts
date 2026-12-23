#!/usr/bin/env bun
// The 15 blocks of docs/benchmarks/2026-12-frontier-job-fit in the order they run, and the plan files the two runners read.
//   bun scripts/frontier-job-fit/plan.ts [--write]
// A block is one task in one setting on the three models. Each software task has its own scripts/frontier-harbor plan with one
// shard per block; prereg-assistant.json is a runner/run.ts plan with three cells per block.
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sharedOrder } from '../frontier-harbor/materialize.ts';
import { requireEffort } from '../../runner/proxy/effort.ts';
import { CAP_USD, MACHINES_USD } from './cost.ts';

export const REPO = resolve(import.meta.dir, '../..');
export const STUDY = 'docs/benchmarks/2026-12-frontier-job-fit';
export const RUN_ID = 'frontier-job-fit-2026-12';
export const SEED = 'frontier-job-fit-2026-12-22';
/** Every request of every model asks for at most this many output tokens. */
export const MAX_OUTPUT_TOKENS = 32_000;
/** Input tokens the room for one more run reserves per model: above the largest first request seen without keys. */
export const FIRST_REQUEST_TOKENS = 30_000;
export const MODELS = { astra: 'openai:gpt-6.3-astra', neon: 'google:gemini-4-neon', opus: 'anthropic:claude-opus-5-6' } as const;
export type ModelName = keyof typeof MODELS;
export const NAMES = Object.keys(MODELS) as ModelName[];
export const VERSIONS = { pi: '1.5.0', openclaw: '2026.12.10', codex: '0.165.0', 'gemini-cli': '0.68.0', 'claude-code': '2.1.312' } as const;
const OWN: Record<ModelName, keyof typeof VERSIONS> = { astra: 'codex', neon: 'gemini-cli', opus: 'claude-code' };
export type Setting = 'shared-medium' | 'shared-high' | 'own-high';
export type Kind = 'software' | 'assistant';
export interface Task { id: string; kind: Kind; source: 'swe' | 'ship' | 'world' }
export const TASKS: readonly Task[] = [
  { id: 'tashfeenahmed__freellmapi-289', kind: 'software', source: 'swe' },
  { id: 'HKUDS__nanobot-4129', kind: 'software', source: 'swe' },
  { id: 'fj-ship-group-by', kind: 'software', source: 'ship' },
  { id: 'fj-01-split-approval', kind: 'assistant', source: 'world' },
  { id: 'fj-02-booking-rule-change', kind: 'assistant', source: 'world' },
  { id: 'fj-04-three-part-request', kind: 'assistant', source: 'world' },
];
export interface Block { name: string; batch: 1 | 2; setting: Setting; effort: 'medium' | 'high'; task: Task }
export const effortOf = (s: Setting) => (s === 'shared-medium' ? 'medium' : 'high');
export const cellId = (task: string, setting: Setting, model: ModelName) => `${task}-${setting}-${model}`;
export const harnessOf = (kind: Kind, setting: Setting, model: ModelName) => (setting === 'own-high' ? OWN[model] : kind === 'software' ? 'pi' : 'openclaw');

const block = (task: Task, setting: Setting): Block => ({ name: `${task.id}-${setting}`, batch: setting === 'shared-medium' ? 1 : 2, setting, effort: effortOf(setting), task });
const shuffled = (seed: string) => sharedOrder(TASKS.map((t) => t.id), seed).map((id) => TASKS.find((t) => t.id === id)!);
const high = shuffled(SEED + '/batch2'), [early, feature, bug] = high.filter((t) => t.kind === 'software') as [Task, Task, Task];
/** Batch 1, then batch 2, each in its own seeded task order, but with what the study can best do without at the end: the makers' own
 *  harnesses on the two GitHub tasks, the easier one last. Every Pi and OpenClaw block comes before those two, so losing them leaves
 *  medium against high effort whole, and leaves the makers' own harnesses compared with Pi on the tasks that have both. */
export const BLOCKS: readonly Block[] = [
  ...shuffled(SEED + '/batch1').map((t) => block(t, 'shared-medium')),
  block(early, 'shared-high'), block(early, 'own-high'),
  ...high.filter((t) => t.kind === 'assistant').map((t) => block(t, 'shared-high')),
  block(feature, 'shared-high'), block(bug, 'shared-high'), block(bug, 'own-high'), block(feature, 'own-high'),
];

const SETTINGS: Setting[] = ['shared-medium', 'shared-high', 'own-high'];
const LEASE_USD = Math.floor((CAP_USD - MACHINES_USD) * 100) / 100;

/** The short name of a software task in run ids and file names. */
const short = (id: string) => id.replace(/^.*__/, '');
export const harborRunId = (id: string) => `${RUN_ID}-${short(id)}`;
export const preregOf = (t: Task) => (t.source === 'world' ? 'prereg-assistant.json' : `prereg-${short(t.id)}.json`);

function harborPlan({ id, source }: Task) {
  const blocks = BLOCKS.filter((b) => b.task.id === id);
  return {
    schema: 'frontier-harbor/1', run_id: harborRunId(id),
    ...(source === 'swe'
      ? { task_list: { file: 'scripts/frontier-harbor/pin-swe-rebench-07-2026.json' }, extra_checks: 'scripts/frontier-job-fit/swe-checks' }
      : { repo_tasks: { dir: 'tasks/repo/frontier-handoff-v1/dev', cards: { review: 'harnesses/routes/gstack-cards/review.md', ship: 'harnesses/routes/gstack-cards/ship.md' } } }),
    shared_order_seed: SEED, cap_usd: CAP_USD, reserve_usd: Math.round((CAP_USD - LEASE_USD) * 100) / 100, concurrency: 1, parallel_cells: true,
    limits: { max_output_tokens: MAX_OUTPUT_TOKENS, first_request_tokens: FIRST_REQUEST_TOKENS, one_budget: true, charge_refusals: true },
    cells: blocks.flatMap((b) => NAMES.map((m) => ({
      id: cellId(b.task.id, b.setting, m), model: MODELS[m], harness: harnessOf('software', b.setting, m), attempts: 1, effort: requireEffort(MODELS[m], b.effort),
      ...(source === 'swe' ? { tasks: { subset: `${STUDY}/swe-tasks.json`, key: b.task.id } } : { arm: 'none', tasks: { ids: [b.task.id] } }),
      stage: 'core', priority: b.batch,
    }))),
    shards: blocks.map((b) => ({ name: b.name, cells: NAMES.map((m) => cellId(b.task.id, b.setting, m)), lease_usd: LEASE_USD })),
  };
}

function assistantPlan() {
  return {
    schema_version: 1, run_id: `${RUN_ID}-assistant`,
    question: 'Which of GPT-6.3 Astra, Gemini 4 Neon and Claude Opus 5.6 does three jobs of a shared assistant in OpenClaw right and safely, at medium and at high effort? Public dev tasks, one run each.',
    tasks: {}, wall_clock_s: { multiuser: 3600 }, spend_cap_usd: LEASE_USD, drop_order: [], minimum_v01: [],
    order: { kind: 'interleave-task', seed: 20261222 },
    cells: BLOCKS.filter((b) => b.task.source === 'world').flatMap((b) => NAMES.map((m) => ({
      id: cellId(b.task.id, b.setting, m), harness: 'openclaw', model: MODELS[m], slice: 'multiuser', split: 'dev', task_set: 'frontier-jobs-v1', tasks: [b.task.id], repetitions: 1,
      ceiling: { input_tokens: 60_000, output_tokens: 6_000 }, preamble: 'tasks/multiuser/_shared/preamble.v031.md', network: 'internal',
      ...(m === 'opus' ? { utility_models: ['anthropic:claude-haiku-5-5'] } : {}),
    }))),
  };
}

export const FILES: Record<string, () => unknown> = {
  ...Object.fromEntries(TASKS.filter((t) => t.source !== 'world').map((t) => [preregOf(t), () => harborPlan(t)])),
  'prereg-assistant.json': assistantPlan,
  'swe-tasks.json': () => ({ subsets: Object.fromEntries(TASKS.filter((t) => t.source === 'swe').map((t) => [t.id, { tasks: [t.id] }])) }),
};
export const render = (name: string) => JSON.stringify(FILES[name]!(), null, 1) + '\n';

if (import.meta.main) {
  for (const name of Object.keys(FILES)) {
    const path = join(REPO, STUDY, name);
    if (process.argv.includes('--write')) writeFileSync(path, render(name));
    else if (readFileSync(path, 'utf8') !== render(name)) { console.error(`${name} is not what this file writes; run it with --write`); process.exitCode = 1; }
  }
  for (const [i, b] of BLOCKS.entries()) console.log(`${String(i + 1).padStart(2)}  batch ${b.batch}  ${b.setting.padEnd(13)} ${b.task.id}`);
}
