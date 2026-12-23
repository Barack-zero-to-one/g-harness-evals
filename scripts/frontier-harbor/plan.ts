#!/usr/bin/env bun
// The plan of a frontier Harbor run: its preregistration, cells, trial ids, shard leases and Harbor jobs.
//
//   bun scripts/frontier-harbor/plan.ts show --prereg <prereg.json> [--trials] [--stages-out <stages.json>]
//   bun scripts/frontier-harbor/plan.ts check-shard --prereg <prereg.json> --name <shard> --lease-usd <n> [--stage <name>]
//       [--own <trials.jsonl>] [--done <trials.jsonl> ...] [--move-limits]
//   bun scripts/frontier-harbor/plan.ts jobs --prereg <prereg.json> --name <shard> --run <run root> --broker-url <url>
//       [--stage <name>] [--own <trials.jsonl>] [--done <trials.jsonl> ...] [--cursor-key-file <path>]
//       [--gstack-bundle <gstack-bundle.tgz> --gstack-bundle-check <verify-bundle receipt>]
//   check-shard and jobs also take --rerun <list.json> in place of --stage (amendment 4 of frontier-harness-2026-11)
//
// --rerun runs the listed trials of the shard once more under the same trial ids: the list is { trial_ids } from
// to-trials.ts scan-verifier (or an array), every id a planned trial. check-shard --rerun requires each listed trial of
// the shard to be recorded in a --done file (a rerun replaces a recorded trial) and counts every --done record's spend
// against the planned lease. jobs --rerun emits the listed trials of the shard less those already in --own, under
// <cell>__a<n>__rerun1, so to-trials.ts records them with stage rerun1 and rerun 1, under the lease <run_id>:<shard>:rerun1.
// jobs --rerun-stage rerun1-a<m> names that stage instead (amendment 6: a first rerun of trials a later list added), so the
// records still carry rerun 1 and the lease is <run_id>:<shard>:rerun1-a<m>. check-shard refuses such a later stage unless a
// --done or --own file holds a record of the shard from an earlier rerun stage (whose spend then counts), or
// --no-earlier-rerun says that stage ran none of the shard's trials.
//
// show prints every cell, the trial count (every trial id with --trials) and each shard's lease (--stages-out writes each
// stage's trial ids, { "<stage>": [ids] }, for ablation.ts --stages), and refuses a plan
// whose shard leases plus the reserve sum above the cap, or a shard whose lease is below its headroom floor.
// check-shard is vm-run.sh's gate: the shard must be a shard of the preregistration and the lease no more than its
// planned lease less the recorded USD of the shard's trials in the --done and --own files, and no less than its headroom
// floor. --own is the results directory's own trials.jsonl, whose ledger.sqlite holds the stage leases: its records of
// the stage being checked ran under that stage's lease, which a resume reopens with their spend charged, so they are left
// out; every --done record counts. With --move-limits (main stage only, for a preregistration that promises limit moves
// after its first stage), the planned lease is replaced by movedLeases' limit, projected from every shard's first-stage
// records, so the --done and --own files must hold the first stage of every shard, not only this one's.
// out; every --done record counts. With stages, check-shard also refuses a stage (the main stage is the last) while any
// trial of the shard's earlier stages is in neither file, so a later stage never starts without them. jobs writes the
// shard's Harbor job configs, one per cell and attempt, into <run root>/job-configs/*.json and prints their order. With
// --stage it emits only that stage's trials of the shard's cells (check-shard then also refuses a stage that selects no
// trial of the shard); without it, every trial of the shard. Either way a trial whose id is already in a --done or --own
// file (vm-run.sh passes its own trials.jsonl as --own) is left out, so the main stage never reruns a stage-0 trial. A cell's job is named <cell>__a<attempt>, with __<stage> added under --stage, so two stages can share a run root.
// With interleave_chunk k, a cell and attempt runs as several jobs of at most k tasks each, named with __k<i> added
// (chunk i of the cell's own task order), emitted chunk by chunk across the shard's cells with the cell order reversed
// on odd chunks, so every cell's trials are spread over the shard's wall time instead of running one cell after another.
//
// The preregistration (schema frontier-harbor/1):
//   { "schema": "frontier-harbor/1", "run_id": "<id>",
//     "task_list": { "file": "<repo path of a JSON task list>", "sha256": "<optional sha256 of that file>" },
//     "shared_order_seed": "<seed>",
//     "cap_usd": <paid cap>, "reserve_usd": <held back from the cap>, "concurrency": <trials at once per shard, default 4>,
//     "interleave_chunk": <optional: tasks per job when the shard's cells are interleaved in time, see above>,
//     "parallel_cells": <optional true: vm-run.sh runs the shard's cells at the same time, one lane per cell, each lane
//                        its cell's jobs in attempt order with concurrency trials at once; the headroom floor then
//                        counts concurrency x the shard's cells trials at once>,
//     "cells": [{ "id": "<cell>", "model": "anthropic:claude-opus-5-5", "harness": "claude-code", "attempts": 1,
//                 "tasks": { "from": 0, "to": 52 }, "stage": "core" | "kept" | "extension" | "bonus", "priority": 1 }],
//     "shards": [{ "name": "<shard>", "cells": ["<cell>"], "lease_usd": <n> }],
//     "kept_task_list": { "file": "<repo path>", "sha256": "<optional>" },
//     "stages": [{ "name": "stage0", "trials": { "<cell>": { "attempts": [1], "tasks": { "from": 0, "to": 6 } } } }],
//     "harness_versions": { "claude-code": "2.1.322" } }
//   A cell's "effort" (optional) runs it at another effort level than pin.json's effort.level. The level must be one
//   runner/proxy/effort-levels.json documents for the model and one the harness has been seen sending (HE-FRONTIER-017), and
//   to-trials.ts then checks every agent-loop request against it. Two cells may share a model and harness when their levels differ.
//   limits (optional) { "max_output_tokens", "first_request_tokens", "one_budget", "charge_refusals" }: every request's output cap in place of the
//   models' own (each harness's setting and the proxy's cap); the input size the headroom floor reserves in place of a full
//   context window; and, with one_budget true, shards that run one after another from one budget, so each planned lease (not
//   their sum) must fit the cap, and the caller passes what is left as --lease-usd; and, with
//   charge_refusals true, the proxy and the key check charge a request refused without a token count its full reservation.
//   agent_network (optional, swe-rebench-07-2026 only) "proxy-only": while the model works its container reaches our metering proxy and nothing else,
//   and afterwards nothing at all (egress.py ProxyOnlyDockerEnvironment); its tools must be in the image (extra_checks image.dockerfile).
//   extra_checks (optional, swe-rebench-07-2026 only) names a repo directory whose <task>/extra tests run after each task's own
//   (materialize.ts swerebench --checks).
//   harness_versions (optional) runs a harness at another version pin.json pins for it (harnesses.<h>.releases); every
//   job of that harness then names it, and agents.py checks the installed binary against that release.
//   A cell may also carry "task_list": { "file", "sha256"? } (its own pinned task list; its range then indexes that list's
//   order under the same seed; not on a kept cell and never in a stage) and, on claude-code and codex,
//   "gstack": { "sha", "version", "host": "claude" | "codex", "tar", "tar_sha256" } (a gstack release arm built by
//   scripts/canary/gstack/build-arm.sh; tar relative to the preregistration's directory; its sidecar <tar>.json must
//   record the same sha, version, host and tar_sha256). The jobs pass the arm to the agent class with tar made absolute.
//   A cell's "gstack" may instead be a skill ablation arm, { "arm", "spec", "lock", "spec_sha256" } (checked by
//   gstack-arm.ts checkCellGstack against the preregistration's gstack_pin), whose jobs add the manifest path
//   <run>/gstack/cells/<cell>.json that gstack-build.ts writes. Two cells may share a model and harness when their gstack arms differ (no arm counts as one arm).
// The task list file is pin.json (its task_selection.tasks), an array of task ids, or { "tasks": [...] }; every id must
// be a pinned task. It may instead be a second task source's pin (schema frontier-harbor-source/1, today
// pin-swe-rebench-07-2026.json): the run then draws from that source's tasks, its jobs run in
// egress:SourceBlocklistDockerEnvironment with { "task_source": "<source name>" } (that source's blocklist), and vm-run.sh
// materializes from that source. Every cell's own task_list must name the same source, and kept cells (Terminal-Bench 2.1
// only) are refused. Harness pins, model limits and the blocklist mechanics still come from pin.json. The shared order is the list sorted by sha256("<seed>\0<id>"); a cell's tasks are positions
// [from, to) of that order. A cell runs on exactly one shard. Trial ids are <run_id>/<cell>/<task>/a<attempt>.
// kept_task_list (required when a cell has stage "kept") names the saturated kept sample: pin.json (its
// kept_selection.tasks), an array or { "tasks": [...] }, every id a kept_selection task and none in the task list. A kept
// cell's tasks are positions of the kept list's own order (the same seed rule). One model and harness may have one core
// cell and one kept cell; any other repeat is refused.
// stages (optional) name subsets of the planned trials, run in turn with --stage: each entry selects, per cell, some of
// its attempts and a range [from, to) of its task positions. Every selection must lie inside its cell's planned trials,
// and a trial may belong to one stage only. Trial ids do not change with the stage. A stage name of k and digits (k3), or one
// ending in __ and that (probe__k3), is refused, since a __k<i> job suffix names an interleave_chunk chunk.
// Leases: the shard leases plus reserve_usd must not exceed cap_usd, so every shard stopping at its lease keeps the run
// inside the cap with the reserve untouched. A shard's lease must be at least concurrency x the largest per-call
// reservation among its cells (the metering proxy reserves input as request bytes / 3, so a full window of about four
// bytes per token reserves about 4/3 of the window, plus the model's max output), so a trial is never refused for a
// reservation the other running trials hold. A model with no row in runner/pricing cannot be planned. A model row that
// lists harnesses (Particle-1: hermes, openclaw, pi, dsh; DeepSeek V4.1 Flash 1017 through OpenRouter: pi, hermes,
// openclaw, dsh; the harnesses with a Chat Completions route) runs on those only; a cell on any other harness is
// refused with HE-FRONTIER-012.
// Repo tasks and delivery arms: with "repo_tasks": { "dir": "<repo path of a gstack-native split, e.g.
// tasks/repo/gstack-delivery-v1/dev>", "cards": { "review": "<card>", "ship": "<card>" }, "card_sha256": { ... } (optional),
// "placebo": "<file>" (optional), "placebo_sha256": "<sha256>" (optional) } in place of task_list, the task list is every
// task directory of that split (one with a task.toml), kept_task_list is refused, every cell names its delivery "arm"
// (none, skill, hook, startup or placebo; delivery.py refuses an arm a harness can't run at class setup), one model and
// harness may have one cell per arm, a cell's tasks may be { "ids": [...] } (tasks of the split, run in that order) in
// place of a range, and each Harbor job carries the delivery kwarg (the arm, the cards, the placebo and the run root's
// kinds.json from materialize.ts repo). Stages select ranges, so a cell with ids can't be in a stage.
// gstack from the offline bundle: with "gstack_delivery": { "install": "bundle", "kind": "build-check",
// "workspace_git": true } on a Terminal-Bench 2.1 run, every cell is a hermes or openclaw cell with no gstack block whose
// "arm" is none, installed or skill, and each job carries the delivery kwarg { arm, install: bundle, kinds (every task of
// the job is build-check) } plus, on the installed and skill arms, the bundle and its verify-bundle receipt from
// --gstack-bundle and --gstack-bundle-check. A shard with an install arm needs both flags; a shard of none cells only is
// refused them, so a no-gstack shard never holds the bundle. workspace_git passes the environment kwarg workspace_git to
// egress.py (HE-FRONTIER-016) on every cell, so every arm starts in the same git checkout.
// Cursor cells (harness cursor) run on the models pin.json harnesses.cursor.models names (Opus 5.5 only; any other is
// HE-CURSOR-001). They call Cursor's servers, not the metering proxy, so they add nothing to a shard's floor (a shard of
// Cursor cells only has floor 0); their jobs get the Cursor egress environment (egress:CursorBlocklistDockerEnvironment)
// and, instead of broker_url, the cursor_key_file that vm-run.sh passes as --cursor-key-file (none in a keyless run).
// That environment carries only the Terminal-Bench 2.1 blocklist, so a cell whose harness has its own environment is
// refused on any other task source.
// Gemini CLI cells (harness gemini-cli) run only on google models and Grok Build cells (grok-build) only on xai models,
// on the proxy's google and xai routes; a google or xai model runs only on the harness its pin.json row names (HE-FRONTIER-012).
// Muse Code cells (muse-code) run only on the OpenRouter model whose pin.json row lists muse-code (Muse Wonder), on the
// proxy's OpenRouter route through OpenRouter's Responses API.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RunnerError } from '../../runner/errors.ts';
import { OPENROUTER_XAI_REASONING_CEILING, XAI_REASONING_CEILING } from '../../runner/ledger/budget-ledger.ts';
import { CANONICAL_PRICING, priceAtPromptSize, priceOnDate } from '../../runner/pricing/model-pricing.ts';
import { loadPin, sharedOrder, SOURCE_PIN_SCHEMA, type FrontierPin, type SourcePin } from './materialize.ts';
import { requireEffort } from '../../runner/proxy/effort.ts';
import { checkCellGstack, checkPin, type CellGstack, type GstackPin } from './gstack-arm.ts';
import { readDebit, recoveryFiles } from './recovery.ts';

const REPO = resolve(import.meta.dir, '../..');
const CODE = 'HE-FRONTIER-005';
export const STAGES = ['core', 'kept', 'extension', 'bonus'] as const;
export type Stage = (typeof STAGES)[number];
export const CLASSES: Record<string, string> = {
  'claude-code': 'FrontierClaudeCode', codex: 'FrontierCodex', hermes: 'FrontierHermes',
  openclaw: 'FrontierOpenClaw', pi: 'FrontierPi', 'mini-swe-agent': 'FrontierMiniSweAgent', dsh: 'FrontierDsh', cursor: 'FrontierCursor',
  'gemini-cli': 'FrontierGeminiCli', 'grok-build': 'FrontierGrokBuild', 'muse-code': 'FrontierMuseCode', qm: 'FrontierQm',
};
const PROVIDERS: Record<string, string[]> = { 'claude-code': ['anthropic'], codex: ['openai'], dsh: ['anthropic', 'openai', 'particle', 'openrouter'], cursor: ['anthropic'],
  'gemini-cli': ['google'], 'grok-build': ['xai'], 'muse-code': ['openrouter'], qm: ['anthropic', 'openai', 'openrouter', 'particle'],
  ...Object.fromEntries(['hermes', 'openclaw', 'pi'].map((h) => [h, ['anthropic', 'openai', 'particle', 'openrouter', 'google', 'xai']])) };
/** Harnesses whose calls never reach the metering proxy (Cursor calls Cursor's servers): no slot, no lease spend, no floor. */
export const UNMETERED = new Set(['cursor']);
const ENVIRONMENTS: Record<string, string> = { cursor: 'egress:CursorBlocklistDockerEnvironment' };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** The harnesses a cell may run at another effort than pin.json's (frontier_settings.py EFFORT_HARNESSES), and the levels a
 *  harness has not been seen sending to a provider (EFFORT_NOT_CARRIED). */
export const EFFORT_HARNESSES = ['claude-code', 'codex', 'hermes', 'openclaw', 'pi', 'gemini-cli', 'qm'] as const;
export const EFFORT_NOT_CARRIED: Readonly<Record<string, readonly string[]>> = { 'hermes openai': ['max'], 'pi google': ['xhigh', 'max'], 'hermes google': ['xhigh', 'max'], 'openclaw google': ['xhigh', 'max'] };

/** Refuses with HE-FRONTIER-017 a cell effort its model does not document or its harness cannot send. */
export function checkCellEffort(c: Pick<Cell, 'id' | 'harness' | 'model' | 'effort'>, pin: Pick<FrontierPin, 'effort'>): void {
  if (c.effort === undefined || c.effort === pin.effort.level) return;
  requireEffort(c.model, c.effort);
  const provider = c.model.split(':')[0]!;
  if (!(EFFORT_HARNESSES as readonly string[]).includes(c.harness)) throw new RunnerError('HE-FRONTIER-017', `cell ${c.id}: a ${c.harness} cell runs only at pin.json's effort ${pin.effort.level}, not ${c.effort}`);
  if (EFFORT_NOT_CARRIED[c.harness + ' ' + provider]?.includes(c.effort)) throw new RunnerError('HE-FRONTIER-017', `cell ${c.id}: ${c.harness} has not been seen sending effort ${c.effort} to ${provider}, so the cell would run at another level; use a harness that sends it`);
}

export const ARMS = ['none', 'skill', 'hook', 'startup', 'placebo'] as const;
/** The gstack_delivery arms (delivery.py BUILD_CHECK_ARMS): no gstack, gstack installed from the bundle, and installed plus told. */
export const BUILD_CHECK_ARMS = ['none', 'installed', 'skill'] as const;
const BUILD_CHECK_HOSTS = ['hermes', 'openclaw'];
export interface TaskRange { from: number; to: number }
export interface TaskSubset { subset: string; key: string; sha256?: string }
export interface TaskIds { ids: string[] }
/** A gstack release arm on a Claude Code or Codex cell (scripts/canary/gstack/build-arm.sh): the commit and VERSION, the
 *  host install it holds, its tar (relative to the preregistration's directory, or absolute) and the tar's sha256. */
export interface GstackArm { sha: string; version: string; host: 'claude' | 'codex'; tar: string; tar_sha256: string }
/** A cell's gstack block is a skill ablation arm (gstack-arm.ts: { arm, spec, lock, spec_sha256 }) or a release
 *  arm (GstackArm, the regression canary). An ablation arm names its arm; a release arm does not. */
export type AblationGstack = CellGstack & { [K in keyof GstackArm]?: never };
export type ReleaseGstack = GstackArm & { [K in keyof CellGstack]?: never };
export const isAblationArm = (g: AblationGstack | ReleaseGstack | undefined): g is AblationGstack => g !== undefined && 'arm' in g;
export interface Cell {
  id: string; model: string; harness: string; attempts: number; tasks: TaskRange | TaskSubset | TaskIds; stage: Stage; priority: number;
  task_list?: { file: string; sha256?: string }; gstack?: AblationGstack | ReleaseGstack; arm?: (typeof ARMS)[number] | (typeof BUILD_CHECK_ARMS)[number];
  context?: CellContext;
  ideal?: CellIdeal;
  /** The effort level the cell runs at when it is not pin.json's effort.level; checked against the model's documented levels. */
  effort?: string;
}
/** A D1 context arm (context_arms.py): how the cell manages a context window squeezed to budget tokens. */
export interface CellContext { arm: (typeof CONTEXT_ARMS)[number]; budget: (typeof CONTEXT_BUDGETS)[number] }
export const CONTEXT_ARMS = ['plain', 'fold', 'api'] as const;
export const CONTEXT_BUDGETS = [32000, 64000] as const;
export const CONTEXT_HOSTS: Record<CellContext['arm'], string[]> = { plain: ['openclaw', 'claude-code', 'codex'], fold: ['openclaw'], api: ['openclaw'] };
/** An Ideal Harness v2 composable arm on Pi 1.5.0 (ideal_arms.py). */
export interface CellIdeal {
  arm: (typeof IDEAL_ARMS)[number];
  folding_budget?: number;
  stop_gate_model?: string;
  stop_gate_effort?: (typeof IDEAL_EFFORTS)[number];
  stop_gate_max_reminds?: number;
}
export const IDEAL_ARMS = ['plain', 'stop-gate', 'mem-review', 'ideal-full'] as const;
export const IDEAL_EFFORTS = ['low', 'medium', 'high'] as const;
const IDEAL_KEYS = new Set(['arm', 'folding_budget', 'stop_gate_model', 'stop_gate_effort', 'stop_gate_max_reminds']);
/** gstack installed from the offline bundle on Terminal-Bench 2.1 cells: every task is kind build-check, and
 *  workspace_git turns on egress.py's workspace git setup for every cell of the run. */
export interface GstackDelivery { install: 'bundle'; kind: 'build-check'; workspace_git?: boolean }
const GSTACK_HOST: Record<string, GstackArm['host']> = { 'claude-code': 'claude', codex: 'codex' };
export interface RepoTasks { dir: string; cards: Record<string, string>; card_sha256?: Record<string, string>; placebo?: string; placebo_sha256?: string }
export interface Shard { name: string; cells: string[]; lease_usd: number }
export interface StageSelection { attempts: number[]; tasks: TaskRange | TaskSubset }
export interface StageDef { name: string; trials: Record<string, StageSelection> }
export interface Prereg {
  schema: 'frontier-harbor/1';
  run_id: string;
  task_list?: { file: string; sha256?: string };
  repo_tasks?: RepoTasks;
  gstack_delivery?: GstackDelivery;
  shared_order_seed: string;
  cap_usd: number;
  reserve_usd: number;
  concurrency?: number;
  interleave_chunk?: number;
  parallel_cells?: boolean;
  cells: Cell[];
  shards: Shard[];
  kept_task_list?: { file: string; sha256?: string };
  stages?: StageDef[];
  gstack_pin?: GstackPin;
  harness_versions?: Record<string, string>;
  environment_override?: { override_cpus?: number; override_memory_mb?: number };
  limits?: Limits;
  extra_checks?: string;
  agent_network?: 'proxy-only';
}
export interface Limits { max_output_tokens?: number; first_request_tokens?: number; one_budget?: boolean; charge_refusals?: boolean }
export interface Trial { id: string; cell: string; task: string; attempt: number }
/** Where a run's tasks come from: Terminal-Bench 2.1 (pin.json), or a second source's pin and its file. */
export const TB21_SOURCE = 'terminal-bench-2.1';
export interface TaskSource { name: string; file: string | null; tasks: Record<string, unknown> }
export interface Plan {
  prereg: Prereg; sha256: string; order: string[]; kept_order: string[]; concurrency: number;
  cells: Array<Cell & { task_ids: string[] }>; shards: Shard[]; stages: StageDef[]; pin: FrontierPin; source: TaskSource;
}
export interface ShardRow { name: string; cells: string[]; trials: number; lease_usd: number; floor_usd: number }

const fail = (m: string): never => { throw new RunnerError(CODE, m); };

/** Task ids from a task list file: pin.json (its task_selection, or kept_selection for the kept list), an array, or { tasks: [...] }. */
export function taskListIds(raw: string, block: 'task_selection' | 'kept_selection' = 'task_selection'): string[] {
  const data = JSON.parse(raw) as unknown;
  if (Array.isArray(data)) return data.map(String);
  const d = data as { tasks?: unknown } & Record<string, { tasks?: Record<string, unknown> } | undefined>;
  if (Array.isArray(d.tasks)) return d.tasks.map(String);
  if (d[block]?.tasks) return Object.keys(d[block]!.tasks!);
  return fail('the task list file is neither pin.json, an array of task ids, nor { "tasks": [...] }');
}

/** The ids of a task list entry ({ file, sha256 }) of the preregistration, its file read from the repository. */
function readTaskList(entry: { file?: string; sha256?: string } | undefined, field: string, block: 'task_selection' | 'kept_selection', bad: (m: string) => never): string[] {
  if (!entry?.file) bad(field + '.file is required');
  const listPath = resolve(REPO, entry!.file!);
  if (!existsSync(listPath)) bad(field + '.file ' + entry!.file + ' not found');
  const listRaw = readFileSync(listPath);
  if (entry!.sha256 !== undefined && createHash('sha256').update(listRaw).digest('hex') !== entry!.sha256) bad(field + '.file ' + entry!.file + ' does not have the preregistered sha256');
  const ids = taskListIds(listRaw.toString('utf8'), block);
  if (!ids.length || new Set(ids).size !== ids.length) bad('the ' + field + ' is empty or repeats a task');
  return ids;
}

/** The task source a task list entry names: a second source's pin (schema frontier-harbor-source/1), else Terminal-Bench 2.1. */
export function taskSourceOf(entry: { file?: string } | undefined, pin: FrontierPin = loadPin()): TaskSource {
  const path = entry?.file ? resolve(REPO, entry.file) : null;
  const data = path && existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as Partial<SourcePin>) : null;
  if (data?.schema !== SOURCE_PIN_SCHEMA) return { name: TB21_SOURCE, file: null, tasks: pin.task_selection.tasks };
  return { name: String(data.source?.name), file: entry!.file!, tasks: data.task_selection?.tasks ?? {} };
}

/** The worst-case reservation of one call: input of 4/3 of the window (request bytes / 3) plus the max output, at the rates of the UTC day of `at`. */
export function perCallReserveUsd(model: string, pin: FrontierPin = loadPin(), at = new Date(), limits: Limits = {}): number {
  const spec = pin.models[model] ?? fail('model ' + model + ' is not in scripts/frontier-harbor/pin.json models');
  const price = priceOnDate(CANONICAL_PRICING[model] ?? fail('model ' + model + ' has no price in runner/pricing; a dated price file must add it before a cell can be planned'), at);
  const input = limits.first_request_tokens ?? Math.ceil((spec.context_window * 4) / 3);
  const rates = priceAtPromptSize(price, input);
  const xaiExtra = model.startsWith('xai:')
    ? (XAI_REASONING_CEILING[model.slice(4)] ?? fail('model ' + model + ' has no XAI_REASONING_CEILING row in runner/ledger/budget-ledger.ts'))
    : model.startsWith('openrouter:x-ai/')
      ? (OPENROUTER_XAI_REASONING_CEILING[model.slice('openrouter:'.length)] ?? fail('model ' + model + ' has no OPENROUTER_XAI_REASONING_CEILING row in runner/ledger/budget-ledger.ts'))
      : 0;
  return (input * rates.input + (Math.min(spec.max_output_tokens, limits.max_output_tokens ?? Infinity) + xaiExtra) * rates.output) / 1e6;
}

export function loadPlan(path: string, pin: FrontierPin = loadPin()): Plan {
  if (!existsSync(path)) fail('preregistration ' + path + ' not found');
  const raw = readFileSync(path, 'utf8');
  const p = JSON.parse(raw) as Prereg;
  const bad = (m: string): never => fail(path + ': ' + m);
  if (p.schema !== 'frontier-harbor/1') bad('schema must be "frontier-harbor/1"');
  if (!NAME.test(p.run_id ?? '')) bad('run_id must be letters, digits, dot, underscore or dash');
  const repo = p.repo_tasks;
  if (repo !== undefined && p.task_list !== undefined) bad('give task_list or repo_tasks, not both');
  if (repo !== undefined && (p.kept_task_list !== undefined || p.cells?.some((c) => c.stage === 'kept'))) bad('repo_tasks has no kept sample');
  if (repo !== undefined && (!repo.cards?.review || !repo.cards?.ship)) bad('repo_tasks.cards needs a review and a ship card');
  const ids = repo !== undefined ? repoTaskIds(repo.dir, bad) : readTaskList(p.task_list, 'task_list', 'task_selection', bad);
  const source = taskSourceOf(p.task_list, pin);
  const gd = p.gstack_delivery;
  if (gd !== undefined) {
    if (repo !== undefined || source.name !== TB21_SOURCE) bad('gstack_delivery runs on Terminal-Bench 2.1 tasks only, not with repo_tasks or another source');
    if (gd.install !== 'bundle' || gd.kind !== 'build-check') bad('gstack_delivery must be { "install": "bundle", "kind": "build-check" }');
    if (gd.workspace_git !== undefined && typeof gd.workspace_git !== 'boolean') bad('gstack_delivery.workspace_git must be true or false');
  }
  const pinFile = source.file ?? 'scripts/frontier-harbor/pin.json';
  const unpinned = repo !== undefined ? 0 : ids.filter((id) => !source.tasks[id]).length;
  if (unpinned) bad(unpinned + ' task(s) of the task list are not pinned tasks in ' + pinFile);
  let keptIds: string[] = [];
  if (p.kept_task_list !== undefined || p.cells?.some((c) => c.stage === 'kept')) {
    if (source.name !== TB21_SOURCE) bad('the task list is the ' + source.name + ' source; kept cells and kept_task_list are Terminal-Bench 2.1 only');
    if (p.kept_task_list === undefined) bad('a cell has stage "kept", so kept_task_list is required');
    keptIds = readTaskList(p.kept_task_list, 'kept_task_list', 'kept_selection', bad);
    const unkept = keptIds.filter((id) => !pin.kept_selection?.tasks[id]).length;
    if (unkept) bad(unkept + ' task(s) of the kept task list are not kept_selection tasks in scripts/frontier-harbor/pin.json');
    if (keptIds.some((id) => ids.includes(id))) bad('the kept task list and the task list share a task');
  }
  if (typeof p.shared_order_seed !== 'string' || !p.shared_order_seed) bad('shared_order_seed is required');
  if (p.gstack_pin !== undefined) checkPin(p.gstack_pin);
  for (const [h, v] of Object.entries(p.harness_versions ?? {})) {
    const hp = pin.harnesses[h] ?? bad('harness_versions: ' + h + ' is not a pinned harness');
    if (v !== hp.version && !Object.hasOwn((hp.releases ?? {}) as object, v)) bad('harness_versions: ' + h + ' ' + v + ' is not pinned in scripts/frontier-harbor/pin.json (version ' + hp.version + ' or its releases)');
  }
  if (!(p.cap_usd > 0)) bad('cap_usd must be > 0');
  if (!(p.reserve_usd >= 0) || p.reserve_usd >= p.cap_usd) bad('reserve_usd must be >= 0 and below cap_usd');
  const concurrency = p.concurrency ?? 4;
  if (!Number.isInteger(concurrency) || concurrency < 1) bad('concurrency must be a positive integer');
  if (p.interleave_chunk !== undefined && (!Number.isInteger(p.interleave_chunk) || p.interleave_chunk < 1)) bad('interleave_chunk must be a positive integer');
  if (p.parallel_cells !== undefined && typeof p.parallel_cells !== 'boolean') bad('parallel_cells must be true or false');
  if (p.parallel_cells && p.interleave_chunk !== undefined) bad('parallel_cells and interleave_chunk are two ways to interleave cells; name one');
  if (p.environment_override !== undefined) {
    const eo = p.environment_override;
    if (!eo || typeof eo !== 'object' || Array.isArray(eo)) bad('environment_override must be an object');
    if (eo.override_cpus !== undefined && (!Number.isInteger(eo.override_cpus) || eo.override_cpus < 1)) bad('environment_override.override_cpus must be a positive integer');
    if (eo.override_memory_mb !== undefined && (!Number.isInteger(eo.override_memory_mb) || eo.override_memory_mb < 256)) bad('environment_override.override_memory_mb must be an integer >= 256');
  }
  if (p.limits !== undefined) {
    const { max_output_tokens: out, first_request_tokens: first, one_budget: one, charge_refusals: charge, ...rest } = p.limits;
    if (Object.keys(rest).length) bad('limits: unknown key(s) ' + Object.keys(rest).join(', '));
    if ([out, first].some((n) => n !== undefined && (!Number.isInteger(n) || n < 1))) bad('limits.max_output_tokens and limits.first_request_tokens must be positive integers');
    if ([one, charge].some((b) => b !== undefined && typeof b !== 'boolean')) bad('limits.one_budget and limits.charge_refusals must be true or false');
  }
  if (p.extra_checks !== undefined && (source.name !== 'swe-rebench-07-2026' || !existsSync(resolve(REPO, p.extra_checks, 'test.sh')))) bad('extra_checks needs the swe-rebench-07-2026 source and a directory with a test.sh');
  if (p.agent_network !== undefined && (p.agent_network !== 'proxy-only' || source.name !== 'swe-rebench-07-2026')) bad('agent_network must be "proxy-only", on the swe-rebench-07-2026 source');
  const order = sharedOrder(ids, p.shared_order_seed);
  const keptOrder = sharedOrder(keptIds, p.shared_order_seed);
  if (!p.cells?.length) bad('no cells');
  const cells = p.cells.map((c) => {
    if (!NAME.test(c.id ?? '')) bad('cell id ' + JSON.stringify(c.id) + ' must be letters, digits, dot, underscore or dash');
    if (!CLASSES[c.harness]) bad('cell ' + c.id + ': harness must be one of ' + Object.keys(CLASSES).join(', '));
    const spec = pin.models[c.model] ?? bad('cell ' + c.id + ': model ' + c.model + ' is not in pin.json models (' + Object.keys(pin.models).join(', ') + ')');
    const only = (pin.harnesses[c.harness] as { models?: string[] } | undefined)?.models;
    if (only && !only.includes(c.model)) throw new RunnerError(c.harness === 'cursor' ? 'HE-CURSOR-001' : 'HE-FRONTIER-012', path + ': cell ' + c.id + ': a ' + c.harness + ' cell must be ' + only.join(', ') + ' (scripts/frontier-harbor/pin.json harnesses.' + c.harness + '.models), not ' + c.model);
    if (spec.harnesses && !spec.harnesses.includes(c.harness)) throw new RunnerError('HE-FRONTIER-012', path + ': cell ' + c.id + ': ' + c.harness + ' has no route for ' + c.model + ' on this path; scripts/frontier-harbor/pin.json runs it only on ' + spec.harnesses.join(', '));
    const allowed = PROVIDERS[c.harness] ?? ['anthropic', 'openai', 'particle', 'openrouter'];
    if (!allowed.includes(spec.provider)) bad('cell ' + c.id + ': ' + c.harness + ' runs only on ' + allowed.join(', ') + ' models');
    if (ENVIRONMENTS[c.harness] && source.name !== TB21_SOURCE) bad('cell ' + c.id + ': ' + c.harness + ' runs in ' + ENVIRONMENTS[c.harness] + ', which has only the Terminal-Bench 2.1 blocklist, so ' + c.harness + ' cells are Terminal-Bench 2.1 only; the task list is the ' + source.name + ' source');
    if (!Number.isInteger(c.attempts) || c.attempts < 1) bad('cell ' + c.id + ': attempts must be a positive integer');
    if (c.effort !== undefined) checkCellEffort(c, pin);
    if (!STAGES.includes(c.stage)) bad('cell ' + c.id + ': stage must be ' + STAGES.join(', '));
    if (!Number.isFinite(c.priority)) bad('cell ' + c.id + ': priority must be a number');
    if (isAblationArm(c.gstack)) checkCellGstack(c.id, c.harness, c.gstack, p.gstack_pin);
    if (c.context !== undefined) {
      const cx = c.context as unknown as Record<string, unknown>;
      if (typeof cx !== 'object' || cx === null || Object.keys(cx).sort().join() !== 'arm,budget') bad('cell ' + c.id + ': context must be exactly { arm, budget }');
      if (!CONTEXT_ARMS.includes(cx.arm as CellContext['arm'])) bad('cell ' + c.id + ': context arm must be one of ' + CONTEXT_ARMS.join(', '));
      if (!CONTEXT_BUDGETS.includes(cx.budget as CellContext['budget'])) bad('cell ' + c.id + ': context budget must be one of ' + CONTEXT_BUDGETS.join(', '));
      if (!CONTEXT_HOSTS[c.context.arm].includes(c.harness)) bad('cell ' + c.id + ': the ' + c.context.arm + ' context arm runs on ' + CONTEXT_HOSTS[c.context.arm].join(', ') + ', not ' + c.harness);
      if (c.gstack !== undefined || c.arm !== undefined || gd !== undefined || repo !== undefined) bad('cell ' + c.id + ': a context cell has no gstack, delivery arm or repo tasks');
      const ocv = p.harness_versions?.openclaw;
      if (c.harness === 'openclaw' && (pin.harnesses.openclaw?.releases as Record<string, { context_engine?: boolean }> | undefined)?.[ocv ?? '']?.context_engine !== true) bad('cell ' + c.id + ': an openclaw context cell needs harness_versions.openclaw set to a pin.json release with context_engine: true (today 2026.11.12), so every arm runs the same OpenClaw; set it in the preregistration');
    }
    if (c.ideal !== undefined) {
      const idl = c.ideal as unknown as Record<string, unknown>;
      if (typeof idl !== 'object' || idl === null || !Object.keys(idl).every((k) => IDEAL_KEYS.has(k))) bad('cell ' + c.id + ': ideal has unknown keys');
      if (c.harness !== 'pi') bad('cell ' + c.id + ': ideal arms run on pi only, not ' + c.harness);
      if (!IDEAL_ARMS.includes(idl.arm as CellIdeal['arm'])) bad('cell ' + c.id + ': ideal arm must be one of ' + IDEAL_ARMS.join(', '));
      if (c.context !== undefined || c.gstack !== undefined || c.arm !== undefined || gd !== undefined || repo !== undefined) bad('cell ' + c.id + ': an ideal cell has no context, gstack, delivery arm or repo tasks');
      const hasFolding = idl.arm === 'ideal-full';
      const hasStopGate = idl.arm === 'stop-gate' || idl.arm === 'ideal-full';
      if (idl.arm === 'plain' && Object.keys(idl).length > 1) bad('cell ' + c.id + ': plain ideal arm takes no extra options');
      if (idl.folding_budget !== undefined) {
        if (!hasFolding) bad('cell ' + c.id + ': ideal arm ' + String(idl.arm) + ' has folding off and cannot set folding_budget');
        if (!Number.isInteger(idl.folding_budget) || (idl.folding_budget as number) < 1000) bad('cell ' + c.id + ': ideal.folding_budget must be an integer >= 1000');
      }
      if (idl.stop_gate_model !== undefined) {
        if (!hasStopGate) bad('cell ' + c.id + ': ideal arm ' + String(idl.arm) + ' has stop-gate off and cannot set stop_gate_model');
        if (typeof idl.stop_gate_model !== 'string' || !pin.models[idl.stop_gate_model]) bad('cell ' + c.id + ': ideal.stop_gate_model ' + String(idl.stop_gate_model) + ' is not in pin.json models');
      }
      if (hasStopGate) {
        const effSg = (idl.stop_gate_model as string | undefined) ?? c.model;
        const sgProv = effSg.split(':', 1)[0] ?? '';
        if (!['anthropic', 'google', 'openai'].includes(sgProv)) bad('cell ' + c.id + ': stop-gate observer provider ' + sgProv + ' is unsupported (supported: anthropic, google, openai)');
      }
      if (idl.stop_gate_effort !== undefined) {
        if (!hasStopGate) bad('cell ' + c.id + ': ideal arm ' + String(idl.arm) + ' has stop-gate off and cannot set stop_gate_effort');
        if (!IDEAL_EFFORTS.includes(idl.stop_gate_effort as NonNullable<CellIdeal['stop_gate_effort']>)) bad('cell ' + c.id + ': ideal.stop_gate_effort must be one of ' + IDEAL_EFFORTS.join(', '));
      }
      if (idl.stop_gate_max_reminds !== undefined) {
        if (!hasStopGate) bad('cell ' + c.id + ': ideal arm ' + String(idl.arm) + ' has stop-gate off and cannot set stop_gate_max_reminds');
        if (!Number.isInteger(idl.stop_gate_max_reminds) || (idl.stop_gate_max_reminds as number) < 0 || (idl.stop_gate_max_reminds as number) > 5) bad('cell ' + c.id + ': ideal.stop_gate_max_reminds must be an integer 0..5');
      }
    }
    if (gd !== undefined) {
      if (!BUILD_CHECK_ARMS.includes(c.arm as (typeof BUILD_CHECK_ARMS)[number])) bad('cell ' + c.id + ': with gstack_delivery, arm must be one of ' + BUILD_CHECK_ARMS.join(', '));
      if (!BUILD_CHECK_HOSTS.includes(c.harness) || c.gstack !== undefined) bad('cell ' + c.id + ': gstack_delivery runs on ' + BUILD_CHECK_HOSTS.join(' and ') + ' cells with no gstack block');
    } else if (repo !== undefined ? !ARMS.includes(c.arm as (typeof ARMS)[number]) : c.arm !== undefined) bad('cell ' + c.id + ': ' + (repo !== undefined ? 'arm must be one of ' + ARMS.join(', ') : 'arm applies to repo_tasks only, or with gstack_delivery'));
    let cellOrder = c.stage === 'kept' ? keptOrder : order;
    if (c.task_list !== undefined) {
      if (c.stage === 'kept') bad('cell ' + c.id + ': a kept cell draws from kept_task_list, not its own task_list');
      const own = readTaskList(c.task_list, 'cell ' + c.id + ' task_list', 'task_selection', bad);
      if (taskSourceOf(c.task_list, pin).name !== source.name) bad('cell ' + c.id + ': its task_list is not from the ' + source.name + ' source the preregistration task_list names; a run draws from one source');
      if (own.some((id) => !source.tasks[id])) bad('cell ' + c.id + ': its task_list names a task that is not a pinned task in ' + pinFile);
      cellOrder = sharedOrder(own, p.shared_order_seed);
    }
    let taskIds: string[];
    if (c.tasks && 'ids' in c.tasks) {
      const picked = c.tasks.ids;
      if (!Array.isArray(picked) || !picked.length || new Set(picked).size !== picked.length || picked.some((t) => !cellOrder.includes(t))) bad('cell ' + c.id + ': tasks.ids must be distinct tasks of the task list');
      taskIds = [...picked];
    } else if (isSubset(c.tasks)) {
      if (c.stage === 'kept') bad('cell ' + c.id + ': a kept cell takes a { from, to } range of the kept list, not a subset');
      if (c.task_list !== undefined) bad('cell ' + c.id + ': a cell with its own task_list takes a { from, to } range of that list, not a subset');
      taskIds = subsetIds(c.tasks, 'cell ' + c.id, ids, p.shared_order_seed, source, bad);
    } else {
      const { from, to } = c.tasks ?? ({} as TaskRange);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to <= from || to > cellOrder.length) bad('cell ' + c.id + ': tasks must be { from, to } with 0 <= from < to <= ' + cellOrder.length + (c.stage === 'kept' ? ' (the kept task list)' : c.task_list ? ' (its own task list)' : '') + ', or { subset, key }');
      taskIds = cellOrder.slice(from, to);
    }
    if (c.gstack === undefined || isAblationArm(c.gstack)) return { ...c, task_ids: taskIds };
    const g = c.gstack;
    const host = GSTACK_HOST[c.harness] ?? bad('cell ' + c.id + ': a gstack arm runs only on ' + Object.keys(GSTACK_HOST).join(' or ') + ' cells');
    if (!g || typeof g !== 'object' || Object.keys(g).sort().join(',') !== 'host,sha,tar,tar_sha256,version') bad('cell ' + c.id + ': gstack must be { sha, version, host, tar, tar_sha256 }');
    if (g.host !== host) bad('cell ' + c.id + ': gstack.host must be ' + host + ' for ' + c.harness);
    if (!/^[0-9a-f]{40}$/.test(g.sha) || !/^[0-9a-f]{64}$/.test(g.tar_sha256) || typeof g.version !== 'string' || !g.version) bad('cell ' + c.id + ': gstack needs a 40-hex sha, a version and a 64-hex tar_sha256 (an arm is pinned by commit)');
    const tar = resolve(dirname(path), g.tar);
    if (!existsSync(tar) || !existsSync(tar + '.json')) bad('cell ' + c.id + ': gstack.tar ' + g.tar + ' or its sidecar ' + g.tar + '.json is missing (build it with scripts/canary/gstack/build-arm.sh)');
    const side = JSON.parse(readFileSync(tar + '.json', 'utf8')) as Partial<GstackArm>;
    for (const k of ['sha', 'version', 'host', 'tar_sha256'] as const) if (side[k] !== g[k]) bad('cell ' + c.id + ': gstack.' + k + ' does not match the arm sidecar ' + g.tar + '.json');
    return { ...c, gstack: { ...g, tar }, task_ids: taskIds };
  });
  const dup = cells.find((c, i) => cells.findIndex((x) => x.id === c.id) !== i);
  if (dup) bad('cell ' + dup.id + ' appears twice');
  const coreAndKept = (a: Cell, b: Cell) => [a.stage, b.stage].sort().join(',') === 'core,kept';
  const ctxKey = (c: Cell) => (c.context === undefined ? null : c.context.arm + ':' + c.context.budget);
  const idealKey = (c: Cell) => {
    if (c.ideal === undefined) return null;
    const hasFold = c.ideal.arm === 'ideal-full';
    const hasSg = c.ideal.arm === 'stop-gate' || c.ideal.arm === 'ideal-full';
    return JSON.stringify([
      c.ideal.arm,
      hasFold ? (c.ideal.folding_budget ?? 120000) : null,
      hasSg ? (c.ideal.stop_gate_model ?? c.model) : null,
      hasSg ? (c.ideal.stop_gate_effort ?? 'high') : null,
      hasSg ? (c.ideal.stop_gate_max_reminds ?? 2) : null,
    ]);
  };
  const effortKey = (c: Cell) => c.effort ?? pin.effort.level;
  const armKey = (g: Cell['gstack']) => (g === undefined ? null : isAblationArm(g) ? 'arm:' + g.arm : 'sha:' + g.sha);
  for (const [i, a] of cells.entries()) {
    const twin = cells.slice(i + 1).find((b) => b.model === a.model && b.harness === a.harness && b.arm === a.arm && armKey(a.gstack) === armKey(b.gstack) && ctxKey(a) === ctxKey(b) && idealKey(a) === idealKey(b) && effortKey(a) === effortKey(b) && !coreAndKept(a, b));
    if (twin) bad('cells ' + a.id + ' and ' + twin.id + ' are the same model and harness' + (a.arm ? ' and arm' : '') + (a.gstack ? ' and gstack arm' : '') + (a.context ? ' and context arm and budget' : '') + (a.ideal ? ' and ideal arm' : '') + ' (only one core and one kept cell may share them; cells with different gstack arms, context blocks, ideal arms or effort levels may)');
  }
  if (!p.shards?.length) bad('no shards');
  const seen = new Map<string, string>();
  for (const s of p.shards) {
    if (!NAME.test(s.name ?? '')) bad('shard name ' + JSON.stringify(s.name) + ' must be letters, digits, dot, underscore or dash');
    if (p.shards.filter((x) => x.name === s.name).length > 1) bad('shard ' + s.name + ' appears twice');
    if (!(s.lease_usd > 0)) bad('shard ' + s.name + ': lease_usd must be > 0');
    if (!s.cells?.length) bad('shard ' + s.name + ' has no cells');
    for (const c of s.cells) {
      if (!cells.some((x) => x.id === c)) bad('shard ' + s.name + ' names cell ' + c + ', which is not a cell');
      if (seen.has(c)) bad('cell ' + c + ' is in shards ' + seen.get(c) + ' and ' + s.name + '; a cell runs on one shard');
      seen.set(c, s.name);
    }
  }
  const unassigned = cells.filter((c) => !seen.has(c.id)).map((c) => c.id);
  if (unassigned.length) bad('cells in no shard: ' + unassigned.join(', '));
  const stages = p.stages ?? [];
  if (!Array.isArray(stages)) bad('stages must be a list');
  const owner = new Map<string, string>();
  for (const st of stages) {
    if (!NAME.test(st?.name ?? '')) bad('stage name ' + JSON.stringify(st?.name) + ' must be letters, digits, dot, underscore or dash');
    if (/(^|__)k[0-9]+$/.test(st.name)) bad('stage name ' + st.name + ' is reserved: a job name ending in __k<digits> is an interleave_chunk chunk, so to-trials.ts would not read it as a stage');
    if (stages.filter((x) => x.name === st.name).length > 1) bad('stage ' + st.name + ' appears twice');
    const sel = Object.entries(st.trials ?? {});
    if (!sel.length) bad('stage ' + st.name + ' selects no trial');
    for (const [cellId, s] of sel) {
      const cell = cells.find((c) => c.id === cellId) ?? bad('stage ' + st.name + ' names cell ' + cellId + ', which is not a cell');
      if ('ids' in cell.tasks) bad('stage ' + st.name + ': cell ' + cellId + ' lists task ids, and a stage selects a range');
      if (cell.task_list !== undefined) bad('stage ' + st.name + ' names cell ' + cellId + ', which has its own task_list; stages select from the shared order');
      const at = s?.attempts;
      if (!Array.isArray(at) || !at.length || new Set(at).size !== at.length || at.some((a) => !Number.isInteger(a) || a < 1 || a > cell.attempts)) bad('stage ' + st.name + ', cell ' + cellId + ': attempts must be distinct attempts of the cell (1 to ' + cell.attempts + ')');
      const where = 'stage ' + st.name + ', cell ' + cellId;
      if (isSubset(s.tasks)) {
        const out = subsetIds(s.tasks, where, ids, p.shared_order_seed, source, bad).filter((t) => !cell.task_ids.includes(t));
        if (out.length) bad(where + ': ' + out.length + ' task(s) of the subset are not tasks of the cell (first: ' + out[0] + ')');
      } else if (isSubset(cell.tasks)) {
        const { from, to } = s.tasks ?? ({} as TaskRange);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > cell.task_ids.length || to <= from) bad(where + ': tasks must be { from, to } positions of the cell\'s own task list [0, ' + cell.task_ids.length + '), or { subset, key }');
      } else {
        const { from, to } = s.tasks ?? ({} as TaskRange);
        const ct = cell.tasks as TaskRange;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < ct.from || to > ct.to || to <= from) bad(where + ': tasks must be { from, to } inside the cell\'s planned tasks [' + ct.from + ', ' + ct.to + '), or { subset, key }');
      }
      for (const t of stageSelection(p.run_id, cell, keptOrder, order, s, ids, p.shared_order_seed, source)) {
        if (owner.has(t.id)) bad('trial ' + t.id + ' is in stages ' + owner.get(t.id) + ' and ' + st.name + '; a trial belongs to one stage');
        owner.set(t.id, st.name);
      }
    }
  }
  return { prereg: p, sha256: createHash('sha256').update(raw).digest('hex'), order, kept_order: keptOrder, concurrency, cells, shards: p.shards, stages, pin, source };
}

const trialOf = (runId: string, cell: string, task: string, attempt: number): Trial => ({ id: runId + '/' + cell + '/' + task + '/a' + attempt, cell, task, attempt });

/** The task ids of a gstack-native split: its directories with a task.toml, sorted (materialize.ts repo's order). */
export function repoTaskIds(dir: string, bad: (m: string) => never = fail): string[] {
  const root = resolve(REPO, dir ?? '');
  if (!dir || !existsSync(root)) bad('repo_tasks.dir ' + dir + ' not found');
  const ids = readdirSync(root).filter((d) => existsSync(join(root, d, 'task.toml'))).sort();
  if (!ids.length) bad('repo_tasks.dir ' + dir + ' has no task');
  return ids;
}

const isSubset = (t: TaskRange | TaskSubset | TaskIds | undefined): t is TaskSubset => !!t && typeof (t as TaskSubset).subset === 'string';

/** The ids of a { subset, key } task block, in the shared order: the file's subsets[key].tasks, every one a pinned task
 *  of the task list (a task of the run's source), sorted by the seed rule. */
export function subsetIds(t: TaskSubset, where: string, listIds: string[], seed: string, source: TaskSource, bad: (m: string) => never): string[] {
  if (typeof t.key !== 'string' || !t.key) bad(where + ': a subset needs a key');
  const path = resolve(REPO, t.subset);
  if (!existsSync(path)) bad(where + ': subset file ' + t.subset + ' not found');
  const raw = readFileSync(path);
  if (t.sha256 !== undefined && createHash('sha256').update(raw).digest('hex') !== t.sha256) bad(where + ': subset file ' + t.subset + ' does not have the preregistered sha256');
  const data = JSON.parse(raw.toString('utf8')) as { subsets?: Record<string, { tasks?: unknown }> };
  const tasks = data.subsets?.[t.key]?.tasks;
  if (!Array.isArray(tasks) || !tasks.length) bad(where + ': subset file ' + t.subset + ' has no subsets.' + t.key + '.tasks list (keys: ' + Object.keys(data.subsets ?? {}).join(', ') + ')');
  const list = (tasks as unknown[]).map(String);
  if (new Set(list).size !== list.length) bad(where + ': subsets.' + t.key + ' repeats a task');
  const unpinned = list.filter((id) => !source.tasks[id]);
  if (unpinned.length) bad(where + ': ' + unpinned.length + ' task(s) of subsets.' + t.key + ' are not pinned tasks in ' + (source.file ?? 'scripts/frontier-harbor/pin.json') + ' (first: ' + unpinned[0] + ')');
  const outside = list.filter((id) => !listIds.includes(id));
  if (outside.length) bad(where + ': ' + outside.length + ' task(s) of subsets.' + t.key + ' are not in the task list (first: ' + outside[0] + ')');
  return sharedOrder(list, seed);
}

function stageSelection(runId: string, cell: Cell & { task_ids?: string[] }, keptOrder: string[], order: string[], s: StageSelection, listIds: string[], seed: string, source: TaskSource): Trial[] {
  const tasks = isSubset(s.tasks) ? subsetIds(s.tasks, 'stage selection', listIds, seed, source, fail)
    : isSubset(cell.tasks) ? cell.task_ids!.slice(s.tasks.from, s.tasks.to)
    : (cell.stage === 'kept' ? keptOrder : order).slice(s.tasks.from, s.tasks.to);
  return [...s.attempts].sort((a, b) => a - b).flatMap((a) => tasks.map((task) => trialOf(runId, cell.id, task, a)));
}

/** Every trial id, cell by cell, attempt by attempt, task by task in the shared order. */
export function planTrials(plan: Plan): Trial[] {
  return plan.cells.flatMap((c) => Array.from({ length: c.attempts }, (_, a) => c.task_ids.map((task) => trialOf(plan.prereg.run_id, c.id, task, a + 1))).flat());
}

/** The trials one stage of the preregistration selects, in planTrials order. */
export function stageTrials(plan: Plan, name: string): Trial[] {
  const st = plan.stages.find((s) => s.name === name) ?? fail('stage ' + name + ' is not a stage of the preregistration (' + (plan.stages.map((s) => s.name).join(', ') || 'it has none') + ')');
  const ids = new Set(Object.entries(st.trials).flatMap(([c, s]) => stageSelection(plan.prereg.run_id, plan.cells.find((x) => x.id === c)!, plan.kept_order, plan.order, s, plan.order, plan.prereg.shared_order_seed, plan.source).map((t) => t.id)));
  return planTrials(plan).filter((t) => ids.has(t.id));
}

/** Every stage's trial ids by stage name, the stage membership ablation.ts reads rerun records through (show --stages-out). */
export function stageMembership(plan: Plan): Record<string, string[]> {
  return Object.fromEntries(plan.stages.map((st) => [st.name, stageTrials(plan, st.name).map((t) => t.id)]));
}

/** The rerun stage's name (vm-run.sh --rerun): its Harbor jobs are <cell>__a<n>__rerun1 and its lease <run_id>:<shard>:rerun1.
 *  A later amendment's first rerun of other trials runs as rerun1-a<m> (--rerun-stage), so its lease is its own. */
export const RERUN_STAGE = 'rerun1';
export const RERUN_STAGE_RE = /^rerun1(?:-a\d+)?$/;

/** The planned trials a rerun list names ({ trial_ids: [...] } from to-trials.ts scan-verifier, or an array), in planTrials order. */
export function rerunTrials(plan: Plan, ids: string[]): Trial[] {
  const planned = new Set(planTrials(plan).map((t) => t.id));
  const unknown = ids.filter((id) => !planned.has(id));
  if (unknown.length) fail(unknown.length + ' rerun trial id(s) are not trials of the preregistration (first: ' + unknown[0] + ')');
  const wanted = new Set(ids);
  return planTrials(plan).filter((t) => wanted.has(t.id));
}
export function readRerunList(file: string): string[] {
  const raw = JSON.parse(readFileSync(file, 'utf8')) as string[] | { trial_ids?: string[] };
  const ids = Array.isArray(raw) ? raw : raw.trial_ids;
  return Array.isArray(ids) ? ids : fail(file + ' holds no trial_ids list');
}

/** Trial ids already recorded in the given trials.jsonl files (missing files hold none). */
export function doneTrials(files: string[]): Set<string> {
  return new Set(doneRecords(files).map((r) => r.trial_id));
}

/** Recorded USD of the given cells' trials in the given trials.jsonl files, each trial id counted once per stage, so a
 *  rerun's spend adds to its first run's (a rerun keeps its first run's trial id). With own (the
 *  results directory's trials.jsonl and the stage being checked, null for the main stage), only that stage's local
 *  records are left out. Recovered trials and residual debits belong to another ledger. */
export function doneSpendUsd(files: string[], cells: string[], own?: { files: string[]; stage: string | null }): number {
  return shardSpend(files, cells, own);
}

function shardSpend(files: string[], cells: string[], own?: { files: string[]; stage: string | null }, first?: { ids: Set<string>; name: string }) {
  const seen = new Map<string, number>();
  const key = (id: string, stage: string | null | undefined) => JSON.stringify([id, stage ?? null]);
  const debits = new Map<string, string>();
  for (const file of [...new Set(files), ...new Set(own?.files ?? [])]) {
    if (!existsSync(file)) continue;
    const dir = dirname(file), summaries = recoveryFiles(dir);
    const isOwn = (stage?: string | null) => own?.files.includes(file) && stage === own.stage;
    const local = new Map<string, { cells: string[]; stage: string | null }>();
    for (const f of summaries) {
      const recovery = readDebit(join(dir, f), debits);
      if (!recovery) continue;
      if (!recovery.debit) {
        if (recovery.usd) fail(f + ': recovery spend has no shard and stage debit; recover the mirror again');
        continue;
      }
      const d = recovery.debit;
      local.set(d.id, d);
      if (d.cells.some((c) => cells.includes(c)) && (!first || d.stage === first.name)) seen.set('recovery:' + d.id, recovery.usd);
    }
    for (const r of doneRecords([file])) {
      if (!cells.includes(r.cell)) continue;
      if (r.recovered && !summaries.length) fail(file + ': recovered records need the adjacent recovery.json for lease accounting');
      if (r.recovered?.debit_id) {
        const d = local.get(r.recovered.debit_id);
        if (!d || !d.cells.includes(r.cell) || d.stage !== r.stage) fail(file + ': missing or mismatched recovery debit');
      }
      if (first && (!first.ids.has(r.trial_id) || (r.stage !== undefined && r.stage !== first.name))) continue;
      const id = key(r.trial_id, first?.name ?? r.stage);
      if (isOwn(r.stage) && !r.recovered) seen.delete(id);
      else seen.set(id, r.usd);
    }
  }
  return Math.round([...seen.values()].reduce((s, x) => s + x, 0) * 1e6) / 1e6;
}

function doneRecords(files: string[]) {
  const out: Array<{ trial_id: string; cell: string; usd: number; stage?: string | null; recovered?: { debit_id?: string } }> = [];
  for (const f of files) {
    if (!existsSync(f)) continue;
    for (const l of readFileSync(f, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      const t = JSON.parse(l) as { trial_id?: string; cell?: string; usage?: { usd?: number } | null; frontier?: { stage?: string | null; recovered?: { debit_id?: string } } };
      out.push({ trial_id: String(t.trial_id), cell: String(t.cell), usd: Number(t.usage?.usd ?? 0), ...(t.frontier ? { stage: t.frontier.stage ?? null, recovered: t.frontier.recovered } : {}) });
    }
  }
  return out;
}

/** Worst-case concurrent reservation for one in-flight trial of a cell (Grok Build fires its grok-4.6 session-title call concurrently with turn 1). */
export function perTrialReserveUsd(cell: Pick<Cell, 'harness' | 'model' | 'ideal'>, pin: FrontierPin = loadPin(), at = new Date(), limits: Limits = {}): number {
  const main = perCallReserveUsd(cell.model, pin, at, limits);
  if (cell.harness === 'grok-build') {
    const titleModel = 'xai:grok-4.6';
    return main + (pin.models[titleModel] ? perCallReserveUsd(titleModel, pin, at) : main);
  }
  const sg = cell.ideal?.stop_gate_model;
  if (sg && sg !== cell.model && pin.models[sg]) {
    // Stop-gate fires strictly after the main turn settles (never concurrently), so peak single-call reserve is max(main, observer).
    return Math.max(main, perCallReserveUsd(sg, pin, at));
  }
  return main;
}

export function shardRows(plan: Plan, pin: FrontierPin = loadPin()): ShardRow[] {
  return plan.shards.map((s) => {
    const cells = plan.cells.filter((c) => s.cells.includes(c.id));
    const metered = cells.filter((c) => !UNMETERED.has(c.harness));
    const floor = metered.length ? Math.ceil(atOnce(plan, cells.length) * Math.max(...metered.map((c) => perTrialReserveUsd(c, pin, undefined, plan.prereg.limits))) * 100 - 1e-9) / 100 : 0;
    return { name: s.name, cells: s.cells, trials: cells.reduce((n, c) => n + c.attempts * c.task_ids.length, 0), lease_usd: s.lease_usd, floor_usd: floor };
  });
}

/** The most trials a shard of this many cells runs at once: concurrency, times its cells when they run in parallel lanes. */
export const atOnce = (plan: Plan, cells: number) => plan.concurrency * (plan.prereg.parallel_cells ? cells : 1);

/** Leases plus reserve within the cap, and each lease at or above its headroom floor. Returns the lease total. */
export function checkLeases(plan: Plan, rows: ShardRow[]): number {
  const total = Math.round(rows.reduce((s, r) => s + r.lease_usd, 0) * 100) / 100;
  const { cap_usd: cap, reserve_usd: reserve } = plan.prereg;
  const one = plan.prereg.limits?.one_budget ? rows.find((r) => r.lease_usd + reserve > cap + 1e-9) : undefined;
  if (one) fail('shard ' + one.name + ': lease $' + one.lease_usd.toFixed(2) + ' with the reserve $' + reserve.toFixed(2) + ' is above cap_usd $' + cap.toFixed(2));
  if (!plan.prereg.limits?.one_budget && total + reserve > cap + 1e-9) fail('the shard leases sum to $' + total.toFixed(2) + ', which with the reserve $' + reserve.toFixed(2) + ' is above cap_usd $' + cap.toFixed(2) + '; shrink the leases or raise the cap in a new preregistration');
  const low = rows.find((r) => r.lease_usd < r.floor_usd);
  if (low) fail('shard ' + low.name + ': lease $' + low.lease_usd.toFixed(2) + ' is below its floor $' + low.floor_usd.toFixed(2) + ' (' + atOnce(plan, low.cells.length) + ' trial(s) at once x the largest per-call reservation among its cells)');
  return total;
}

/** vm-run.sh's gate: a preregistered shard, a lease no more than its planned one less what its earlier stages already spent
 *  (spentUsd, the recorded USD of the shard's trials in the --done files), and a plan within the cap; with a stage, a
 *  stage of the preregistration that selects at least one trial of the shard (trials then counts the stage's). */
export function checkShard(plan: Plan, name: string, leaseUsd: number, pin: FrontierPin = loadPin(), stage?: string, spentUsd = 0, moved?: Map<string, number>): ShardRow {
  const rows = shardRows(plan, pin);
  checkLeases(plan, rows);
  const planned = rows.find((r) => r.name === name) ?? fail('shard ' + name + ' is not a shard of the preregistration (' + rows.map((r) => r.name).join(', ') + ')');
  if (moved && stage !== undefined) fail('moved limits apply to the main stage only, not stage ' + stage);
  const row = moved ? { ...planned, lease_usd: moved.get(name)! } : planned;
  if (!Number.isFinite(spentUsd) || spentUsd < 0) fail('invalid prior shard spend');
  if (!(leaseUsd > 0) || leaseUsd > row.lease_usd + 1e-9) fail('shard ' + name + ': lease $' + leaseUsd + ' is above its planned lease $' + row.lease_usd.toFixed(2) + ' (or not positive)');
  if (leaseUsd + spentUsd > row.lease_usd + 1e-9) fail('shard ' + name + ': lease $' + leaseUsd + ' plus the $' + spentUsd.toFixed(2) + ' its recorded trials already spent is above its planned lease $' + row.lease_usd.toFixed(2) + '; pass at most $' + Math.max(0, row.lease_usd - spentUsd).toFixed(2));
  if (leaseUsd < row.floor_usd - 1e-9) fail('shard ' + name + ': lease $' + leaseUsd + ' is below its headroom floor $' + row.floor_usd.toFixed(2) + ' (' + atOnce(plan, row.cells.length) + ' trial(s) at once x the largest per-call reservation among its cells), so a trial could be refused for room other running trials hold');
  if (stage === undefined) return row;
  const n = stageTrials(plan, stage).filter((t) => row.cells.includes(t.cell)).length;
  if (!n) fail('stage ' + stage + ' selects no trial of shard ' + name);
  return { ...row, trials: n };
}

/** The limit move after the first stage, for a run whose preregistration promises one (vm-run.sh --move-limits): once
 *  the files record every trial of the first stage for every shard, each shard is projected from its recorded spend per
 *  trial (spent x its planned trials / its recorded trials). Shards projected over their planned lease take limit from
 *  shards projected under theirs, in proportion to their need and spare, up to the smaller of the two totals; every limit
 *  is rounded down to the cent, so the limits sum to no more than the planned leases. Returns each shard's limit for the
 *  rest of the run, which checkShard then holds the shard's lease plus its spend to. */
export function movedLeases(plan: Plan, files: string[], pin: FrontierPin = loadPin()): Map<string, number> {
  const first = plan.stages[0] ?? fail('--move-limits needs a preregistration with a first stage to project from');
  const rows = shardRows(plan, pin);
  const firstTrials = stageTrials(plan, first.name);
  const firstIds = new Set(firstTrials.map((t) => t.id));
  const firstRecords = doneRecords(files).filter((rec) => firstIds.has(rec.trial_id) && (rec.stage === undefined || rec.stage === first.name));
  const firstDone = new Set(firstRecords.map((rec) => rec.trial_id));
  const missing = firstTrials.filter((t) => !firstDone.has(t.id));
  if (missing.length) fail('--move-limits needs every shard\'s ' + first.name + ' trials in the --done or --own files; ' + missing.length + ' are in none (first: ' + missing[0]!.id + ')');
  const p = rows.map((r) => {
    const spent = shardSpend(files, r.cells, undefined, { ids: firstIds, name: first.name });
    const recorded = firstTrials.filter((t) => r.cells.includes(t.cell)).length;
    const projected = recorded ? spent * r.trials / recorded : r.lease_usd;
    const minRetained = Math.min(r.lease_usd, recorded < r.trials ? Math.ceil((spent + r.floor_usd) * 100 - 1e-9) / 100 : spent);
    return { r, need: Math.max(0, projected - r.lease_usd), spare: Math.max(0, r.lease_usd - Math.max(projected, minRetained)) };
  });
  const need = p.reduce((a, x) => a + x.need, 0), spare = p.reduce((a, x) => a + x.spare, 0), move = Math.min(need, spare);
  return new Map(p.map((x) => [x.r.name, Math.floor((x.r.lease_usd + (need ? x.need / need * move : 0) - (spare ? x.spare / spare * move : 0)) * 100 + 1e-6) / 100]));
}

export interface JobSpec { file: string; cell: string; attempt: number; tasks: number; config: Record<string, unknown> }

/** The shard's Harbor jobs: one per cell and attempt, attempt-major then stage then priority, so a cell's second
 *  attempt runs after every first attempt of the shard. Retries off; concurrency from the preregistration. With a stage,
 *  only that stage's trials; trials in done are left out, and a cell and attempt with no trial left has no job. With
 *  interleave_chunk k, each attempt runs chunk-major instead: chunk i (tasks [i*k, (i+1)*k) of each cell's remaining
 *  tasks) of every cell, cells in that order on even chunks and reversed on odd ones, each as job <name>__k<i>. */
export function shardJobs(plan: Plan, name: string, run: string, brokerUrl: string, pin: FrontierPin = loadPin(), o: { stage?: string; done?: Set<string>; rerun?: string[]; rerunStage?: string; cursorKeyFile?: string; gstackBundle?: string; gstackBundleCheck?: string } = {}): JobSpec[] {
  const shard = plan.shards.find((s) => s.name === name) ?? fail('shard ' + name + ' is not a shard of the preregistration');
  const cells = plan.cells.filter((c) => shard.cells.includes(c.id));
  if (o.rerun && o.stage !== undefined) fail('a rerun takes no --stage');
  if (o.rerunStage !== undefined && (!o.rerun || !RERUN_STAGE_RE.test(o.rerunStage))) fail('--rerun-stage needs --rerun and a name like rerun1 or rerun1-a6, not ' + o.rerunStage);
  const stage = o.rerun ? (o.rerunStage ?? RERUN_STAGE) : o.stage;
  const wanted = (o.rerun ? rerunTrials(plan, o.rerun) : stage === undefined ? planTrials(plan) : stageTrials(plan, stage)).filter((t) => shard.cells.includes(t.cell) && !o.done?.has(t.id));
  const max = Math.max(...cells.map((c) => c.attempts));
  const ordered = [...cells].sort((a, b) => STAGES.indexOf(a.stage) - STAGES.indexOf(b.stage) || a.priority - b.priority || a.id.localeCompare(b.id));
  const k = plan.prereg.interleave_chunk;
  const repo = plan.prereg.repo_tasks;
  const kinds = repo === undefined ? null : JSON.parse(readFileSync(join(run, 'kinds.json'), 'utf8')) as Record<string, string>;
  const gd = plan.prereg.gstack_delivery;
  const installs = gd !== undefined && cells.some((c) => c.arm !== 'none');
  if (installs && (!o.gstackBundle || !o.gstackBundleCheck)) fail('shard ' + name + ' installs gstack (gstack_delivery), so it needs --gstack-bundle and --gstack-bundle-check');
  if (!installs && (o.gstackBundle || o.gstackBundleCheck)) fail('shard ' + name + ' installs no gstack, so it takes no gstack bundle');
  const gstackDelivery = (c: typeof cells[number], tasks: string[]) => ({ arm: c.arm, install: 'bundle', kinds: Object.fromEntries(tasks.map((t) => [t, gd!.kind])),
    ...(c.arm === 'none' ? {} : { bundle: resolve(o.gstackBundle!), bundle_check: resolve(o.gstackBundleCheck!) }) });
  const jobs: JobSpec[] = [];
  const push = (c: typeof cells[number], attempt: number, tasks: string[], chunk: number | null) => {
    const jobName = c.id + '__a' + attempt + (stage === undefined ? '' : '__' + stage) + (chunk === null ? '' : '__k' + chunk);
    const [provider, model] = c.model.split(':') as [string, string];
    jobs.push({ file: join(run, 'job-configs', jobName + '.json'), cell: c.id, attempt, tasks: tasks.length, config: {
      job_name: jobName,
      jobs_dir: join(run, 'jobs'),
      n_attempts: 1,
      n_concurrent_trials: plan.concurrency,
      quiet: true,
      retry: { max_retries: 0 },
      environment: {
        ...(() => {
          const envKwargs: Record<string, unknown> = {
            ...(plan.source.name === TB21_SOURCE ? (gd?.workspace_git ? { workspace_git: true } : {}) : { task_source: plan.source.name }),
            ...(c.harness === 'qm' ? { cap_drop: ['CAP_NET_RAW'] } : {}),
          };
          return {
            import_path: plan.source.name === TB21_SOURCE ? (ENVIRONMENTS[c.harness] ?? 'egress:BlocklistDockerEnvironment') : plan.prereg.agent_network ? 'egress:ProxyOnlyDockerEnvironment' : 'egress:SourceBlocklistDockerEnvironment',
            delete: true,
            ...(Object.keys(envKwargs).length ? { kwargs: envKwargs } : {}),
          };
        })(),
        ...(plan.prereg.environment_override?.override_cpus !== undefined ? { override_cpus: plan.prereg.environment_override.override_cpus } : {}),
        ...(plan.prereg.environment_override?.override_memory_mb !== undefined ? { override_memory_mb: plan.prereg.environment_override.override_memory_mb } : {}),
      },
      agents: [{ name: 'frontier-' + c.harness, import_path: 'agents:' + CLASSES[c.harness], model_name: provider + '/' + model,
        kwargs: UNMETERED.has(c.harness)
          ? { version: String(plan.prereg.harness_versions?.[c.harness] ?? pin.harnesses[c.harness]!.version), cell: c.id, attempt, ...(o.cursorKeyFile ? { cursor_key_file: o.cursorKeyFile } : {}) }
          : { version: String(plan.prereg.harness_versions?.[c.harness] ?? pin.harnesses[c.harness]!.version), broker_url: brokerUrl, cell: c.id, attempt,
            ...(c.context ? { context: { arm: c.context.arm, budget: c.context.budget } } : {}),
            ...(c.ideal ? { ideal: { ...c.ideal } } : {}),
            ...(c.effort ? { effort: c.effort } : {}),
            ...(plan.prereg.limits?.max_output_tokens ? { max_output_tokens: plan.prereg.limits.max_output_tokens } : {}),
            ...(c.gstack ? { gstack: isAblationArm(c.gstack) ? { ...c.gstack, manifest: join(run, 'gstack', 'cells', c.id + '.json') } : c.gstack } : {}),
            ...(gd === undefined ? {} : { delivery: gstackDelivery(c, tasks) }),
            ...(repo === undefined ? {} : { delivery: { arm: c.arm, cards: repo.cards, ...(repo.card_sha256 ? { card_sha256: repo.card_sha256 } : {}),
              placebo: repo.placebo ?? 'harnesses/routes/placebo.md', ...(repo.placebo_sha256 ? { placebo_sha256: repo.placebo_sha256 } : {}), kinds } }) } }],
      tasks: tasks.map((t) => ({ path: join(run, 'tasks', t) })),
    } });
  };
  for (let attempt = 1; attempt <= max; attempt++) {
    const todo = ordered.filter((c) => attempt <= c.attempts).map((c) => ({ c, tasks: wanted.filter((t) => t.cell === c.id && t.attempt === attempt).map((t) => t.task) })).filter((x) => x.tasks.length);
    if (k === undefined) { for (const x of todo) push(x.c, attempt, x.tasks, null); continue; }
    const chunks = Math.max(0, ...todo.map((x) => Math.ceil(x.tasks.length / k)));
    for (let i = 0; i < chunks; i++) {
      for (const x of i % 2 ? [...todo].reverse() : todo) {
        const part = x.tasks.slice(i * k, (i + 1) * k);
        if (part.length) push(x.c, attempt, part, i);
      }
    }
  }
  return jobs;
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const flags = (n: string) => argv.flatMap((a, i) => (a === n && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
  const need = (n: string) => flag(n) ?? fail(cmd + ' needs ' + n);
  const ownFiles = () => flags('--own').map((f) => resolve(f)).map((f) => (existsSync(f) ? f : fail('--own ' + f + ' does not exist')));
  const doneFiles = () => flags('--done').map((f) => resolve(f)).map((f) => (existsSync(f) ? f : fail('--done ' + f + ' does not exist; an earlier stage\'s trials.jsonl must be on this machine (run-shard.sh --resume uploads <dest>/results), or its spend would be read as $0')));
  try {
    if (cmd === 'show') {
      const plan = loadPlan(need('--prereg'));
      const trials = planTrials(plan);
      console.log('run ' + plan.prereg.run_id + ': ' + plan.cells.length + ' cell(s), ' + plan.order.length + ' task(s) in the shared order, ' + trials.length + ' trial(s), ' + plan.shards.length + ' shard(s), concurrency ' + plan.concurrency);
      console.log('| Cell | Model | Harness | Stage | Priority | Tasks | Attempts | Trials |');
      console.log('|---|---|---|---|---|---|---|---|');
      for (const c of plan.cells) console.log('| ' + [c.id + (c.arm ? ' (' + c.arm + ')' : '') + (c.gstack ? ' (gstack ' + (isAblationArm(c.gstack) ? c.gstack.arm : c.gstack.version + ' at ' + c.gstack.sha.slice(0, 12)) + ')' : ''), c.model, c.harness, c.stage, c.priority, 'ids' in c.tasks ? c.tasks.ids.join(',') : isSubset(c.tasks) ? 'subset ' + c.tasks.key + ' (' + c.task_ids.length + ')' : c.tasks.from + '-' + c.tasks.to, c.attempts, c.attempts * c.task_ids.length].join(' | ') + ' |');
      if (plan.source.name !== TB21_SOURCE) console.log('task source ' + plan.source.name + ' (' + plan.source.file + ')');
      if (plan.prereg.gstack_pin) console.log('gstack pin ' + plan.prereg.gstack_pin.repo + '@' + plan.prereg.gstack_pin.commit);
      for (const [h, v] of Object.entries(plan.prereg.harness_versions ?? {})) console.log('harness version ' + h + ' ' + v + ' (harness_versions)');
      const rows = shardRows(plan);
      console.log('| Shard | Cells | Trials | Lease USD | Floor USD |');
      console.log('|---|---|---|---|---|');
      for (const r of rows) console.log('| ' + [r.name, r.cells.join(', '), r.trials, r.lease_usd.toFixed(2), r.floor_usd.toFixed(2)].join(' | ') + ' |');
      if (plan.kept_order.length) console.log('kept task list: ' + plan.kept_order.length + ' task(s) in their own order');
      if (plan.stages.length) {
        console.log('| Stage | Cells | Trials |');
        console.log('|---|---|---|');
        for (const st of plan.stages) console.log('| ' + [st.name, Object.keys(st.trials).join(', '), stageTrials(plan, st.name).length].join(' | ') + ' |');
      }
      const total = checkLeases(plan, rows);
      console.log('total lease $' + total.toFixed(2) + ' + reserve $' + plan.prereg.reserve_usd.toFixed(2) + ' within cap $' + plan.prereg.cap_usd.toFixed(2));
      if (argv.includes('--trials')) for (const t of trials) console.log(t.id);
      if (flag('--stages-out') !== undefined) writeFileSync(resolve(flag('--stages-out')!), JSON.stringify(stageMembership(plan), null, 1) + '\n');
    } else if (cmd === 'check-shard' && flag('--rerun') !== undefined) {
      if (flag('--stage') !== undefined) fail('check-shard --rerun takes no --stage');
      const rerunStage = flag('--rerun-stage') ?? RERUN_STAGE;
      if (!RERUN_STAGE_RE.test(rerunStage)) fail('--rerun-stage needs a name like rerun1 or rerun1-a6, not ' + rerunStage);
      const plan = loadPlan(need('--prereg'));
      const shard = plan.shards.find((s) => s.name === need('--name'));
      const done = doneTrials(doneFiles());
      const unrecorded = shard ? planTrials(plan).filter((t) => shard.cells.includes(t.cell) && !done.has(t.id)) : [];
      if (unrecorded.length) fail('shard ' + shard!.name + ': ' + unrecorded.length + ' planned trial(s) (first: ' + unrecorded[0]!.id + ') are in no --done file; a rerun counts the spend of every trial the shard ran, so pass every earlier stage\'s trials.jsonl');
      const earlierRerun = (r: { cell: string; stage?: string | null }) => shard!.cells.includes(r.cell) && !!r.stage && r.stage !== rerunStage && RERUN_STAGE_RE.test(r.stage);
      if (shard && rerunStage !== RERUN_STAGE && !argv.includes('--no-earlier-rerun') && !doneRecords([...doneFiles(), ...ownFiles()]).some(earlierRerun)) fail('shard ' + shard.name + ': ' + rerunStage + ' is a later rerun stage, and no --done or --own file holds a record of the shard from an earlier rerun stage; pass that stage\'s trials.jsonl as --done (its spend counts), or --no-earlier-rerun when it ran none of this shard\'s trials');
      const spent = shard ? doneSpendUsd(doneFiles(), shard.cells, { files: ownFiles(), stage: rerunStage }) : 0;
      const moved = argv.includes('--move-limits') ? movedLeases(plan, [...doneFiles(), ...ownFiles()]) : undefined;
      const row = checkShard(plan, need('--name'), Number(need('--lease-usd')), loadPin(), undefined, spent, moved);
      const mine = rerunTrials(plan, readRerunList(resolve(need('--rerun')))).filter((t) => row.cells.includes(t.cell));
      if (!mine.length) fail('the rerun list selects no trial of shard ' + row.name);
      console.log('shard ' + row.name + ': cells ' + row.cells.join(',') + ', ' + mine.length + ' trial(s) to rerun, lease $' + need('--lease-usd') + ' plus $' + spent.toFixed(2) + ' already spent within its planned $' + row.lease_usd.toFixed(2));
    } else if (cmd === 'check-shard') {
      const stage = flag('--stage');
      const plan = loadPlan(need('--prereg'));
      const shard = plan.shards.find((s) => s.name === need('--name'));
      const spent = shard ? doneSpendUsd(doneFiles(), shard.cells, { files: ownFiles(), stage: stage ?? null }) : 0;
      const moved = argv.includes('--move-limits') ? movedLeases(plan, [...doneFiles(), ...ownFiles()]) : undefined;
      const row = checkShard(plan, need('--name'), Number(need('--lease-usd')), loadPin(), stage, spent, moved);
      const done = doneTrials([...doneFiles(), ...ownFiles()]);
      const earlier = stage === undefined ? plan.stages : plan.stages.slice(0, plan.stages.findIndex((s) => s.name === stage));
      const missing = earlier.flatMap((s) => stageTrials(plan, s.name).map((t) => ({ ...t, stage: s.name }))).filter((t) => row.cells.includes(t.cell) && !done.has(t.id));
      if (missing.length) fail('shard ' + row.name + ': ' + missing.length + ' trial(s) of its earlier stage ' + missing[0]!.stage + ' (first: ' + missing[0]!.id + ') are in no --done or --own file; run that stage first, or pass its trials.jsonl (run-shard.sh --resume uploads <dest>/results), so its spend counts and its trials do not run again');
      console.log('shard ' + row.name + ': cells ' + row.cells.join(',') + ', ' + row.trials + ' trial(s)' + (stage ? ' in stage ' + stage : '') + ', lease $' + need('--lease-usd') + ' plus $' + spent.toFixed(2) + ' already spent within its planned $' + row.lease_usd.toFixed(2));
    } else if (cmd === 'jobs') {
      const run = resolve(need('--run'));
      const rerun = flag('--rerun');
      const jobs = shardJobs(loadPlan(need('--prereg')), need('--name'), run, need('--broker-url'), loadPin(), rerun === undefined
        ? { stage: flag('--stage'), done: doneTrials([...doneFiles(), ...ownFiles()]), cursorKeyFile: flag('--cursor-key-file'), gstackBundle: flag('--gstack-bundle'), gstackBundleCheck: flag('--gstack-bundle-check') }
        : { stage: flag('--stage'), rerun: readRerunList(resolve(rerun)), rerunStage: flag('--rerun-stage'), done: doneTrials(ownFiles()), cursorKeyFile: flag('--cursor-key-file'), gstackBundle: flag('--gstack-bundle'), gstackBundleCheck: flag('--gstack-bundle-check') });
      mkdirSync(join(run, 'job-configs'), { recursive: true });
      for (const j of jobs) writeFileSync(j.file, JSON.stringify(j.config, null, 2) + '\n');
      for (const j of jobs) console.log(j.file);
    } else fail('usage: plan.ts show|check-shard|jobs (see the header)');
  } catch (e) {
    if (e instanceof RunnerError) { console.error(e.message); process.exit(e.exit); }
    throw e;
  }
}
