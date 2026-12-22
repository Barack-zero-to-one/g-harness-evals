/**
 * Shared fail-closed pre-launch gates (R152):
 *   1. Keyless planted-bug selftest (scripts/eval-rigor/selftest.ts, $0 API)
 *   2. 1-call live provider API key/quota preflight (scripts/eval-rigor/api-preflight.ts)
 *
 * Wired fail-closed into runner/run.ts (preflight and run), scripts/frontier-harbor/week.ts,
 * and Ubicloud fleet boot paths before any paid wave or VM boot starts.
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { RunnerError } from '../errors.ts';
import { BudgetRun, ledgerPaths, ledgerStatus, readLedger } from '../ledger/budget-ledger.ts';
import {
  API_PREFLIGHT_MOCK_URLS_ENV,
  baseUrlsFromEnv,
  estimateApiPreflightReservationUsd,
  EVAL_API_PREFLIGHT_SCHEMA,
  parseLoopbackBaseUrls,
  resolveApiPreflightTargets,
  runApiPreflight,
  type ApiPreflightProvider,
  type ApiPreflightReport,
  type ResolveTargetsInput,
  type RunApiPreflightOptions,
} from '../../scripts/eval-rigor/api-preflight.ts';
import { runEvalSelftest, type SelftestReport } from '../../scripts/eval-rigor/selftest.ts';

function writeJsonAtomic(outPath: string, data: unknown): void {
  const absOut = resolve(outPath);
  mkdirSync(dirname(absOut), { recursive: true });
  const tmpOut = join(dirname(absOut), `.${basename(absOut)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmpOut, JSON.stringify(data, null, 2) + '\n');
    renameSync(tmpOut, absOut);
  } catch (err) {
    try { rmSync(tmpOut, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export interface SelftestGateOptions {
  outPath?: string;
  selftestFn?: () => Promise<SelftestReport>;
  log?: (line: string) => void;
}

export type ApiPreflightSkipReason =
  | 'capture_mode'
  | 'fake_upstream'
  | 'scripted_mode'
  | 'no_pending_trials'
  | 'spend_stopped';

export interface ApiPreflightGateOptions extends ResolveTargetsInput {
  env?: Record<string, string | undefined>;
  baseUrls?: Partial<Record<ApiPreflightProvider, string>>;
  baseUrlSpecs?: readonly string[];
  /** Explicit allow-flag for loopback mock URL overrides (default false: live/counted launches refuse all overrides). */
  allowMockBaseUrls?: boolean;
  /** Whether to read ambient HE_API_PREFLIGHT_MOCK_URLS when allowMockBaseUrls is true (default false for runner/run.ts). */
  allowEnvMockBaseUrls?: boolean;
  fetchImpl?: typeof fetch;
  ledgerPath?: string;
  /** Optional existing run/program ledger checked fail-closed BEFORE any probe is sent (joined directly when open). */
  checkBudgetLedgerPath?: string;
  checkBudgetRunId?: string;
  allowLeaseGrow?: boolean;
  requestedLeaseUsd?: number;
  /** Authorized lease budget for fresh runs (bounded fail-closed even when no ledger exists yet). */
  leaseBudgetUsd?: number;
  /** When true on live runs, open/extend the authorizing run lease in checkBudgetLedgerPath and join it directly. */
  openLeaseBeforeProbe?: boolean;
  maxOutputTokens?: number | null;
  /** Charge a probe the provider refused without a token count its reservation instead of $0. */
  chargeRefusals?: boolean;
  newLease?: boolean;
  maxBudgetUsd?: number;
  /** Extra headroom above single-pass reservation when creating a brand-new probe ledger (never raises an existing cap). */
  initialHeadroomUsd?: number;
  timeoutMs?: number;
  outPath?: string;
  skipReason?: ApiPreflightSkipReason;
  apiPreflightFn?: (opts: RunApiPreflightOptions) => Promise<ApiPreflightReport>;
  log?: (line: string) => void;
}

export interface PreLaunchGatesOptions extends ApiPreflightGateOptions {
  selftestOutPath?: string;
  apiOutPath?: string;
  selftestFn?: () => Promise<SelftestReport>;
  skipApiReason?: ApiPreflightSkipReason;
}

export async function enforceSelftestGate(opts: SelftestGateOptions = {}): Promise<SelftestReport> {
  const report = await (opts.selftestFn ? opts.selftestFn() : runEvalSelftest());
  if (opts.outPath) writeJsonAtomic(opts.outPath, report);

  if (report.verdict !== 'pass') {
    const failedCases = report.cases.filter((c) => !c.ok).map((c) => `${c.id} (${c.detail})`);
    throw new RunnerError(
      'HE-EVAL-001',
      `keyless planted-bug selftest failed (${report.summary.failed}/${report.summary.total} failed: ${failedCases.slice(0, 4).join('; ')}${failedCases.length > 4 ? `; and ${failedCases.length - 4} more` : ''}); refusing to proceed. fix: run bun scripts/eval-rigor/selftest.ts and repair the broken gate before launching`,
    );
  }

  opts.log?.(
    `PREFLIGHT: selftest pass (${report.summary.clean_baselines_passed}/${report.summary.clean_baselines_total} clean baselines, ${report.summary.mutations_caught}/${report.summary.mutations_total} planted mutations caught across ${report.suites.join(', ')})`,
  );
  return report;
}

function hasPassingLiveReceipt(outPath: string): boolean {
  if (!existsSync(outPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(outPath, 'utf8')) as Record<string, unknown>;
    return (
      raw.schema === EVAL_API_PREFLIGHT_SCHEMA
      && raw.ok === true
      && raw.verdict === 'pass'
      && raw.skipped_reason === null
      && Array.isArray(raw.probes)
      && raw.probes.length > 0
    );
  } catch {
    return false;
  }
}

export async function enforceApiPreflightGate(opts: ApiPreflightGateOptions): Promise<ApiPreflightReport> {
  if (opts.skipReason) {
    const skippedReport: ApiPreflightReport = {
      schema: EVAL_API_PREFLIGHT_SCHEMA,
      verdict: 'pass',
      ok: true,
      checked_at: new Date().toISOString(),
      mocked: false,
      skipped_reason: opts.skipReason,
      ledger: { path: null, lease_usd: 0, committed_usd: 0, measured_usd: 0, usage_unknown_usd: 0, spent_usd: 0 },
      summary: { total: 0, passed: 0, failed: 0 },
      probes: [],
    };
    const preservePrior = Boolean(opts.outPath && hasPassingLiveReceipt(opts.outPath));
    if (opts.outPath && !preservePrior) writeJsonAtomic(opts.outPath, skippedReport);
    opts.log?.(`PREFLIGHT: api-preflight skipped (${opts.skipReason}${preservePrior ? '; preserved prior live receipt' : ''})`);
    return skippedReport;
  }

  const env = opts.env ?? process.env;
  const allowMocks = opts.allowMockBaseUrls === true;
  const hasEnvMocks = (env[API_PREFLIGHT_MOCK_URLS_ENV] ?? '').trim().length > 0;
  const hasExplicitMocks = (opts.baseUrlSpecs?.length ?? 0) > 0 || Object.keys(opts.baseUrls ?? {}).length > 0;
  if (!allowMocks && (hasExplicitMocks || hasEnvMocks)) {
    throw new RunnerError(
      'HE-RUN-002',
      `api-preflight mock URL overrides (--api-preflight-url / ${API_PREFLIGHT_MOCK_URLS_ENV}) are refused on live/counted runs`,
    );
  }
  if (allowMocks && !opts.allowEnvMockBaseUrls && hasEnvMocks && !hasExplicitMocks) {
    throw new RunnerError(
      'HE-RUN-002',
      `ambient ${API_PREFLIGHT_MOCK_URLS_ENV} is ignored on runner invocations; pass explicit --api-preflight-url on uncounted test runs only`,
    );
  }

  let targets;
  try {
    targets = resolveApiPreflightTargets({
      models: opts.models,
      providers: opts.providers,
      manifest: opts.manifest,
      prereg: opts.prereg,
      cells: opts.cells,
      shard: opts.shard,
      geminiRoute: opts.geminiRoute,
    });
  } catch (err) {
    throw new RunnerError('HE-RUN-002', `api-preflight target resolution failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (targets.length === 0) {
    const emptyReport: ApiPreflightReport = {
      schema: EVAL_API_PREFLIGHT_SCHEMA,
      verdict: 'pass',
      ok: true,
      checked_at: new Date().toISOString(),
      mocked: false,
      skipped_reason: 'no_live_providers',
      ledger: { path: null, lease_usd: 0, committed_usd: 0, measured_usd: 0, usage_unknown_usd: 0, spent_usd: 0 },
      summary: { total: 0, passed: 0, failed: 0 },
      probes: [],
    };
    if (opts.outPath) writeJsonAtomic(opts.outPath, emptyReport);
    opts.log?.('PREFLIGHT: api-preflight ok (0 live provider keys required)');
    return emptyReport;
  }

  let baseUrls: Partial<Record<ApiPreflightProvider, string>> = {};
  if (allowMocks) {
    try {
      baseUrls = {
        ...(opts.allowEnvMockBaseUrls ? baseUrlsFromEnv(env) : {}),
        ...(opts.baseUrlSpecs?.length ? parseLoopbackBaseUrls(opts.baseUrlSpecs) : {}),
        ...(opts.baseUrls ?? {}),
      };
    } catch (err) {
      throw new RunnerError('HE-RUN-002', err instanceof Error ? err.message : String(err));
    }
  }

  // Check the run's existing ledger (resolving .json/.sqlite aliases canonically) BEFORE sending any paid probe,
  // and debit the authorizing open run directly when present so probe spend stays inside the authorized run and cap.
  const hasLiveTarget = targets.some((t) => !baseUrls[t.provider]);
  const estimatedReservationUsd = hasLiveTarget ? estimateApiPreflightReservationUsd(targets, { baseUrls }) : 0;
  let probeLedgerPath = opts.ledgerPath ?? (opts.outPath ? join(dirname(resolve(opts.outPath)), 'preflight-api-ledger.sqlite') : undefined);
  let probeJoinRunId: string | undefined;
  let probeMaxBudgetUsd: number | undefined = opts.maxBudgetUsd;

  // Enforce authorized fresh-run lease cap even when no ledger file exists yet.
  if (hasLiveTarget && opts.leaseBudgetUsd !== undefined) {
    if (!Number.isFinite(opts.leaseBudgetUsd) || opts.leaseBudgetUsd <= 0 || opts.leaseBudgetUsd + 1e-9 < Math.max(estimatedReservationUsd, 1e-9)) {
      throw new RunnerError(
        'HE-EVAL-002',
        `authorized lease $${Number.isFinite(opts.leaseBudgetUsd) ? opts.leaseBudgetUsd.toFixed(4) : String(opts.leaseBudgetUsd)} is below probe reservation $${estimatedReservationUsd.toFixed(4)}; refusing paid API preflight`,
      );
    }
    probeMaxBudgetUsd = Math.min(probeMaxBudgetUsd ?? Infinity, opts.leaseBudgetUsd);
  }

  if (hasLiveTarget && opts.checkBudgetLedgerPath) {
    const canonPaths = ledgerPaths(opts.checkBudgetLedgerPath);
    const budgetLedgerExists = existsSync(canonPaths.ledger) || existsSync(canonPaths.legacy);
    if (budgetLedgerExists) {
      let st;
      try {
        st = ledgerStatus({ ledgerPath: canonPaths.ledger, runId: opts.checkBudgetRunId });
      } catch (err) {
        throw new RunnerError(
          'HE-EVAL-002',
          `cannot read run ledger ${canonPaths.ledger} before live API preflight: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const progRemaining = st.totals.program_cap_usd === null ? null : (st.totals.remaining_usd ?? 0);
      const openingNewLeaseRun = Boolean(!st.run && opts.openLeaseBeforeProbe && opts.checkBudgetRunId && opts.leaseBudgetUsd !== undefined);
      if (!openingNewLeaseRun && progRemaining !== null && progRemaining + 1e-9 < Math.max(estimatedReservationUsd, 1e-9)) {
        throw new RunnerError(
          'HE-EVAL-002',
          `run ledger ${canonPaths.ledger} has $${Math.max(0, progRemaining).toFixed(4)} remaining under program cap $${st.totals.program_cap_usd!.toFixed(2)}, below probe reservation $${estimatedReservationUsd.toFixed(4)}; refusing paid API preflight`,
        );
      }
      if (st.run) {
        if (st.run.finished_at !== null) {
          throw new RunnerError(
            'HE-EVAL-002',
            `run lease ${st.run.run_id} in ${canonPaths.ledger} was closed at ${st.run.finished_at}; refusing paid API preflight`,
          );
        }
        if (st.run.remaining_usd + 1e-9 < Math.max(estimatedReservationUsd, 1e-9)) {
          const reqLease = opts.requestedLeaseUsd;
          let growAuthorized = false;
          if (
            opts.allowLeaseGrow
            && reqLease !== undefined
            && Number.isFinite(reqLease)
            && reqLease > st.run.budget_usd + 1e-9
            && (reqLease - st.run.committed_usd) + 1e-9 >= Math.max(estimatedReservationUsd, 1e-9)
          ) {
            if (st.totals.program_cap_usd === null) {
              growAuthorized = true;
            } else {
              const snap = readLedger(canonPaths.ledger);
              const committedByRun = new Map<string, number>();
              for (const entry of snap.entries) {
                committedByRun.set(entry.run_id, (committedByRun.get(entry.run_id) ?? 0) + (entry.actual_usd ?? entry.reserved_usd));
              }
              const otherAllocated = snap.runs
                .filter((r) => r.run_id !== st.run!.run_id)
                .reduce((s, r) => s + Math.max(r.budget_usd, committedByRun.get(r.run_id) ?? 0), 0);
              const otherCommitted = Math.max(0, st.totals.committed_usd - st.run.committed_usd);
              const otherReserved = Math.max(otherAllocated, otherCommitted);
              growAuthorized = reqLease + otherReserved <= st.totals.program_cap_usd + 1e-9;
            }
          }
          if (!growAuthorized) {
            throw new RunnerError(
              'HE-EVAL-002',
              `run lease ${st.run.run_id} in ${canonPaths.ledger} has $${Math.max(0, st.run.remaining_usd).toFixed(4)} remaining ($${st.run.committed_usd.toFixed(4)} of $${st.run.budget_usd.toFixed(2)}), below probe reservation $${estimatedReservationUsd.toFixed(4)}; refusing paid API preflight`,
            );
          }
          if (progRemaining !== null) {
            probeMaxBudgetUsd = Math.min(probeMaxBudgetUsd ?? Infinity, progRemaining);
          }
          if (opts.openLeaseBeforeProbe && opts.checkBudgetRunId && reqLease !== undefined) {
            try {
              const grown = BudgetRun.openLease({
                runId: opts.checkBudgetRunId,
                leaseUsd: reqLease,
                ledgerPath: canonPaths.ledger,
                maxOutputTokens: opts.maxOutputTokens ?? null,
                newRun: opts.newLease,
                allowGrow: true,
                runner: 'metering-proxy',
              });
              grown.close({ finish: false });
              probeLedgerPath = canonPaths.ledger;
              probeJoinRunId = opts.checkBudgetRunId;
            } catch (err) {
              throw new RunnerError(
                'HE-EVAL-002',
                `cannot extend run lease ${opts.checkBudgetRunId} before live API preflight: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        } else if (opts.openLeaseBeforeProbe && opts.checkBudgetRunId && opts.leaseBudgetUsd !== undefined) {
          // Validate lease-amount/output-cap/growth invariants against BudgetRun.openLease BEFORE any paid probe.
          try {
            const opened = BudgetRun.openLease({
              runId: opts.checkBudgetRunId,
              leaseUsd: opts.leaseBudgetUsd,
              ledgerPath: canonPaths.ledger,
              maxOutputTokens: opts.maxOutputTokens ?? null,
              newRun: opts.newLease,
              allowGrow: opts.allowLeaseGrow,
              runner: 'metering-proxy',
            });
            opened.close({ finish: false });
            probeLedgerPath = canonPaths.ledger;
            probeJoinRunId = opts.checkBudgetRunId;
          } catch (err) {
            throw new RunnerError(
              'HE-EVAL-002',
              `cannot open authorizing lease ${opts.checkBudgetRunId} in ${canonPaths.ledger} before live API preflight: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        } else if (existsSync(canonPaths.ledger)) {
          // Join the authorizing open run directly so probe reservations and charges debit its lease and cap.
          probeLedgerPath = canonPaths.ledger;
          probeJoinRunId = st.run.run_id;
        }
      } else if (!openingNewLeaseRun && progRemaining !== null) {
        probeMaxBudgetUsd = Math.min(probeMaxBudgetUsd ?? Infinity, progRemaining);
      }
    }

    // For fresh runs (or new runs on a lease ledger), open the authorizing lease first and join it directly
    // so every paid probe debits the run's actual lease and program cap rather than a separate sibling ledger.
    if (!probeJoinRunId && opts.openLeaseBeforeProbe && opts.checkBudgetRunId && opts.leaseBudgetUsd !== undefined) {
      try {
        mkdirSync(dirname(resolve(canonPaths.ledger)), { recursive: true });
        const opened = BudgetRun.openLease({
          runId: opts.checkBudgetRunId,
          leaseUsd: opts.leaseBudgetUsd,
          ledgerPath: canonPaths.ledger,
          maxOutputTokens: opts.maxOutputTokens ?? null,
          newRun: opts.newLease,
          allowGrow: opts.allowLeaseGrow,
          runner: 'metering-proxy',
        });
        opened.close({ finish: false });
        probeLedgerPath = canonPaths.ledger;
        probeJoinRunId = opts.checkBudgetRunId;
      } catch (err) {
        throw new RunnerError(
          'HE-EVAL-002',
          `cannot open authorizing lease ${opts.checkBudgetRunId} in ${canonPaths.ledger} before live API preflight: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  const report = await (opts.apiPreflightFn ?? runApiPreflight)({
    targets,
    env,
    baseUrls,
    fetchImpl: opts.fetchImpl,
    ledgerPath: probeLedgerPath,
    joinRunId: probeJoinRunId,
    maxBudgetUsd: probeMaxBudgetUsd,
    initialHeadroomUsd: opts.initialHeadroomUsd,
    timeoutMs: opts.timeoutMs,
    ...(opts.chargeRefusals ? { chargeRefusals: true } : {}),
  });

  if (opts.outPath) writeJsonAtomic(opts.outPath, report);

  if (!report.ok) {
    const failures = report.probes
      .filter((p) => !p.ok)
      .map((p) => `${p.provider} (${p.env_var}, model=${p.model}, status=${p.status ?? 'none'}, ${p.code}${p.error_summary ? `: ${p.error_summary}` : ''})`);
    throw new RunnerError(
      'HE-EVAL-002',
      `live provider API key/quota preflight failed for ${report.summary.failed}/${report.summary.total} provider(s): ${failures.join('; ')}; refusing to proceed. fix: verify API key, quota/credits, and model availability, then rerun`,
    );
  }

  const passedSummary = report.probes
    .map((p) => `${p.provider}:${p.model} HTTP ${p.status}`)
    .join(', ');
  opts.log?.(`PREFLIGHT: api-preflight pass (${report.summary.passed}/${report.summary.total}: ${passedSummary})`);
  return report;
}

export async function enforcePreLaunchGates(opts: PreLaunchGatesOptions): Promise<{
  selftest: SelftestReport;
  api: ApiPreflightReport | null;
}> {
  const selftest = await enforceSelftestGate({
    outPath: opts.selftestOutPath,
    selftestFn: opts.selftestFn,
    log: opts.log,
  });

  const api = await enforceApiPreflightGate({
    ...opts,
    skipReason: opts.skipApiReason ?? opts.skipReason,
    outPath: opts.apiOutPath ?? opts.outPath,
  });
  return { selftest, api };
}
