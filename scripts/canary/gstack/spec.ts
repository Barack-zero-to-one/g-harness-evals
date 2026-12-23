#!/usr/bin/env bun
// The frontier-harbor/1 spec of one gstack regression canary tier (scripts/canary/gstack/run-tier.sh), rendered from a
// small set of inputs and checked by rendering it again.
//
//   bun scripts/canary/gstack/spec.ts render --tasks <tasks.json> --tier T1|T2|T3 --attempts <k> --arms plain,prev,new
//       --models opus,astra --lease-usd <n> --run-id <id> --out <dir>
//   bun scripts/canary/gstack/spec.ts check --spec <dir>/spec.json
//
// render reads tasks.json (the canary contract: { suite, models: { opus: { harness, model, tasks, t1, digest }, sol: ... } })
// and, for each gstack arm named in --arms, the arm tars run-tier.sh built into <dir>/arms/<arm>-<host>.tar.gz with their
// sidecars (scripts/canary/gstack/build-arm.sh). It writes <dir>/tasks-<model>.json (the tier's tasks for that model:
// T1 the t1 list, T2 tasks plus digest, T3 tasks), <dir>/tasks-all.json and <dir>/spec.json: one cell per model and arm
// (opus-cc-plain, opus-cc-prev, opus-cc-new, sol-codex-...), each on its own task list with the tier's attempts, the
// gstack arms carrying the cell gstack option, one shard "canary" holding every cell under the whole lease, cap equal
// to the lease, no reserve, and the concurrency the lease allows (at most 4, at least 1; a lease below one call's
// worst-case reservation is refused). The cells' trials share their hours (preregistration amendments 2 and 3): when the
// lease holds one worst-case call per cell, every cell runs at once in its own lane, one trial at a time
// (parallel_cells); otherwise the cells alternate in time in jobs of twice the concurrency (interleave_chunk). Opus 5.6 runs in Claude Code and GPT-6.3 Astra (GPT-6.1 Sol before it) in Codex; particle is not a gstack
// model. spec.json records its inputs under canary.inputs.
// check refuses a spec whose bytes, or whose task list files, differ from what render writes for the inputs it records,
// or that sits in another directory than the one its inputs name, and prints the spec's and the inputs' sha256.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { RunnerError } from '../../../runner/errors.ts';
import { loadPin, sharedOrder } from '../../frontier-harbor/materialize.ts';
import { perCallReserveUsd } from '../../frontier-harbor/plan.ts';

const CODE = 'HE-CANARY-GSTACK-001';
const fail = (m: string): never => { throw new RunnerError(CODE, m); };
const sha256 = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');

export const ARMS = ['plain', 'prev', 'new'] as const;
export type Arm = (typeof ARMS)[number];
export const MODELS = {
  opus: { model: 'anthropic:claude-opus-5-6', harness: 'claude-code', short: 'cc', host: 'claude' },
  sol: { model: 'openai:gpt-6.1-sol', harness: 'codex', short: 'codex', host: 'codex' },
  astra: { model: 'openai:gpt-6.3-astra', harness: 'codex', short: 'codex', host: 'codex' },
} as const;
export type ModelKey = keyof typeof MODELS;
export const TIERS = ['T1', 'T2', 'T3'] as const;
export type Tier = (typeof TIERS)[number];
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export interface ArmTar { tar: string; tar_sha256: string }
export interface ArmInputs { sha: string; version: string; tars: Partial<Record<'claude' | 'codex', ArmTar>> }
export interface SpecInputs {
  schema: 'canary-gstack-spec-inputs/1';
  run_id: string; tier: Tier; attempts: number; lease_usd: number; dir: string;
  arms: Arm[]; models: ModelKey[];
  tasks_file_sha256: string; tasks: Partial<Record<ModelKey, string[]>>;
  products: Partial<Record<'prev' | 'new', ArmInputs>>;
}
export interface CellMeta { id: string; arm: Arm; model_key: ModelKey; model: string; harness: string; product_version: string | null; product_sha: string | null }

export const cellId = (m: ModelKey, a: Arm) => m + '-' + MODELS[m].short + '-' + a;

/** Every cell of the inputs: model by model, arm by arm. */
export function cellsOf(i: SpecInputs): CellMeta[] {
  return i.models.flatMap((m) => i.arms.map((a) => ({
    id: cellId(m, a), arm: a, model_key: m, model: MODELS[m].model, harness: MODELS[m].harness,
    product_version: a === 'plain' ? null : i.products[a]!.version, product_sha: a === 'plain' ? null : i.products[a]!.sha,
  })));
}

/** Rotate a list by floor(n/2) so parallel prev/new lanes stay maximally separated on every task. */
export function rotateHalf<T>(items: readonly T[]): T[] {
  const shift = Math.floor(items.length / 2);
  return shift > 0 ? [...items.slice(shift), ...items.slice(0, shift)] : [...items];
}

/** The tier's tasks for one model of tasks.json: T1 its t1 list, T2 tasks then digest, T3 tasks. */
export function tierTasks(entry: { tasks?: string[]; t1?: string[]; digest?: string[] }, tier: Tier): string[] {
  const list = tier === 'T1' ? entry.t1 ?? [] : tier === 'T2' ? [...(entry.tasks ?? []), ...(entry.digest ?? [])] : entry.tasks ?? [];
  return [...new Set(list.map(String))];
}

/** The inputs of one tier from tasks.json and the arm tars in <dir>/arms. */
export function inputsFrom(o: { tasks: string; tier: string; attempts: number; arms: string[]; models: string[]; leaseUsd: number; runId: string; dir: string }): SpecInputs {
  if (!TIERS.includes(o.tier as Tier)) fail('--tier must be T1, T2 or T3');
  if (!NAME.test(o.runId)) fail('--run-id must be letters, digits, dot, underscore or dash');
  if (!Number.isInteger(o.attempts) || o.attempts < 1) fail('--attempts must be a positive integer');
  if (!(o.leaseUsd > 0)) fail('--lease-usd must be > 0');
  const arms = o.arms.map((a) => (ARMS.includes(a as Arm) ? (a as Arm) : fail('arm ' + a + ' is not plain, prev or new')));
  const models = o.models.map((m) => (m in MODELS ? (m as ModelKey) : fail(m === 'particle' ? 'particle runs in Hermes on the gbrain suite only; the gstack suite runs opus, sol and astra' : 'model ' + m + ' is not opus, sol or astra')));
  if (!arms.length || new Set(arms).size !== arms.length || !models.length || new Set(models).size !== models.length) fail('--arms and --models must be non-empty and not repeat');
  const raw = readFileSync(o.tasks);
  const doc = JSON.parse(raw.toString('utf8')) as { suite?: string; models?: Record<string, { harness?: string; model?: string; tasks?: string[]; t1?: string[]; digest?: string[] }> };
  if (doc.suite !== undefined && doc.suite !== 'gstack') fail('tasks.json is for suite ' + doc.suite + ', not gstack');
  const pinned = loadPin().task_selection.tasks;
  const tasks: SpecInputs['tasks'] = {};
  for (const m of models) {
    const e = doc.models?.[m] ?? fail('tasks.json has no models.' + m);
    if (e.harness !== undefined && e.harness !== MODELS[m].harness) fail('tasks.json runs ' + m + ' in ' + e.harness + '; the gstack suite runs it in ' + MODELS[m].harness);
    if (e.model !== undefined && e.model !== MODELS[m].model && 'anthropic:' + e.model !== MODELS[m].model && 'openai:' + e.model !== MODELS[m].model) fail('tasks.json names model ' + e.model + ' for ' + m + ', not ' + MODELS[m].model);
    const ids = tierTasks(e, o.tier as Tier);
    if (!ids.length) fail('tasks.json gives ' + m + ' no ' + o.tier + ' task');
    const unpinned = ids.filter((t) => !pinned[t]);
    if (unpinned.length) fail(unpinned.length + ' ' + m + ' task(s) are not TB2.1 tasks pinned in scripts/frontier-harbor/pin.json (first: ' + unpinned[0] + ')');
    tasks[m] = ids;
  }
  const dir = resolve(o.dir);
  const products: SpecInputs['products'] = {};
  for (const a of arms) {
    if (a === 'plain') continue;
    const tars: ArmInputs['tars'] = {};
    let id: { sha: string; version: string } | null = null;
    for (const m of models) {
      const host = MODELS[m].host;
      const rel = 'arms/' + a + '-' + host + '.tar.gz';
      const side = join(dir, rel + '.json');
      if (!existsSync(side) || !existsSync(join(dir, rel))) fail('arm ' + a + ' has no ' + rel + ' with its sidecar; run-tier.sh builds it first');
      const s = JSON.parse(readFileSync(side, 'utf8')) as { sha: string; version: string; host: string; tar_sha256: string };
      if (s.host !== host) fail(rel + '.json is a ' + s.host + ' arm');
      if (id && (id.sha !== s.sha || id.version !== s.version)) fail('arm ' + a + "'s claude and codex tars are different gstack commits");
      id = { sha: s.sha, version: s.version };
      tars[host] = { tar: rel, tar_sha256: s.tar_sha256 };
    }
    products[a] = { ...id!, tars };
  }
  if (products.prev && products.new && products.prev.sha === products.new.sha) fail('prev and new are the same gstack commit ' + products.new.sha.slice(0, 12));
  return { schema: 'canary-gstack-spec-inputs/1', run_id: o.runId, tier: o.tier as Tier, attempts: o.attempts, lease_usd: o.leaseUsd, dir, arms, models, tasks_file_sha256: sha256(raw), tasks, products };
}

const text = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

/** The files render writes for the inputs, by absolute path: the task lists and spec.json. */
export function render(i: SpecInputs): Record<string, string> {
  const files: Record<string, string> = {};
  const list = (name: string, ids: string[]) => { const p = join(i.dir, name); files[p] = text({ tasks: ids }); return { file: p, sha256: sha256(files[p]!) }; };
  const all = list('tasks-all.json', [...new Set(i.models.flatMap((m) => i.tasks[m]!))]);
  const own = Object.fromEntries(i.models.map((m) => [m, list('tasks-' + m + '.json', i.tasks[m]!)]));
  const worst = Math.max(...i.models.map((m) => perCallReserveUsd(MODELS[m].model)));
  if (i.lease_usd + 1e-9 < worst) fail('lease $' + i.lease_usd + ' is below one call\'s worst-case reservation $' + worst.toFixed(2) + ' (the metering proxy would refuse a long call); raise --lease-usd');
  const parallel = i.lease_usd + 1e-9 >= cellsOf(i).length * worst;
  const concurrency = parallel ? 1 : Math.max(1, Math.min(4, Math.floor(i.lease_usd / worst + 1e-9)));
  const seed = loadPin().shared_order.seed;
  const ordered = Object.fromEntries(i.models.map((m) => [m, sharedOrder(i.tasks[m]!, seed)]));
  const cells = cellsOf(i).map((c, n) => {
    const m = MODELS[c.model_key];
    const arm = c.arm === 'plain' ? null : i.products[c.arm]!;
    const tar = arm?.tars[m.host];
    const tasks = c.arm === 'new' ? { ids: rotateHalf(ordered[c.model_key]!) } : { from: 0, to: i.tasks[c.model_key]!.length };
    return {
      id: c.id, model: c.model, harness: c.harness, attempts: i.attempts, tasks,
      stage: 'core', priority: n + 1, task_list: own[c.model_key],
      ...(arm && tar ? { gstack: { sha: arm.sha, version: arm.version, host: m.host, tar: tar.tar, tar_sha256: tar.tar_sha256 } } : {}),
    };
  });
  files[join(i.dir, 'spec.json')] = text({
    schema: 'frontier-harbor/1', run_id: i.run_id, task_list: all, shared_order_seed: seed,
    cap_usd: i.lease_usd, reserve_usd: 0, concurrency, ...(parallel ? { parallel_cells: true } : { interleave_chunk: concurrency * 2 }), cells,
    shards: [{ name: 'canary', cells: cells.map((c) => c.id), lease_usd: i.lease_usd }],
    canary: { suite: 'gstack', generator: 'scripts/canary/gstack/run-tier.sh', renderer: 'scripts/canary/gstack/spec.ts', inputs: i },
  });
  return files;
}

export function writeSpec(i: SpecInputs): string {
  mkdirSync(i.dir, { recursive: true });
  for (const [p, body] of Object.entries(render(i))) writeFileSync(p, body);
  return join(i.dir, 'spec.json');
}

/** The spec's inputs, after checking the spec and its task lists are byte for byte what render writes for them. */
export function checkSpec(specPath: string): { inputs: SpecInputs; spec_sha256: string; inputs_sha256: string } {
  if (!existsSync(specPath)) fail('canary spec ' + specPath + ' not found');
  const raw = readFileSync(specPath, 'utf8');
  const inputs = (JSON.parse(raw) as { canary?: { inputs?: SpecInputs } }).canary?.inputs ?? fail(specPath + ' records no canary.inputs, so it is not a canary spec');
  if (inputs.schema !== 'canary-gstack-spec-inputs/1') fail(specPath + ': canary.inputs.schema is not canary-gstack-spec-inputs/1');
  if (!existsSync(inputs.dir) || realpathSync(dirname(specPath)) !== realpathSync(inputs.dir)) fail(specPath + ' is not in the directory its inputs name (' + inputs.dir + ')');
  const expectedSpec = join(inputs.dir, 'spec.json');
  if (!existsSync(expectedSpec) || realpathSync(specPath) !== realpathSync(expectedSpec)) fail(specPath + ' is not ' + expectedSpec);
  const files = render(inputs);
  if (raw !== files[expectedSpec]) fail(specPath + ' differs from what scripts/canary/gstack/spec.ts renders for the inputs the spec records; it was edited or written by something else');
  for (const [p, body] of Object.entries(files)) {
    if (!existsSync(p) || readFileSync(p, 'utf8') !== body) fail((p === expectedSpec ? specPath : p) + ' differs from what scripts/canary/gstack/spec.ts renders for the inputs the spec records; it was edited or written by something else');
  }
  return { inputs, spec_sha256: sha256(raw), inputs_sha256: sha256(JSON.stringify(inputs)) };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const need = (n: string) => flag(n) ?? fail(cmd + ' needs ' + n);
  try {
    if (cmd === 'render') {
      const i = inputsFrom({ tasks: need('--tasks'), tier: need('--tier'), attempts: Number(need('--attempts')), arms: need('--arms').split(','), models: need('--models').split(','), leaseUsd: Number(need('--lease-usd')), runId: need('--run-id'), dir: need('--out') });
      const p = writeSpec(i);
      console.log('canary spec: ' + p + ', ' + cellsOf(i).length + ' cell(s), tier ' + i.tier + ', ' + i.attempts + ' attempt(s)');
    } else if (cmd === 'check') {
      const c = checkSpec(resolve(need('--spec')));
      console.log('canary spec: rendered again from its inputs, byte-identical; spec sha256 ' + c.spec_sha256 + ', inputs sha256 ' + c.inputs_sha256);
    } else fail('usage: spec.ts render|check (see the header)');
  } catch (e) {
    if (e instanceof RunnerError) { console.error(e.message); process.exit(e.exit); }
    throw e;
  }
}
