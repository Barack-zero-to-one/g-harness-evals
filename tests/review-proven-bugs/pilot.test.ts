// review-proven-bugs pilot driver (rig/pilot.ts), keyless: the per-arm plan from the receipts, whole arms per shard, the
// score inputs, and the output-limit probe's reading.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeLedgers, readLedger } from '../../runner/ledger/budget-ledger.ts';
import type { InterimLook } from '../../scripts/review-proven-bugs/score/interim.ts';
import { guard, guardSpend, perArm } from '../../scripts/review-proven-bugs/rig/budget-guard.ts';
import {
  archiveFailedAttempt,
  buildScoreInputs,
  changedLines,
  COUNTED_PASSES,
  DEFAULT_CELLS_PATH,
  DEFAULT_COUNTED_BUDGETS_PATH,
  DEFAULT_COUNTED_PREFIX,
  dirOf,
  executeWithRigRetry,
  resumeUnit,
  openShardLeases,
  settleOpenReservations,
  shardPreflight,
  type Plan,
  HALF1_BUGS,
  HALF1_CLEAN,
  interleaveUnits,
  leaseRunId,
  loadArmBudgets,
  makePlan,
  outputLimit,
  parsePasses,
  perSessionUsd,
  PILOT_ARMS,
  removeWorkspaces,
  scoreRow,
  selectHalf,
  shouldCheckToldStop,
  stageScale,
  tagRigBudgetStop,
  UNANCHORED_FILE,
} from '../../scripts/review-proven-bugs/rig/pilot.ts';
import { armSpec } from '../../scripts/review-proven-bugs/rig/prompt.ts';
import { interimUnits, scoreInterim } from '../../scripts/review-proven-bugs/score/interim.ts';
import { bugMaterial } from '../../scripts/review-proven-bugs/score/judge.ts';
import { checkSessions, loadSuite, readJsonl, score } from '../../scripts/review-proven-bugs/score/score.ts';
import type { BugUnit, CellConfig, CleanUnit, JudgeRow, SessionRecord as ScoreSession } from '../../scripts/review-proven-bugs/score/types.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'rpb-pilot-test-'));
afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });

const units = Array.from({ length: 16 }, (_, i) => 'o/r#' + (i + 1) + '@' + String(i).padStart(12, '0'));

describe('plan', () => {
  const p = makePlan(units, units.slice(12));
  test('nine arms, one lease each, every arm in one shard', () => {
    expect(p.arms.map((a) => a.arm)).toEqual([...PILOT_ARMS]);
    expect(p.arms.map((a) => a.run_id)).toContain('review-proven-bugs-pilot-h1-told');
    expect(leaseRunId('H4-plain')).toBe('review-proven-bugs-pilot-h4-plain');
    expect(p.shards.flatMap((s) => s.arms).sort()).toEqual([...PILOT_ARMS].sort());
    expect(p.arms.every((a) => a.sessions === 16 * a.passes && a.in_flight === 'requested')).toBe(true);
    expect(PILOT_ARMS).not.toContain('H3-installed');
    expect(PILOT_ARMS).not.toContain('H3-told');
    expect(p.arms.filter((a) => a.told).map((a) => a.arm)).toEqual(['H1-told', 'H2-told', 'H4-told']);
  });
  test('passes are per arm: H1-installed and H3-plain twice by default, and settable', () => {
    expect(Object.fromEntries(p.arms.map((a) => [a.arm, a.passes]))).toMatchObject({ 'H1-installed': 2, 'H3-plain': 2, 'H1-plain': 1, 'H4-plain': 1 });
    expect(p.arms.find((a) => a.arm === 'H1-installed')!.sessions).toBe(32);
    const q = makePlan(units, [], undefined, 2400, parsePasses('H1-installed=2,H3-plain=2,H4-plain=2'));
    expect(q.arms.find((a) => a.arm === 'H4-plain')!.sessions).toBe(32);
    expect(q.arms.find((a) => a.arm === 'H4-plain')!.estimate_usd).toBeCloseTo(2 * p.arms.find((a) => a.arm === 'H4-plain')!.estimate_usd, 1);
    expect(() => parsePasses('H3-told=2')).toThrow();
    expect(() => parsePasses('H1-plain=0')).toThrow();
  });
  test('an arm split across shards, left out or unknown is refused', () => {
    expect(() => makePlan(units, [], 'H1-plain;H1-plain')).toThrow(/twice H1-plain/);
    expect(() => makePlan(units, [], 'H1-plain')).toThrow(/missing/);
    expect(() => makePlan(units, [], PILOT_ARMS.join(',') + ',H3-told')).toThrow(/extra H3-told/);
  });
  test('per-session estimates come from the receipts', () => {
    expect(perSessionUsd('H1-plain').usd).toBeCloseTo((1.907 + 4.219) / 13, 6);
    expect(perSessionUsd('H1-told').usd).toBeCloseTo(6.246, 6);
    expect(perSessionUsd('H1-told').basis).toContain('cut session floor');
    expect(stageScale('H2')).toBeCloseTo(((1.509 + 2.42) / 14) / 0.13, 6);
    expect(perSessionUsd('H2-told').usd).toBeCloseTo(2.399 * stageScale('H2'), 6);
    expect(perSessionUsd('H4-plain').usd).toBeCloseTo(0.035 * stageScale('H1'), 6);
    expect(perSessionUsd('H3-plain').usd).toBeCloseTo(1.603 / 8, 6);
  });
  test('budgets cover the estimate and the first start, and the lease sits above the budget', () => {
    for (const a of p.arms) {
      expect(a.budget_usd).toBeGreaterThanOrEqual(a.estimate_usd * 1.5 - 0.01);
      expect(a.budget_usd).toBeGreaterThan(a.next_reservation_usd);
      expect(a.lease_usd).toBeGreaterThan(a.budget_usd);
      expect(guard({ settled_usd: 0, inflight_reserved_usd: 0, max_inflight_reserved_usd: 0, in_flight_sessions: [], requested_inflight_usd: 0, requested_largest_usd: 0 }, perArm(a.budget_usd, 'requested', a.told), { nextReservationUsd: a.next_reservation_usd }).stop).toBe(false);
    }
  });
  test("Stage-0b's astra request does not stop H1-told's arm", () => {
    const h1t = p.arms.find((a) => a.arm === 'H1-told')!;
    const s = { settled_usd: 12.8869, inflight_reserved_usd: 7.64841, max_inflight_reserved_usd: 7.64841, in_flight_sessions: ['trial-token:rpb-pilot-h1-told-x'], requested_inflight_usd: 1.28747, requested_largest_usd: 1.28747 };
    expect(guard(s, perArm(h1t.budget_usd, 'requested', true)).stop).toBe(false);
  });
  test('arms with an openai second-model reader size their proxy lease above worst-case Astra reservations', () => {
    for (const id of ['H1-installed', 'H1-told', 'H4-told']) {
      const a = p.arms.find((x) => x.arm === id)!;
      expect(a.lease_usd - a.budget_usd).toBeGreaterThanOrEqual(29 * 4);
    }
  });
  test('multi-subagent Codex review arms reserve at least +$25 concurrent headroom (6+ parallel subagents)', () => {
    for (const id of ['H2-installed', 'H2-told']) {
      const a = p.arms.find((x) => x.arm === id)!;
      expect(a.lease_usd - a.budget_usd).toBeGreaterThanOrEqual(25);
    }
    expect(p.arms.find((x) => x.arm === 'H2-installed')!.lease_usd - p.arms.find((x) => x.arm === 'H2-installed')!.budget_usd).toBeGreaterThanOrEqual(5 * 6);
  });
});

describe('score inputs', () => {
  test('scoreRow prefers normalised path/head_lines, keeps unanchored findings for volume, adds skill_opened on installed/told, and drops findings on gaps', () => {
    const rec = {
      cell: 'H1', arm: 'installed', pass: 1, unit: 'o/r#1@abc', terminal: { state: 'ok' },
      findings: [
        { id: 'p1-1', file: '/workspace/a.py', path: 'a.py', lines: [1, 2], head_lines: [3, 4], blocking: false, claim: 'c' },
        { id: 'p1-2', file: null, path: null, lines: null, head_lines: null, blocking: true, claim: 'd' },
        { id: 'p1-3', file: 'b.py', path: 'b.py', lines: null, head_lines: null, blocking: false, claim: 'file-only' },
      ],
      exposure: { skill_opened: true },
      cost: { usd: 0.5 }, wall_ms: 61_400,
    };
    expect(scoreRow(rec)).toEqual({
      cell: 'H1', arm: 'installed', pass: 1, unit: 'o/r#1:abc', status: 'ok',
      findings: [
        { id: 'p1-1', file: 'a.py', lines: [3, 4], blocking: false, claim: 'c' },
        { id: 'p1-2', file: UNANCHORED_FILE, lines: [1, 1], blocking: true, claim: 'd' },
        { id: 'p1-3', file: UNANCHORED_FILE, lines: [1, 1], blocking: false, claim: 'file-only' },
      ],
      usd: 0.5, wall_seconds: 61, skill_opened: true,
    });
    expect(scoreRow({ ...rec, arm: 'plain' })).not.toHaveProperty('skill_opened');
    expect(scoreRow({ ...rec, arm: 'told', exposure: { skill_opened: false } }).skill_opened).toBe(false);
    expect(scoreRow({ ...rec, terminal: { state: 'timeout' } }).findings).toEqual([]);
    expect(scoreRow({ ...rec, cost: { usd: null } }).usd).toBeNull();
    expect(scoreRow({ ...rec, arm: 'plain', audit: { verdict: 'contaminated' } }).audit).toBe('contaminated');
    expect(scoreRow(rec)).not.toHaveProperty('audit');
  });
  test('changed lines are the head side of the PR diff', () => {
    const d = mkdtempSync(join(tmpdir(), 'rpb-pilot-'));
    const git = (...a: string[]) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).stdout.trim();
    git('init', '-q'); writeFileSync(join(d, 'f.txt'), 'a\nb\nc\n'); writeFileSync(join(d, 'é.txt'), 'p\nq\nr\ns\n'); git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(d, 'f.txt'), 'a\nB\nc\nd\ne\n'); writeFileSync(join(d, 'é.txt'), 'p\n++ y\nq\nr\nS\n'); git('commit', '-qam', 'head');
    expect(changedLines(d, base, git('rev-parse', 'HEAD'))).toEqual([{ file: 'f.txt', ranges: [[2, 2], [4, 5]] }, { file: 'é.txt', ranges: [[2, 2], [5, 5]] }]);
  });
});

describe('output-limit probe', () => {
  test('128,001 is the cap the probe proxy injects; any other value is the client own', () => {
    expect(outputLimit({ model: 'gpt-6.2-sol', max_output_tokens: 128_001 })).toEqual({ model: 'gpt-6.2-sol', fields: { max_output_tokens: 128_001 }, stated_none: true });
    expect(outputLimit({ model: 'claude-opus-5-5', max_tokens: 128_000 }).stated_none).toBe(false);
    expect(outputLimit({}).stated_none).toBe(false);
  });
});

describe('Item 1: counted plan mode, explicit prereg caps, arm subsets, run-id prefix and --resume lease reuse', () => {
  const EXPECTED_PREREG_CAPS: Record<string, number> = {
    'H1-plain': 420,
    'H1-installed': 270,
    'H1-told': 1750,
    'H2-plain': 70,
    'H2-installed': 180,
    'H2-told': 840,
    'H3-plain': 40,
    'H4-plain': 90,
    'H4-told': 790,
  };

  test('loadArmBudgets reads exact prereg Pilot table caps from prereg-plan-cost.json and plain JSON maps', () => {
    const loaded = loadArmBudgets(DEFAULT_COUNTED_BUDGETS_PATH);
    expect(loaded.budgets).toEqual(EXPECTED_PREREG_CAPS);

    const customPath = join(tmp, 'custom-budgets.json');
    writeFileSync(customPath, JSON.stringify({ 'H1-plain': 420, 'H3-plain': 40 }));
    expect(loadArmBudgets(customPath).budgets).toEqual({ 'H1-plain': 420, 'H3-plain': 40 });
  });

  test('counted plan uses explicit caps (never Stage-0 RECEIPTS*1.5), --run-id-prefix, H1-plain=4 passes, and arm subsets', () => {
    const loaded = loadArmBudgets(DEFAULT_COUNTED_BUDGETS_PATH);
    const halfUnits = Array.from({ length: 100 }, (_, i) => 'o/r#' + (i + 1) + '@' + String(i).padStart(12, '0'));
    const full = makePlan(halfUnits, halfUnits.slice(75), undefined, 2400, undefined, {
      mode: 'counted',
      runIdPrefix: DEFAULT_COUNTED_PREFIX,
      budgets: loaded.budgets,
      budgetSource: loaded.source,
    });
    expect(full.mode).toBe('counted');
    expect(full.run_id_prefix).toBe('review-proven-bugs-2026-12');
    expect(Object.fromEntries(full.arms.map((a) => [a.arm, a.budget_usd]))).toEqual(EXPECTED_PREREG_CAPS);
    expect(full.total_budget_usd).toBe(4450);
    expect(Object.fromEntries(full.arms.map((a) => [a.arm, a.passes]))).toMatchObject({ ...COUNTED_PASSES, 'H1-installed': 1, 'H3-plain': 1 });
    expect(full.arms.find((a) => a.arm === 'H1-plain')!.run_id).toBe('review-proven-bugs-2026-12-h1-plain');
    expect(full.arms.find((a) => a.arm === 'H1-plain')!.sessions).toBe(400);
    expect(full.arms.every((a) => a.basis.startsWith('prereg cap'))).toBe(true);
    expect(leaseRunId('H2-told', 'review-proven-bugs-2026-12')).toBe('review-proven-bugs-2026-12-h2-told');

    // Arm subset in --shards is allowed in counted mode (e.g. canary shard or post-interim survivors)
    const subset = makePlan(halfUnits, halfUnits.slice(75), 'H1-plain;H3-plain', 2400, parsePasses('H1-plain=4'), {
      mode: 'counted',
      runIdPrefix: 'review-proven-bugs-2026-12',
      budgets: loaded.budgets,
    });
    expect(subset.arms.map((a) => a.arm)).toEqual(['H1-plain', 'H3-plain']);
    expect(subset.shards.map((s) => s.arms)).toEqual([['H1-plain'], ['H3-plain']]);
    expect(subset.total_budget_usd).toBe(460);

    // Counted mode refuses if an arm has no explicit budget
    expect(() => makePlan(halfUnits, [], 'H1-plain', 2400, undefined, { mode: 'counted', budgets: {} })).toThrow(/explicit positive cap/);
  });

  test('CLI plan --counted --half 1 records explicit caps, prefix, half, interleaved 75+25 units and QM pin', () => {
    const bugIds = Array.from({ length: 150 }, (_, i) => 'org/b#' + (i + 1) + '@' + String(i + 1).padStart(12, '0'));
    const cleanIds = Array.from({ length: 50 }, (_, i) => 'org/c#' + (i + 1) + ':decoy');
    const bugFile = join(tmp, 'bugs.txt'), cleanFile = join(tmp, 'clean.txt'), out1 = join(tmp, 'plan-h1.json'), out2 = join(tmp, 'plan-h2.json');
    writeFileSync(bugFile, bugIds.join('\n') + '\n');
    writeFileSync(cleanFile, cleanIds.join('\n') + '\n');
    const qmSha = '104de5ba8a4bbfc953d5b758d472f9db86d0a363';
    const qmDate = '2026-12-01T11:48:14Z';
    const cli = (...a: string[]) => spawnSync(process.execPath, [join(ROOT, 'scripts/review-proven-bugs/rig/pilot.ts'), ...a], { encoding: 'utf8', env: { PATH: process.execPath.replace(/\/[^/]+$/, '') + ':/usr/local/bin:/usr/bin:/bin', HOME: tmp } });

    const r1 = cli('plan', '--counted', '--run-id-prefix', 'review-proven-bugs-2026-12', '--order', bugFile, '--clean', cleanFile, '--half', '1', '--shards', 'H1-plain;H3-plain', '--passes', 'H1-plain=4', '--qm-commit', qmSha, '--qm-commit-date', qmDate, '--out', out1);
    expect(r1.stderr).toBe('');
    expect(r1.status).toBe(0);
    const p1 = JSON.parse(readFileSync(out1, 'utf8'));
    expect(p1.mode).toBe('counted');
    expect(p1.half).toBe(1);
    expect(p1.units).toHaveLength(100);
    expect(p1.clean).toHaveLength(25);
    expect(p1.qm).toMatchObject({ commit: qmSha, commit_date: qmDate });
    expect(p1.arms.find((a: any) => a.arm === 'H1-plain')).toMatchObject({ budget_usd: 420, passes: 4, run_id: 'review-proven-bugs-2026-12-h1-plain' });
    expect(p1.arms.find((a: any) => a.arm === 'H3-plain')).toMatchObject({ budget_usd: 40, passes: 1, run_id: 'review-proven-bugs-2026-12-h3-plain' });

    const r2 = cli('plan', '--counted', '--run-id-prefix', 'review-proven-bugs-2026-12', '--order', bugFile, '--clean', cleanFile, '--half', '2', '--shards', 'H1-plain;H3-plain', '--passes', 'H1-plain=4', '--qm-commit', qmSha, '--qm-commit-date', qmDate, '--out', out2);
    expect(r2.status).toBe(0);
    const p2 = JSON.parse(readFileSync(out2, 'utf8'));
    expect(p2.half).toBe(2);
    expect(p2.draw_offset).toBe(100);
    expect(p2.units).toHaveLength(100);
    expect(p2.clean).toHaveLength(25);
    // Half 1 and half 2 keep identical arm run_id and lease_usd so --resume reopens the exact same lease
    expect(p2.arms.map((a: any) => [a.arm, a.run_id, a.budget_usd, a.lease_usd])).toEqual(p1.arms.map((a: any) => [a.arm, a.run_id, a.budget_usd, a.lease_usd]));
  });

  test('--resume reopens the same open arm lease (newRun=false) so one arm budget spans both halves', () => {
    const ledger = join(tmp, 'resume-h3.sqlite');
    const runId = leaseRunId('H3-plain', DEFAULT_COUNTED_PREFIX);
    const leaseUsd = 50;
    // Half 1 opens lease with newRun: true and spends $18
    const half1 = BudgetRun.openLease({ runId, leaseUsd, ledgerPath: ledger, maxOutputTokens: 128_000, newRun: true });
    const e1 = half1.reserve(2, 'anthropic:claude-opus-5-5 messages [trial-token:h1]');
    half1.settle(e1, { usd: 18 });
    // Half 2 (--resume) opens lease with newRun: false and spends $15 under the SAME runId and cap
    const half2 = BudgetRun.openLease({ runId, leaseUsd, ledgerPath: ledger, maxOutputTokens: 128_000, newRun: false });
    const e2 = half2.reserve(2, 'anthropic:claude-opus-5-5 messages [trial-token:h2]');
    half2.settle(e2, { usd: 15 });
    const sp = guardSpend({ ledgerPath: ledger, runIds: [runId] });
    expect(sp.settled_usd).toBeCloseTo(33, 6);
    // Guard against the single $40 arm budget sees cumulative $33 from both halves
    expect(guard(sp, perArm(40, 'requested', false), { nextReservationUsd: 4.7 }).stop).toBe(false);
    expect(guard(sp, perArm(40, 'requested', false), { nextReservationUsd: 7.5 }).stop).toBe(true);
  });
});

describe('Item 2: counted halves (half 1 = exact 75 bugs + 25 clean, interleaved; half 2 = the rest)', () => {
  const bugs = Array.from({ length: 150 }, (_, i) => 'o/b#' + (i + 1) + '@' + String(i + 1).padStart(12, '0'));
  const clean = Array.from({ length: 50 }, (_, i) => 'o/c#' + (i + 1) + ':decoy');

  test('half 1 is exactly first 75 bugs + first 25 clean in draw order, interleaved for every --units-limit >= 2', () => {
    const h1 = selectHalf(bugs, clean, 1);
    expect(h1.bugs).toEqual(bugs.slice(0, HALF1_BUGS));
    expect(h1.clean).toEqual(clean.slice(0, HALF1_CLEAN));
    expect(h1.bugs).toHaveLength(75);
    expect(h1.clean).toHaveLength(25);
    expect(h1.units).toHaveLength(100);
    expect(h1.drawOffset).toBe(0);

    const cleanSet = new Set(h1.clean);
    // Relative draw order preserved within bugs and within clean
    expect(h1.units.filter((u) => !cleanSet.has(u))).toEqual(h1.bugs);
    expect(h1.units.filter((u) => cleanSet.has(u))).toEqual(h1.clean);
    // --units-limit truncation never produces bugs-only for any limit >= 2
    for (const k of [2, 3, 4, 5, 10, 20, 50, 100]) {
      const prefix = h1.units.slice(0, k);
      expect(prefix.some((u) => !cleanSet.has(u))).toBe(true);
      expect(prefix.some((u) => cleanSet.has(u))).toBe(true);
    }
  });

  test('half 2 is the exact remaining 75 bugs + 25 clean, disjoint from half 1, with drawOffset 100', () => {
    const h1 = selectHalf(bugs, clean, 1);
    const h2 = selectHalf(bugs, clean, 2);
    expect(h2.bugs).toEqual(bugs.slice(75));
    expect(h2.clean).toEqual(clean.slice(25));
    expect(h2.units).toHaveLength(100);
    expect(h2.drawOffset).toBe(100);
    const combined = new Set([...h1.units, ...h2.units]);
    expect(combined.size).toBe(200);
  });

  test('interleaveUnits and selectHalf reject invalid or overlapping draws', () => {
    expect(interleaveUnits(['b1', 'b2'], ['c1'])).toEqual(['b1', 'c1', 'b2']);
    expect(() => selectHalf(bugs.slice(0, 74), clean, 1)).toThrow(/fewer than half 1/);
    expect(() => selectHalf(bugs, clean.slice(0, 24), 1)).toThrow(/fewer than half 1/);
    expect(() => selectHalf([...bugs.slice(0, 149), bugs[0]!], clean, 1)).toThrow(/duplicate/);
    expect(() => selectHalf(bugs, [bugs[0]!, ...clean.slice(1)], 1)).toThrow(/both bug and clean/);
  });
});

describe('Item 3: score-inputs for counted pool, break_zones, fix evidence, cells.json, skill_opened and rig exclusions', () => {
  function makeUnitDir(unitsRoot: string, id: string, file: string, baseText: string, headText: string) {
    const udir = join(unitsRoot, dirOf(id));
    const repo = join(udir, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => {
      const r = spawnSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...a], { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(r.stderr);
      return r.stdout.trim();
    };
    git('init', '-q');
    writeFileSync(join(repo, file), baseText);
    git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, file), headText);
    git('commit', '-qam', 'head');
    const head = git('rev-parse', 'HEAD');
    writeFileSync(join(udir, 'unit.json'), JSON.stringify({ unit: id, repo: id.split('#')[0], merge_base: base, head, base_branch: 'main' }));
    return { base, head };
  }

  test('buildScoreInputs produces counted suite/sessions/cells accepted by loadSuite, checkSessions, score, bugMaterial and interimUnits', () => {
    const root = mkdtempSync(join(tmp, 'si-'));
    const unitsDir = join(root, 'units');
    const evDir = join(root, 'suite', 'ev');
    mkdirSync(evDir, { recursive: true });
    const bugId = 'org/repo#10@000000000010';
    const cleanId = 'org/clean#20:decoy';
    const bGit = makeUnitDir(unitsDir, bugId, 'app.py', 'x = 1\ny = 2\n', 'x = 1\ny = 3\nz = 4\n');
    const cGit = makeUnitDir(unitsDir, cleanId, 'util.ts', 'export const a = 1;\n', 'export const a = 2;\nexport const b = 3;\n');

    writeFileSync(join(evDir, 'fix.diff'), '--- a/app.py\n+++ b/app.py\n@@ -2 +2 @@\n-y = 3\n+y = 2\n');
    writeFileSync(join(evDir, 'fix-test.txt'), 'def test_y(): assert y == 2\n');
    writeFileSync(join(evDir, 'failure.txt'), 'AssertionError: 3 != 2\n');

    const candPath = join(root, 'suite', 'candidate-suite.json');
    writeFileSync(candPath, JSON.stringify({
      units: [{
        id: bugId.replace('@', ':'), repo: 'org/repo', language: 'python', pr: 10, base: bGit.base, head: bGit.head,
        stratum: 'modification', location: [{ path: 'app.py', ranges: [[2, 3]] }],
        fix: { sha: 'deadbeef'.repeat(5), diff: 'ev/fix.diff', test: 'ev/fix-test.txt', failure_output: 'ev/failure.txt' },
      }],
    }));
    // Decoys in decoy-break.ts clean-units.json array format carrying break_zones
    const decPath = join(root, 'suite', 'clean-units.json');
    writeFileSync(decPath, JSON.stringify([{
      id: cleanId, repo: 'org/clean', language: 'typescript', pr: 20, base: cGit.base, head: cGit.head,
      kind: 'clean', pool: 'counted', draw: 1, changed: [{ file: 'util.ts', ranges: [[1, 2]] }],
      break_zones: [{ file: 'util.ts', ranges: [[2, 2]] }],
    }]));

    const budgets = loadArmBudgets(DEFAULT_COUNTED_BUDGETS_PATH).budgets;
    const plan = makePlan([bugId, cleanId], [cleanId], undefined, 2400, undefined, { mode: 'counted', budgets });

    const resDir = join(root, 'results');
    const writeSess = (armId: string, pass: number, unit: string, rec: Record<string, unknown>) => {
      const d = join(resDir, 'sessions', armId, 'p' + pass, dirOf(unit));
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'session.json'), JSON.stringify(rec));
    };
    // Anchored + unanchored finding on bug PR in H1-installed (skill_opened: true)
    writeSess('H1-installed', 1, bugId, {
      cell: 'H1', arm: 'installed', pass: 1, unit: bugId, terminal: { state: 'ok', detail: '2 findings', exit_code: 0 },
      findings: [
        { id: 'p1-1', file: '/workspace/app.py', path: 'app.py', lines: [99, 100], head_lines: [2, 2], blocking: false, claim: 'wrong y' },
        { id: 'p1-2', file: 'app.py', path: 'app.py', lines: null, head_lines: null, blocking: true, claim: 'unanchored volume note' },
      ],
      exposure: { skill_opened: true }, cost: { usd: 1.2 }, wall_ms: 45_000,
    });
    // Clean PR finding on break zone (neutral) + unanchored finding (counted in volume, not a flag)
    writeSess('H1-installed', 1, cleanId, {
      cell: 'H1', arm: 'installed', pass: 1, unit: cleanId, terminal: { state: 'ok', detail: '2 findings', exit_code: 0 },
      findings: [
        { id: 'p1-1', file: 'util.ts', path: 'util.ts', lines: [2, 2], head_lines: [2, 2], blocking: true, claim: 'zone hit' },
        { id: 'p1-2', file: null, path: null, lines: null, head_lines: null, blocking: true, claim: 'unanchored clean note' },
      ],
      exposure: { skill_opened: false }, cost: { usd: 0.9 }, wall_ms: 30_000,
    });
    // Excluded rig failures: rig_budget_stop and rig_pin_mismatch
    writeSess('H1-told', 1, bugId, { cell: 'H1', arm: 'told', pass: 1, unit: bugId, terminal: { state: 'rig_budget_stop', detail: 'watcher', exit_code: -1 }, findings: [], exposure: { skill_opened: true }, cost: { usd: 0.4 }, wall_ms: 10_000 });
    writeSess('H2-told', 1, bugId, { cell: 'H2', arm: 'told', pass: 1, unit: bugId, terminal: { state: 'rig_pin_mismatch', detail: 'missing end HEAD', exit_code: 124 }, findings: [], exposure: { skill_opened: true }, cost: { usd: 0.6 }, wall_ms: 20_000 });

    const outDir = join(root, 'score-in');
    const summary = buildScoreInputs({
      plans: [plan], resultsDirs: [resDir], unitsDir, candidatesPath: candPath, decoysPath: decPath,
      cellsPath: DEFAULT_CELLS_PATH, pool: 'counted', outDir,
    });
    expect(summary.pool).toBe('counted');
    expect(summary.sessions).toBe(2);
    expect(summary.excluded_rig_failures).toEqual({ rig_budget_stop: 1, rig_pin_mismatch: 1 });

    // Suite passes real scorer loadSuite, bugMaterial and break_zones validation
    const suite = loadSuite(join(outDir, 'suite.json'));
    expect(suite.units.every((u) => u.pool === 'counted')).toBe(true);
    const bugUnit = suite.units.find((u): u is BugUnit => u.kind === 'bug')!;
    const cleanUnit = suite.units.find((u): u is CleanUnit => u.kind === 'clean')!;
    expect(cleanUnit.break_zones).toEqual([{ file: 'util.ts', ranges: [[2, 2]] }]);
    const mat = bugMaterial(bugUnit, outDir);
    expect(mat).toContain('-y = 3');
    expect(mat).toContain('def test_y()');
    expect(mat).toContain('AssertionError: 3 != 2');

    // Sessions pass real checkSessions & score(); unanchored finding counts in volume without matching locations/guards
    const sessions = readJsonl<ScoreSession & { skill_opened?: boolean }>(join(outDir, 'sessions.jsonl'));
    checkSessions(suite, sessions);
    checkSessions(suite, [{ ...sessions[0]!, usd: null }]);
    expect(() => checkSessions(suite, [{ ...sessions[0]!, usd: -1 }])).toThrow(/usd is a non-negative number/);
    expect(() => buildScoreInputs({
      plans: [{ ...plan, qm: { commit: 'a'.repeat(40) } as never }, { ...plan, qm: { commit: 'b'.repeat(40) } as never }], resultsDirs: [resDir], unitsDir, candidatesPath: candPath, decoysPath: decPath,
      cellsPath: DEFAULT_CELLS_PATH, pool: 'counted', outDir: join(root, 'score-in-qm'),
    })).toThrow(/pin different QM commits/);
    expect(() => buildScoreInputs({
      plans: [plan], resultsDirs: [resDir, resDir], unitsDir, candidatesPath: candPath, decoysPath: decPath,
      cellsPath: DEFAULT_CELLS_PATH, pool: 'counted', outDir: join(root, 'score-in-dup'),
    })).toThrow(/appears in more than one results directory/);
    expect(sessions.map((s) => [s.unit, s.skill_opened, s.findings.length])).toEqual([
      [cleanId, false, 2],
      [bugId.replace('@', ':'), true, 2],
    ]);
    const judgeRows: JudgeRow[] = [{ cell: 'H1', arm: 'installed', pass: 1, unit: bugUnit.id, finding: 'p1-1', judge: 'openai:gpt-6.2-astra', verdict: 'match' }];
    const scored = score(suite, sessions, judgeRows, null);
    expect(scored.bugs[0]).toMatchObject({ findings: 2, located: { any: true, blocking: false }, caught: { any: true, blocking: false } });
    // On clean PR: p1-1 sits on break zone (neutral), p1-2 is unanchored (never flagged, still counted in findings=2)
    expect(scored.clean[0]).toMatchObject({ findings: 2, flags: [], any_flags: [] });
    expect(scored.clean[0]!.neutral).toHaveLength(1);

    // cells.json matches scripts/review-proven-bugs/score/cells.json directly (H3 primary=false with versus & no_verdict)
    const cells = JSON.parse(readFileSync(join(outDir, 'cells.json'), 'utf8')) as CellConfig[];
    const canonical = JSON.parse(readFileSync(DEFAULT_CELLS_PATH, 'utf8')) as CellConfig[];
    expect(cells).toEqual(canonical);
    expect(cells.find((c) => c.id === 'H3')).toMatchObject({ primary: false, versus: 'H1' });

    // interimUnits accepts a 75+25 counted suite built from half 1
    expect(interimUnits({ id: 'counted', units: [...Array.from({ length: 75 }, (_, i) => ({ ...bugUnit, id: 'b' + i, draw: i + 1 })), ...Array.from({ length: 25 }, (_, i) => ({ ...cleanUnit, id: 'c' + i, draw: 76 + i }))] }).size).toBe(100);
    expect(() => scoreInterim(suite, sessions, judgeRows)).toThrow(/fewer than the 75/);
  });
});

describe('Items 5, 6, 7: told-stop disabled in counted mode; rig_budget_stop & rig_pin_mismatch single rerun', () => {
  test('shouldCheckToldStop is false in counted mode and true for told arms in pilot mode', () => {
    expect(shouldCheckToldStop({ mode: 'counted' }, { told: true }, false)).toBe(false);
    expect(shouldCheckToldStop({ mode: 'pilot' }, { told: true }, false)).toBe(true);
    expect(shouldCheckToldStop({ mode: 'pilot' }, { told: false }, false)).toBe(false);
    expect(shouldCheckToldStop({ mode: 'pilot' }, { told: true }, true)).toBe(false);
  });

  test('tagRigBudgetStop marks both existing and missing session.json as rig_budget_stop with no findings', () => {
    const d1 = mkdtempSync(join(tmp, 'rbs-existing-'));
    writeFileSync(join(d1, 'session.json'), JSON.stringify({
      cell: 'H1', arm: 'told', pass: 1, unit: 'o/r#1@aaa',
      terminal: { state: 'failed', detail: 'exit 137', exit_code: 137 },
      parse: { outcome: 'findings', reason: null, findings: 1 },
      findings: [{ id: 'p1-1' }],
    }));
    const r1 = tagRigBudgetStop(d1, 'settled + bound reached cap', { arm: armSpec('H1-told'), unit: 'o/r#1@aaa', pass: 1, trialId: 't1' });
    expect(r1.terminal.state).toBe('rig_budget_stop');
    expect(r1.findings).toEqual([]);
    expect(JSON.parse(readFileSync(join(d1, 'session.json'), 'utf8')).terminal.state).toBe('rig_budget_stop');

    const d2 = mkdtempSync(join(tmp, 'rbs-missing-'));
    const r2 = tagRigBudgetStop(d2, 'watcher killed QM', { arm: armSpec('H3-plain'), unit: 'o/r#2@bbb', pass: 1, trialId: 't2', wallMs: 5000 });
    expect(r2.terminal.state).toBe('rig_budget_stop');
    expect(r2.wall_ms).toBe(5000);
    expect(existsSync(join(d2, 'session.json'))).toBe(true);
  });

  test('executeWithRigRetry reruns once on rig_budget_stop or rig_pin_mismatch, archives attempt 1, never reruns twice or on scored gaps', async () => {
    const res = mkdtempSync(join(tmp, 'retry-'));

    // 1) rig_budget_stop on attempt 1 -> rerun once -> succeeds on attempt 2
    const out1 = join(res, 'sessions', 'H1-told', 'p1', dirOf('o/r#1@a'));
    const calls1: number[] = [];
    const r1 = await executeWithRigRetry({
      results: res, armId: 'H1-told', pass: 1, unit: 'o/r#1@a', out: out1,
      runOnce: async (attempt) => {
        calls1.push(attempt);
        mkdirSync(out1, { recursive: true });
        writeFileSync(join(out1, 'session.json'), JSON.stringify({ terminal: { state: attempt === 1 ? 'rig_budget_stop' : 'ok' } }));
        return { row: { attempt }, rigFailure: attempt === 1 ? 'rig_budget_stop' : null, canRetry: async () => true };
      },
    });
    expect(calls1).toEqual([1, 2]);
    expect(r1.attempts).toBe(2);
    expect(r1.finalRigFailure).toBeNull();
    expect(existsSync(join(res, 'rig-retries', 'H1-told', 'p1', dirOf('o/r#1@a'), 'attempt-1', 'session.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(out1, 'session.json'), 'utf8')).terminal.state).toBe('ok');

    // 2) rig_pin_mismatch on both attempts -> caps at 1 rerun (2 attempts total) and leaves rig_pin_mismatch on disk
    const out2 = join(res, 'sessions', 'H2-told', 'p1', dirOf('o/r#2@b'));
    const calls2: number[] = [];
    const r2 = await executeWithRigRetry({
      results: res, armId: 'H2-told', pass: 1, unit: 'o/r#2@b', out: out2,
      runOnce: async (attempt) => {
        calls2.push(attempt);
        mkdirSync(out2, { recursive: true });
        writeFileSync(join(out2, 'session.json'), JSON.stringify({ terminal: { state: 'rig_pin_mismatch' } }));
        return { row: { attempt }, rigFailure: 'rig_pin_mismatch', canRetry: async () => true };
      },
    });
    expect(calls2).toEqual([1, 2]);
    expect(r2.attempts).toBe(2);
    expect(r2.finalRigFailure).toBe('rig_pin_mismatch');
    expect(JSON.parse(readFileSync(join(out2, 'session.json'), 'utf8')).terminal.state).toBe('rig_pin_mismatch');

    // 3) rig_budget_stop when settled spend exhausted (canRetry=false) -> no rerun
    const out3 = join(res, 'sessions', 'H1-told', 'p1', dirOf('o/r#3@c'));
    const r3 = await executeWithRigRetry({
      results: res, armId: 'H1-told', pass: 1, unit: 'o/r#3@c', out: out3,
      runOnce: async (attempt) => {
        mkdirSync(out3, { recursive: true });
        writeFileSync(join(out3, 'session.json'), JSON.stringify({ terminal: { state: 'rig_budget_stop' } }));
        return { row: { attempt }, rigFailure: 'rig_budget_stop', canRetry: async () => false };
      },
    });
    expect(r3.attempts).toBe(1);
    expect(r3.finalRigFailure).toBe('rig_budget_stop');

    // 4) Scored gap (timeout) -> never rerun
    const out4 = join(res, 'sessions', 'H1-plain', 'p1', dirOf('o/r#4@d'));
    const r4 = await executeWithRigRetry({
      results: res, armId: 'H1-plain', pass: 1, unit: 'o/r#4@d', out: out4,
      runOnce: async (attempt) => ({ row: { attempt, terminal: 'timeout' }, rigFailure: null, canRetry: async () => true }),
    });
    expect(r4.attempts).toBe(1);
    expect(archiveFailedAttempt(res, 'H1-plain', 1, 'o/r#4@d', out4, 1)).toContain('rig-retries');
  });
});


test('removeWorkspaces deletes both workspaces and leaves only the session files', () => {
  const out = join(tmp, 'finished-session');
  for (const dir of ['task', 'trial']) {
    mkdirSync(join(out, dir, 'workspace'), { recursive: true });
    writeFileSync(join(out, dir, 'workspace', 'a.txt'), 'made up');
    writeFileSync(join(out, dir, 'kept.json'), '{}');
  }
  removeWorkspaces(out);
  expect(readdirSync(join(out, 'task'))).toEqual(['kept.json']);
  expect(readdirSync(join(out, 'trial'))).toEqual(['kept.json']);
  removeWorkspaces(join(tmp, 'never-ran'));
});

describe('--resume after a crash: the lease cap, the one rerun and half 2', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'rpb-resume-'));
  afterAll(() => { closeLedgers(); rmSync(tmp, { recursive: true, force: true }); });
  const plan = (half: 1 | 2) => ({ mode: 'counted', half, units: [], clean: [], time_budget_s: 60, total_estimate_usd: 0, total_budget_usd: 0, shards: [],
    arms: ['H1-told', 'H2-told'].map((arm) => ({ arm, told: true, run_id: 'review-proven-bugs-2026-12-' + arm.toLowerCase() })) }) as unknown as Plan;
  const P2 = ['H1', 'H2'];
  const look = (h1: string) => ({ record: 'review-proven-bugs-interim' as const, units: { bugs: HALF1_BUGS, clean: HALF1_CLEAN },
    decisions: [{ cell: 'H1', decision: h1, rule: '' }, { cell: 'H2', decision: 'continue', rule: '' }] }) as Pick<InterimLook, 'record' | 'units' | 'decisions'>;

  test('open reservations on a 128k-capped lease are charged at their reserved amount without a cap mismatch', () => {
    const ledger = join(tmp, 'settle.sqlite');
    const lease = BudgetRun.openLease({ runId: 'r-settle', leaseUsd: 10, ledgerPath: ledger, maxOutputTokens: 128_000, newRun: true });
    lease.reserve(1.5, 'dead request [k]');
    expect(() => BudgetRun.openLease({ runId: 'r-settle', leaseUsd: 10, ledgerPath: ledger })).toThrow('output cap');
    expect(settleOpenReservations(ledger, 'r-settle', 10)).toBe(1);
    expect(readLedger(ledger).entries.filter((e) => e.run_id === 'r-settle' && e.actual_usd === null)).toEqual([]);
    expect(settleOpenReservations(ledger, 'r-settle', 10)).toBe(0);
  });

  test('counted half 2 needs --resume, the half-1 interim look and each arm open lease; arms of a stopped cell are skipped', () => {
    const dir = join(tmp, 'half2');
    mkdirSync(dir, { recursive: true });
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, false, look('continue'), P2)).toThrow('only with --resume');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, null, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 150, clean: 50 } }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 70, clean: 23 } }, P2)).toThrow('needs --interim');
    // Individual kept/excluded/field invariants must hold, not just sums adding to 75 and 25
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 80, clean: 27 }, excluded: { bugs: -5, clean: -2 } }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 0, clean: 25 }, excluded: { bugs: 75, clean: 0 } }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 75, clean: 0 }, excluded: { bugs: 0, clean: 25 } }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 74.5, clean: 24.5 }, excluded: { bugs: 0.5, clean: 0.5 } }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: null as any }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), excluded: null as any }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), excluded: { bugs: 0 } as any }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), decisions: null as any }, P2)).toThrow('needs --interim');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), units: { bugs: 70, clean: 23 }, excluded: { bugs: 5, clean: 2 } }, P2)).toThrow('no open lease');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, look('stop-efficacy'), P2)).toThrow('no open lease review-proven-bugs-2026-12-h2-told');
    BudgetRun.openLease({ runId: 'review-proven-bugs-2026-12-h2-told', leaseUsd: 10, ledgerPath: join(dir, 'ledger-H2-told.sqlite'), maxOutputTokens: 128_000, newRun: true });
    expect([...shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, look('stop-efficacy'), P2)]).toEqual([['H1-told', 'its cell stopped at the interim look (stop-efficacy)']]);
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, look('continue'), P2)).toThrow('no open lease review-proven-bugs-2026-12-h1-told');
    expect(shardPreflight(plan(1), ['H1-told'], join(tmp, 'fresh'), false, null, P2).size).toBe(0);
    expect(() => shardPreflight({ ...plan(1), half: null }, ['H1-told'], join(tmp, 'fresh'), false, null, P2)).toThrow('one half at a time');
    expect(() => shardPreflight(plan(2), ['H1-told', 'H2-told'], dir, true, { ...look('continue'), decisions: [{ cell: 'H1', decision: 'continue', rule: '' }] }, P2)).toThrow('no single decision for H2');
    expect(() => shardPreflight(plan(2), ['H2-told'], dir, true, { ...look('continue'), decisions: [{ cell: 'H2', decision: 'continue', rule: '' }] }, P2)).toThrow('no single decision for H1');
  });

  test('every arm lease is open before a shard spends, so a resume finds each one and a fresh results dir is refused', () => {
    const dir = join(tmp, 'half1');
    expect(() => shardPreflight(plan(1), ['H1-told', 'H2-told'], dir, true, null, P2)).toThrow('no open lease review-proven-bugs-2026-12-h1-told');
    mkdirSync(dir, { recursive: true });
    openShardLeases({ ...plan(1), arms: plan(1).arms.map((a) => ({ ...a, lease_usd: 10 })) }, ['H1-told', 'H2-told'], dir, false);
    expect(BudgetRun.leaseMaxOutputTokens(join(dir, 'ledger-H2-told.sqlite'), 'review-proven-bugs-2026-12-h2-told')).toBe(128_000);
    expect(shardPreflight(plan(1), ['H1-told', 'H2-told'], dir, true, null, P2).size).toBe(0);
  });

  test('a rig failure gets exactly one rerun across a crash, and an interrupted attempt never uses it up', () => {
    const res = join(tmp, 'units');
    const session = (out: string, state: string) => { mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'session.json'), JSON.stringify({ terminal: { state } })); };
    const outOf = (u: string) => join(res, 'sessions', 'H1-plain', 'p1', dirOf(u));
    session(outOf('o/r#1@a'), 'ok');
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#1@a', outOf('o/r#1@a')).action).toBe('skip');
    session(outOf('o/r#2@b'), 'rig_budget_stop');
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#2@b', outOf('o/r#2@b'))).toMatchObject({ action: 'run', maxReruns: 0 });
    expect(existsSync(join(res, 'rig-retries', 'H1-plain', 'p1', dirOf('o/r#2@b'), 'attempt-1', 'session.json'))).toBe(true);
    session(outOf('o/r#2@b'), 'rig_pin_mismatch');
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#2@b', outOf('o/r#2@b')).action).toBe('not-run');
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#2@b', join(res, 'gone'))).toMatchObject({ action: 'run', maxReruns: 0 });
    mkdirSync(outOf('o/r#3@c'), { recursive: true });
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#3@c', outOf('o/r#3@c'))).toMatchObject({ action: 'run', maxReruns: 1 });
    expect(existsSync(outOf('o/r#3@c'))).toBe(false);
    expect(existsSync(join(res, 'rig-retries', 'H1-plain', 'p1', dirOf('o/r#3@c')))).toBe(false);
    expect(existsSync(join(res, 'interrupted', 'H1-plain', 'p1', dirOf('o/r#3@c')))).toBe(true);
    // a crash between archiving's mkdir and its rename leaves an empty retry dir: the rerun is still owed
    session(outOf('o/r#4@d'), 'rig_budget_stop');
    mkdirSync(join(res, 'rig-retries', 'H1-plain', 'p1', dirOf('o/r#4@d')), { recursive: true });
    expect(resumeUnit(res, 'H1-plain', 1, 'o/r#4@d', outOf('o/r#4@d'))).toMatchObject({ action: 'run', maxReruns: 0 });
  });

  test('a location the recorder rejected (head_lines null) stays unanchored instead of falling back to the raw lines', () => {
    const row = scoreRow({ cell: 'H1', arm: 'plain', pass: 1, unit: 'o/r#1@a', terminal: { state: 'ok' }, cost: { usd: 1 }, wall_ms: 0,
      findings: [{ id: 'p1-1', path: 'a.py', lines: [40, 41], head_lines: null, blocking: true, claim: 'past EOF' }] });
    expect(row.findings).toEqual([{ id: 'p1-1', file: UNANCHORED_FILE, lines: [1, 1], blocking: true, claim: 'past EOF' }]);
  });
});
