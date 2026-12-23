#!/usr/bin/env bun
// The R111 pilot driver for review-proven-bugs (internal-task-a WP2; internal-task-b, 2026-11-30). Nine arms, whole arms per VM, one
// metering lease per arm (review-proven-bugs-pilot-<arm>), each arm guarded on its own spend by budget-guard.ts's per-arm
// mode: the arm's billed spend plus its largest in-flight request sized by what it asked for (`requested`) stays under the
// arm's budget, and told arms run one session at a time. Sessions run one after another within a shard, so wall-time
// numbers are uncontended; arms in a shard run one after another too. QM bakes each unit into its own sandbox image
// (about 1.7 GB); the driver removes a unit's image after its last H3 pass.
//
// Arms: H1 plain/installed/told (Claude Code, Opus 5.5), H2 plain/installed/told (Codex, GPT-6.2 Sol), H3 plain (QM,
// qm-session.ts), H4 plain/told (Claude Code, particle-1 on OpenRouter); no H3 installed or told. Units: the 12 pilot bug
// units (pilot-pool.json ranks 1 to 12) and WP3's 4 decoys, in one order file of unit ids, each a build-unit.ts unit dir
// under --units. Passes are per arm (--passes, default DEFAULT_PASSES): H1-installed and H3-plain run every unit twice so
// the judge check has 30 labelled outputs per arm; every other arm runs once. Pass p of a unit is session
// sessions/<arm>/p<p>/<unit>, with pass p in its record.
//
//   bun scripts/review-proven-bugs/rig/pilot.ts plan --order <ids file> [--clean <ids file>] [--shards <a,b;c;...>]
//       [--counted [--run-id-prefix review-proven-bugs-2026-12] [--budgets <file>] [--half 1|2]
//        [--qm-commit <sha> [--qm-commit-date <iso>]]]
//       [--passes H1-plain=4] [--time-budget 2400] --out plan.json
//     pilot mode: per-arm estimate from Stage-0/0b receipts; counted mode: explicit per-arm caps from
//     docs/benchmarks/2026-12-review-proven-bugs/prereg-plan-cost.json or --budgets, arm subsets allowed in --shards,
//     halves interleaved (half 1 = first 75 bugs + first 25 clean, half 2 = the rest), QM main resolved once.
//   bun scripts/review-proven-bugs/rig/pilot.ts run --plan plan.json --shard <n> --units <dir> --results <dir>
//       [--resume] [--interim <interim.json>] [--fake [--probe-output-limits]] [--units-limit <n>]
//     one shard: every arm in it, unit by unit. --resume reopens the same arm lease (omitting --new-run) so one arm
//     budget spans both halves; it refuses an arm whose open lease is not in --results. Counted half 2 also needs
//     --interim, the look interim.ts wrote on half 1, and skips the arms of every cell it stopped. Rig failures (rig_budget_stop, rig_pin_mismatch) rerun once and are excluded from scoring.
//     told-stop is disabled in counted mode.
//   bun scripts/review-proven-bugs/rig/pilot.ts score-inputs --plan plan.json [--plan ...] --results <dir> [--results ...]
//       --units <dir> --candidates <candidate-suite.json> [--decoys <clean-units-or-decoys.json>] [--evidence <dir>]
//       [--cells <cells.json>] [--pool pilot|counted] --out <dir>
//     <dir>/sessions.jsonl, <dir>/suite.json and <dir>/cells.json (read from scripts/review-proven-bugs/score/cells.json).
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { ensureInternalNetwork } from '../../../runner/trial/docker.ts';
import { RunProxy, trialKey, trialSlug, trialToken } from '../../../runner/trial/proxy.ts';
import type { CellConfig, SessionRecord as ScoreSession } from '../score/types.ts';
import type { InterimLook } from '../score/interim.ts';
import { guard, guardSpend, perArm, perArmLeaseUsd } from './budget-guard.ts';
import { readUsage } from '../../review-bugs/harness-review.ts';
import { BudgetRun, readLedger } from '../../../runner/ledger/budget-ledger.ts';
import { isRigFailure, type RigFailureState } from './gaps.ts';
import { meter } from './session.ts';
import { armSpec, type ArmSpec } from './prompt.ts';
import { resolveQmMain, type QmPin } from './qm-session.ts';
import { SESSION_SCHEMA, type SessionRecord } from './record.ts';
import { armReservationHeadroom, CLAUDE_SECURITY_OPTS, imageFor, slotModels } from './smoke.ts';
import { evaluateToldStop, sweepArmContainers } from './told-stop.ts';

const ROOT = resolve(import.meta.dir, '../../..');
export const PILOT_ARMS = ['H1-plain', 'H1-installed', 'H1-told', 'H2-plain', 'H2-installed', 'H2-told', 'H3-plain', 'H4-plain', 'H4-told'] as const;
export const DEFAULT_PILOT_PREFIX = 'review-proven-bugs-pilot';
export const DEFAULT_COUNTED_PREFIX = 'review-proven-bugs-2026-12';
export const DEFAULT_COUNTED_BUDGETS_PATH = join(ROOT, 'docs/benchmarks/2026-12-review-proven-bugs/prereg-plan-cost.json');
export const DEFAULT_CELLS_PATH = join(ROOT, 'scripts/review-proven-bugs/score/cells.json');
export const HALF1_BUGS = 75;
export const HALF1_CLEAN = 25;
export const UNANCHORED_FILE = '__unanchored__';
export const leaseRunId = (arm: string, prefix = DEFAULT_PILOT_PREFIX) => prefix + '-' + arm.toLowerCase();
export const dirOf = (id: string) => id.replace(/[/#@:]/g, '_');

/** Receipts per arm: total list-price dollars over n sessions. stage: on Stage-0/0b units (the pilot's kind of PR);
 *  smoke: sindresorhus/ky#846 (README "Smoke"). cut: the session was stopped before it ended, so its cost is a floor. */
export interface Receipt { usd: number; n: number; on: 'stage' | 'smoke'; cut?: boolean; src: string }
export const RECEIPTS: Readonly<Record<string, Receipt[]>> = {
  'H1-plain': [{ usd: 1.907, n: 5, on: 'stage', src: 'Stage-0' }, { usd: 4.219, n: 8, on: 'stage', src: 'Stage-0b' }, { usd: 0.454, n: 1, on: 'smoke', src: 'smoke' }],
  'H1-installed': [{ usd: 2.919, n: 4, on: 'stage', src: 'Stage-0' }, { usd: 0.274, n: 1, on: 'smoke', src: 'smoke' }],
  'H1-told': [{ usd: 3.737, n: 1, on: 'smoke', src: 'smoke 2026-11-29' }, { usd: 4.401, n: 1, on: 'smoke', src: 'smoke 2026-11-30, Codex 0.172.0 reader' }, { usd: 6.246, n: 1, on: 'stage', cut: true, src: 'Stage-0b, stopped by C1 at 653 s' }],
  'H2-plain': [{ usd: 1.509, n: 6, on: 'stage', src: 'Stage-0' }, { usd: 2.42, n: 8, on: 'stage', src: 'Stage-0b' }, { usd: 0.13, n: 1, on: 'smoke', src: 'smoke' }],
  'H2-installed': [{ usd: 3.909, n: 6, on: 'stage', src: 'Stage-0 (5 ok, 1 failed)' }, { usd: 0.165, n: 1, on: 'smoke', src: 'smoke' }],
  'H2-told': [{ usd: 2.399, n: 1, on: 'smoke', src: 'smoke 2026-11-30, Codex 0.172.0' }, { usd: 0.597, n: 1, on: 'stage', cut: true, src: 'Stage-0, cut after 70 s' }],
  'H3-plain': [{ usd: 1.603, n: 8, on: 'stage', src: 'Stage-0' }],
  'H4-plain': [{ usd: 0.035, n: 1, on: 'smoke', src: 'smoke' }],
  'H4-told': [{ usd: 2.015, n: 1, on: 'smoke', src: 'smoke 2026-11-29' }, { usd: 1.575, n: 1, on: 'smoke', src: 'smoke 2026-11-30, Codex 0.172.0 reader' }],
};
const mean = (rs: Receipt[]) => rs.reduce((a, r) => a + r.usd, 0) / rs.reduce((a, r) => a + r.n, 0);
/** How much more a plain session costs on Stage-0's units than on the smoke PR, per harness (H4 is Claude Code: H1's). */
export function stageScale(cell: string): number {
  const plain = RECEIPTS[(cell === 'H4' ? 'H1' : cell) + '-plain'] ?? [];
  const stage = plain.filter((r) => r.on === 'stage' && !r.cut), smoke = plain.filter((r) => r.on === 'smoke' && !r.cut);
  return stage.length && smoke.length ? mean(stage) / mean(smoke) : 1;
}
/** Dollars per session: the mean of finished Stage-0/0b sessions; without one, the smoke mean times the cell's stage
 *  scale; never below a cut session's cost, which is a floor for one session. */
export function perSessionUsd(arm: string): { usd: number; basis: string } {
  const rs = RECEIPTS[arm] ?? [];
  const stage = rs.filter((r) => r.on === 'stage' && !r.cut), smoke = rs.filter((r) => r.on === 'smoke' && !r.cut);
  const floor = Math.max(0, ...rs.filter((r) => r.cut).map((r) => r.usd / r.n));
  let usd: number, basis: string;
  if (stage.length) { usd = mean(stage); basis = 'mean of ' + stage.map((r) => r.src + ' $' + r.usd + '/' + r.n).join(', '); }
  else if (smoke.length) { const k = stageScale(arm.split('-')[0]!); usd = mean(smoke) * k; basis = 'smoke mean $' + mean(smoke).toFixed(3) + ' x stage scale ' + k.toFixed(3); }
  else throw new Error('no receipt for ' + arm);
  if (floor > usd) { basis += '; raised to the cut session floor $' + floor.toFixed(3); usd = floor; }
  return { usd, basis };
}

/** The largest single reservation one request of the arm can hold at its worst (the proxy's view), for the lease cap and
 *  the start rule: Stage-0b's largest by route (opus $4.64 with 128k stated, sol $4.93 and astra $7.65 at the injected
 *  128k cap), rounded up; and how many requests a session holds at once (a told session runs the main model, its
 *  readers and the second-model reader together; Claude Code also runs a housekeeping call beside its main one). The next
 *  request the start rule counts is sized the guard's requested way: opus states 128,000 (Claude Code) for $4.7 with a
 *  large body; a Codex request is cut to 16,384 output tokens ($2.7 on sol, $3.2 on astra); particle-1 states 32,000 at
 *  $0.50/M ($0.1). */
export function armRisk(a: ArmSpec): { worstUsd: number; concurrent: number; nextUsd: number } {
  const told = a.arm === 'told';
  const { worstUsd, concurrent } = armReservationHeadroom(a);
  return { worstUsd, concurrent, nextUsd: a.route === 'openrouter' ? (told ? 3.2 : 0.1) : a.harness === 'codex' && !told ? 2.7 : 4.7 };
}

/** An arm's budget is its estimate x 1.5, and at least the estimate plus two of its next-request reservations, so the
 *  start rule can open its first session. */
export const BUDGET_HEADROOM = 1.5;
/** Passes per arm in pilot mode (internal-task parent, 2026-11-30): two for H1-installed and H3-plain, one for the rest. */
export const DEFAULT_PASSES: Readonly<Record<string, number>> = { 'H1-installed': 2, 'H3-plain': 2 };
/** Passes per arm in counted mode (PREREGISTRATION.md): H1-plain runs 4 passes (1 counted + 3 equal-spend), rest 1. */
export const COUNTED_PASSES: Readonly<Record<string, number>> = { 'H1-plain': 4 };
export const parsePasses = (spec: string): Record<string, number> => Object.fromEntries(spec.split(',').filter(Boolean).map((kv) => {
  const [arm, n] = kv.split('='); const p = Number(n);
  if (!(PILOT_ARMS as readonly string[]).includes(arm!) || !Number.isInteger(p) || p < 1) throw new Error('--passes takes <arm>=<whole number of passes>, not ' + kv);
  return [arm!, p];
}));
/** Five VMs: each told arm alone (its sessions are the long ones), H4's two arms, then H1's and H2's plain and installed
 *  arms, with QM's arm beside H2's. */
export const DEFAULT_SHARDS = 'H1-told;H2-told;H4-told,H4-plain;H1-plain,H1-installed;H2-plain,H2-installed,H3-plain';

export interface ArmPlan { arm: string; run_id: string; passes: number; sessions: number; per_session_usd: number; basis: string; estimate_usd: number; budget_usd: number;
  in_flight: 'requested'; lease_usd: number; told: boolean; next_reservation_usd: number; wall_worst_h: number }
export interface Plan {
  mode?: 'pilot' | 'counted';
  run_id_prefix?: string;
  half?: 1 | 2 | null;
  draw_offset?: number;
  qm?: QmPin;
  units: string[];
  clean: string[];
  time_budget_s: number;
  arms: ArmPlan[];
  shards: { shard: number; arms: string[]; estimate_usd: number; budget_usd: number; wall_worst_h: number }[];
  total_estimate_usd: number;
  total_budget_usd: number;
}

export interface PlanOptions {
  mode?: 'pilot' | 'counted';
  runIdPrefix?: string;
  budgets?: Readonly<Record<string, number>>;
  budgetSource?: string;
  allowSubset?: boolean;
  half?: 1 | 2 | null;
  drawOffset?: number;
  qm?: QmPin | null;
}

/** Read explicit per-arm caps from prereg-plan-cost.json (frontier-harbor/1: shards[].lease_usd, the whole shard's lease over every attempt)
 *  or from a plain { "H1-plain": 420, ... } / { budgets: { ... } } JSON file. */
export function loadArmBudgets(filePath: string): { budgets: Record<string, number>; source: string } {
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
  const budgets: Record<string, number> = {};
  if (Array.isArray(raw.shards) && Array.isArray(raw.cells)) {
    for (const sh of raw.shards as Array<{ name?: unknown; cells?: unknown; lease_usd?: unknown }>) {
      const armId = Array.isArray(sh.cells) && sh.cells.length === 1 && typeof sh.cells[0] === 'string'
        ? sh.cells[0]
        : typeof sh.name === 'string' ? sh.name : null;
      if (!armId || !(PILOT_ARMS as readonly string[]).includes(armId)) continue;
      if (typeof sh.lease_usd !== 'number' || !Number.isFinite(sh.lease_usd) || sh.lease_usd <= 0) {
        throw new Error('invalid lease_usd for ' + armId + ' in ' + filePath);
      }
      budgets[armId] = sh.lease_usd;
    }
  } else {
    const map = (raw.budgets && typeof raw.budgets === 'object' && !Array.isArray(raw.budgets) ? raw.budgets : raw) as Record<string, unknown>;
    for (const [k, v] of Object.entries(map)) {
      if (!(PILOT_ARMS as readonly string[]).includes(k)) continue;
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) throw new Error('invalid budget for ' + k + ' in ' + filePath);
      budgets[k] = v;
    }
  }
  if (!Object.keys(budgets).length) throw new Error('no recognized arm budgets found in ' + filePath);
  return { budgets, source: filePath };
}

/** Balanced interleaving of bug and clean draw orders: preserves exact relative draw order within bugs and within clean,
 *  and ensures any prefix of length >= 2 (when both lists are non-empty) contains both bug and clean units so
 *  --units-limit never truncates to bugs only. */
export function interleaveUnits(bugs: readonly string[], clean: readonly string[]): string[] {
  const out: string[] = [];
  let b = 0, c = 0;
  while (b < bugs.length && c < clean.length) {
    if (b === 0 && c === 0 && bugs.length >= clean.length) out.push(bugs[b++]!);
    else if ((b + 0.5) / bugs.length < (c + 0.5) / clean.length) out.push(bugs[b++]!);
    else out.push(clean[c++]!);
  }
  while (b < bugs.length) out.push(bugs[b++]!);
  while (c < clean.length) out.push(clean[c++]!);
  return out;
}

/** Select half 1 (first 75 bugs + first 25 clean in draw order, interleaved) or half 2 (the rest, interleaved). */
export function selectHalf(
  bugIds: readonly string[],
  cleanIds: readonly string[],
  half: 1 | 2,
  half1Bugs = HALF1_BUGS,
  half1Clean = HALF1_CLEAN,
): { units: string[]; bugs: string[]; clean: string[]; drawOffset: number } {
  const bugSet = new Set(bugIds), cleanSet = new Set(cleanIds);
  if (bugSet.size !== bugIds.length) throw new Error('bug draw order contains duplicate unit ids');
  if (cleanSet.size !== cleanIds.length) throw new Error('clean draw order contains duplicate unit ids');
  for (const id of cleanIds) if (bugSet.has(id)) throw new Error('unit ' + id + ' appears in both bug and clean draw orders');
  if (bugIds.length < half1Bugs) throw new Error('bug draw order has ' + bugIds.length + ' ids, fewer than half 1 requirement of ' + half1Bugs);
  if (cleanIds.length < half1Clean) throw new Error('clean draw order has ' + cleanIds.length + ' ids, fewer than half 1 requirement of ' + half1Clean);
  const bugs = half === 1 ? bugIds.slice(0, half1Bugs) : bugIds.slice(half1Bugs);
  const clean = half === 1 ? cleanIds.slice(0, half1Clean) : cleanIds.slice(half1Clean);
  return { units: interleaveUnits(bugs, clean), bugs, clean, drawOffset: half === 1 ? 0 : half1Bugs + half1Clean };
}

export function makePlan(
  units: string[],
  clean: string[],
  shardSpec = DEFAULT_SHARDS,
  timeBudget = 2400,
  passes?: Record<string, number>,
  opts: PlanOptions = {},
): Plan {
  const mode = opts.mode ?? 'pilot';
  const prefix = opts.runIdPrefix ?? (mode === 'counted' ? DEFAULT_COUNTED_PREFIX : DEFAULT_PILOT_PREFIX);
  const allowSubset = opts.allowSubset ?? (mode === 'counted');
  const effectivePasses = passes ?? (mode === 'counted' ? COUNTED_PASSES : DEFAULT_PASSES);
  const shards = shardSpec.split(';').map((s) => s.split(',').map((x) => x.trim()).filter(Boolean)).filter((s) => s.length > 0);
  if (!shards.length) throw new Error('shards must name at least one arm');
  const listed = shards.flat();
  const missing = allowSubset ? [] : PILOT_ARMS.filter((a) => !listed.includes(a));
  const extra = listed.filter((a) => !(PILOT_ARMS as readonly string[]).includes(a));
  const twice = listed.filter((a, i) => listed.indexOf(a) !== i);
  if (missing.length || extra.length || twice.length) {
    throw new Error('shards must hold every pilot arm once, whole: missing ' + missing.join(',') + ' extra ' + extra.join(',') + ' twice ' + twice.join(','));
  }
  const plannedArms = allowSubset ? PILOT_ARMS.filter((a) => listed.includes(a)) : [...PILOT_ARMS];
  const arms = plannedArms.map((id): ArmPlan => {
    const a = armSpec(id), risk = armRisk(a), p = effectivePasses[id] ?? 1, n = units.length * p;
    let budget: number, estimate: number, perSession: number, basis: string;
    if (mode === 'counted') {
      const cap = opts.budgets?.[id];
      if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) {
        throw new Error('counted plan requires an explicit positive cap for ' + id + ' (from prereg-plan-cost.json or --budgets)');
      }
      budget = cap;
      estimate = cap;
      perSession = n > 0 ? Math.round((cap / n) * 1e4) / 1e4 : 0;
      basis = 'prereg cap (' + (opts.budgetSource ?? 'explicit budgets') + (p > 1 ? ', ' + p + ' passes' : '') + ')';
    } else {
      const est = perSessionUsd(id);
      budget = Math.ceil(Math.max(est.usd * n * BUDGET_HEADROOM, est.usd * n + 2 * risk.nextUsd) * 100) / 100;
      estimate = Math.round(est.usd * n * 100) / 100;
      perSession = Math.round(est.usd * 1e4) / 1e4;
      basis = est.basis;
    }
    return {
      arm: id, run_id: leaseRunId(id, prefix), passes: p, sessions: n,
      per_session_usd: perSession, basis, estimate_usd: estimate, budget_usd: budget,
      in_flight: 'requested', lease_usd: Math.ceil(perArmLeaseUsd(budget, risk.worstUsd, risk.concurrent)),
      told: a.arm === 'told', next_reservation_usd: risk.nextUsd,
      wall_worst_h: Math.round((n * (timeBudget + 900)) / 36) / 100,
    };
  });
  const by = new Map(arms.map((a) => [a.arm, a]));
  const sum = (xs: number[]) => Math.round(xs.reduce((a, b) => a + b, 0) * 100) / 100;
  return {
    mode,
    run_id_prefix: prefix,
    ...(opts.half !== undefined ? { half: opts.half } : {}),
    ...(opts.drawOffset ? { draw_offset: opts.drawOffset } : {}),
    ...(opts.qm ? { qm: opts.qm } : {}),
    units,
    clean,
    time_budget_s: timeBudget,
    arms,
    shards: shards.map((s, i) => ({
      shard: i + 1,
      arms: s,
      estimate_usd: sum(s.map((a) => by.get(a)!.estimate_usd)),
      budget_usd: sum(s.map((a) => by.get(a)!.budget_usd)),
      wall_worst_h: sum(s.map((a) => by.get(a)!.wall_worst_h)),
    })),
    total_estimate_usd: sum(arms.map((a) => a.estimate_usd)),
    total_budget_usd: sum(arms.map((a) => a.budget_usd)),
  };
}

/** Score-input SessionRecord with per-session skill_opened (added to score/types.ts by the scorer). */
export type ScoreSessionRecord = ScoreSession & { skill_opened?: boolean };

const isValidRange = (r: unknown): r is [number, number] =>
  Array.isArray(r) && r.length === 2 && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]) && r[0] >= 1 && r[1] >= r[0];

/** session.json (record.ts) to score.ts's SessionRecord. Prefers normalised anchors (f.path / f.head_lines) as
 *  judge-check.ts does, keeps unanchored findings under UNANCHORED_FILE so volume counts (findings per bug PR,
 *  any-finding rate) stay complete without falsely anchoring to repo lines, and records skill_opened on installed and
 *  told arms from the existing exposure detector. */
export function scoreRow(s: any): ScoreSessionRecord {
  const ok = s.terminal.state === 'ok';
  const findings = ok
    ? (s.findings ?? []).map((f: any) => {
        const file = typeof f?.path === 'string' && f.path.trim()
          ? f.path.trim()
          : typeof f?.file === 'string' && f.file.trim() ? f.file.trim() : null;
        const lines = isValidRange(f?.head_lines)
          ? [f.head_lines[0], f.head_lines[1]] as [number, number]
          : f?.head_lines === undefined && isValidRange(f?.lines) ? [f.lines[0], f.lines[1]] as [number, number] : null;
        return file && lines
          ? { id: String(f.id), file, lines, blocking: !!f.blocking, claim: String(f.claim ?? '') }
          : { id: String(f.id), file: UNANCHORED_FILE, lines: [1, 1] as [number, number], blocking: !!f.blocking, claim: String(f.claim ?? '') };
      })
    : [];
  const skillOpened = (s.arm === 'installed' || s.arm === 'told') && typeof s.exposure?.skill_opened === 'boolean'
    ? { skill_opened: s.exposure.skill_opened }
    : {};
  return {
    cell: s.cell,
    arm: s.arm,
    pass: s.pass,
    unit: String(s.unit).replace('@', ':'),
    status: s.terminal.state,
    findings,
    usd: typeof s.cost?.usd === 'number' && Number.isFinite(s.cost.usd) && s.cost.usd >= 0 ? s.cost.usd : null,
    wall_seconds: Math.round(Number(s.wall_ms ?? 0) / 1000),
    ...skillOpened,
    ...(typeof s.audit?.verdict === 'string' ? { audit: s.audit.verdict } : {}),
  };
}

/** The changed head lines of a unit repo's PR diff (merge base to head), by file. */
export function changedLines(repo: string, base: string, head: string) {
  const r = spawnSync('git', ['-C', repo, '-c', 'core.quotePath=false', 'diff', '-U0', '--no-color', '--no-ext-diff', base, head], { encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error('git diff failed in ' + repo + ': ' + r.stderr);
  const out = new Map<string, [number, number][]>(); let cur: string | null = null; let header = false;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('diff --git ')) { header = true; cur = null; continue; }
    if (header && line.startsWith('+++ ')) { cur = line.slice(4) === '/dev/null' ? null : line.slice(6); continue; }
    if (line.startsWith('@@')) header = false;
    const m = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && cur) { const a = Number(m[1]), n = Number(m[2] ?? 1); if (n > 0) out.set(cur, [...(out.get(cur) ?? []), [a, a + n - 1]]); }
  }
  return [...out].map(([file, ranges]) => ({ file, ranges }));
}

const LANG: Record<string, string> = { ts: 'typescript', js: 'javascript' };

const EVIDENCE_CANDIDATES: Readonly<Record<'diff' | 'test' | 'failure_output', readonly string[]>> = {
  diff: ['fix.diff', 'diff.patch', 'diff.txt'],
  test: ['fix-test.txt', 'test.diff', 'test.txt'],
  failure_output: ['failure.txt', 'failure_output.txt'],
};

/** Resolve bug fix evidence paths (fix.diff, fix.test, fix.failure_output) from a candidate suite entry (or optional
 *  evidenceDir) into paths relative to outDir so score/judge.ts bugMaterial(u, suiteDir) can read them directly. */
export function resolveFixEvidence(
  c: any,
  candidatesPath: string,
  outDir: string,
  evidenceDir?: string | null,
): { commit: string; diff: string; test: string; failure_output: string } {
  const candDir = dirname(resolve(candidatesPath));
  const outAbs = resolve(outDir);
  const unitEvidenceDirs = [
    ...(evidenceDir ? [join(resolve(evidenceDir), dirOf(String(c.id)))] : []),
    join(candDir, 'evidence', dirOf(String(c.id))),
  ];
  const pick = (field: 'diff' | 'test' | 'failure_output'): string => {
    const raw = typeof c.fix?.[field] === 'string' ? c.fix[field].trim() : '';
    if (raw) {
      const fromCand = resolve(candDir, raw);
      if (existsSync(fromCand)) return relative(outAbs, fromCand);
      if (existsSync(resolve(outAbs, raw))) return raw;
      return raw;
    }
    for (const dir of unitEvidenceDirs) {
      for (const name of EVIDENCE_CANDIDATES[field]) {
        const hit = join(dir, name);
        if (existsSync(hit)) return relative(outAbs, hit);
      }
    }
    return '';
  };
  return {
    commit: String(c.fix?.commit ?? c.fix?.sha ?? ''),
    diff: pick('diff'),
    test: pick('test'),
    failure_output: pick('failure_output'),
  };
}

export interface ScoreInputsOptions {
  plans: Plan[];
  resultsDirs: string[];
  unitsDir: string;
  candidatesPath: string;
  decoysPath?: string | null;
  cellsPath?: string;
  pool?: 'pilot' | 'counted';
  evidenceDir?: string | null;
  outDir: string;
}

/** Build scorer inputs (<outDir>/sessions.jsonl, suite.json, cells.json) from one or more plans and result dirs.
 *  Excludes rig_budget_stop and rig_pin_mismatch sessions, uses normalised anchors while preserving unanchored findings
 *  for volume diagnostics, carries clean break_zones, populates bug fix evidence paths, adds skill_opened on installed
 *  and told sessions, and loads cells directly from score/cells.json. */
export function buildScoreInputs(opts: ScoreInputsOptions): {
  sessions: number;
  excluded_rig_failures: Record<RigFailureState, number>;
  units: number;
  clean: number;
  pool: 'pilot' | 'counted';
  cells: string[];
} {
  if (!opts.plans.length) throw new Error('score-inputs requires at least one --plan');
  const qmCommits = [...new Set(opts.plans.map((p) => p.qm?.commit).filter((c): c is string => !!c))];
  if (qmCommits.length > 1) throw new Error('the plans pin different QM commits (' + qmCommits.join(', ') + '); every H3 session must run one QM build');
  const pool: 'pilot' | 'counted' = opts.pool ?? (opts.plans.some((p) => p.mode === 'counted') ? 'counted' : 'pilot');
  if (pool !== 'pilot' && pool !== 'counted') throw new Error('--pool must be pilot or counted, not ' + JSON.stringify(pool));
  const out = resolve(opts.outDir);
  const unitsDir = resolve(opts.unitsDir);
  mkdirSync(out, { recursive: true });

  const byKey = new Map<string, ScoreSessionRecord>();
  const excluded: Record<RigFailureState, number> = { rig_budget_stop: 0, rig_pin_mismatch: 0 };
  for (const r of opts.resultsDirs) {
    if (!existsSync(join(r, 'sessions'))) continue;
    for (const arm of readdirSync(join(r, 'sessions')).sort()) {
      for (const p of readdirSync(join(r, 'sessions', arm)).sort()) {
        for (const u of readdirSync(join(r, 'sessions', arm, p)).sort()) {
          const f = join(r, 'sessions', arm, p, u, 'session.json');
          if (!existsSync(f)) continue;
          const rec = JSON.parse(readFileSync(f, 'utf8'));
          const st = rec?.terminal?.state;
          if (typeof st === 'string' && isRigFailure(st)) {
            excluded[st]++;
            continue;
          }
          const row = scoreRow(rec);
          const key = row.cell + '/' + row.arm + '/' + row.pass + '/' + row.unit;
          if (byKey.has(key)) throw new Error('session ' + key + ' appears in more than one results directory (' + f + '); resolve it by hand, a scored gap is never replaced by a rerun');
          byKey.set(key, row);
        }
      }
    }
  }
  const rows = [...byKey.values()].map((row) => JSON.stringify(row));
  writeFileSync(join(out, 'sessions.jsonl'), rows.join('\n') + (rows.length ? '\n' : ''));

  const combinedUnits: Array<{ id: string; draw: number; isClean: boolean }> = [];
  const seenUnits = new Set<string>();
  const usedDraws = new Set<number>();
  let nextFallbackDraw = 1;
  for (const plan of opts.plans) {
    const cleanSet = new Set(plan.clean);
    const offset = plan.draw_offset ?? 0;
    for (let i = 0; i < plan.units.length; i++) {
      const id = plan.units[i]!;
      if (seenUnits.has(id)) continue;
      seenUnits.add(id);
      let draw = offset + i + 1;
      while (usedDraws.has(draw)) draw = nextFallbackDraw++;
      usedDraws.add(draw);
      nextFallbackDraw = Math.max(nextFallbackDraw, draw + 1);
      combinedUnits.push({ id, draw, isClean: cleanSet.has(id) });
    }
  }

  const candRaw = JSON.parse(readFileSync(opts.candidatesPath, 'utf8'));
  const candList: any[] = Array.isArray(candRaw) ? candRaw : candRaw.units;
  const cands = new Map<string, any>();
  for (const u of candList) {
    cands.set(u.id, u);
    cands.set(String(u.id).replace('@', ':'), u);
  }
  const hasClean = combinedUnits.some((u) => u.isClean);
  const decoys = new Map<string, any>();
  if (hasClean) {
    if (!opts.decoysPath) throw new Error('plan has clean units; --decoys is required');
    const decRaw = JSON.parse(readFileSync(opts.decoysPath, 'utf8'));
    const decList: any[] = Array.isArray(decRaw) ? decRaw : decRaw.units;
    for (const u of decList) {
      decoys.set(u.id, u);
      decoys.set(String(u.id).replace('@', ':'), u);
    }
  }

  const units = combinedUnits.map(({ id, draw, isClean }) => {
    const uj = JSON.parse(readFileSync(join(unitsDir, dirOf(id), 'unit.json'), 'utf8'));
    const changed = changedLines(join(unitsDir, dirOf(id), 'repo'), uj.merge_base, uj.head);
    const normId = id.replace('@', ':');
    const base = {
      id: normId,
      repo: uj.repo ?? id.split('#')[0],
      pr: Number(id.split('#')[1]!.split(/[@:]/)[0]),
      base: uj.merge_base,
      head: uj.head,
      draw,
      pool,
      changed,
    };
    if (isClean) {
      const d = decoys.get(normId) ?? decoys.get(id);
      if (!d) throw new Error(id + ' is a clean unit not in --decoys');
      const rawLang = d.language ?? d.lang;
      const zones = Array.isArray(d.break_zones) && d.break_zones.length ? { break_zones: d.break_zones } : {};
      return { ...base, repo: d.repo, language: LANG[rawLang] ?? rawLang, kind: 'clean', ...zones };
    }
    const c = cands.get(normId) ?? cands.get(id);
    if (!c) throw new Error(id + ' is not in the candidate suite');
    const rawLang = c.language ?? c.lang;
    return {
      ...base,
      repo: c.repo,
      language: LANG[rawLang] ?? rawLang,
      kind: 'bug',
      stratum: c.stratum,
      location: c.location.map((l: any) => ({ file: l.file ?? l.path, ranges: l.ranges })),
      fix: resolveFixEvidence(c, opts.candidatesPath, out, opts.evidenceDir),
    };
  });

  const suiteId = opts.plans[0]?.run_id_prefix ?? (pool === 'counted' ? DEFAULT_COUNTED_PREFIX : DEFAULT_PILOT_PREFIX);
  writeFileSync(join(out, 'suite.json'), JSON.stringify({ id: suiteId, units }, null, 1) + '\n');

  const allCells = JSON.parse(readFileSync(opts.cellsPath ?? DEFAULT_CELLS_PATH, 'utf8')) as CellConfig[];
  const plannedArmIds = new Set(opts.plans.flatMap((p) => p.arms.map((a) => a.arm)));
  const cells = allCells
    .map((c) => {
      const arms = c.arms.filter((a) => plannedArmIds.has(c.id + '-' + a));
      return arms.length ? { ...c, arms } : null;
    })
    .filter((c): c is CellConfig => c !== null);
  writeFileSync(join(out, 'cells.json'), JSON.stringify(cells, null, 1) + '\n');

  return {
    sessions: rows.length,
    excluded_rig_failures: excluded,
    units: units.length,
    clean: combinedUnits.filter((u) => u.isClean).length,
    pool,
    cells: cells.map((c) => c.id + ':' + c.arms.join('/')),
  };
}

/** Whether told-stop is active for this arm: disabled in counted mode (PREREGISTRATION.md: neither first-step marker gates). */
export function shouldCheckToldStop(plan: Pick<Plan, 'mode'>, arm: Pick<ArmPlan, 'told'>, fake: boolean): boolean {
  return plan.mode !== 'counted' && arm.told && !fake;
}

/** Tag a watcher/guard-killed session as rig_budget_stop (writing or updating <out>/session.json, dropping any partial findings). */
export function tagRigBudgetStop(
  out: string,
  reason: string,
  ctx: { arm: ArmSpec; unit: string; pass: number; trialId: string; wallMs?: number },
): SessionRecord {
  mkdirSync(out, { recursive: true });
  const f = join(out, 'session.json');
  let rec: SessionRecord;
  if (existsSync(f)) {
    const prev = JSON.parse(readFileSync(f, 'utf8')) as SessionRecord;
    rec = {
      ...prev,
      terminal: {
        ...prev.terminal,
        state: 'rig_budget_stop',
        detail: 'rig_budget_stop: ' + reason + ' (was ' + prev.terminal.state + ': ' + prev.terminal.detail + ')',
      },
      parse: { outcome: 'none', reason: 'rig_budget_stop', findings: 0 },
      findings: [],
    };
  } else {
    rec = {
      schema: SESSION_SCHEMA,
      arm_id: ctx.arm.id,
      cell: ctx.arm.cell,
      harness: ctx.arm.harness,
      arm: ctx.arm.arm,
      model: ctx.arm.model,
      route: ctx.arm.route,
      unit: ctx.unit,
      pass: ctx.pass,
      trial_id: ctx.trialId,
      host: { rig_budget_stop: true },
      gstack: null,
      prompt: { sha256: '', prefix: '', prefix_sha256: null, told_file_sha256: null, body_template_sha256: '', suffix_sha256: '', pr_sha256: '', base: '' },
      terminal: { state: 'rig_budget_stop', detail: 'rig_budget_stop: ' + reason, exit_code: -1 },
      wall_ms: ctx.wallMs ?? 0,
      cost: { usd: null, by_route: {} },
      parse: { outcome: 'none', reason: 'rig_budget_stop', findings: 0 },
      findings: [],
      exposure: { skill_opened: null, skill_open_how: null, first_step_matched: null, first_step: null, readers_started: null, readers_returned: null, readers_refused: null, second_model: null, note: 'killed by rig budget guard' },
      audit: { gstack_reads: 0, examples: [], verdict: ctx.arm.arm === 'plain' ? 'unobservable' : 'not-applicable', preflight: {} },
    };
  }
  writeFileSync(f, JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

/** Move a rig-failed session directory out of sessions/ into rig-retries/ before the single rerun so score-inputs never sees duplicates. */
export function archiveFailedAttempt(results: string, armId: string, pass: number, unit: string, out: string, attempt: number): string {
  const dest = join(results, 'rig-retries', armId, 'p' + pass, dirOf(unit), 'attempt-' + attempt);
  mkdirSync(dirname(dest), { recursive: true });
  rmSync(dest, { recursive: true, force: true });
  if (existsSync(out)) renameSync(out, dest);
  return dest;
}

/** Run one (arm, pass, unit) with at most maxReruns (default 1) automatic reruns on rig failures (rig_budget_stop,
 *  rig_pin_mismatch). Scored gaps (timeout, unparseable, harness_error, safety_stop, failed) are never rerun. */
export async function executeWithRigRetry(opts: {
  results: string;
  armId: string;
  pass: number;
  unit: string;
  out: string;
  maxReruns?: number;
  runOnce: (attempt: number) => Promise<{ row: Record<string, unknown>; rigFailure: RigFailureState | null; canRetry: () => Promise<boolean> }>;
  log?: (s: string) => void;
}): Promise<{ attempts: number; finalRigFailure: RigFailureState | null; row: Record<string, unknown> }> {
  const maxReruns = opts.maxReruns ?? 1;
  let attempt = 1;
  for (;;) {
    const res = await opts.runOnce(attempt);
    if (!res.rigFailure || attempt > maxReruns) {
      return { attempts: attempt, finalRigFailure: res.rigFailure, row: res.row };
    }
    if (!(await res.canRetry())) {
      return { attempts: attempt, finalRigFailure: res.rigFailure, row: res.row };
    }
    const archived = archiveFailedAttempt(opts.results, opts.armId, opts.pass, opts.unit, opts.out, attempt);
    opts.log?.('RERUN ' + opts.armId + ' p' + opts.pass + ' ' + opts.unit + ' after ' + res.rigFailure + ' (attempt ' + attempt + ' archived at ' + archived + ')');
    attempt++;
  }
}

if (import.meta.main) {
  const [cmd, ...argv] = process.argv.slice(2);
  const many = (k: string) => argv.flatMap((a, i) => (a === k && argv[i + 1] !== undefined ? [argv[i + 1]!] : []));
  const maybe = (k: string) => many(k).at(-1);
  const one = (k: string, d?: string) => { const v = maybe(k) ?? d; if (v === undefined) { console.error('pilot: missing ' + k); process.exit(64); } return v; };
  const ids = (f: string) => readFileSync(f, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  if (cmd === 'plan') {
    const counted = argv.includes('--counted');
    const bugIds = ids(one('--order'));
    const cleanIds = many('--clean').length ? ids(one('--clean')) : [];
    const halfArg = maybe('--half');
    let units: string[], clean: string[], half: 1 | 2 | null | undefined, drawOffset = 0;
    if (halfArg !== undefined) {
      if (halfArg !== '1' && halfArg !== '2') { console.error('pilot: --half must be 1 or 2, not ' + halfArg); process.exit(64); }
      if (!cleanIds.length) { console.error('pilot: --half requires --clean <clean draw ids file>'); process.exit(64); }
      const h = selectHalf(bugIds, cleanIds, Number(halfArg) as 1 | 2);
      units = h.units; clean = h.clean; half = Number(halfArg) as 1 | 2; drawOffset = h.drawOffset;
    } else if (counted) {
      console.error('pilot: a counted plan needs --half 1 or --half 2 (with --clean), so half 2 never runs before the interim look'); process.exit(64);
    } else {
      units = [...bugIds, ...cleanIds.filter((c) => !bugIds.includes(c))]; clean = cleanIds;
    }
    const shardSpec = one('--shards', DEFAULT_SHARDS);
    const passes = many('--passes').length ? parsePasses(one('--passes')) : undefined;
    const budgetLoaded = counted ? loadArmBudgets(one('--budgets', DEFAULT_COUNTED_BUDGETS_PATH)) : (maybe('--budgets') ? loadArmBudgets(one('--budgets')) : null);
    const shardArms = shardSpec.split(';').flatMap((s) => s.split(',').map((x) => x.trim()).filter(Boolean));
    let qm: QmPin | null = null;
    if (counted && half === 2 && shardArms.includes('H3-plain') && !maybe('--qm-commit')) { console.error('pilot: --half 2 needs --qm-commit <the commit half 1\'s plan recorded>, so H3 runs one QM build'); process.exit(64); }
    if (shardArms.includes('H3-plain') && (counted || maybe('--qm-commit'))) {
      qm = resolveQmMain({ commit: maybe('--qm-commit'), commitDate: maybe('--qm-commit-date') });
    }
    const p = makePlan(units, clean, shardSpec, Number(one('--time-budget', '2400')), passes, {
      mode: counted ? 'counted' : 'pilot',
      runIdPrefix: maybe('--run-id-prefix'),
      budgets: budgetLoaded?.budgets,
      budgetSource: budgetLoaded?.source,
      allowSubset: counted,
      half,
      drawOffset,
      qm,
    });
    writeFileSync(one('--out'), JSON.stringify(p, null, 1) + '\n');
    console.log(JSON.stringify({ mode: p.mode, run_id_prefix: p.run_id_prefix, half: p.half ?? null, units: p.units.length, clean: p.clean.length, qm: p.qm ?? null, total_estimate_usd: p.total_estimate_usd, total_budget_usd: p.total_budget_usd, shards: p.shards }, null, 1));
  } else if (cmd === 'run') {
    await runShard(
      JSON.parse(readFileSync(one('--plan'), 'utf8')) as Plan,
      Number(one('--shard')),
      resolve(one('--units')),
      resolve(one('--results')),
      argv.includes('--fake'),
      argv.includes('--probe-output-limits'),
      Number(one('--units-limit', '0')),
      argv.includes('--resume'),
      maybe('--interim') ? JSON.parse(readFileSync(one('--interim'), 'utf8')) as InterimLook : null,
    );
  } else if (cmd === 'score-inputs') {
    const planPaths = many('--plan');
    if (!planPaths.length) { console.error('pilot: missing --plan'); process.exit(64); }
    const poolArg = maybe('--pool');
    if (poolArg !== undefined && poolArg !== 'pilot' && poolArg !== 'counted') { console.error('pilot: --pool must be pilot or counted'); process.exit(64); }
    const summary = buildScoreInputs({
      plans: planPaths.map((f) => JSON.parse(readFileSync(f, 'utf8')) as Plan),
      resultsDirs: many('--results'),
      unitsDir: resolve(one('--units')),
      candidatesPath: resolve(one('--candidates')),
      decoysPath: maybe('--decoys') ? resolve(one('--decoys')) : null,
      cellsPath: maybe('--cells') ? resolve(one('--cells')) : DEFAULT_CELLS_PATH,
      pool: poolArg as 'pilot' | 'counted' | undefined,
      evidenceDir: maybe('--evidence') ? resolve(one('--evidence')) : null,
      outDir: resolve(one('--out')),
    });
    console.log(JSON.stringify(summary));
  } else { console.error('pilot: plan | run | score-inputs (see the header)'); process.exit(64); }
}

/** Arms a shard must not start, with the reason. A counted plan holds one half. Counted half 2 runs only with --resume and
 *  the interim look written on half 1, which must decide every primary harness (primaryCells, from cells.json), and skips
 *  every arm of a cell that look stopped. A resumed arm needs its open lease in the results dir's ledger (openShardLeases
 *  opens every arm's lease before a shard spends anything), so a fresh results dir never grants an arm its budget a second
 *  time. Throws when the shard must not run at all. */
export function shardPreflight(plan: Plan, arms: string[], results: string, resume: boolean, interim: Pick<InterimLook, 'record' | 'units' | 'excluded' | 'decisions'> | null, primaryCells: readonly string[]): Map<string, string> {
  const skip = new Map<string, string>();
  const half2 = plan.mode === 'counted' && plan.half === 2;
  if (plan.mode === 'counted' && plan.half !== 1 && plan.half !== 2) throw new Error('a counted plan runs one half at a time; make it with --half 1 or --half 2');
  if (half2) {
    if (!resume) throw new Error('counted half 2 runs only with --resume, on the leases half 1 opened');
    const isPlainObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
    const isIntIn = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
    const unitsObj = isPlainObj(interim?.units) ? interim.units : null;
    const excludedRaw = interim?.excluded;
    const excludedValid = excludedRaw === undefined || (isPlainObj(excludedRaw) && isIntIn(excludedRaw.bugs, 0, HALF1_BUGS - 1) && isIntIn(excludedRaw.clean, 0, HALF1_CLEAN - 1));
    const exBugs = excludedRaw === undefined ? 0 : (isPlainObj(excludedRaw) ? Number(excludedRaw.bugs) : -1);
    const exClean = excludedRaw === undefined ? 0 : (isPlainObj(excludedRaw) ? Number(excludedRaw.clean) : -1);
    const interimValid = isPlainObj(interim)
      && interim.record === 'review-proven-bugs-interim'
      && unitsObj !== null
      && isIntIn(unitsObj.bugs, 1, HALF1_BUGS)
      && isIntIn(unitsObj.clean, 1, HALF1_CLEAN)
      && excludedValid
      && unitsObj.bugs + exBugs === HALF1_BUGS
      && unitsObj.clean + exClean === HALF1_CLEAN
      && Array.isArray(interim.decisions);
    if (!interimValid) throw new Error('counted half 2 needs --interim <the interim look written on half 1: ' + HALF1_BUGS + ' bugs and ' + HALF1_CLEAN + ' clean PRs>');
    const cellOf = (armId: string) => armId.slice(0, armId.indexOf('-'));
    for (const cell of primaryCells) {
      const ds = interim.decisions.filter((x) => x.cell === cell);
      if (ds.length !== 1 || !['continue', 'stop-efficacy', 'stop-harm'].includes(ds[0]!.decision)) throw new Error('the interim look has no single decision for ' + cell + '; half 2 waits for a look on every primary harness');
    }
    for (const armId of arms) {
      const d = interim.decisions.find((x) => x.cell === cellOf(armId));
      if (d && d.decision !== 'continue') skip.set(armId, 'its cell stopped at the interim look (' + d.decision + ')');
    }
  }
  if (resume) for (const armId of arms.filter((x) => !skip.has(x))) {
    const runId = plan.arms.find((a) => a.arm === armId)!.run_id, ledgerPath = join(results, 'ledger-' + armId + '.sqlite');
    const run = existsSync(ledgerPath) ? readLedger(ledgerPath).runs.find((r) => r.run_id === runId) : undefined;
    if (!run || run.finished_at !== null) throw new Error('--resume found no open lease ' + runId + ' in ' + ledgerPath + '; put the results dir of the earlier run, with its ledgers, here first');
  }
  return skip;
}

/** Open every arm's lease before the shard spends anything, with the output cap its proxy opens it with, so a crash at any
 *  point leaves a lease --resume can find for every arm. */
export function openShardLeases(plan: Plan, arms: string[], results: string, probe: boolean): void {
  for (const armId of arms) {
    const ap = plan.arms.find((a) => a.arm === armId)!;
    BudgetRun.openLease({ runId: ap.run_id, leaseUsd: ap.lease_usd, ledgerPath: join(results, 'ledger-' + armId + '.sqlite'), runner: 'metering-proxy', maxOutputTokens: probe && armSpec(armId).harness !== 'qm' ? 128_001 : 128_000, newRun: true });
  }
}

/** Charge the reservations a dead controller left open on a lease at their reserved amount, reopening the lease with
 *  the output cap it was opened with. Returns how many were charged. */
export function settleOpenReservations(ledgerPath: string, runId: string, leaseUsd: number): number {
  const open = readLedger(ledgerPath).entries.filter((e) => e.run_id === runId && e.actual_usd === null);
  if (!open.length) return 0;
  const lease = BudgetRun.openLease({ runId, leaseUsd, ledgerPath, maxOutputTokens: BudgetRun.leaseMaxOutputTokens(ledgerPath, runId) });
  for (const e of open) lease.settle(e.id, null);
  return open.length;
}

/** What --resume does with one (arm, pass, unit). A finished session is skipped. A rig failure gets its one rerun only if
 *  it has not had it (rig-retries/ holds the attempts a rerun replaced), and that rerun gets no rerun of its own. An
 *  attempt with no session.json was interrupted, not failed: it moves to interrupted/ and never uses up the rerun. */
export function resumeUnit(results: string, armId: string, pass: number, unit: string, out: string): { action: 'skip' | 'not-run' | 'run'; maxReruns: 0 | 1; note: string } {
  const retries = join(results, 'rig-retries', armId, 'p' + pass, dirOf(unit));
  const rerunUsed = existsSync(retries) && readdirSync(retries).some((n) => n.startsWith('attempt-'));
  const f = join(out, 'session.json');
  if (existsSync(f)) {
    let state: string;
    try { state = (JSON.parse(readFileSync(f, 'utf8')) as SessionRecord).terminal?.state ?? ''; } catch { state = ''; }
    if (state && !isRigFailure(state)) return { action: 'skip', maxReruns: 0, note: state };
    if (state && rerunUsed) return { action: 'not-run', maxReruns: 0, note: 'a second rig failure (' + state + ') after its one rerun' };
    if (state) { archiveFailedAttempt(results, armId, pass, unit, out, 1); return { action: 'run', maxReruns: 0, note: 'its rig failure (' + state + ') gets its one rerun' }; }
  }
  if (existsSync(out)) {
    const dest = join(results, 'interrupted', armId, 'p' + pass, dirOf(unit), new Date().toISOString().replace(/[:.]/g, '-'));
    mkdirSync(dirname(dest), { recursive: true });
    renameSync(out, dest);
    return { action: 'run', maxReruns: rerunUsed ? 0 : 1, note: 'an interrupted attempt was moved to ' + dest };
  }
  return { action: 'run', maxReruns: rerunUsed ? 0 : 1, note: rerunUsed ? 'its one rerun was interrupted before it wrote anything' : '' };
}

async function runShard(plan: Plan, shard: number, unitsDir: string, results: string, fake: boolean, probe: boolean, limit: number, resume = false, interim: InterimLook | null = null) {
  const sh = plan.shards.find((s) => s.shard === shard);
  if (!sh) throw new Error('no shard ' + shard + ' in the plan');
  if (probe && !fake) throw new Error('--probe-output-limits is keyless only (--fake)');
  const primaryCells = (JSON.parse(readFileSync(DEFAULT_CELLS_PATH, 'utf8')) as CellConfig[]).filter((c) => c.primary && c.arms.includes('told')).map((c) => c.id);
  const skipArms = shardPreflight(plan, sh.arms, results, resume, interim, primaryCells);
  mkdirSync(results, { recursive: true });
  if (!resume) openShardLeases(plan, sh.arms.filter((x) => !skipArms.has(x)), results, probe);
  mkdirSync(results, { recursive: true });
  const log = (s: string) => { const line = new Date().toISOString() + ' ' + s; console.log(line); appendFileSync(join(results, 'driver.log'), line + '\n'); };
  const units = limit > 0 ? plan.units.slice(0, limit) : plan.units;
  const mode = plan.mode ?? 'pilot';
  log(mode + ' shard ' + shard + ' commit ' + spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim() + ' arms ' + sh.arms.map((a) => a + 'x' + (plan.arms.find((x) => x.arm === a)?.passes ?? 1)).join(',') + ' units ' + units.length + ' fake=' + fake + ' probe=' + probe + ' resume=' + resume);
  const net = await ensureInternalNetwork(mode === 'counted' ? 'rpb-counted' : 'rpb-pilot');
  const up = 'http://' + net.gateway + ':18799';
  const fakeProc = fake ? spawn(process.execPath, ['scripts/frontier-harbor/fake-upstream.ts', '--listen', net.gateway + ':18799', '--log', join(results, 'fake-requests.jsonl')], { stdio: 'ignore' }) : null;
  if (fake) await Bun.sleep(1500);
  const dummy = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', ANTHROPIC_API_KEY: 'fake-key', OPENAI_API_KEY: 'fake-key', OPENROUTER_API_KEY: 'fake-key' };
  const fakeOpts = fake ? { env: dummy, upstream: { anthropic: up, openai: up, openrouter: up } } : {};
  try {
    for (const armId of sh.arms) {
      if (skipArms.has(armId)) { log('NOT RUN arm ' + armId + ': ' + skipArms.get(armId)); continue; }
      const ap = plan.arms.find((a) => a.arm === armId)!, a = armSpec(armId);
      const ledgerPath = join(results, 'ledger-' + armId + '.sqlite');
      const o = perArm(ap.budget_usd, ap.in_flight, ap.told);
      const split = () => (existsSync(ledgerPath) ? guardSpend({ ledgerPath, runIds: [ap.run_id] }) : null);
      let qmPinResolved: QmPin | null = plan.qm ?? null;
      if (a.harness === 'qm' && !qmPinResolved && !fake) {
        qmPinResolved = resolveQmMain();
        writeFileSync(join(results, 'qm-pin.json'), JSON.stringify(qmPinResolved, null, 2) + '\n');
        log('resolved QM main once at launch: ' + qmPinResolved.commit + (qmPinResolved.commit_date ? ' (' + qmPinResolved.commit_date + ')' : ''));
      }
      log('arm ' + armId + ': lease ' + ap.run_id + ' cap $' + ap.lease_usd + ', guard per-arm budget $' + ap.budget_usd + ' in-flight ' + ap.in_flight + (ap.told ? ', one session at a time' : '') + (resume ? ' (resume)' : ''));
      let stopped: string | null = null;
      const running = new Map<string, ChildProcess | null>();
      const watcherKilled = new Map<string, string>();
      const watcher = setInterval(() => {
        const s = split();
        if (!s || stopped) return;
        const d = guard(s, o);
        if (!d.stop) return;
        stopped = d.reason;
        log('WATCHER STOP ' + armId + ': ' + d.reason);
        appendFileSync(join(results, 'watcher.log'), new Date().toISOString() + ' ' + JSON.stringify({ arm: armId, reason: d.reason, ...s }) + '\n');
        for (const [t, child] of running) {
          watcherKilled.set(t, d.reason!);
          if (child) child.kill('SIGTERM'); else spawnSync('docker', ['kill', 'he-' + t], { stdio: 'ignore' });
        }
      }, 5000);
      const startRule = async (): Promise<string | null> => {
        for (;;) {
          if (stopped) return 'the watcher stopped the arm: ' + stopped;
          const s = split();
          if (!s) return null;
          const d = guard(s, o, { nextReservationUsd: ap.next_reservation_usd });
          if (!d.stop) return null;
          if (s.in_flight_requests === 0) return d.reason;
          await Bun.sleep(10_000);
        }
      };
      if (resume) {
        const n = settleOpenReservations(ledgerPath, ap.run_id, ap.lease_usd);
        if (n) log('RESUME ' + armId + ': charged ' + n + ' open reservations of ' + ap.run_id + ' at their reserved amount (requests that ended with the old proxy)');
      }
      const proxy = a.harness === 'qm' ? null : await RunProxy.start({ runId: ap.run_id, runDir: join(results, 'proxy-' + armId), ledgerPath, leaseUsd: ap.lease_usd, allowModels: slotModels(a),
        maxOutputTokens: probe ? 128_001 : 128_000, reachableFromContainers: true, gatewayAddress: net.gateway, newRun: !resume, ...fakeOpts });
      const completedTold: Array<Pick<SessionRecord, 'exposure'>> = [];
      try {
        let first = true;
        for (let pass = 1; pass <= (ap.passes ?? 1); pass++) for (const unit of units) {
          const out = join(results, 'sessions', armId, 'p' + pass, dirOf(unit)), unitDir = join(unitsDir, dirOf(unit));
          let maxReruns: 0 | 1 = 1;
          if (resume) {
            const r = resumeUnit(results, armId, pass, unit, out);
            if (r.action === 'skip') { log('SKIP (resume) ' + armId + ' p' + pass + ' ' + unit + ' (' + r.note + ')'); continue; }
            if (r.action === 'not-run') { log('NOT RUN ' + armId + ' p' + pass + ' ' + unit + ': ' + r.note); appendFileSync(join(results, 'not-run.tsv'), armId + '\t' + pass + '\t' + unit + '\tsecond rig failure\n'); continue; }
            if (r.note) log('RESUME ' + armId + ' p' + pass + ' ' + unit + ': ' + r.note);
            maxReruns = r.maxReruns;
          }
          const why = await startRule();
          if (why) { log('NOT RUN ' + armId + ' p' + pass + ' ' + unit + ': ' + why); appendFileSync(join(results, 'not-run.tsv'), armId + '\t' + pass + '\t' + unit + '\t' + why + '\n'); continue; }

          await executeWithRigRetry({
            results, armId, pass, unit, out, maxReruns, log,
            runOnce: async (attempt) => {
              const trialId = 'rpb-' + (mode === 'counted' ? 'cnt' : 'pilot') + '-' + armId.toLowerCase() + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
              log('start ' + armId + ' p' + pass + ' ' + unit + ' attempt=' + attempt + ' ' + trialId + ' spend ' + JSON.stringify(split()));
              const startedMs = Date.now();
              let row: Record<string, unknown>;
              if (a.harness === 'qm') {
                const args = [
                  'scripts/review-proven-bugs/rig/qm-session.ts', '--arm', armId, '--unit', unitDir, '--out', out, '--pass', String(pass), '--turn-timeout-s', String(plan.time_budget_s),
                  ...(qmPinResolved ? ['--qm-commit', qmPinResolved.commit, '--qm-version', qmPinResolved.version, ...(qmPinResolved.commit_date ? ['--qm-commit-date', qmPinResolved.commit_date] : [])] : []),
                  ...(fake ? ['--dry-run'] : ['--ledger', ledgerPath, '--lease-usd', String(ap.lease_usd), '--run-id', ap.run_id, ...(!resume && first ? ['--new-run'] : [])]),
                ];
                const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], env: fake ? { PATH: dummy.PATH, HOME: dummy.HOME } : { PATH: dummy.PATH, HOME: dummy.HOME, ...(process.env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY } : {}) } });
                running.set(trialId, child);
                let text = '';
                child.stdout!.on('data', (b) => { text += b; }); child.stderr!.on('data', (b) => { text += b; });
                const code = await new Promise<number | null>((ok) => child.on('close', ok));
                running.delete(trialId);
                mkdirSync(out, { recursive: true });
                writeFileSync(join(out, 'qm-session.log'), text);
                const f = join(out, 'session.json');
                row = existsSync(f) ? qmRow(JSON.parse(readFileSync(f, 'utf8'))) : { refused: 'qm-session exit ' + code + ': ' + text.trim().split('\n').slice(-2).join(' | ').slice(0, 300) };
              } else {
                const slot = trialSlug(trialId), key = trialKey(trialId), token = trialToken(trialId);
                await proxy!.bind(slot, key, token, slotModels(a), undefined, false, probe ? { collect_requests: true } : {});
                running.set(trialId, null);
                try {
                  row = await runInWorker({ arm: armId, pass, unitDir, image: imageFor(a), baseUrl: proxy!.baseUrlFor(slot, a.route), apiKey: token, out, trialId, timeBudget: plan.time_budget_s,
                    network: net.name, hostGateway: net.gateway, securityOpts: a.harness === 'claude-code' ? CLAUDE_SECURITY_OPTS : [], usageLogs: [proxy!.usageLog] });
                } finally {
                  running.delete(trialId);
                  if (probe) { const got = await proxy!.requests(key).catch(() => ({ requests: [] as unknown[] })); appendFileSync(join(results, 'output-limits.jsonl'), got.requests.map((b) => JSON.stringify({ arm: armId, ...outputLimit(b) })).join('\n') + (got.requests.length ? '\n' : '')); }
                  await proxy!.unbind(slot);
                  await proxy!.finalize(key).catch(() => null);
                  const sf = join(out, 'session.json');
                  if (existsSync(sf)) {
                    const rec = JSON.parse(readFileSync(sf, 'utf8')) as SessionRecord;
                    rec.cost = meter(readUsage([proxy!.usageLog].filter((p) => existsSync(p))), key);
                    writeFileSync(sf, JSON.stringify(rec, null, 2) + '\n');
                  }
                }
              }
              first = false;
              removeWorkspaces(out);
              let rigFailure: RigFailureState | null = null;
              const killReason = watcherKilled.get(trialId) ?? null;
              if (killReason) {
                tagRigBudgetStop(out, killReason, { arm: a, unit, pass, trialId, wallMs: Date.now() - startedMs });
                rigFailure = 'rig_budget_stop';
                row = { ...row, terminal: 'rig_budget_stop', terminal_detail: 'rig_budget_stop: ' + killReason };
              } else if (existsSync(join(out, 'session.json'))) {
                try {
                  const st = (JSON.parse(readFileSync(join(out, 'session.json'), 'utf8')) as SessionRecord).terminal?.state;
                  if (st && isRigFailure(st)) rigFailure = st;
                } catch { /* ignore unreadable session.json */ }
              }
              row = { arm: armId, pass, unit, attempt, trial: trialId, stopped_by_watcher: !!killReason, rig_failure: rigFailure, ...row };
              appendFileSync(join(results, 'summary.jsonl'), JSON.stringify(row) + '\n');
              log('done ' + armId + ' p' + pass + ' ' + unit + ' attempt=' + attempt + ' ' + JSON.stringify(row).slice(0, 300));
              const canRetry = async (): Promise<boolean> => {
                if (rigFailure === 'rig_budget_stop') {
                  const s = split();
                  if (!s) return false;
                  const d = guard(s, o, { nextReservationUsd: ap.next_reservation_usd });
                  if (d.stop) return false;
                  stopped = null;
                  return true;
                }
                return !stopped;
              };
              return { row, rigFailure, canRetry };
            },
          });

          if (a.harness === 'qm' && pass === ap.passes) {
            const end = '-' + String(JSON.parse(readFileSync(join(unitDir, 'unit.json'), 'utf8')).diff_sha256).slice(0, 12);
            const tags = spawnSync('docker', ['images', '--format', '{{.Repository}}:{{.Tag}}', 'harness-eval/qm-sandbox'], { encoding: 'utf8' }).stdout.split('\n').filter((t) => t.startsWith('harness-eval/qm-sandbox:rpb-') && t.endsWith(end));
            if (tags.length) spawnSync('docker', ['rmi', '-f', ...tags], { stdio: 'ignore' });
          }

          const sessionPath = join(out, 'session.json');
          if (shouldCheckToldStop(plan, ap, fake) && !stopped && existsSync(sessionPath)) {
            try {
              const rec = JSON.parse(readFileSync(sessionPath, 'utf8')) as SessionRecord;
              if (!isRigFailure(rec.terminal?.state ?? '')) {
                completedTold.push(rec);
                const ts = evaluateToldStop(completedTold, { arm: armId });
                if (ts.stop) {
                  stopped = ts.reason;
                  log(ts.reason!);
                  appendFileSync(join(results, 'told-stop.log'), new Date().toISOString() + ' ' + ts.reason + '\n');
                  const swept = sweepArmContainers(armId);
                  if (swept.length) log('told-stop swept ' + armId + ': ' + swept.join(', '));
                }
              }
            } catch { /* ignore unreadable session.json */ }
          }
        }
      } finally {
        clearInterval(watcher);
        await proxy?.stop();
      }
      const s = split();
      writeFileSync(join(results, 'spend-' + armId + '.json'), JSON.stringify({ arm: armId, run_id: ap.run_id, budget_usd: ap.budget_usd, lease_usd: ap.lease_usd, stopped, ...s }, null, 1) + '\n');
      log('arm ' + armId + ' end: ' + JSON.stringify(s));
    }
  } finally { fakeProc?.kill(); }
}

/** Deletes a finished session's workspaces and leaves the rest of its folder. */
export function removeWorkspaces(out: string): void {
  for (const dir of ['task', 'trial']) rmSync(join(out, dir, 'workspace'), { recursive: true, force: true });
}

/** A request body's output-limit fields, for the probe: the value, and whether it is the probe cap the proxy injects. */
export function outputLimit(body: unknown) {
  const b = (body ?? {}) as Record<string, unknown>;
  const fields = ['max_tokens', 'max_completion_tokens', 'max_output_tokens'].filter((k) => typeof b[k] === 'number');
  return { model: typeof b.model === 'string' ? b.model : null, fields: Object.fromEntries(fields.map((k) => [k, b[k]])), stated_none: fields.length > 0 && fields.every((k) => b[k] === 128_001) };
}

function qmRow(s: any) {
  return { terminal: s.terminal?.state, parse: s.parse?.outcome + ' ' + s.parse?.findings, usd: s.cost?.usd, skill_opened: s.exposure?.skill_opened, first_step_matched: s.exposure?.first_step_matched ?? null, first_step_matched_strict: s.exposure?.first_step_matched_strict ?? null, first_step_matched_widened: s.exposure?.first_step_matched_widened ?? null, audit: s.audit?.verdict, wall_s: Math.round((s.wall_ms ?? 0) / 1000), terminal_detail: s.terminal?.detail };
}

function runInWorker(msg: unknown): Promise<Record<string, unknown>> {
  return new Promise((ok) => {
    const w = new Worker(new URL('./pilot-worker.ts', import.meta.url).href);
    w.onmessage = (e) => { ok(e.data); w.terminate(); };
    w.onerror = (e) => { ok({ refused: 'worker error: ' + String((e as ErrorEvent).message ?? e) }); w.terminate(); };
    w.postMessage(msg);
  });
}
