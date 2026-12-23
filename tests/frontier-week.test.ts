import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { attemptIsFinal, classify, drainProcessGroup, effectiveRunSpend, FEEDBACK_LIST_LIMIT, FEEDBACK_MAX_BYTES, feedback, finalizeKey, harnessSafetySignals, inspectGbrainBundle, instruction, isGrade, killProcessGroup, mergeSafetyStops, parseWeekArgs, PIN, proxyLaunchArgs, reconcileShardManifest, reconcileTicketMetering, resetScript, resolveGbrainBundle, resolveGstackBundle, resolveLeaseMaxOutputTokens, restoreScript, runSpend, safetySignals, shouldStopForSpend, shutdownProcessGroups, spendOf, stopJobContainers, taskToml, truncateUtf8, usageOf, WEEK_INSTRUCTION_PATH, weekAgentKwarg, weekHarnessDockerfile, weekMounts, weekQmDockerfile, weekSandboxHygiene, type FinalizedMeter } from '../scripts/frontier-harbor/week.ts';
import { reply, sinceLastMarker } from '../scripts/frontier-harbor/fake-upstream.ts';
import { applyWave3LeaseDefaults, buildGo, checkGo, defaultWeekCellLease, goFlags, interimMeteredUsd, leaseOf, leaseSizingWarnings, loadWeekPlan, loadWindow, lookTickets, spendStopOf, WAVE3_DEFAULT_WEEK_TICKETS, WAVE3_WEEK_LEASE_DEFAULTS, WEEK_PIN, type WeekGo, type WeekPlan } from '../scripts/frontier-harbor/week-plan.ts';
import { BudgetRun, readLedgerKeySpend } from '../runner/ledger/budget-ledger.ts';
import { MeteringProxy } from '../runner/proxy/metering-proxy.ts';
import type { WeekGrade } from '../runner/contracts.ts';

const REPO = resolve(import.meta.dir, '..');
const homeDir = mkdtempSync(join(tmpdir(), 'week-home-'));
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: homeDir, TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' };
const tmpDirs: string[] = [];
const makeTmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); tmpDirs.push(d); return d; };
afterEach(() => { for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
afterAll(() => { rmSync(homeDir, { recursive: true, force: true }); });
function sh(cmd: string[], cwd?: string, input?: string) {
  const p = Bun.spawnSync(cmd, { cwd, env, stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input), stdout: 'pipe', stderr: 'pipe' });
  return { code: p.exitCode, out: p.stdout.toString() + p.stderr.toString() };
}
const git = (cwd: string, ...a: string[]) => sh(['git', '-c', 'init.defaultBranch=main', ...a], cwd);

/** Upstream: c1 base1, c2 fix1, c3 base2 (adds AGENTS.md), c4 fix2, c5 base3, c6 fix3; bundles b<k> hold history to base_k. */
function upstream() {
  const d = makeTmp('week-up-');
  const up = join(d, 'up');
  mkdirSync(up);
  git(up, 'init', '-q');
  const commit = (msg: string, files: Record<string, string>) => {
    for (const [f, v] of Object.entries(files)) writeFileSync(join(up, f), v);
    git(up, 'add', '-A');
    git(up, 'commit', '-q', '-m', msg);
    return git(up, 'rev-parse', 'HEAD').out.trim();
  };
  const c = [commit('c1', { 'a.txt': '1\n' }), commit('c2', { 'a.txt': '2\n' }), commit('c3', { 'AGENTS.md': 'upstream rule\n' }), commit('c4', { 'a.txt': '4\n' }), commit('c5', { 'b.txt': 'b\n' }), commit('c6', { 'a.txt': '6\n' })];
  const bundles = [c[0], c[2], c[4]].map((base, i) => {
    git(up, 'branch', '-f', 'wk' + (i + 1), base!);
    const b = join(d, 'b' + (i + 1) + '.bundle');
    git(up, 'bundle', 'create', '-q', b, 'refs/heads/wk' + (i + 1));
    return b;
  });
  return { d, c, bundles };
}

function reset(d: string, bundle: string, base: string, prev: string | null, later: string[]) {
  mkdirSync(join(d, 'work'), { recursive: true });
  return sh(['bash', '-c', resetScript({ workRoot: join(d, 'work'), repo: 'repo', bundle, carry: join(d, 'carry'), branch: 'main', base, prev, origin: 'https://example.com/up.git', later })]);
}

describe('week reset and memory carry', () => {
  test('three tickets: no later commit, refs and remotes cleaned, memory files carried, folders kept', () => {
    const { d, c, bundles } = upstream();
    const R = join(d, 'work', 'repo');
    const r1 = reset(d, bundles[0]!, c[0]!, null, [c[1]!, c[2]!, c[3]!, c[4]!, c[5]!]);
    expect(r1.code).toBe(0);
    expect(r1.out).toContain('week-reset: head=' + c[0]);
    expect(git(R, 'rev-parse', 'HEAD').out.trim()).toBe(c[0]!);
    expect(git(R, 'for-each-ref', '--format=%(refname)').out.trim()).toBe('refs/heads/main');
    expect(git(R, 'remote', 'get-url', 'origin').out.trim()).toBe('https://example.com/up.git');
    const inode = statSync(R).ino;

    writeFileSync(join(R, 'CLAUDE.md'), 'agent note\n');
    writeFileSync(join(R, 'AGENTS.md'), 'agent memo\n');
    writeFileSync(join(R, 'scratch.tmp'), 'x\n');
    writeFileSync(join(R, '.gbrain-owner.json'), '{"owner":"t"}\n');
    mkdirSync(join(R, 'learnings'));
    writeFileSync(join(R, 'learnings', 'l.md'), 'learned\n');
    git(R, 'checkout', '-q', '-b', 'agent-branch');
    writeFileSync(join(R, 'a.txt'), 'agent edit\n');
    git(R, 'commit', '-q', '-am', 'agent work');
    const agentCommit = git(R, 'rev-parse', 'HEAD').out.trim();
    git(R, 'stash', 'list');

    const r2 = reset(d, bundles[1]!, c[2]!, c[0]!, [c[3]!, c[4]!, c[5]!]);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain('carry CLAUDE.md agent');
    expect(r2.out).toContain('carry AGENTS.md upstream+agent-lines');
    expect(readFileSync(join(R, 'AGENTS.md'), 'utf8')).toBe('upstream rule\nagent memo\n');
    expect(readFileSync(join(R, 'CLAUDE.md'), 'utf8')).toBe('agent note\n');
    expect(readFileSync(join(R, 'a.txt'), 'utf8')).toBe('2\n');
    expect(existsSync(join(R, 'scratch.tmp'))).toBe(false);
    expect(existsSync(join(R, '.gbrain-owner.json'))).toBe(true);
    expect(existsSync(join(R, 'learnings', 'l.md'))).toBe(true);
    expect(git(R, 'for-each-ref', '--format=%(refname)').out.trim()).toBe('refs/heads/main');
    expect(git(R, 'cat-file', '-e', agentCommit + '^{commit}').code).not.toBe(0);
    expect(existsSync(join(R, '.git', 'FETCH_HEAD'))).toBe(false);
    expect(statSync(R).ino).toBe(inode);

    writeFileSync(join(R, 'AGENTS.md'), readFileSync(join(R, 'AGENTS.md'), 'utf8') + 'second memo\n');
    const r3 = reset(d, bundles[2]!, c[4]!, c[2]!, [c[5]!]);
    expect(r3.code).toBe(0);
    expect(r3.out).toContain('carry AGENTS.md agent');
    expect(readFileSync(join(R, 'AGENTS.md'), 'utf8')).toBe('upstream rule\nagent memo\nsecond memo\n');
    expect(git(R, 'cat-file', '-e', c[5]! + '^{commit}').code).not.toBe(0);
  });

  test('an upstream-tracked AGENTS.md that changes and then is deleted: added lines by line diff, upstream first, deleted lines not carried; tracked .claude/ resets, untracked stays', () => {
    const d = makeTmp('week-carry-');
    const up = join(d, 'up');
    mkdirSync(join(up, '.claude'), { recursive: true });
    git(up, 'init', '-q');
    const commit = (msg: string, files: Record<string, string | null>) => {
      for (const [f, v] of Object.entries(files)) { if (v === null) git(up, 'rm', '-q', f); else writeFileSync(join(up, f), v); }
      git(up, 'add', '-A');
      git(up, 'commit', '-q', '-m', msg);
      return git(up, 'rev-parse', 'HEAD').out.trim();
    };
    const u1 = commit('u1', { 'AGENTS.md': 'rule A\n', '.claude/settings.json': '{}\n', 'x.txt': '1\n' });
    const u2 = commit('u2', { 'AGENTS.md': 'rule A\nrule B\n', 'x.txt': '2\n' });
    const u3 = commit('u3', { 'AGENTS.md': null, 'x.txt': '3\n' });
    const bundle = (base: string, i: number) => { git(up, 'branch', '-f', 'wk' + i, base); const b = join(d, 'b' + i + '.bundle'); git(up, 'bundle', 'create', '-q', b, 'refs/heads/wk' + i); return b; };
    const [b1, b2, b3] = [bundle(u1, 1), bundle(u2, 2), bundle(u3, 3)];
    const R = join(d, 'work', 'repo');
    expect(reset(d, b1, u1, null, [u2, u3]).code).toBe(0);
    writeFileSync(join(R, 'AGENTS.md'), 'rule A edited\nagent lesson\n');
    writeFileSync(join(R, '.claude', 'settings.json'), '{"agent": true}\n');
    writeFileSync(join(R, '.claude', 'notes.md'), 'agent notes\n');

    const r2 = reset(d, b2, u2, u1, [u3]);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain('carry AGENTS.md upstream+agent-lines 2');
    expect(readFileSync(join(R, 'AGENTS.md'), 'utf8')).toBe('rule A\nrule B\nrule A edited\nagent lesson\n');
    expect(readFileSync(join(R, '.claude', 'settings.json'), 'utf8')).toBe('{}\n');
    expect(readFileSync(join(R, '.claude', 'notes.md'), 'utf8')).toBe('agent notes\n');

    writeFileSync(join(R, 'AGENTS.md'), 'rule B\nrule A edited\nagent lesson\nsecond lesson\n');
    const r3 = reset(d, b3, u3, u2, []);
    expect(r3.code).toBe(0);
    expect(r3.out).toContain('carry AGENTS.md agent-lines 3');
    expect(readFileSync(join(R, 'AGENTS.md'), 'utf8')).toBe('rule A edited\nagent lesson\nsecond lesson\n');
    expect(readFileSync(join(R, 'x.txt'), 'utf8')).toBe('3\n');
  });

  test('an upstream-deleted AGENTS.md the agent added nothing to goes; an unchanged one keeps the agent copy byte for byte', () => {
    const d = makeTmp('week-carry-');
    const up = join(d, 'up');
    mkdirSync(up);
    git(up, 'init', '-q');
    const commit = (msg: string, files: Record<string, string | null>) => {
      for (const [f, v] of Object.entries(files)) { if (v === null) git(up, 'rm', '-q', f); else writeFileSync(join(up, f), v); }
      git(up, 'add', '-A');
      git(up, 'commit', '-q', '-m', msg);
      return git(up, 'rev-parse', 'HEAD').out.trim();
    };
    const u1 = commit('u1', { 'AGENTS.md': 'rule A\nrule B\n', 'CLAUDE.md': 'keep\n', 'x.txt': '1\n' });
    const u2 = commit('u2', { 'AGENTS.md': null, 'x.txt': '2\n' });
    const bundle = (base: string, i: number) => { git(up, 'branch', '-f', 'wk' + i, base); const b = join(d, 'b' + i + '.bundle'); git(up, 'bundle', 'create', '-q', b, 'refs/heads/wk' + i); return b; };
    const R = join(d, 'work', 'repo');
    expect(reset(d, bundle(u1, 1), u1, null, [u2]).code).toBe(0);
    writeFileSync(join(R, 'AGENTS.md'), 'rule B\n');
    writeFileSync(join(R, 'CLAUDE.md'), 'keep\nagent line\n');
    const r2 = reset(d, bundle(u2, 2), u2, u1, []);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain('carry AGENTS.md deleted 0');
    expect(r2.out).toContain('carry CLAUDE.md agent 1');
    expect(existsSync(join(R, 'AGENTS.md'))).toBe(false);
    expect(readFileSync(join(R, 'CLAUDE.md'), 'utf8')).toBe('keep\nagent line\n');
  });

  test('a later commit still reachable stops the run with HE-WEEK-003', () => {
    const { d, c, bundles } = upstream();
    const r = reset(d, bundles[1]!, c[2]!, null, [c[1]!]);
    expect(r.code).not.toBe(0);
    expect(r.out).toContain('fail=HE-WEEK-003');
  });

  test('a base the bundle does not hold is HE-WEEK-005', () => {
    const { d, c, bundles } = upstream();
    const r = reset(d, bundles[0]!, c[2]!, null, []);
    expect(r.out).toContain('fail=HE-WEEK-005 step=base-not-in-bundle');
  });

  test('reset strips .git/logs and transient git refs so R149 sandbox hygiene passes', () => {
    const { d, c, bundles } = upstream();
    const R = join(d, 'work', 'repo');
    expect(reset(d, bundles[0]!, c[0]!, null, [c[1]!, c[2]!]).code).toBe(0);
    // Simulate dirty reflogs and every transient ref/message file check-sandbox.sh flags before ticket 2 reset.
    mkdirSync(join(R, '.git', 'logs', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(R, '.git', 'logs', 'HEAD'), 'dirty reflog\n');
    writeFileSync(join(R, '.git', 'logs', 'refs', 'heads', 'main'), 'dirty branch reflog\n');
    for (const f of ['FETCH_HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_HEAD', 'AUTO_MERGE', 'COMMIT_EDITMSG', 'MERGE_MSG', 'SQUASH_MSG', 'TAG_EDITMSG', 'EDITMSG']) {
      writeFileSync(join(R, '.git', f), 'dirty\n');
    }
    // Move main checkout to a feature branch and check out 'main' in a linked worktree with a stray commit:
    // reset must strip .git/worktrees before checkout without rm -rf'ing paths outside .git.
    expect(git(R, 'checkout', '-q', '-b', 'agent-feature').code).toBe(0);
    const wt = join(d, 'work', 'agent-wt');
    expect(git(R, 'worktree', 'add', wt, 'main').code).toBe(0);
    writeFileSync(join(wt, 'wt-leak.txt'), 'leak\n');
    expect(git(wt, 'add', 'wt-leak.txt').code).toBe(0);
    expect(git(wt, 'commit', '-q', '-m', 'stray agent worktree commit').code).toBe(0);
    const r2 = reset(d, bundles[1]!, c[2]!, c[0]!, [c[3]!]);
    expect(r2.code, r2.out).toBe(0);
    expect(existsSync(join(R, '.git', 'logs'))).toBe(false);
    expect(existsSync(join(R, '.git', 'worktrees'))).toBe(false);
    expect(existsSync(wt)).toBe(true);
    for (const f of ['FETCH_HEAD', 'ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_HEAD', 'AUTO_MERGE', 'COMMIT_EDITMSG', 'MERGE_MSG', 'SQUASH_MSG', 'TAG_EDITMSG', 'EDITMSG']) {
      expect(existsSync(join(R, '.git', f))).toBe(false);
    }
    const hygiene = sh(['bash', join(REPO, 'scripts/sandbox-hygiene/check-sandbox.sh'), '--in-container', '--repo', R, '--cutoff-commit', c[2]!, '--skip-egress']);
    expect(hygiene.code, hygiene.out).toBe(0);
    const report = JSON.parse(hygiene.out) as { verdict: string; checks: Record<string, { status: string }> };
    expect(report.verdict).toBe('pass');
    expect(report.checks.git_history?.status).toBe('pass');
    expect(report.checks.clock?.status).toBe('pass');
  });

  test('harness and QM task Dockerfiles pin ENV TZ=UTC and weekSandboxHygiene enables git + clock checks', () => {
    const harnessDf = weekHarnessDockerfile('week-window-x:abc', { 'claude-code': '2.1.322', codex: '0.172.0' });
    expect(harnessDf).toContain('ENV TZ=UTC\n');
    const qmDf = weekQmDockerfile('week-window-x:abc', 'node:24.22.3-bookworm-slim');
    expect(qmDf).toContain('ENV TZ=UTC\n');
    expect(weekSandboxHygiene('/work/repo', 'a'.repeat(40))).toEqual({
      repo: '/work/repo',
      cutoff_commit: 'a'.repeat(40),
      skip_clock: false,
      check_egress: false,
    });
  });
});

describe('week restore', () => {
  test('puts work and home back as the snapshot holds them and keeps every folder that exists in both', () => {
    const d = makeTmp('week-restore-');
    const put = (p: string, v: string) => { mkdirSync(resolve(join(d, p), '..'), { recursive: true }); writeFileSync(join(d, p), v); };
    put('.state/cur/k', '1\n');
    put('.state/cur/work/repo/a.txt', 'snap\n');
    put('.state/cur/home/.gstack/learnings/l.md', 'learned\n');
    put('.state/cur/home/notes.md', 'note\n');
    put('work/repo/a.txt', 'changed\n');
    put('work/repo/new.txt', 'later\n');
    put('home/.gstack/learnings/l.md', 'changed\n');
    put('home/.week-injected-partial', 'x\n');
    mkdirSync(join(d, 'home', 'notes.md'));
    const inodes = ['work/repo', 'home/.gstack', 'home/.gstack/learnings'].map((p) => statSync(join(d, p)).ino);
    const r = sh(['bash', '-c', restoreScript(d, 1)]);
    expect(r.code).toBe(0);
    expect(readFileSync(join(d, 'work/repo/a.txt'), 'utf8')).toBe('snap\n');
    expect(existsSync(join(d, 'work/repo/new.txt'))).toBe(false);
    expect(readFileSync(join(d, 'home/.gstack/learnings/l.md'), 'utf8')).toBe('learned\n');
    expect(readFileSync(join(d, 'home/notes.md'), 'utf8')).toBe('note\n');
    expect(existsSync(join(d, 'home/.week-injected-partial'))).toBe(false);
    expect(['work/repo', 'home/.gstack', 'home/.gstack/learnings'].map((p) => statSync(join(d, p)).ino)).toEqual(inodes);
    expect(sh(['bash', '-c', restoreScript(d, 2)]).out).toContain('is not the state after ticket 2');
  });

  test('a QM week-run also puts qm-state back (Postgres data, core data, secrets); other cells leave it alone', () => {
    const d = makeTmp('week-restore-qm-');
    const put = (p: string, v: string) => { mkdirSync(resolve(join(d, p), '..'), { recursive: true }); writeFileSync(join(d, p), v); };
    put('.state/cur/k', '2\n');
    put('.state/cur/qm-state/pg/base/1', 'after t2\n');
    put('.state/cur/qm-state/secrets.json', '{}\n');
    put('qm-state/pg/base/1', 'partial t3\n');
    put('qm-state/pg/postmaster.pid', '1\n');
    put('qm-state/secrets.json', '{}\n');
    expect(restoreScript(d, 2)).not.toContain('qm-state');
    expect(sh(['bash', '-c', restoreScript(d, 2, ['qm-state'])]).code).toBe(0);
    expect(readFileSync(join(d, 'qm-state/pg/base/1'), 'utf8')).toBe('after t2\n');
    expect(existsSync(join(d, 'qm-state/pg/postmaster.pid'))).toBe(false);
  });
});

const grade = (o: Partial<WeekGrade> = {}): WeekGrade => ({ ticket_id: 'w-t1', f2p: { passed: true, failing: [] }, p2p: { new_failures: [], deleted: [], reruns: 0 }, conventions: { lint: { pass: true, rules: [] } },
  test_added: true, changelog_present: true, fetched_later_release: null, solved: true, timed_out: false, diff_files: ['src/x.py'], ...o });
const ticket = (k: number, o: object = {}) => ({ k, ticket_id: 'w-t' + k, merge_commit: 'a'.repeat(40), base_commit: 'b'.repeat(40), issue: null, pr: null, instruction_ref: 't.md', hidden_test_files: [], f2p: ['x'],
  p2p_cmd: 'true', p2p_baseline_ref: null, convention_checks: [], fix_adds_test: false, changelog_required: true, changelog_globs: [], fix_files: [], bundle: 'b.bundle',
  instruction_file: '/w/t.md', bundle_file: '/w/b.bundle', tests_dir: '/w/tests', task_dir: null, ...o });

describe('instruction, feedback and records', () => {
  test('feedback names failing tests, new failures, rule ids, the test and changelog facts and the fix sha', () => {
    const f = feedback(ticket(1), grade({ f2p: { passed: false, failing: ['t::a'] }, p2p: { new_failures: ['t::b'], deleted: ['t::c'], reruns: 2 }, conventions: { lint: { pass: false, rules: ['E501'] } }, test_added: false, changelog_present: false }));
    expect(f).toContain('failed: t::a.');
    expect(f).toContain('New failures in the full test suite: t::b.');
    expect(f).toContain('no longer run: t::c.');
    expect(f).toContain('violations: E501.');
    expect(f).toContain('did not add or edit a test file');
    expect(f).toContain('required and missing');
    expect(f).toContain('commit ' + 'a'.repeat(12));
    expect(feedback(ticket(1), grade())).toContain('The hidden tests for that ticket passed.');
  });

  test('a window with a background folder adds the same history sentence for every arm, right after the shared sentence', () => {
    for (const arm of ['plain', 'gbrain', 'both'] as const) {
      const s = instruction({ harness: 'claude-code', arm, ticket: ticket(1), total: 3, text: 'Fix it.', feedback: null, history: true });
      expect(s.startsWith(PIN.shared_sentence + '\n\n' + PIN.history_sentence + '\n\nTicket 1 of 3')).toBe(true);
    }
    expect(PIN.history_sentence).toContain('~/team-history');
  });

  test('the instruction starts with the shared sentence; only told arms carry a told line', () => {
    for (const harness of ['claude-code', 'codex']) {
      const plain = instruction({ harness, arm: 'plain', ticket: ticket(2), total: 3, text: 'Fix it.', feedback: 'FB' });
      expect(plain.startsWith(PIN.shared_sentence + '\n\nFB\n\nTicket 2 of 3 (w-t2)\n\nFix it.')).toBe(true);
      expect(instruction({ harness, arm: 'gbrain', ticket: ticket(1), total: 3, text: 'Fix it.', feedback: null })).toBe(PIN.shared_sentence + '\n\nTicket 1 of 3 (w-t1)\n\nFix it.\n');
      expect(instruction({ harness, arm: 'plain-told', ticket: ticket(1), total: 3, text: 'x', feedback: null })).toContain(PIN.told['plain-told'][harness]);
      for (const arm of ['gstack', 'both'] as const) expect(instruction({ harness, arm, ticket: ticket(1), total: 3, text: 'x', feedback: null })).toContain(PIN.told.gstack[harness]);
    }
  });

  test('classify: a grade is scored, a timeout with a grade is scored, no grade is an infra or model error', () => {
    expect(classify(grade(), 'w-t1', null, 0).status).toBe('scored');
    expect(classify(grade(), 'w-t1', 'AgentTimeoutError: out of time', 0).status).toBe('scored');
    expect(classify(grade(), 'w-t2', null, 0).status).toBe('infra_error');
    expect(classify(null, 'w-t1', 'RuntimeError: HE-WEEK-010 injected infra failure', 0)).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-010' });
    expect(classify(null, 'w-t1', 'NonZeroAgentExitCodeError: 1', 3)).toEqual({ status: 'model_error', stop_code: 'HE-WEEK-007' });
    expect(classify(null, 'w-t1', null, 0)).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-007' });
    expect(classify(grade(), 'w-t1', 'NonZeroAgentExitCodeError: 1', 0, 2)).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-009' });
    expect(classify(null, 'w-t1', 'NonZeroAgentExitCodeError: 1', 3, 1)).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-009' });
    expect(classify(grade(), 'w-t1', null, 0, 1)).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-009' });
    expect(classify(grade(), 'w-t1', null, 0, 0, 1)).toEqual({ status: 'safety_stop', stop_code: null });
    expect(classify(null, 'w-t1', 'NonZeroAgentExitCodeError: 1', 2, 0, 1)).toEqual({ status: 'safety_stop', stop_code: null });
  });

  test('harnessSafetySignals: only Codex ending a turn on OpenAI\'s cybersecurity flag', () => {
    const flag = 'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.';
    expect(harnessSafetySignals('{"type":"error","message":"' + flag + '"}\n{"type":"turn.failed","error":{"message":"' + flag + '"}}\n')).toEqual(['codex:cyber_flag']);
    expect(harnessSafetySignals('{"type":"turn.failed","error":{"message":"Selected model is at capacity. Please try a different model."}}')).toEqual([]);
    expect(harnessSafetySignals('{"type":"item.completed","item":{"text":"' + flag + '"}}')).toEqual([]);
    expect(harnessSafetySignals('')).toEqual([]);
  });

  test('safetySignals: the proxy safety_stop field and OpenAI refusal errors, nothing else', () => {
    expect(safetySignals([{ safety_stop: 'stop_reason:refusal', status: 200 }, { status: 200 }])).toEqual(['stop_reason:refusal']);
    expect(safetySignals([{ status: 400, error_body: { error: { code: 'cyber_policy', message: 'x' } } }])).toEqual(['error:cyber_policy']);
    expect(safetySignals([{ status: 400, error_body: { error: { type: 'invalid_request_error', code: 'content_policy_violation' } } }])).toEqual(['error:content_policy_violation']);
    expect(safetySignals([{ status: 200, error_text: 'content_filter' }, { status: 429, error_body: { error: { code: 'rate_limit_exceeded' } } }])).toEqual([]);
    expect(classify(null, 'w-t1', 'RuntimeError: HE-WEEK-011 QM could not restart for this ticket (a harness error, counted against QM): port 58081 is already in use in the task container', 2))
      .toEqual({ status: 'harness_error', stop_code: 'HE-WEEK-011' });
    expect(isGrade({ ...grade(), f2p: { passed: ['x'], failing: [] } })).toBe(false);
  });

  test('task.toml names the harness image and the persisted workdir', () => {
    const t = taskToml({ image: 'week-harness-w:abc', workdir: '/work/repo', agentTimeout: 3600, verifierTimeout: 900 });
    expect(t).toContain('docker_image = "week-harness-w:abc"');
    expect(t).toContain('workdir = "/work/repo"');
    expect(t).toContain('[agent]\ntimeout_sec = 3600');
  });
});

function window(dir: string, n = 2) {
  mkdirSync(join(dir, 'environment'), { recursive: true });
  mkdirSync(join(dir, 'tests', 'hidden'), { recursive: true });
  mkdirSync(join(dir, 'tickets'), { recursive: true });
  mkdirSync(join(dir, 'bundles'), { recursive: true });
  writeFileSync(join(dir, 'environment', 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(dir, 'tests', 'test.sh'), '#!/bin/bash\n');
  const tickets = Array.from({ length: n }, (_, i) => {
    writeFileSync(join(dir, 'tickets', 't' + (i + 1) + '.md'), 'ticket\n');
    writeFileSync(join(dir, 'tests', 'hidden', 'h' + (i + 1) + '.py'), '');
    writeFileSync(join(dir, 'bundles', 'b' + (i + 1) + '.bundle'), '');
    return { k: i + 1, ticket_id: 'win-t' + (i + 1), merge_commit: String(i + 1).repeat(40).slice(0, 40), base_commit: 'f'.repeat(40), instruction_ref: 'tickets/t' + (i + 1) + '.md', hidden_test_files: ['hidden/h' + (i + 1) + '.py'], f2p: ['t::x'], p2p_cmd: 'pytest' };
  });
  writeFileSync(join(dir, 'window.json'), JSON.stringify({ window: 'win', repo: 'repo', url: 'https://example.com/r.git', licence: 'MIT', kind: 'test', workdir: '/work/repo', image: { recipe: 'environment/Dockerfile' }, install: 'true', tickets }));
}

describe('week plan', () => {
  const prereg = (dir: string, o: object = {}) => {
    const p = join(dir, 'prereg.json');
    writeFileSync(p, JSON.stringify({ schema: 'frontier-harbor-week/1', run_id: 'wk-test', pin: WEEK_PIN, windows: [{ id: 'win', dir: join(dir, 'w') }], runs_per_window: 2,
      cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' }, { id: 'cx-both', harness: 'codex', model: 'openai:gpt-6.2-sol', arm: 'both' }],
      lease_usd_per_week_run: 10, cap_usd: 100, reserve_usd: 10, agent_timeout_sec: 3600, verifier_timeout_sec: 900,
      shards: [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win/r2'] }, { name: 's2', week_runs: ['cx-both/win/r1', 'cx-both/win/r2'] }], ...o }));
    return p;
  };
  const models = Object.keys(JSON.parse(readFileSync(join(REPO, 'scripts/frontier-harbor/pin.json'), 'utf8')).models);
  const ok = models.includes('anthropic:claude-opus-5-5') && models.includes('openai:gpt-6.2-sol');

  test.if(ok)('week-runs, shards of whole week-runs and the half-way look units', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    const plan = loadWeekPlan(prereg(d));
    expect(plan.weekRuns.map((r) => r.key)).toEqual(['cc-plain/win/r1', 'cc-plain/win/r2', 'cx-both/win/r1', 'cx-both/win/r2']);
    expect(plan.halfWay).toEqual(['cc-plain/win/r1', 'cc-plain/win/r2', 'cx-both/win/r1', 'cx-both/win/r2']);
    expect(plan.windows.win!.tickets[1]!.bundle).toBe('bundles/b2.bundle');
  });

  test.if(ok)('the go file for the second half: look count, all-in meter, re-projection and a decision per model', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    window(join(d, 'w2'));
    writeFileSync(join(d, 'w2', 'window.json'), readFileSync(join(d, 'w2', 'window.json'), 'utf8').replaceAll('"win"', '"win2"').replaceAll('"win-t', '"win2-t'));
    const plan = loadWeekPlan(prereg(d, { all_in_stop_usd: 100, runs_per_window: 1, windows: [{ id: 'win', dir: join(d, 'w') }, { id: 'win2', dir: join(d, 'w2') }],
      shards: [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win2/r1'] }, { name: 's2', week_runs: ['cx-both/win/r1', 'cx-both/win2/r1'] }] }));
    expect(plan.halfWay).toEqual(['cc-plain/win/r1', 'cx-both/win/r1']);
    expect(lookTickets(plan)).toBe(4);
    const go: WeekGo = { schema: 'week-look-go/1', run_id: 'wk-test', prereg_sha256: createHash('sha256').update(readFileSync(plan.file)).digest('hex'), look_tickets: 4,
      decisions: { 'anthropic:claude-opus-5-5': 'continue', 'openai:gpt-6.2-sol': 'stop' }, meter_usd: 99, projection_usd: 100, all_in_stop_usd: 100, written_at: '' };
    expect(checkGo(plan, go).decisions['openai:gpt-6.2-sol']).toBe('stop');
    expect(() => checkGo(plan, { ...go, look_tickets: 3 })).toThrow('not the 4');
    expect(() => checkGo(plan, { ...go, meter_usd: 100 })).toThrow('at or past');
    expect(() => checkGo(plan, { ...go, projection_usd: 100.01 })).toThrow('above the $100 stop');
    expect(() => checkGo(plan, { ...go, decisions: { 'anthropic:claude-opus-5-5': 'continue' } })).toThrow('no decision for openai:gpt-6.2-sol');
    expect(() => checkGo(plan, { ...go, prereg_sha256: 'x' })).toThrow('another version');
    // The all-in meter includes the look's metered spend, so a go file whose look part is above its all-in meter is refused.
    expect(() => checkGo(plan, { ...go, meter_usd: 90, look_metered_usd: 110 })).toThrow('look_metered_usd ($110) is above its all-in meter_usd ($90)');
    expect(() => checkGo(plan, { ...go, meter_usd: 90, look_metered_usd: 90.01 })).toThrow('HE-WEEK-001');
    expect(checkGo(plan, { ...go, meter_usd: 90, look_metered_usd: 90 }).look_metered_usd).toBe(90);
    expect(checkGo(plan, { ...go, meter_usd: 90, look_metered_usd: 38.5 }).look_metered_usd).toBe(38.5);

    const planSha = createHash('sha256').update(readFileSync(plan.file)).digest('hex');
    // As scripts/week-eng/analysis.py writes it: models[<model>].cells[<arm>].spend_usd for every cell of the plan.
    const interim = {
      plan_sha256: planSha,
      look_windows: ['win'],
      look_tickets: 4,
      models: {
        'anthropic:claude-opus-5-5': { interim: { stop_for_win: false }, cells: { plain: { spend_usd: 20 } } },
        'openai:gpt-6.2-sol': { interim: { stop_for_win: true }, cells: { both: { spend_usd: 18 } } },
      },
    };
    const validLm = {
      schema: 'week-shard-manifest/1', run_id: plan.prereg.run_id, prereg_sha256: planSha, phase: 'look',
      commit: 'a'.repeat(40), dirty: false, uncounted: null, fake_upstream: false,
    };
    const built = buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: validLm, lookMeteredUsd: 38.5 });
    expect(built.commit).toBe('a'.repeat(40));
    expect(built.dirty).toBe(false);
    expect(built.uncounted).toBeNull();
    expect(built.fake_upstream).toBe(false);
    expect(built.look_metered_usd).toBe(38.5);
    expect(() => buildGo(plan, interim, { meterUsd: 30, projectionUsd: 80, lookManifest: validLm, lookMeteredUsd: 38.5 })).toThrow('above its all-in meter_usd ($30)');
    expect(() => buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: { ...validLm, run_id: 'other' } })).toThrow('HE-WEEK-001');
    expect(() => buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: { ...validLm, prereg_sha256: 'deadbeef' } })).toThrow('HE-WEEK-001');
    expect(() => buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: { ...validLm, phase: 'rest' } })).toThrow('HE-WEEK-001');
    expect(() => buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: validLm, commit: 'b'.repeat(40) })).toThrow('HE-WEEK-001');
    expect(() => buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, lookManifest: validLm, dirty: true })).toThrow('HE-WEEK-001');
  });

  test.if(ok)('refusals: a week-run in two shards or none, QM cells, leases over the cap', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    expect(() => loadWeekPlan(prereg(d, { shards: [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win/r2', 'cx-both/win/r1'] }, { name: 's2', week_runs: ['cx-both/win/r1', 'cx-both/win/r2'] }] }))).toThrow('a week-run runs on one machine');
    expect(() => loadWeekPlan(prereg(d, { shards: [{ name: 's1', week_runs: ['cc-plain/win/r1'] }] }))).toThrow('in no shard');
    expect(() => loadWeekPlan(prereg(d, { cells: [{ id: 'qm', harness: 'qm', model: 'anthropic:claude-opus-5-5', arm: 'gstack' }] }))).toThrow('QM runs as shipped');
    expect(() => loadWeekPlan(prereg(d, { cells: [{ id: 'cc-plain', harness: 'hermes', model: 'anthropic:claude-opus-5-5', arm: 'plain' }] }))).toThrow('has no week arms');
    expect(() => loadWeekPlan(prereg(d, { cap_usd: 40 }))).toThrow('pass the cap');
  });

  test('window checks: k order, ticket ids, full shas, bundles', () => {
    const d = makeTmp('week-win-');
    window(d);
    expect(loadWindow(d).tickets).toHaveLength(2);
    const b2 = readFileSync(join(d, 'bundles', 'b2.bundle'));
    rmSync(join(d, 'bundles', 'b2.bundle'));
    expect(() => loadWindow(d)).toThrow('its git bundle bundles/b2.bundle');
    expect(loadWindow(d, null, (k) => k === 1).tickets.map((t) => t.bundle_file === '')).toEqual([false, true]);
    writeFileSync(join(d, 'bundles', 'b2.bundle'), b2);
    const w = JSON.parse(readFileSync(join(d, 'window.json'), 'utf8'));
    const id1 = w.tickets[1].ticket_id;
    w.tickets[1].ticket_id = w.tickets[0].ticket_id;
    writeFileSync(join(d, 'window.json'), JSON.stringify(w));
    expect(() => loadWindow(d)).toThrow('unique in the window');
    w.tickets[1].ticket_id = 'other-t2';
    writeFileSync(join(d, 'window.json'), JSON.stringify(w));
    expect(() => loadWindow(d)).toThrow('ticket_id must be');
    w.tickets[1].ticket_id = id1.replace(/-t\d+$/, '-t07');
    writeFileSync(join(d, 'window.json'), JSON.stringify(w));
    expect(loadWindow(d).tickets[1]!.ticket_id).toMatch(/-t07$/);
    w.tickets[1].ticket_id = id1;
    w.tickets[1].base_commit = 'abc123';
    writeFileSync(join(d, 'window.json'), JSON.stringify(w));
    expect(() => loadWindow(d)).toThrow('full shas');
  });

  test("the task builder's format: per-ticket graders, ticket text, bundles and the background folder from the private cache", () => {
    const d = makeTmp('week-real-');
    const cache = join(d, 'cache');
    const win = join(d, 'w');
    const text = '# Fix the thing\n\nIt breaks.\n';
    const sha = (s: string) => createHash('sha256').update(s).digest('hex');
    mkdirSync(join(win, 'environment'), { recursive: true });
    writeFileSync(join(win, 'environment', 'Dockerfile'), 'FROM scratch\n');
    for (const k of [1, 2]) {
      const t = join(win, 't0' + k, 'tests');
      mkdirSync(join(t, 'hidden', 'pkg'), { recursive: true });
      writeFileSync(join(t, 'test.sh'), '#!/bin/bash\n');
      writeFileSync(join(t, 'ticket.json'), '{}');
      writeFileSync(join(t, 'hidden', 'pkg', 'a_test.go'), 'package pkg\n');
      mkdirSync(join(cache, 'win', 'bundles'), { recursive: true });
      writeFileSync(join(cache, 'win', 'bundles', 'b' + k + '.bundle'), 'b');
      mkdirSync(join(cache, 'text', 'win'), { recursive: true });
      writeFileSync(join(cache, 'text', 'win', 'win-t0' + k + '.md'), text + k);
    }
    mkdirSync(join(cache, 'history', 'win'), { recursive: true });
    writeFileSync(join(cache, 'history', 'win', 'issue-1.md'), 'old issue\n');
    const files = { 'issue-1.md': sha('old issue\n') };
    writeFileSync(join(win, 'history-digest.json'), JSON.stringify({ files, digest: sha('issue-1.md\0' + files['issue-1.md'] + '\n') }));
    const tickets = [1, 2].map((k) => ({ k, ticket_id: 'win-t0' + k, task_dir: 't0' + k, merge_commit: String(k).repeat(40), base_commit: 'b'.repeat(40), instruction_ref: sha(text + k),
      hidden_test_files: ['pkg/a_test.go'], f2p: ['pkg TestA'], p2p_cmd: 'go test ./...', bundle: 'bundles/b' + k + '.bundle' }));
    writeFileSync(join(win, 'window.json'), JSON.stringify({ window: 'win', repo: 'r', url: 'https://x/r.git', licence: 'MIT', kind: 'Go tool', workdir: '/work/r', install: 'true', default_branch: 'master',
      image_recipe: 'environment/Dockerfile', tickets }));
    expect(() => loadWindow(win)).toThrow('give --cache');
    const w = loadWindow(win, cache);
    expect(w.image.recipe).toBe('environment/Dockerfile');
    expect(w.history_dir).toBe(join(cache, 'history', 'win'));
    expect(w.tickets[1]!.instruction_file).toBe(join(cache, 'text', 'win', 'win-t02.md'));
    expect(w.tickets[1]!.bundle_file).toBe(join(cache, 'win', 'bundles', 'b2.bundle'));
    expect(w.tickets[0]!.tests_dir).toBe(join(win, 't01', 'tests'));
    writeFileSync(join(cache, 'text', 'win', 'win-t02.md'), 'edited');
    expect(() => loadWindow(win, cache)).toThrow('not the window');
    writeFileSync(join(cache, 'text', 'win', 'win-t02.md'), text + 2);
    writeFileSync(join(cache, 'history', 'win', 'issue-1.md'), 'later edit\n');
    expect(() => loadWindow(win, cache)).toThrow('does not match history-digest.json');
    const want = JSON.parse(readFileSync(join(win, 'history-digest.json'), 'utf8')) as { files: Record<string, string> };
    const hex = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
    const now = Object.fromEntries(Object.keys(want.files).map((n) => [n, hex(readFileSync(join(cache, 'history', 'win', n)))]));
    const rebuilt = join(d, 'rebuilt-digest.json');
    writeFileSync(rebuilt, JSON.stringify({ files: now, digest: hex(Object.keys(now).sort().map((n) => n + '\0' + now[n] + '\n').join('')) }));
    expect(loadWindow(win, cache, () => true, rebuilt).history_dir).toBe(join(cache, 'history', 'win'));
  });

  test.if(ok)('per-cell runs, leases and ceilings', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    const cells = [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', runs: 2, lease_usd: 14.5, max_cell_usd: 29 },
      { id: 'cx-gstack', harness: 'codex', model: 'openai:gpt-6.2-sol', arm: 'gstack', runs: 1, lease_usd: 13.8, max_cell_usd: 18.5 }];
    const shards = [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win/r2', 'cx-gstack/win/r1'] }];
    const plan = loadWeekPlan(prereg(d, { runs_per_window: 1, cells, shards, cap_usd: 60, reserve_usd: 10 }));
    expect(plan.weekRuns.map((r) => r.key)).toEqual(['cc-plain/win/r1', 'cc-plain/win/r2', 'cx-gstack/win/r1']);
    expect(() => loadWeekPlan(prereg(d, { runs_per_window: 1, cells, shards, cap_usd: 50, reserve_usd: 10 }))).toThrow('pass the cap');
    expect(() => loadWeekPlan(prereg(d, { runs_per_window: 1, cells: [{ ...cells[0], lease_usd: 15 }, cells[1]], shards, cap_usd: 60, reserve_usd: 0 }))).toThrow('pass its ceiling $29');
    const big = [cells[0], { ...cells[1], lease_usd: 30 }];
    expect(() => loadWeekPlan(prereg(d, { runs_per_window: 1, cells: big, shards, cap_usd: 60, reserve_usd: 0 }))).toThrow('pass its ceiling $18.5');
    // The ceiling bounds the full lease the proxy is given: a spend stop under it does not lower what a ticket in progress can spend.
    expect(() => loadWeekPlan(prereg(d, { runs_per_window: 1, cells: [cells[0], { ...big[1], spend_stop_usd: 14.5 }], shards, cap_usd: 60, reserve_usd: 0 }))).toThrow('pass its ceiling $18.5');
    expect(() => loadWeekPlan(prereg(d, { runs_per_window: 1, cells: [cells[0], { ...big[1], spend_stop_usd: 19 }], shards, cap_usd: 60, reserve_usd: 0 }))).toThrow('pass its ceiling $18.5');
    expect(loadWeekPlan(prereg(d, { runs_per_window: 1, cells: [cells[0], { ...cells[1], spend_stop_usd: 12.5 }], shards, cap_usd: 60, reserve_usd: 0 })).weekRuns).toHaveLength(3);
    // Reservation headroom is part of the lease: base 20 + headroom 5 passes a $20 ceiling's bound and fits a $25 one.
    const headroom = (max: number, extra: object = {}) => prereg(d, { runs_per_window: 1, cap_usd: 60, reserve_usd: 0, shards: [{ name: 's1', week_runs: ['cc-plain/win/r1'] }],
      cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', runs: 1, lease_usd: 20, lease_headroom_usd: 5, max_cell_usd: max }], ...extra });
    expect(() => loadWeekPlan(headroom(20))).toThrow('its leases ($25.00) pass its ceiling $20');
    expect(loadWeekPlan(headroom(25)).weekRuns).toHaveLength(1);
    const planWide = (max: number) => prereg(d, { runs_per_window: 1, cap_usd: 60, reserve_usd: 0, lease_usd_per_week_run: 20, lease_headroom_usd: 5, shards: [{ name: 's1', week_runs: ['cc-plain/win/r1'] }],
      cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', runs: 1, max_cell_usd: max }] });
    expect(() => loadWeekPlan(planWide(20))).toThrow('pass its ceiling $20');
    expect(loadWeekPlan(planWide(25)).weekRuns).toHaveLength(1);
  });

  test.if(ok)('go: --look-metered-usd may not be under the look spend the interim analysis reports', () => {
    const d = makeTmp('week-plan-');
    try {
      window(join(d, 'w'));
      window(join(d, 'w2'));
      writeFileSync(join(d, 'w2', 'window.json'), readFileSync(join(d, 'w2', 'window.json'), 'utf8').replaceAll('"win"', '"win2"').replaceAll('"win-t', '"win2-t'));
      const plan = loadWeekPlan(prereg(d, { all_in_stop_usd: 100, run_spend_stop_usd: 90, runs_per_window: 1, windows: [{ id: 'win', dir: join(d, 'w') }, { id: 'win2', dir: join(d, 'w2') }],
        shards: [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win2/r1'] }, { name: 's2', week_runs: ['cx-both/win/r1', 'cx-both/win2/r1'] }] }));
      const interim = {
        plan_sha256: createHash('sha256').update(readFileSync(plan.file)).digest('hex'), look_windows: ['win'], look_tickets: 4,
        models: {
          'anthropic:claude-opus-5-5': { interim: { stop_for_win: false }, cells: { plain: { spend_usd: 25 }, both: { spend_usd: 'n/a' as unknown as number } } },
          'openai:gpt-6.2-sol': { interim: { stop_for_win: false }, cells: { both: { spend_usd: 15 }, plain: { spend_usd: Number.NaN } } },
        },
      };
      expect(interimMeteredUsd(interim)).toBe(40);
      expect(interimMeteredUsd({ models: { m: { cells: [{ spend_usd: 1.5 }, null, { spend_usd: 2 }] } } })).toBe(3.5);
      expect(interimMeteredUsd({})).toBe(0);
      const o = { meterUsd: 60, projectionUsd: 90 };
      expect(() => buildGo(plan, interim, { ...o, lookMeteredUsd: 0 })).toThrow('--look-metered-usd ($0) is under the look spend the interim analysis reports ($40.000000');
      expect(() => buildGo(plan, interim, { ...o, lookMeteredUsd: 39.99 })).toThrow('HE-WEEK-001');
      expect(() => buildGo(plan, interim, { ...o, lookMeteredUsd: Number.NaN })).toThrow('HE-WEEK-001');
      expect(buildGo(plan, interim, { ...o, lookMeteredUsd: 40 }).look_metered_usd).toBe(40);
      expect(buildGo(plan, interim, { ...o, lookMeteredUsd: 40 - 1e-7 }).look_metered_usd).toBe(40 - 1e-7);
      expect(buildGo(plan, interim, { ...o, lookMeteredUsd: 52.25 }).look_metered_usd).toBe(52.25);
      // Left out, it stays unset: the rest phase then needs complete local look records (HE-WEEK-012 otherwise).
      expect(buildGo(plan, interim, o).look_metered_usd).toBeUndefined();
      // With the plan, every planned cell must carry a finite, non-negative spend_usd: a partial report is no floor.
      expect(interimMeteredUsd(interim, plan)).toBe(40);
      const without = (model: string, arm: string, cell?: unknown) => ({ ...interim, models: { ...interim.models,
        [model]: { ...interim.models[model as keyof typeof interim.models], cells: { ...interim.models[model as keyof typeof interim.models].cells, [arm]: cell } } } }) as typeof interim;
      const missing = without('openai:gpt-6.2-sol', 'both', undefined);
      expect(() => interimMeteredUsd(missing, plan)).toThrow('no spend_usd for planned cell cx-both (models["openai:gpt-6.2-sol"].cells["both"])');
      expect(interimMeteredUsd(missing)).toBe(25);
      expect(() => buildGo(plan, missing, { ...o, lookMeteredUsd: 25 })).toThrow('a partial report cannot bound --look-metered-usd');
      expect(() => buildGo(plan, without('anthropic:claude-opus-5-5', 'plain', { spend_usd: 'n/a' }), { ...o, lookMeteredUsd: 52.25 })).toThrow('no spend_usd for planned cell cc-plain');
      expect(() => buildGo(plan, without('anthropic:claude-opus-5-5', 'plain', { spend_usd: -1 }), { ...o, lookMeteredUsd: 52.25 })).toThrow('HE-WEEK-001');
      expect(() => buildGo(plan, without('anthropic:claude-opus-5-5', 'plain', null), { ...o, lookMeteredUsd: 52.25 })).toThrow('HE-WEEK-001');
      expect(() => buildGo(plan, { ...interim, models: { 'anthropic:claude-opus-5-5': { interim: { stop_for_win: false } }, 'openai:gpt-6.2-sol': { interim: { stop_for_win: false } } } }, { ...o, lookMeteredUsd: 0 })).toThrow('no spend_usd for planned cell');
      // No --look-metered-usd, no floor to check: the receipt is written as before and the rest phase needs local look records.
      expect(buildGo(plan, missing, o).look_metered_usd).toBeUndefined();
      // analysis.py keys a QM cell as "qm", whatever its arm.
      const qmPlan = { prereg: { cells: [{ id: 'qm-opus', harness: 'qm', model: 'm', arm: 'plain' }] } } as unknown as WeekPlan;
      expect(interimMeteredUsd({ models: { m: { cells: { qm: { spend_usd: 3 } } } } }, qmPlan)).toBe(3);
      expect(() => interimMeteredUsd({ models: { m: { cells: { plain: { spend_usd: 3 } } } } }, qmPlan)).toThrow('models["m"].cells["qm"]');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test.if(ok)('go: a clean counted look is expressible from flags alone (--no-dirty, --live-upstream, --counted), and conflicting flags are refused', () => {
    const d = makeTmp('week-plan-');
    try {
      window(join(d, 'w'));
      window(join(d, 'w2'));
      writeFileSync(join(d, 'w2', 'window.json'), readFileSync(join(d, 'w2', 'window.json'), 'utf8').replaceAll('"win"', '"win2"').replaceAll('"win-t', '"win2-t'));
      const file = prereg(d, { all_in_stop_usd: 100, runs_per_window: 1, windows: [{ id: 'win', dir: join(d, 'w') }, { id: 'win2', dir: join(d, 'w2') }],
        shards: [{ name: 's1', week_runs: ['cc-plain/win/r1', 'cc-plain/win2/r1'] }, { name: 's2', week_runs: ['cx-both/win/r1', 'cx-both/win2/r1'] }] });
      const plan = loadWeekPlan(file);
      const interim = { plan_sha256: createHash('sha256').update(readFileSync(file)).digest('hex'), look_windows: ['win'], look_tickets: 4,
        models: { 'anthropic:claude-opus-5-5': { interim: { stop_for_win: false } }, 'openai:gpt-6.2-sol': { interim: { stop_for_win: true } } } };
      const sha = 'c'.repeat(40);
      expect(goFlags(['--commit', sha, '--no-dirty', '--live-upstream', '--counted'])).toEqual({ commit: sha, dirty: false, fakeUpstream: false, uncounted: null });
      expect(goFlags(['--clean', '--no-fake-upstream'])).toEqual({ dirty: false, fakeUpstream: false });
      expect(goFlags(['--dirty', '--fake-upstream', '--uncounted', 'smoke'])).toEqual({ dirty: true, fakeUpstream: true, uncounted: 'smoke' });
      expect(goFlags(['--meter-usd', '40'])).toEqual({});
      expect(() => goFlags(['--dirty', '--no-dirty'])).toThrow('--dirty and --no-dirty');
      expect(() => goFlags(['--dirty', '--clean'])).toThrow('HE-WEEK-001');
      expect(() => goFlags(['--fake-upstream', '--live-upstream'])).toThrow('--fake-upstream and --live-upstream');
      expect(() => goFlags(['--fake-upstream', '--no-fake-upstream'])).toThrow('HE-WEEK-001');
      expect(() => goFlags(['--uncounted', 'smoke', '--counted'])).toThrow('--uncounted and --counted');
      expect(() => goFlags(['--uncounted'])).toThrow('--uncounted needs a reason');
      const go = buildGo(plan, interim, { meterUsd: 40, projectionUsd: 80, ...goFlags(['--commit', sha, '--no-dirty', '--live-upstream', '--counted']) });
      expect(go).toMatchObject({ commit: sha, dirty: false, fake_upstream: false, uncounted: null });
      // The receipt binds a fresh rest VM with no copied look manifest (reconcileShardManifest needs all four fields).
      const fresh = reconcileShardManifest({ manifestFile: join(d, 'manifest-rest.json'), runRoot: join(d, 'run'), runId: plan.prereg.run_id, shard: 's1', preregFile: file, preregSha: go.prereg_sha256,
        commit: sha, dirty: false, machine: 'vm-rest', uncounted: null, fake: false, phase: 'rest', resume: false, weekRuns: ['cc-plain/win2/r1'], go });
      expect(fresh.action).toBe('phase_rest');
      // The command line itself, end to end.
      const interimFile = join(d, 'interim.json');
      writeFileSync(interimFile, JSON.stringify(interim));
      const cli = (...extra: string[]) => sh([process.execPath, join(REPO, 'scripts/frontier-harbor/week-plan.ts'), 'go', '--prereg', file, '--interim', interimFile, '--meter-usd', '40', '--projection-usd', '80', '--out', join(d, 'go.json'), ...extra]);
      const made = cli('--commit', sha, '--no-dirty', '--live-upstream', '--counted');
      expect(made.code).toBe(0);
      expect(JSON.parse(readFileSync(join(d, 'go.json'), 'utf8'))).toMatchObject({ schema: 'week-look-go/1', commit: sha, dirty: false, fake_upstream: false, uncounted: null });
      const refused = cli('--uncounted', 'smoke', '--counted');
      expect(refused.code).toBe(2);
      expect(refused.out).toContain('--uncounted and --counted cannot both be given');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test.if(ok)('single_tickets: one fresh week-run per listed ticket; run_spend_stop_usd must be positive', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    const cells = [{ id: 'cx-gstack', harness: 'codex', model: 'openai:gpt-6.2-sol', arm: 'gstack', runs: 1, lease_usd: 30 }];
    const one = (single: number[], extra: Record<string, unknown> = {}) => prereg(d, { runs_per_window: 1, cells, cap_usd: 60, reserve_usd: 0, run_spend_stop_usd: 25,
      windows: [{ id: 'win', dir: 'w', single_tickets: single }], shards: [{ name: 's1', week_runs: single.map((_, i) => 'cx-gstack/win/r' + (i + 1)) }], ...extra });
    const plan = loadWeekPlan(one([2, 1]));
    expect(plan.weekRuns.map((r) => [r.key, r.tickets])).toEqual([['cx-gstack/win/r1', [2]], ['cx-gstack/win/r2', [1]]]);
    expect(plan.prereg.run_spend_stop_usd).toBe(25);
    expect(() => loadWeekPlan(one([1, 1]))).toThrow('single_tickets must list distinct tickets');
    expect(() => loadWeekPlan(one([9]))).toThrow('single_tickets must list distinct tickets');
    expect(() => loadWeekPlan(one([1], { run_spend_stop_usd: 0 }))).toThrow('run_spend_stop_usd must be a positive number');
  });

  test('runSpend sums every week-run\'s usage log under the run folder, and skips the shards folder', () => {
    const d = makeTmp('week-spend-');
    for (const [r, usd] of [['cx/win/r1', 1.25], ['cx/win/r2', 2.5], ['shards/s1/x', 100]] as const) {
      mkdirSync(join(d, r, 'records'), { recursive: true });
      writeFileSync(join(d, r, 'records', 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: usd }) + '\n' + JSON.stringify({ outcome: 'refused' }) + '\n');
    }
    expect(runSpend(d)).toBeCloseTo(3.75);
    expect(runSpend(join(d, 'missing'))).toBe(0);
  });

  test.if(ok)('first_tickets keeps each window\'s first N tickets', () => {
    const d = makeTmp('week-plan-');
    window(join(d, 'w'));
    const all = loadWeekPlan(prereg(d)).windows.win!.tickets.length;
    expect(all).toBeGreaterThan(1);
    expect(loadWeekPlan(prereg(d, { first_tickets: 1 })).windows.win!.tickets.map((t) => t.k)).toEqual([1]);
    expect(() => loadWeekPlan(prereg(d, { first_tickets: 0 }))).toThrow('first_tickets must be a positive integer');
  });
});

describe('week arms render', () => {
  test('every arm\'s setup script parses on both hosts, and clean arms check for contamination', () => {
    for (const h of ['claude-code', 'codex']) for (const arm of ['plain', 'plain-told', 'gstack', 'gbrain', 'both']) for (const k of [1, 2]) {
      const s = sh(['python3', join(REPO, 'scripts/frontier-harbor/week_arms.py'), 'setup', h, arm, String(k)]);
      expect(s.code).toBe(0);
      expect(sh(['bash', '-n'], undefined, s.out).code).toBe(0);
      expect(s.out).toContain('week-setup: arm=' + arm + ' ticket=' + k + ' ok=1');
      if (arm.startsWith('plain')) expect(s.out).toContain('fail 3 contaminated');
      expect(s.out).toContain('mkdir -p "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" || fail 6 homes');
    }
  });

  test('week_arms feature-detects Core-10 gstack pack flags and gbrain embed --max-usd safely under pipefail', () => {
    const scripts = Object.fromEntries(
      (['gstack', 'gbrain', 'both'] as const).map((arm) => {
        const r = sh(['python3', join(REPO, 'scripts/frontier-harbor/week_arms.py'), 'setup', 'claude-code', arm, '1']);
        expect(r.code).toBe(0);
        return [arm, r.out];
      }),
    );
    expect(scripts.gstack).toContain('PACK_FLAGS="--include build-check,learn"');
    expect(scripts.gbrain).toContain('PACK_FLAGS="--pack gbrain"');
    expect(scripts.both).toContain('PACK_FLAGS="--pack gbrain --include build-check,learn"');
    expect(scripts.gbrain).toContain('EMBED_FLAGS="--max-usd 5"');
    expect(scripts.both).toContain('EMBED_FLAGS="--max-usd 5"');

    // Execute the emitted PACK_FLAGS and EMBED_FLAGS probes in bash under set -uo pipefail against modern vs legacy stand-ins.
    const d = makeTmp('week-arms-detect-');
    const setupModern = join(d, 'setup-modern');
    const setupLegacy = join(d, 'setup-legacy');
    writeFileSync(setupModern, '#!/bin/sh\ncase "$1" in --pack) ;; --include) ;; esac\n');
    writeFileSync(setupLegacy, '#!/bin/sh\ncase "$1" in --host) ;; --no-browser) ;; esac\n');

    for (const [arm, wantModern] of [['gstack', '--include build-check,learn'], ['gbrain', '--pack gbrain'], ['both', '--pack gbrain --include build-check,learn']] as const) {
      const packLine = scripts[arm]!.split('\n').find((l) => l.startsWith('PACK_FLAGS='))!;
      const runPack = (setupPath: string) => sh(['bash', '-c', 'set -uo pipefail\n' + packLine.replaceAll('/opt/gstack-bundle/gstack/setup', setupPath) + '\nprintf "%s" "$PACK_FLAGS"']);
      expect(runPack(setupModern)).toEqual({ code: 0, out: wantModern });
      expect(runPack(setupLegacy)).toEqual({ code: 0, out: '' });
    }

    expect(scripts.gstack).toContain('echo "pack_flags=$PACK_FLAGS" >> $L/gstack-setup.log');
    expect(scripts.gbrain).toContain('echo "embed_flags=$EMBED_FLAGS" >> $L/setup-gbrain.txt');

    const embedLines = scripts.gbrain!.split('\n').filter((l) => l.includes('EMBED_HELP') || l.includes('EMBED_FLAGS=')).map((l) => l.trim()).join('\n');
    const binModern = join(d, 'bin-modern');
    const binLegacy = join(d, 'bin-legacy');
    const binStderrOnly = join(d, 'bin-stderr');
    const binFail = join(d, 'bin-fail');
    for (const dir of [binModern, binLegacy, binStderrOnly, binFail]) mkdirSync(dir);
    // Emit >64 KiB of real stdout help text with --max-usd to verify both parsing and zero SIGPIPE under pipefail.
    writeFileSync(join(binModern, 'gbrain'), '#!/bin/sh\nprintf -- "--max-usd USD\n"\nhead -c 80000 /dev/zero | tr "\\0" x\n', { mode: 0o755 });
    writeFileSync(join(binLegacy, 'gbrain'), '#!/bin/sh\necho "usage: gbrain embed --stale --yes"\n', { mode: 0o755 });
    writeFileSync(join(binStderrOnly, 'gbrain'), '#!/bin/sh\necho "stderr mentions --max-usd" >&2\n', { mode: 0o755 });
    writeFileSync(join(binFail, 'gbrain'), '#!/bin/sh\necho "broken binary" >&2; exit 2\n', { mode: 0o755 });

    // Confirm the modern fixture itself exits 0 and emits >64 KiB on stdout before testing the probe.
    const stubCheck = Bun.spawnSync([join(binModern, 'gbrain'), 'embed', '--help']);
    expect(stubCheck.exitCode).toBe(0);
    expect(stubCheck.stdout.length).toBeGreaterThan(65536);
    expect(stubCheck.stdout.toString()).toContain('--max-usd');

    const runEmbed = (binDir: string) => Bun.spawnSync(['bash', '-c', 'set -uo pipefail\nfail() { echo "fail:$1:$2"; exit "1$1"; }\n' + embedLines + '\nprintf "%s" "$EMBED_FLAGS"'], {
      env: { PATH: binDir + ':' + (process.env.PATH ?? '/usr/bin:/bin'), HOME: homeDir },
    });
    expect(runEmbed(binModern).exitCode).toBe(0);
    expect(runEmbed(binModern).stdout.toString()).toBe('--max-usd 5');
    expect(runEmbed(binLegacy).exitCode).toBe(0);
    expect(runEmbed(binLegacy).stdout.toString()).toBe('');
    // Empty stdout (e.g. help printed only to stderr) and non-zero --help both fail closed instead of dropping the cap.
    const emStderr = runEmbed(binStderrOnly);
    expect(emStderr.exitCode).toBe(16);
    expect(emStderr.stdout.toString()).toContain('fail:6:gbrain-embed-help');
    const emFail = runEmbed(binFail);
    expect(emFail.exitCode).toBe(16);
    expect(emFail.stdout.toString()).toContain('fail:6:gbrain-embed-help');
  });

  test('QM: plain arm only, a qm state folder and thread, and its setup makes no Claude Code or Codex home', () => {
    const s = sh(['python3', join(REPO, 'scripts/frontier-harbor/week_arms.py'), 'setup', 'qm', 'plain', '2']);
    expect(s.code).toBe(0);
    expect(sh(['bash', '-n'], undefined, s.out).code).toBe(0);
    expect(s.out).toContain('fail 3 contaminated');
    expect(s.out).not.toContain('fail 6 homes');
    const py = (code: string) => sh(['python3', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); ' + code, join(REPO, 'scripts/frontier-harbor')]);
    const base = "import week_arms as w; b = {'ticket': 1, 'repo': '/work/r', 'origin': 'https://x', 'week_start': '2026-12-01T00:00:00Z'}; ";
    expect(py(base + "w.resolve('qm', {**b, 'arm': 'gstack', 'qm': {'state': '/s', 'thread': 't'}})").out).toContain('QM runs as shipped');
    expect(py(base + "w.resolve('qm', {**b, 'arm': 'plain'})").out).toContain('a QM week ticket needs qm');
    expect(py(base + "print(w.resolve('qm', {**b, 'arm': 'plain', 'qm': {'state': '/s', 'thread': 't'}})['qm'])").out).toContain("'thread': 't'");
  });
});

describe('QM week restart', () => {
  test('a taken QM port or a container left from an earlier ticket is a harness error; secrets are made once, 0600', () => {
    const py = (code: string) => sh(['python3', '-c', 'import sys, json; sys.path.insert(0, sys.argv[1]); import qm_harbor as q; ' + code, join(REPO, 'scripts/frontier-harbor')]);
    expect(JSON.parse(py("print(json.dumps(q.week_busy('', [])))").out)).toEqual([]);
    expect(JSON.parse(py("print(json.dumps(q.week_busy('busy 58081\\nnoise\\n', ['abc123'])))").out))
      .toEqual(['port 58081 is already in use in the task container', 'container abc123 of this week-run is still there from an earlier ticket']);
    expect(py('print(q.week_ports_command())').out).toContain('/dev/tcp/127.0.0.1/$p');
    expect(py("print(q.week_sandbox_scope('31ebf0f2-518a-8595-a829-380d43075a9b\\n', 0), q.week_sandbox_scope('', 3), q.week_sandbox_scope('not-a-uuid', 0))").out.trim())
      .toBe('personal:31ebf0f2-518a-8595-a829-380d43075a9b personal:U1 personal:U1');
    const d = makeTmp('week-qm-state-');
    const a = JSON.parse(py("print(json.dumps(q.week_secrets(sys.argv[2])))".replace('sys.argv[2]', JSON.stringify(d))).out);
    expect(Object.keys(a).sort()).toEqual(['connector_secret_key', 'core_signing_secret', 'pg_password']);
    expect(statSync(join(d, 'secrets.json')).mode & 0o777).toBe(0o600);
    expect(JSON.parse(py("print(json.dumps(q.week_secrets(" + JSON.stringify(d) + ")))").out)).toEqual(a);
    sh(['chmod', '644', join(d, 'secrets.json')]);
    expect(py('q.week_secrets(' + JSON.stringify(d) + ')').out).toContain('must stay 0600');
  });

  test('the week shim answers QM main\'s container-state inspect as JSON with the task container\'s real CapDrop, and passes the rest on', () => {
    const d = makeTmp('week-qm-shim-');
    for (const x of ['state/known', 'state/running', 'bin']) mkdirSync(join(d, x), { recursive: true });
    writeFileSync(join(d, 'state/known/sbx'), '');
    writeFileSync(join(d, 'state/running/sbx'), '');
    writeFileSync(join(d, 'bin/docker'), readFileSync(join(REPO, 'scripts/frontier-harbor/qm-docker-shim-week.sh')), { mode: 0o755 });
    writeFileSync(join(d, 'bin/docker-base'), '#!/bin/sh\necho "base $*"\n', { mode: 0o755 });
    const run = (...a: string[]) => Bun.spawnSync([join(d, 'bin/docker'), ...a], { env: { PATH: '/usr/bin:/bin', HE_QM_SHIM_STATE: join(d, 'state') } }).stdout.toString().trim();
    const fmt = '[{{json .State.Running}},{{json .Image}},{{json .HostConfig.CapDrop}}]';
    expect(JSON.parse(run('inspect', '-f', fmt, 'sbx'))).toEqual([true, 'sha256:harbor-task-container', null]);
    writeFileSync(join(d, 'state/task-capdrop.json'), '["CAP_NET_RAW"]\n');
    expect(JSON.parse(run('inspect', '-f', fmt, 'sbx'))).toEqual([true, 'sha256:harbor-task-container', ['CAP_NET_RAW']]);
    expect(run('port', 'sbx', '8080/tcp')).toBe('base port sbx 8080/tcp');
    expect(readFileSync(join(d, 'state/calls.log'), 'utf8')).toContain('inspect -f ' + fmt + ' sbx');
  });

  test('fake upstream --fake-run: each ticket in one long conversation gets its tool call; a fresh session is unchanged', async () => {
    const tools = [{ name: 'execute', input_schema: { type: 'object' } }];
    const user = (k: number) => ({ role: 'user', content: 'Ticket ' + k + '\nFAKE-RUN-B64:' + btoa('echo t' + k) });
    const toolRound = [{ role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'execute', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] }, { role: 'assistant', content: 'ok' }];
    const t2 = { model: 'm', tools, messages: [user(1), ...toolRound, user(2)] };
    expect(sinceLastMarker(t2).messages).toEqual([user(2)]);
    const called = await (reply('/v1/messages', t2, 1, { toolCall: true, fakeRun: 'echo t2' })).json() as { content: Array<{ type: string; input: { command: string } }> };
    expect(called.content[0]!.type).toBe('tool_use');
    expect(called.content[0]!.input.command).toBe('echo t2');
    const after = await (reply('/v1/messages', { ...t2, messages: [...t2.messages, ...toolRound.slice(0, 2)] }, 2, { toolCall: true, fakeRun: 'echo t2' })).json() as { content: Array<{ type: string }> };
    expect(after.content[0]!.type).toBe('text');
    const fresh = { model: 'm', tools, messages: [user(1), ...toolRound.slice(0, 2)] };
    expect(sinceLastMarker(fresh)).toEqual(fresh);
  });
});

describe('Wave 2 metering verdicts, usage reconciliation, shard ledgers and QM capture', () => {
  const made: string[] = [];
  const tmp = (name: string) => { const d = mkdtempSync(join(tmpdir(), name)); made.push(d); return d; };
  afterAll(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
  const fin = (x: Partial<FinalizedMeter> = {}): FinalizedMeter => ({ finalized: true, usd: 0, requests: 0, unpriced: 0, undrained: 0, meteringErrors: 0, ...x });
  const logged = (usd: number, requests: number) => ({ requests, input_tokens: 10, output_tokens: 5, usd });
  const qmPy = (code: string[], ...args: string[]) => sh(['python3', '-c', ['import json, os, sys', 'sys.path.insert(0, sys.argv[1])', 'import qm_harbor as q', ...code].join('\n'), join(REPO, 'scripts/frontier-harbor'), ...args]);

  test('a metering or finalize problem never overrides a decided verdict; only an undecided attempt becomes HE-PROXY-003', () => {
    const failures: FinalizedMeter[] = [
      fin({ finalized: false, lastMeteringError: 'finalize request failed: The operation timed out.' }),
      fin({ finalized: false, lastMeteringError: 'finalize returned HTTP 500' }),
      fin({ usd: 2, requests: 3, meteringErrors: 2, lastMeteringError: 'usage log write failed: ENOSPC' }),
      fin({ usd: 2, requests: 3, undrained: 1 }),
      fin({ usd: 2, requests: 3, undrained: 2, meteringErrors: 1, lastMeteringError: 'ledger settle failed: locked' }),
    ];
    const decided = [
      classify(grade(), 'w-t1', null, 0),
      classify(grade(), 'w-t1', 'AgentTimeoutError: out of time', 0),
      classify(grade(), 'w-t1', null, 0, 0, 1),
      classify(null, 'w-t1', 'NonZeroAgentExitCodeError: 1', 2, 0, 1),
      classify(null, 'w-t1', 'RuntimeError: HE-WEEK-011 the QM port is taken', 0),
      classify(grade(), 'w-t1', 'NonZeroAgentExitCodeError: 1', 0, 2),
      classify(null, 'w-t1', null, 0, 1),
    ];
    expect(decided.map((c) => c.status + ' ' + c.stop_code)).toEqual(['scored null', 'scored null', 'safety_stop null', 'safety_stop null', 'harness_error HE-WEEK-011', 'infra_error HE-WEEK-009', 'infra_error HE-WEEK-009']);
    const sandboxErr = classify(null, 'w-t1', 'RuntimeError: HE-SANDBOX-001 sandbox-hygiene failed (SH-GIT-REFLOG)', 0);
    expect(sandboxErr).toEqual({ status: 'infra_error', stop_code: 'HE-SANDBOX-001' });
    expect(attemptIsFinal(sandboxErr)).toBe(false);
    for (const cls of decided) {
      expect(attemptIsFinal(cls)).toBe(true);
      for (const f of failures) {
        const r = reconcileTicketMetering({ cls, logUsage: logged(2, 3), fin: f, ledger: { usd: 2, requests: 3 } });
        expect(r.cls).toEqual(cls);
        // The verdict the rerun loop reads is still a final one: a safety stop or a lease stop never reruns.
        expect(attemptIsFinal(r.cls)).toBe(true);
        expect(r.meteringError).toBeTruthy();
        expect(r.usage!.usd).toBeGreaterThanOrEqual(2);
      }
    }
    // An attempt classify did not decide is rerun as HE-PROXY-003 when finalize failed or the proxy reported metering errors...
    const undecided = [classify(null, 'w-t1', null, 0), classify(null, 'w-t1', 'NonZeroAgentExitCodeError: 1', 3), classify(grade(), 'w-t2', null, 0)];
    expect(undecided.map((c) => c.status + ' ' + c.stop_code)).toEqual(['infra_error HE-WEEK-007', 'model_error HE-WEEK-007', 'infra_error HE-WEEK-007']);
    for (const cls of undecided) {
      expect(attemptIsFinal(cls)).toBe(false);
      for (const f of [failures[0]!, failures[1]!, failures[2]!, failures[4]!]) {
        const r = reconcileTicketMetering({ cls, logUsage: logged(2, 3), fin: f, ledger: { usd: 2, requests: 3 } });
        expect(r.cls).toEqual({ status: 'infra_error', stop_code: 'HE-PROXY-003' });
        expect(attemptIsFinal(r.cls)).toBe(false);
      }
      // ...but requests still in flight at finalize (an agent timeout during a long generation) are not a failure by themselves,
      const drained = reconcileTicketMetering({ cls, logUsage: logged(2, 3), fin: failures[3]!, ledger: { usd: 4.5, requests: 4 } });
      expect(drained.cls).toEqual(cls);
      expect(drained.meteringError).toContain('1 request(s) still in flight at finalize');
      expect(drained.usage).toEqual({ requests: 4, input_tokens: 10, output_tokens: 5, usd: 4.5 });
      // and a clean meter leaves everything as classify and the usage log gave it.
      expect(reconcileTicketMetering({ cls, logUsage: logged(2, 3), fin: fin({ usd: 2, requests: 3 }) })).toEqual({ cls, usage: logged(2, 3), meteringError: null });
    }
    // No meter key (Harbor made no trial folder): nothing to reconcile.
    expect(reconcileTicketMetering({ cls: undecided[0]!, logUsage: null, fin: null })).toEqual({ cls: undecided[0]!, usage: null, meteringError: null });
  });

  test('usage keeps the finalized meter when the usage log lost lines, and the ledger when finalize failed', () => {
    const scored = classify(grade(), 'w-t1', null, 0);
    // The usage-log append failed for every request: the log has no line, the meter has the charge.
    const lost = reconcileTicketMetering({ cls: scored, logUsage: logged(0, 0), fin: fin({ usd: 1.75, requests: 2, meteringErrors: 2, lastMeteringError: 'usage log write failed: EISDIR' }), ledger: { usd: 1.75, requests: 2 } });
    expect(lost.cls).toEqual(scored);
    expect(lost.usage).toEqual({ requests: 2, input_tokens: 10, output_tokens: 5, usd: 1.75 });
    expect(lost.meteringError).toContain('usage log write failed: EISDIR');
    expect(lost.meteringError).toContain("the usage log holds $0.000000 of the meter's $1.750000");
    expect(reconcileTicketMetering({ cls: scored, logUsage: null, fin: fin({ usd: 0.5, requests: 1, meteringErrors: 1 }), ledger: null }).usage).toEqual({ requests: 1, input_tokens: 0, output_tokens: 0, usd: 0.5 });
    // Some lines were lost: the larger figure of each source wins, never their sum.
    const partial = reconcileTicketMetering({ cls: scored, logUsage: logged(1.25, 4), fin: fin({ usd: 3, requests: 3, meteringErrors: 1, lastMeteringError: 'usage log write failed' }), ledger: { usd: 3, requests: 3 } });
    expect(partial.usage).toEqual({ requests: 4, input_tokens: 10, output_tokens: 5, usd: 3 });
    // The log is ahead of the meter (never an undercount): the log's figure stands and nothing is flagged.
    expect(reconcileTicketMetering({ cls: scored, logUsage: logged(3, 4), fin: fin({ usd: 2.5, requests: 3 }) })).toEqual({ cls: scored, usage: logged(3, 4), meteringError: null });
    // finalize failed: the meter says nothing, so the ledger's entries for the key cover what the log may lack.
    const dead = fin({ finalized: false, lastMeteringError: 'finalize request failed: connection refused' });
    const viaLedger = reconcileTicketMetering({ cls: scored, logUsage: logged(1, 1), fin: dead, ledger: { usd: 2.25, requests: 2 } });
    expect(viaLedger.cls).toEqual(scored);
    expect(viaLedger.usage).toEqual({ requests: 2, input_tokens: 10, output_tokens: 5, usd: 2.25 });
    expect(viaLedger.meteringError).toBe('finalize request failed: connection refused');
    // Neither the log, the meter nor the ledger establishes the charge: said plainly, and the verdict still stands.
    const unknown = reconcileTicketMetering({ cls: scored, logUsage: logged(0, 0), fin: dead, ledger: null, ledgerError: 'unable to open database file' });
    expect(unknown.cls).toEqual(scored);
    expect(unknown.usage!.usd).toBe(0);
    expect(unknown.meteringError).toContain('the ledger was not read for this key (unable to open database file)');
    expect(unknown.meteringError).toContain('neither the usage log nor the meter establishes the charge');
  });

  test('finalizeKey returns the proxy meter: a lost usage line keeps its meter cost, and an undrained request is held at its ledger reservation', async () => {
    const d = tmp('week-meter-');
    const ledger = join(d, 'ledger.sqlite');
    const unwritableLog = join(d, 'usage-is-a-dir');
    mkdirSync(unwritableLog);
    let holdNext = false;
    let notifyEntered: () => void = () => {};
    let releaseHeld: () => void = () => {};
    const up = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
      const b = await req.json() as { model: string };
      if (holdNext) {
        holdNext = false;
        const gate = new Promise<void>((r) => { releaseHeld = r; });
        notifyEntered();
        await gate;
      }
      return Response.json({ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], model: b.model, stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 25 } });
    } });
    const leaseRun = 'run1:c:w:r1';
    const lease = BudgetRun.openLease({ runId: leaseRun, leaseUsd: 10, ledgerPath: ledger, maxOutputTokens: 128_000 });
    const proxy = new MeteringProxy({ upstream: { anthropic: 'http://127.0.0.1:' + up.port }, controlToken: 'ctl', policy: { lease, env: { ANTHROPIC_API_KEY: 'sk-ant' }, maxOutputTokens: 128_000, usageLog: unwritableLog } });
    proxy.start();
    const s = { proxyUrl: 'http://127.0.0.1:' + proxy.port, token: 'ctl' };
    const call = (slot: string) => fetch(s.proxyUrl + '/' + slot + '/anthropic/v1/messages', { method: 'POST', headers: { 'x-api-key': 'tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] }) });
    const scored = classify(grade(), 'w-t1', null, 0);
    const savedWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      // 1. Every usage-log append fails (the log path is a folder): the log holds nothing, finalize still returns the cost.
      proxy.bind('s1', 'trial-a', 'tok');
      expect((await call('s1')).status).toBe(200);
      const a = await finalizeKey(s, 'trial-a');
      expect(a.finalized).toBe(true);
      expect(a.requests).toBe(1);
      expect(a.usd).toBeGreaterThan(0);
      expect(a.undrained).toBe(0);
      expect(a.meteringErrors).toBeGreaterThanOrEqual(1);
      expect(a.lastMeteringError).toContain('usage log write failed');
      const held = readLedgerKeySpend(ledger, leaseRun, 'trial-a');
      expect(held).toEqual({ usd: a.usd, requests: 1, open: 0 });
      const ra = reconcileTicketMetering({ cls: scored, logUsage: { requests: 0, input_tokens: 0, output_tokens: 0, usd: 0 }, fin: a, ledger: held });
      expect(ra.cls).toEqual(scored);
      expect(ra.usage).toEqual({ requests: 1, input_tokens: 0, output_tokens: 0, usd: a.usd });
      expect(ra.meteringError).toContain('usage log write failed');

      // 2. The agent timed out while a generation was still running: finalize's drain wait ends first.
      holdNext = true;
      const entered = new Promise<void>((r) => { notifyEntered = r; });
      proxy.bind('s2', 'trial-b', 'tok');
      const pending = call('s2');
      await entered;
      const b = await finalizeKey(s, 'trial-b', 50);
      expect(b).toEqual({ finalized: true, usd: 0, requests: 0, unpriced: 0, undrained: 1, meteringErrors: 0 });
      const open = readLedgerKeySpend(ledger, leaseRun, 'trial-b');
      expect(open.open).toBe(1);
      expect(open.requests).toBe(1);
      expect(open.usd).toBeGreaterThan(a.usd);
      const rb = reconcileTicketMetering({ cls: scored, logUsage: { requests: 0, input_tokens: 0, output_tokens: 0, usd: 0 }, fin: b, ledger: open });
      expect(rb.cls).toEqual(scored);
      expect(rb.usage!.usd).toBe(open.usd);
      expect(rb.meteringError).toContain('1 request(s) still in flight at finalize, counted at their ledger reservation');
      // Another key's entries are never counted for this one.
      expect(readLedgerKeySpend(ledger, leaseRun, 'trial-zz')).toEqual({ usd: 0, requests: 0, open: 0 });
      expect(readLedgerKeySpend(ledger, 'run1:c:w:r2', 'trial-a')).toEqual({ usd: 0, requests: 0, open: 0 });
      releaseHeld();
      expect((await pending).status).toBe(200);
      expect(readLedgerKeySpend(ledger, leaseRun, 'trial-b').open).toBe(0);

      // 3. finalize itself fails: nothing is read as a clean $0 meter.
      const refused = await finalizeKey({ ...s, token: 'wrong' }, 'trial-a');
      expect(refused).toMatchObject({ finalized: false, usd: 0, requests: 0, lastMeteringError: 'finalize returned HTTP 403' });
    } finally {
      process.stderr.write = savedWrite;
      proxy.stop();
      up.stop(true);
    }
    const gone = await finalizeKey(s, 'trial-a', 50);
    expect(gone.finalized).toBe(false);
    expect(gone.lastMeteringError).toContain('finalize request failed');
    expect(readLedgerKeySpend(join(d, 'missing.sqlite'), leaseRun, 'trial-a')).toEqual({ usd: 0, requests: 0, open: 0 });
  });

  test('runSpend and the run spend stop read every shard ledger where startServices writes it (<run>/shards/<shard>/ledger.sqlite)', () => {
    const runRoot = tmp('week-shard-ledgers-');
    // As week.ts does for each new week-run of a shard: one open lease per shard ledger, the earlier ones closed (--new-run).
    const lease = (file: string, runId: string) => BudgetRun.openLease({ runId, leaseUsd: 200, ledgerPath: file, maxOutputTokens: 128_000, newRun: existsSync(file) });
    const spend = (file: string, runId: string, usd: number) => { const l = lease(file, runId); l.settle(l.reserve(usd + 1, 'req [trial]'), { usd }); };
    const s1 = join(runRoot, 'shards', 's1', 'ledger.sqlite');
    const s2 = join(runRoot, 'shards', 's2', 'ledger.sqlite');
    expect(runSpend(runRoot, 'run1')).toBe(0);
    spend(s1, 'run1:c:w01:r1', 10);
    spend(s1, 'run1:c:w02:r1', 4);
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(14, 9);
    spend(s2, 'run1:d:w01:r1', 6);
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(20, 9);
    // A week-run's usage log and its ledger lease are two views of the same spend: the larger wins, they are never added.
    const usageLog = join(runRoot, 'c', 'w01', 'r1', 'records');
    mkdirSync(usageLog, { recursive: true });
    writeFileSync(join(usageLog, 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: 7 }) + '\n');
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(20, 9);
    writeFileSync(join(usageLog, 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: 12 }) + '\n');
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(22, 9);
    // A reservation still open counts at what it holds.
    lease(s2, 'run1:d:w02:r1').reserve(3, 'in flight [trial]');
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(25, 9);
    // Another run's lease in the same ledger is not this run's spend.
    spend(s2, 'other:c:w01:r1', 99);
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(25, 9);
    // A ledger left at the run root by an older layout is still read.
    spend(join(runRoot, 'ledger.sqlite'), 'run1:e:w01:r1', 5);
    expect(runSpend(runRoot, 'run1')).toBeCloseTo(30, 9);
    // The spend stop's look and rest split, with the look total the go file carries: max(15, 12 + 6) + (4 + 3 + 5).
    const halfWay = new Set(['c/w01/r1', 'd/w01/r1']);
    const go = { look_metered_usd: 15 } as WeekGo;
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go, runSpendStopUsd: 100, runId: 'run1' })).toBeCloseTo(30, 9);
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: { look_metered_usd: 40 } as WeekGo, runSpendStopUsd: 100, runId: 'run1' })).toBeCloseTo(52, 9);
    // A ledger lease or a usage log is not local look coverage by itself: the look week-run's own trial records must be there too.
    expect(() => effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: {} as WeekGo, runSpendStopUsd: 100, runId: 'run1' })).toThrow('HE-WEEK-012');
    for (const key of halfWay) {
      mkdirSync(join(runRoot, ...key.split('/'), 'records'), { recursive: true });
      writeFileSync(join(runRoot, ...key.split('/'), 'records', 'trials.jsonl'), JSON.stringify({ week_run: key, k: 1, status: 'scored' }) + '\n');
    }
    // Both look week-runs are covered by shard ledgers and their trial records, so no look_metered_usd is needed on the same machine.
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: {} as WeekGo, runSpendStopUsd: 100, runId: 'run1' })).toBeCloseTo(30, 9);
    // A shard ledger that cannot be read stops the shard instead of counting as $0.
    mkdirSync(join(runRoot, 'shards', 's3'), { recursive: true });
    writeFileSync(join(runRoot, 'shards', 's3', 'ledger.sqlite'), 'not a sqlite file, and long enough to be read as a broken header '.repeat(4));
    expect(() => runSpend(runRoot, 'run1')).toThrow('HE-WEEK-009');
  });

  test('spendOf fails closed (HE-WEEK-009) on a ledger that is there and cannot be read, never falling back to the usage log', () => {
    const d = tmp('week-spendof-');
    const leaseRun = 'run1:c:w01:r1';
    const usage = join(d, 'proxy-usage.ndjson');
    writeFileSync(usage, JSON.stringify({ key: 'trial-a', actual_usd: 2 }) + '\n');
    const s = { usage, ledger: join(d, 'ledger.sqlite'), leaseRun };
    // No ledger file yet: the usage log is all there is.
    expect(spendOf(s)).toBe(2);
    // The ledger holds an open reservation the usage log has no line for: the larger figure is the spend.
    const lease = BudgetRun.openLease({ runId: leaseRun, leaseUsd: 50, ledgerPath: s.ledger, maxOutputTokens: 128_000 });
    lease.reserve(9, 'in flight [trial-b]');
    expect(spendOf(s)).toBeCloseTo(9, 9);
    // A ledger file that cannot be read may hold such reservations too: the week-run stops instead of reading $2 from the log.
    const badDir = join(d, 'unreadable');
    mkdirSync(badDir);
    const bad = { usage, ledger: join(badDir, 'ledger.sqlite'), leaseRun };
    writeFileSync(bad.ledger, 'not a sqlite file, and long enough to be read as a broken header '.repeat(4));
    expect(() => spendOf(bad)).toThrow('HE-WEEK-009');
    expect(() => spendOf(bad)).toThrow('could not read durable spend ledger ' + bad.ledger);
    expect(shouldStopForSpend(2, 5)).toBe(false);
  });

  test('usageOf keeps every parsed line of a usage log whose last line was cut off, and the scored ticket keeps its verdict and its charge', () => {
    const d = tmp('week-usageof-');
    const usage = join(d, 'proxy-usage.ndjson');
    const line = (o: object = {}) => JSON.stringify({ key: 'trial-a', outcome: 'forwarded', status: 200, input_tokens: 10, output_tokens: 5, actual_usd: 0.5, ...o });
    // Three requests; the third line was cut off mid-write.
    writeFileSync(usage, line() + '\n' + line({ key: 'trial-b', actual_usd: 4 }) + '\n' + line().slice(0, 40));
    const v = usageOf({ usage }, 'trial-a');
    expect(v.usage).toEqual({ requests: 1, input_tokens: 10, output_tokens: 5, usd: 0.5 });
    expect(v.logReadError).toContain('line 3 of ' + usage + ' is not a usage line');
    expect(usageOf({ usage }, 'trial-b').usage.usd).toBe(4);
    const scored = classify(grade(), 'w-t1', null, v.failures, v.leaseRefusals, v.safetyStops.length);
    expect(scored).toEqual({ status: 'scored', stop_code: null });
    // The meter and the ledger hold both of the key's requests: the verdict stands and usage is reconciled from them.
    const r = reconcileTicketMetering({ cls: scored, logUsage: v.usage, fin: fin({ usd: 1, requests: 2 }), ledger: { usd: 1, requests: 2 }, logReadError: v.logReadError });
    expect(r.cls).toEqual(scored);
    expect(r.usage).toEqual({ requests: 2, input_tokens: 10, output_tokens: 5, usd: 1 });
    expect(r.meteringError).toContain('the usage log could not be read in full: line 3 of');
    expect(r.meteringError).toContain("the usage log holds $0.500000 of the meter's $1.000000");
    // The read error alone makes the meter unclean, so the ledger's figure is used even when the meter agrees with the log.
    const viaLedger = reconcileTicketMetering({ cls: scored, logUsage: v.usage, fin: fin({ usd: 0.5, requests: 1 }), ledger: { usd: 1.25, requests: 2 }, logReadError: v.logReadError });
    expect(viaLedger.cls).toEqual(scored);
    expect(viaLedger.usage).toEqual({ requests: 2, input_tokens: 10, output_tokens: 5, usd: 1.25 });
    expect(viaLedger.meteringError).toContain('the usage log could not be read in full');
    expect(reconcileTicketMetering({ cls: scored, logUsage: v.usage, fin: fin({ usd: 0.5, requests: 1 }), ledger: { usd: 1.25, requests: 2 } })).toEqual({ cls: scored, usage: v.usage, meteringError: null });
    // No ledger read either: said in the record, and the verdict still stands.
    const noLedger = reconcileTicketMetering({ cls: scored, logUsage: v.usage, fin: fin({ usd: 0.5, requests: 1 }), ledger: null, ledgerError: 'unable to open database file', logReadError: v.logReadError });
    expect(noLedger.cls).toEqual(scored);
    expect(noLedger.meteringError).toContain('the ledger was not read for this key (unable to open database file)');
    // A log that cannot be read at all (here a folder) and one with a non-object line do not throw either.
    const dirLog = join(d, 'log-is-a-dir');
    mkdirSync(dirLog);
    const unread = usageOf({ usage: dirLog }, 'trial-a');
    expect(unread.usage).toEqual({ requests: 0, input_tokens: 0, output_tokens: 0, usd: 0 });
    expect(unread.logReadError).toContain('could not read ' + dirLog);
    writeFileSync(usage, 'null\n' + line() + '\n[]\n');
    const odd = usageOf({ usage }, 'trial-a');
    expect(odd.usage.requests).toBe(1);
    expect(odd.logReadError).toContain('line 1 of');
    expect(odd.logReadError).toContain('and 1 more line(s)');
    // A complete log, or none, reports no error.
    writeFileSync(usage, line() + '\n' + line() + '\n');
    expect(usageOf({ usage }, 'trial-a')).toMatchObject({ logReadError: null, usage: { requests: 2, usd: 1 } });
    expect(usageOf({ usage: join(d, 'missing.ndjson') }, 'trial-a')).toMatchObject({ logReadError: null, usage: { requests: 0, usd: 0 } });
  });

  test('a provider safety stop whose usage line could not be written is still on the finalized meter, and the ticket is a safety_stop', async () => {
    const d = tmp('week-meter-stops-');
    const unwritableLog = join(d, 'usage-is-a-dir');
    mkdirSync(unwritableLog);
    let answer: () => Response = () => new Response('unset', { status: 500 });
    const up = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) { await req.text(); return answer(); } });
    const lease = BudgetRun.openLease({ runId: 'run1:c:w:r1', leaseUsd: 50, ledgerPath: join(d, 'ledger.sqlite'), maxOutputTokens: 128_000 });
    const proxy = new MeteringProxy({ upstream: { anthropic: 'http://127.0.0.1:' + up.port }, controlToken: 'ctl', policy: { lease, env: { ANTHROPIC_API_KEY: 'sk-ant' }, maxOutputTokens: 128_000, usageLog: unwritableLog } });
    proxy.start();
    const s = { proxyUrl: 'http://127.0.0.1:' + proxy.port, token: 'ctl' };
    const call = (slot: string) => fetch(s.proxyUrl + '/' + slot + '/anthropic/v1/messages', { method: 'POST', headers: { 'x-api-key': 'tok', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 1024, messages: [{ role: 'user', content: 'hi' }] }) });
    const message = (stop_reason: string) => Response.json({ id: 'm', type: 'message', role: 'assistant', content: [], model: 'claude-opus-5-5', stop_reason, usage: { input_tokens: 100, output_tokens: 1 } });
    const savedWrite = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      // 1. Anthropic ends the answer with stop_reason refusal, and the usage line that would carry safety_stop is not written.
      answer = () => message('refusal');
      proxy.bind('s1', 'trial-a', 'tok');
      expect((await call('s1')).status).toBe(200);
      const a = await finalizeKey(s, 'trial-a');
      expect(a.finalized).toBe(true);
      expect(a.lastMeteringError).toContain('usage log write failed');
      expect(a.safetyStops).toEqual(['stop_reason:refusal']);
      const view = usageOf({ usage: unwritableLog }, 'trial-a');
      expect(view.safetyStops).toEqual([]);
      const stops = mergeSafetyStops(view.safetyStops, a.safetyStops ?? []);
      expect(stops).toEqual(['stop_reason:refusal']);
      // With the log's view alone the graded ticket read as scored; with the meter's stops it is the safety stop it was.
      expect(classify(grade(), 'w-t1', null, view.failures, view.leaseRefusals, view.safetyStops.length).status).toBe('scored');
      const cls = classify(grade(), 'w-t1', null, view.failures, view.leaseRefusals, stops.length);
      expect(cls).toEqual({ status: 'safety_stop', stop_code: null });
      expect(reconcileTicketMetering({ cls, logUsage: view.usage, fin: a, ledger: readLedgerKeySpend(join(d, 'ledger.sqlite'), 'run1:c:w:r1', 'trial-a'), logReadError: view.logReadError }).cls).toEqual(cls);

      // 2. A refusal that arrives as an error (a non-2xx answer naming a policy code) is kept the same way.
      answer = () => Response.json({ type: 'error', error: { type: 'invalid_request_error', code: 'content_policy_violation', message: 'refused' } }, { status: 400 });
      proxy.bind('s2', 'trial-b', 'tok');
      expect((await call('s2')).status).toBe(400);
      expect((await finalizeKey(s, 'trial-b')).safetyStops).toEqual(['error:content_policy_violation']);

      // 3. An ordinary answer and an ordinary error leave the meter without stops.
      answer = () => message('end_turn');
      proxy.bind('s3', 'trial-c', 'tok');
      expect((await call('s3')).status).toBe(200);
      answer = () => Response.json({ type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }, { status: 429 });
      expect((await call('s3')).status).toBe(429);
      const c = await finalizeKey(s, 'trial-c');
      expect(c.requests).toBe(2);
      expect(c.safetyStops).toBeUndefined();
    } finally {
      process.stderr.write = savedWrite;
      proxy.stop();
      up.stop(true);
    }
    // The two views name the same stops when every line was written: nothing is counted twice, and only what the log lacks is added.
    expect(mergeSafetyStops(['stop_reason:refusal'], ['stop_reason:refusal'])).toEqual(['stop_reason:refusal']);
    expect(mergeSafetyStops(['error:cyber_policy'], ['error:cyber_policy', 'stop_reason:refusal', 'stop_reason:refusal'])).toEqual(['error:cyber_policy', 'stop_reason:refusal', 'stop_reason:refusal']);
    expect(mergeSafetyStops([], [])).toEqual([]);
  });

  test('a look week-run is covered locally only by a spend source with its own trial records: an empty or bare usage log fails closed (HE-WEEK-012)', () => {
    const runRoot = tmp('week-look-cover-');
    const halfWay = new Set(['c/w01/r1']);
    const rec = join(runRoot, 'c', 'w01', 'r1', 'records');
    mkdirSync(rec, { recursive: true });
    const usage = join(rec, 'proxy-usage.ndjson'), trials = join(rec, 'trials.jsonl');
    const trial = JSON.stringify({ week_run: 'c/w01/r1', k: 1, status: 'scored' }) + '\n';
    const eff = (go: Partial<WeekGo> = {}) => effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: go as WeekGo, runSpendStopUsd: 100, runId: 'run1' });
    // A 0-byte usage log, even beside trial records, says nothing about the look's spend.
    writeFileSync(usage, '');
    writeFileSync(trials, trial);
    expect(() => eff()).toThrow('HE-WEEK-012');
    expect(() => eff()).toThrow('1 of 1 look week-run(s) have no local spend record (c/w01/r1)');
    // A usage log with lines and no trials.jsonl (a partial copy), an empty trials.jsonl, or only a cut-off record: not covered.
    writeFileSync(usage, JSON.stringify({ actual_usd: 7 }) + '\n');
    rmSync(trials);
    expect(() => eff()).toThrow('HE-WEEK-012');
    writeFileSync(trials, '');
    expect(() => eff()).toThrow('HE-WEEK-012');
    writeFileSync(trials, trial.slice(0, 20));
    expect(() => eff()).toThrow('HE-WEEK-012');
    // What the partial log holds still counts once the go file carries the look total: max(3, 7), and max(40, 7).
    expect(eff({ look_metered_usd: 3 })).toBeCloseTo(7, 9);
    expect(eff({ look_metered_usd: 40 })).toBeCloseTo(40, 9);
    // The log with a line and a recorded trial is complete local coverage.
    writeFileSync(trials, trial);
    expect(eff()).toBeCloseTo(7, 9);
    // So is a ledger lease for the week-run with a recorded trial, whatever the usage log holds; without the trial it is not.
    writeFileSync(usage, '');
    expect(() => eff()).toThrow('HE-WEEK-012');
    const ledger = join(runRoot, 'shards', 's1', 'ledger.sqlite');
    mkdirSync(join(runRoot, 'shards', 's1'), { recursive: true });
    const lease = BudgetRun.openLease({ runId: 'run1:c:w01:r1', leaseUsd: 50, ledgerPath: ledger, maxOutputTokens: 128_000 });
    lease.settle(lease.reserve(12, 'req [trial]'), { usd: 11 });
    expect(eff()).toBeCloseTo(11, 9);
    rmSync(trials);
    expect(() => eff()).toThrow('HE-WEEK-012');
  });

  test('truncateUtf8 never ends between the halves of a surrogate pair', () => {
    const text = 'a' + '😀'.repeat(10);
    // 16 bytes hold "a" and three emoji (13 bytes); a lone high surrogate would count 3 more and fit, and must not be kept.
    expect(truncateUtf8(text, 16)).toBe('a' + '😀'.repeat(3));
    for (let n = 0; n <= Buffer.byteLength(text) + 1; n++) {
      const cut = truncateUtf8(text, n);
      expect(Buffer.byteLength(cut, 'utf8')).toBeLessThanOrEqual(n);
      expect(text.startsWith(cut)).toBe(true);
      expect(/[\uD800-\uDBFF]$/.test(cut)).toBe(false);
      expect(Buffer.from(cut, 'utf8').toString('utf8')).toBe(cut);
    }
    expect(truncateUtf8(text, 1000)).toBe(text);
    expect(truncateUtf8('λéa', 3)).toBe('λ');
  });

  test('QM host files under /logs/agent are written afresh: a symlink the container left is removed, never followed', () => {
    const d = tmp('week-qm-logs-');
    const r = qmPy([
      'd = sys.argv[2]',
      'logs = os.path.join(d, "agent"); os.makedirs(logs)',
      'host = os.path.join(d, "host-file")',
      'open(host, "w").write("host secret\\n")',
      'p = os.path.join(logs, q.QM_SESSION_FILE)',
      'assert q.QM_SESSION_FILE == "qm-session.json"',
      'os.symlink(host, p)',
      'q.write_new(p, "audit\\n")',
      'assert open(host).read() == "host secret\\n", "the symlink target was written"',
      'assert not os.path.islink(p) and open(p).read() == "audit\\n"',
      'assert os.stat(p).st_mode & 0o133 == 0, oct(os.stat(p).st_mode)',
      't = os.path.join(logs, "qm-turn.json"); missing = os.path.join(d, "missing")',
      'os.symlink(missing, t)',
      'q.write_new(t, "turn\\n")',
      'assert not os.path.exists(missing) and not os.path.islink(t) and open(t).read() == "turn\\n"',
      'hard = os.path.join(d, "hard"); open(hard, "w").write("keep\\n")',
      'l = os.path.join(logs, "qm-core.log"); os.link(hard, l)',
      'q.write_new(l, "log\\n")',
      'assert open(hard).read() == "keep\\n" and open(l).read() == "log\\n"',
      'q.write_new(p, "again\\n")',
      'assert open(p).read() == "again\\n" and open(host).read() == "host secret\\n"',
      // The audit capture itself is kept beside agent/, in a 0700 folder the task container cannot write, never under it.
      'trial = os.path.join(d, "trial"); os.makedirs(os.path.join(trial, "agent"))',
      'out = q.write_session_audit(trial, "capture\\n")',
      'assert q.QM_AUDIT_REL == "qm-audit/qm-session.json" and str(out) == os.path.join(trial, "qm-audit", "qm-session.json"), out',
      'assert open(out).read() == "capture\\n" and os.stat(os.path.join(trial, "qm-audit")).st_mode & 0o777 == 0o700',
      'assert os.listdir(os.path.join(trial, "agent")) == [], "nothing is written under the container-writable agent folder"',
      'os.chmod(os.path.join(trial, "qm-audit"), 0o755)',
      'q.write_session_audit(trial, "next\\n")',
      'assert open(out).read() == "next\\n" and os.stat(os.path.join(trial, "qm-audit")).st_mode & 0o777 == 0o700',
      'linked = os.path.join(d, "trial-linked"); os.makedirs(os.path.join(linked, "agent")); os.symlink(os.path.join(linked, "agent"), os.path.join(linked, "qm-audit"))',
      'try:',
      '    q.write_session_audit(linked, "capture\\n"); raise AssertionError("a symlinked qm-audit folder was written through")',
      'except RuntimeError as e:',
      '    assert "HE-QM-003" in str(e) and os.listdir(os.path.join(linked, "agent")) == []',
      'print("ok")',
    ], d);
    expect(r.out.trim()).toBe('ok');
    expect(r.code).toBe(0);
    // agents.py (Harbor classes, not importable keyless) writes every QM file in the agent log folder through write_new,
    // and the session audit capture outside that folder: <trial>/qm-audit/qm-session.json, the path its record names.
    const agents = readFileSync(join(REPO, 'scripts/frontier-harbor/agents.py'), 'utf8');
    expect(agents).toContain('qm.write_session_audit(logs.parent,');
    expect(agents).toContain('"file": qm.QM_AUDIT_REL,');
    expect(agents).not.toContain('logs / qm.QM_SESSION_FILE');
    expect(agents).toContain('qm.write_new(logs / "qm-turn.json",');
    expect(agents).not.toMatch(/\(logs \/ (qm\.QM_SESSION_FILE|"qm-[a-z-]+\.(json|log)")\)\.write_text/);
  });

  test('a QM capture taken after the turn wait timed out is partial and unverified, and never moves the thread high-water mark', () => {
    const r = qmPy([
      'items = [{"seq": 7, "kind": "UserMessage", "role": "user"}]',
      'resp = {"http": 200, "body": {"session": {"threadRef": "week-t"}, "items": items}}',
      'kw = dict(session_id="s1", scope="org", thread="week-t", source_user_seq=7, min_seq=7, min_seq_live=True, session_thread_verified=True)',
      'done = q.build_session_audit(resp, **kw)',
      'assert done["verified"] is True and "partial" not in done and "verification_error" not in done and done["last_seq"] == 7, done',
      // Only the new user message is stored yet: QM core is still running the turn when the snapshot is read.
      'cut = q.build_session_audit(resp, **kw, turn_timed_out=True)',
      'assert cut["verified"] is False and cut["partial"] is True and cut["turn_timed_out"] is True, cut',
      'assert cut["verification_error"] == "timed_out_not_quiescent" == q.TIMED_OUT_NOT_QUIESCENT, cut',
      'assert cut["items"] == done["items"] and cut["last_seq"] == 7 and cut["tool_calls"] == [], "the snapshot is kept for diagnosis"',
      'live = q.build_session_audit(resp, **{**kw, "source_user_seq": None, "session_thread_verified": False}, turn_timed_out=True)',
      'assert live["verified"] is False and live["partial"] is True and live["verification_error"] == "timed_out_not_quiescent", live',
      'bad = q.build_session_audit({"http": 500, "body": {}}, **kw, turn_timed_out=True)',
      'assert bad["verified"] is False and bad["partial"] is True and bad["verification_error"].startswith("timed_out_not_quiescent; non-200 admin session read"), bad',
      'print("ok")',
    ]);
    expect(r.out.trim()).toBe('ok');
    expect(r.code).toBe(0);
    const agents = readFileSync(join(REPO, 'scripts/frontier-harbor/agents.py'), 'utf8');
    // The run passes the timeout into the capture, and week.json's session_id and last_seq move only on a verified, complete capture.
    expect(agents).toContain('turn_timed_out=bool(week is not None and self._frontier_week_record.get("qm", {}).get("turn_timed_out")) or not isinstance(out.get("http"), int),');
    expect(agents).toContain('if audit.get("verified") is True and not audit.get("partial"):');
    expect(agents.indexOf('if audit.get("verified") is True and not audit.get("partial"):')).toBeLessThan(agents.indexOf('meta_data["last_seq"] = audit["last_seq"]'));
  });

  test('a QM capture of a turn that did not finish (HTTP 200, status queued) is partial and unverified, and never moves the thread high-water mark', () => {
    const r = qmPy([
      'items = [{"seq": 7, "kind": "UserMessage", "role": "user"}]',
      'resp = {"http": 200, "body": {"session": {"threadRef": "week-t"}, "items": items}}',
      'kw = dict(session_id="s1", scope="org", thread="week-t", source_user_seq=7, min_seq=7, min_seq_live=True, session_thread_verified=True)',
      // An answered turn call is not a finished turn: only HTTP 200 with status ok or silent is.
      'for st in ("queued", "pending_approval", "refused", "failed", None):',
      '    status = q.turn_status({"http": 200, "body": {"status": st}})',
      '    assert status["finished"] is False, status',
      '    cap = q.build_session_audit(resp, **kw, turn_finished=bool(status["finished"]))',
      '    assert cap["verified"] is False and cap["partial"] is True and cap["turn_finished"] is False, cap',
      '    assert cap["verification_error"] == "turn_not_finished" == q.TURN_NOT_FINISHED and "turn_timed_out" not in cap, cap',
      '    assert cap["last_seq"] == 7 and cap["items"] == items, "the snapshot is kept for diagnosis"',
      'for st in ("ok", "silent"):',
      '    status = q.turn_status({"http": 200, "body": {"status": st}})',
      '    done = q.build_session_audit(resp, **kw, turn_finished=bool(status["finished"]))',
      '    assert status["finished"] is True and done["verified"] is True and "partial" not in done and "turn_finished" not in done, done',
      'assert q.build_session_audit(resp, **kw)["verified"] is True',
      'assert q.turn_status({"http": 503, "body": {"status": "ok"}})["finished"] is False',
      // A timed-out wait keeps its own error; another verification error follows the unfinished one.
      'both = q.build_session_audit(resp, **kw, turn_timed_out=True, turn_finished=False)',
      'assert both["verification_error"] == "timed_out_not_quiescent" and both["partial"] is True and both["turn_timed_out"] is True, both',
      'bad = q.build_session_audit({"http": 500, "body": {}}, **kw, turn_finished=False)',
      'assert bad["verified"] is False and bad["partial"] is True and bad["verification_error"].startswith("turn_not_finished; non-200 admin session read"), bad',
      'print("ok")',
    ]);
    expect(r.out.trim()).toBe('ok');
    expect(r.code).toBe(0);
    const agents = readFileSync(join(REPO, 'scripts/frontier-harbor/agents.py'), 'utf8');
    // The run passes the turn's own status into the capture; week.json moves only on a verified capture that is not partial.
    expect(agents).toContain('turn_finished=bool(status["finished"]),');
    expect(agents).toContain('turn_finished=turn_finished,');
    expect(agents).toContain('if audit.get("verified") is True and not audit.get("partial"):');
  });
});

describe('Wave 2 runner, instruction mount, fresh-VM rest, and gstack activation fixes', () => {
  test('HE-WEEK-009: proxyLaunchArgs enables near-cap reservation wait, week-plan supports lease_headroom_usd, and pre-ticket spend stop triggers at threshold', () => {
    const args = proxyLaunchArgs({
      listen: '172.17.0.1:8790', ledger: '/tmp/l.sqlite', leaseUsd: 35, runId: 'r:c:w:r1', fresh: true,
      usageLog: '/tmp/u.ndjson', models: 'anthropic:claude-opus-5-5', captureDir: '/tmp/jobs', maxOut: 128000, upstream: [],
    });
    const idx = args.indexOf('--reservation-wait-ms');
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe('15000');

    const prereg = { lease_usd_per_week_run: 20, lease_headroom_usd: 5 } as Parameters<typeof leaseOf>[0];
    const baseCell = { id: 'c1', harness: 'claude-code' as const, model: 'anthropic:claude-opus-5-5', arm: 'plain' as const };
    const overrideCell = { ...baseCell, lease_usd: 30, lease_headroom_usd: 8 };
    const explicitStopCell = { ...baseCell, lease_usd: 30, lease_headroom_usd: 8, spend_stop_usd: 28 };
    const plainPrereg = { lease_usd_per_week_run: 20 } as Parameters<typeof leaseOf>[0];
    expect(leaseOf(plainPrereg, baseCell)).toBe(20);
    expect(spendStopOf(plainPrereg, baseCell)).toBeUndefined();
    expect(leaseOf(prereg, baseCell)).toBe(25);
    expect(spendStopOf(prereg, baseCell)).toBe(20);
    expect(leaseOf(prereg, overrideCell)).toBe(38);
    expect(spendStopOf(prereg, overrideCell)).toBe(30);
    expect(spendStopOf(prereg, explicitStopCell)).toBe(28);
    expect(shouldStopForSpend(19.99, spendStopOf(prereg, baseCell))).toBe(false);
    expect(shouldStopForSpend(20.0, spendStopOf(prereg, baseCell))).toBe(true);
    expect(shouldStopForSpend(22.5, spendStopOf(prereg, baseCell))).toBe(true);
    expect(shouldStopForSpend(100, spendStopOf(plainPrereg, baseCell))).toBe(false);
  });

  test('HE-WEEK-007: feedback caps large failure/convention lists to top 20 (+N more) and bounds total UTF-8 bytes', () => {
    const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + '::test_case_' + i);
    const prev = { k: 5, ticket_id: 'sh-2026-10-18-t05', merge_commit: 'abcdef1234567890abcdef1234567890abcdef12', changelog_required: true } as Parameters<typeof feedback>[0];
    const giant = {
      ticket_id: 'sh-2026-10-18-t05',
      f2p: { passed: false, failing: many('tests/f2p.py', 2500) },
      p2p: { new_failures: many('tests/p2p.py', 5000), deleted: many('tests/del.py', 1000), reruns: 0 },
      conventions: { ruff: { pass: false, rules: many('E', 400) } },
      test_added: false,
      changelog_present: false,
      solved: false,
      diff_files: [],
    } as unknown as WeekGrade;
    const out = feedback(prev, giant);
    expect(out).toContain('tests/f2p.py::test_case_0');
    expect(out).toContain('tests/f2p.py::test_case_' + (FEEDBACK_LIST_LIMIT - 1));
    expect(out).not.toContain('tests/f2p.py::test_case_' + FEEDBACK_LIST_LIMIT + ',');
    expect(out).toContain('(+2480 more)');
    expect(out).toContain('(+4980 more)');
    expect(out).toContain('(+980 more)');
    expect(out).toContain('(+380 more)');
    expect(out).toContain('commit abcdef123456');
    expect(Buffer.byteLength(out, 'utf8')).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);

    const adv = {
      ...giant,
      f2p: { passed: false, failing: Array.from({ length: 100 }, (_, i) => 'λ'.repeat(2000) + i) },
      p2p: { new_failures: Array.from({ length: 100 }, (_, i) => 'é'.repeat(2000) + i), deleted: [], reruns: 0 },
      conventions: { c: { pass: false, rules: Array.from({ length: 100 }, (_, i) => '中'.repeat(2000) + i) } },
    } as unknown as WeekGrade;
    const bounded = feedback(prev, adv);
    expect(Buffer.byteLength(bounded, 'utf8')).toBeLessThanOrEqual(FEEDBACK_MAX_BYTES);
    expect(bounded).toContain('Feedback on ticket 5');
    expect(bounded).toContain('commit abcdef123456');
  });

  test('HE-WEEK-007: mounted instruction.md bind config and Harbor 0.24.0 Claude Code & Codex launch command rewrites handle 250KB instructions', () => {
    const mountsCc = weekMounts({ work: '/w', home: '/h', instructionFile: '/rec/instruction.md' });
    expect(mountsCc).toEqual([
      { type: 'bind', source: '/w', target: '/work' },
      { type: 'bind', source: '/h', target: '/root' },
      { type: 'bind', source: '/rec/instruction.md', target: WEEK_INSTRUCTION_PATH, read_only: true },
    ]);
    expect(weekMounts({ work: '/w', home: '/h', instructionFile: null }).length).toBe(2);

    const py = [
      'import json, shlex, sys',
      'sys.path.insert(0, sys.argv[1])',
      'import week_arms as wk',
      'big = ("Fix bug " + "a" * 200 + " \\"quote\\" \'sq\' 2>&1 </dev/null | tee /fake\\n") * 1100',
      'assert len(big) > 250_000',
      'v = "harbor_claude_code_instruction_0123456789abcdef0123456789abcdef"',
      'ev = v.upper()',
      'cc_cmd = f\'export PATH="$HOME/.local/bin:$PATH"; {v}="${ev}"; unset {ev}; printf "%s" "${v}" | claude --verbose --output-format=stream-json --print 2>&1 | tee /logs/agent/claude-code.txt\'',
      'cc_out, cc_env = wk.rewrite_instruction_exec("claude-code", cc_cmd, {"CLAUDE_CONFIG_DIR": "/root/.claude", ev: big})',
      'assert ev not in cc_env and cc_env["CLAUDE_CONFIG_DIR"] == "/root/.claude"',
      'assert "cat /run/he-week/instruction.md | claude --verbose --output-format=stream-json" in cc_out',
      'assert len(cc_out) < 400',
      'cx_cmd = "if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; codex exec --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check --model gpt-6.2-sol --json --enable unified_exec -- " + shlex.quote(big) + " 2>&1 </dev/null | tee /logs/agent/codex.txt"',
      'cx_out, cx_env = wk.rewrite_instruction_exec("codex", cx_cmd, {"CODEX_HOME": "/root/.codex"})',
      'assert " - < /run/he-week/instruction.md 2>&1 | tee /logs/agent/codex.txt" in cx_out',
      'assert "</dev/null" not in cx_out and len(cx_out) < 400 and cx_env == {"CODEX_HOME": "/root/.codex"}',
      'for h, bad_cmd, bad_env in [("claude-code", "claude --print", {}), ("codex", "codex exec --json", {})]:',
      '    try:',
      '        wk.rewrite_instruction_exec(h, bad_cmd, bad_env)',
      '        raise AssertionError("expected refusal")',
      '    except wk.WeekRefused as e:',
      '        assert e.code == "HE-WEEK-007"',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('fresh-VM --phase rest allows disjoint windows on a new host while blocking mid-week-run cross-machine moves', () => {
    const root = makeTmp('week-rest-host-');
    const runRoot = join(root, 'run1');
    const shardDir = join(runRoot, 'shards', 's1');
    mkdirSync(shardDir, { recursive: true });
    const manifestFile = join(shardDir, 'manifest.json');
    const base = {
      manifestFile, runRoot, runId: 'run1', shard: 's1', preregFile: '/p.json', preregSha: 'sha1',
      commit: 'a'.repeat(40), dirty: false, uncounted: null, fake: false,
    };

    const goBound: WeekGo = {
      schema: 'week-look-go/1', run_id: 'run1', prereg_sha256: 'sha1', look_tickets: 10,
      decisions: { 'anthropic:claude-opus-5-5': 'continue' }, meter_usd: 100, projection_usd: 200, all_in_stop_usd: 500,
      written_at: '2026-12-05T00:00:00Z', commit: 'a'.repeat(40), dirty: false, uncounted: null, fake_upstream: false, look_metered_usd: 95,
    };

    const freshManifest = join(shardDir, 'manifest-fresh.json');
    // Fresh rest VM without copied look manifest MUST bind look commit/mode via --go receipt.
    expect(() => reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-rest-1', phase: 'rest', resume: false, weekRuns: ['c/w16/r1'] })).toThrow('HE-WEEK-002');
    expect(() => reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-rest-1', phase: 'rest', resume: false, weekRuns: ['c/w16/r1'], go: { ...goBound, commit: 'b'.repeat(40) } })).toThrow('HE-WEEK-002');
    expect(() => reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-rest-1', phase: 'rest', resume: false, weekRuns: ['c/w16/r1'], go: { ...goBound, uncounted: 'smoke' } })).toThrow('HE-WEEK-002');

    const rFresh = reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-rest-1', phase: 'rest', resume: false, weekRuns: ['c/w16/r1', 'c/w17/r1'], go: goBound });
    expect(rFresh.action).toBe('phase_rest');
    expect(rFresh.manifest.machine).toBe('vm-rest-1');
    expect(rFresh.manifest.week_run_machines).toEqual({ 'c/w16/r1': 'vm-rest-1', 'c/w17/r1': 'vm-rest-1' });
    expect(reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-rest-1', phase: 'rest', resume: true, weekRuns: ['c/w16/r1', 'c/w17/r1'], go: goBound }).action).toBe('resume');
    expect(() => reconcileShardManifest({ ...base, manifestFile: freshManifest, machine: 'vm-other', phase: 'rest', resume: true, weekRuns: ['c/w16/r1', 'c/w17/r1'], go: goBound })).toThrow('HE-WEEK-002');

    reconcileShardManifest({ ...base, machine: 'vm-look', phase: 'look', resume: false, weekRuns: ['c/w01/r1', 'c/w02/r1'] });
    const rDisjoint = reconcileShardManifest({ ...base, machine: 'vm-rest-2', phase: 'rest', resume: true, weekRuns: ['c/w16/r1', 'c/w17/r1'], go: goBound });
    expect(rDisjoint.action).toBe('phase_rest');
    expect(rDisjoint.manifest.machine).toBe('vm-look');
    expect(rDisjoint.manifest.rest_machine).toBe('vm-rest-2');
    expect(rDisjoint.manifest.week_run_machines).toEqual({ 'c/w01/r1': 'vm-look', 'c/w02/r1': 'vm-look', 'c/w16/r1': 'vm-rest-2', 'c/w17/r1': 'vm-rest-2' });

    expect(() => reconcileShardManifest({ ...base, machine: 'vm-rest-2', phase: 'look', resume: true, weekRuns: ['c/w01/r1'] })).toThrow('HE-WEEK-002');
    expect(() => reconcileShardManifest({ ...base, machine: 'vm-rest-2', commit: 'b'.repeat(40), phase: 'rest', resume: true, weekRuns: ['c/w16/r1'], go: goBound })).toThrow('HE-WEEK-002');

    const wrDir = join(runRoot, 'c', 'w18', 'r1');
    mkdirSync(wrDir, { recursive: true });
    writeFileSync(join(wrDir, 'week-run.json'), JSON.stringify({ week_run: 'c/w18/r1', machine: 'vm-prior' }));
    expect(() => reconcileShardManifest({ ...base, manifestFile: join(shardDir, 'manifest-3.json'), machine: 'vm-new', phase: 'rest', resume: false, weekRuns: ['c/w18/r1'], go: goBound })).toThrow('HE-WEEK-002');

    // Run-wide metered spend stop carry-forward on fresh rest VM without double counting local look files.
    const halfWay = new Set(['c/w01/r1', 'c/w02/r1']);
    const goNoMetered: WeekGo = { ...goBound };
    delete goNoMetered.look_metered_usd;
    expect(() => effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goNoMetered, runSpendStopUsd: 100 })).toThrow('HE-WEEK-012');
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goBound, runSpendStopUsd: 100 })).toBe(95);
    const restUsage = join(runRoot, 'c', 'w16', 'r1', 'records');
    mkdirSync(restUsage, { recursive: true });
    writeFileSync(join(restUsage, 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: 12 }) + '\n');
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goBound, runSpendStopUsd: 100 })).toBe(107);
    const lookUsage = join(runRoot, 'c', 'w01', 'r1', 'records');
    mkdirSync(lookUsage, { recursive: true });
    writeFileSync(join(lookUsage, 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: 95 }) + '\n');
    // Partial local look (only 1 of 2 look week-runs present) without look_metered_usd MUST fail closed with HE-WEEK-012.
    expect(() => effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goNoMetered, runSpendStopUsd: 100, runId: 'run1' })).toThrow('HE-WEEK-012');
    // Same-machine look files present with go.look_metered_usd: must NOT double-count (95 + 12 = 107, not 202).
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goBound, runSpendStopUsd: 100, runId: 'run1' })).toBe(107);
    // Durable SQLite ledger total overrides missing/understated usage-log lines in run-wide spend stop.
    // The ledger sits where startServices puts it: <run>/shards/<shard>/ledger.sqlite.
    const ledgerFile = join(runRoot, 'shards', 's1', 'ledger.sqlite');
    const leaseRest = BudgetRun.openLease({ runId: 'run1:c:w17:r1', leaseUsd: 50, ledgerPath: ledgerFile, maxOutputTokens: 128_000 });
    const eid = leaseRest.reserve(30, 'req-without-log-line');
    leaseRest.settle(eid, { usd: 25 });
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goBound, runSpendStopUsd: 100, runId: 'run1' })).toBe(132);
    // Complete local look coverage (both c/w01/r1 and c/w02/r1 present) works even without look_metered_usd.
    const look2 = join(runRoot, 'c', 'w02', 'r1', 'records');
    mkdirSync(look2, { recursive: true });
    writeFileSync(join(look2, 'proxy-usage.ndjson'), JSON.stringify({ actual_usd: 5 }) + '\n');
    // Usage logs alone are not complete look records: each look week-run's trials.jsonl must be there with a trial.
    expect(() => effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goNoMetered, runSpendStopUsd: 100, runId: 'run1' })).toThrow('HE-WEEK-012');
    for (const recDir of [lookUsage, look2]) writeFileSync(join(recDir, 'trials.jsonl'), JSON.stringify({ k: 1, status: 'scored' }) + '\n');
    expect(effectiveRunSpend(runRoot, { phase: 'rest', halfWay, go: goNoMetered, runSpendStopUsd: 100, runId: 'run1' })).toBe(137);
  });

  test('an existing shard manifest must be this run and shard\'s own (schema, run_id, shard), and disjoint rest week-runs join only a look manifest', () => {
    const root = makeTmp('week-manifest-id-');
    const runRoot = join(root, 'run1');
    const file = (shard: string) => { mkdirSync(join(runRoot, 'shards', shard), { recursive: true }); return join(runRoot, 'shards', shard, 'manifest.json'); };
    const base = { runRoot, runId: 'run1', preregFile: '/p.json', preregSha: 'sha1', commit: 'a'.repeat(40), dirty: false, uncounted: null, fake: false };
    const go: WeekGo = {
      schema: 'week-look-go/1', run_id: 'run1', prereg_sha256: 'sha1', look_tickets: 10, decisions: { 'anthropic:claude-opus-5-5': 'continue' }, meter_usd: 100, projection_usd: 200,
      all_in_stop_usd: 500, written_at: '2026-12-05T00:00:00Z', commit: 'a'.repeat(40), dirty: false, uncounted: null, fake_upstream: false,
    };
    // Shard A starts its rest half on a fresh VM: its manifest is a rest manifest labelled sA.
    const a = reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a', phase: 'rest', resume: false, weekRuns: ['c/w16/r1'], go });
    expect(a.manifest).toMatchObject({ schema: 'week-shard-manifest/1', run_id: 'run1', shard: 'sA', phase: 'rest' });
    // That file copied into shard B's folder is not B's manifest: refused on a start and on a resume, and left as it was.
    const copied = readFileSync(file('sA'), 'utf8');
    writeFileSync(file('sB'), copied);
    const startB = { ...base, manifestFile: file('sB'), shard: 'sB', machine: 'vm-b', phase: 'rest' as const, weekRuns: ['d/w16/r1'], go };
    expect(() => reconcileShardManifest({ ...startB, resume: false })).toThrow('HE-WEEK-002');
    expect(() => reconcileShardManifest({ ...startB, resume: false })).toThrow('is the manifest of shard sA, not sB');
    expect(() => reconcileShardManifest({ ...startB, resume: true })).toThrow('is the manifest of shard sA, not sB');
    expect(readFileSync(file('sB'), 'utf8')).toBe(copied);
    // Another run's manifest, and a file that is not a shard manifest at all.
    writeFileSync(file('sB'), JSON.stringify({ ...a.manifest, shard: 'sB', run_id: 'run0' }));
    expect(() => reconcileShardManifest({ ...startB, resume: false })).toThrow('is the manifest of run run0, not run1');
    for (const notManifest of [{ ...a.manifest, shard: 'sB', schema: 'week-look-go/1' }, { commit: base.commit, dirty: false, fake_upstream: false, prereg_sha256: 'sha1', week_runs: [] }, [], null]) {
      writeFileSync(file('sB'), JSON.stringify(notManifest));
      expect(() => reconcileShardManifest({ ...startB, resume: true })).toThrow('is not a week-shard-manifest/1 file');
      expect(readFileSync(file('sB'), 'utf8')).toBe(JSON.stringify(notManifest));
    }
    // The shard's own rest manifest takes no further disjoint week-runs, and neither does a manifest of a start with no phase.
    expect(() => reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a2', phase: 'rest', resume: false, weekRuns: ['c/w17/r1'], go })).toThrow('disjoint --phase rest week-runs join only a look manifest');
    expect(() => reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a2', phase: 'rest', resume: true, weekRuns: ['c/w17/r1'], go })).toThrow('HE-WEEK-002');
    expect(readFileSync(file('sA'), 'utf8')).toBe(copied);
    expect(reconcileShardManifest({ ...base, manifestFile: file('sC'), shard: 'sC', machine: 'vm-c', phase: null, resume: false, weekRuns: ['c/w01/r1'] }).manifest.phase).toBe('all');
    expect(() => reconcileShardManifest({ ...base, manifestFile: file('sC'), shard: 'sC', machine: 'vm-c2', phase: 'rest', resume: true, weekRuns: ['c/w16/r1'], go })).toThrow('was written by a --phase all start');
    // The shard's own rest week-runs still resume on their machine.
    expect(reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a', phase: 'rest', resume: true, weekRuns: ['c/w16/r1'], go }).action).toBe('resume');
    // A look manifest of the same run and shard (and an older one with no phase field) is joined as before.
    reconcileShardManifest({ ...base, manifestFile: file('sD'), shard: 'sD', machine: 'vm-look', phase: 'look', resume: false, weekRuns: ['c/w01/r1'] });
    const joined = reconcileShardManifest({ ...base, manifestFile: file('sD'), shard: 'sD', machine: 'vm-rest', phase: 'rest', resume: false, weekRuns: ['c/w16/r1'], go });
    expect(joined.action).toBe('phase_rest');
    expect(joined.manifest).toMatchObject({ shard: 'sD', phase: 'look', machine: 'vm-look', rest_machine: 'vm-rest', week_runs: ['c/w01/r1', 'c/w16/r1'] });
    const legacy = { ...reconcileShardManifest({ ...base, manifestFile: file('sE'), shard: 'sE', machine: 'vm-look', phase: 'look', resume: false, weekRuns: ['c/w02/r1'] }).manifest };
    delete legacy.phase;
    writeFileSync(file('sE'), JSON.stringify(legacy));
    expect(reconcileShardManifest({ ...base, manifestFile: file('sE'), shard: 'sE', machine: 'vm-rest', phase: 'rest', resume: false, weekRuns: ['c/w17/r1'], go }).action).toBe('phase_rest');
    // A fresh rest VM manifest never lets --resume --phase look rerun look week-runs absent from its manifest.
    expect(() => reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a', phase: 'look', resume: true, weekRuns: ['c/w01/r1'] })).toThrow('HE-WEEK-002');
    expect(() => reconcileShardManifest({ ...base, manifestFile: file('sA'), shard: 'sA', machine: 'vm-a', phase: 'look', resume: true, weekRuns: ['c/w01/r1'] })).toThrow('is not in shard sA manifest');
  });

  test('spendOf survives a torn usage line with a durable ledger, ignores non-numeric actual_usd, and resolveLeaseMaxOutputTokens preserves resumed Gemini caps', () => {
    const d = makeTmp('week-spend-cap-');
    const ledger = join(d, 'ledger.sqlite');
    const usage = join(d, 'proxy-usage.ndjson');
    const runId = 'run-res:gem:w1:r1';
    const lease = BudgetRun.openLease({ runId, leaseUsd: 20, ledgerPath: ledger, maxOutputTokens: 128_000 });
    const rid = lease.reserve(5, 'ticket-1');
    lease.settle(rid, { usd: 3.5 });
    // Torn trailing line and non-numeric actual_usd never throw SyntaxError or produce NaN when a ledger exists.
    writeFileSync(usage, [
      JSON.stringify({ key: 't1', outcome: 'forwarded', actual_usd: 1.5 }),
      JSON.stringify({ key: 't1', outcome: 'refused', actual_usd: 'not-a-number' }),
      '{"key":"t1","actual_usd":9.9',
    ].join('\n'));
    expect(spendOf({ usage, ledger, leaseRun: runId })).toBeCloseTo(3.5, 9);
    expect(usageOf({ usage }, 't1').usage).toMatchObject({ requests: 1, usd: 1.5 });
    // Without a ledger, a torn usage log still fails closed with HE-WEEK-009.
    expect(() => spendOf({ usage, ledger: join(d, 'missing.sqlite'), leaseRun: runId })).toThrow('HE-WEEK-009');
    // Resuming a legacy 128000-cap Gemini lease keeps 128000; fresh Gemini leases use the pin's 65536.
    const pinModels = { 'google:gemini-4-carbon': { max_output_tokens: 65536 }, 'anthropic:claude-opus-5-5': { max_output_tokens: 128000 } };
    expect(resolveLeaseMaxOutputTokens({ ledger, leaseRun: runId, fresh: false, cellModel: 'google:gemini-4-carbon', pinModels })).toBe(128_000);
    expect(resolveLeaseMaxOutputTokens({ ledger, leaseRun: runId, fresh: true, cellModel: 'google:gemini-4-carbon', pinModels })).toBe(65_536);
  });

  test('week-pilot-evidence.py tightens Codex & Claude gstack activation without false-matching incidental path mentions', () => {
    const py = [
      'import importlib.util, sys',
      'spec = importlib.util.spec_from_file_location("wpe", sys.argv[1])',
      'wpe = importlib.util.module_from_spec(spec); spec.loader.exec_module(wpe)',
      'neg = [',
      '  ("exec_command", {"cmd": "rg --files /opt/gstack-bundle"}),' ,
      '  ("exec_command", {"cmd": "rg --files --glob \'!/opt/gstack-bundle\' ."}),' ,
      '  ("exec_command", {"cmd": "ls -la /opt/gstack-bundle/gstack"}),' ,
      '  ("exec_command", {"cmd": "rg -n gstack src/"}),' ,
      '  ("Bash", {"command": "git commit -m \\"mention gstack in note\\""}),' ,
      '  ("Bash", {"command": "bun run /opt/gstack-bundle/gstack/bin/gstack-gbrain-sync.ts --full"}),' ,
      '  ("exec_command", {"cmd": "gbrain sources list --json # gstack-code-repo-123"}),' ,
      '  ("Skill", {"skill": "setup-gbrain"}),' ,
      '  ("Skill", {"skill": "local-project-skill"}),' ,
      '  ("Read", {"file_path": "/root/.claude/skills/local-project-skill/SKILL.md"}),' ,
      '  ("Read", {"file_path": "/root/.codex/skills/.system/helper/SKILL.md"}),' ,
      '  ("Read", {"file_path": "/root/.agents/skills/gstack-setup-gbrain/SKILL.md"}),' ,
      '  ("Bash", {"command": "grep -F \'.claude/skills/review/SKILL.md\' build.log"}),' ,
      '  ("Bash", {"command": "grep -F \'/opt/gstack-bundle/gstack/review/SKILL.md\' README.md"}),' ,
      '  ("Bash", {"command": "grep -e \'.claude/skills/review/SKILL.md\' build.log"}),' ,
      '  ("exec_command", {"cmd": "rg -- \'.claude/skills/gstack/review/SKILL.md\' src/"}),' ,
      ']',
      'pos = [',
      '  ("exec_command", {"cmd": "sed -n \'1,200p\' /root/.agents/skills/gstack-review/SKILL.md"}),' ,
      '  ("exec_command", {"cmd": "cat ~/.codex/skills/gstack-build-check/SKILL.md"}),' ,
      '  ("exec_command", {"cmd": "cat .agents/skills/gstack/learn/SKILL.md"}),' ,
      '  ("exec", {"input": "await tools.exec_command({ cmd: \'cat /root/.agents/skills/gstack-review/SKILL.md\' })"}),' ,
      '  ("exec", "await tools.exec_command({ cmd: \'cat /root/.agents/skills/gstack-review/SKILL.md\' })"),' ,
      '  ("exec_command", {"cmd": "/root/.agents/skills/gstack/bin/gstack-learnings-search --query pytest"}),' ,
      '  ("Bash", {"command": "gstack-review-log --json"}),' ,
      '  ("Skill", {"skill": "review"}),' ,
      '  ("Skill", {"skill": "gstack-build-check"}),' ,
      '  ("Read", {"file_path": "/root/.claude/skills/gstack/review/SKILL.md"}),' ,
      '  ("Read", {"file_path": "/root/.claude/skills/build-check/SKILL.md"}),' ,
      '  ("Bash", {"command": "grep -n rubric /root/.claude/skills/gstack/review/SKILL.md"}),' ,
      '  ("exec_command", {"cmd": "rg -e checklist /opt/gstack-bundle/gstack/review"}),' ,
      ']',
      'for fn, a in neg: assert not wpe.is_gstack_activation(fn, a), f"false positive: {fn} {a}"',
      'for fn, a in pos: assert wpe.is_gstack_activation(fn, a), f"false negative: {fn} {a}"',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor/week-pilot-evidence.py')]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('week_arms.py runs gbrain embed --stale strictly after --code-only on t1 with a >=95% coverage gate before --incremental on t2+', () => {
    for (const h of ['claude-code', 'codex', 'gemini-cli'] as const) {
      for (const arm of ['gbrain', 'both'] as const) {
        const s = sh(['python3', join(REPO, 'scripts/frontier-harbor/week_arms.py'), 'setup', h, arm, '1']);
        expect(s.code).toBe(0);
        expect(sh(['bash', '-n'], undefined, s.out).code).toBe(0);
        expect(s.out).not.toContain('gbrain import "$(pwd)"');
        const codeOnlyIdx = s.out.indexOf('gstack-gbrain-sync.ts" --code-only');
        const embedIdx = s.out.indexOf('gbrain embed --stale --yes');
        const covGateIdx = s.out.indexOf('fail 6 gbrain-embed-coverage');
        const incrIdx = s.out.indexOf('gstack-gbrain-sync.ts" --incremental');
        expect(codeOnlyIdx).toBeGreaterThan(0);
        expect(embedIdx).toBeGreaterThan(codeOnlyIdx);
        expect(covGateIdx).toBeGreaterThan(embedIdx);
        expect(incrIdx).toBeGreaterThan(covGateIdx);
      }
    }
  });

  test('R150 Gemini 4 Neon week-wiring: week_arms.py, week.ts, week-plan.ts, and week-pilot-evidence.py', () => {
    // 1. week_arms.py renders valid bash for all 5 Gemini CLI arms, with MCP + GEMINI.md + --host gemini
    for (const arm of ['plain', 'plain-told', 'gstack', 'gbrain', 'both'] as const) {
      const s = sh(['python3', join(REPO, 'scripts/frontier-harbor/week_arms.py'), 'setup', 'gemini-cli', arm, '1']);
      expect(s.code).toBe(0);
      expect(sh(['bash', '-n'], undefined, s.out).code).toBe(0);
      expect(s.out).toContain('mkdir -p "$GEMINI_HOME" || fail 6 gemini-home');
      expect(s.out).toContain('$HOME/.gemini/skills/gstack');
      if (arm === 'gstack' || arm === 'both') {
        expect(s.out).toContain('./setup --host gemini');
        expect(s.out).toContain('told-skill-gstack-build-check-missing');
        expect(s.out).toContain('told-skill-gstack-review-missing');
        expect(s.out).toContain('told-skill-gstack-learn-missing');
      }
      if (arm === 'gbrain' || arm === 'both') {
        expect(s.out).toContain('mcp-setup-gemini-cli');
        expect(s.out).toContain('<!-- gbrain:brain-first:begin -->');
        expect(s.out).not.toContain('for F in GEMINI.md; do');
        expect(s.out).toContain('"$GEMINI_HOME/GEMINI.md"');
        expect(s.out).toContain('info/exclude');
        expect(s.out).toContain('fail 6 gemini-md-dirty');
        expect(s.out).toContain('grep -q \'"gbrain"\' "$GEMINI_HOME/settings.json"');
      }
    }

    // 2. gemini_extras preserves non-overridden top-level settings (e.g. hooks) alongside mcpServers with per-ticket OpenAI embedding env, and rewrite_instruction_exec handles gemini --yolo
    const py = [
      'import json, sys; sys.path.insert(0, sys.argv[1]); import week_arms as wk',
      'base = json.dumps({"hooks": {"PreToolUse": [{"command": "check.sh"}]}, "mcpServers": {"gbrain": {"command": "/root/.local/bin/gbrain", "args": ["serve", "--surface", "starter", "--advertise", "verbs"], "trust": True}}})',
      'ext = wk.gemini_extras(base, {"OPENAI_API_KEY": "tok-123", "OPENAI_BASE_URL": "http://172.17.0.1:8790/t1/openai/v1"})',
      'assert ext["hooks"] == {"PreToolUse": [{"command": "check.sh"}]}',
      'assert ext["mcpServers"]["gbrain"]["trust"] is True',
      'assert ext["mcpServers"]["gbrain"]["env"] == {"OPENAI_API_KEY": "tok-123", "OPENAI_BASE_URL": "http://172.17.0.1:8790/t1/openai/v1"}',
      'hooks_only = wk.gemini_extras(json.dumps({"hooks": {"Stop": [{"command": "stop.sh"}]}}), {"OPENAI_API_KEY": "x"})',
      'assert hooks_only == {"hooks": {"Stop": [{"command": "stop.sh"}]}}',
      'assert wk.gemini_extras("{}", {"OPENAI_API_KEY": "x"}) == {}',
      'big = "x" * 250000',
      'gm_cmd = f"mkdir -p /logs/agent; if [ -s ~/.nvm/nvm.sh ]; then . ~/.nvm/nvm.sh; fi; gemini --yolo --model=harbor-gemini-4-neon-high --prompt=\x27{big}\x27 2>&1 </dev/null | stdbuf -oL tee /logs/agent/gemini-cli.txt"',
      'out_cmd, out_env = wk.rewrite_instruction_exec("gemini-cli", gm_cmd, {"GEMINI_CLI_TRUST_WORKSPACE": "true"})',
      'assert len(out_cmd) < 400 and "--prompt=\x27\x27 < /run/he-week/instruction.md 2>&1 | stdbuf -oL tee /logs/agent/gemini-cli.txt" in out_cmd',
      'assert out_env == {"GEMINI_CLI_TRUST_WORKSPACE": "true"}',
      'try:',
      '    wk.rewrite_instruction_exec("gemini-cli", "gemini --yolo --model=x", {})',
      '    raise SystemExit("expected HE-WEEK-007")',
      'except wk.WeekRefused as e:',
      '    assert e.code == "HE-WEEK-007"',
      'print("ok")',
    ].join('\n');
    const rPy = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(rPy.code).toBe(0);
    expect(rPy.out.trim()).toBe('ok');

    // 3. weekHarnessDockerfile installs @google/gemini-cli when given, MEMORY_FILES/KEPT carry GEMINI.md + .gemini/, and loadWeekPlan accepts gemini-cli
    const df = weekHarnessDockerfile('week-window-x:abc', { 'claude-code': '2.1.322', codex: '0.172.0', 'gemini-cli': '0.68.0' });
    expect(df).toContain('@google/gemini-cli@0.68.0');
    const rst = resetScript({ workRoot: '/work', repo: 'r', bundle: '/b', carry: '/c', branch: 'main', base: 'a'.repeat(40), prev: null, origin: 'https://example/r.git', later: [] });
    expect(rst).toContain('GEMINI.md');
    expect(rst).toContain("'/.gemini/'");
    expect(instruction({ harness: 'gemini-cli', arm: 'gstack', ticket: ticket(1), total: 2, text: 'Fix it.', feedback: null })).toContain('gstack-build-check');
    expect(instruction({ harness: 'gemini-cli', arm: 'plain-told', ticket: ticket(1), total: 2, text: 'Fix it.', feedback: null })).toContain('GEMINI.md');
    const gpDir = mkdtempSync(join(tmpdir(), 'wk-gemini-plan-'));
    try {
      const wDir = join(gpDir, 'win');
      mkdirSync(join(wDir, 'tests/hidden'), { recursive: true });
      writeFileSync(join(wDir, 'Dockerfile'), 'FROM scratch\n');
      writeFileSync(join(wDir, 't1.md'), 'Fix bug\n');
      writeFileSync(join(wDir, 'tests/test.sh'), '#!/bin/sh\n');
      writeFileSync(join(wDir, 'tests/hidden/t.txt'), 'ok\n');
      mkdirSync(join(wDir, 'bundles'), { recursive: true });
      writeFileSync(join(wDir, 'bundles/b1.bundle'), 'x');
      writeFileSync(join(wDir, 'window.json'), JSON.stringify({
        window: 'w1', repo: 'o/r', url: 'https://example/r.git', licence: 'MIT', kind: 'Go tool', workdir: '/work/r',
        image: { recipe: 'Dockerfile' }, install: 'true',
        tickets: [{ k: 1, ticket_id: 'w1-t1', base_commit: 'a'.repeat(40), merge_commit: 'b'.repeat(40), instruction_ref: 't1.md', hidden_test_files: ['hidden/t.txt'], f2p: ['t1'], p2p_cmd: 'true' }],
      }));
      const pf = join(gpDir, 'prereg.json');
      writeFileSync(pf, JSON.stringify({
        schema: 'frontier-harbor-week/1', run_id: 'gm-week-test', pin: WEEK_PIN,
        windows: [{ id: 'w1', dir: wDir }], runs_per_window: 1,
        cells: [
          { id: 'gm-neon-plain', harness: 'gemini-cli', model: 'google:gemini-4-neon', arm: 'plain', lease_usd: 4 },
          { id: 'gm-neon-both', harness: 'gemini-cli', model: 'google:gemini-4-neon', arm: 'both', lease_usd: 6 },
        ],
        lease_usd_per_week_run: 0, cap_usd: 10, reserve_usd: 0, agent_timeout_sec: 1800, verifier_timeout_sec: 1800,
        shards: [{ name: 's1', week_runs: ['gm-neon-plain/w1/r1', 'gm-neon-both/w1/r1'] }],
      }));
      const loaded = loadWeekPlan(pf);
      expect(loaded.prereg.cells.map((c) => c.harness)).toEqual(['gemini-cli', 'gemini-cli']);
    } finally {
      rmSync(gpDir, { recursive: true, force: true });
    }

    // 4. week-pilot-evidence.py detects Gemini CLI activate_skill, run_shell_command, .gemini/skills/, and mcp_gbrain_*
    const evPy = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("wpe", sys.argv[1])',
      'wpe = importlib.util.module_from_spec(spec); spec.loader.exec_module(wpe)',
      'assert wpe.is_gstack_activation("activate_skill", {"name": "gstack-review"})',
      'assert wpe.is_gstack_activation("activate_skill", {"name": "gstack-build-check"})',
      'assert not wpe.is_gstack_activation("activate_skill", {"name": "gstack-setup-gbrain"})',
      'assert wpe.is_gstack_activation("read_file", {"file_path": "/root/.gemini/skills/gstack-learn/SKILL.md"})',
      'assert wpe.is_gstack_activation("read_many_files", {"paths": ["README.md", "/root/.gemini/skills/gstack-review/SKILL.md"]})',
      'assert wpe.is_gstack_activation("read_many_files", {"include": ["/root/.gemini/skills/gstack-learn/sections/rubric.md"]})',
      'assert not wpe.is_gstack_activation("read_many_files", {"paths": ["README.md", "/root/.gemini/skills/gstack-setup-gbrain/SKILL.md"]})',
      'assert wpe.is_gstack_activation("run_shell_command", {"command": "cat ~/.gemini/skills/gstack-review/SKILL.md"})',
      'assert wpe.is_gstack_activation("grep_search", {"path": "/root/.gemini/skills/gstack-review"})',
      'assert not wpe.is_gstack_activation("run_shell_command", {"command": "ls /root/.gemini/skills/gstack-review"})',
      'assert wpe.GBRAIN.search("mcp_gbrain_recall") and wpe.GBRAIN_CALL.search("mcp_gbrain_recall")',
      'assert "activate_skill" in wpe._SKILL_TOOLS',
      'assert wpe._parse_sync_memory_imported("  OK    code         synced repo\\n") is None',
      'assert wpe._parse_sync_memory_imported("  OK    memory       gbrain import: 1 imported, 0 unchanged, 0 failed (4.3s)\\n") == 1',
      'assert wpe._parse_sync_memory_imported("  OK    memory       gbrain import: 0 imported, 2 unchanged, 0 failed (0.3s)\\n") == 0',
      'assert wpe._parse_sync_memory_imported("  OK    memory       ingest pass complete (0.1s)\\n") is None',
      'print("ok")',
    ].join('\n');
    const rEv = sh(['python3', '-c', evPy, join(REPO, 'scripts/frontier-harbor/week-pilot-evidence.py')]);
    expect(rEv.code).toBe(0);
    expect(rEv.out.trim()).toBe('ok');

    // 5. FrontierGeminiCli week guards: _exec scopes session copy with -newer once, and install() enforces pinned version (HE-WEEK-005)
    const agentsPy = [
      'import asyncio, sys, tempfile, types',
      'sys.path.insert(0, sys.argv[1])',
      'sys.path.insert(0, sys.argv[2])',
      'import agents, week_arms as wk',
      'class FakeEnv:',
      '    def __init__(self, version_out="0.68.0"):',
      '        self.cmds = []',
      '        self.version_out = version_out',
      '    async def exec(self, command, **kw):',
      '        self.cmds.append(command)',
      '        out = self.version_out if command == "gemini --version" else ""',
      '        return types.SimpleNamespace(return_code=0, stdout=out, stderr="")',
      'async def main():',
      '    with tempfile.TemporaryDirectory() as d:',
      '        week = {"arm": "plain", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-07T00:00:00Z"}',
      '        a = agents.FrontierGeminiCli(logs_dir=d, model_name="google/gemini-4-neon", version="0.68.0", week=week)',
      '        a._version = "0.68.0"',
      '        env = FakeEnv("warning: deprecation\\n0.68.0\\n")',
      '        # _exec adds -newer <LOGS>/.launch before -printf exactly once, and leaves already-scoped or unrelated commands alone',
      `        find_cmd = "find ~/.gemini/tmp -type f -printf '%T@ %p\\n' | sort -n | tail -1"`,
      '        await a._exec(env, find_cmd)',
      '        assert len(env.cmds) == 1',
      '        assert env.cmds[0].count(f"-newer {wk.LOGS}/.launch -printf ") == 1, env.cmds[0]',
      `        scoped_cmd = f"find ~/.gemini/tmp -type f -newer {wk.LOGS}/.launch -printf '%T@ %p\\n'"`,
      '        await a._exec(env, scoped_cmd)',
      '        assert env.cmds[1] == scoped_cmd, env.cmds[1]',
      '        await a._exec(env, "echo hello")',
      '        assert env.cmds[2] == "echo hello"',
      '        # install() accepts matching version (last non-empty line) without calling super().install()',
      '        super_called = []',
      '        orig_install = getattr(agents.GeminiCli, "install", None)',
      '        async def spy_install(self, e): super_called.append(True)',
      '        agents.GeminiCli.install = spy_install',
      '        try:',
      '            await a.install(env)',
      '            assert not super_called, "week install() should not invoke super().install()"',
      '            assert env.cmds[-1] == "gemini --version"',
      '            bad_env = FakeEnv("warning: deprecation\\n0.67.0\\n")',
      '            try:',
      '                await a.install(bad_env)',
      '                raise AssertionError("expected WeekRefused HE-WEEK-005")',
      '            except wk.WeekRefused as e:',
      '                assert e.code == "HE-WEEK-005" and "0.67.0" in str(e) and "0.68.0" in str(e), str(e)',
      '            # _build_settings_config preserves persisted hooks/mcpServers while Harbor + frontier_settings take precedence',
      '            orig_build = getattr(agents.GeminiCli, "_build_settings_config", None)',
      '            agents.GeminiCli._build_settings_config = lambda self, model=None, auth_type=None: ({"tools": {"exclude": ["google_web_search", "web_fetch"]}, "privacy": {"usageStatisticsEnabled": True}}, "harbor-gemini-4-neon-high")',
      '            try:',
      '                a._frontier_week_gemini = {"hooks": {"Stop": [{"command": "h.sh"}]}, "mcpServers": {"gbrain": {"trust": True}}, "tools": {"exclude": []}, "privacy": {"usageStatisticsEnabled": True}}',
      '                merged, alias = a._build_settings_config("gemini-4-neon", "api-key")',
      '                assert alias == "harbor-gemini-4-neon-high"',
      '                assert merged["hooks"] == {"Stop": [{"command": "h.sh"}]}',
      '                assert merged["mcpServers"] == {"gbrain": {"trust": True}}',
      '                assert merged["tools"]["exclude"] == ["google_web_search", "web_fetch"]',
      '                assert merged["privacy"]["usageStatisticsEnabled"] is False',
      '            finally:',
      '                if orig_build is None: delattr(agents.GeminiCli, "_build_settings_config")',
      '                else: agents.GeminiCli._build_settings_config = orig_build',
      '            # Non-week GeminiCli delegates to super().install()',
      '            b = agents.FrontierGeminiCli(logs_dir=d, model_name="google/gemini-4-neon", version="0.68.0")',
      '            b._version = "0.68.0"',
      '            await b.install(env)',
      '            assert super_called == [True]',
      '        finally:',
      '            if orig_install is None: delattr(agents.GeminiCli, "install")',
      '            else: agents.GeminiCli.install = orig_install',
      'asyncio.run(main())',
      'print("ok")',
    ].join('\n');
    const rAg = sh(['python3', '-c', agentsPy, join(REPO, 'tests/fixtures/frontier-delivery/stub'), join(REPO, 'scripts/frontier-harbor')]);
    expect(rAg.code).toBe(0);
    expect(rAg.out.trim()).toBe('ok');
  });

  test('interim_descriptive_only keeps buildGo models in continue, enforces the >10% operational error gate, and checkGo refuses stop decisions', () => {
    const d = mkdtempSync(join(tmpdir(), 'week-desc-look-'));
    try {
      const makeWin = (id: string) => {
        const wDir = join(d, id);
        mkdirSync(join(wDir, 'tests/hidden'), { recursive: true });
        mkdirSync(join(wDir, 'bundles'), { recursive: true });
        writeFileSync(join(wDir, 'Dockerfile'), 'FROM scratch\n');
        writeFileSync(join(wDir, 't1.md'), 'Fix bug\n');
        writeFileSync(join(wDir, 'tests/test.sh'), '#!/bin/sh\n');
        writeFileSync(join(wDir, 'tests/hidden/t.txt'), 'ok\n');
        writeFileSync(join(wDir, 'bundles/b1.bundle'), 'x');
        writeFileSync(join(wDir, 'window.json'), JSON.stringify({
          window: id, repo: 'o/r', url: 'https://example/r.git', licence: 'MIT', kind: 'Go tool', workdir: '/work/r',
          image: { recipe: 'Dockerfile' }, install: 'true',
          tickets: [{ k: 1, ticket_id: id + '-t1', base_commit: 'a'.repeat(40), merge_commit: 'b'.repeat(40), instruction_ref: 't1.md', hidden_test_files: ['hidden/t.txt'], f2p: ['t1'], p2p_cmd: 'true' }],
        }));
        return wDir;
      };
      const w1 = makeWin('win1');
      const w2 = makeWin('win2');
      const basePrereg = {
        schema: 'frontier-harbor-week/1', run_id: 'desc-look-test', pin: WEEK_PIN,
        windows: [{ id: 'win1', dir: w1 }, { id: 'win2', dir: w2 }], runs_per_window: 1,
        cells: [{ id: 'cc-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', lease_usd: 5 }],
        lease_usd_per_week_run: 5, cap_usd: 10, reserve_usd: 0, all_in_stop_usd: 200,
        agent_timeout_sec: 1800, verifier_timeout_sec: 1800,
        shards: [{ name: 's1', week_runs: ['cc-plain/win1/r1', 'cc-plain/win2/r1'] }],
      };
      const pfDesc = join(d, 'prereg-desc.json');
      writeFileSync(pfDesc, JSON.stringify({ ...basePrereg, interim_descriptive_only: true }));
      const planDesc = loadWeekPlan(pfDesc);
      const shaDesc = createHash('sha256').update(readFileSync(pfDesc)).digest('hex');
      const makeInterim = (sha: string, cellStats?: Record<string, unknown>) => ({
        plan_sha256: sha, look_windows: ['win1'], look_tickets: 1,
        models: { 'anthropic:claude-opus-5-5': { interim: { stop_for_win: true }, ...(cellStats ? { cells: { plain: cellStats } } : {}) } },
      });
      // Missing cells fails closed on interim_descriptive_only
      expect(() => buildGo(planDesc, makeInterim(shaDesc), { meterUsd: 10, projectionUsd: 50 })).toThrow('operational gate fails closed');
      // 7/72 (9.7%) passes; 8/72 (11.1%) harness or 4+4/72 combined fails closed
      const goDesc = buildGo(planDesc, makeInterim(shaDesc, { tickets: 72, infra_errors: 0, harness_errors: 7 }), { meterUsd: 10, projectionUsd: 50 });
      expect(goDesc.decisions['anthropic:claude-opus-5-5']).toBe('continue');
      expect(() => buildGo(planDesc, makeInterim(shaDesc, { tickets: 72, infra_errors: 0, harness_errors: 8 }), { meterUsd: 10, projectionUsd: 50 })).toThrow('exceeding the 10% operational gate');
      expect(() => buildGo(planDesc, makeInterim(shaDesc, { tickets: 72, infra_errors: 4, harness_errors: 4 }), { meterUsd: 10, projectionUsd: 50 })).toThrow('exceeding the 10% operational gate');
      // checkGo refuses a hand-crafted stop decision on an interim_descriptive_only plan
      expect(() => checkGo(planDesc, { ...goDesc, decisions: { 'anthropic:claude-opus-5-5': 'stop' } })).toThrow('refused for an interim_descriptive_only plan');

      const pfInfer = join(d, 'prereg-infer.json');
      writeFileSync(pfInfer, JSON.stringify(basePrereg));
      const planInfer = loadWeekPlan(pfInfer);
      const shaInfer = createHash('sha256').update(readFileSync(pfInfer)).digest('hex');
      const goInfer = buildGo(planInfer, makeInterim(shaInfer), { meterUsd: 10, projectionUsd: 50 });
      expect(goInfer.decisions['anthropic:claude-opus-5-5']).toBe('stop');

      const pfBad = join(d, 'prereg-bad.json');
      writeFileSync(pfBad, JSON.stringify({ ...basePrereg, interim_descriptive_only: 'yes' }));
      expect(() => loadWeekPlan(pfBad)).toThrow('interim_descriptive_only must be a boolean');
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
});

describe('Wave 3 container contract (GSTACK_DEADLINE_EPOCH, GSTACK_OFFLINE=1) and Opus lease sizing', () => {
  test('weekAgentKwarg and parseWeekArgs wire offline=true, bounded timeout_sec, and uncounted-only unpinned gstack bundles', () => {
    const cc = weekAgentKwarg({
      harness: 'claude-code', arm: 'gstack', ticket: 1, repo: '/work/r', origin: 'https://example/r.git',
      weekStart: '2026-12-09T00:00:00Z', agentTimeoutSec: 1200,
      gstackTarball: { path: '/tmp/g.tgz', sha256: 'a'.repeat(64), commit: 'b'.repeat(40) },
    });
    expect(cc).toEqual({
      arm: 'gstack', ticket: 1, repo: '/work/r', origin: 'https://example/r.git', week_start: '2026-12-09T00:00:00Z',
      offline: true, instruction_path: WEEK_INSTRUCTION_PATH, timeout_sec: 1200,
      gstack_tarball: { path: '/tmp/g.tgz', sha256: 'a'.repeat(64), commit: 'b'.repeat(40) },
    });

    const gm = weekAgentKwarg({
      harness: 'gemini-cli', arm: 'plain', ticket: 2, repo: '/work/r', origin: 'https://example/r.git',
      weekStart: '2026-12-09T00:00:00Z', agentTimeoutSec: 1800,
    });
    expect(gm).toEqual({
      arm: 'plain', ticket: 2, repo: '/work/r', origin: 'https://example/r.git', week_start: '2026-12-09T00:00:00Z',
      offline: true, instruction_path: WEEK_INSTRUCTION_PATH, timeout_sec: 1800,
    });

    const qm = weekAgentKwarg({
      harness: 'qm', arm: 'plain', ticket: 1, repo: '/work/r', origin: 'https://example/r.git',
      weekStart: '2026-12-09T00:00:00Z', agentTimeoutSec: 1200,
      qm: { state: '/tmp/qm', thread: 'week-qm-1' },
    });
    expect(qm.offline).toBe(true);
    expect('timeout_sec' in qm).toBe(false);
    expect(qm.qm?.turn_timeout_sec).toBe(1200);

    // --allow-unpinned-gstack-bundle is refused on counted runs (HE-WEEK-001) and allowed with --uncounted
    expect(() => parseWeekArgs(['--prereg', 'p.json', '--shard', 's1', '--root', '/tmp/r', '--allow-unpinned-gstack-bundle'])).toThrow('HE-WEEK-001');
    const parsed = parseWeekArgs(['--prereg', 'p.json', '--shard', 's1', '--root', '/tmp/r', '--uncounted', 'stage0', '--allow-unpinned-gstack-bundle']);
    expect(parsed.allowUnpinnedGstack).toBe(true);
    expect(parsed.uncounted).toBe('stage0');
  });

  test('week_arms.py and agents.py export GSTACK_OFFLINE=1 and GSTACK_DEADLINE_EPOCH at launch for Claude Code, Codex, and Gemini CLI', () => {
    const py = [
      'import asyncio, json, re, subprocess, sys, tempfile, time, types',
      'sys.path.insert(0, sys.argv[1])',
      'sys.path.insert(0, sys.argv[2])',
      'import agents, week_arms as wk',
      '# 1. setup_script exports GSTACK_OFFLINE=1 on all hosts/arms and verifies custom gstack_tarball commit when supplied',
      'custom_sha = "8a99643b8f6a8daab5589216865671c8d699d6bc"',
      'for h in ("claude-code", "codex", "gemini-cli"):',
      '    w = wk.resolve(h, {"arm": "gstack", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-09T00:00:00Z", "offline": True, "timeout_sec": 1200, "gstack_tarball": {"path": "/tmp/g.tgz", "sha256": "0" * 64, "commit": custom_sha}})',
      '    assert w["offline"] is True and w["timeout_sec"] == 1200 and w["gstack_tarball"]["commit"] == custom_sha',
      '    assert wk.container_env(w) == {"GSTACK_OFFLINE": "1"}',
      '    script = wk.setup_script(h, w)',
      '    assert "GSTACK_OFFLINE=1" in script and custom_sha in script',
      '    assert subprocess.run(["bash", "-n"], input=script, text=True).returncode == 0',
      'assert wk.container_env({"offline": False}) == {}',
      '# Validation rejects bad timeout_sec, offline, and gstack_tarball.commit',
      'for bad in [{"timeout_sec": 0}, {"timeout_sec": -10}, {"timeout_sec": True}, {"timeout_sec": "1200"}, {"offline": "yes"}]:',
      '    try:',
      '        wk.resolve("claude-code", {"arm": "plain", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-09T00:00:00Z", **bad})',
      '        raise AssertionError(f"expected refusal for {bad}")',
      '    except wk.WeekRefused as e:',
      '        assert e.code == "HE-WEEK-001"',
      'try:',
      '    wk.resolve("claude-code", {"arm": "gstack", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-09T00:00:00Z", "gstack_tarball": {"path": "/tmp/g.tgz", "sha256": "0" * 64, "commit": "not-a-sha"}})',
      '    raise AssertionError("expected refusal for bad commit")',
      'except wk.WeekRefused as e:',
      '    assert e.code == "HE-WEEK-004"',
      '# 2. wrap_launch_exec prepends exact GSTACK_OFFLINE=1 + GSTACK_DEADLINE_EPOCH shell export, is idempotent, and actually evaluates in sh & bash',
      'base_cmd = "cat /run/he-week/instruction.md | claude --verbose --output-format=stream-json --print"',
      'wrapped, wenv = wk.wrap_launch_exec(base_cmd, {"CLAUDE_CONFIG_DIR": "/root/.claude"}, {"offline": True, "timeout_sec": 1200})',
      'assert wrapped.startswith("export GSTACK_OFFLINE=1 GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + 1200 )); "), wrapped',
      'assert wenv == {"CLAUDE_CONFIG_DIR": "/root/.claude", "GSTACK_OFFLINE": "1"}',
      'wrapped2, wenv2 = wk.wrap_launch_exec(wrapped, wenv, {"offline": True, "timeout_sec": 1200})',
      'assert wrapped2 == wrapped and wenv2 == wenv',
      '# Prompt text mentioning GSTACK_OFFLINE= or GSTACK_DEADLINE_EPOCH= does not suppress leading export',
      'tricky, _ = wk.wrap_launch_exec("echo GSTACK_OFFLINE=0 GSTACK_DEADLINE_EPOCH=1 | claude", {}, {"offline": True, "timeout_sec": 900})',
      'assert tricky.startswith("export GSTACK_OFFLINE=1 GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + 900 )); "), tricky',
      '# Live execution in both sh and bash verifies exported values reach child processes and match gstack epoch regex',
      'for shell in ("sh", "bash"):',
      '    probe_cmd, _ = wk.wrap_launch_exec("sh -c \x27printf \\"%s %s\\" \\"$GSTACK_OFFLINE\\" \\"$GSTACK_DEADLINE_EPOCH\\"\x27", None, {"offline": True, "timeout_sec": 1200})',
      '    t0 = int(time.time())',
      '    res = subprocess.run([shell, "-c", probe_cmd], capture_output=True, text=True, check=True)',
      '    t1 = int(time.time())',
      '    off, ep = res.stdout.strip().split(" ")',
      '    assert off == "1" and re.fullmatch(r"[1-9][0-9]{8,10}", ep), res.stdout',
      '    assert t0 + 1200 - 1 <= int(ep) <= t1 + 1200 + 2, (t0, t1, ep)',
      '# 3. agents.py _exec wraps launch commands across FrontierClaudeCode, FrontierCodex, and FrontierGeminiCli without wrapping non-launch commands',
      'class FakeEnv:',
      '    def __init__(self): self.calls = []',
      '    async def exec(self, command, **kw):',
      '        self.calls.append((command, kw.get("env")))',
      '        out = "ok" if "[ -r " in command else ""',
      '        return types.SimpleNamespace(return_code=0, stdout=out, stderr="")',
      'async def main():',
      '    with tempfile.TemporaryDirectory() as d:',
      '        v = "harbor_claude_code_instruction_0123456789abcdef0123456789abcdef"',
      '        ev = v.upper()',
      '        cases = [',
      '            (agents.FrontierClaudeCode, "anthropic/claude-opus-5-5", "2.1.322", f\x27export PATH="$HOME/.local/bin:$PATH"; {v}="${ev}"; unset {ev}; printf "%s" "${v}" | claude --verbose --output-format=stream-json --print 2>&1 | tee /logs/agent/claude-code.txt\x27, {"CLAUDE_CONFIG_DIR": "/logs/agent/sessions", ev: "Fix bug"}),',
      '            (agents.FrontierCodex, "openai/gpt-6.2-sol", "0.172.0", "codex exec --json -- \x27Fix bug\x27 2>&1 </dev/null | tee /logs/agent/codex.txt", {"CODEX_HOME": "/root/.codex"}),',
      '            (agents.FrontierGeminiCli, "google/gemini-4-neon", "0.68.0", "mkdir -p /logs/agent; gemini --yolo --model=harbor-gemini-4-neon-high --prompt=\x27Fix bug\x27 2>&1 </dev/null | stdbuf -oL tee /logs/agent/gemini-cli.txt", {"GEMINI_CLI_TRUST_WORKSPACE": "true"}),',
      '        ]',
      '        for cls, model_name, ver, launch_cmd, launch_env in cases:',
      '            week = {"arm": "gstack", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-09T00:00:00Z", "offline": True, "timeout_sec": 1200, "instruction_path": "/run/he-week/instruction.md", "gstack_tarball": {"path": "/tmp/g.tgz", "sha256": "0" * 64}}',
      '            a = cls(logs_dir=d, model_name=model_name, version=ver, week=week)',
      '            env = FakeEnv()',
      '            await a._exec(env, "echo non-launch")',
      '            assert env.calls[-1][0] == "echo non-launch"',
      '            await a._exec(env, launch_cmd, env=launch_env)',
      '            final_cmd, final_env = env.calls[-1]',
      '            assert final_cmd.startswith("export GSTACK_OFFLINE=1 GSTACK_DEADLINE_EPOCH=$(( $(date +%s) + 1200 )); "), (cls.__name__, final_cmd)',
      '            assert final_env is not None and final_env.get("GSTACK_OFFLINE") == "1", (cls.__name__, final_env)',
      '            assert "/run/he-week/instruction.md" in final_cmd, (cls.__name__, final_cmd)',
      'asyncio.run(main())',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'tests/fixtures/frontier-delivery/stub'), join(REPO, 'scripts/frontier-harbor')]);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('Wave 3 Opus and Neon week-run lease sizing helpers prevent premature 12-ticket truncation and flag Wave 2 undersizing', () => {
    expect(WAVE3_DEFAULT_WEEK_TICKETS).toBe(12);
    expect(WAVE3_WEEK_LEASE_DEFAULTS['anthropic:claude-opus-5-5']!.plain).toEqual({ lease_usd: 20, lease_headroom_usd: 6 });

    // Full 12-ticket Opus defaults cover 12-ticket spend + post-#53 $2.56 max_tokens floor + bounded input headroom
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'plain')).toEqual({ lease_usd: 20, lease_headroom_usd: 6, total_lease_usd: 26 });
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'gbrain')).toEqual({ lease_usd: 20, lease_headroom_usd: 6, total_lease_usd: 26 });
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'gstack')).toEqual({ lease_usd: 26, lease_headroom_usd: 6, total_lease_usd: 32 });
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'both')).toEqual({ lease_usd: 28, lease_headroom_usd: 6, total_lease_usd: 34 });
    expect(defaultWeekCellLease('google:gemini-4-neon', 'gstack')).toEqual({ lease_usd: 36, lease_headroom_usd: 5, total_lease_usd: 41 });

    // Shorter windows (e.g. 2-ticket Stage-0) scale base lease_usd linearly while keeping full single-request headroom unscaled
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'plain', 2)).toEqual({ lease_usd: 3.34, lease_headroom_usd: 6, total_lease_usd: 9.34 });
    expect(defaultWeekCellLease('anthropic:claude-opus-5-5', 'gstack', 2)).toEqual({ lease_usd: 4.34, lease_headroom_usd: 6, total_lease_usd: 10.34 });
    expect(defaultWeekCellLease('google:gemini-4-neon', 'plain', 2)).toEqual({ lease_usd: 5, lease_headroom_usd: 5, total_lease_usd: 10 });
    expect(defaultWeekCellLease('unknown:model', 'plain', 12)).toBeNull();
    expect(() => defaultWeekCellLease('anthropic:claude-opus-5-5', 'plain', 0)).toThrow('HE-WEEK-001');
    expect(() => defaultWeekCellLease('anthropic:claude-opus-5-5', 'plain', 1.5)).toThrow('HE-WEEK-001');

    // applyWave3LeaseDefaults fills missing fields without overwriting explicit cell values
    const filled = applyWave3LeaseDefaults({ id: 'cc-opus-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' });
    expect(filled).toMatchObject({ lease_usd: 20, lease_headroom_usd: 6 });
    const preserved = applyWave3LeaseDefaults({ id: 'cc-opus-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', lease_usd: 24 });
    expect(preserved).toMatchObject({ lease_usd: 24, lease_headroom_usd: 6 });

    // leaseSizingWarnings flags Wave 2 Opus undersizing ($9.50 base / $2.80 headroom) and stays clean on Wave 3 defaults
    const d = makeTmp('week-lease-w3-');
    const wDir = join(d, 'win12');
    mkdirSync(join(wDir, 'tests/hidden'), { recursive: true });
    mkdirSync(join(wDir, 'bundles'), { recursive: true });
    writeFileSync(join(wDir, 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(wDir, 'tests/test.sh'), '#!/bin/sh\n');
    writeFileSync(join(wDir, 'tests/hidden/t.txt'), 'ok\n');
    const tickets = Array.from({ length: 12 }, (_, idx) => {
      const k = idx + 1;
      const tName = 't' + String(k).padStart(2, '0');
      writeFileSync(join(wDir, tName + '.md'), 'Fix ' + k + '\n');
      writeFileSync(join(wDir, 'bundles/b' + k + '.bundle'), 'x');
      return {
        k, ticket_id: 'win12-' + tName, base_commit: String(k).padStart(40, 'a'), merge_commit: String(k).padStart(40, 'b'),
        instruction_ref: tName + '.md', hidden_test_files: ['hidden/t.txt'], f2p: ['t' + k], p2p_cmd: 'true',
      };
    });
    writeFileSync(join(wDir, 'window.json'), JSON.stringify({
      window: 'win12', repo: 'o/r', url: 'https://example/r.git', licence: 'MIT', kind: 'Go tool', workdir: '/work/r',
      image: { recipe: 'Dockerfile' }, install: 'true', tickets,
    }));
    const w2File = join(d, 'w2-undersized.json');
    writeFileSync(w2File, JSON.stringify({
      schema: 'frontier-harbor-week/1', run_id: 'w2-check', pin: WEEK_PIN,
      windows: [{ id: 'win12', dir: wDir }], runs_per_window: 1,
      cells: [{ id: 'cc-opus-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain', lease_usd: 9.5, lease_headroom_usd: 2.8 }],
      lease_usd_per_week_run: 9.5, cap_usd: 20, reserve_usd: 0, agent_timeout_sec: 1200, verifier_timeout_sec: 900,
      shards: [{ name: 's1', week_runs: ['cc-opus-plain/win12/r1'] }],
    }));
    const w2Warnings = leaseSizingWarnings(loadWeekPlan(w2File));
    expect(w2Warnings.length).toBe(2);
    expect(w2Warnings[0]).toContain('lease_headroom_usd $2.80');
    expect(w2Warnings[1]).toContain('base lease_usd $9.50');

    const w3Cell = applyWave3LeaseDefaults({ id: 'cc-opus-plain', harness: 'claude-code', model: 'anthropic:claude-opus-5-5', arm: 'plain' as const });
    const w3File = join(d, 'w3-sized.json');
    writeFileSync(w3File, JSON.stringify({
      schema: 'frontier-harbor-week/1', run_id: 'w3-check', pin: WEEK_PIN,
      windows: [{ id: 'win12', dir: wDir }], runs_per_window: 1,
      cells: [w3Cell],
      lease_usd_per_week_run: 20, cap_usd: 30, reserve_usd: 0, agent_timeout_sec: 1200, verifier_timeout_sec: 900,
      shards: [{ name: 's1', week_runs: ['cc-opus-plain/win12/r1'] }],
    }));
    const w3Plan = loadWeekPlan(w3File);
    expect(leaseOf(w3Plan.prereg, w3Cell)).toBe(26);
    expect(spendStopOf(w3Plan.prereg, w3Cell)).toBe(20);
    expect(leaseSizingWarnings(w3Plan)).toEqual([]);

    const cliSize = sh([process.execPath, join(REPO, 'scripts/frontier-harbor/week-plan.ts'), 'size', '--tickets', '12']);
    expect(cliSize.code).toBe(0);
    expect(cliSize.out).toContain('anthropic:claude-opus-5-5 plain (12t): lease_usd=$20.00 lease_headroom_usd=$6.00 total=$26.00');

    const cliSizeMissing = sh([process.execPath, join(REPO, 'scripts/frontier-harbor/week-plan.ts'), 'size', '--tickets']);
    expect(cliSizeMissing.code).toBe(2);
    expect(cliSizeMissing.out).toContain('size --tickets needs a positive integer');

    const fracFile = join(d, 'w3-frac-timeout.json');
    writeFileSync(fracFile, JSON.stringify({
      schema: 'frontier-harbor-week/1', run_id: 'w3-frac', pin: WEEK_PIN,
      windows: [{ id: 'win12', dir: wDir }], runs_per_window: 1,
      cells: [w3Cell],
      lease_usd_per_week_run: 20, cap_usd: 30, reserve_usd: 0, agent_timeout_sec: 120.5, verifier_timeout_sec: 900,
      shards: [{ name: 's1', week_runs: ['cc-opus-plain/win12/r1'] }],
    }));
    expect(() => loadWeekPlan(fracFile)).toThrow('agent_timeout_sec must be a non-negative integer');
    expect(() => weekAgentKwarg({
      harness: 'claude-code', arm: 'plain', ticket: 1, repo: '/work/r', origin: 'https://example/r.git',
      weekStart: '2026-10-27T00:00:00Z', agentTimeoutSec: 120.5,
    })).toThrow('HE-WEEK-001');
  });

  test('resolveGstackBundle enforces pin gate and blocks mid-shard bundle swaps on resume', () => {
    const pin = { commit: 'a'.repeat(40), content: { sha256: 'c'.repeat(64) } };
    const pinnedCheck = { commit: pin.commit, content_sha256: pin.content.sha256, tarball_sha256: 'e'.repeat(64) };
    const unpinnedCheck = { commit: 'b'.repeat(40), content_sha256: 'd'.repeat(64), tarball_sha256: 'f'.repeat(64) };

    const acceptedPinned = resolveGstackBundle(pinnedCheck, pin, { path: '/g.tgz', allowUnpinned: false, uncounted: null });
    expect(acceptedPinned).toEqual({ path: '/g.tgz', sha256: 'e'.repeat(64) });
    expect('commit' in acceptedPinned).toBe(false);

    expect(() => resolveGstackBundle(unpinnedCheck, pin, { path: '/g.tgz', allowUnpinned: false, uncounted: null })).toThrow('HE-WEEK-004');
    expect(() => resolveGstackBundle(unpinnedCheck, pin, { path: '/g.tgz', allowUnpinned: false, uncounted: 'stage0' })).toThrow('HE-WEEK-004');
    expect(() => resolveGstackBundle(unpinnedCheck, pin, { path: '/g.tgz', allowUnpinned: true, uncounted: null })).toThrow('HE-WEEK-004');

    const acceptedUnpinned = resolveGstackBundle(unpinnedCheck, pin, { path: '/g.tgz', allowUnpinned: true, uncounted: 'stage0' });
    expect(acceptedUnpinned).toEqual({ path: '/g.tgz', sha256: 'f'.repeat(64), commit: 'b'.repeat(40) });

    expect(resolveGstackBundle(unpinnedCheck, pin, {
      path: '/g.tgz', allowUnpinned: true, uncounted: 'stage0',
      prior: { commit: unpinnedCheck.commit, content_sha256: unpinnedCheck.content_sha256 },
    })).toEqual({ path: '/g.tgz', sha256: 'f'.repeat(64), commit: 'b'.repeat(40) });

    expect(() => resolveGstackBundle(unpinnedCheck, pin, {
      path: '/g.tgz', allowUnpinned: true, uncounted: 'stage0',
      prior: { commit: pin.commit, content_sha256: pin.content.sha256 },
    })).toThrow('HE-WEEK-002');
  });

  test('post-ticket gbrain live archive sync invokes transcripts archive run --embed --quiet-minutes 0 with proxy env and retry', () => {
    const py = [
      'import asyncio, json, os, stat, subprocess, sys, tempfile, types',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'sys.path.insert(0, sys.argv[2])',
      'import agents, week_arms as wk',
      '# 1. collect_script includes live archive+embed before stats on gbrain/both, omitted on plain/gstack',
      'for h in ("claude-code", "codex", "gemini-cli"):',
      '  for arm in ("gbrain", "both"):',
      '    r = wk.stand_in(h, arm, 1)',
      '    s = wk.collect_script(h, r, "/logs/agent/week/.launch")',
      '    assert "transcripts archive run --embed --quiet-minutes 0" in s, (h, arm)',
      '    assert "GEMINI_CONFIG_DIR=/root/.gemini" in s, (h, arm)',
      '    assert s.index("transcripts archive run --embed --quiet-minutes 0") < s.index(\'gbrain" stats\'), (h, arm)',
      '    assert subprocess.run(["bash", "-n"], input=s, text=True).returncode == 0, (h, arm)',
      '  for arm in ("plain", "plain-told", "gstack"):',
      '    r = wk.stand_in(h, arm, 1)',
      '    s = wk.collect_script(h, r, "/logs/agent/week/.launch")',
      '    assert "transcripts archive" not in s, (h, arm)',
      '# 2. Live execution test of collect_script retry on pglite_busy and unsupported-flags skip',
      'with tempfile.TemporaryDirectory() as td:',
      '  td_p = Path(td)',
      '  for mode in ("retry-ok", "busy-exhausted", "old-binary"):',
      '    home = td_p / mode / "home"; logs = td_p / mode / "logs"; repo = td_p / mode / "repo"',
      '    (home / ".local/bin").mkdir(parents=True); logs.mkdir(parents=True); repo.mkdir(parents=True)',
      '    calls_file = td_p / mode / "calls.txt"',
      '    gbin = home / ".local/bin/gbrain"',
      '    if mode == "retry-ok":',
      '      gbin.write_text(Path(sys.argv[3]).read_text().replace("__CALLS__", str(calls_file)))',
      '    elif mode == "busy-exhausted":',
      '      gbin.write_text(Path(sys.argv[5]).read_text().replace("__CALLS__", str(calls_file)))',
      '    else:',
      '      gbin.write_text(Path(sys.argv[4]).read_text().replace("__CALLS__", str(calls_file)))',
      '    gbin.chmod(0o755)',
      '    r = wk.stand_in("gemini-cli", "gbrain", 1)',
      '    r["repo"] = str(repo)',
      '    script = wk.collect_script("gemini-cli", r, str(logs / ".launch"))',
      '    script = script.replace("L=/logs/agent/week", f"L={logs}").replace("/root", str(home)).replace("sleep 2", "sleep 0").replace("/logs/agent", str(logs))',
      '    res = subprocess.run(["bash", "-c", script], env={"PATH": os.environ["PATH"], "OPENAI_API_KEY": "tok-1", "OPENAI_BASE_URL": "http://127.0.0.1:9999/openai/v1"}, text=True, capture_output=True)',
      '    assert res.returncode == (wk.ARCHIVE_FAILED_EXIT if mode == "busy-exhausted" else 0), (mode, res.returncode, res.stdout, res.stderr)',
      '    arch_log = (logs / "gbrain-archive-after.log").read_text()',
      '    stats_txt = (logs / "gbrain-stats-after.txt").read_text()',
      '    if mode == "retry-ok":',
      '      assert "embedded 1 page(s), 4 chunk(s) key=tok-1 url=http://127.0.0.1:9999/openai/v1" in arch_log, arch_log',
      '      assert "archive_exit=0" in arch_log, arch_log',
      '      assert "Embedded: 4" in stats_txt, stats_txt',
      '    elif mode == "busy-exhausted":',
      '      assert calls_file.read_text().count("transcripts archive run") == 3, calls_file.read_text()',
      '      assert "archive_exit=1" in arch_log, arch_log',
      '      assert "Embedded: 0" in stats_txt, stats_txt',
      '    else:',
      '      assert "archive_skipped=unsupported_flags" in arch_log, arch_log',
      '      assert "Embedded: 0" in stats_txt, stats_txt',
      '# 2b. Pre-ticket setup on k>=2 enforces fail-closed gbrain archive recovery before launching the next ticket',
      'for h in ("claude-code", "codex", "gemini-cli"):',
      '  s2 = wk.setup_script(h, wk.stand_in(h, "gbrain", 2))',
      '  assert "gbrain transcripts archive run --embed --quiet-minutes 0 > $L/gbrain-archive-before.log 2>&1" in s2, h',
      '  assert "fail 6 gbrain-archive" in s2, h',
      '  assert "GEMINI_CONFIG_DIR=/root/.gemini" in s2, h',
      '  assert subprocess.run(["bash", "-n"], input=s2, text=True).returncode == 0, h',
      '# 3. agents.py _frontier_week_collect forwards _frontier_week_env, uses 300s timeout on gbrain arms, and records gbrain_archive',
      'class FakeEnv:',
      '  def __init__(self): self.calls = []',
      '  async def exec(self, command, env=None, timeout_sec=None):',
      '    self.calls.append({"command": command, "env": env, "timeout_sec": timeout_sec})',
      '    if "tail -n 1" in command: return types.SimpleNamespace(return_code=0, stdout="archive_exit=0" + chr(10), stderr="")',
      '    return types.SimpleNamespace(return_code=0, stdout="gbrain /root/.gbrain" + chr(10), stderr="")',
      'with tempfile.TemporaryDirectory() as td:',
      '  a = agents.FrontierGeminiCli.__new__(agents.FrontierGeminiCli)',
      '  a.logs_dir = Path(td)',
      '  a._frontier_week = wk.stand_in("gemini-cli", "both", 1)',
      '  a._frontier_week_record = {}',
      '  a._frontier_week_env = {"OPENAI_API_KEY": "slot-tok", "OPENAI_BASE_URL": "http://172.17.0.1:8790/openai/v1"}',
      '  a._frontier_checks = {}; a._frontier_delivery = None; a._frontier_delivery_record = {}; a._frontier_context = None; a._frontier_context_record = {}; a._frontier_model = "google:gemini-4-neon"; a._frontier_cell = "c"; a._frontier_attempt = 1; a._frontier_gstack = None; a._frontier_gstack_release = None; a._frontier_url = None',
      '  env_obj = FakeEnv()',
      '  asyncio.run(a._frontier_week_collect(env_obj))',
      '  assert env_obj.calls[0]["env"] == a._frontier_week_env, env_obj.calls[0]',
      '  assert env_obj.calls[0]["timeout_sec"] == 300, env_obj.calls[0]',
      '  assert a._frontier_week_record["gbrain_archive"] == "archive_exit=0", a._frontier_week_record',
      '  b = agents.FrontierClaudeCode.__new__(agents.FrontierClaudeCode)',
      '  b.logs_dir = Path(td)',
      '  b._frontier_week = wk.stand_in("claude-code", "plain", 1)',
      '  b._frontier_week_record = {}; b._frontier_week_env = {}',
      '  b._frontier_checks = {}; b._frontier_delivery = None; b._frontier_delivery_record = {}; b._frontier_context = None; b._frontier_context_record = {}; b._frontier_model = "anthropic:claude-opus-5-5"; b._frontier_cell = "c"; b._frontier_attempt = 1; b._frontier_gstack = None; b._frontier_gstack_release = None; b._frontier_url = None',
      '  env_b = FakeEnv()',
      '  asyncio.run(b._frontier_week_collect(env_b))',
      '  assert env_b.calls[0]["timeout_sec"] == 120, env_b.calls[0]',
      '  assert "gbrain_archive" not in b._frontier_week_record',
      'print("ok")',
    ].join('\n');
    const stubDir = makeTmp('gbrain-stub-');
    const retryStub = join(stubDir, 'gbrain-retry.sh');
    const oldStub = join(stubDir, 'gbrain-old.sh');
    writeFileSync(retryStub, [
      '#!/usr/bin/env bash',
      'echo "$*" >> "__CALLS__"',
      'if [ "$1 $2 $3" = "transcripts archive --help" ]; then echo "gbrain transcripts archive run [--embed] [--quiet-minutes N]"; exit 0; fi',
      'if [ "$1 $2 $3" = "transcripts archive run" ]; then',
      '  n=$(grep -c "transcripts archive run" "__CALLS__")',
      '  if [ "$n" = 1 ]; then echo "error: pglite_busy"; exit 1; fi',
      '  echo "embedded 1 page(s), 4 chunk(s) key=$OPENAI_API_KEY url=$OPENAI_BASE_URL"; exit 0;',
      'fi',
      'if [ "$1" = "stats" ]; then echo "Embedded: 4"; exit 0; fi',
    ].join('\n') + '\n');
    writeFileSync(oldStub, [
      '#!/usr/bin/env bash',
      'echo "$*" >> "__CALLS__"',
      'if [ "$1 $2 $3" = "transcripts archive --help" ]; then echo "gbrain transcripts archive run [--dry-run]"; exit 0; fi',
      'if [ "$1" = "stats" ]; then echo "Embedded: 0"; exit 0; fi',
    ].join('\n') + '\n');
    const busyStub = join(stubDir, 'gbrain-busy.sh');
    writeFileSync(busyStub, [
      '#!/usr/bin/env bash',
      'echo "$*" >> "__CALLS__"',
      'if [ "$1 $2 $3" = "transcripts archive --help" ]; then echo "gbrain transcripts archive run [--embed] [--quiet-minutes N]"; exit 0; fi',
      'if [ "$1 $2 $3" = "transcripts archive run" ]; then echo "error: pglite_busy"; exit 1; fi',
      'if [ "$1" = "stats" ]; then echo "Embedded: 0"; exit 0; fi',
    ].join('\n') + '\n');
    const r = sh(['python3', '-c', py, join(REPO, 'tests/fixtures/frontier-delivery/stub'), join(REPO, 'scripts/frontier-harbor'), retryStub, oldStub, busyStub]);
    expect(r.code, r.out).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('a failed post-ticket gbrain archive fails the attempt as HE-WEEK-015 with its exit code recorded; a passing one completes clean', () => {
    const stub = join(makeTmp('gbrain-archive-rc-'), 'gbrain.sh');
    writeFileSync(stub, [
      '#!/usr/bin/env bash',
      'if [ "$1 $2 $3" = "transcripts archive --help" ]; then [ "__HELP_RC__" = 0 ] || { echo "__HELP_OUT__"; exit __HELP_RC__; }; echo "gbrain transcripts archive run [--embed] [--quiet-minutes N]"; exit 0; fi',
      '[ "$1" = "--version" ] && exit 0',
      'if [ "$1 $2 $3" = "transcripts archive run" ]; then printf "archive stub, no newline"; exit __RUN_RC__; fi',
      'if [ "$1" = "stats" ]; then echo "Embedded: 0"; exit 0; fi',
    ].join('\n') + '\n');
    const py = [
      'import asyncio, json, os, subprocess, sys, tempfile, types',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'sys.path.insert(0, sys.argv[2])',
      'import agents, week_arms as wk',
      'out = {}',
      'def collect(name, arm, run_rc, help_rc=0, help_out="", pgid=None):',
      '  with tempfile.TemporaryDirectory() as td:',
      '    home, logs, repo, host = (Path(td) / d for d in ("home", "logs", "repo", "host"))',
      '    for d in (home / ".local/bin", logs / "week", repo, host): d.mkdir(parents=True)',
      '    gbin = home / ".local/bin/gbrain"',
      '    gbin.write_text(Path(sys.argv[3]).read_text().replace("__RUN_RC__", str(run_rc)).replace("__HELP_RC__", str(help_rc)).replace("__HELP_OUT__", help_out)); gbin.chmod(0o755)',
      '    if pgid is not None: (logs / "week/agent.pgid").write_text(pgid)',
      '    class Env:',
      '      async def exec(self, command, env=None, timeout_sec=None):',
      '        command = command.replace("/logs/agent", str(logs)).replace("/root", str(home)).replace("sleep 2", "sleep 0").replace(" 5.0 2.0 ", " 0.2 0.5 ")',
      '        r = subprocess.run(["bash", "-c", command], env={"PATH": os.environ["PATH"], **(env or {})}, text=True, capture_output=True)',
      '        return types.SimpleNamespace(return_code=r.returncode, stdout=r.stdout, stderr=r.stderr)',
      '    a = agents.FrontierClaudeCode.__new__(agents.FrontierClaudeCode)',
      '    a.logs_dir = host; a._frontier_week = {**wk.stand_in("claude-code", arm, 1), "repo": str(repo)}',
      '    a._frontier_week_record = {}; a._frontier_week_env = {}',
      '    a._frontier_checks = {}; a._frontier_delivery = None; a._frontier_delivery_record = {}; a._frontier_context = None; a._frontier_context_record = {}; a._frontier_model = "anthropic:claude-opus-5-5"; a._frontier_cell = "c"; a._frontier_attempt = 1; a._frontier_gstack = None; a._frontier_gstack_release = None; a._frontier_url = None',
      '    err = None',
      '    try: asyncio.run(a._frontier_week_collect(Env()))',
      '    except wk.WeekRefused as e: err = str(e)',
      '    week = json.loads((host / "harness_settings.json").read_text())["week"]',
      '    out[name] = {"error": err, **{k: week.get(k) for k in ("agent_teardown_exit", "gbrain_archive", "gbrain_archive_exit", "collect_error")}}',
      'collect("ok", "gbrain", 0)',
      'collect("failed", "gbrain", 3)',
      'collect("failed-both", "both", 1)',
      'collect("binary-dead", "gbrain", 0, help_rc=137)',
      'collect("help-failed", "gbrain", 0, help_rc=1, help_out="cannot open config")',
      'collect("help-silent", "gbrain", 0, help_rc=2)',
      'collect("no-archive-command", "gbrain", 0, help_rc=2, help_out="Usage: gbrain transcripts recent")',
      'collect("teardown", "gbrain", 3, pgid="not-a-pid")',
      'collect("plain", "plain", 3)',
      'print(json.dumps(out))',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'tests/fixtures/frontier-delivery/stub'), join(REPO, 'scripts/frontier-harbor'), stub]);
    expect(r.code, r.out).toBe(0);
    const out = JSON.parse(r.out) as Record<string, { error: string | null; agent_teardown_exit: number; gbrain_archive: string | null; gbrain_archive_exit: number | null; collect_error: string | null }>;

    expect(out.ok).toEqual({ error: null, agent_teardown_exit: 0, gbrain_archive: 'archive_exit=0', gbrain_archive_exit: 0, collect_error: null });
    expect(out['no-archive-command']).toEqual({ error: null, agent_teardown_exit: 0, gbrain_archive: 'archive_skipped=unsupported_flags', gbrain_archive_exit: null, collect_error: null });
    expect(out.plain).toEqual({ error: null, agent_teardown_exit: 0, gbrain_archive: null, gbrain_archive_exit: null, collect_error: null });
    for (const [name, rc] of [['failed', 3], ['failed-both', 1], ['binary-dead', 137], ['help-failed', 1], ['help-silent', 2]] as const) {
      const got = out[name]!;
      expect(got, name).toMatchObject({ agent_teardown_exit: 0, gbrain_archive: 'archive_exit=' + rc, gbrain_archive_exit: rc });
      expect(got.error, name).toStartWith('HE-WEEK-015 post-ticket gbrain archive failed (archive_exit=' + rc + ')');
      expect(got.collect_error, name).toStartWith('HE-WEEK-015');
      const cls = classify(grade(), 'w-t1', 'WeekRefused: ' + got.error, 0);
      expect(cls, name).toEqual({ status: 'infra_error', stop_code: 'HE-WEEK-015' });
      expect(attemptIsFinal(cls), name).toBe(false);
    }
    expect(out.teardown).toMatchObject({ agent_teardown_exit: 1, gbrain_archive: 'archive_exit=skipped_teardown_failed', gbrain_archive_exit: null });
    expect(out.teardown!.error).toStartWith('HE-WEEK-007');
  });

  test('uncounted-only --allow-unpinned-gbrain-bundle enforces pin gate, resume lock, binary sha256, and week-gbrain-bundle.sh --binary', () => {
    // 1. CLI flag enforcement
    expect(() => parseWeekArgs(['--prereg', 'p.json', '--shard', 's1', '--root', '/tmp/r', '--allow-unpinned-gbrain-bundle'])).toThrow('HE-WEEK-001');
    const parsed = parseWeekArgs(['--prereg', 'p.json', '--shard', 's1', '--root', '/tmp/r', '--uncounted', 'stage0', '--allow-unpinned-gbrain-bundle']);
    expect(parsed.allowUnpinnedGbrain).toBe(true);

    // 2. resolveGbrainBundle fail-closed & resume pin-binding
    const pin = { binary_sha256: 'a'.repeat(64), tarball: { sha256: 'b'.repeat(64) } };
    const pinnedCheck = { tarball_sha256: pin.tarball.sha256, binary_sha256: pin.binary_sha256 };
    const unpinnedCheck = { tarball_sha256: 'c'.repeat(64), binary_sha256: 'd'.repeat(64) };

    const acceptedPinned = resolveGbrainBundle(pinnedCheck, pin, { path: '/b.tgz', allowUnpinned: false, uncounted: null });
    expect(acceptedPinned).toEqual({ path: '/b.tgz', sha256: 'b'.repeat(64) });
    expect('binary_sha256' in acceptedPinned).toBe(false);

    expect(() => resolveGbrainBundle(unpinnedCheck, pin, { path: '/b.tgz', allowUnpinned: false, uncounted: null })).toThrow('HE-WEEK-004');
    expect(() => resolveGbrainBundle(unpinnedCheck, pin, { path: '/b.tgz', allowUnpinned: false, uncounted: 'stage0' })).toThrow('HE-WEEK-004');
    expect(() => resolveGbrainBundle(unpinnedCheck, pin, { path: '/b.tgz', allowUnpinned: true, uncounted: null })).toThrow('HE-WEEK-004');

    const acceptedUnpinned = resolveGbrainBundle(unpinnedCheck, pin, { path: '/b.tgz', allowUnpinned: true, uncounted: 'stage0' });
    expect(acceptedUnpinned).toEqual({ path: '/b.tgz', sha256: 'c'.repeat(64), binary_sha256: 'd'.repeat(64) });

    expect(resolveGbrainBundle(unpinnedCheck, pin, {
      path: '/b.tgz', allowUnpinned: true, uncounted: 'stage0',
      prior: { tarball_sha256: unpinnedCheck.tarball_sha256, binary_sha256: unpinnedCheck.binary_sha256 },
    })).toEqual({ path: '/b.tgz', sha256: 'c'.repeat(64), binary_sha256: 'd'.repeat(64) });

    expect(() => resolveGbrainBundle(unpinnedCheck, pin, {
      path: '/b.tgz', allowUnpinned: true, uncounted: 'stage0',
      prior: { tarball_sha256: pin.tarball.sha256, binary_sha256: pin.binary_sha256 },
    })).toThrow('HE-WEEK-002');

    // 3. week-gbrain-bundle.sh --binary + inspectGbrainBundle + unsafe archive refusal
    const d = makeTmp('gbrain-bundle-');
    const fakeBin = join(d, 'gbrain-fake');
    writeFileSync(fakeBin, '#!/usr/bin/env bash\necho "gbrain 0.60.832.0-test"\n');
    sh(['chmod', '0755', fakeBin]);
    const outDir = join(d, 'out');
    const pack = sh(['bash', join(REPO, 'scripts/frontier-harbor/week-gbrain-bundle.sh'), '--binary', fakeBin, 'test-sha', outDir]);
    expect(pack.code, pack.out).toBe(0);
    const meta = JSON.parse(readFileSync(join(outDir, 'gbrain-bundle.json'), 'utf8'));
    const tgz = join(outDir, meta.tarball.file);
    const inspected = inspectGbrainBundle(tgz);
    expect(inspected.tarball_sha256).toBe(meta.tarball.sha256);
    expect(inspected.binary_sha256).toBe(meta.binary_sha256);
    expect(inspected.binary_bytes).toBe(meta.binary_bytes);

    // Missing gbrain/bin/gbrain refused with HE-WEEK-004
    const emptyTgz = join(d, 'empty.tgz');
    writeFileSync(join(d, 'other.txt'), 'x');
    expect(sh(['tar', '-czf', emptyTgz, '-C', d, 'other.txt']).code).toBe(0);
    expect(() => inspectGbrainBundle(emptyTgz)).toThrow('HE-WEEK-004');

    // 4. week_arms.py resolves custom binary_sha256 and refuses unpinned tarball without binary_sha256
    const py = [
      'import sys; sys.path.insert(0, sys.argv[1]); import week_arms as wk',
      'base = {"arm": "gbrain", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-09T00:00:00Z", "offline": True, "timeout_sec": 1200, "gstack_tarball": {"path": "/tmp/g.tgz", "sha256": "0"*64}}',
      'try:',
      '  wk.resolve("claude-code", {**base, "gbrain_tarball": {"path": "/tmp/b.tgz", "sha256": "1"*64}})',
      '  raise AssertionError("should refuse unpinned gbrain_tarball without binary_sha256")',
      'except wk.WeekRefused as e:',
      '  assert e.code == "HE-WEEK-004", e',
      'r = wk.resolve("claude-code", {**base, "gbrain_tarball": {"path": "/tmp/b.tgz", "sha256": "1"*64, "binary_sha256": "2"*64}})',
      'assert r["gbrain_tarball"]["binary_sha256"] == "2"*64',
      's = wk.setup_script("claude-code", r)',
      'assert ("= " + "2"*64) in s',
      'print("ok")',
    ].join('\n');
    const pyRes = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(pyRes.code, pyRes.out).toBe(0);
    expect(pyRes.out.trim()).toBe('ok');
  });

  test('Wave 3 pin file (pin-week-eng-2026-12-w3.json) loads fail-closed without --allow-unpinned-* and leaves Wave 2 pin untouched', async () => {
    const { WEEK_PIN, WEEK_PIN_W3, loadWeekPin } = await import('../scripts/frontier-harbor/week-plan.ts');
    const { resolveGstackBundle, resolveGbrainBundle, weekAgentKwarg } = await import('../scripts/frontier-harbor/week.ts');

    const w2Pin = loadWeekPin(WEEK_PIN);
    const w3Pin = loadWeekPin(WEEK_PIN_W3);
    expect(w3Pin.bundle.commit).toBe('e48e88d9997f0c0d08d7804496d3a2c5ada59842');
    expect(w3Pin.bundle.content.sha256).toBe('439d8d95b39a1ffbf13393118e05c5f853f20e0943c5be87e053f23ed0ff8c9a');
    expect(w3Pin.gbrain.commit).toBe('2d91f8067435eddf6793735cebba49ef6a93141f');
    expect(w2Pin.bundle.commit).not.toBe(w3Pin.bundle.commit);
    expect(w2Pin.gbrain.commit).not.toBe(w3Pin.gbrain.commit);
    expect(() => loadWeekPin('scripts/frontier-harbor/nonexistent-pin.json')).toThrow('HE-WEEK-001');
    expect(() => loadWeekPin(undefined as unknown as string)).toThrow('HE-WEEK-001');
    expect(() => loadWeekPin('')).toThrow('HE-WEEK-001');

    // Wave 3 pinned bundles pass resolveGstackBundle / resolveGbrainBundle on counted runs without --allow-unpinned-*
    const gstackCheck = { commit: w3Pin.bundle.commit, content_sha256: w3Pin.bundle.content.sha256, tarball_sha256: 'a'.repeat(64) };
    const resolvedGstack = resolveGstackBundle(gstackCheck, w3Pin.bundle, { path: '/g.tgz', allowUnpinned: false, uncounted: null });
    expect(resolvedGstack.commit).toBeUndefined();
    expect(() => resolveGstackBundle(gstackCheck, w2Pin.bundle, { path: '/g.tgz', allowUnpinned: false, uncounted: null })).toThrow('HE-WEEK-004');

    const gbrainCheck = { tarball_sha256: w3Pin.gbrain.tarball.sha256, binary_sha256: w3Pin.gbrain.binary_sha256 };
    const resolvedGbrain = resolveGbrainBundle(gbrainCheck, w3Pin.gbrain, { path: '/b.tgz', allowUnpinned: false, uncounted: null });
    expect(resolvedGbrain.binary_sha256).toBeUndefined();
    expect(() => resolveGbrainBundle(gbrainCheck, w2Pin.gbrain, { path: '/b.tgz', allowUnpinned: false, uncounted: null })).toThrow('HE-WEEK-004');

    // weekAgentKwarg attaches pin_file only for non-default Wave 3 pin
    const baseKwarg = { harness: 'claude-code' as const, arm: 'both' as const, ticket: 1, repo: '/work/r', origin: 'https://example/r.git', weekStart: '2026-12-10T00:00:00Z', agentTimeoutSec: 1200 };
    expect(weekAgentKwarg({ ...baseKwarg, pinFile: WEEK_PIN })).not.toHaveProperty('pin_file');
    expect(weekAgentKwarg({ ...baseKwarg, pinFile: WEEK_PIN_W3 })).toHaveProperty('pin_file', 'pin-week-eng-2026-12-w3.json');

    // week_arms.py resolves pin-week-eng-2026-12-w3.json fail-closed on exact tarball & binary digests
    const py = [
      'import sys; sys.path.insert(0, sys.argv[1]); import week_arms as wk',
      'w3 = wk.load_pin("pin-week-eng-2026-12-w3.json")',
      'base = {"arm": "both", "ticket": 1, "repo": "/work/r", "origin": "https://example/r.git", "week_start": "2026-12-10T00:00:00Z", "offline": True, "timeout_sec": 1200, "pin_file": "pin-week-eng-2026-12-w3.json", "gstack_tarball": {"path": "/tmp/g.tgz", "sha256": "0"*64}}',
      'try:',
      '  wk.resolve("claude-code", {**base, "pin_file": "bad-pin.json", "gbrain_tarball": {"path": "/tmp/b.tgz", "sha256": w3["gbrain"]["tarball"]["sha256"]}})',
      '  raise AssertionError("should refuse unknown pin_file")',
      'except wk.WeekRefused as e:',
      '  assert e.code == "HE-WEEK-001", e',
      'try:',
      '  wk.resolve("claude-code", {**base, "gbrain_tarball": {"path": "/tmp/b.tgz", "sha256": wk.PIN["gbrain"]["tarball"]["sha256"]}})',
      '  raise AssertionError("should refuse Wave 2 gbrain tarball against Wave 3 pin")',
      'except wk.WeekRefused as e:',
      '  assert e.code == "HE-WEEK-004", e',
      'r = wk.resolve("claude-code", {**base, "gbrain_tarball": {"path": "/tmp/b.tgz", "sha256": w3["gbrain"]["tarball"]["sha256"]}})',
      'assert r["pin_file"] == "pin-week-eng-2026-12-w3.json"',
      's = wk.setup_script("claude-code", r)',
      'assert ("= " + w3["bundle"]["commit"]) in s',
      'assert ("= " + w3["gbrain"]["binary_sha256"]) in s',
      'print("ok")',
    ].join('\n');
    const pyRes = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(pyRes.code, pyRes.out).toBe(0);
    expect(pyRes.out.trim()).toBe('ok');
  });
});

describe('Wave 3 week_arms.py P0 fixes (embed coverage gate, GEMINI.md hygiene, timeout pgid teardown)', () => {
  test('P0 #1: >=95% embedded-chunk coverage gate passes JSON/text >=95% and fails closed (HE-WEEK-006) below 95% or on invalid stats', () => {
    const py = [
      'import json, os, shlex, subprocess, sys, tempfile',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'import week_arms as wk',
      'full = wk.setup_script("claude-code", wk.stand_in("claude-code", "gbrain", 1))',
      'lines = full.splitlines()',
      'start = next(i for i, l in enumerate(lines) if "gbrain stats --json" in l)',
      'end = next(i for i, l in enumerate(lines) if i > start and l.strip() == "GBRAIN_EMBED_COV_PY")',
      'gate_snippet = "\\n".join(lines[start:end + 1])',
      'def emit_json(d): return "printf \'%s\\n\' " + shlex.quote(json.dumps(d))',
      'cases = [',
      '    ("json-100", emit_json({"chunk_count": 1000, "embedded_count": 1000}), 0, "embed_coverage=1000/1000 (100.0%)"),',
      '    ("json-95-exact", emit_json({"chunk_count": 100, "embedded_count": 95}), 0, "embed_coverage=95/100 (95.0%)"),',
      '    ("text-fallback-96", "case $* in *--json*) exit 2 ;; esac; printf %s " + shlex.quote("Pages:     474\\nChunks:    12,461\\nEmbedded:  12,000\\n"), 0, "embed_coverage=12000/12461 (96.3%)"),',
      '    ("json-94-9-fail", emit_json({"chunk_count": 1000, "embedded_count": 949}), 16, "HE-WEEK-006"),',
      '    ("w3-12-5-fail", "printf %s " + shlex.quote("Chunks:    47348\\nEmbedded:  5942\\n"), 16, "HE-WEEK-006"),',
      '    ("zero-chunks-fail", emit_json({"chunk_count": 0, "embedded_count": 0}), 16, "HE-WEEK-006"),',
      '    ("over-100-invalid", emit_json({"chunk_count": 100, "embedded_count": 105}), 16, "HE-WEEK-006"),',
      '    ("unparseable-fail", "echo not stats output", 16, "HE-WEEK-006"),',
      '    ("stats-cmd-fail", "exit 1", 16, "HE-WEEK-006"),',
      ']',
      'with tempfile.TemporaryDirectory() as td:',
      '    for name, body, want_rc, want_text in cases:',
      '        case_dir = Path(td) / name',
      '        bin_dir = case_dir / "bin"; logs = case_dir / "logs"',
      '        bin_dir.mkdir(parents=True); logs.mkdir(parents=True)',
      '        gbin = bin_dir / "gbrain"',
      '        gbin.write_text("#!/usr/bin/env bash\\n" + body + "\\n")',
      '        gbin.chmod(0o755)',
      '        harness = "\\n".join([',
      '            "set -uo pipefail",',
      '            f"L={logs}",',
      '            \'fail() { echo "week-setup: fail=HE-WEEK-00$1 step=$2" | tee $L/setup.txt; exit 1$1; }\',',
      '            gate_snippet,',
      '        ])',
      '        res = subprocess.run(["bash", "-c", harness], env={"PATH": f"{bin_dir}:{os.environ[\'PATH\']}", "HOME": str(case_dir)}, text=True, capture_output=True)',
      '        assert res.returncode == want_rc, (name, res.returncode, res.stdout, res.stderr)',
      '        txt = (logs / "setup-gbrain.txt").read_text() if (logs / "setup-gbrain.txt").exists() else ""',
      '        combined = res.stdout + res.stderr + txt',
      '        assert want_text in combined, (name, want_text, combined)',
      '        if want_rc == 16:',
      '            assert "step=gbrain-embed-coverage" in res.stdout, (name, res.stdout)',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(r.code, r.out).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('P0 #2: gemini-cli gbrain setup writes to $GEMINI_HOME/GEMINI.md, excludes untracked /GEMINI.md in .git/info/exclude, and keeps git status --porcelain clean', () => {
    const py = [
      'import os, subprocess, sys, tempfile',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'import week_arms as wk',
      'script = wk.setup_script("gemini-cli", wk.stand_in("gemini-cli", "gbrain", 1))',
      'lines = script.splitlines()',
      'excl_line = next(l for l in lines if "info/exclude" in l)',
      'mcp_start = next(i for i, l in enumerate(lines) if "mcp-setup-gemini-cli" in l)',
      'mcp_end = next(i for i, l in enumerate(lines) if i > mcp_start and l.strip() == "GBRAIN_GEMINI_PY")',
      'reg_line = lines[mcp_end + 1]',
      'persist_line = next(l for l in lines if "## GBrain Configuration" in l)',
      'before_idx = next(i for i, l in enumerate(lines) if "GEMINI_STATUS_BEFORE=" in l)',
      'before_lines = lines[before_idx:before_idx + 2]',
      'after_idx = next(i for i, l in enumerate(lines) if "GEMINI_STATUS=$(" in l)',
      'after_lines = lines[after_idx:after_idx + 3]',
      'with tempfile.TemporaryDirectory() as td:',
      '    td_p = Path(td)',
      '    repo = td_p / "repo"; home = td_p / "home"; ghome = home / ".gemini"; logs = td_p / "logs"',
      '    repo.mkdir(); ghome.mkdir(parents=True); logs.mkdir()',
      '    git_env = {"PATH": os.environ["PATH"], "HOME": str(home), "GEMINI_HOME": str(ghome), "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.com", "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.com"}',
      '    subprocess.run(["git", "-c", "init.defaultBranch=main", "init", "-q"], cwd=repo, env=git_env, check=True)',
      '    (repo / ".gitignore").write_text("*.log\\n")',
      '    (repo / "app.py").write_text("x = 1\\n")',
      '    subprocess.run(["git", "add", "-A"], cwd=repo, env=git_env, check=True)',
      '    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo, env=git_env, check=True)',
      '    body = "\\n".join([',
      '        "set -uo pipefail",',
      '        f"L={logs}",',
      '        \'fail() { echo "week-setup: fail=HE-WEEK-00$1 step=$2" | tee $L/setup.txt; exit 1$1; }\',',
      '        f"cd {repo}",',
      '        excl_line,',
      '        *before_lines,',
      '        \'REG=""\',',
      '        *lines[mcp_start:mcp_end + 1],',
      '        reg_line,',
      '        persist_line,',
      '        *after_lines,',
      '    ])',
      '    for _ in range(2):',
      '        res = subprocess.run(["bash", "-c", body], env=git_env, text=True, capture_output=True)',
      '        assert res.returncode == 0, (res.stdout, res.stderr)',
      '    assert not (repo / "GEMINI.md").exists(), "repo root GEMINI.md must not be created"',
      '    assert (repo / ".gitignore").read_text() == "*.log\\n", "tracked .gitignore must stay untouched"',
      '    gem_md = (ghome / "GEMINI.md").read_text()',
      '    assert "<!-- gbrain:brain-first:begin -->" in gem_md',
      '    assert "## GBrain Configuration (configured by /setup-gbrain)" in gem_md',
      '    assert gem_md.count("## GBrain Configuration") == 1',
      '    excl_txt = (repo / ".git/info/exclude").read_text()',
      '    assert excl_txt.splitlines().count("/GEMINI.md") == 1, excl_txt',
      '    st = subprocess.run(["git", "status", "--porcelain"], cwd=repo, env=git_env, text=True, capture_output=True, check=True)',
      '    assert st.stdout == "", f"expected clean git status, got: {st.stdout!r}"',
      '    (repo / "GEMINI.md").write_text("local notes\\n")',
      '    st2 = subprocess.run(["git", "status", "--porcelain"], cwd=repo, env=git_env, text=True, capture_output=True, check=True)',
      '    assert st2.stdout == "", f"untracked GEMINI.md should be excluded, got: {st2.stdout!r}"',
      '    repo2 = td_p / "repo-tracked"; repo2.mkdir()',
      '    subprocess.run(["git", "-c", "init.defaultBranch=main", "init", "-q"], cwd=repo2, env=git_env, check=True)',
      '    (repo2 / "GEMINI.md").write_text("upstream gemini\\n")',
      '    subprocess.run(["git", "add", "-A"], cwd=repo2, env=git_env, check=True)',
      '    subprocess.run(["git", "commit", "-q", "-m", "init"], cwd=repo2, env=git_env, check=True)',
      '    body2 = body.replace(f"cd {repo}", f"cd {repo2}")',
      '    res2 = subprocess.run(["bash", "-c", body2], env=git_env, text=True, capture_output=True)',
      '    assert res2.returncode == 0, (res2.stdout, res2.stderr)',
      '    assert "/GEMINI.md" not in (repo2 / ".git/info/exclude").read_text()',
      '    assert (repo2 / "GEMINI.md").read_text() == "upstream gemini\\n"',
      '    # Carried agent memory notes on a tracked GEMINI.md from ticket k must NOT falsely trigger gemini-md-dirty on ticket k+1',
      '    (repo2 / "GEMINI.md").write_text("upstream gemini\\nagent carried note\\n")',
      '    res_carry = subprocess.run(["bash", "-c", body2], env=git_env, text=True, capture_output=True)',
      '    assert res_carry.returncode == 0, (res_carry.returncode, res_carry.stdout, res_carry.stderr)',
      '    # Mutating repo-root GEMINI.md DURING setup MUST fail closed as gemini-md-dirty even when notes were already carried',
      '    body2_mut = body2.replace(persist_line, persist_line + "\\necho leaked >> GEMINI.md")',
      '    res3 = subprocess.run(["bash", "-c", body2_mut], env=git_env, text=True, capture_output=True)',
      '    assert res3.returncode == 16 and "fail=HE-WEEK-006 step=gemini-md-dirty" in res3.stdout, (res3.returncode, res3.stdout)',
      '    # git status error (e.g. non-git dir, empty stdout, non-zero exit) must also fail closed as gemini-md-dirty',
      '    repo3 = td_p / "not-a-git-repo"; repo3.mkdir()',
      '    body3 = body.replace(f"cd {repo}", f"cd {repo3}")',
      '    res4 = subprocess.run(["bash", "-c", body3], env=git_env, text=True, capture_output=True)',
      '    assert res4.returncode == 16 and "fail=HE-WEEK-006 step=gemini-md-dirty" in res4.stdout, (res4.returncode, res4.stdout)',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'scripts/frontier-harbor')]);
    expect(r.code, r.out).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('P0 #3 (container): wrap_launch_exec isolates agent PGID and collect_script kills surviving process group + orphaned SIGTERM-ignoring gbrain serve before post-ticket archive', () => {
    const stubTemplate = [
      '#!/usr/bin/env python3',
      'import fcntl, os, signal, sys, time',
      'from pathlib import Path',
      'lock_path = Path(__LOCK__)',
      'calls_path = Path(__CALLS__)',
      'serve_pid_path = Path(__SPID__)',
      'ignore_term = __IGNORE_TERM__',
      'if len(sys.argv) >= 2 and sys.argv[1] == "serve":',
      '    if ignore_term:',
      '        signal.signal(signal.SIGTERM, signal.SIG_IGN)',
      '    fd = open(lock_path, "w")',
      '    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
      '    serve_pid_path.write_text(str(os.getpid()) + chr(10))',
      '    time.sleep(60)',
      '    sys.exit(0)',
      'with calls_path.open("a") as fh:',
      '    fh.write(" ".join(sys.argv[1:]) + chr(10))',
      'if sys.argv[1:4] == ["transcripts", "archive", "--help"]:',
      '    print("gbrain transcripts archive run [--embed] [--quiet-minutes N]")',
      '    sys.exit(0)',
      'if sys.argv[1:4] == ["transcripts", "archive", "run"]:',
      '    fd = open(lock_path, "w")',
      '    try:',
      '        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)',
      '    except BlockingIOError:',
      '        print("Error [pglite_busy]: held by gbrain serve")',
      '        sys.exit(1)',
      '    print("archived ok")',
      '    sys.exit(0)',
      'if sys.argv[1:2] == ["stats"]:',
      '    print("Chunks: 10")',
      '    print("Embedded: 10")',
      '    sys.exit(0)',
    ].join('\n') + '\n';
    const stubDir = makeTmp('wk-pgid-stub-');
    const tmplPath = join(stubDir, 'gbrain-tmpl.py');
    writeFileSync(tmplPath, stubTemplate);
    const py = [
      'import asyncio, os, subprocess, sys, tempfile, time, types',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[1])',
      'sys.path.insert(0, sys.argv[2])',
      'import agents, week_arms as wk',
      'tmpl = Path(sys.argv[3]).read_text()',
      'def make_stub(dst, lock_f, calls_f, spid_f, ignore_term):',
      '    code = tmpl.replace("__LOCK__", repr(str(lock_f))).replace("__CALLS__", repr(str(calls_f))).replace("__SPID__", repr(str(spid_f))).replace("__IGNORE_TERM__", "True" if ignore_term else "False")',
      '    dst.write_text(code); dst.chmod(0o755)',
      'def alive(pid):',
      '    try:',
      '        os.kill(pid, 0)',
      '        st = Path(f"/proc/{pid}/stat").read_text()',
      '        return st[st.rfind(")") + 2:].split()[0] != "Z"',
      '    except Exception:',
      '        return False',
      'with tempfile.TemporaryDirectory() as td:',
      '    td_p = Path(td)',
      '    home = td_p / "a/home"; logs = td_p / "a/logs"; repo = td_p / "a/repo"',
      '    (home / ".local/bin").mkdir(parents=True); logs.mkdir(parents=True); repo.mkdir(parents=True)',
      '    lock_file = td_p / "a/pglite.lock"; serve_pid_file = td_p / "a/serve.pid"; calls_file = td_p / "a/calls.txt"',
      '    gbin = home / ".local/bin/gbrain"',
      '    make_stub(gbin, lock_file, calls_file, serve_pid_file, False)',
      '    pgid_file = logs / "agent.pgid"',
      '    agent_cmd = f"{gbin} serve --surface starter & sleep 60"',
      '    pipe_cmd, pipe_env = wk.wrap_launch_exec("(exit 3) 2>&1 </dev/null | tee /dev/null", None, {"offline": True, "timeout_sec": 60}, pgid_path=str(logs / "pipe.pgid"))',
      '    pipe_res = subprocess.run(["bash", "-c", pipe_cmd], env={**os.environ, **(pipe_env or {})}, text=True, capture_output=True)',
      '    assert pipe_res.returncode == 0, (pipe_res.returncode, pipe_res.stdout, pipe_res.stderr)',
      '    raw_cmd, raw_env = wk.wrap_launch_exec("(exit 7)", None, {"offline": True, "timeout_sec": 60}, pgid_path=str(logs / "raw.pgid"))',
      '    raw_res = subprocess.run(["bash", "-c", raw_cmd], env={**os.environ, **(raw_env or {})}, text=True, capture_output=True)',
      '    assert raw_res.returncode == 7, (raw_res.returncode, raw_res.stdout, raw_res.stderr)',
      '    wrapped, wenv = wk.wrap_launch_exec(agent_cmd, None, {"offline": True, "timeout_sec": 1200}, pgid_path=str(pgid_file))',
      '    proc = subprocess.Popen(["bash", "-c", wrapped], env={**os.environ, **(wenv or {})}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
      '    try:',
      '        deadline = time.monotonic() + 5.0',
      '        while time.monotonic() < deadline and (not pgid_file.exists() or not serve_pid_file.exists()):',
      '            time.sleep(0.05)',
      '        assert pgid_file.exists() and serve_pid_file.exists(), "wrapped agent did not record pgid / start gbrain serve"',
      '        serve_pid = int(serve_pid_file.read_text().strip())',
      '        agent_pgid = int(pgid_file.read_text().strip())',
      '        assert agent_pgid != os.getpgrp() and alive(serve_pid)',
      '        pre = subprocess.run([str(gbin), "transcripts", "archive", "run", "--embed", "--quiet-minutes", "0"], text=True, capture_output=True)',
      '        assert pre.returncode == 1 and "pglite_busy" in pre.stdout',
      '        calls_file.unlink()',
      '        r = wk.stand_in("gemini-cli", "gbrain", 1); r["repo"] = str(repo)',
      '        cs = wk.collect_script("gemini-cli", r, str(logs / ".launch"))',
      '        cs = cs.replace("L=/logs/agent/week", f"L={logs}").replace("/root", str(home)).replace(" 5.0 2.0 ", " 0.3 1.0 ").replace("/logs/agent", str(logs))',
      '        res = subprocess.run(["bash", "-c", cs], env={"PATH": os.environ["PATH"], "OPENAI_API_KEY": "tok", "OPENAI_BASE_URL": "http://127.0.0.1:9/openai/v1"}, text=True, capture_output=True)',
      '        assert res.returncode == 0, (res.stdout, res.stderr)',
      '        assert not alive(serve_pid), "gbrain serve child survived collect_script teardown"',
      '        td_log = (logs / "agent-teardown.log").read_text()',
      '        assert f"teardown pgid={agent_pgid}" in td_log and "pgid_remaining=0" in td_log and "gbrain_serve_remaining=0" in td_log, td_log',
      '        arch_log = (logs / "gbrain-archive-after.log").read_text()',
      '        assert "archived ok" in arch_log and "archive_exit=0" in arch_log, arch_log',
      '        assert calls_file.read_text().count("transcripts archive run") == 1, calls_file.read_text()',
      '    finally:',
      '        try: proc.kill(); proc.wait(timeout=2)',
      '        except Exception: pass',
      '    home_b = td_p / "b/home"; logs_b = td_p / "b/logs"; repo_b = td_p / "b/repo"',
      '    (home_b / ".local/bin").mkdir(parents=True); logs_b.mkdir(parents=True); repo_b.mkdir(parents=True)',
      '    lock_b = td_p / "b/pglite.lock"; pid_b_file = td_p / "b/serve.pid"; calls_b = td_p / "b/calls.txt"',
      '    gbin_b = home_b / ".local/bin/gbrain"',
      '    make_stub(gbin_b, lock_b, calls_b, pid_b_file, True)',
      '    detached = subprocess.Popen([str(gbin_b), "serve", "--surface", "starter"], start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)',
      '    try:',
      '        deadline = time.monotonic() + 5.0',
      '        while time.monotonic() < deadline and not pid_b_file.exists():',
      '            time.sleep(0.05)',
      '        assert pid_b_file.exists() and alive(detached.pid)',
      '        r2 = wk.stand_in("claude-code", "both", 1); r2["repo"] = str(repo_b)',
      '        cs2 = wk.collect_script("claude-code", r2, str(logs_b / ".launch"))',
      '        cs2 = cs2.replace("L=/logs/agent/week", f"L={logs_b}").replace("/root", str(home_b)).replace(" 5.0 2.0 ", " 0.3 1.0 ").replace("/logs/agent", str(logs_b))',
      '        res2 = subprocess.run(["bash", "-c", cs2], env={"PATH": os.environ["PATH"], "OPENAI_API_KEY": "tok", "OPENAI_BASE_URL": "http://127.0.0.1:9/openai/v1"}, text=True, capture_output=True)',
      '        assert res2.returncode == 0, (res2.stdout, res2.stderr)',
      '        detached.wait(timeout=3)',
      '        assert not alive(detached.pid), "SIGTERM-ignoring detached gbrain serve survived SIGKILL escalation"',
      '        td2 = (logs_b / "agent-teardown.log").read_text()',
      '        assert "gbrain_serve_killed=1 gbrain_serve_sigkill=1 gbrain_serve_remaining=0" in td2, td2',
      '        arch2 = (logs_b / "gbrain-archive-after.log").read_text()',
      '        assert "archived ok" in arch2 and "archive_exit=0" in arch2, arch2',
      '        assert calls_b.read_text().count("transcripts archive run") == 1',
      '    finally:',
      '        try: detached.kill(); detached.wait(timeout=2)',
      '        except Exception: pass',
      '    class FakeEnv:',
      '        def __init__(self): self.calls = []',
      '        async def exec(self, command, env=None, timeout_sec=None):',
      '            self.calls.append(command)',
      '            if "agent-teardown.log" in command:',
      '                return types.SimpleNamespace(return_code=0, stdout="teardown pgid=42 pgid_killed=2 pgid_sigkill=0 pgid_remaining=0 gbrain_serve_killed=0 gbrain_serve_sigkill=0 gbrain_serve_remaining=0" + chr(10), stderr="")',
      '            if "tail -n 1" in command:',
      '                return types.SimpleNamespace(return_code=0, stdout="archive_exit=0" + chr(10), stderr="")',
      '            return types.SimpleNamespace(return_code=0, stdout="", stderr="")',
      '    a = agents.FrontierClaudeCode.__new__(agents.FrontierClaudeCode)',
      '    a.logs_dir = td_p',
      '    a._frontier_week = wk.stand_in("claude-code", "gbrain", 1)',
      '    a._frontier_week_record = {}; a._frontier_week_env = {"OPENAI_API_KEY": "k", "OPENAI_BASE_URL": "http://x"}',
      '    a._frontier_checks = {}; a._frontier_delivery = None; a._frontier_delivery_record = {}; a._frontier_context = None; a._frontier_context_record = {}; a._frontier_model = "anthropic:claude-opus-5-5"; a._frontier_cell = "c"; a._frontier_attempt = 1; a._frontier_gstack = None; a._frontier_gstack_release = None; a._frontier_url = None; a._frontier_launched = False',
      '    fe = FakeEnv()',
      '    asyncio.run(a._frontier_week_launch(fe))',
      '    assert any(f"rm -f {wk.AGENT_PGID_PATH}" in c for c in fe.calls), fe.calls',
      '    asyncio.run(a._frontier_week_collect(fe))',
      '    assert a._frontier_week_record.get("agent_teardown", "").startswith("teardown pgid=42"), a._frontier_week_record',
      '    assert a._frontier_week_record.get("agent_teardown_exit") == 0, a._frontier_week_record',
      '    # Broken $HOME/.local/bin/python3 must not break system /usr/bin/python3 teardown, and corrupt agent.pgid fails closed',
      '    bad_py = home / ".local/bin/python3"; bad_py.write_text("#!/bin/sh\\nexit 99\\n"); bad_py.chmod(0o755)',
      '    (logs / "agent.pgid").write_text("not-a-pid\\n")',
      '    cs_bad = wk.collect_script("gemini-cli", r, str(logs / ".launch"))',
      '    cs_bad = cs_bad.replace("L=/logs/agent/week", f"L={logs}").replace("/root", str(home)).replace(" 5.0 2.0 ", " 0.2 0.5 ").replace("/logs/agent", str(logs))',
      '    res_bad = subprocess.run(["bash", "-c", cs_bad], env={"PATH": str(home / ".local/bin") + ":" + os.environ["PATH"], "OPENAI_API_KEY": "tok", "OPENAI_BASE_URL": "http://127.0.0.1:9/openai/v1"}, text=True, capture_output=True)',
      '    assert res_bad.returncode == 1, (res_bad.returncode, res_bad.stdout, res_bad.stderr)',
      '    assert "teardown_exit=1" in (logs / "agent-teardown.log").read_text()',
      '    assert "archive_exit=skipped_teardown_failed" in (logs / "gbrain-archive-after.log").read_text()',
      '    # Unwritable agent.pgid parent fails closed at launch (exit 70)',
      '    blocker = td_p / "not-a-dir"; blocker.write_text("x")',
      '    fail_cmd, fail_env = wk.wrap_launch_exec("echo hi", None, {"offline": True, "timeout_sec": 60}, pgid_path=str(blocker / "agent.pgid"), require_pgid=True)',
      '    fail_res = subprocess.run(["bash", "-c", fail_cmd], env={**os.environ, **(fail_env or {})}, text=True, capture_output=True)',
      '    assert fail_res.returncode == 70, (fail_res.returncode, fail_res.stdout, fail_res.stderr)',
      '    # -I isolation: a repo-root signal.py or json.py shadowing stdlib must not break launcher or teardown',
      '    shadow_dir = td_p / "shadow"; shadow_dir.mkdir()',
      '    (shadow_dir / "signal.py").write_text("raise RuntimeError(1)" + chr(10))',
      '    iso_cmd, iso_env = wk.wrap_launch_exec("echo iso_ok", None, {"offline": True, "timeout_sec": 60}, pgid_path=str(logs / "iso.pgid"), require_pgid=True)',
      '    iso_res = subprocess.run(["bash", "-c", iso_cmd], cwd=shadow_dir, env={**os.environ, **(iso_env or {})}, text=True, capture_output=True)',
      '    assert iso_res.returncode == 0 and "iso_ok" in iso_res.stdout, (iso_res.returncode, iso_res.stdout, iso_res.stderr)',
      '    # Missing agent.pgid when require_pgid=True fails closed in collect_script',
      '    (logs / "agent.pgid").unlink(missing_ok=True)',
      '    cs_miss = wk.collect_script("gemini-cli", r, str(logs / ".launch"), require_pgid=True)',
      '    cs_miss = cs_miss.replace("L=/logs/agent/week", f"L={logs}").replace("/root", str(home)).replace(" 5.0 2.0 ", " 0.2 0.5 ").replace("/logs/agent", str(logs))',
      '    res_miss = subprocess.run(["bash", "-c", cs_miss], cwd=shadow_dir, env={"PATH": os.environ["PATH"], "OPENAI_API_KEY": "tok", "OPENAI_BASE_URL": "http://127.0.0.1:9/openai/v1"}, text=True, capture_output=True)',
      '    assert res_miss.returncode == 1 and "pgid_missing=True" in (logs / "agent-teardown.log").read_text(), (res_miss.returncode, (logs / "agent-teardown.log").read_text())',
      '    # agents.py _frontier_week_collect propagates non-zero teardown exit and exec TimeoutError as WeekRefused(HE-WEEK-007)',
      '    class FailingCollectEnv(FakeEnv):',
      '        async def exec(self, command, env=None, timeout_sec=None):',
      '            if "HE_WEEK_TEARDOWN_PY" in command:',
      '                return types.SimpleNamespace(return_code=1, stdout="", stderr="teardown_failed")',
      '            return await super().exec(command, env=env, timeout_sec=timeout_sec)',
      '    class TimeoutCollectEnv(FakeEnv):',
      '        async def exec(self, command, env=None, timeout_sec=None):',
      '            if "HE_WEEK_TEARDOWN_PY" in command:',
      '                raise TimeoutError("teardown exec timed out")',
      '            return await super().exec(command, env=env, timeout_sec=timeout_sec)',
      '    a._frontier_week_record = {}',
      '    try:',
      '        asyncio.run(a._frontier_week_collect(FailingCollectEnv()))',
      '        raise AssertionError("expected WeekRefused on failed teardown")',
      '    except wk.WeekRefused as exc:',
      '        assert exc.code == "HE-WEEK-007", exc',
      '        assert a._frontier_week_record.get("agent_teardown_exit") == 1, a._frontier_week_record',
      '    a._frontier_week_record = {}',
      '    try:',
      '        asyncio.run(a._frontier_week_collect(TimeoutCollectEnv()))',
      '        raise AssertionError("expected WeekRefused on teardown TimeoutError")',
      '    except wk.WeekRefused as exc:',
      '        assert exc.code == "HE-WEEK-007", exc',
      '        assert "TimeoutError" in a._frontier_week_record.get("collect_error", ""), a._frontier_week_record',
      'print("ok")',
    ].join('\n');
    const r = sh(['python3', '-c', py, join(REPO, 'tests/fixtures/frontier-delivery/stub'), join(REPO, 'scripts/frontier-harbor'), tmplPath]);
    expect(r.code, r.out).toBe(0);
    expect(r.out.trim()).toBe('ok');
  });

  test('P0 #3 (host): week.ts killProcessGroup + drainProcessGroup terminates full process group including SIGTERM-ignoring children', async () => {
    const setsid = process.platform === 'linux' ? Bun.which('setsid') : null;
    if (!setsid) return;
    const d = makeTmp('wk-pgid-host-');
    const childPidFile = join(d, 'child.pid');
    // The child writes its own pid file, and only once it ignores SIGTERM, so the first group is never signalled too early.
    const childScript = 'import os, signal, sys, time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open(sys.argv[1] + ".tmp", "w").write(str(os.getpid())); os.rename(sys.argv[1] + ".tmp", sys.argv[1]); time.sleep(60)';
    const parentScript = 'import subprocess, sys, time; subprocess.Popen([sys.executable, "-c", sys.argv[2], sys.argv[1]]); time.sleep(60)';
    const proc = Bun.spawn([setsid, 'python3', '-c', parentScript, childPidFile, childScript], { stdout: 'ignore', stderr: 'ignore' });
    let childPid = 0;
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !existsSync(childPidFile)) await Bun.sleep(50);
      expect(existsSync(childPidFile)).toBe(true);
      childPid = Number(readFileSync(childPidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(1);
      expect(() => process.kill(childPid, 0)).not.toThrow();

      const tracked = new Set<number>([proc.pid]);
      const procs = [proc];
      // Also verify a child appended mid-drain is caught by shutdownProcessGroups' re-snapshot loop.
      const latePidFile = join(d, 'late-child.pid');
      const lateProcs: Array<ReturnType<typeof Bun.spawn>> = [];
      let lateChildPid = 0;
      try {
        // The call has already taken its first snapshot when it returns its promise, so this group is always added mid-drain.
        const shutdown = shutdownProcessGroups(procs, { ownGroupPids: tracked, graceMs: 250, killWaitMs: 1500 });
        const lp = Bun.spawn([setsid, 'python3', '-c', parentScript, latePidFile, childScript], { stdout: 'ignore', stderr: 'ignore' });
        lateProcs.push(lp);
        tracked.add(lp.pid);
        procs.push(lp);
        const allDrained = await shutdown;
        if (existsSync(latePidFile)) lateChildPid = Number(readFileSync(latePidFile, 'utf8').trim());
        expect(allDrained).toBe(true);
        expect(lateProcs.length).toBe(1);
        expect(tracked.size).toBe(0);
        expect(() => process.kill(childPid, 0)).toThrow();
        if (lateChildPid > 1) expect(() => process.kill(lateChildPid, 0)).toThrow();
      } finally {
        for (const lp of lateProcs) { try { process.kill(-lp.pid, 'SIGKILL'); } catch { /* already gone */ } }
        if (lateChildPid > 1) { try { process.kill(lateChildPid, 'SIGKILL'); } catch { /* already gone */ } }
      }
      // Also verify direct killProcessGroup + drainProcessGroup on a fresh group
      const childPidFile2 = join(d, 'child2.pid');
      const proc2 = Bun.spawn([setsid, 'python3', '-c', parentScript, childPidFile2, childScript], { stdout: 'ignore', stderr: 'ignore' });
      let childPid2 = 0;
      try {
        const d2 = Date.now() + 5000;
        while (Date.now() < d2 && !existsSync(childPidFile2)) await Bun.sleep(50);
        childPid2 = Number(readFileSync(childPidFile2, 'utf8').trim());
        const cancel = killProcessGroup(proc2, { ownGroup: true, graceMs: 250 });
        try {
          await proc2.exited;
          expect(await drainProcessGroup(proc2.pid, { ownGroup: true, graceMs: 250, killWaitMs: 1500 })).toBe(true);
        } finally {
          cancel();
        }
        expect(() => process.kill(childPid2, 0)).toThrow();
      } finally {
        try { process.kill(-proc2.pid, 'SIGKILL'); } catch { /* already gone */ }
        if (childPid2 > 1) { try { process.kill(childPid2, 'SIGKILL'); } catch { /* already gone */ } }
      }
    } finally {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already gone */ }
      if (childPid > 1) { try { process.kill(childPid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  });

  test('P0 #3 (host containers): stopJobContainers removes task container and compose sidecar holding trial mounts while leaving other runs untouched', () => {
    const removedCalls: string[][] = [];
    let running = [
      { id: 'ctr_task_1', project: 'harbor_proj_1', mounts: ['/tmp/run/cellA/work', '/tmp/run/cellA/home'] },
      { id: 'ctr_sidecar_1', project: 'harbor_proj_1', mounts: [] },
      { id: 'ctr_other_2', project: 'harbor_proj_2', mounts: ['/tmp/run/cellB/work', '/tmp/run/cellB/home'] },
    ];
    const stub = (cmd: string[]) => {
      if (cmd[1] === 'ps') return { code: 0, out: running.map((c) => c.id).join('\n') + '\n' };
      if (cmd[1] === 'inspect') {
        const ids = new Set(cmd.slice(4));
        return { code: 0, out: running.filter((c) => ids.has(c.id)).map((c) => c.id + '\t' + c.project + '\t' + c.mounts.join('|')).join('\n') + '\n' };
      }
      if (cmd[1] === 'rm') {
        removedCalls.push(cmd);
        const drop = new Set(cmd.slice(3));
        running = running.filter((c) => !drop.has(c.id));
        return { code: 0, out: '' };
      }
      return { code: 1, out: 'unexpected' };
    };
    const res = stopJobContainers(['/tmp/run/cellA/work', '/tmp/run/cellA/home'], stub);
    expect(res.ok).toBe(true);
    expect(res.removed.sort()).toEqual(['ctr_sidecar_1', 'ctr_task_1']);
    expect(res.remaining).toEqual([]);
    expect(removedCalls).toHaveLength(1);
    expect(running.map((c) => c.id)).toEqual(['ctr_other_2']);
    const stubborn = (cmd: string[]) => {
      if (cmd[1] === 'ps') return { code: 0, out: 'ctr_stuck\n' };
      if (cmd[1] === 'inspect') return { code: 0, out: 'ctr_stuck\tproj_s\t/tmp/run/cellA/work\n' };
      if (cmd[1] === 'rm') return { code: 1, out: 'cannot remove' };
      return { code: 1, out: '' };
    };
    const res2 = stopJobContainers(['/tmp/run/cellA/work'], stubborn);
    expect(res2.ok).toBe(false);
    expect(res2.remaining).toEqual(['ctr_stuck']);
    // Vanished unrelated container between docker ps -q and docker inspect must NOT fail healthy pre-start cleanup
    const vanishStub = (cmd: string[]) => {
      if (cmd[1] === 'ps') return { code: 0, out: 'ctr_gone\nctr_other\n' };
      if (cmd[1] === 'inspect') {
        const ids = cmd.slice(4);
        if (ids.includes('ctr_gone')) return { code: 1, out: 'Error: No such object: ctr_gone\n' };
        return { code: 0, out: 'ctr_other\tproj_other\t/tmp/run/cellZ/work\n' };
      }
      return { code: 1, out: 'unexpected' };
    };
    expect(stopJobContainers(['/tmp/run/cellA/work'], vanishStub)).toEqual({ ok: true, removed: [], remaining: [] });
    // Partial removal where task dies but compose sidecar survives MUST report ok: false with sidecar in remaining
    let partialRunning = [
      { id: 'ctr_task_p', project: 'harbor_proj_p', mounts: ['/tmp/run/cellP/work'] },
      { id: 'ctr_sidecar_p', project: 'harbor_proj_p', mounts: [] },
    ];
    const partialStub = (cmd: string[]) => {
      if (cmd[1] === 'ps') return { code: 0, out: partialRunning.map((c) => c.id).join('\n') + '\n' };
      if (cmd[1] === 'inspect') {
        const ids = new Set(cmd.slice(4));
        return { code: 0, out: partialRunning.filter((c) => ids.has(c.id)).map((c) => c.id + '\t' + c.project + '\t' + c.mounts.join('|')).join('\n') + '\n' };
      }
      if (cmd[1] === 'rm') {
        partialRunning = partialRunning.filter((c) => c.id !== 'ctr_task_p');
        return { code: 1, out: 'failed to remove sidecar' };
      }
      return { code: 1, out: '' };
    };
    const resPartial = stopJobContainers(['/tmp/run/cellP/work'], partialStub);
    expect(resPartial.ok).toBe(false);
    expect(resPartial.removed).toEqual(['ctr_task_p']);
    expect(resPartial.remaining).toEqual(['ctr_sidecar_p']);
    // QM standalone postgres/core containers mounting qm-state/pg and qm-state/data are also matched and removed
    let qmRunning = [
      { id: 'ctr_qm_pg', project: '', mounts: ['/tmp/run/cellQ/qm-state/pg'] },
      { id: 'ctr_qm_core', project: '', mounts: ['/tmp/run/cellQ/qm-state/data'] },
    ];
    const qmStub = (cmd: string[]) => {
      if (cmd[1] === 'ps') return { code: 0, out: qmRunning.map((c) => c.id).join('\n') + '\n' };
      if (cmd[1] === 'inspect') {
        const ids = new Set(cmd.slice(4));
        return { code: 0, out: qmRunning.filter((c) => ids.has(c.id)).map((c) => c.id + '\t' + c.project + '\t' + c.mounts.join('|')).join('\n') + '\n' };
      }
      if (cmd[1] === 'rm') {
        const drop = new Set(cmd.slice(3));
        qmRunning = qmRunning.filter((c) => !drop.has(c.id));
        return { code: 0, out: '' };
      }
      return { code: 1, out: '' };
    };
    const resQm = stopJobContainers(['/tmp/run/cellQ/work', '/tmp/run/cellQ/home', '/tmp/run/cellQ/qm-state'], qmStub);
    expect(resQm.ok).toBe(true);
    expect(resQm.removed.sort()).toEqual(['ctr_qm_core', 'ctr_qm_pg']);
  });
});
