// scripts/canary/run.sh and receipts.sh end to end, keyless: a throwaway clean checkout holding the canary core and stub
// suite scripts (tests/fixtures/canary-core/stub-*.sh) that emit contract-shaped t0.json and trials.jsonl, a local bare
// repository as the receipts remote, and the recorded refs of 2026-11-09 for releases. Every process runs under env -i with an
// allowlist.
//
// Value: protects=the orchestrator's order (lock, releases, state, T0, T1, T2, T3), its exit codes (0 OK/WATCH/REGRESSION,
// 10 BROKEN, 30 INCOMPLETE), the alert block, the history lines, the receipts branch and the reason a failed receipts push
// gives in the alert; fails_when=a failure path exits silently, a stub crash is not INCOMPLETE, a planted regression does
// not reach T3, the rig check is skipped, or a failed push shows a blank or colour-coded reason ("()" on
// baseline-2026-11-13-a3) instead of the last line that says what went wrong;
// seam=stub suites and a bare remote; no_claim=the real rigs (scripts/canary/gstack and gbrain have their own tests).
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const FIX = join(ROOT, 'tests/fixtures/canary-core');
const tmp = mkdtempSync(join(tmpdir(), 'canary-core-run-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const PREREG = 'docs/benchmarks/2026-11-09-regression-canary/prereg-canary.json';
const SHA = { gs196: '6666b7296766f8e0c9f3cc44b70fd1eff6ad2e92', gs197: 'e75a69c9e15164d090e080fa001dc515495ec350', gb593: '27f8b9d6287c2ba635532c7d3bc015c50e1d769b', gb613: '98dda48fb9fd339609d6d4eef009811280ff648d' };

function sh(cmd: string[], cwd: string, env: Record<string, string>) {
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(cmd.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
}

/** A clean checkout: commit A holds the rig; main (commit B) names A as canary_rig; HEAD is A, detached. */
const BASELINE_LEDGER = 'leases/' + JSON.parse(readFileSync(join(ROOT, PREREG), 'utf8')).leases.baseline_ledger + '.sqlite';

function rig(opts: { headIsRig?: boolean; prereg?: (p: any) => void; models?: 'as preregistered' } = {}) {
  const base = mkdtempSync(join(tmp, 'case-'));
  const home = join(base, 'home'), repo = join(base, 'repo'), remote = join(base, 'receipts.git');
  mkdirSync(home);
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = canary fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n');
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home };
  mkdirSync(repo);
  for (const p of ['runner', 'scripts/publish-audit.ts', 'docs/benchmarks/2026-11-09-regression-canary', 'tests/fixtures/canary-core']) cpSync(join(ROOT, p), join(repo, p), { recursive: true });
  mkdirSync(join(repo, 'scripts/canary'), { recursive: true });
  for (const f of ['run.sh', 'receipts.sh', 'receipts.ts', 'decide.ts', 'alert.ts', 'releases.ts', 'lease.ts']) copyFileSync(join(ROOT, 'scripts/canary', f), join(repo, 'scripts/canary', f));
  for (const s of ['gstack', 'gbrain']) {
    mkdirSync(join(repo, 'scripts/canary', s));
    copyFileSync(join(FIX, 'stub-t0.sh'), join(repo, 'scripts/canary', s, 't0.sh'));
    copyFileSync(join(FIX, 'stub-run-tier.sh'), join(repo, 'scripts/canary', s, 'run-tier.sh'));
  }
  const p = JSON.parse(readFileSync(join(repo, PREREG), 'utf8'));
  // The runner is tested on every model it supports, whichever ones the preregistration names today.
  if (!opts.models) for (const [s, t2] of [['gstack', ['opus', 'sol']], ['gbrain', ['opus', 'sol', 'particle']]] as const) Object.assign(p.suites[s].models, { T1: ['opus', 'sol'], T2: t2 });
  opts.prereg?.(p);
  writeFileSync(join(repo, PREREG), JSON.stringify(p, null, 2) + '\n');
  const g = (...a: string[]) => sh(['git', ...a], repo, env);
  g('init', '-q'); g('add', '-A'); g('commit', '-q', '-m', 'rig');
  const a = g('rev-parse', 'HEAD');
  const prereg = JSON.parse(readFileSync(join(repo, PREREG), 'utf8'));
  prereg.canary_rig = a;
  writeFileSync(join(repo, PREREG), JSON.stringify(prereg, null, 2) + '\n');
  g('commit', '-q', '-am', 'name the rig');
  if (opts.headIsRig !== false) g('checkout', '-q', '--detach', a);
  sh(['git', 'init', '-q', '--bare', remote], base, env);
  const runEnv = { ...env, CANARY_RECEIPTS_REMOTE: remote, CANARY_RELEASES_FIXTURE: join(repo, 'tests/fixtures/canary-core/refs-2026-11-09.json'), CANARY_WORK: join(base, 'work'), CANARY_PREGATE: '/nonexistent' };
  const run = (args: string[], extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [join(repo, 'scripts/canary/run.sh'), ...args], { cwd: repo, env: { ...runEnv, ...extra }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const history = () => sh(['git', '--git-dir', remote, 'show', 'canary-receipts:history.jsonl'], base, env).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const tree = () => sh(['git', '--git-dir', remote, 'ls-tree', '-r', '--name-only', 'canary-receipts'], base, env).split('\n');
  return { base, repo, remote, run, history, tree, env: runEnv };
}
type Rig = ReturnType<typeof rig>;
const common = ['--fake', '--local', '--prereg-ref', 'main'];
const baseline = (r: Rig, gstackNew = SHA.gs197) => r.run(['--baseline', ...common, '--run-id', 'base', '--now', '2026-11-09T09:00:00Z', '--drive-dir', join(r.base, 'drive'),
  '--gstack-prev', SHA.gs196, '--gstack-new', gstackNew, '--gbrain-prev', SHA.gb593, '--gbrain-new', SHA.gb613]);
const nightly = (r: Rig, id: string, now: string, extra: Record<string, string> = {}) => r.run([...common, '--run-id', id, '--now', now, '--drive-dir', join(r.base, 'drive')], extra);
const block = (out: string) => out.match(/CANARY_ALERT_BEGIN\n([\s\S]*?)CANARY_ALERT_END/)?.[1] ?? null;
const calls = (r: Rig, id: string) => readFileSync(join(r.base, 'work', id, 'out/calls.log'), 'utf8');
const leaseBlob = (r: Rig) => sh(['git', '--git-dir', r.remote, 'rev-parse', 'canary-receipts:leases/canary-2026-11.sqlite'], r.base, r.env);
/** The month lease's committed spend as the receipts branch holds it. */
function committedUsd(r: Rig) {
  const file = join(r.base, 'lease-check.sqlite');
  writeFileSync(file, spawnSync('git', ['--git-dir', r.remote, 'show', 'canary-receipts:leases/canary-2026-11.sqlite'], { env: r.env }).stdout);
  return JSON.parse(sh(['bun', join(r.repo, 'scripts/canary/lease.ts'), 'status', '--ledger', file], r.base, r.env)).committed_usd as number;
}
/** A stub ubi-runner.sh in the rig whose capacity answers come one per call from <answers> ("no" or "yes", the last repeating), counted in <base>/room.n. */
function roomStub(r: Rig, answers: string[]) {
  mkdirSync(join(r.repo, 'scripts/ubicloud'), { recursive: true });
  const f = join(r.base, 'room');
  writeFileSync(f, answers.join('\n') + '\n');
  rmSync(f + '.n', { force: true });
  writeFileSync(join(r.repo, 'scripts/ubicloud/ubi-runner.sh'), [
    '#!/usr/bin/env bash', '[ "$1" = capacity ] || exit 2', `f=${f}`,
    'n=$(( $(cat "$f.n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$f.n"',
    'a=$(sed -n "${n}p" "$f"); [ -n "$a" ] || a=$(tail -1 "$f")',
    'if [ "$a" = no ]; then echo "UBICLOUD_CAPACITY: room=no size=standard-16 need=16 used=504 max=512 free=8"; exit 3; fi',
    'if [ "$a" = unknown ]; then echo "UBICLOUD_CAPACITY: room=unknown size=standard-16"; exit 1; fi',
    'echo "UBICLOUD_CAPACITY: room=yes size=standard-16 location=eu-central-h1"', ''].join('\n'));
}
/** A nightly without --local, so run.sh asks for Ubicloud room before each VM step (the stub suites ignore --remote). */
const remoteNight = (r: Rig, id: string, now: string, extra: Record<string, string> = {}) =>
  r.run(['--fake', '--prereg-ref', 'main', '--run-id', id, '--now', now, '--drive-dir', join(r.base, 'drive')], { UBI_OWNER: 'internal-task', CANARY_ROOM_POLL_SECONDS: '0', ...extra });
/** Env that puts tests/fixtures/canary-core/stub-git.sh first on PATH as git, failing the named receipts step. */
function stubGit(r: Rig, fail: 'lease-read' | 'push') {
  const bin = join(r.base, 'stub-bin');
  mkdirSync(bin, { recursive: true });
  copyFileSync(join(FIX, 'stub-git.sh'), join(bin, 'git'));
  chmodSync(join(bin, 'git'), 0o755);
  return { PATH: `${bin}:${r.env.PATH}`, CANARY_STUB_GIT: Bun.which('git', { PATH: r.env.PATH })!, CANARY_STUB_GIT_FAIL: fail };
}

describe('run.sh end to end with stub suites', () => {
  test('baseline, then an OK move, then a quiet night, then the dead-man check', () => {
    const r = rig();
    const b = baseline(r);
    expect(b.err).not.toContain('stopped unexpectedly');
    expect(b.code).toBe(0);
    expect(r.history().map((h) => [h.product, h.status, h.tiers.join(','), h.mode])).toEqual([['gstack', 'OK', 'T0,T2', 'baseline'], ['gbrain', 'OK', 'T0,T2', 'baseline']]);
    expect(calls(r, 'base')).toBe('T2 opus,sol plain,prev,new 3\nT2 opus,sol,particle plain,prev,new 3\n');
    const n = nightly(r, 'night1', '2026-11-10T09:30:00Z');
    expect(n.err).not.toContain('stopped unexpectedly');
    expect(n.code).toBe(0);
    expect(block(n.out)).toBeNull();
    expect(n.out).toContain('Harness Evals canary: OK in gstack stable 1.98.0.0 (91009308), previous 1.97.0.0 (e75a69c9); tiers T0,T1');
    const h = r.history().at(-1);
    expect([h.product, h.status, h.tiers, h.new.version, h.lease_month]).toEqual(['gstack', 'OK', ['T0', 'T1'], '1.98.0.0', '2026-11']);
    expect(h.spend_usd).toBeCloseTo(4, 6);
    for (const f of ['verdict.json', 'alert.md', 'summary.md']) expect(existsSync(join(r.base, 'drive/canary/runs/night1', f))).toBe(true);
    expect(r.tree()).toEqual(expect.arrayContaining(['leases/canary-2026-11.sqlite', BASELINE_LEDGER, 'runs/night1/gstack/verdict.json', 'runs/night1/gstack/T1/trials.jsonl']));
    expect(r.tree()).not.toContain('lock.json');
    const q = nightly(r, 'night2', '2026-11-11T09:30:00Z');
    expect(q.code).toBe(0);
    expect(q.out.trim()).toBe('Harness Evals canary: OK, no stable move (gstack 1.98.0.0 at 91009308, gbrain 0.60.613.0 at 98dda48f)');
    expect(r.history().at(-1)).toMatchObject({ product: null, status: 'OK', run_id: 'night2' });
    expect(r.run(['dead-man', '--now', '2026-11-12T09:00:00Z']).code).toBe(0);
    const dead = r.run(['dead-man', '--now', '2026-11-13T10:00:00Z']);
    expect(dead.code).toBe(30);
    expect(block(dead.out)).toContain('no run has reported for 48.5 hours');
  }, 300_000);

  test('amendment 2: a re-baseline runs under the ledger leases.baseline_ledger names, and leaves the first baseline ledger alone', () => {
    expect(BASELINE_LEDGER).toBe('leases/canary-baseline-4.sqlite');
    const r = rig();
    expect(baseline(r).code).toBe(0);
    expect(r.tree()).toContain('leases/canary-baseline-4.sqlite');
    expect(r.tree()).not.toContain('leases/canary-baseline.sqlite');
    const d = rig({ prereg: (p) => { delete p.leases.baseline_ledger; } });
    expect(baseline(d).code).toBe(0);
    expect(d.tree()).toContain('leases/canary-baseline.sqlite');
  }, 300_000);
  test('a baseline rerun of one product opens the shared baseline lease at its full cap and counts its spend once', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const g = r.run(['--baseline', ...common, '--products', 'gbrain', '--run-id', 'base-gbrain', '--now', '2026-11-09T12:00:00Z', '--drive-dir', join(r.base, 'drive'),
      '--gstack-prev', SHA.gs196, '--gstack-new', SHA.gs197, '--gbrain-prev', SHA.gb593, '--gbrain-new', SHA.gb613]);
    expect(g.err).not.toContain('stopped unexpectedly');
    expect(g.code).toBe(0);
    expect(calls(r, 'base-gbrain')).toBe('T2 opus,sol,particle plain,prev,new 3\n');
    const h = r.history().at(-1);
    expect([h.product, h.status, h.mode, h.pending]).toEqual(['gbrain', 'OK', 'baseline', null]);
    const trials = readFileSync(join(r.base, 'work/base-gbrain/out/gbrain/T2/trials.jsonl'), 'utf8').trim().split('\n').length;
    expect(h.spend_usd).toBeCloseTo(trials * 0.25, 6);
  }, 300_000);

  test('amendments 16 and 18: on the preregistered model lists no paid tier runs Sol, the gstack T1 runs Opus and Astra, T0 still runs, and a night ends OK', () => {
    const r = rig({ models: 'as preregistered' });
    const b = baseline(r);
    expect(b.code).toBe(0);
    expect(calls(r, 'base')).toBe('T2 opus plain,prev,new 3\nT2 opus,astra,particle plain,prev,new 3\n');
    const n = nightly(r, 'no-sol', '2026-11-10T09:30:00Z');
    expect(n.code).toBe(0);
    expect(n.out).toContain('Harness Evals canary: OK in gstack stable 1.98.0.0 (91009308), previous 1.97.0.0 (e75a69c9); tiers T0,T1');
    expect(calls(r, 'no-sol')).toBe('T1 opus,astra prev,new 1\n');
    const v = JSON.parse(readFileSync(join(r.base, 'drive/canary/runs/no-sol/verdict.json'), 'utf8')).products.gstack;
    expect(Object.keys(v.models)).toEqual(['opus', 'astra']);
  }, 300_000);

  test('BROKEN at T0 exits 10 with the alert block and runs no paid tier', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const n = nightly(r, 'broken', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'broken', CANARY_STUB_SUITE: 'gstack' });
    expect(n.code).toBe(10);
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: BROKEN in gstack stable 1.98.0.0 (91009308), previous 1.97.0.0 (e75a69c9)\n');
    expect(alert).toContain('- Suggested owner: internal-task; what to check first: install: skills_installed on claude-code (new arm)');
    expect(existsSync(join(r.base, 'work/broken/out/calls.log'))).toBe(false);
    expect(r.history().at(-1)).toMatchObject({ product: 'gstack', status: 'BROKEN', tiers: ['T0'] });
  }, 300_000);

  test('a planted regression goes T1 -> T2 -> T3 and ends REGRESSION', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const n = nightly(r, 'regress', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'regress', CANARY_STUB_SUITE: 'gstack' });
    expect(n.err).not.toContain('stopped unexpectedly');
    expect(n.code).toBe(0);
    expect(calls(r, 'regress')).toBe('T1 opus,sol prev,new 1\nT2 opus,sol plain,prev,new 1\nT3 opus prev,new 2\n');
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: REGRESSION in gstack stable 1.98.0.0 (91009308), previous 1.97.0.0 (e75a69c9)\n');
    expect(alert).toContain('- What moved: Opus 5.6 in Claude Code: pass 29/29 -> 17/29 (12 tasks got worse, 0 got better; screen p 0.0002; confirm -41.4 points [');
    expect(alert).toContain('- Exposure: called in 58/58 -> 58/58; install route ./setup --host claude at 91009308');
    expect(alert).toContain('- Releases in range: 1.98.0.0; bisect: not run');
    const v = JSON.parse(readFileSync(join(r.base, 'drive/canary/runs/regress/verdict.json'), 'utf8'));
    expect([v.status, v.products.gstack.tiers_run]).toEqual(['REGRESSION', ['T0', 'T1', 'T2', 'T3']]);
    expect(r.history().at(-1)).toMatchObject({ product: 'gstack', status: 'REGRESSION', tiers: ['T0', 'T1', 'T2', 'T3'] });
  }, 300_000);

  test('two stable moves in range: a confirmed regression is bisected to the first bad release', () => {
    const r = rig();
    expect(baseline(r, SHA.gs196).code).toBe(0);
    const n = nightly(r, 'bisect', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'regress', CANARY_STUB_SUITE: 'gstack' });
    expect(n.err).not.toContain('stopped unexpectedly');
    expect(n.code).toBe(0);
    expect(calls(r, 'bisect')).toBe('T1 opus,sol prev,new 1\nT2 opus,sol plain,prev,new 1\nT3 opus prev,new 2\nT3 opus prev,new 2\n');
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: REGRESSION in gstack stable 1.98.0.0 (91009308), previous 1.96.0.0 (6666b729)\n');
    expect(alert).toContain('- Releases in range: 1.97.0.0, 1.98.0.0; bisect: 1.97.0.0');
  }, 300_000);

  test('a used-up monthly lease runs T0 and T1 only, says so, and runs the pending T2 when the lease renews', () => {
    const r = rig({ prereg: (p) => { p.leases.monthly.cap_usd = 300; p.leases.per_run_usd.T2.gstack = 90; } });
    expect(baseline(r).code).toBe(0);
    const n = nightly(r, 'dry', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'regress', CANARY_STUB_SUITE: 'gstack', CANARY_STUB_USD: '6' });
    expect(n.code).toBe(0);
    expect(calls(r, 'dry')).toBe('T1 opus,sol prev,new 1\n');
    expect(block(n.out)).toStartWith('Harness Evals canary: WATCH in gstack stable 1.98.0.0 (91009308)');
    const v = JSON.parse(readFileSync(join(r.base, 'drive/canary/runs/dry/verdict.json'), 'utf8')).products.gstack;
    expect(v.notes).toContain('the canary-2026-11.sqlite lease is used up: T2 did not run (it runs when the lease renews)');
    expect(r.history().at(-1)).toMatchObject({ product: 'gstack', status: 'WATCH', pending: 'T2', lease_month: '2026-11' });
    expect(nightly(r, 'same-month', '2026-11-11T09:30:00Z').out.trim()).toStartWith('Harness Evals canary: OK, no stable move');
    const renewed = nightly(r, 'renewed', '2026-12-01T09:30:00Z');
    expect(renewed.code).toBe(0);
    expect(calls(r, 'renewed')).toContain('T2 opus,sol plain,prev,new 1\n');
    expect(r.history().filter((h) => h.run_id === 'renewed').map((h) => [h.product, h.status, h.tiers.join(',')])).toContainEqual(['gstack', 'OK', 'T0,T2']);
  }, 300_000);

  test('a stub crash is INCOMPLETE with a verdict, a history line, the alert and exit 30; the next night retries', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const n = nightly(r, 'crash', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'crash', CANARY_STUB_SUITE: 'gstack' });
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('Harness Evals canary: INCOMPLETE in gstack stable 1.98.0.0');
    expect(block(n.out)).toContain('what to check first: the T1 run log of the gstack rig');
    expect(r.history().at(-1)).toMatchObject({ product: 'gstack', status: 'INCOMPLETE' });
    const again = nightly(r, 'retry', '2026-11-11T09:30:00Z');
    expect(again.code).toBe(0);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'retry', product: 'gstack', status: 'OK' });
  }, 300_000);

  test('no Ubicloud room all night is INCOMPLETE as infrastructure, owned by internal-task, runs nothing, and the next night with room screens the release', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['no']);
    const n = remoteNight(r, 'full', '2026-11-10T09:30:00Z');
    expect(n.err).not.toContain('stopped unexpectedly');
    expect(n.code).toBe(30);
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: INCOMPLETE, infrastructure only, not a gstack result: stable 1.98.0.0 (91009308) was not screened against previous 1.97.0.0 (e75a69c9)\n'
      + '- Why: Ubicloud capacity: no room for the T0 VM (room=no size=standard-16 need=16 used=504 max=512 free=8) within the night\'s wait of up to 0 hours; this says nothing about the release\n');
    expect(alert.split('\n').filter((l) => l.startsWith('- Suggested owner:'))).toEqual(['- Suggested owner: internal-task; what to check first: Ubicloud usage (ubi-runner.sh usage), not gstack']);
    expect(existsSync(join(r.base, 'work/full/out/gstack/t0'))).toBe(false);
    expect(existsSync(join(r.base, 'work/full/out/calls.log'))).toBe(false);
    expect(JSON.parse(readFileSync(join(r.base, 'work/full/out/gstack/verdict.json'), 'utf8')).reasons.map((x: any) => x.rule)).toEqual(['ubicloud_capacity']);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'full', product: 'gstack', status: 'INCOMPLETE' });
    roomStub(r, ['yes']);
    const again = remoteNight(r, 'room', '2026-11-11T09:30:00Z');
    expect(again.code).toBe(0);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'room', product: 'gstack', status: 'OK', tiers: ['T0', 'T1'] });
  }, 300_000);

  test('a night that finds room within its wait goes on, and a T0 VM refused for quota anyway waits and tries again', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['no', 'no', 'yes']);
    const left = join(r.base, 'quota-left');
    writeFileSync(left, '1\n');
    const n = remoteNight(r, 'wait', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'quota-t0', CANARY_STUB_SUITE: 'gstack', CANARY_STUB_QUOTA_LEFT: left });
    expect(n.err).not.toContain('stopped unexpectedly');
    expect(n.code).toBe(0);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'wait', product: 'gstack', status: 'OK', tiers: ['T0', 'T1'] });
    const log = readFileSync(join(r.base, 'work/wait/out/run.log'), 'utf8');
    expect(log).toContain('room: gstack T0 waits for Ubicloud room (room=no size=standard-16 need=16 used=504 max=512 free=8)');
    expect(log).toContain('gstack T0: Ubicloud refused its VM for vCPU quota (try 1)');
    expect(existsSync(join(r.base, 'work/wait/out/gstack/t0-quota-1/remote.log'))).toBe(true);
    expect(readFileSync(join(r.base, 'room.n'), 'utf8').trim()).toBe('5');
  }, 300_000);

  test('the wait is a budget of time spent waiting, so a tier that finds no room after T0 ran still gets its wait', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0.001; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['yes', 'no', 'no', 'yes']);
    const n = remoteNight(r, 'budget', '2026-11-10T09:30:00Z', { CANARY_ROOM_POLL_SECONDS: '1' });
    expect(n.code).toBe(0);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'budget', product: 'gstack', status: 'OK', tiers: ['T0', 'T1'] });
    expect(readFileSync(join(r.base, 'work/budget/out/run.log'), 'utf8').split('\n').filter((l) => l.includes('room: gstack T1 waits for Ubicloud room')).length).toBe(2);
  }, 300_000);

  test('a tier whose results were lost is not called a quota refusal because a transcript printed the quota words', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['yes']);
    const n = remoteNight(r, 'lost', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'lost-quota-text', CANARY_STUB_SUITE: 'gstack' });
    expect(n.code).toBe(30);
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: INCOMPLETE in gstack stable');
    expect(alert).not.toContain('infrastructure only');
    expect(JSON.parse(readFileSync(join(r.base, 'work/lost/out/gstack/verdict.json'), 'utf8')).reasons.map((x: any) => x.rule)).not.toContain('ubicloud_capacity');
  }, 300_000);

  test('a capacity probe that cannot tell lets the step try its VM, and the night goes on', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['unknown']);
    const n = remoteNight(r, 'unsure', '2026-11-10T09:30:00Z');
    expect(n.code).toBe(0);
    expect(r.history().at(-1)).toMatchObject({ run_id: 'unsure', product: 'gstack', status: 'OK', tiers: ['T0', 'T1'] });
    expect(readFileSync(join(r.base, 'work/unsure/out/run.log'), 'utf8')).toContain('room: the capacity probe could not tell (exit 1); gstack T0 tries its VM anyway');
  }, 300_000);

  test('a tier VM refused for quota is INCOMPLETE as infrastructure, not a release result', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['yes']);
    const n = remoteNight(r, 'tier', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'quota-t1', CANARY_STUB_SUITE: 'gstack' });
    expect(n.code).toBe(30);
    const alert = block(n.out)!;
    expect(alert).toStartWith('Harness Evals canary: INCOMPLETE, infrastructure only, not a gstack result:');
    expect(alert).toContain('- Why: Ubicloud capacity: no room for the T1 VM (its create was refused for vCPU quota)');
    expect(alert).toContain('- Suggested owner: internal-task;');
  }, 300_000);

  test('a tier that ran its trials and exits nonzero is decided as a release result even when a trial printed the quota words', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['yes']);
    const n = remoteNight(r, 'text', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'regress-quota-text', CANARY_STUB_SUITE: 'gstack' });
    const alert = block(n.out)!;
    expect(alert).not.toContain('infrastructure only');
    expect(alert).toStartWith('Harness Evals canary: INCOMPLETE in gstack stable 1.98.0.0 (91009308), previous 1.97.0.0 (e75a69c9)\n');
    expect(alert).toContain('- What moved: Opus 5.6 in Claude Code: pass 4/4 -> 0/4');
    expect(alert).toContain('- Suggested owner: internal-task;');
  }, 300_000);

  test('every product line in history.jsonl names the preregistration\'s series, and none does when it names none', () => {
    const r = rig(), old = rig({ prereg: (p) => { delete p.series; } });
    expect(baseline(r).code).toBe(0);
    expect(baseline(old).code).toBe(0);
    const series = JSON.parse(readFileSync(join(ROOT, PREREG), 'utf8')).series;
    expect(series).toBeString();
    expect(r.history().map((l) => l.series)).toEqual([series, series]);
    expect(old.history().some((l) => 'series' in l)).toBe(false);
  }, 60_000);

  test('a night that ends early for want of room still records what its earlier tiers spent in history.jsonl', () => {
    const r = rig({ prereg: (p) => { p.schedule.capacity_wait_hours = 0; } });
    expect(baseline(r).code).toBe(0);
    roomStub(r, ['yes', 'yes', 'no']);
    const n = remoteNight(r, 'spent', '2026-11-10T09:30:00Z', { CANARY_STUB_MODE: 'regress', CANARY_STUB_SUITE: 'gstack' });
    expect(n.code).toBe(30);
    const t1 = readFileSync(join(r.base, 'work/spent/out/gstack/T1/trials.jsonl'), 'utf8').trim().split('\n').reduce((s, l) => s + JSON.parse(l).usage.usd, 0);
    expect(t1).toBeGreaterThan(0);
    expect(r.history().find((x) => x.run_id === 'spent' && x.product === 'gstack')).toMatchObject({ status: 'INCOMPLETE', spend_usd: t1 });
  }, 300_000);

  test('no history is INCOMPLETE until a baseline runs, and a fresh lock held by another run refuses', () => {
    const r = rig();
    const n = nightly(r, 'first', '2026-11-10T09:30:00Z');
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('what to check first: run scripts/canary/run.sh --baseline first');
    expect(r.history().map((h) => [h.product, h.status])).toEqual([['gstack', 'INCOMPLETE'], ['gbrain', 'INCOMPLETE']]);
    spawnSync('bash', [join(r.repo, 'scripts/canary/receipts.sh'), 'lock', '--run-id', 'other', '--now', '2026-11-10T10:00:00Z'], { env: r.env });
    const locked = nightly(r, 'second', '2026-11-10T11:00:00Z');
    expect(locked.code).toBe(30);
    expect(block(locked.out)).toContain('what to check first: the run named in canary-receipts lock.json');
    expect(r.tree()).toContain('lock.json');
  }, 300_000);

  test('it refuses unless HEAD is the canary_rig commit, and says so as INCOMPLETE', () => {
    const r = rig({ headIsRig: false });
    const n = nightly(r, 'wrongrig', '2026-11-10T09:30:00Z');
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('run from a worktree pinned at canary_rig');
    expect(r.history().map((h) => h.status)).toEqual(['INCOMPLETE', 'INCOMPLETE']);
    expect(existsSync(join(r.base, 'work/wrongrig/out/gstack/T0'))).toBe(false);
  }, 120_000);
  test('receipts cat exits 1 only for a missing branch or file and 6 when the remote cannot be read, so a network failure never resets a lease', () => {
    const r = rig();
    const cat = (remote: string, path: string) => spawnSync('bash', [join(r.repo, 'scripts/canary/receipts.sh'), 'cat', '--remote', remote, '--path', path, '--out', join(r.base, 'cat.out')], { cwd: r.repo, env: r.env, encoding: 'utf8' }).status;
    expect(cat(r.remote, BASELINE_LEDGER)).toBe(1);
    expect(cat(join(r.base, 'no-such-remote.git'), BASELINE_LEDGER)).toBe(6);
    expect(baseline(r).code).toBe(0);
    expect(cat(r.remote, BASELINE_LEDGER)).toBe(0);
    expect(cat(r.remote, 'leases/canary-2030-01.sqlite')).toBe(1);
    expect(cat(join(r.base, 'no-such-remote.git'), BASELINE_LEDGER)).toBe(6);
  }, 120_000);

  test('a lease read cut off mid-file stops the run as INCOMPLETE, leaves no partial ledger and never resets the lease', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    expect(nightly(r, 'night1', '2026-11-10T09:30:00Z').code).toBe(0);
    const before = leaseBlob(r);
    const n = nightly(r, 'cut', '2026-11-11T09:30:00Z', stubGit(r, 'lease-read'));
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain("what to check first: the receipts remote and git access; a fresh ledger would reset the month's spend");
    expect(existsSync(join(r.base, 'work/cut/canary-2026-11.sqlite'))).toBe(false);
    expect(existsSync(join(r.base, 'work/cut/canary-2026-11.sqlite.part'))).toBe(false);
    expect(leaseBlob(r)).toBe(before);
    expect(r.tree()).not.toContain('lock.json');
    expect(r.history().filter((h) => h.run_id === 'cut').map((h) => h.status)).toEqual(['INCOMPLETE', 'INCOMPLETE']);
  }, 300_000);

  test('a refused publish still pushes the lease alone and unlocks, so the spend counts and the next run repeats the night', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    writeFileSync(join(r.base, 'pregate-refuses'), '#!/bin/sh\necho "stub pregate: refused" >&2\nexit 1\n', { mode: 0o755 });
    const n = nightly(r, 'refused', '2026-11-10T09:30:00Z', { CANARY_PREGATE: join(r.base, 'pregate-refuses') });
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('- Receipts push failed (receipts: gstack-pregate sealed refused the push)');
    expect(block(n.out)).not.toContain('keeps its lock');
    expect(r.tree()).toContain('leases/canary-2026-11.sqlite');
    expect(r.tree()).not.toContain('lock.json');
    expect(r.tree().some((p) => p.startsWith('runs/refused/'))).toBe(false);
    expect(r.history().some((h) => h.run_id === 'refused')).toBe(false);
    expect(committedUsd(r)).toBeCloseTo(4, 6);
    const again = nightly(r, 'again', '2026-11-10T11:00:00Z');
    expect(again.code).toBe(0);
    expect(calls(r, 'again')).toBe('T1 opus,sol prev,new 1\n');
    expect(committedUsd(r)).toBeCloseTo(8, 6);
  }, 300_000);

  test('a failed receipts push names its reason in the alert: the last non-blank line of the publish log, colour codes stripped', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const dir = join(r.repo, 'scripts/canary');
    copyFileSync(join(dir, 'receipts.sh'), join(dir, 'receipts-real.sh'));
    writeFileSync(join(dir, 'receipts.sh'), '#!/usr/bin/env bash\nif [ "$1" = publish ]; then printf \'\\033[31mreceipts: stub publish refused\\033[0m\\n\\n  \\n\' >&2; exit 4; fi\nexec bash "$(dirname "$0")/receipts-real.sh" "$@"\n');
    const n = nightly(r, 'blank', '2026-11-10T09:30:00Z');
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('- Receipts push failed (receipts: stub publish refused); the next run repeats this one. Check first: the canary-receipts remote\n');
    expect(r.tree()).toContain('leases/canary-2026-11.sqlite');
    expect(r.tree()).not.toContain('lock.json');
  }, 300_000);

  test('a run dir that cannot be staged for publishing says so and points at disk space; the lease still lands and the lock goes', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const bin = join(r.base, 'stub-cp-bin');
    mkdirSync(bin, { recursive: true });
    copyFileSync(join(FIX, 'stub-cp.sh'), join(bin, 'cp'));
    chmodSync(join(bin, 'cp'), 0o755);
    const n = nightly(r, 'full', '2026-11-10T09:30:00Z', { PATH: `${bin}:${r.env.PATH}`, STUB_CP_DIR: r.base, STUB_REAL_CP: Bun.which('cp', { PATH: r.env.PATH })!, STUB_CP_MODE: 'nospace' });
    expect(n.code).toBe(30);
    expect(block(n.out)).toMatch(/- Receipts push failed \(receipts: could not stage the run dir for publishing: cp: error writing '.*verdict\.json': No space left on device; check free disk space under \S+\); the next run repeats this one\. Check first: free disk space on this machine\n/);
    expect(r.tree()).toContain('leases/canary-2026-11.sqlite');
    expect(r.tree()).not.toContain('lock.json');
    expect(r.tree().some((p) => p.startsWith('runs/full/'))).toBe(false);
  }, 300_000);

  test('when the lease cannot be pushed either, the run keeps its lock, and a later run stops on the stale lock with no tier until it is reconciled', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const n = nightly(r, 'cutoff', '2026-11-10T09:30:00Z', stubGit(r, 'push'));
    expect(n.code).toBe(30);
    expect(block(n.out)).toContain('- The lease canary-2026-11.sqlite could not be pushed either, so this run keeps its lock');
    expect(r.tree()).toContain('lock.json');
    expect(r.tree()).not.toContain('leases/canary-2026-11.sqlite');
    const later = nightly(r, 'later', '2026-11-11T09:30:00Z');
    expect(later.code).toBe(30);
    expect(block(later.out)).toContain("what to check first: reconcile leases/ on canary-receipts against that run's ledger, then remove lock.json by hand");
    expect(existsSync(join(r.base, 'work/later/out/calls.log'))).toBe(false);
    expect(JSON.parse(sh(['git', '--git-dir', r.remote, 'show', 'canary-receipts:lock.json'], r.base, r.env)).run_id).toBe('cutoff');
    const receipts = (...a: string[]) => spawnSync('bash', [join(r.repo, 'scripts/canary/receipts.sh'), ...a], { cwd: r.repo, env: r.env, encoding: 'utf8' }).status;
    expect(receipts('put-lease', '--run-id', 'cutoff', '--ledger', join(r.base, 'work/cutoff/canary-2026-11.sqlite'), '--ledger-name', 'canary-2026-11.sqlite')).toBe(0);
    expect(receipts('unlock', '--run-id', 'cutoff')).toBe(0);
    expect(committedUsd(r)).toBeCloseTo(4, 6);
    const reconciled = nightly(r, 'reconciled', '2026-11-11T11:00:00Z');
    expect(reconciled.code).toBe(0);
    expect(calls(r, 'reconciled')).toBe('T1 opus,sol prev,new 1\n');
  }, 300_000);
});

describe('the discovery maintenance call at the end of a nightly run', () => {
  test('it gets the discovery folder on the drive and a scratch folder that is removed, and its failure changes neither the exit code nor the receipts; off, no drive or no lock skips it', () => {
    const r = rig();
    expect(baseline(r).code).toBe(0);
    const seen = join(r.base, 'maintain.calls');
    mkdirSync(join(r.repo, 'scripts/discovery'), { recursive: true });
    // A job that is killed leaves its scratch folder behind.
    writeFileSync(join(r.repo, 'scripts/discovery/maintain.ts'), `const fs = require('fs'), tmp = require('os').tmpdir(); fs.writeFileSync(tmp + '/left', ''); fs.appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), tmp }) + '\\n'); process.kill(process.pid, 'SIGKILL');\n`);
    const calls = () => (existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; tmp: string }) : []);
    const real = (id: string, now: string, extra: Record<string, string> = {}, drive = ['--drive-dir', join(r.base, 'drive')]) => r.run(['--local', '--prereg-ref', 'main', '--run-id', id, '--now', now, ...drive], extra);
    expect(nightly(r, 'move', '2026-11-10T09:00:00Z').code).toBe(0);
    const quiet = nightly(r, 'n0', '2026-11-10T21:00:00Z'), before = r.history().length;
    expect([quiet.code, calls()]).toEqual([0, []]);
    const n1 = real('n1', '2026-11-11T09:00:00Z');
    // What went wrong gets an alert of its own, after the canary's, in the output and in the drive copy.
    const alert = (why: string) => `Harness Evals discovery: the nightly export needs a person (the canary result stands)\n${why}\n- What to check first: discovery/nights/ on the project drive\n`;
    expect([n1.code, n1.out]).toEqual([quiet.code, `${quiet.out}CANARY_ALERT_BEGIN\n${alert('- The job stopped before it could say why (exit 137)')}CANARY_ALERT_END\n`]);
    expect(readFileSync(join(r.base, 'drive/canary/runs/n1/alert.md'), 'utf8')).toBe(quiet.out + alert('- The job stopped before it could say why (exit 137)'));
    expect(n1.err).toContain('discovery maintenance exited 137 (non-fatal');
    expect(calls()).toEqual([{ args: ['--shared', join(r.base, 'drive/discovery')], tmp: join(r.base, 'work/n1/discovery') }]);
    expect([existsSync(join(r.base, 'work/n1/discovery')), existsSync(join(r.base, 'work/n1/out/discovery.log'))]).toEqual([false, true]);
    expect(r.history().length).toBe(before + 1);
    expect(real('n2', '2026-11-12T09:00:00Z', { HARNESS_DISCOVERY: 'off' }).code).toBe(0);
    expect(real('n3', '2026-11-13T09:00:00Z', {}, []).code).toBe(0);
    expect(real('n4', '2026-11-14T09:00:00Z', { CANARY_RECEIPTS_REMOTE: join(r.base, 'missing.git') }).code).toBe(30);
    expect(calls()).toHaveLength(1);
    writeFileSync(join(r.repo, 'scripts/discovery/maintain.ts'), `console.error('discovery maintenance: one; no export was written\\ndiscovery maintenance: two; no export was written'); process.exitCode = 1;\n`);
    expect(real('n5', '2026-11-15T09:00:00Z')).toMatchObject({ code: 0, out: `${quiet.out}CANARY_ALERT_BEGIN\n${alert('- one; no export was written\n- two; no export was written')}CANARY_ALERT_END\n` });
    writeFileSync(join(r.repo, 'scripts/discovery/maintain.ts'), '');
    expect(real('n6', '2026-11-16T09:00:00Z')).toMatchObject({ code: 0, out: quiet.out });
  }, 120_000);

  test('two copies of a run that name different models: the job stops, the alert names both, nothing is exported, and the next night compares with the last good one', () => {
    const r = rig(), results = join(r.base, 'results'), shared = join(r.base, 'drive/discovery');
    expect(baseline(r).code).toBe(0);
    expect(nightly(r, 'move', '2026-11-10T09:00:00Z').code).toBe(0);
    const quiet = nightly(r, 'n0', '2026-11-10T21:00:00Z');
    // The real job, with results made up here in place of main and the pinned skill, which not every machine has.
    mkdirSync(join(r.repo, 'scripts/discovery'), { recursive: true });
    writeFileSync(join(r.repo, 'scripts/discovery/maintain.ts'), `import { cpSync } from 'node:fs';\nimport { SKILL_SHA256 } from ${JSON.stringify(join(ROOT, 'runner/discovery/contract.ts'))};\nimport { cli } from ${JSON.stringify(join(ROOT, 'scripts/discovery/maintain.ts'))};\nprocess.exitCode = cli(process.argv.slice(2), { skill: () => ({ sha256: SKILL_SHA256 }), unpack: (into) => { cpSync(${JSON.stringify(results)}, into + '/docs/benchmarks', { recursive: true }); return 'a commit'; } });\n`);
    const put = (dir: string, run_id: string, model: string) => {
      const trials = ['alpha', 'beta'].flatMap((cell) => [0, 1, 2, 3, 4, 5].map((t) => ({ id: `${run_id}/${cell}/t${t}/r1`, cell, task: `t${t}` })));
      mkdirSync(join(results, dir), { recursive: true });
      writeFileSync(join(results, dir, 'manifest.json'), JSON.stringify({ run_id, cells: ['alpha', 'beta'].map((id) => ({ id, harness: id, model })), trials }));
      writeFileSync(join(results, dir, 'trials.jsonl'), trials.map((t) => JSON.stringify({ trial_id: t.id, cell: t.cell, task: t.task, termination: 'completed', usage: { requests: t.cell === 'alpha' ? 12 : 4 } })).join('\n') + '\n');
    };
    const files = () => (existsSync(join(shared, 'exports')) ? (readdirSync(join(shared, 'exports'), { recursive: true }) as string[]).filter((f) => f.endsWith('.json')).sort() : []);
    const says = () => (JSON.parse(readFileSync(join(shared, 'exports', files().at(-1)!), 'utf8')) as { new_runs: { says: string } }).new_runs.says;
    const real = (id: string, day: number) => r.run(['--local', '--prereg-ref', 'main', '--run-id', id, '--now', `2026-11-${day}T09:00:00Z`, '--drive-dir', join(r.base, 'drive')]);
    put('first/results', 'first', 'model-a');
    writeFileSync(join(results, 'withdrawn-runs.json'), '[]');
    expect([real('n1', 11), files().length, says()]).toMatchObject([{ code: 0, out: quiet.out }, 1, expect.stringContaining('Baseline: ')]);
    const good = files(), since = (JSON.parse(readFileSync(join(shared, 'exports', good[0]!), 'utf8')) as { started_at: string }).started_at;
    put('second/results', 'second', 'model-a');
    put('first/results-corrected', 'first', 'model-b');
    const alert = 'Harness Evals discovery: the nightly export needs a person (the canary result stands)\n- run first has two copies that disagree, first/results and first/results-corrected: model model-a in the first, model-b in the second. Say which is right and delete the other from main; no export was written\n- What to check first: discovery/nights/ on the project drive\n';
    expect([real('n2', 12), files()]).toMatchObject([{ code: 0, out: `${quiet.out}CANARY_ALERT_BEGIN\n${alert}CANARY_ALERT_END\n` }, good]);
    expect(readFileSync(join(r.base, 'drive/canary/runs/n2/alert.md'), 'utf8')).toBe(quiet.out + alert);
    rmSync(join(results, 'first/results'), { recursive: true });
    expect([real('n3', 13), files().length, says()]).toMatchObject([{ code: 0, out: quiet.out }, 2, `1 run finished since ${since}.`]);
  }, 120_000);
});
