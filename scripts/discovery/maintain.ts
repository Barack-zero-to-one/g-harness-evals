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
// Exit codes: 0; 1 when a run was unreadable, a job failed for good, or a due weekly export had no cleared policy; 2 on a usage error.
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { assertPrivateTarget, consumerEnabled, isEphemeralPath, SCOPE, stateDir, writePrivateAtomic } from '../../runner/discovery/enqueue.ts';
import { loadPolicy, type Policy } from '../../runner/discovery/policy.ts';
import { openSnapshot } from '../../runner/discovery/snapshot.ts';
import { DiscoveryStore } from '../../runner/discovery/store.ts';
import { drain, type DrainOptions, type DrainResult } from '../../runner/discovery/worker.ts';
import { reconcile, type Reconciled } from './reconcile-nightly.ts';
import { isoWeekKey, weeklyHandoff } from './weekly-synthesis.ts';

export interface WeeklyExportResult {
  ran: boolean;
  week: string;
  path: string;
  latest_path: string;
  sha256: string | null;
  findings: number;
  recurring: number;
  skipped_reason: string | null;
}

export interface MaintenanceResult {
  state_dir: string;
  ephemeral_state_dir: boolean;
  reconciled: Reconciled;
  drained: DrainResult | null;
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

  const reconciled = reconcile(o.store, o.roots, { limit: o.limit, dryRun: o.dryRun, backfill: o.backfill, now, ...(o.code ? { code: o.code } : {}) });
  const enabled = o.enabled ?? (() => consumerEnabled(o.store.dir));
  const drained = o.dryRun ? null : drain({ store: o.store, policy: policyOf, skill: o.skill, enabled, now: () => now, code: o.code, autonomous: true });
  const status = o.store.status();
  const jobCounts = (status.jobs ?? {}) as Record<string, number>;
  const pendingJobs = (jobCounts.queued ?? 0) + (jobCounts.leased ?? 0);

  const due = o.forceWeekly || (!existsSync(weekPath) && isoWeekdayUtc(now) >= weeklyDay);
  const weekly: WeeklyExportResult = { ran: false, week, path: weekPath, latest_path: latestPath, sha256: null, findings: 0, recurring: 0, skipped_reason: null };

  if (!due) {
    weekly.skipped_reason = existsSync(weekPath) ? 'already_exported_this_week' : 'before_weekly_day';
  } else if (o.dryRun) {
    weekly.skipped_reason = 'dry_run';
  } else if (!enabled() || drained?.disabled) {
    weekly.skipped_reason = 'consumer_disabled';
  } else if (!o.forceWeekly && pendingJobs > 0) {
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

  return {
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
  const copy = snapshot ? openSnapshot(snapshot) : null, store = copy?.store ?? new DiscoveryStore(stateDir());
  try {
    const out = runMaintenance({
      store,
      roots: roots.length ? roots : [join(repo, 'docs', 'benchmarks'), join(repo, 'results')],
      exportDir: exportDir ?? (snapshot ? join(dirname(snapshot), 'exports', 'weekly') : undefined),
      ...(snapshot ? { enabled: () => consumerEnabled(dirname(snapshot!)) } : {}),
      scope,
      audience,
      weeklyDay,
      forceWeekly,
      limit,
      dryRun,
      backfill,
      now,
    });
    if (!dryRun) copy?.publish();
    console.log(JSON.stringify({ ...out, ...(snapshot ? { state_dir: dirname(snapshot), ephemeral_state_dir: isEphemeralPath(snapshot) } : {}) }, null, 1));
    const failed = (out.status.failed as unknown[]).length > 0;
    const weeklyBlocked = out.weekly.skipped_reason === 'audience_or_policy_unavailable';
    process.exitCode = out.reconciled.unreadable.length || failed || weeklyBlocked ? 1 : 0;
  } finally {
    if (copy) copy.close(); else store.close();
  }
}
