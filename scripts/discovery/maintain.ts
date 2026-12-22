#!/usr/bin/env bun
// Nightly recovery and weekly private export on an existing scheduler (no new daemon, no recursive dispatch, no public filing).
// Runs reconciliation across results roots, drains pending work synchronously in this process so a short-lived scheduled machine
// never kills a background worker mid-commit, and writes one atomic private weekly digest per ISO week.
//
//   bun scripts/discovery/maintain.ts [--snapshot <file>] [--root <dir> ...] [--limit <n>] [--backfill] [--dry-run]
//       [--export-dir <dir>] [--scope <scope>] [--audience <audience>] [--weekly-day <1..7>] [--force-weekly] [--now <iso>]
//
// --snapshot: the lasting copy of the nightly state. The job works on a local copy of it, saves it back in one rename and puts exports beside
// it, so any machine can take over. Without it the job uses this machine's own state directory.
// --weekly-day: ISO weekday in UTC (1 = Monday .. 7 = Sunday, default 1). On any tick on or after that weekday in the current ISO week,
// if <export-dir>/<YYYY-Www>.json does not yet exist, it is written atomically alongside latest.json; later ticks in the same week skip it.
// With --snapshot, every withdrawal and correction recorded in changes/ beside it is applied first (runner/discovery/changes.ts), and a run that no
// longer counts leaves the nightly state, latest.json and the current week's file. When a record cannot be read, no new export is written.
// Exit codes: 0; 1 when a person is needed (a run or a change record was unreadable, an analysis failed for good, runs are still waiting
// although analysis is on, or a due export was not written), with the reasons on stderr and in nightly-status.json; 2 on a usage error.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { applyChanges, awaitingResults, readChanges, replacedBy } from '../../runner/discovery/changes.ts';
import { assertPrivateTarget, consumerEnabled, isEphemeralPath, SCOPE, stateDir, writePrivateAtomic } from '../../runner/discovery/enqueue.ts';
import { loadPolicy, type Policy } from '../../runner/discovery/policy.ts';
import { openSnapshot, type WorkingCopy } from '../../runner/discovery/snapshot.ts';
import { DiscoveryStore } from '../../runner/discovery/store.ts';
import { drain, type DrainOptions, type DrainResult } from '../../runner/discovery/worker.ts';
import { reconcile, type Reconciled } from './reconcile-nightly.ts';
import { isoWeekKey, weeklyHandoff, type Handoff } from './weekly-synthesis.ts';

export interface WeeklyExportResult {
  ran: boolean;
  week: string;
  path: string;
  latest_path: string;
  sha256: string | null;
  findings: number;
  recurring: number;
  skipped_reason: string | null;
  /** Files already written that lost a finding whose run no longer counts, on a night with no new export. */
  recalled: string[];
}

export interface MaintenanceResult {
  state_dir: string;
  ephemeral_state_dir: boolean;
  reconciled: Reconciled;
  /** awaiting: runs left out until the results their newest correction names are here. */
  changes: { read: number; unreadable: string[]; withdrawn: number; restored: number; awaiting: string[] };
  drained: DrainResult | null;
  /** Why this run needs a person: empty when it does not. */
  problems: string[];
  weekly: WeeklyExportResult;
  status: Record<string, unknown>;
}

export interface MaintenanceOptions {
  store: DiscoveryStore;
  roots: string[];
  exportDir?: string;
  scope?: string;
  audience?: string;
  weeklyDay?: number;
  forceWeekly?: boolean;
  limit?: number;
  dryRun?: boolean;
  backfill?: boolean;
  now?: number;
  code?: string;
  policy?: () => Policy;
  skill?: DrainOptions['skill'];
  enabled?: () => boolean;
  /** Where the machines record withdrawals and corrections. */
  changesDir?: string;
  /** Save the state. It runs before the export, so an export never holds what was not saved. */
  publish?: () => void;
}

const isoWeekdayUtc = (nowMs: number): number => new Date(nowMs).getUTCDay() || 7;

export function runMaintenance(o: MaintenanceOptions): MaintenanceResult {
  const now = o.now ?? Date.now();
  const scope = o.scope ?? SCOPE;
  const audience = o.audience ?? 'factory-evals';
  const weeklyDay = o.weeklyDay ?? 1;
  const policyOf = o.policy ?? loadPolicy;
  const exportDir = assertPrivateTarget(o.exportDir ?? join(o.store.dir, 'exports', 'weekly'), 'directory');
  const week = isoWeekKey(now);
  const weekPath = assertPrivateTarget(join(exportDir, `${week}.json`), 'file');
  const latestPath = assertPrivateTarget(join(exportDir, 'latest.json'), 'file');

  const changes = o.changesDir ? readChanges(o.changesDir, policyOf()) : null;
  const apply = () => (changes && !o.dryRun ? applyChanges(o.store, changes, now) : { withdrawn: 0, restored: 0 });
  // Once for the runs already here, so a restored one is queued below, and once for the runs reconciliation adds.
  const held = apply();
  const reconciled = reconcile(o.store, o.roots, { ...(changes ? { replaced: (...run) => replacedBy(changes, ...run) } : {}), limit: o.limit, dryRun: o.dryRun, backfill: o.backfill, now, ...(o.code ? { code: o.code } : {}) });
  const enabled = o.enabled ?? (() => consumerEnabled(o.store.dir));
  const added = apply();
  const drained = o.dryRun ? null : drain({ store: o.store, policy: policyOf, skill: o.skill, enabled, now: () => now, code: o.code, autonomous: true });
  const status = o.store.status();
  const jobCounts = (status.jobs ?? {}) as Record<string, number>;
  const pendingJobs = (jobCounts.queued ?? 0) + (jobCounts.leased ?? 0);
  const off = !enabled() || !!drained?.disabled;
  if (!o.dryRun) o.publish?.();

  const written = existsSync(weekPath);
  const findingsIn = (file: string) => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Handoff).findings : []);
  const lost = (file: string) => findingsIn(file).some((f) => o.store.supportLost(f.canonical_finding_id, f.version));
  // A run withdrawn after the week's export takes its findings out of that file too, without waiting for other work.
  const recall = lost(weekPath);
  const due = o.forceWeekly || recall || (!written && isoWeekdayUtc(now) >= weeklyDay);
  const weekly: WeeklyExportResult = { ran: false, week, path: weekPath, latest_path: latestPath, sha256: null, findings: 0, recurring: 0, skipped_reason: null, recalled: [] };

  if (!due) {
    weekly.skipped_reason = written ? 'already_exported_this_week' : 'before_weekly_day';
  } else if (o.dryRun) {
    weekly.skipped_reason = 'dry_run';
  } else if (off) {
    weekly.skipped_reason = 'consumer_disabled';
  } else if (changes?.unreadable.length) {
    weekly.skipped_reason = 'change_record_unreadable';
  } else if (!o.forceWeekly && !recall && (pendingJobs > 0 || reconciled.limited.length > 0)) {
    weekly.skipped_reason = 'drain_incomplete';
  } else {
    const handoff = weeklyHandoff(o.store, policyOf(), scope, audience, now);
    if (!handoff) {
      weekly.skipped_reason = 'audience_or_policy_unavailable';
    } else {
      const payload = JSON.stringify(handoff, null, 1) + '\n';
      // Write latest.json before <YYYY-Www>.json so <YYYY-Www>.json acts as the atomic commit marker for the week:
      // if interrupted between writes, the next tick sees !<YYYY-Www>.json and repairs both files cleanly.
      writePrivateAtomic(latestPath, payload);
      writePrivateAtomic(weekPath, payload);
      weekly.ran = true;
      weekly.sha256 = handoff.sha256;
      weekly.findings = handoff.findings.length;
      weekly.recurring = handoff.findings.filter((f) => f.recurring).length;
    }
  }

  // With no new export, a file already written still drops what no longer counts. It gains no finding, and no week is marked as written.
  if (!weekly.ran && !o.dryRun && !off) for (const file of [latestPath, weekPath]) if (lost(file)) {
    const kept = weeklyHandoff(o.store, policyOf(), scope, audience, now, new Set(findingsIn(file).map((f) => f.canonical_finding_id)));
    if (kept) { writePrivateAtomic(file, JSON.stringify(kept, null, 1) + '\n'); weekly.recalled.push(file); }
  }

  const problems = [
    ...(reconciled.unreadable.length ? [`${reconciled.unreadable.length} results directories could not be read`] : []),
    ...((status.failed as unknown[]).length ? [`${(status.failed as unknown[]).length} analyses failed for good`] : []),
    ...(!o.dryRun && !off && pendingJobs ? [`${pendingJobs} runs are still waiting (${[...new Set(o.store.jobs().filter((j) => j.state === 'queued').map((j) => j.last_error ?? 'not started'))].join(', ') || 'leased'})`] : []),
    ...(changes?.unreadable.length ? [`${changes.unreadable.length} change records could not be read, so a withdrawal may be missing: ${changes.unreadable.join(', ')}`] : []),
    ...(['audience_or_policy_unavailable', 'change_record_unreadable', 'drain_incomplete'].includes(weekly.skipped_reason ?? '') ? [`the weekly export is due and was not written: ${weekly.skipped_reason}`] : []),
  ];
  return {
    problems,
    changes: { read: changes?.read ?? 0, unreadable: changes?.unreadable ?? [], withdrawn: held.withdrawn + added.withdrawn, restored: held.restored + added.restored, awaiting: changes ? awaitingResults(o.store, changes) : [] },
    state_dir: o.store.dir,
    ephemeral_state_dir: isEphemeralPath(o.store.dir),
    reconciled,
    drained,
    weekly,
    status: o.store.status(),
  };
}

if (import.meta.main) {
  const roots: string[] = [];
  let snapshot: string | undefined, limit: number | undefined, exportDir: string | undefined, scope: string | undefined, audience: string | undefined, weeklyDay = 1;
  let dryRun = false, backfill = false, forceWeekly = false, now = Date.now();
  const args = process.argv.slice(2);
  const usage = () => {
    console.error('usage: bun scripts/discovery/maintain.ts [--snapshot <file>] [--root <dir> ...] [--limit <n>] [--backfill] [--dry-run] [--export-dir <dir>] [--scope <scope>] [--audience <audience>] [--weekly-day <1..7>] [--force-weekly] [--now <iso>]');
    process.exit(2);
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--root' && args[i + 1]) roots.push(args[++i]!);
    else if (a === '--snapshot' && args[i + 1]) snapshot = resolve(args[++i]!);
    else if (a === '--limit' && /^\d+$/.test(args[i + 1] ?? '')) limit = Number(args[++i]);
    else if (a === '--export-dir' && args[i + 1]) exportDir = args[++i]!;
    else if (a === '--scope' && args[i + 1]) scope = args[++i]!;
    else if (a === '--audience' && args[i + 1]) audience = args[++i]!;
    else if (a === '--weekly-day' && /^[1-7]$/.test(args[i + 1] ?? '')) weeklyDay = Number(args[++i]);
    else if (a === '--now' && args[i + 1]) { const parsed = Date.parse(args[++i]!); if (!Number.isFinite(parsed)) usage(); now = parsed; }
    else if (a === '--dry-run') dryRun = true;
    else if (a === '--backfill') backfill = true;
    else if (a === '--force-weekly') forceWeekly = true;
    else usage();
  }
  const repo = resolve(import.meta.dir, '..', '..');
  // Use wall clock for lease fencing so a past --now (e.g. canary start time) never mints already-expired leases.
  // A failure has to leave the machine it happened on, so the last result sits beside the snapshot.
  const note = (problems: string[], out?: MaintenanceResult) => { if (snapshot && !dryRun) writePrivateAtomic(join(dirname(snapshot), 'nightly-status.json'), JSON.stringify({ at: new Date().toISOString(), ok: !problems.length, problems, jobs: out?.status.jobs ?? null, changes: out?.changes ?? null, weekly: out ? { week: out.weekly.week, ran: out.weekly.ran, skipped_reason: out.weekly.skipped_reason, recalled: out.weekly.recalled.length } : null }, null, 1) + '\n'); };
  let copy: WorkingCopy | null = null, store: DiscoveryStore | null = null;
  try {
    copy = snapshot ? openSnapshot(snapshot) : null;
    store = copy?.store ?? new DiscoveryStore(stateDir());
    const out = runMaintenance({
      store,
      roots: roots.length ? roots : [join(repo, 'docs', 'benchmarks'), join(repo, 'results')],
      exportDir: exportDir ?? (snapshot ? join(dirname(snapshot), 'exports', 'weekly') : undefined),
      ...(snapshot ? { enabled: () => consumerEnabled(dirname(snapshot!), null), changesDir: join(dirname(snapshot), 'changes'), publish: copy!.publish } : {}),
      scope,
      audience,
      weeklyDay,
      forceWeekly,
      limit,
      dryRun,
      backfill,
      now,
    });
    console.log(JSON.stringify({ ...out, ...(snapshot ? { state_dir: dirname(snapshot), ephemeral_state_dir: isEphemeralPath(snapshot) } : {}) }, null, 1));
    note(out.problems, out);
    for (const p of out.problems) console.error(`discovery maintenance: ${p}`);
    process.exitCode = out.problems.length ? 1 : 0;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    note([why]);
    console.error(`discovery maintenance: ${why}`);
    process.exitCode = 1;
  } finally {
    if (copy) copy.close(); else store?.close();
  }
}
