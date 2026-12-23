// The SWE-rebench July 2026 task source of the frontier Harbor path (scripts/frontier-harbor/pin-swe-rebench-07-2026.json),
// keyless: the pin's shape, materialize.ts swerebench and its refusals on fake tasks, plan.ts and to-trials.ts on a
// preregistration whose task_list names the source pin, and the source blocklist egress_blocklist.py renders for the
// sidecar. No network, no Docker, no Harbor import.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { imageBuild, loadPin, loadSourcePin, materializeSwerebench, pinFrom, sharedOrder, treeDigest, treeOf, type SourcePin } from '../scripts/frontier-harbor/materialize.ts';
import { loadPlan, planTrials, shardJobs, TB21_SOURCE } from '../scripts/frontier-harbor/plan.ts';
import { buildManifest } from '../scripts/frontier-harbor/to-trials.ts';

const ROOT = resolve(import.meta.dir, '..');
const HERE = join(ROOT, 'scripts/frontier-harbor');
const PIN_FILE = 'scripts/frontier-harbor/pin-swe-rebench-07-2026.json';
const tmp = mkdtempSync(join(tmpdir(), 'frontier-swe-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
let n = 0;
const fresh = (name: string) => { const d = join(tmp, name + '-' + ++n); mkdirSync(d, { recursive: true }); return d; };
const pin = loadSourcePin();
const base = loadPin();
const DIGEST = 'sha256:' + 'b'.repeat(64);
const BASE = 'c'.repeat(40);
const TOML = '[verifier]\ntimeout_sec = 1.0\n\n[verifier.env]\nNODE_OPTIONS = "--dns-result-order=ipv4first"\n\n[environment]\nnetwork_mode = "public"\n';
const sha256 = (s: string) => new Bun.CryptoHasher('sha256').update(s).digest('hex');

describe('pin-swe-rebench-07-2026.json', () => {
  test('111 tasks across five languages, in the shared order the seed gives, with the pinned tree digest', () => {
    const ids = Object.keys(pin.task_selection.tasks);
    expect(pin.schema).toBe('frontier-harbor-source/1');
    expect(ids).toHaveLength(111);
    expect(pin.shared_order.seed).toBe('fable52-diagnosis-2026-11-14');
    expect(sharedOrder(ids, pin.shared_order.seed)).toEqual(pin.shared_order.order);
    expect(treeOf(Object.fromEntries(ids.map((id) => [id, pin.task_selection.tasks[id]!.source_digest])))).toBe(pin.task_selection.tree_sha256);
    const langs: Record<string, number> = {};
    for (const t of Object.values(pin.task_selection.tasks)) langs[t.language] = (langs[t.language] ?? 0) + 1;
    expect(langs).toEqual({ go: 21, java: 21, python: 20, rust: 25, typescript: 24 });
  });
  test('every task has a source digest, its base image by registry digest with its compressed size, and its repository', () => {
    for (const [id, t] of Object.entries(pin.task_selection.tasks)) {
      expect(t.source_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(t.image).toBe('docker.io/swerebenchv2/' + id.toLowerCase() + ':v0.1.0');
      expect(t.image_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(t.image_compressed_bytes).toBeGreaterThan(1e8);
      expect(t.repo).toMatch(/^[\w.-]+\/[\w.-]+$/);
    }
  });
  test('the source records the Harbor hub dataset version, how to fetch it, and the licences', () => {
    expect(pin.source).toMatchObject({ name: 'swe-rebench-07-2026', dataset: 'ibragim-badertdinov/swe-rebench-07-2026', version: '2026-07', hub_org: 'ibragim-badertdinov' });
    expect(pin.source.dataset_version.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(String(pin.source.registry)).toContain('not a git registry');
    expect(String(pin.source.fetch)).toContain('swe_rebench_fetch.py');
    expect(pin.licences.dataset).toContain('CC BY 4.0');
    expect(pin.licences.repositories).toContain('own licence');
  });
  test('the blocklist is pin.json\'s in order plus GitHub, Hugging Face, SWE-rebench and the Harbor hub storage, each with a reason', () => {
    const list = pin.egress.blocklist;
    expect(list.slice(0, base.egress.blocklist.length)).toEqual(base.egress.blocklist);
    const added = list.slice(base.egress.blocklist.length);
    for (const h of ['github.com', '*.github.com', '*.githubusercontent.com', 'codeload.github.com', 'huggingface.co', '*.huggingface.co', 'hf.co', 'swe-rebench.com', '*.swe-rebench.com', 'ofhuhcpkvzjlejydnvyd.supabase.co']) expect(added).toContain(h);
    for (const h of added) expect(pin.egress.why[h]).toBeTruthy();
    for (const h of ['pypi.org', 'registry.npmjs.org', 'crates.io', 'proxy.golang.org', 'repo.maven.apache.org']) expect(list.some((b) => b === h || (b.startsWith('*.') && h.endsWith(b.slice(1))))).toBe(false);
    expect(new Set(list).size).toBe(list.length);
  });
  test('the Python prefetch is pinned by sha256 for the 44 tasks whose verifier downloaded CPython 3.13.5, and every verifier runs with downloads off', () => {
    const b = pin.image_build;
    const p = b.python_prefetch;
    expect(sha256(p.step)).toBe(p.step_sha256);
    expect(p).toMatchObject({ uv: '0.7.13', python: '3.13.5', python_build: '20250612', install_dir: '/opt/uv-python' });
    expect(p.tasks).toHaveLength(44);
    expect(new Set(p.tasks).size).toBe(44);
    for (const id of p.tasks) expect(pin.task_selection.tasks[id]).toBeTruthy();
    expect(p.step.split('\n').filter((l) => l.startsWith('RUN '))).toHaveLength(1);
    for (const part of ['= 0.7.13', 'UV_PYTHON_INSTALL_DIR=/opt/uv-python uv python install 3.13.5', 'UV_PYTHON_DOWNLOADS=never uv python find']) expect(p.step).toContain(part);
    expect(b.verifier_env).toEqual({ UV_PYTHON_DOWNLOADS: 'never' });
    expect(b.verifier_env_prefetch).toEqual({ UV_PYTHON_INSTALL_DIR: p.install_dir });
  });
  test('the history scrub step is pinned by sha256 and does every part of the rule once, for one base commit', () => {
    const s = pin.image_build.history_scrub;
    expect(sha256(s.step)).toBe(s.step_sha256);
    expect(s.step.split('@BASE_COMMIT@')).toHaveLength(2);
    expect(s.step.split('\n').filter((l) => l.startsWith('RUN '))).toHaveLength(1);
    for (const part of ['checkout -q --detach "$base"', 'g remote remove', "--format='delete %(refname)' | g update-ref --stdin", '"$gd/ORIG_HEAD"', '"$gd/FETCH_HEAD"', '"$gd/logs"', 'reflog expire --expire=now --all', 'gc -q --prune=now --aggressive', 'for c in /testbed /app /workspace /repo']) expect(s.step).toContain(part);
  });
});

/** Two fake tasks in a dataset directory and a source pin that matches them. */
function fakeSource(layout: 'flat' | 'nested' = 'flat') {
  const dir = fresh('dataset');
  const root = layout === 'nested' ? join(dir, 'swe-rebench-07-2026') : dir;
  const tasks: SourcePin['task_selection']['tasks'] = {};
  for (const id of ['acme__widget-1', 'acme__gadget-2']) {
    const t = join(root, id);
    mkdirSync(join(t, 'environment'), { recursive: true });
    mkdirSync(join(t, 'tests'), { recursive: true });
    mkdirSync(join(t, 'solution'), { recursive: true });
    writeFileSync(join(t, 'task.toml'), TOML);
    writeFileSync(join(t, 'instruction.md'), 'Fix ' + id + '\n');
    writeFileSync(join(t, 'environment', 'Dockerfile'), 'FROM docker.io/swerebenchv2/' + id + ':v0.1.0\n\nRUN mkdir -p /logs\n');
    writeFileSync(join(t, 'tests', 'test.sh'), '#!/bin/bash\necho ok\n');
    writeFileSync(join(t, 'solution', 'solve.sh'), '#!/bin/bash\ntrue\n');
    writeFileSync(join(t, 'tests', 'config.json'), JSON.stringify({ instance_id: id, base_commit: BASE }));
    tasks[id] = { source_digest: treeDigest(t), image: 'docker.io/swerebenchv2/' + id + ':v0.1.0', image_digest: DIGEST, image_compressed_bytes: 1, repo: 'acme/x', language: 'go' };
  }
  const seed = 'test-seed';
  const order = sharedOrder(Object.keys(tasks), seed);
  const p: SourcePin = {
    ...pin, image_build: { ...pin.image_build, python_prefetch: { ...pin.image_build.python_prefetch, tasks: ['acme__gadget-2'] } }, task_selection: { ...pin.task_selection, tasks, tree_sha256: treeOf(Object.fromEntries(Object.entries(tasks).map(([k, v]) => [k, v.source_digest]))) },
    shared_order: { seed, rule: pin.shared_order.rule, order },
  };
  return { dir, root, pin: p };
}

describe('materialize.ts swerebench', () => {
  test('copies each task unchanged except the Dockerfile (FROM pinned by digest, the history scrub appended) and writes tasks.json, order.json and materialize.json', () => {
    for (const layout of ['flat', 'nested'] as const) {
      const s = fakeSource(layout);
      const out = fresh('out');
      const r = materializeSwerebench({ src: s.dir, out, pin: s.pin });
      expect(r.ids).toEqual(s.pin.shared_order.order);
      expect(r.tree).toBe(s.pin.task_selection.tree_sha256);
      for (const id of r.ids) {
        const prefetch = id === 'acme__gadget-2';
        expect(readFileSync(join(out, 'tasks', id, 'environment', 'Dockerfile'), 'utf8')).toBe('FROM docker.io/swerebenchv2/' + id + '@' + DIGEST + '\n\nRUN mkdir -p /logs\n\n' + (prefetch ? pin.image_build.python_prefetch.step : '') + pin.image_build.history_scrub.step.replace('@BASE_COMMIT@', BASE));
        expect(readFileSync(join(out, 'tasks', id, 'task.toml'), 'utf8')).toBe(TOML.replace('[verifier.env]\n', '[verifier.env]\nUV_PYTHON_DOWNLOADS = "never"\n' + (prefetch ? 'UV_PYTHON_INSTALL_DIR = "/opt/uv-python"\n' : '')));
        for (const f of ['instruction.md', 'tests/test.sh', 'tests/config.json', 'solution/solve.sh']) expect(readFileSync(join(out, 'tasks', id, f), 'utf8')).toBe(readFileSync(join(s.root, id, f), 'utf8'));
      }
      const tasksJson = JSON.parse(readFileSync(join(out, 'tasks.json'), 'utf8'));
      expect(tasksJson).toMatchObject({ source: 'swe-rebench-07-2026', dataset: 'ibragim-badertdinov/swe-rebench-07-2026', tree_sha256: r.tree });
      expect(JSON.parse(readFileSync(join(out, 'order.json'), 'utf8'))).toEqual({ seed: 'test-seed', tasks: r.ids });
      expect(JSON.parse(readFileSync(join(out, 'materialize.json'), 'utf8'))).toMatchObject({ tasks: 2, source: 'swe-rebench-07-2026', tree_sha256: r.tree, image_build: { python_prefetch_sha256: pin.image_build.python_prefetch.step_sha256, history_scrub_sha256: pin.image_build.history_scrub.step_sha256 } });
    }
  });
  test('--ids materializes a subset in the shared order', () => {
    const s = fakeSource();
    const out = fresh('out');
    expect(materializeSwerebench({ src: s.dir, out, pin: s.pin, ids: ['acme__widget-1'] }).ids).toEqual(['acme__widget-1']);
    expect(readdirSync(join(out, 'tasks'))).toEqual(['acme__widget-1']);
  });
  test('refuses a changed task, a changed image, a second FROM, a changed scrub step, a bad base commit, an unpinned id, a missing task and a pin order its seed does not give', () => {
    const cases: Array<[(s: ReturnType<typeof fakeSource>) => void, RegExp, string[]?]> = [
      [(s) => writeFileSync(join(s.root, 'acme__widget-1', 'tests', 'test.sh'), '#!/bin/bash\nexit 0\n'), /source digest differs/],
      [(s) => { writeFileSync(join(s.root, 'acme__widget-1', 'environment', 'Dockerfile'), 'FROM docker.io/swerebenchv2/other:v0.1.0\n'); s.pin.task_selection.tasks['acme__widget-1']!.source_digest = treeDigest(join(s.root, 'acme__widget-1')); }, /names image docker.io\/swerebenchv2\/other:v0.1.0/],
      [(s) => { writeFileSync(join(s.root, 'acme__widget-1', 'environment', 'Dockerfile'), 'FROM docker.io/swerebenchv2/acme__widget-1:v0.1.0\nFROM scratch\n'); s.pin.task_selection.tasks['acme__widget-1']!.source_digest = treeDigest(join(s.root, 'acme__widget-1')); }, /2 FROM lines/],
      [(s) => { s.pin.task_selection.tasks['acme__widget-1']!.image_digest = 'latest'; }, /not a sha256 digest/],
      [(s) => { s.pin.image_build = { ...s.pin.image_build, history_scrub: { ...s.pin.image_build.history_scrub, step: s.pin.image_build.history_scrub.step.replace('--aggressive', '') } }; }, /history_scrub.step does not match its step_sha256/],
      [(s) => { s.pin.image_build = { ...s.pin.image_build, python_prefetch: { ...s.pin.image_build.python_prefetch, step: s.pin.image_build.python_prefetch.step.replace('3.13.5', '3.13.6') } }; }, /python_prefetch.step does not match its step_sha256/],
      [(s) => { s.pin.image_build = { ...s.pin.image_build, python_prefetch: { ...s.pin.image_build.python_prefetch, tasks: ['acme__nope-3'] } }; }, /names a task that is not pinned/],
      [(s) => { writeFileSync(join(s.root, 'acme__widget-1', 'task.toml'), '[verifier]\ntimeout_sec = 1\n'); s.pin.task_selection.tasks['acme__widget-1']!.source_digest = treeDigest(join(s.root, 'acme__widget-1')); }, /0 \[verifier.env\] tables/],
      [(s) => { writeFileSync(join(s.root, 'acme__widget-1', 'task.toml'), '[verifier.env]\nUV_PYTHON_DOWNLOADS = "automatic"\n'); s.pin.task_selection.tasks['acme__widget-1']!.source_digest = treeDigest(join(s.root, 'acme__widget-1')); }, /already sets UV_PYTHON_DOWNLOADS/],
      [(s) => { writeFileSync(join(s.root, 'acme__widget-1', 'tests', 'config.json'), JSON.stringify({ base_commit: 'main' })); s.pin.task_selection.tasks['acme__widget-1']!.source_digest = treeDigest(join(s.root, 'acme__widget-1')); }, /base_commit is not a 40-digit commit sha/],
      [() => {}, /not pinned tasks/, ['acme__nope-3']],
      [(s) => rmSync(join(s.root, 'acme__gadget-2'), { recursive: true }), /is missing from/],
      [(s) => { s.pin.shared_order.order = [...s.pin.shared_order.order].reverse(); }, /not the order its seed gives/],
    ];
    for (const [edit, re, ids] of cases) {
      const s = fakeSource();
      edit(s);
      expect(() => materializeSwerebench({ src: s.dir, out: fresh('out'), pin: s.pin, ids })).toThrow(re);
    }
  });
  test('the history scrub leaves only the base commit history in a repository that leaks every way the rule names', () => {
    const d = fresh('git');
    const git = (cwd: string, ...a: string[]) => {
      const r = spawnSync('git', a, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
      if (r.status !== 0) throw new Error('git ' + a.join(' ') + ': ' + r.stderr);
      return r.stdout.trim();
    };
    const up = join(d, 'up');
    mkdirSync(up);
    git(up, 'init', '-q', '-b', 'main');
    writeFileSync(join(up, 'f'), 'a\n');
    git(up, 'add', 'f'); git(up, 'commit', '-qm', 'base');
    const baseSha = git(up, 'rev-parse', 'HEAD');
    writeFileSync(join(up, 'g'), 'the reference fix line\n');
    git(up, 'add', 'g'); git(up, 'commit', '-qm', 'fix');
    const fix = git(up, 'rev-parse', 'HEAD');
    git(up, 'tag', 'v2'); git(up, 'tag', '-a', 'v3', '-m', 'v3');
    git(d, 'clone', '-q', up, 'repo');
    const repo = join(d, 'repo');
    git(repo, 'checkout', '-q', '-b', 'work', baseSha);
    git(repo, 'reset', '-q', '--hard', fix); git(repo, 'reset', '-q', '--hard', baseSha);
    writeFileSync(join(repo, 'h'), 's\n');
    git(repo, 'add', 'h'); git(repo, 'stash', '-q');
    git(repo, 'fetch', '-q', 'origin'); git(repo, 'branch', 'keep', fix); git(repo, 'pack-refs', '--all');
    for (const f of ['ORIG_HEAD', 'FETCH_HEAD', 'packed-refs', 'logs']) expect(existsSync(join(repo, '.git', f))).toBe(true);
    expect(git(repo, 'rev-list', '--all', '--reflog', '--not', 'HEAD')).not.toBe('');
    const body = imageBuild(pin, JSON.stringify({ base_commit: baseSha }), 'x').split('\n').slice(1).join('\n').replace(/^RUN /, '');
    const r = spawnSync('sh', ['-c', body], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: d, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(baseSha);
    expect(git(repo, 'for-each-ref')).toBe('');
    expect(git(repo, 'remote')).toBe('');
    expect(git(repo, 'rev-list', '--all', '--reflog', '--not', 'HEAD')).toBe('');
    expect(git(repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n').sort()).toEqual(git(repo, 'rev-list', '--objects', 'HEAD').split('\n').map((l) => l.split(' ')[0]!).sort());
    expect(spawnSync('git', ['cat-file', '-e', fix], { cwd: repo }).status).not.toBe(0);
    for (const f of ['ORIG_HEAD', 'FETCH_HEAD', 'logs']) expect(existsSync(join(repo, '.git', f))).toBe(false);
    expect(readFileSync(join(repo, 'f'), 'utf8')).toBe('a\n');
    expect(existsSync(join(repo, 'g'))).toBe(false);
  });
  test('the Python prefetch installs the pinned CPython with the pinned uv and fails the build on another uv', () => {
    const d = fresh('uv');
    const bin = join(d, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'uv'), [
      '#!/bin/sh',
      'echo "$*" >> "$UV_LOG"',
      'case "$1 $2" in',
      '  "--version ") echo "uv $UV_STUB_VERSION (stub)" ;;',
      '  "python install") mkdir -p "$UV_PYTHON_INSTALL_DIR/cpython-$3-linux-x86_64-gnu" ;;',
      '  "python find") [ "$UV_PYTHON_DOWNLOADS" = never ] && ls -d "$UV_PYTHON_INSTALL_DIR"/cpython-* ;;',
      '  *) exit 9 ;;',
      'esac', ''].join('\n'), { mode: 0o755 });
    const step = pin.image_build.python_prefetch.step;
    const body = step.split('\n').slice(1).join('\n').replace(/^RUN /, '').replaceAll('/opt/uv-python', join(d, 'py'));
    const run = (version: string) => spawnSync('sh', ['-c', body], { cwd: d, encoding: 'utf8', env: { PATH: bin + ':/usr/bin:/bin', HOME: d, UV_LOG: join(d, 'log-' + version), UV_STUB_VERSION: version } });
    const ok = run('0.7.13');
    expect(ok.status).toBe(0);
    expect(ok.stdout.trim()).toBe(join(d, 'py', 'cpython-3.13.5-linux-x86_64-gnu'));
    expect(readFileSync(join(d, 'log-0.7.13'), 'utf8')).toBe('--version\npython install 3.13.5\npython find >=3.11\n');
    expect(run('0.9.0').status).not.toBe(0);
    expect(readFileSync(join(d, 'log-0.9.0'), 'utf8')).toBe('--version\n');
  });
  test('pinFrom keeps the rest of the FROM line', () => {
    const t = { source_digest: 'x', image: 'docker.io/swerebenchv2/a:v0.1.0', image_digest: DIGEST, image_compressed_bytes: 1, repo: 'a/a', language: 'go' };
    expect(pinFrom('FROM docker.io/swerebenchv2/a:v0.1.0 AS base\nRUN x\n', t, 'a')).toBe('FROM docker.io/swerebenchv2/a@' + DIGEST + ' AS base\nRUN x\n');
  });
  test('the CLI refuses a missing task with exit 2', () => {
    const r = spawnSync('bun', [join(HERE, 'materialize.ts'), 'swerebench', '--src', fresh('empty'), '--out', fresh('out'), '--ids', pin.shared_order.order[0]!], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin' } });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('is missing from');
  });
});

const prereg = (edit: (p: Record<string, any>) => void = () => {}) => {
  const p: Record<string, any> = {
    schema: 'frontier-harbor/1', run_id: 'swe-fixture', task_list: { file: PIN_FILE }, shared_order_seed: 'fable52-diagnosis-2026-11-14',
    cap_usd: 1000, reserve_usd: 50, concurrency: 4, harness_versions: { 'claude-code': '2.1.322' },
    cells: [
      { id: 'fable52-a', model: 'anthropic:claude-fable-5-2', harness: 'claude-code', attempts: 2, tasks: { from: 0, to: 111 }, stage: 'core', priority: 1 },
      { id: 'opus55-a', model: 'anthropic:claude-opus-5-5', harness: 'claude-code', attempts: 2, tasks: { from: 0, to: 111 }, stage: 'core', priority: 2 },
    ],
    shards: [{ name: 's1', cells: ['fable52-a'], lease_usd: 400 }, { name: 's2', cells: ['opus55-a'], lease_usd: 400 }],
  };
  edit(p);
  const f = join(fresh('prereg'), 'prereg.json');
  writeFileSync(f, JSON.stringify(p));
  return f;
};

describe('plan.ts with the SWE-rebench task list', () => {
  test('a preregistration whose task_list names the source pin plans its 111 tasks in the pin\'s shared order', () => {
    const plan = loadPlan(prereg());
    expect(plan.source).toMatchObject({ name: 'swe-rebench-07-2026', file: PIN_FILE });
    expect(plan.order).toEqual(pin.shared_order.order);
    expect(planTrials(plan)).toHaveLength(111 * 2 * 2);
    expect(planTrials(plan)[0]!.id).toBe('swe-fixture/fable52-a/' + pin.shared_order.order[0] + '/a1');
  });
  test('its jobs run in the source blocklist environment, with the harness pinned as for Terminal-Bench 2.1', () => {
    const jobs = shardJobs(loadPlan(prereg()), 's1', '/run', 'http://127.0.0.1:8791');
    expect(jobs.map((j) => j.config.job_name)).toEqual(['fable52-a__a1', 'fable52-a__a2']);
    const c = jobs[0]!.config as any;
    expect(c.environment).toEqual({ import_path: 'egress:SourceBlocklistDockerEnvironment', delete: true, kwargs: { task_source: 'swe-rebench-07-2026' } });
    expect(c.agents[0]).toMatchObject({ import_path: 'agents:FrontierClaudeCode', model_name: 'anthropic/claude-fable-5-2', kwargs: { version: '2.1.322' } });
    expect(c.tasks).toHaveLength(111);
    expect(c.retry).toEqual({ max_retries: 0 });
  });
  test('a Terminal-Bench 2.1 preregistration keeps the original environment and manifest pins', () => {
    const plan = loadPlan(join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json'));
    expect(plan.source.name).toBe(TB21_SOURCE);
    expect((shardJobs(plan, 's1', '/run', 'http://127.0.0.1:8791')[0]!.config as any).environment).toEqual({ import_path: 'egress:BlocklistDockerEnvironment', delete: true });
    expect(Object.keys(buildManifest(plan, null).pins)).toEqual(['harbor', 'harbor_wheel_sha256', 'terminal_bench_2_1', 'harnesses']);
    expect(buildManifest(loadPlan(prereg()), null).pins).toMatchObject({ task_source: 'swe-rebench-07-2026', task_source_pin: PIN_FILE });
    expect(buildManifest(loadPlan(prereg()), null).pins).not.toHaveProperty('terminal_bench_2_1');
  });
  test('refuses kept cells, a cell task_list from another source, a range past 111 and a changed pin file on the SWE-rebench source', () => {
    const cases: Array<[(p: any) => void, RegExp]> = [
      [(p) => { p.cells.push({ id: 'k', model: 'anthropic:claude-opus-5-5', harness: 'claude-code', attempts: 1, tasks: { from: 0, to: 2 }, stage: 'kept', priority: 3 }); p.kept_task_list = { file: 'scripts/frontier-harbor/pin.json' }; p.shards[1].cells.push('k'); }, /kept cells and kept_task_list are Terminal-Bench 2.1 only/],
      [(p) => { p.cells[0].task_list = { file: 'scripts/frontier-harbor/pin.json' }; }, /not from the swe-rebench-07-2026 source/],
      [(p) => { p.cells[0].tasks = { from: 0, to: 112 }; }, /0 <= from < to <= 111/],
      [(p) => { p.task_list.sha256 = '0'.repeat(64); }, /preregistered sha256/],
    ];
    for (const [edit, re] of cases) expect(() => loadPlan(prereg(edit))).toThrow(re);
    const tb = JSON.parse(readFileSync(join(ROOT, 'tests/fixtures/frontier-harbor/prereg.json'), 'utf8'));
    tb.cells[0].task_list = { file: PIN_FILE };
    const f = join(fresh('prereg'), 'prereg.json');
    writeFileSync(f, JSON.stringify(tb));
    expect(() => loadPlan(f)).toThrow(/not from the terminal-bench-2.1 source/);
  });
  test('refuses a Cursor cell, whose environment has only the Terminal-Bench 2.1 blocklist, on the SWE-rebench source', () => {
    const f = prereg((p) => { p.cells[1].harness = 'cursor'; p.cells[1].model = 'anthropic:claude-opus-5-6'; });
    expect(() => loadPlan(f)).toThrow(/cell opus55-a: cursor runs in egress:CursorBlocklistDockerEnvironment, which has only the Terminal-Bench 2.1 blocklist.*the task list is the swe-rebench-07-2026 source/);
  });
});

const py = (args: string[], cwd = HERE) => spawnSync('python3', args, { cwd, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmp } });

describe('the source blocklist for the egress sidecar', () => {
  test('egress_blocklist.py prints the source pin\'s list', () => {
    const r = py(['egress_blocklist.py', 'swe-rebench-07-2026']);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(pin.egress.blocklist.join('\n') + '\n');
  });
  test('render_sidecar copies egress-sidecar/ with only blocklist.txt changed, at a content-addressed path, the same on a second render', () => {
    const root = fresh('sidecar');
    const code = 'import json, sys; from pathlib import Path; from egress_blocklist import render_sidecar; a = render_sidecar("swe-rebench-07-2026", Path(sys.argv[1])); b = render_sidecar("swe-rebench-07-2026", Path(sys.argv[1])); print(json.dumps([str(a[0]), a[1], str(b[0]), b[1]]))';
    const r = py(['-c', code, root]);
    expect(r.status).toBe(0);
    const [dir, digest, dir2, digest2] = JSON.parse(r.stdout) as string[];
    expect([dir2, digest2]).toEqual([dir, digest]);
    expect(dir).toBe(join(root, 'swe-rebench-07-2026-' + digest!.slice(0, 12)));
    expect(readFileSync(join(dir!, 'blocklist.txt'), 'utf8')).toBe(pin.egress.blocklist.join('\n') + '\n');
    for (const f of ['Dockerfile', 'gost.yaml', 'entrypoint.sh', 'allowlist.txt', 'bin/network-policy']) expect(readFileSync(join(dir!, f))).toEqual(readFileSync(join(HERE, 'egress-sidecar', f)));
    expect(readFileSync(join(HERE, 'egress-sidecar/blocklist.txt'), 'utf8')).toBe(base.egress.blocklist.join('\n') + '\n');
  });
  test('refuses a source list that drops a pin.json host, a host with no reason, and an unknown source', () => {
    const edits: Array<[(p: any) => void, RegExp]> = [
      [(p) => { p.egress.blocklist = p.egress.blocklist.filter((h: string) => h !== 'api.openai.com'); }, /does not start with pin.json egress.blocklist/],
      [(p) => { p.egress.blocklist.push('example.org'); }, /gives no reason for example.org/],
      [(p) => { p.egress.blocklist.push('github.com'); }, /repeats a host/],
    ];
    for (const [edit, re] of edits) {
      const here = fresh('here');
      cpSync(join(HERE, 'egress_blocklist.py'), join(here, 'egress_blocklist.py'));
      cpSync(join(HERE, 'pin.json'), join(here, 'pin.json'));
      const p = JSON.parse(readFileSync(join(HERE, 'pin-swe-rebench-07-2026.json'), 'utf8'));
      edit(p);
      writeFileSync(join(here, 'pin-swe-rebench-07-2026.json'), JSON.stringify(p));
      const r = py(['egress_blocklist.py', 'swe-rebench-07-2026'], here);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(re);
      expect(r.stderr).toContain('HE-FRONTIER-004');
    }
    expect(py(['egress_blocklist.py', 'nope']).stderr).toMatch(/unknown task source/);
  });
  test('egress.py builds the source sidecar from that rendering', () => {
    const src = readFileSync(join(HERE, 'egress.py'), 'utf8');
    expect(src).toMatch(/class SourceBlocklistDockerEnvironment\(BlocklistDockerEnvironment\)/);
    expect(src).toMatch(/render_sidecar\(task_source\)/);
    expect(src).toMatch(/docker_build_context=self\._source_sidecar/);
    expect(existsSync(join(HERE, 'swe_rebench_fetch.py'))).toBe(true);
  });
});
