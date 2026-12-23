import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { BUILDERS, TEST_FILE, buildersNamed } from '../scripts/ci/select-tests.ts';
import { phasesOf, split } from '../scripts/ci/shard-tests.ts';

const ROOT = resolve(import.meta.dir, '..');
const CI = Bun.YAML.parse(readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8')) as {
  jobs: Record<string, { needs?: string | string[]; concurrency?: { group: string; 'cancel-in-progress': boolean }; strategy?: { matrix: { shard: unknown } }; outputs?: Record<string, string>; steps: { name?: string; id?: string; if?: string; run?: string; env?: Record<string, string> }[] }>;
};
const TEMP: string[] = [];
const temp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); TEMP.push(d); return d; };
afterAll(() => { for (const d of TEMP) rmSync(d, { recursive: true, force: true }); });
const step = (job: string, name: string) => CI.jobs[job]!.steps.find((s) => s.name === name)!;

/** Runs a workflow step's script with bash and the given environment; returns its exit status and $GITHUB_OUTPUT lines. */
function runStep(script: string, env: Record<string, string>, path = process.env.PATH ?? '') {
  const dir = temp('ci-step-');
  writeFileSync(join(dir, 'out'), '');
  const r = spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], { encoding: 'utf8', env: { PATH: path, HOME: dir, GITHUB_OUTPUT: join(dir, 'out'), ...env } });
  const out = Object.fromEntries(readFileSync(join(dir, 'out'), 'utf8').split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  return { status: r.status, out, log: r.stdout + r.stderr };
}

const tracked = spawnSync('git', ['-C', ROOT, 'ls-files', '-z', '--', 'tests'], { encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split('\0').filter((p) => TEST_FILE.test(p));
const phases = phasesOf(readFileSync(join(ROOT, 'scripts/run-tests.sh'), 'utf8'));
const timings = (JSON.parse(readFileSync(join(ROOT, 'tests/.timings.json'), 'utf8')) as { files: Record<string, number> }).files;
const needs = new Map(tracked.flatMap((f) => { const t = readFileSync(join(ROOT, f), 'utf8'); return t.includes('docker') ? [[f, buildersNamed(t)] as const] : []; }));

// Value: protects=the checks legs together run every test file of the suite, each non-builder file once, and a test whose
// docker cases need an image runs on a leg that builds that image first, so splitting the suite never drops a file or
// turns a docker case into a skip; fails_when=a file is left out or run twice, a docker test lands without its builders,
// the split differs between two legs on the same tree, or the script's phases drift from scripts/run-tests.sh;
// why_new=the checks legs (internal-task); seam=the real test inventory with tests/.timings.json; no_claim=GitHub's runtime.
describe('shard-tests split', () => {
  test('reads the phases scripts/run-tests.sh runs, with the builders select-tests.ts knows', () => {
    expect(phases.builders).toEqual([...BUILDERS]);
    expect(phases.proxy.length).toBeGreaterThan(0);
    expect(phases.serial.length).toBeGreaterThan(0);
  });
  for (const n of [1, 3, 5]) {
    test(n + ' shard(s): every file runs, each non-builder file once, each docker test beside its builders', () => {
      const shards = split(tracked, phases, needs, (f) => timings[f] ?? 1000, n, 4);
      expect(shards.length).toBe(n);
      expect(new Set(shards.flat())).toEqual(new Set(tracked));
      const twice = tracked.filter((f) => !BUILDERS.includes(f) && shards.filter((s) => s.includes(f)).length !== 1);
      expect(twice).toEqual([]);
      const stranded = shards.flatMap((s) => s.filter((f) => (needs.get(f) ?? []).some((b) => !s.includes(b))));
      expect(stranded).toEqual([]);
      expect(split([...tracked].reverse(), phases, needs, (f) => timings[f] ?? 1000, n, 4)).toEqual(shards);
    });
  }
  test('puts the heaviest file on a shard of its own with only the builders it needs, and builds an image only where it is needed', () => {
    const ph = { builders: ['tests/b1.test.ts', 'tests/b2.test.ts'], proxy: ['tests/p.test.ts'], serial: ['tests/s.test.ts'] };
    const files = ['tests/b1.test.ts', 'tests/b2.test.ts', 'tests/p.test.ts', 'tests/s.test.ts', 'tests/heavy.test.ts', 'tests/d.test.ts', 'tests/a.test.ts', 'tests/c.test.ts'];
    const w: Record<string, number> = { 'tests/b1.test.ts': 30, 'tests/b2.test.ts': 30, 'tests/heavy.test.ts': 300, 'tests/d.test.ts': 20, 'tests/p.test.ts': 40, 'tests/s.test.ts': 5, 'tests/a.test.ts': 10, 'tests/c.test.ts': 10 };
    const nd = new Map([['tests/heavy.test.ts', ['tests/b1.test.ts']], ['tests/d.test.ts', ['tests/b1.test.ts', 'tests/b2.test.ts']]]);
    const shards = split(files, ph, nd, (f) => w[f]!, 3, 4);
    expect(shards[0]).toEqual(['tests/b1.test.ts', 'tests/heavy.test.ts']);
    expect(shards.flat().filter((f) => f === 'tests/b1.test.ts').length).toBe(2);
    expect(shards.find((s) => s.includes('tests/d.test.ts'))).toEqual(expect.arrayContaining(['tests/b1.test.ts', 'tests/b2.test.ts']));
  });
});

// Value: protects=every leg writes the same split and proves it with one digest, and a list naming a file that is not a
// tracked test is refused, not silently dropped; fails_when=the CLI writes no shard file, prints no digest, or accepts an
// unknown file; why_new=the checks legs (internal-task); seam=the CLI on this checkout; no_claim=run-tests.sh itself.
test('shard-tests CLI writes one list per shard and a digest, and refuses an unknown file', () => {
  const dir = temp('shard-tests-');
  const run = (...args: string[]) => spawnSync('bun', [join(ROOT, 'scripts/ci/shard-tests.ts'), ...args], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
  writeFileSync(join(dir, 'only.txt'), 'tests/run-tests.test.ts\ntests/ci-tree-json.test.ts\n');
  const a = run('--shards', '2', '--workers', '4', '--out', join(dir, 'a'), '--only', join(dir, 'only.txt'));
  const b = run('--shards', '2', '--workers', '4', '--out', join(dir, 'b'), '--only', join(dir, 'only.txt'));
  expect(a.status).toBe(0);
  expect(a.stdout).toMatch(/^shards=2 files=2 digest=[0-9a-f]{64}\n$/);
  expect(b.stdout).toBe(a.stdout);
  expect([1, 2].flatMap((i) => readFileSync(join(dir, 'a', 'shard-' + i + '.txt'), 'utf8').split('\n').filter(Boolean)).sort()).toEqual(['tests/ci-tree-json.test.ts', 'tests/run-tests.test.ts']);
  writeFileSync(join(dir, 'bad.txt'), 'tests/no-such.test.ts\n');
  const bad = run('--shards', '2', '--workers', '4', '--out', join(dir, 'c'), '--only', join(dir, 'bad.txt'));
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain('not a tracked test file');
  expect(run('--shards', '0', '--workers', '4', '--out', join(dir, 'd')).status).toBe(2);
});

// Value: protects=a docker test that takes its image name from a module it imports still shares its shard with the builder
// of that image, so its docker cases run instead of skipping on a fresh runner; fails_when=the CLI reads only the test's own
// source (tests/review-bugs/wait-canary.test.ts names harness-eval/codex:dev only through DEFAULT_IMAGE in
// scripts/review-bugs/wait-canary.ts, and with 4 workers it landed on a shard without tests/codex-adapter.test.ts);
// why_new=the second-model review of #672; seam=the CLI on this checkout; no_claim=docker itself.
test('shard-tests CLI keeps a test whose image name comes from an imported module beside that image\'s builder', () => {
  const dir = temp('shard-tests-import-');
  for (const workers of ['2', '4', '8', '16']) {
    const r = spawnSync('bun', [join(ROOT, 'scripts/ci/shard-tests.ts'), '--shards', '4', '--workers', workers, '--out', join(dir, workers)], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: dir } });
    expect(r.status).toBe(0);
    const shard = [1, 2, 3, 4].map((i) => readFileSync(join(dir, workers, 'shard-' + i + '.txt'), 'utf8').split('\n')).find((s) => s.includes('tests/review-bugs/wait-canary.test.ts'))!;
    expect({ workers, builder: shard.includes('tests/codex-adapter.test.ts') }).toEqual({ workers, builder: true });
  }
});

// Value: protects=the aggregate jobs read one output per leg for exactly the legs the matrix starts, so a leg added to a
// matrix without its outputs fails the aggregate instead of going unread; fails_when=the matrix, its outputs and the
// aggregates' lists disagree; why_new=the checks and public-export legs (internal-task); seam=the workflow's YAML.
// Value: protects=the checks job passes, and writes the tested tree record, only when every leg succeeded and reported the
// same mode from the same split, so gstack's CI carry never counts a run where a leg failed, went missing or split a
// different list; fails_when=a failed leg, a missing leg, mixed modes, an empty digest or a docs leg beside a full one
// passes, or mode is "full" for anything but four full legs; why_new=the checks legs (internal-task, review of #672);
// seam=the step's script run with bash; no_claim=GitHub's needs outputs.
test('the checks job passes only when every leg succeeded with the same mode and split', () => {
  const s = step('checks', 'Every shard passed and ran the same split').run!;
  const r = (o: Record<string, string>, result = 'success') => runStep(s, { RESULT: result, OUTPUTS: JSON.stringify(o) });
  const four = (m: string) => ({ mode_1: m, mode_2: m, mode_3: m, mode_4: m });
  expect([r(four('full:d1')), r(four('selected:d2')), r(four('docs:'))].map((x) => [x.status, x.out.mode])).toEqual([[0, 'full'], [0, 'selected'], [0, 'docs']]);
  for (const [legs, result] of [
    [four('full:d1'), 'failure'],
    [four('full:d1'), 'cancelled'],
    [{ ...four('full:d1'), mode_2: 'selected:d1' }, 'success'],
    [{ ...four('full:d1'), mode_3: 'full:d9' }, 'success'],
    [{ mode_1: 'full:d1', mode_2: 'full:d1', mode_3: 'full:d1' }, 'success'],
    [four('full:'), 'success'],
    [four('selected:'), 'success'],
    [{ ...four('docs:'), mode_4: 'full:d1' }, 'success'],
    [{}, 'success'],
  ] as [Record<string, string>, string][]) {
    const x = r(legs, result);
    expect({ legs, result, status: x.status, mode: x.out.mode ?? 'none' }).toEqual({ legs, result, status: 1, mode: 'none' });
  }
});

test('every matrix leg has its outputs, and the checks job and ci-result read exactly those legs', () => {
  const legs = (CI.jobs['checks-shard']!.strategy!.matrix.shard as number[]);
  expect(legs).toEqual([1, 2, 3, 4]);
  expect(Object.keys(CI.jobs['checks-shard']!.outputs!).sort()).toEqual([...legs.map((i) => 'mode_' + i), ...legs.map((i) => 'part_' + i)].sort());
  expect(step('checks', 'Every shard passed and ran the same split').run).toContain('[' + legs.map((i) => '.mode_' + i).join(', ') + ']');
  expect(step('checks', 'Tested tree record (tree.json)').run).toContain('for i in ' + legs.join(' ') + '; do');
  expect(CI.jobs['public-export']!.strategy!.matrix.shard).toBe("${{ fromJSON(github.event_name == 'pull_request' && '[1, 2, 3, 4]' || '[1]') }}");
  expect(Object.keys(CI.jobs['public-export']!.outputs!)).toEqual(['mode_1', 'mode_2', 'mode_3', 'mode_4']);
  expect(step('ci-result', 'Fail when a job above failed or was cancelled').run).toContain('[.mode_1, .mode_2, .mode_3, .mode_4]');
});

// Value: protects=only a newer push to the same pull request cancels a run: a push to main and the merge lane's own main
// merge always finish, and a head that cannot be read is never cancelled; fails_when=main or a lane merge shares a pull
// request's group, a run whose head the pull request has already moved past joins it (a late plan job would cancel the
// newer run), such a run goes on testing the replaced commit, or stops on a stale read of the head, a long job skips the group, a matrix leg's group drops its shard (legs of one run would cancel each other),
// or a re-run attempt shares a group with the newest run or with another run's re-run; why_new=cancelling superseded runs (internal-task); seam=the plan step's script with a stub gh; no_claim=GitHub's
// concurrency engine.
describe('concurrency groups', () => {
  const ATTEMPT = "${{ github.run_attempt != '1' && format('-run-{0}-attempt-{1}', github.run_id, github.run_attempt) || '' }}";
  const plan = step('plan', 'Concurrency group').run!;
  const ghStub = (reply: string | null, live: string | null, order: string | null) => {
    const bin = temp('gh-stub-');
    const say = (v: string | null) => (v === null ? 'exit 1' : 'printf "%s\\n" ' + JSON.stringify(v));
    writeFileSync(join(bin, 'gh'), '#!/bin/sh\ncase "$*" in\n  *pulls/*) ' + say(live) + ' ;;\n  *compare/*) ' + say(order) + ' ;;\n  *) ' + say(reply) + ' ;;\nesac\n', { mode: 0o755 });
    return bin + ':' + (process.env.PATH ?? '');
  };
  const planned = (env: Record<string, string>, reply: string | null, live: string | null = 'a'.repeat(40), order: string | null = 'ahead') => runStep(plan, { REPO: 'garrytan/harness-evals', RUN_ID: '77', RUN_ATTEMPT: '1', PR: '12', HEAD_SHA: 'a'.repeat(40), ...env }, ghStub(reply, live, order));
  const group = (...args: Parameters<typeof planned>) => planned(...args).out.group;
  test('a pull request head shares its pull request\'s group; main, the lane\'s main merge and an unreadable head get their own', () => {
    expect(group({ EVENT: 'pull_request' }, '1 Fix the scorer')).toBe('ci-pr-12');
    expect(group({ EVENT: 'pull_request' }, '2 Merge branch main into fix')).toBe('ci-pr-12');
    expect(group({ EVENT: 'pull_request' }, '2 Bring in the latest main', 'b'.repeat(40))).toBe('ci-run-77');
    expect(group({ EVENT: 'pull_request' }, '2 Bring in the latest main [full tests]')).toBe('ci-run-77');
    expect(group({ EVENT: 'pull_request' }, null)).toBe('ci-run-77');
    expect(group({ EVENT: 'pull_request' }, '1 Fix the scorer', null)).toBe('ci-run-77');
    expect(group({ EVENT: 'push', PR: '', HEAD_SHA: '' }, '1 anything')).toBe('ci-run-77');
  });
  test('a run whose commit a newer one replaced stops with a failure; a stale read, a rewritten branch, a failed read and a re-run go on in a group of their own', () => {
    const old = (order: string | null, env: Record<string, string> = {}) => { const r = planned({ EVENT: 'pull_request', ...env }, '1 Fix the scorer', 'b'.repeat(40), order); return [r.status, r.out.group ?? null]; };
    expect(old('ahead')).toEqual([1, null]);
    for (const order of ['behind', 'diverged', null]) expect(old(order)).toEqual([0, 'ci-run-77']);
    expect(old('ahead', { RUN_ATTEMPT: '2' })).toEqual([0, 'ci-run-77']);
  });
  test('every job that waits for plan uses its group, a leg\'s group names its shard, and the workflow has no other concurrency', () => {
    const planned = Object.entries(CI.jobs).filter(([, j]) => [j.needs ?? []].flat().includes('plan') && j.concurrency);
    expect(planned.map(([n]) => n).sort()).toEqual(['checks-shard', 'prereg', 'public-export', 'verify']);
    for (const [name, j] of planned) {
      expect(j.concurrency!.group.startsWith("${{ needs.plan.outputs.group || format('ci-run-{0}', github.run_id) }}-" + name)).toBe(true);
      expect(j.concurrency!['cancel-in-progress']).toBe(true);
      expect(j.concurrency!.group.endsWith(ATTEMPT)).toBe(true);
      if (j.strategy) expect(j.concurrency!.group.endsWith('-${{ matrix.shard }}' + ATTEMPT)).toBe(true);
    }
    expect('concurrency' in (CI as Record<string, unknown>)).toBe(false);
  });
  test('docker-e2e has no group, so an older run\'s docker job that starts later never cancels the newer run\'s', () => {
    expect(CI.jobs['docker-e2e']!.concurrency).toBeUndefined();
    expect(CI.jobs['docker-e2e']!.needs).toBe('changes');
  });
});

// Value: protects=a pull request that changes an export input (select-tests --profile export prints "all") still runs
// every export gate and the export tree's full suite, split over the public-export legs, and ci-result fails closed when
// the legs disagree; any other pull request still runs every gate on the first leg; fails_when=a leg skips the export or
// its gates in a full run, a gate step gains a condition that selection controls, [full tests] or the selection decide
// whether the gates run, or ci-result passes legs that read the change differently; why_new=internal-task stops the export
// job re-running the generic suite on pull requests that change no export input; seam=the workflow's step scripts run
// with bash; no_claim=the export gates themselves (tests/public-export*.test.ts).
describe('public-export legs', () => {
  const plan = step('public-export', 'Which export tree tests this leg runs').run!;
  const legs = (event: string, selected: string) => [1, 2, 3, 4].map((shard) => runStep(plan, { EVENT: event, SELECTED: selected, SHARD: String(shard) }).out);
  test('an export input changed: every leg exports, gates and runs its shard of the full suite', () => {
    expect(legs('pull_request', 'false')).toEqual([1, 2, 3, 4].map(() => ({ mode: 'split', run: 'true' })));
  });
  test('no export input changed: the first leg still exports and gates, the others stop', () => {
    expect(legs('pull_request', 'true')).toEqual([{ mode: 'selected', run: 'true' }, ...[2, 3, 4].map(() => ({ mode: 'selected', run: 'false' }))]);
  });
  test('a push runs the full suite on its one leg', () => {
    expect(runStep(plan, { EVENT: 'push', SELECTED: '', SHARD: '1' }).out).toEqual({ mode: 'full', run: 'true' });
  });
  test('the gates run on every leg that exports, whatever the selection says', () => {
    for (const name of ['Install (frozen lockfile)', 'Pinned export tools (checksum-verified)', 'Export tree (keyless; exit 1 is a gate verdict the next step reads)', 'Export gates', 'The export tree on top of the public history', 'Keyless install and typecheck on the export tree', 'Documentation links on the export tree']) {
      expect({ name, if: step('public-export', name).if }).toEqual({ name, if: "steps.plan.outputs.run == 'true'" });
    }
    expect(step('public-export', 'Export tree tests (shard of the full suite, pull request)').if).toBe("steps.plan.outputs.mode == 'split'");
    expect(step('public-export', 'Split the export tree tests into shards (pull request)').run).toContain('--root "$RUNNER_TEMP/public"');
  });
  test('every leg exports with the run\'s one cutover, and its split digest names the public main it exported onto', () => {
    expect((CI.jobs.plan as unknown as { permissions: Record<string, string> }).permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(CI.jobs.plan!.outputs!.cutover).toBe('${{ steps.cutover.outputs.cutover }}');
    const exp = step('public-export', 'Export tree (keyless; exit 1 is a gate verdict the next step reads)');
    expect(exp.env!.CUTOVER).toBe('${{ needs.plan.outputs.cutover }}');
    expect(exp.run).toContain('--cutover "${CUTOVER:-');
    const split = step('public-export', 'Split the export tree tests into shards (pull request)').run!;
    expect(split).toContain('public=$(git -C "$RUNNER_TEMP/public" rev-parse "main^")');
    expect(split).toContain('digest=$(sed -n \'s/.* digest=//p\' "$RUNNER_TEMP/split.txt")@$public');
    const check = step('ci-result', 'Fail when a job above failed or was cancelled').run!;
    const result = (legs: Record<string, string>) => runStep(check, { RESULTS: '["success"]', EXPORT: JSON.stringify(legs), EXPORT_RESULT: 'success', EVENT: 'pull_request' }).status;
    expect(result({ mode_1: 'split:abc@p1', mode_2: 'split:abc@p1', mode_3: 'split:abc@p1', mode_4: 'split:abc@p1' })).toBe(0);
    expect(result({ mode_1: 'split:abc@p1', mode_2: 'split:abc@p2', mode_3: 'split:abc@p1', mode_4: 'split:abc@p1' })).toBe(1);
  });
  test('plan pins public_main via authenticated gh api (no git ls-remote) and every public-export leg pins its clone to that exact commit', () => {
    const ciSource = readFileSync(join(ROOT, '.github/workflows/ci.yml'), 'utf8');
    // Every runnable line in ci.yml must be free of unauthenticated git ls-remote.
    const runnable = ciSource.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n');
    expect(runnable).not.toContain('git ls-remote');
    expect(CI.jobs.plan!.outputs!.public_main).toBe('${{ steps.public.outputs.public_main }}');
    const pubStep = step('plan', 'Public main commit');
    expect(pubStep.env!.GH_TOKEN).toBe('${{ github.token }}');
    expect(pubStep.run!).toContain('gh api repos/garrytan/g-harness-evals/git/ref/heads/main');
    const sha = 'c'.repeat(40);
    const ghStub = (reply: string) => {
      const bin = temp('gh-stub-');
      writeFileSync(join(bin, 'gh'), '#!/bin/sh\n' + reply + '\n', { mode: 0o755 });
      writeFileSync(join(bin, 'sleep'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      return bin + ':' + (process.env.PATH ?? '');
    };
    expect(runStep(pubStep.run!, { GH_TOKEN: 'stub' }, ghStub('printf "%s\n" ' + sha)).out.public_main).toBe(sha);
    expect(runStep(pubStep.run!, { GH_TOKEN: 'stub' }, ghStub('exit 1')).status).toBe(1);
    expect(runStep(pubStep.run!, { GH_TOKEN: 'stub' }, ghStub('true')).status).toBe(1);
    expect(runStep(pubStep.run!, { GH_TOKEN: 'stub' }, ghStub('printf "%s\n" \'{"message":"Not Found"}\'; exit 1')).status).toBe(1);
    expect(runStep(pubStep.run!, { GH_TOKEN: 'stub' }, ghStub('printf "%s\n" \'{"message":"Not Found"}\'')).status).toBe(1);

    const steps = CI.jobs['public-export']!.steps.map((s) => s.name);
    const pin = step('public-export', 'Wait for the public clone and pin it to the run\'s public main');
    expect(steps.indexOf(pin.name)).toBe(steps.indexOf('Export tree (keyless; exit 1 is a gate verdict the next step reads)') - 1);
    expect(pin.if).toBe("steps.plan.outputs.run == 'true'");
    expect(pin.env!.PUBLIC_MAIN).toBe('${{ needs.plan.outputs.public_main }}');
    const runner = temp('pin-');
    const git = (args: string[], extraEnv: Record<string, string> = {}) => spawnSync('git', ['-C', join(runner, 'public'), '-c', 'user.name=t', '-c', 'user.email=t@invalid', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: runner, ...extraEnv } }).stdout.trim();
    spawnSync('git', ['init', '-q', '-b', 'main', join(runner, 'public')]);
    git(['commit', '-q', '--allow-empty', '-m', 'one']);
    const first = git(['rev-parse', 'HEAD']);
    git(['commit', '-q', '--allow-empty', '-m', 'two, published mid-run']);
    const second = git(['rev-parse', 'HEAD']);
    writeFileSync(join(runner, 'public-clone.rc'), '0\n');
    writeFileSync(join(runner, 'public-clone.log'), '');
    const pinWith = (sha: string) => runStep(pin.run!, { RUNNER_TEMP: runner, PUBLIC_MAIN: sha }).status;
    // Empty or absent commit fails loudly; known commit resets main and origin/main to that exact commit.
    expect(pinWith('')).toBe(1);
    expect(pinWith('0'.repeat(40))).toBe(1);
    expect(git(['rev-parse', 'main'])).toBe(second);
    expect(pinWith(first)).toBe(0);
    expect(git(['rev-parse', 'main'])).toBe(first);
    expect(git(['rev-parse', 'refs/remotes/origin/main'])).toBe(first);
  });
  test('ci-result fails unless every leg ran the same mode from the same split', () => {
    const check = step('ci-result', 'Fail when a job above failed or was cancelled').run!;
    const result = (legs: Record<string, string>, extra: Record<string, string> = {}) => runStep(check, { RESULTS: '["success"]', EXPORT: JSON.stringify(legs), EXPORT_RESULT: 'success', EVENT: 'pull_request', ...extra }).status;
    expect(result({ mode_1: 'split:abc', mode_2: 'split:abc', mode_3: 'split:abc', mode_4: 'split:abc' })).toBe(0);
    expect(result({ mode_1: 'selected:', mode_2: 'selected:', mode_3: 'selected:', mode_4: 'selected:' })).toBe(0);
    expect(result({ mode_1: 'selected:', mode_2: 'split:abc', mode_3: 'split:abc', mode_4: 'split:abc' })).toBe(1);
    expect(result({ mode_1: 'split:abc', mode_2: 'split:abd', mode_3: 'split:abc', mode_4: 'split:abc' })).toBe(1);
    expect(result({ mode_1: 'split:abc', mode_2: 'split:abc', mode_3: 'split:abc' })).toBe(1);
    expect(result({ mode_1: 'split:', mode_2: 'split:', mode_3: 'split:', mode_4: 'split:' })).toBe(1);
    expect(result({ mode_1: 'full:' }, { EVENT: 'push' })).toBe(0);
    expect(result({}, { RESULTS: '["success","failure"]' })).toBe(1);
  });
});
