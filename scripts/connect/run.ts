#!/usr/bin/env bun
// Give a product's one prompt to assistants and see whether it connects them (docs/connect-trial.md). Each harness gets a fresh
// container, a made-up account and its own planted value; the install trial runs it (runner/trial/connect.ts).
//
//   bun scripts/connect/run.ts --product <folder> --out <folder outside the repository> [--source <the product's checkout>]
//       [--harness claude-code,codex,openclaw] [--image newest|dev] [--place computer|server] [--repetitions 1] [--fault <name>]
//       [--model provider:model] [--cap-usd <n>]
//
// Needs docker, the images (scripts/connect/images.sh) and the model keys in the environment. Writes <out>/<harness>/run/ as the
// runner does, and <out>/result.json: per harness the version, the verdict, each step with its reason, messages, taps, time and
// cost. Exit 0 when every trial passed (or, with --fault, every trial failed), 1 when not, 2 on a usage error, 3 when a trial
// could not be judged (an infrastructure failure).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import type { TrialRecord } from '../../runner/contracts.ts';
import { buildManifest, loadPrereg } from '../../runner/run.ts';
import { CONNECT_FAULTS, loadProduct } from '../../runner/trial/connect-product.ts';
import { executeRun } from '../../runner/trial/run.ts';
import { CONNECT_HARNESSES, type ConnectHarness, type ConnectHarnessConfig } from './harnesses.ts';

const usage = (why: string): never => { console.error(`${why}\nusage: bun scripts/connect/run.ts --product <folder> --out <folder> [--source <checkout>] [--harness a,b] [--image newest|dev] [--place computer|server] [--repetitions n] [--fault ${CONNECT_FAULTS.join('|')}] [--model provider:model] [--cap-usd 5]`); process.exit(2); };

const { values: v } = parseArgs({ args: process.argv.slice(2), options: { product: { type: 'string' }, out: { type: 'string' }, source: { type: 'string' }, harness: { type: 'string', default: 'claude-code,codex,openclaw' }, image: { type: 'string', default: 'newest' }, place: { type: 'string', default: 'computer' }, repetitions: { type: 'string', default: '1' }, fault: { type: 'string' }, model: { type: 'string' }, 'cap-usd': { type: 'string' } } });
if (!v.product || !v.out) usage('--product and --out are needed');
const root = resolve(import.meta.dir, '..', '..');
const product = resolve(v.product!);
const out = resolve(v.out!);
if (out === root || out.startsWith(root + '/')) usage('--out must be outside the repository: a run holds transcripts');
const names = v.harness!.split(',');
for (const n of names) if (!(n in CONNECT_HARNESSES)) usage(`unknown harness ${n}; one of ${Object.keys(CONNECT_HARNESSES).join(', ')}`);
if (v.fault && !(CONNECT_FAULTS as readonly string[]).includes(v.fault)) usage(`unknown fault ${v.fault}`);
const { product_sha256, prompt_sha256, product: p } = loadProduct(product);
const stamp = new Date().toISOString().replace(/[-:]|\.\d+/g, '').toLowerCase();

const results: Array<Record<string, unknown>> = [];
let judged = true;
let asExpected = true;
for (const name of names) {
  const h: ConnectHarnessConfig = CONNECT_HARNESSES[name as ConnectHarness];
  const model = v.model ?? h.model;
  const capUsd = Number(v['cap-usd'] ?? h.cap_usd ?? 5);
  const dir = join(out, v.fault ? `${name}-${v.fault}` : name);
  const runDir = join(dir, 'run');
  if (existsSync(join(runDir, 'trials.jsonl'))) usage(`${runDir} already holds a run; name a new --out`);
  mkdirSync(runDir, { recursive: true });
  const preregPath = join(dir, 'prereg.json');
  writeFileSync(preregPath, JSON.stringify({ schema_version: 1, run_id: `connect-${name}-${stamp}`, question: `Does the prompt of ${p.name} connect ${name}?`, tasks: {}, spend_cap_usd: capUsd, wall_clock_s: { 'gbrain-install': 1800 }, drop_order: [], minimum_v01: [],
    cells: [{ id: name, harness: name, model, slice: 'gbrain-install', split: 'dev', repetitions: Number(v.repetitions), ceiling: { input_tokens: 400_000, output_tokens: 20_000 }, network: 'install',
      connect: { product, product_sha256, prompt_sha256, seed: stamp, place: v.place, ...(v.source ? { source: resolve(v.source) } : {}), ...(v.fault ? { fault: v.fault } : {}) } }] }, null, 1));
  const { prereg, sha256 } = loadPrereg(preregPath);
  const manifestPath = join(runDir, 'manifest.json');
  const manifest = buildManifest(prereg, sha256);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 1));
  let error: string | null = null;
  await executeRun(JSON.parse(readFileSync(manifestPath, 'utf8')), manifestPath, { harnessMode: 'docker', repoRoot: root, image: `harness-eval/${name}:${v.image}`, leaseUsd: capUsd, newLease: true, maxOutputTokens: h.max_output_tokens ?? 32_768, throwOnNotStarted: true, log: (l) => console.log(`[${name}] ${l}`) })
    .catch((e: Error) => { error = e.message; console.error(`[${name}] ${e.message}`); });
  const records = existsSync(join(runDir, 'trials.jsonl')) ? readFileSync(join(runDir, 'trials.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as TrialRecord) : [];
  for (const r of records) {
    const sound = r.termination === 'completed' || r.termination === 'timeout';
    const verdict = sound ? r.connect!.outcome : 'not judged';
    if (!sound) judged = false;
    if (sound && (verdict === 'passed') === !!v.fault) asExpected = false;
    results.push({ harness: name, model, termination: r.termination, verdict, usd: r.usage?.usd ?? null, wall_s: Math.round(r.wall_ms / 1000), started_at: r.started_at, ...(r.error ? { error: r.error } : {}), connect: r.connect });
  }
  if (error || !records.length) { judged = false; results.push({ harness: name, model, verdict: 'not judged', error: error ?? 'no record was written' }); }
}
writeFileSync(join(out, v.fault ? `result-${v.fault}.json` : 'result.json'), JSON.stringify({ schema: 'connect-trial/1', product: p.name, product_sha256, prompt_sha256, image: v.image, finished_at: new Date().toISOString(), results }, null, 1) + '\n');
for (const r of results) console.log(`${r.harness}: ${r.verdict}${r.usd === null || r.usd === undefined ? '' : `, $${Number(r.usd).toFixed(2)}`}`);
process.exit(!judged ? 3 : asExpected ? 0 : 1);
