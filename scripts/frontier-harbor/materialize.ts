#!/usr/bin/env bun
// Frontier Harbor path, tasks: the 52 Terminal-Bench 2.1 tasks of pin.json as Harbor task directories, in the shared
// pre-randomized order, and with --ids any of the 8 kept-sample tasks (pin.json kept_selection, after the 52 in their
// own order).
//
//   bun scripts/frontier-harbor/materialize.ts tb21 --src <terminal-bench-2-1 checkout> --out <run root> [--ids a,b]
//   bun scripts/frontier-harbor/materialize.ts swerebench --src <dataset dir> --out <run root> [--ids a,b] [--checks <dir>] [--proxy-only <address>]
//   bun scripts/frontier-harbor/materialize.ts repo --src <dir of a repo task split> --out <run root> [--ids a,b] [--split dev]
//   bun scripts/frontier-harbor/materialize.ts digests --src <terminal-bench-2-1 checkout>
//   bun scripts/frontier-harbor/materialize.ts order
//
// tb21 copies each task directory of the pinned checkout (tasks/<id>/) into <run root>/tasks/<id>/ unchanged except one
// line: task.toml's docker_image gets the image digest pin.json records, so every trial runs the same image bytes. The
// network stays as the task declares it (allow_internet = true); the egress blocklist is applied by the run's Harbor
// environment class (scripts/frontier-harbor/egress.py), not by the task. Each source digest must equal pin.json's.
// It writes tasks.json (digests and the tree digest), order.json (the shared order, or the --ids subset in that order) and
// materialize.json (the digests of those files).
// repo materializes gstack-native repo tasks (docs/gstack-native-format.md) into Harbor task directories with a separate
// verifier image from verifier/, the /work artifact restored in it, and the oracle under solution/. The agent image is
// the task's own environment/Dockerfile (Harbor's installed agents install themselves at setup), and the agent and its
// environment are public so the run's Harbor environment class applies the blocklist as on TB2.1. The verifier stays
// offline. It writes tasks.json, order.json (the split's task ids, sorted), kinds.json (task id to review, ship, fix or
// qa, for the delivery kwarg) and materialize.json.
// swerebench does the same for the second task source, the 111 SWE-rebench July 2026 tasks of pin-swe-rebench-07-2026.json:
// --src is the dataset directory Harbor downloads (harbor datasets download ... -o <dir> leaves <dir>/swe-rebench-07-2026/,
// either path works) or swe_rebench_fetch.py's --out. Each task is copied unchanged except environment/Dockerfile and
// task.toml: the FROM gets the image digest the source pin records, the pin's image_build block is appended (the Python
// prefetch for the tasks it lists, so the verifier needs no download, and the history scrub with the task's base commit
// from tests/config.json, so the image's repository holds nothing past that commit), and [verifier.env] gets the pin's
// verifier env (UV_PYTHON_DOWNLOADS=never). A task whose source digest differs, a Dockerfile with another image or more
// than one FROM, a changed step, a base commit that is not a full sha, a task.toml without one [verifier.env] or already
// setting a key, a prefetch task that is not pinned, or a pin whose order is not its seed's is refused. It writes the
// same tasks.json, order.json and materialize.json, naming the source and the dataset version's content hash.
// digests prints the source digest, the tree digest and the image of every pinned task, for a reviewed pin change.
// order prints the shared order: the pinned task ids sorted by sha256("<seed>\0<id>"), the seed from pin.json.
// Only digests and order print task ids, and they read public pinned data only.
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { RunnerError } from '../../runner/errors.ts';

export const PIN_PATH = join(import.meta.dir, 'pin.json');
export const NATIVE_WORKDIR = '/work/repo';
export const NATIVE_SKILL_MAP: Readonly<Record<string, string>> = {
  fix: 'investigate',
  review: 'review',
  qa: 'qa',
  ship: 'ship',
};
const TEST_SH = '#!/bin/bash\n# frontier-harbor: the native verifier entry point, in the separate verifier image.\nexec /bin/bash /tests/verify.sh\n';
const VERIFIER_STANZA = '\n# frontier-harbor: the verifier entry point and its log directory\nCOPY test.sh /tests/test.sh\nRUN chmod 0755 /tests/test.sh && mkdir -p /logs/verifier\n';
const ORACLE_SH = '#!/bin/bash\nset -e\nmkdir -p /oracle\ncp -a "$(dirname "${BASH_SOURCE[0]}")/oracle/." /oracle/\nexec /bin/bash /oracle/solve.sh\n';
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const fail = (m: string): never => { throw new RunnerError('HE-FRONTIER-001', m); };

/** Deterministic sha256 over a task-id-to-digest map, sorted by id. */
export function treeOf(digests: Record<string, string>): string {
  const h = createHash('sha256');
  for (const id of Object.keys(digests).sort()) h.update(`${id}\0${digests[id]}\n`);
  return h.digest('hex');
}

const isOutside = (base: string, p: string) => {
  const rel = relative(base, p);
  return rel === '..' || rel.startsWith('../') || isAbsolute(rel);
};

/** Deterministic sha256 over a task directory's file paths and contents (loop-safe). */
export function treeDigest(dir: string, label?: string): string {
  if (!existsSync(dir)) fail(`${label ? label + ': ' : ''}${dir} does not exist`);
  const root = realpathSync(dir);
  const files: string[] = [];
  const walk = (d: string, chain: string[]) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(d, e.name);
      if (e.isSymbolicLink()) {
        let target: string;
        try { target = realpathSync(p); } catch (err) {
          return fail(`${label ? label + ': ' : ''}${relative(dir, p)} is a symbolic link ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'to nothing' : 'that cannot be resolved'}`);
        }
        const st = statSync(target);
        if (st.isDirectory()) {
          if (chain.some((c) => !isOutside(target, c))) fail(`${label ? label + ': ' : ''}${relative(dir, p)} is a symbolic link loop`);
          walk(p, [...chain, target]);
        } else files.push(p);
        continue;
      }
      if (e.isDirectory()) walk(p, [...chain, realpathSync(p)]);
      else files.push(p);
    }
  };
  walk(dir, [root]);
  const h = createHash('sha256');
  for (const f of files.sort()) {
    const rel = relative(dir, f);
    h.update(rel + '\0' + createHash('sha256').update(readFileSync(f)).digest('hex') + '\n');
  }
  return h.digest('hex');
}

/** True if a verifier Dockerfile copies or adds files into /work (shell form, JSON exec form, or relative under WORKDIR /work). */
function verifierCopiesIntoWork(dockerfile: string): boolean {
  const logical: string[] = [];
  let buf = '';
  for (const raw of dockerfile.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.endsWith('\\')) { buf += trimmed.slice(0, -1) + ' '; continue; }
    logical.push((buf + trimmed).trim());
    buf = '';
  }
  if (buf.trim()) logical.push(buf.trim());
  let workdir = '/';
  let stageIndex = 0;
  let stageAlias: string | null = null;
  const stageWorkdirs = new Map<string, string>();
  for (const line of logical) {
    const m = /^([A-Za-z]+)\s+([\s\S]+)$/.exec(line);
    if (!m) continue;
    const cmd = m[1]!.toUpperCase();
    const rest = m[2]!.trim();
    if (cmd === 'FROM') {
      if (stageIndex > 0) {
        stageWorkdirs.set(String(stageIndex - 1), workdir);
        if (stageAlias) stageWorkdirs.set(stageAlias, workdir);
      }
      const tokens = rest.split(/\s+/).filter((t) => !t.startsWith('--'));
      const base = (tokens[0] ?? '').toLowerCase();
      const asIdx = tokens.findIndex((t) => t.toUpperCase() === 'AS');
      stageAlias = asIdx >= 0 && tokens[asIdx + 1] ? tokens[asIdx + 1]!.toLowerCase() : null;
      workdir = stageWorkdirs.get(base) ?? '/';
      stageIndex++;
      continue;
    }
    if (cmd === 'WORKDIR') {
      const dirArg = rest.split(/\s+/)[0]!.replace(/^["']|["']$/g, '');
      workdir = posix.resolve(workdir, dirArg);
      continue;
    }
    if (cmd !== 'COPY' && cmd !== 'ADD') continue;
    let body = rest;
    while (body.startsWith('--')) {
      const sp = body.search(/\s/);
      if (sp < 0) { body = ''; break; }
      body = body.slice(sp).trimStart();
    }
    let dest: string | null = null;
    if (body.startsWith('[')) {
      try {
        const arr = JSON.parse(body);
        if (Array.isArray(arr) && arr.length >= 2 && typeof arr[arr.length - 1] === 'string') dest = arr[arr.length - 1];
      } catch {
        // Non-JSON bracket expression (e.g. shell-form glob): parse shell-form tokens and also check raw /work.
        const parts = body.split(/\s+/).filter(Boolean);
        if (parts.length >= 2) dest = parts[parts.length - 1]!.replace(/^["']|["']$/g, '');
        if (!dest && /(?:^|["'\s])\/work(?:\/|["'\s]|$)/.test(body)) return true;
      }
    } else {
      const parts = body.split(/\s+/).filter(Boolean);
      if (parts.length >= 2) dest = parts[parts.length - 1]!.replace(/^["']|["']$/g, '');
    }
    if (dest) {
      const resolved = posix.resolve(workdir, dest);
      if (resolved === '/work' || resolved.startsWith('/work/')) return true;
    }
  }
  return false;
}

export interface NativeTask {
  id: string;
  kind: 'fix' | 'review' | 'qa' | 'ship';
  skill: string;
  agent_timeout_s: number;
  verifier_timeout_s: number;
  cpus: number;
  memory_mb: number;
  storage_mb: number;
  workdir: string;
  repo_dir: string;
  artifacts: string[];
}

export function readNativeTask(src: string, id: string): NativeTask {
  const file = join(src, 'task.toml');
  if (!existsSync(file)) fail(`task ${id}: no task.toml`);
  let t: Record<string, unknown>;
  try { t = Bun.TOML.parse(readFileSync(file, 'utf8')) as Record<string, unknown>; } catch { return fail(`task ${id}: task.toml is not valid TOML`); }
  if (t.id !== id) fail(`task ${id}: task.toml id does not match its directory`);
  const kind = t.kind;
  if (typeof kind !== 'string' || !NATIVE_SKILL_MAP[kind]) return fail(`task ${id}: kind must be one of ${Object.keys(NATIVE_SKILL_MAP).join(', ')}`);
  if (t.skill !== NATIVE_SKILL_MAP[kind]) return fail(`task ${id}: kind ${kind} invokes skill ${NATIVE_SKILL_MAP[kind]}, task.toml says ${String(t.skill)}`);
  for (const k of ['agent_timeout_s', 'verifier_timeout_s', 'cpus', 'memory_mb', 'storage_mb']) {
    if (!(typeof t[k] === 'number' && (t[k] as number) > 0)) fail(`task ${id}: ${k} must be a positive number`);
  }
  if (t.workdir !== NATIVE_WORKDIR) fail(`task ${id}: workdir must be ${NATIVE_WORKDIR}`);
  if (t.repo_dir !== '') fail(`task ${id}: repo_dir must be "" (graded on container state)`);
  for (const f of ['instruction.md', 'environment/Dockerfile', 'verifier/verify.sh']) if (!existsSync(join(src, f))) fail(`task ${id}: ${f} is missing`);
  if (!existsSync(join(src, 'verifier/Dockerfile'))) fail(`task ${id}: no verifier/Dockerfile; shared verification (grading inside the agent's container) is refused, the verifier needs its own image`);
  if (verifierCopiesIntoWork(readFileSync(join(src, 'verifier/Dockerfile'), 'utf8'))) fail(`task ${id}: verifier/Dockerfile copies into /work; the verifier sees only the agent's /work, restored as an artifact`);
  if (JSON.stringify(t.artifacts) !== '["/work"]') fail(`task ${id}: artifacts must be exactly ["/work"] for gstack-native-v1; nothing else of the agent's container reaches the verifier`);
  if (existsSync(join(src, 'verifier/test.sh'))) fail(`task ${id}: verifier/test.sh is reserved for the verifier entry point`);
  return t as unknown as NativeTask;
}

/** The split's MANIFEST.json, when present, must hold every file's sha256 (with no extra unlisted files) and the build-input digest of environment/. */
export function checkNativeManifest(splitDir: string, id: string, src: string): boolean {
  const path = join(splitDir, 'MANIFEST.json');
  if (!existsSync(path)) return false;
  const entry = (JSON.parse(readFileSync(path, 'utf8')) as { tasks?: Record<string, { files?: unknown; image_input_sha256?: unknown }> }).tasks?.[id];
  if (!entry) return fail(`task ${id}: no entry in its split's MANIFEST.json`);
  if (!entry.files || typeof entry.files !== 'object' || Array.isArray(entry.files)) fail(`task ${id}: MANIFEST.json files must be an object`);
  const filesMap = entry.files as Record<string, unknown>;
  const root = realpathSync(src);
  const expected = new Set<string>();
  const bad: string[] = [];
  for (const [f, want] of Object.entries(filesMap)) {
    if (!f || isAbsolute(f) || typeof want !== 'string') fail(`task ${id}: invalid MANIFEST.json file entry ${JSON.stringify(f)}`);
    const p = resolve(root, f);
    if (isOutside(root, p)) fail(`task ${id}: MANIFEST.json path escapes task directory: ${f}`);
    const normRel = relative(root, p).replaceAll('\\', '/');
    expected.add(normRel);
    if (!existsSync(p)) { bad.push(f); continue; }
    let real: string;
    try { real = realpathSync(p); } catch { bad.push(f); continue; }
    if (isOutside(root, real) || !statSync(real).isFile() || sha256(readFileSync(real)) !== want) bad.push(f);
  }
  if (bad.length) fail(`task ${id}: ${bad.length} file(s) differ from MANIFEST.json`);
  const unlisted: string[] = [];
  const walkUnlisted = (d: string, chain: string[]) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const p = join(d, e.name);
      const rel = relative(root, p).replaceAll('\\', '/');
      if (rel === 'environment' || rel.startsWith('environment/')) continue;
      if (e.isSymbolicLink()) {
        let target: string;
        try { target = realpathSync(p); } catch { return fail(`task ${id}: ${rel} is a dangling symbolic link`); }
        if (isOutside(root, target)) fail(`task ${id}: ${rel} is a symbolic link outside task directory`);
        const st = statSync(target);
        if (st.isDirectory()) {
          if (chain.some((c) => !isOutside(target, c))) fail(`task ${id}: ${rel} is a symbolic link loop`);
          walkUnlisted(p, [...chain, target]);
        } else if (!expected.has(rel)) unlisted.push(rel);
        continue;
      }
      if (e.isDirectory()) walkUnlisted(p, [...chain, realpathSync(p)]);
      else if (!expected.has(rel)) unlisted.push(rel);
    }
  };
  walkUnlisted(root, [root]);
  if (unlisted.length) fail(`task ${id}: ${unlisted.length} unlisted file(s) outside MANIFEST.json: ${unlisted.slice(0, 5).join(', ')}`);
  if (typeof entry.image_input_sha256 !== 'string' || treeDigest(join(src, 'environment'), `task ${id}`) !== entry.image_input_sha256) {
    fail(`task ${id}: environment/ differs from MANIFEST.json image_input_sha256`);
  }
  return true;
}

/** Copies a task subdirectory with every symbolic link replaced by the file it names, refusing links that leave the subdirectory, name nothing, or loop. */
function copyResolved(taskDir: string, from: string, to: string, id: string) {
  const outside = (base: string, p: string) => { const rel = relative(base, p); return rel === '..' || rel.startsWith('../') || isAbsolute(rel); };
  const root = realpathSync(from);
  if (root !== join(realpathSync(taskDir), basename(from))) fail(`task ${id}: ${relative(taskDir, from)} is a symbolic link`);
  const linked = new Map<string, string>();
  let extra = 0;
  let bytes = 0;
  const add = (n: number) => { if ((bytes += n) > 1 << 30) fail(`task ${id}: ${relative(taskDir, from)}/ copies more than 1 GiB through symbolic links`); };
  const walk = (dir: string, chain: string[], viaLink: boolean) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      const link = e.isSymbolicLink();
      if ((viaLink || link) && ++extra > 10000) fail(`task ${id}: ${relative(taskDir, from)}/ copies more than 10000 extra entries through symbolic links`);
      if (e.isDirectory()) { walk(p, [...chain, realpathSync(p)], viaLink); continue; }
      if (!link) { if (viaLink) add(lstatSync(p).size); continue; }
      let target: string;
      try { target = realpathSync(p); } catch (err) {
        return fail(`task ${id}: ${relative(taskDir, p)} is a symbolic link ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'to nothing' : 'that cannot be resolved'}`);
      }
      if (outside(root, target)) fail(`task ${id}: ${relative(taskDir, p)} is a symbolic link outside ${relative(taskDir, from)}/`);
      const st = statSync(target);
      if (!st.isDirectory()) { add(st.size); continue; }
      if (chain.some((c) => !outside(target, c))) fail(`task ${id}: ${relative(taskDir, p)} is a symbolic link loop`);
      const self = join(realpathSync(dir), e.name);
      const seen = linked.get(target);
      if (seen !== undefined && seen !== self) fail(`task ${id}: ${relative(taskDir, p)} is a second symbolic link to one directory`);
      linked.set(target, self);
      walk(target, [...chain, target], true);
    }
  };
  walk(root, [root], false);
  cpSync(from, to, { recursive: true, dereference: true });
}

function nativeRepoTaskToml(t: NativeTask): string {
  return [
    'schema_version = "1.4"', `artifacts = [${t.artifacts.map((a) => JSON.stringify(a)).join(', ')}]`, '',
    '[metadata]', `gstack_native_id = ${JSON.stringify(t.id)}`, `kind = ${JSON.stringify(t.kind)}`, `skill = ${JSON.stringify(t.skill)}`,
    'frontier_source = "gstack-native task (docs/gstack-native-format.md), separate verifier"', '',
    '[verifier]', `timeout_sec = ${t.verifier_timeout_s.toFixed(1)}`, 'environment_mode = "separate"', 'network_mode = "no-network"', '',
    '[verifier.environment]', 'network_mode = "no-network"', 'build_timeout_sec = 1800.0', `cpus = ${t.cpus}`, `memory_mb = ${t.memory_mb}`, `storage_mb = ${t.storage_mb}`, '',
    '[agent]', `timeout_sec = ${t.agent_timeout_s.toFixed(1)}`, 'network_mode = "public"', '',
    '[environment]', 'network_mode = "public"', 'build_timeout_sec = 1800.0', `cpus = ${t.cpus}`, `memory_mb = ${t.memory_mb}`, `storage_mb = ${t.storage_mb}`, '',
  ].join('\n');
}

export interface PinTask { source_digest: string; image: string; image_digest: string; pooled_pass_rate: number }
export interface PinModel { provider: 'anthropic' | 'openai' | 'particle' | 'openrouter'; context_window: number; max_output_tokens: number; source: string; api?: string; harnesses?: string[] }
export interface FrontierPin {
  schema: 'frontier-harbor-pin/1';
  harbor: { version: string; wheel: string; wheel_sha256: string; licence: string };
  terminal_bench: { repo: string; commit: string; git_tree: string; tasks_dir: string; licence: string };
  task_selection: { rule: string; threshold: number; source: Record<string, unknown>; tree_sha256: string; tree_rule: string; tasks: Record<string, PinTask> };
  shared_order: { seed: string; rule: string; order: string[] };
  kept_selection?: { rule: string; threshold: number; seed: string; count: number; tree_sha256: string; order: string[]; tasks: Record<string, PinTask> };
  harnesses: Record<string, Record<string, unknown>>;
  models: Record<string, PinModel>;
  effort: { level: string; [k: string]: unknown };
  egress: { blocklist: string[]; [k: string]: unknown };
  [k: string]: unknown;
}

export const loadPin = (path = PIN_PATH): FrontierPin => JSON.parse(readFileSync(path, 'utf8')) as FrontierPin;

/** A second task source (schema frontier-harbor-source/1): its tasks, shared order, blocklist and licences. Harness pins,
 *  model limits and the blocklist mechanics stay in pin.json. */
export const SOURCE_PIN_SCHEMA = 'frontier-harbor-source/1';
export const SWE_REBENCH_PIN_PATH = join(import.meta.dir, 'pin-swe-rebench-07-2026.json');
export interface SourceTask { source_digest: string; image: string; image_digest: string; image_compressed_bytes: number; repo: string; language: string }
export interface SourcePin {
  schema: typeof SOURCE_PIN_SCHEMA;
  source: { name: string; dataset: string; version: string; hub_org: string; dataset_version: { content_hash: string; [k: string]: unknown }; [k: string]: unknown };
  task_selection: { rule: string; tree_sha256: string; tree_rule: string; tasks: Record<string, SourceTask>; [k: string]: unknown };
  image_build: {
    rule: string; verifier_env: Record<string, string>; verifier_env_prefetch: Record<string, string>;
    python_prefetch: { why: string; uv: string; python: string; python_build: string; install_dir: string; step: string; step_sha256: string; tasks: string[] };
    history_scrub: { why: string; rule: string; step: string; step_sha256: string };
  };
  shared_order: { seed: string; rule: string; order: string[] };
  egress: { blocklist: string[]; why: Record<string, string>; [k: string]: unknown };
  licences: Record<string, string>;
  [k: string]: unknown;
}
export const loadSourcePin = (path = SWE_REBENCH_PIN_PATH): SourcePin => JSON.parse(readFileSync(path, 'utf8')) as SourcePin;

/** The shared order: ids sorted by sha256("<seed>\0<id>"), ties (never seen) by id. Any prefix is a uniform random subset. */
export function sharedOrder(ids: string[], seed: string): string[] {
  return [...ids].map((id) => ({ id, k: sha256(seed + '\0' + id) })).sort((a, b) => a.k.localeCompare(b.k) || a.id.localeCompare(b.id)).map((x) => x.id);
}

/** task.toml with docker_image pinned to its digest; refuses a task.toml whose image is not the pinned tag. */
export function pinImage(toml: string, task: PinTask, id: string): string {
  const m = /^(\s*docker_image\s*=\s*)"([^"]+)"\s*$/m.exec(toml);
  if (!m) return fail('task ' + id + ': task.toml has no docker_image');
  if (m[2] !== task.image) fail('task ' + id + ': task.toml names image ' + m[2] + ', pin.json says ' + task.image);
  if (!/^sha256:[0-9a-f]{64}$/.test(task.image_digest)) fail('task ' + id + ': pin.json image_digest is not a sha256 digest');
  return toml.replace(m[0], m[1] + '"' + task.image.replace(/:[^/:]+$/, '') + '@' + task.image_digest + '"');
}

/** environment/Dockerfile with its one FROM pinned to the digest; refuses another image or a Dockerfile with more than one FROM. */
export function pinFrom(dockerfile: string, task: SourceTask, id: string): string {
  const froms = [...dockerfile.matchAll(/^(\s*FROM\s+)(\S+)(.*)$/gim)];
  if (froms.length !== 1) return fail('task ' + id + ': environment/Dockerfile has ' + froms.length + ' FROM lines, not one');
  const m = froms[0]!;
  if (m[2] !== task.image) fail('task ' + id + ': environment/Dockerfile names image ' + m[2] + ', the source pin says ' + task.image);
  if (!/^sha256:[0-9a-f]{64}$/.test(task.image_digest)) fail('task ' + id + ': the source pin image_digest is not a sha256 digest');
  return dockerfile.replace(m[0], m[1] + task.image.replace(/:[^/:]+$/, '') + '@' + task.image_digest + m[3]);
}

/** The source pin's image_build block for one task: the Python prefetch step if the pin lists the task, then the
 *  history scrub with the base commit from the task's tests/config.json. Refuses a step that is not the pinned one and a
 *  base commit that is not a full sha. */
export function imageBuild(pin: SourcePin, config: string, id: string): string {
  const b = pin.image_build;
  for (const k of ['python_prefetch', 'history_scrub'] as const) if (sha256(b[k].step) !== b[k].step_sha256) fail('the source pin image_build.' + k + '.step does not match its step_sha256');
  const base = (JSON.parse(config) as { base_commit?: unknown }).base_commit;
  if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base)) fail('task ' + id + ': tests/config.json base_commit is not a 40-digit commit sha');
  return (b.python_prefetch.tasks.includes(id) ? b.python_prefetch.step : '') + b.history_scrub.step.replaceAll('@BASE_COMMIT@', base as string);
}

/** task.toml with the image_build verifier env (and the prefetch env for a prefetch task) added under its one
 *  [verifier.env]; refuses a task.toml without exactly one, or one that already sets a key. */
export function verifierEnv(toml: string, pin: SourcePin, id: string): string {
  const b = pin.image_build;
  const env = { ...b.verifier_env, ...(b.python_prefetch.tasks.includes(id) ? b.verifier_env_prefetch : {}) };
  const heads = toml.match(/^\[verifier\.env\]\s*$/gm) ?? [];
  if (heads.length !== 1) fail('task ' + id + ': task.toml has ' + heads.length + ' [verifier.env] tables, not one');
  for (const k of Object.keys(env)) if (new RegExp('^\\s*' + k + '\\s*=', 'm').test(toml)) fail('task ' + id + ': task.toml already sets ' + k);
  return toml.replace(/^\[verifier\.env\]\s*$/m, (h) => h + '\n' + Object.entries(env).map(([k, v]) => k + ' = ' + JSON.stringify(v)).join('\n'));
}

/** The run's extra tests on one task: checks/test.sh in place of the task's own test.sh, which it runs as task-tests.sh before
 *  extra/run.sh. checks/<id>/clarification.md is added to the instruction and image.dockerfile to the image, where they exist. */
export function addChecks(dest: string, checks: string, id: string) {
  const extra = join(checks, id, 'extra');
  if (!existsSync(join(extra, 'run.sh'))) fail('task ' + id + ' has no extra/run.sh in ' + checks);
  const tests = join(dest, 'tests');
  renameSync(join(tests, 'test.sh'), join(tests, 'task-tests.sh'));
  cpSync(join(checks, 'test.sh'), join(tests, 'test.sh'));
  cpSync(extra, join(tests, 'extra'), { recursive: true });
  for (const [from, to] of [['clarification.md', 'instruction.md'], ['image.dockerfile', 'environment/Dockerfile']] as const) {
    if (existsSync(join(checks, id, from))) appendFileSync(join(dest, to), '\n' + readFileSync(join(checks, id, from), 'utf8'));
  }
}

/** task.toml that lets the task's container reach only the metering proxy's address while the agent works, and nothing while it is graded. */
export function proxyOnly(toml: string, address: string, id: string): string {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) fail('--proxy-only needs the proxy\'s IPv4 address, not ' + JSON.stringify(address));
  const tables = toml.split(/^(?=\[)/m), rule = { agent: `network_mode = "allowlist"\nallowed_hosts = [${JSON.stringify(address)}]`, verifier: 'network_mode = "no-network"' };
  for (const [name, lines] of Object.entries(rule)) {
    const at = tables.flatMap((t, i) => (new RegExp(`^\\[${name}\\]\\s*$`, 'm').test(t.split('\n')[0]!) ? [i] : []));
    if (at.length !== 1 || /^\s*(network_mode|allowed_hosts)\s*=/m.test(tables[at[0]!]!)) fail('task ' + id + ': task.toml needs one [' + name + '] table with no network rule of its own');
    tables[at[0]!] = tables[at[0]!]!.replace('\n', '\n' + lines + '\n');
  }
  return tables.join('');
}

export function materializeSwerebench(o: { src: string; out: string; ids?: string[]; pin?: SourcePin; checks?: string; proxyOnly?: string }) {
  const pin = o.pin ?? loadSourcePin();
  const nested = join(o.src, pin.source.dataset.split('/').at(-1)!);
  const root = existsSync(nested) ? nested : o.src;
  const pinned = pin.task_selection.tasks;
  if (sharedOrder(Object.keys(pinned), pin.shared_order.seed).join(',') !== pin.shared_order.order.join(',')) fail('the source pin shared_order.order is not the order its seed gives');
  if (pin.image_build.python_prefetch.tasks.some((id) => !pinned[id])) fail('the source pin image_build.python_prefetch.tasks names a task that is not pinned');
  const wanted = o.ids?.length ? new Set(o.ids) : null;
  const ids = wanted ? pin.shared_order.order.filter((id) => wanted.has(id)) : pin.shared_order.order;
  if (wanted && ids.length !== wanted.size) fail((wanted.size - ids.length) + ' --ids task(s) are not pinned tasks');
  mkdirSync(join(o.out, 'tasks'), { recursive: true });
  const entries: Record<string, { source_digest: string; digest: string; image: string }> = {};
  for (const [i, id] of ids.entries()) {
    const src = join(root, id);
    if (!existsSync(join(src, 'task.toml'))) fail('pinned task ' + (i + 1) + ' of ' + ids.length + ' is missing from ' + o.src);
    const source = treeDigest(src);
    if (source !== pinned[id]!.source_digest) fail("a task's source digest differs from the source pin (" + (i + 1) + ' of ' + ids.length + ')');
    const from = pinFrom(readFileSync(join(src, 'environment', 'Dockerfile'), 'utf8'), pinned[id]!, id);
    const dockerfile = from.replace(/\n*$/, '\n') + '\n' + imageBuild(pin, readFileSync(join(src, 'tests', 'config.json'), 'utf8'), id);
    const toml = verifierEnv(readFileSync(join(src, 'task.toml'), 'utf8'), pin, id);
    const dest = join(o.out, 'tasks', id);
    if (existsSync(dest)) rmSync(dest, { recursive: true });
    cpSync(src, dest, { recursive: true });
    writeFileSync(join(dest, 'environment', 'Dockerfile'), dockerfile);
    writeFileSync(join(dest, 'task.toml'), o.proxyOnly === undefined ? toml : proxyOnly(toml, o.proxyOnly, id));
    if (o.checks) addChecks(dest, o.checks, id);
    entries[id] = { source_digest: source, digest: treeDigest(dest), image: pinned[id]!.image.replace(/:[^/:]+$/, '') + '@' + pinned[id]!.image_digest };
  }
  const tree = treeOf(Object.fromEntries(ids.map((id) => [id, entries[id]!.source_digest])));
  if (ids.join(',') === pin.shared_order.order.join(',') && tree !== pin.task_selection.tree_sha256) fail('the task tree digest ' + tree + ' is not the pinned ' + pin.task_selection.tree_sha256);
  const dataset = { dataset: pin.source.dataset, version: pin.source.version, content_hash: pin.source.dataset_version.content_hash };
  const files: Record<string, string> = {
    'tasks.json': JSON.stringify({ schema: 'frontier-harbor-tasks/1', source: pin.source.name, ...dataset, tree_sha256: tree, tasks: entries }, null, 2) + '\n',
    'order.json': JSON.stringify({ seed: pin.shared_order.seed, tasks: ids }, null, 2) + '\n',
  };
  for (const [f, body] of Object.entries(files)) writeFileSync(join(o.out, f), body);
  writeFileSync(join(o.out, 'materialize.json'), JSON.stringify({
    schema: 'frontier-harbor-materialize/1', tasks: ids.length, tree_sha256: tree, source: pin.source.name, dataset,
    image_build: { python_prefetch_sha256: pin.image_build.python_prefetch.step_sha256, history_scrub_sha256: pin.image_build.history_scrub.step_sha256 },
    sha256: Object.fromEntries(Object.entries(files).map(([f, body]) => [f, sha256(body)])),
  }, null, 2) + '\n');
  return { ids, tree, entries };
}

export function materializeTb21(o: { src: string; out: string; ids?: string[]; pin?: FrontierPin }) {
  const pin = o.pin ?? loadPin();
  const head = Bun.spawnSync(['git', '-C', o.src, 'rev-parse', 'HEAD']).stdout.toString().trim();
  if (head !== pin.terminal_bench.commit) fail('terminal-bench-2-1 at ' + o.src + ' is at ' + (head || 'no commit') + ', not the pinned ' + pin.terminal_bench.commit);
  const kept = pin.kept_selection;
  if (sharedOrder(Object.keys(pin.task_selection.tasks), pin.shared_order.seed).join(',') !== pin.shared_order.order.join(',')) fail('pin.json shared_order.order is not the order its seed gives');
  if (kept && sharedOrder(Object.keys(kept.tasks), kept.seed).join(',') !== kept.order.join(',')) fail('pin.json kept_selection.order is not the order its seed gives');
  const pinned = { ...pin.task_selection.tasks, ...(kept?.tasks ?? {}) };
  const order = [...pin.shared_order.order, ...(kept?.order ?? [])];
  const wanted = o.ids?.length ? new Set(o.ids) : null;
  const ids = wanted ? order.filter((id) => wanted.has(id)) : pin.shared_order.order;
  if (wanted && ids.length !== wanted.size) fail((wanted.size - ids.length) + ' --ids task(s) are not pinned tasks');
  mkdirSync(join(o.out, 'tasks'), { recursive: true });
  const entries: Record<string, { source_digest: string; digest: string; image: string }> = {};
  for (const [i, id] of ids.entries()) {
    const src = join(o.src, pin.terminal_bench.tasks_dir, id);
    if (!existsSync(join(src, 'task.toml'))) fail('pinned task ' + (i + 1) + ' of ' + ids.length + ' is missing from the checkout');
    const source = treeDigest(src);
    if (source !== pinned[id]!.source_digest) fail("a task's source digest differs from pin.json (" + (i + 1) + ' of ' + ids.length + ')');
    const dest = join(o.out, 'tasks', id);
    if (existsSync(dest)) rmSync(dest, { recursive: true });
    cpSync(src, dest, { recursive: true });
    writeFileSync(join(dest, 'task.toml'), pinImage(readFileSync(join(src, 'task.toml'), 'utf8'), pinned[id]!, id));
    entries[id] = { source_digest: source, digest: treeDigest(dest), image: pinned[id]!.image.replace(/:[^/:]+$/, '') + '@' + pinned[id]!.image_digest };
  }
  const tree = treeOf(Object.fromEntries(ids.map((id) => [id, entries[id]!.source_digest])));
  if (ids.join(',') === pin.shared_order.order.join(',') && tree !== pin.task_selection.tree_sha256) fail('the task tree digest ' + tree + ' is not the pinned ' + pin.task_selection.tree_sha256);
  const files: Record<string, string> = {
    'tasks.json': JSON.stringify({ schema: 'frontier-harbor-tasks/1', source: 'terminal-bench-2.1', commit: pin.terminal_bench.commit, tree_sha256: tree, tasks: entries }, null, 2) + '\n',
    'order.json': JSON.stringify({ seed: pin.shared_order.seed, tasks: ids }, null, 2) + '\n',
  };
  for (const [f, body] of Object.entries(files)) writeFileSync(join(o.out, f), body);
  writeFileSync(join(o.out, 'materialize.json'), JSON.stringify({
    schema: 'frontier-harbor-materialize/1', tasks: ids.length, tree_sha256: tree, terminal_bench: pin.terminal_bench.commit,
    sha256: Object.fromEntries(Object.entries(files).map(([f, body]) => [f, sha256(body)])),
  }, null, 2) + '\n');
  return { ids, tree, entries };
}

function copyInstructionResolved(taskDir: string, id: string, destFile: string) {
  const root = realpathSync(taskDir);
  const srcFile = join(taskDir, 'instruction.md');
  let target: string;
  try { target = realpathSync(srcFile); } catch (err) {
    return fail(`task ${id}: instruction.md is a symbolic link ${(err as NodeJS.ErrnoException).code === 'ENOENT' ? 'to nothing' : 'that cannot be resolved'}`);
  }
  if (isOutside(root, target)) fail(`task ${id}: instruction.md is a symbolic link outside task directory`);
  if (!statSync(target).isFile()) fail(`task ${id}: instruction.md must be a regular file`);
  writeFileSync(destFile, readFileSync(target));
}

export function materializeRepo(o: { src: string; out: string; ids?: string[]; split?: string }) {
  const split = o.split ?? 'dev';
  if (split !== 'dev') fail('repo tasks: only a published split (dev) runs on this path; a held-out split stays in sealed custody');
  const all = readdirSync(o.src).filter((d) => d && existsSync(join(o.src, d, 'task.toml'))).sort();
  const ids = o.ids?.length ? [...new Set(o.ids)].sort() : all;
  if (!ids.length) fail('no repo task under ' + o.src);
  const missing = ids.filter((id) => !all.includes(id));
  if (missing.length) fail(missing.length + ' --ids task(s) are not in ' + o.src);
  mkdirSync(join(o.out, 'tasks'), { recursive: true });
  const entries: Record<string, { kind: string; skill: string; source_digest: string; digest: string }> = {};
  for (const id of ids) {
    const src = join(o.src, id);
    const task = readNativeTask(src, id);
    checkNativeManifest(o.src, id, src);
    const dest = join(o.out, 'tasks', id);
    if (existsSync(dest)) rmSync(dest, { recursive: true });
    mkdirSync(dest, { recursive: true });
    copyInstructionResolved(src, id, join(dest, 'instruction.md'));
    copyResolved(src, join(src, 'environment'), join(dest, 'environment'), id);
    copyResolved(src, join(src, 'verifier'), join(dest, 'tests'), id);
    writeFileSync(join(dest, 'tests/test.sh'), TEST_SH, { mode: 0o755 });
    writeFileSync(join(dest, 'tests/Dockerfile'), readFileSync(join(src, 'verifier/Dockerfile'), 'utf8').trimEnd() + '\n' + VERIFIER_STANZA);
    if (lstatSync(join(src, 'oracle/solve.sh'), { throwIfNoEntry: false })) {
      copyResolved(src, join(src, 'oracle'), join(dest, 'solution/oracle'), id);
      writeFileSync(join(dest, 'solution/solve.sh'), ORACLE_SH, { mode: 0o755 });
    }
    writeFileSync(join(dest, 'task.toml'), nativeRepoTaskToml(task));
    entries[id] = { kind: task.kind, skill: task.skill, source_digest: treeDigest(src, `task ${id}`), digest: treeDigest(dest, `task ${id}`) };
  }
  const tree = treeOf(Object.fromEntries(ids.map((id) => [id, entries[id]!.source_digest])));
  const files: Record<string, string> = {
    'tasks.json': JSON.stringify({ schema: 'frontier-harbor-repo-tasks/1', source: 'gstack-native', split, tree_sha256: tree, tasks: entries }, null, 2) + '\n',
    'order.json': JSON.stringify({ tasks: ids }, null, 2) + '\n',
    'kinds.json': JSON.stringify(Object.fromEntries(ids.map((id) => [id, entries[id]!.kind])), null, 2) + '\n',
  };
  for (const [f, body] of Object.entries(files)) writeFileSync(join(o.out, f), body);
  writeFileSync(join(o.out, 'materialize.json'), JSON.stringify({
    schema: 'frontier-harbor-materialize/1', source: 'gstack-native', tasks: ids.length, tree_sha256: tree,
    sha256: Object.fromEntries(Object.entries(files).map(([f, body]) => [f, sha256(body)])),
  }, null, 2) + '\n');
  return { ids, tree, entries };
}

/** Source digests of ids in a checkout and their tree digest, for a reviewed pin change. */
export function digestsOf(src: string, ids: string[], tasksDir = 'tasks') {
  const out: Record<string, { source_digest: string; image: string | null }> = {};
  for (const id of ids) {
    const dir = join(src, tasksDir, id);
    const image = /^\s*docker_image\s*=\s*"([^"]+)"/m.exec(readFileSync(join(dir, 'task.toml'), 'utf8'))?.[1] ?? null;
    out[id] = { source_digest: treeDigest(dir), image };
  }
  return { tasks: out, tree_sha256: treeOf(Object.fromEntries(ids.map((id) => [id, out[id]!.source_digest]))) };
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const flag = (n: string) => (argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined);
  const need = (n: string) => flag(n) ?? fail(cmd + ' needs ' + n);
  try {
    if (cmd === 'tb21') {
      const out = resolve(need('--out'));
      const r = materializeTb21({ src: resolve(need('--src')), out, ids: flag('--ids')?.split(',').filter(Boolean) });
      console.log('materialized ' + r.ids.length + ' Terminal-Bench 2.1 task(s) into ' + out + '/tasks, tree ' + r.tree);
    } else if (cmd === 'repo') {
      const out = resolve(need('--out'));
      const r = materializeRepo({ src: resolve(need('--src')), out, ids: flag('--ids')?.split(',').filter(Boolean), split: flag('--split') });
      console.log('materialized ' + r.ids.length + ' repo task(s) into ' + out + '/tasks, tree ' + r.tree);
    } else if (cmd === 'swerebench') {
      const out = resolve(need('--out'));
      const r = materializeSwerebench({ src: resolve(need('--src')), out, ids: flag('--ids')?.split(',').filter(Boolean), checks: flag('--checks'), proxyOnly: flag('--proxy-only') });
      console.log('materialized ' + r.ids.length + ' SWE-rebench July 2026 task(s) into ' + out + '/tasks, tree ' + r.tree);
    } else if (cmd === 'digests') {
      const ids = (flag('--ids') ?? '').split(',').filter(Boolean);
      const pin = ids.length ? null : loadPin();
      console.log(JSON.stringify(digestsOf(resolve(need('--src')), ids.length ? ids.sort() : Object.keys(pin!.task_selection.tasks).sort(), pin?.terminal_bench.tasks_dir ?? 'tasks'), null, 2));
    } else if (cmd === 'order') {
      const pin = loadPin();
      console.log(JSON.stringify(sharedOrder(Object.keys(pin.task_selection.tasks), pin.shared_order.seed), null, 2));
    } else fail('usage: materialize.ts tb21|swerebench|repo|digests|order (see the header)');
  } catch (e) {
    if (e instanceof RunnerError) { console.error(e.message); process.exit(e.exit); }
    throw e;
  }
}
