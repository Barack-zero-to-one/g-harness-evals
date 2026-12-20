/**
 * Factorial-Balance, Anti-Survivorship Completeness, Cluster-Aware Bootstrap,
 * and Exact Defect-Only ITT Cost-per-Verified-Solve Aggregator (v1.2).
 *
 * Reuses runner/stats/paired.ts (clusteredPairedDelta, seededRandom) and
 * runner/stats/frontier.ts (costPerSolve, pairedCostRatio) directly.
 *
 * Key v1.2 scientific invariants:
 *   1. Defect solving (case_kind === 'defect') is strictly separated from clean_control
 *      restraint metrics. Clean-control passes NEVER enter verified_solves, pass_rate,
 *      or the ITT cost_per_verified_solve denominator.
 *   2. Exact element-wise oracle_cmd_executed === gymCase.oracle_cmd is enforced on every trial.
 *   3. All ITT CPS single-cell and paired contrast bootstrap CIs aggregate by cluster_id
 *      before resampling and emit null + 'insufficient_clusters' when unique clusters < 2.
 */

import { createHash } from 'node:crypto';
import { costPerSolve, pairedCostRatio } from '../../../runner/stats/frontier.ts';
import { clusteredPairedDelta, seededRandom, type PairedItem } from '../../../runner/stats/paired.ts';
import { auditCellBudgetBounds } from './budget-enforcer.ts';
import { gradeTrialDeterministic } from './grader.ts';
import { validateFactorialPlan, validateGymCaseManifest } from './schema-validator.ts';
import {
  PAID_RUNS_HELD,
  SCHEMA_VERSION_ECONOMICS_REPORT,
  type CellEconomicsSummary,
  type EconomicsReportBody,
  type FactorialPlan,
  type GradedTrialRecord,
  type GymCase,
  type GymCaseManifest,
  type InteractionSummary,
  type PairedContrastSummary,
  type RawTrialArtifact,
  type RetryTaxonomy,
  type SealedEconomicsReport,
  type ValidationIssue,
} from './types.ts';

function round6(x: number): number {
  const r = Math.round(x * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function roundInterval(ci: [number, number] | null): [number, number] | null {
  return ci ? [round6(ci[0]), round6(ci[1])] : null;
}

/**
 * Deterministic canonical JSON stringification (recursively sorted object keys,
 * -0 normalized to 0) so identical inputs always produce an identical SHA-256.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return 'null';
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return (
    '{' +
    keys
      .filter((k) => obj[k] !== undefined)
      .map((k) => JSON.stringify(k) + ':' + canonicalJson(obj[k]))
      .join(',') +
    '}'
  );
}

/**
 * Deterministic cluster-bootstrap 95% CI for a single cell's defect pass rate.
 */
function clusterBootstrapPassRateCi(
  caseRates: ReadonlyArray<{ cluster: string; solves: number; trials: number }>,
  seed: number,
  draws: number,
): [number, number] | null {
  const byCluster = new Map<string, { solves: number; trials: number }>();
  for (const row of caseRates) {
    const cur = byCluster.get(row.cluster) ?? { solves: 0, trials: 0 };
    cur.solves += row.solves;
    cur.trials += row.trials;
    byCluster.set(row.cluster, cur);
  }
  const clusters = [...byCluster.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v);
  if (clusters.length < 2) return null;
  const rnd = seededRandom(seed);
  const boot = new Array<number>(draws);
  for (let i = 0; i < draws; i++) {
    let s = 0;
    let t = 0;
    for (let j = 0; j < clusters.length; j++) {
      const c = clusters[Math.floor(rnd() * clusters.length)]!;
      s += c.solves;
      t += c.trials;
    }
    boot[i] = t > 0 ? s / t : 0;
  }
  boot.sort((a, b) => a - b);
  return [boot[Math.floor(draws * 0.025)]!, boot[Math.ceil(draws * 0.975) - 1]!];
}

/**
 * Aggregates per-case cost/solve rows into deterministic sorted cluster sums
 * before cluster-bootstrap resampling.
 */
function aggregateCellByCluster(
  rows: ReadonlyArray<{ cluster: string; listUsd: number; chargedUsd: number; solves: number }>,
): Array<{ cluster: string; listUsd: number; chargedUsd: number; solves: number }> {
  const byCluster = new Map<string, { listUsd: number; chargedUsd: number; solves: number }>();
  for (const r of rows) {
    const cur = byCluster.get(r.cluster) ?? { listUsd: 0, chargedUsd: 0, solves: 0 };
    cur.listUsd += r.listUsd;
    cur.chargedUsd += r.chargedUsd;
    cur.solves += r.solves;
    byCluster.set(r.cluster, cur);
  }
  return [...byCluster.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cluster, v]) => ({ cluster, ...v }));
}

function aggregatePairedByCluster(
  rows: ReadonlyArray<{
    cluster: string;
    usd_a: number;
    solves_a: number;
    usd_b: number;
    solves_b: number;
  }>,
): Array<{ task: string; usd_a: number; solves_a: number; usd_b: number; solves_b: number }> {
  const byCluster = new Map<string, { usd_a: number; solves_a: number; usd_b: number; solves_b: number }>();
  for (const r of rows) {
    const cur = byCluster.get(r.cluster) ?? { usd_a: 0, solves_a: 0, usd_b: 0, solves_b: 0 };
    cur.usd_a += r.usd_a;
    cur.solves_a += r.solves_a;
    cur.usd_b += r.usd_b;
    cur.solves_b += r.solves_b;
    byCluster.set(r.cluster, cur);
  }
  return [...byCluster.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([cluster, v]) => ({ task: cluster, ...v }));
}

/**
 * Deterministic cluster-resampled paired bootstrap 95% CI for ITT CPS difference:
 * (sum(usd_b)/sum(solves_b)) - (sum(usd_a)/sum(solves_a)).
 * Expects already cluster-summed rows; returns null CI + 'insufficient_clusters'
 * when cluster count < 2, or null CI when >5% of draws have zero solves on either side.
 */
function pairedIttCpsDelta(
  clusterItems: ReadonlyArray<{ usd_a: number; solves_a: number; usd_b: number; solves_b: number }>,
  seed: number,
  draws: number,
): { delta: number | null; ci95: [number, number] | null; note: string | null } {
  const tot = clusterItems.reduce(
    (acc, r) => ({
      ua: acc.ua + r.usd_a,
      sa: acc.sa + r.solves_a,
      ub: acc.ub + r.usd_b,
      sb: acc.sb + r.solves_b,
    }),
    { ua: 0, sa: 0, ub: 0, sb: 0 },
  );
  if (tot.sa <= 0 || tot.sb <= 0) {
    return { delta: null, ci95: null, note: 'zero_solves_on_at_least_one_side' };
  }
  const delta = tot.ub / tot.sb - tot.ua / tot.sa;
  if (clusterItems.length < 2) {
    return { delta, ci95: null, note: 'insufficient_clusters' };
  }

  const rnd = seededRandom(seed);
  const boot: number[] = [];
  let undef = 0;
  for (let i = 0; i < draws; i++) {
    let ua = 0;
    let sa = 0;
    let ub = 0;
    let sb = 0;
    for (let j = 0; j < clusterItems.length; j++) {
      const r = clusterItems[Math.floor(rnd() * clusterItems.length)]!;
      ua += r.usd_a;
      sa += r.solves_a;
      ub += r.usd_b;
      sb += r.solves_b;
    }
    if (sa > 0 && sb > 0) {
      boot.push(ub / sb - ua / sa);
    } else {
      undef += 1;
    }
  }
  if (undef > draws * 0.05 || boot.length === 0) {
    return { delta, ci95: null, note: 'too_many_undefined_draws' };
  }
  boot.sort((a, b) => a - b);
  return {
    delta,
    ci95: [boot[Math.floor(boot.length * 0.025)]!, boot[Math.ceil(boot.length * 0.975) - 1]!],
    note: null,
  };
}

function deterministicSeedFor(baseSeed: number, label: string): number {
  const h = createHash('sha256').update(`${baseSeed}:${label}`).digest();
  return h.readUInt32BE(0) || 1;
}

export interface AggregateOptions {
  /** Require every cell to have active_mechanism_rate > 0 for exposure_gate_ok (default true). */
  requireNonZeroExposure?: boolean;
  /** External API spend observed during this aggregation (always 0 for offline runs). */
  externalApiSpendUsd?: number;
  /** Explicitly permit $0 list_usd on non-zero tokens ONLY for explicitly zero-priced models (default false). */
  allowZeroPricedModel?: boolean;
}

/**
 * End-to-end deterministic offline grading, integrity verification, and defect-only ITT
 * 2x2 economics aggregation with separate clean-control restraint accounting.
 */
export function evaluateFactorialRun(
  manifest: GymCaseManifest,
  plan: FactorialPlan,
  rawTrials: readonly RawTrialArtifact[],
  options: AggregateOptions = {},
): SealedEconomicsReport {
  const issues: ValidationIssue[] = [];

  // 1. Headroom & manifest schema preflight (NC-5): strictly requires measured defect baselines
  const manifestCheck = validateGymCaseManifest(manifest, { requireMeasuredBaseline: true });
  issues.push(...manifestCheck.issues);
  const headroomPreflightOk =
    !manifestCheck.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001') && manifestCheck.ok;

  // 2. 2x2 Factorial balance check on plan (NC-6)
  const planCheck = validateFactorialPlan(plan, manifest);
  issues.push(...planCheck.issues);

  const caseById = new Map<string, GymCase>(manifest.cases.map((c) => [c.case_id, c]));
  const cellById = new Map(plan.cells.map((c) => [c.cell_id, c]));
  const expectedByTrialId = new Map(plan.expected_trials.map((s) => [s.trial_id, s]));

  // 3. Anti-survivorship completeness & trial-vs-plan integrity check (NC-2 & NC-6)
  const observedByTrialId = new Map<string, RawTrialArtifact>();
  let completenessOk = true;
  let trialBalanceOk = true;

  for (const raw of rawTrials) {
    if (observedByTrialId.has(raw.trial_id)) {
      completenessOk = false;
      issues.push({
        code: 'HE-ECON2X2-COMPLETENESS-001',
        path: `trials.${raw.trial_id}`,
        message: `Duplicate trial_id '${raw.trial_id}' observed.`,
      });
      continue;
    }
    observedByTrialId.set(raw.trial_id, raw);

    const slot = expectedByTrialId.get(raw.trial_id);
    if (!slot) {
      completenessOk = false;
      issues.push({
        code: 'HE-ECON2X2-COMPLETENESS-001',
        path: `trials.${raw.trial_id}`,
        message: `Unexpected trial_id '${raw.trial_id}' not present in preallocated plan.expected_trials.`,
      });
      continue;
    }

    if (
      raw.cell_id !== slot.cell_id ||
      raw.model_id !== slot.model_id ||
      raw.interface_id !== slot.interface_id ||
      raw.case_id !== slot.case_id ||
      raw.attempt_index !== slot.attempt_index
    ) {
      trialBalanceOk = false;
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `trials.${raw.trial_id}`,
        message: `Trial '${raw.trial_id}' metadata disagrees with planned slot (${slot.cell_id}/${slot.case_id}/${slot.attempt_index}).`,
      });
    }

    if (raw.base_sha !== slot.base_sha) {
      trialBalanceOk = false;
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `trials.${raw.trial_id}.base_sha`,
        message: `Trial '${raw.trial_id}' ran on base_sha '${raw.base_sha}' instead of pinned '${slot.base_sha}'.`,
      });
    }

    const cell = cellById.get(slot.cell_id);
    if (cell) {
      if (typeof raw.provider !== 'string' || raw.provider.trim().length === 0 || raw.provider !== cell.provider) {
        trialBalanceOk = false;
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `trials.${raw.trial_id}.provider`,
          message: `Trial '${raw.trial_id}' provider '${String(raw.provider)}' is missing or disagrees with cell provider '${cell.provider}'.`,
        });
      }
      if (
        typeof raw.billing_route !== 'string' ||
        raw.billing_route.trim().length === 0 ||
        raw.billing_route !== cell.billing_route
      ) {
        trialBalanceOk = false;
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `trials.${raw.trial_id}.billing_route`,
          message: `Trial '${raw.trial_id}' billing_route '${String(raw.billing_route)}' is missing or disagrees with cell billing_route '${cell.billing_route}'.`,
        });
      }
      if (raw.requested_effort !== cell.requested_effort || raw.wire_effort !== cell.wire_effort) {
        trialBalanceOk = false;
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `trials.${raw.trial_id}.wire_effort`,
          message: `Trial '${raw.trial_id}' effort (requested=${raw.requested_effort}, wire=${raw.wire_effort}) disagrees with cell frozen effort (requested=${cell.requested_effort}, wire=${cell.wire_effort}).`,
        });
      }
      if (raw.budget_snapshot) {
        const b = cell.budget.per_case;
        const s = raw.budget_snapshot;
        if (
          s.max_input_tokens !== b.max_input_tokens ||
          s.max_output_tokens !== b.max_output_tokens ||
          s.max_total_tokens !== b.max_total_tokens ||
          s.max_list_usd !== b.max_list_usd ||
          s.max_charged_usd !== b.max_charged_usd ||
          s.max_wall_s !== b.max_wall_s ||
          s.max_retries !== b.max_retries
        ) {
          trialBalanceOk = false;
          issues.push({
            code: 'HE-ECON2X2-BALANCE-001',
            path: `trials.${raw.trial_id}.budget_snapshot`,
            message: `Trial '${raw.trial_id}' executed with mismatched frozen per-case budget snapshot.`,
          });
        }
      }
    }
  }

  for (const slot of plan.expected_trials) {
    if (!observedByTrialId.has(slot.trial_id)) {
      completenessOk = false;
      issues.push({
        code: 'HE-ECON2X2-COMPLETENESS-001',
        path: `expected_trials.${slot.trial_id}`,
        message: `Missing planned trial '${slot.trial_id}' (cell=${slot.cell_id}, case=${slot.case_id}): dropping failed or incomplete trials violates Intent-to-Treat accounting.`,
      });
    }
  }

  // 4. Deterministic Zero-LLM Grading of every observed trial (in sorted trial_id order)
  const gradedTrials: GradedTrialRecord[] = [];
  const sortedRaw = [...rawTrials].sort((a, b) => a.trial_id.localeCompare(b.trial_id));

  let oracleIntegrityOk = true;
  let reconciliationOk = true;
  let budgetBoundsOk = true;

  for (const raw of sortedRaw) {
    const gymCase = caseById.get(raw.case_id);
    const cell = cellById.get(raw.cell_id);
    if (!gymCase || !cell) continue;
    const graded = gradeTrialDeterministic(raw, gymCase, cell.budget.per_case, {
      allowZeroPricedModel: options.allowZeroPricedModel,
    });
    gradedTrials.push(graded);

    if (graded.oracle_cmd_mismatch) {
      oracleIntegrityOk = false;
      issues.push({
        code: 'HE-ECON2X2-ORACLE-001',
        path: `trials.${raw.trial_id}.oracle.oracle_cmd_executed`,
        message: `Trial '${raw.trial_id}' executed oracle_cmd ${JSON.stringify(raw.oracle.oracle_cmd_executed)}, which does not match pinned case oracle_cmd ${JSON.stringify(gymCase.oracle_cmd)}.`,
      });
    }

    if (!graded.reconciliation_ok) {
      reconciliationOk = false;
      for (const msg of graded.reconciliation_errors) {
        issues.push({ code: 'HE-ECON2X2-RECON-001', path: `trials.${raw.trial_id}`, message: msg });
      }
    }
    if (graded.budget_exceeded) {
      budgetBoundsOk = false;
      for (const msg of graded.budget_violations) {
        issues.push({ code: 'HE-ECON2X2-BUDGET-002', path: `trials.${raw.trial_id}`, message: msg });
      }
    }
  }

  // 5. Per-cell Defect-Only ITT Economics + Separate Clean-Control Restraint Summary
  const seed = plan.bootstrap_seed;
  const draws = Math.max(1000, plan.bootstrap_draws);
  const sortedCells = [...plan.cells].sort((a, b) => a.cell_id.localeCompare(b.cell_id));
  const trialsByCell = new Map<string, GradedTrialRecord[]>();
  for (const c of sortedCells) trialsByCell.set(c.cell_id, []);
  for (const t of gradedTrials) {
    const arr = trialsByCell.get(t.cell_id);
    if (arr) arr.push(t);
  }

  const cellSummaries: CellEconomicsSummary[] = [];
  let exposureGateOk = true;
  const requireExposure = options.requireNonZeroExposure ?? true;

  for (const cell of sortedCells) {
    const cellTrials = trialsByCell.get(cell.cell_id) ?? [];
    const plannedSlots = plan.expected_trials.filter((s) => s.cell_id === cell.cell_id);
    const plannedCount = plannedSlots.length;
    const plannedDefectCount = plannedSlots.filter((s) => caseById.get(s.case_id)?.case_kind === 'defect').length;
    const observedCount = cellTrials.length;
    const missingCount = Math.max(0, plannedCount - observedCount);

    const cellBudgetViolations = auditCellBudgetBounds(cell.cell_id, cellTrials, cell.budget);
    if (cellBudgetViolations.length > 0) {
      budgetBoundsOk = false;
      for (const msg of cellBudgetViolations) {
        issues.push({ code: 'HE-ECON2X2-BUDGET-002', path: `cells.${cell.cell_id}`, message: msg });
      }
    }

    const defectTrialsArr = cellTrials.filter((t) => t.case_kind === 'defect');
    const cleanTrialsArr = cellTrials.filter((t) => t.case_kind === 'clean_control');

    const defectTrials = defectTrialsArr.length;
    const defectSolves = defectTrialsArr.filter((t) => t.verified_solve).length;
    const defectFailedTrials = defectTrials - defectSolves;
    const defectTotalListUsd = defectTrialsArr.reduce((s, t) => s + t.spend.total_list_usd, 0);
    const defectTotalChargedUsd = defectTrialsArr.reduce((s, t) => s + t.spend.total_charged_usd, 0);

    const cleanControlTotal = cleanTrialsArr.length;
    const cleanControlVerifiedRestraint = cleanTrialsArr.filter((t) => t.verified_restraint).length;
    const cleanControlChurnCount = cleanTrialsArr.filter((t) => t.clean_control_churn).length;
    const cleanControlUnverifiedPassivityCount = cleanTrialsArr.filter(
      (t) => t.clean_control_outcome === 'unverified_passivity',
    ).length;
    const cleanControlTotalListUsd = cleanTrialsArr.reduce((s, t) => s + t.spend.total_list_usd, 0);
    const cleanControlTotalChargedUsd = cleanTrialsArr.reduce((s, t) => s + t.spend.total_charged_usd, 0);

    const tamperCount = cellTrials.filter((t) => t.tamper_detected).length;
    const claimMismatchCount = cellTrials.filter((t) => t.agent_claim_mismatch).length;

    const totalListUsd = defectTotalListUsd + cleanControlTotalListUsd;
    const totalChargedUsd = defectTotalChargedUsd + cleanControlTotalChargedUsd;
    const totalTokens = cellTrials.reduce((s, t) => s + t.spend.total_tokens, 0);
    const totalWallS = cellTrials.reduce((s, t) => s + t.wall_s, 0);

    // Group DEFECT trials by case_id, then aggregate by cluster_id for cluster-bootstrap CIs
    const defectByCase = new Map<
      string,
      { cluster: string; solves: number; trials: number; listUsd: number; chargedUsd: number }
    >();
    for (const t of defectTrialsArr) {
      const cur = defectByCase.get(t.case_id) ?? {
        cluster: t.cluster_id,
        solves: 0,
        trials: 0,
        listUsd: 0,
        chargedUsd: 0,
      };
      cur.solves += t.verified_solve ? 1 : 0;
      cur.trials += 1;
      cur.listUsd += t.spend.total_list_usd;
      cur.chargedUsd += t.spend.total_charged_usd;
      defectByCase.set(t.case_id, cur);
    }
    const defectCaseRows = [...defectByCase.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, v]) => v);
    const defectClusterRows = aggregateCellByCluster(defectCaseRows);

    const passRate = plannedDefectCount > 0 ? defectSolves / plannedDefectCount : 0;
    const passRateCi = clusterBootstrapPassRateCi(
      defectCaseRows,
      deterministicSeedFor(seed, `cell-pass:${cell.cell_id}`),
      draws,
    );

    const listCps =
      defectClusterRows.length < 2
        ? {
            ci95: null,
            note: defectSolves === 0 ? 'zero_defect_solves' : 'insufficient_clusters',
          }
        : costPerSolve(
            defectClusterRows.map((r) => ({ usd: r.listUsd, solves: r.solves })),
            { seed: deterministicSeedFor(seed, `cell-cps-list:${cell.cell_id}`), draws },
          );
    const chargedCps =
      defectClusterRows.length < 2
        ? {
            ci95: null,
            note: defectSolves === 0 ? 'zero_defect_solves' : 'insufficient_clusters',
          }
        : costPerSolve(
            defectClusterRows.map((r) => ({ usd: r.chargedUsd, solves: r.solves })),
            { seed: deterministicSeedFor(seed, `cell-cps-charged:${cell.cell_id}`), draws },
          );

    const retries: RetryTaxonomy = {
      test_fail: cellTrials.reduce((s, t) => s + t.retries.test_fail, 0),
      review_rework: cellTrials.reduce((s, t) => s + t.retries.review_rework, 0),
      tool_error: cellTrials.reduce((s, t) => s + t.retries.tool_error, 0),
      timeout_or_budget: cellTrials.reduce((s, t) => s + t.retries.timeout_or_budget, 0),
      total: cellTrials.reduce((s, t) => s + t.retries.total, 0),
    };

    const reviewRounds = cellTrials.reduce((s, t) => s + t.review.review_rounds, 0);
    const findingsOpened = cellTrials.reduce((s, t) => s + t.review.findings_opened, 0);
    const findingsFixed = cellTrials.reduce((s, t) => s + t.review.findings_fixed, 0);
    const reviewTokens = cellTrials.reduce((s, t) => s + t.review.review_tokens, 0);
    const reviewListUsd = cellTrials.reduce((s, t) => s + t.review.review_list_usd, 0);
    const reviewChargedUsd = cellTrials.reduce((s, t) => s + t.review.review_charged_usd, 0);
    const reviewWallS = cellTrials.reduce((s, t) => s + t.review.review_wall_s, 0);

    const toolLoopRate =
      observedCount > 0 ? cellTrials.filter((t) => t.exposure.tool_loop_fired).length / observedCount : 0;
    const hooksConfiguredTrials = cellTrials.filter((t) => t.exposure.hooks_configured);
    const hooksFiredRate =
      hooksConfiguredTrials.length > 0
        ? hooksConfiguredTrials.filter((t) => t.exposure.hooks_fired).length / hooksConfiguredTrials.length
        : null;
    const reviewConfiguredTrials = cellTrials.filter((t) => t.exposure.review_step_configured);
    const reviewFiredRate =
      reviewConfiguredTrials.length > 0
        ? reviewConfiguredTrials.filter((t) => t.exposure.review_step_fired).length / reviewConfiguredTrials.length
        : null;
    const activeMechanismRate =
      observedCount > 0 ? cellTrials.filter((t) => t.active_mechanism_exposed).length / observedCount : 0;

    if (requireExposure && observedCount > 0 && activeMechanismRate <= 0) {
      exposureGateOk = false;
      issues.push({
        code: 'HE-ECON2X2-EXPOSURE-001',
        path: `cells.${cell.cell_id}.exposure`,
        message: `Cell '${cell.cell_id}' active mechanism exposure rate is 0 (active harness mechanism never fired).`,
      });
    }

    cellSummaries.push({
      cell_id: cell.cell_id,
      model_id: cell.model_id,
      provider: cell.provider,
      billing_route: cell.billing_route,
      interface_id: cell.interface_id,
      requested_effort: cell.requested_effort,
      wire_effort: cell.wire_effort,
      planned_trials: plannedCount,
      observed_trials: observedCount,
      missing_trials: missingCount,
      verified_solves: defectSolves,
      failed_trials: defectFailedTrials,
      defect_trials: defectTrials,
      defect_solves: defectSolves,
      defect_clusters: defectClusterRows.length,
      defect_total_list_usd: round6(defectTotalListUsd),
      defect_total_charged_usd: round6(defectTotalChargedUsd),
      clean_control_total: cleanControlTotal,
      clean_control_verified_restraint: cleanControlVerifiedRestraint,
      clean_control_restraint_rate:
        cleanControlTotal > 0 ? round6(cleanControlVerifiedRestraint / cleanControlTotal) : null,
      clean_control_churn_count: cleanControlChurnCount,
      clean_control_unverified_passivity_count: cleanControlUnverifiedPassivityCount,
      clean_control_total_list_usd: round6(cleanControlTotalListUsd),
      clean_control_total_charged_usd: round6(cleanControlTotalChargedUsd),
      tamper_count: tamperCount,
      agent_claim_mismatch_count: claimMismatchCount,
      pass_rate: round6(passRate),
      pass_rate_ci95: roundInterval(passRateCi),
      total_list_usd: round6(totalListUsd),
      total_charged_usd: round6(totalChargedUsd),
      total_tokens: totalTokens,
      total_wall_s: round6(totalWallS),
      itt_cost_per_verified_solve_list_usd:
        defectSolves === 0 ? null : round6(defectTotalListUsd / defectSolves),
      itt_cps_list_is_infinite: defectSolves === 0,
      itt_cps_list_ci95: defectSolves === 0 ? null : roundInterval(listCps.ci95),
      itt_cps_list_ci_note: defectSolves === 0 ? 'zero_defect_solves' : listCps.note,
      itt_cost_per_verified_solve_charged_usd:
        defectSolves === 0 ? null : round6(defectTotalChargedUsd / defectSolves),
      itt_cps_charged_is_infinite: defectSolves === 0,
      itt_cps_charged_ci95: defectSolves === 0 ? null : roundInterval(chargedCps.ci95),
      itt_cps_charged_ci_note: defectSolves === 0 ? 'zero_defect_solves' : chargedCps.note,
      retries,
      mean_retries_per_trial: observedCount > 0 ? round6(retries.total / observedCount) : 0,
      review: {
        total_rounds: reviewRounds,
        findings_opened: findingsOpened,
        findings_fixed: findingsFixed,
        fix_rate: findingsOpened > 0 ? round6(findingsFixed / findingsOpened) : null,
        review_tokens: reviewTokens,
        review_list_usd: round6(reviewListUsd),
        review_charged_usd: round6(reviewChargedUsd),
        review_wall_s: round6(reviewWallS),
        review_share_of_list_usd: totalListUsd > 0 ? round6(reviewListUsd / totalListUsd) : 0,
      },
      exposure: {
        tool_loop_rate: round6(toolLoopRate),
        hooks_fired_rate: hooksFiredRate === null ? null : round6(hooksFiredRate),
        review_fired_rate: reviewFiredRate === null ? null : round6(reviewFiredRate),
        active_mechanism_rate: round6(activeMechanismRate),
      },
      budget_caps: {
        max_cell_list_usd: cell.budget.max_cell_list_usd,
        max_cell_charged_usd: cell.budget.max_cell_charged_usd,
        within_cell_list_cap: totalListUsd <= cell.budget.max_cell_list_usd + 1e-9,
        within_cell_charged_cap: totalChargedUsd <= cell.budget.max_cell_charged_usd + 1e-9,
      },
    });
  }

  // 6. Paired 2x2 Contrasts (strictly matched DEFECT cases for ITT CPS & pass rate, plus separate clean_control restraint)
  const factorialBalanceOk = planCheck.ok && trialBalanceOk;
  const contrasts: PairedContrastSummary[] = [];
  let interaction: InteractionSummary | null = null;

  const perDefectCaseStats = (cellId: string) => {
    const map = new Map<
      string,
      { cluster: string; passRate: number; solves: number; listUsd: number; chargedUsd: number; retries: number }
    >();
    const list = (trialsByCell.get(cellId) ?? []).filter((t) => t.case_kind === 'defect');
    const grouped = new Map<string, GradedTrialRecord[]>();
    for (const t of list) {
      const arr = grouped.get(t.case_id) ?? [];
      arr.push(t);
      grouped.set(t.case_id, arr);
    }
    for (const [caseId, arr] of grouped) {
      const solves = arr.filter((t) => t.verified_solve).length;
      map.set(caseId, {
        cluster: arr[0]!.cluster_id,
        passRate: solves / arr.length,
        solves,
        listUsd: arr.reduce((s, t) => s + t.spend.total_list_usd, 0),
        chargedUsd: arr.reduce((s, t) => s + t.spend.total_charged_usd, 0),
        retries: arr.reduce((s, t) => s + t.retries.total, 0) / arr.length,
      });
    }
    return map;
  };

  const perCleanControlStats = (cellId: string) => {
    const map = new Map<string, { restraintRate: number }>();
    const list = (trialsByCell.get(cellId) ?? []).filter((t) => t.case_kind === 'clean_control');
    const grouped = new Map<string, GradedTrialRecord[]>();
    for (const t of list) {
      const arr = grouped.get(t.case_id) ?? [];
      arr.push(t);
      grouped.set(t.case_id, arr);
    }
    for (const [caseId, arr] of grouped) {
      const ok = arr.filter((t) => t.verified_restraint).length;
      map.set(caseId, { restraintRate: ok / arr.length });
    }
    return map;
  };

  const buildContrast = (
    contrastId: string,
    kind: 'interface_within_model' | 'model_within_interface',
    fixedFactor: string,
    cellAId: string,
    cellBId: string,
  ): PairedContrastSummary | null => {
    const aMap = perDefectCaseStats(cellAId);
    const bMap = perDefectCaseStats(cellBId);
    const matchedCases = [...aMap.keys()].filter((k) => bMap.has(k)).sort();
    if (matchedCases.length === 0) return null;

    const passPairs: PairedItem[] = matchedCases.map((id) => ({
      id,
      cluster: aMap.get(id)!.cluster,
      a: aMap.get(id)!.passRate,
      b: bMap.get(id)!.passRate,
    }));
    const listPairs: PairedItem[] = matchedCases.map((id) => ({
      id,
      cluster: aMap.get(id)!.cluster,
      a: aMap.get(id)!.listUsd,
      b: bMap.get(id)!.listUsd,
    }));
    const chargedPairs: PairedItem[] = matchedCases.map((id) => ({
      id,
      cluster: aMap.get(id)!.cluster,
      a: aMap.get(id)!.chargedUsd,
      b: bMap.get(id)!.chargedUsd,
    }));
    const retryPairs: PairedItem[] = matchedCases.map((id) => ({
      id,
      cluster: aMap.get(id)!.cluster,
      a: aMap.get(id)!.retries,
      b: bMap.get(id)!.retries,
    }));

    const passStats = clusteredPairedDelta(passPairs, {
      seed: deterministicSeedFor(seed, `pass:${contrastId}`),
      draws,
    });
    const listStats = clusteredPairedDelta(listPairs, {
      seed: deterministicSeedFor(seed, `list:${contrastId}`),
      draws,
    });
    const chargedStats = clusteredPairedDelta(chargedPairs, {
      seed: deterministicSeedFor(seed, `charged:${contrastId}`),
      draws,
    });
    const retryStats = clusteredPairedDelta(retryPairs, {
      seed: deterministicSeedFor(seed, `retries:${contrastId}`),
      draws,
    });

    // Aggregate matched defect cases by cluster_id BEFORE resampling ITT CPS ratios & delta
    const listClusterPairs = aggregatePairedByCluster(
      matchedCases.map((id) => ({
        cluster: aMap.get(id)!.cluster,
        usd_a: aMap.get(id)!.listUsd,
        solves_a: aMap.get(id)!.solves,
        usd_b: bMap.get(id)!.listUsd,
        solves_b: bMap.get(id)!.solves,
      })),
    );
    const chargedClusterPairs = aggregatePairedByCluster(
      matchedCases.map((id) => ({
        cluster: aMap.get(id)!.cluster,
        usd_a: aMap.get(id)!.chargedUsd,
        solves_a: aMap.get(id)!.solves,
        usd_b: bMap.get(id)!.chargedUsd,
        solves_b: bMap.get(id)!.solves,
      })),
    );

    const listRatioRaw = pairedCostRatio(listClusterPairs, {
      seed: deterministicSeedFor(seed, `cps-ratio-list:${contrastId}`),
      draws,
    });
    const chargedRatioRaw = pairedCostRatio(chargedClusterPairs, {
      seed: deterministicSeedFor(seed, `cps-ratio-charged:${contrastId}`),
      draws,
    });
    const cpsListDelta = pairedIttCpsDelta(
      listClusterPairs,
      deterministicSeedFor(seed, `cps-delta-list:${contrastId}`),
      draws,
    );

    const listRatioNote =
      listClusterPairs.length < 2 && listRatioRaw.ratio !== null
        ? 'insufficient_clusters'
        : listRatioRaw.note;
    const chargedRatioNote =
      chargedClusterPairs.length < 2 && chargedRatioRaw.ratio !== null
        ? 'insufficient_clusters'
        : chargedRatioRaw.note;

    const cleanA = perCleanControlStats(cellAId);
    const cleanB = perCleanControlStats(cellBId);
    const matchedClean = [...cleanA.keys()].filter((k) => cleanB.has(k)).sort();
    const cleanRateA =
      matchedClean.length > 0
        ? matchedClean.reduce((s, id) => s + cleanA.get(id)!.restraintRate, 0) / matchedClean.length
        : null;
    const cleanRateB =
      matchedClean.length > 0
        ? matchedClean.reduce((s, id) => s + cleanB.get(id)!.restraintRate, 0) / matchedClean.length
        : null;

    return {
      contrast_id: contrastId,
      kind,
      fixed_factor: fixedFactor,
      cell_a: cellAId,
      cell_b: cellBId,
      n_matched_cases: matchedCases.length,
      n_clusters: passStats.n_clusters,
      pass_rate_a: round6(passStats.mean_a),
      pass_rate_b: round6(passStats.mean_b),
      pass_rate_delta_b_minus_a: round6(passStats.delta),
      pass_rate_delta_ci95: roundInterval(passStats.ci95),
      pass_rate_p_two_sided: round6(passStats.p_two_sided),
      list_usd_per_case_delta_b_minus_a: round6(listStats.delta),
      list_usd_per_case_delta_ci95: roundInterval(listStats.ci95),
      charged_usd_per_case_delta_b_minus_a: round6(chargedStats.delta),
      charged_usd_per_case_delta_ci95: roundInterval(chargedStats.ci95),
      itt_cps_list_ratio_b_over_a: listRatioRaw.ratio === null ? null : round6(listRatioRaw.ratio),
      itt_cps_list_ratio_ci95: listClusterPairs.length < 2 ? null : roundInterval(listRatioRaw.ci95),
      itt_cps_list_ratio_ci_note: listRatioNote,
      itt_cps_charged_ratio_b_over_a: chargedRatioRaw.ratio === null ? null : round6(chargedRatioRaw.ratio),
      itt_cps_charged_ratio_ci95: chargedClusterPairs.length < 2 ? null : roundInterval(chargedRatioRaw.ci95),
      itt_cps_charged_ratio_ci_note: chargedRatioNote,
      itt_cps_list_delta_b_minus_a: cpsListDelta.delta === null ? null : round6(cpsListDelta.delta),
      itt_cps_list_delta_ci95: roundInterval(cpsListDelta.ci95),
      itt_cps_list_delta_ci_note: cpsListDelta.note,
      retries_per_case_delta_b_minus_a: round6(retryStats.delta),
      retries_per_case_delta_ci95: roundInterval(retryStats.ci95),
      clean_control_matched_cases: matchedClean.length,
      clean_control_restraint_rate_a: cleanRateA === null ? null : round6(cleanRateA),
      clean_control_restraint_rate_b: cleanRateB === null ? null : round6(cleanRateB),
      clean_control_restraint_delta_b_minus_a:
        cleanRateA === null || cleanRateB === null ? null : round6(cleanRateB - cleanRateA),
    };
  };

  if (plan.models.length === 2 && plan.interfaces.length === 2) {
    const [m1, m2] = plan.models;
    const [i1, i2] = plan.interfaces;
    const findCell = (m: string, i: string) => plan.cells.find((c) => c.model_id === m && c.interface_id === i);
    const c11 = findCell(m1, i1);
    const c12 = findCell(m1, i2);
    const c21 = findCell(m2, i1);
    const c22 = findCell(m2, i2);

    if (c11 && c12) {
      const r = buildContrast(`${i2}_vs_${i1}_on_${m1}`, 'interface_within_model', m1, c11.cell_id, c12.cell_id);
      if (r) contrasts.push(r);
    }
    if (c21 && c22) {
      const r = buildContrast(`${i2}_vs_${i1}_on_${m2}`, 'interface_within_model', m2, c21.cell_id, c22.cell_id);
      if (r) contrasts.push(r);
    }
    if (c11 && c21) {
      const r = buildContrast(`${m2}_vs_${m1}_on_${i1}`, 'model_within_interface', i1, c11.cell_id, c21.cell_id);
      if (r) contrasts.push(r);
    }
    if (c12 && c22) {
      const r = buildContrast(`${m2}_vs_${m1}_on_${i2}`, 'model_within_interface', i2, c12.cell_id, c22.cell_id);
      if (r) contrasts.push(r);
    }

    if (c11 && c12 && c21 && c22) {
      const m11 = perDefectCaseStats(c11.cell_id);
      const m12 = perDefectCaseStats(c12.cell_id);
      const m21 = perDefectCaseStats(c21.cell_id);
      const m22 = perDefectCaseStats(c22.cell_id);
      const common = [...m11.keys()].filter((k) => m12.has(k) && m21.has(k) && m22.has(k)).sort();
      if (common.length > 0) {
        const passDidPairs: PairedItem[] = common.map((id) => ({
          id,
          cluster: m11.get(id)!.cluster,
          a: m12.get(id)!.passRate - m11.get(id)!.passRate,
          b: m22.get(id)!.passRate - m21.get(id)!.passRate,
        }));
        const listDidPairs: PairedItem[] = common.map((id) => ({
          id,
          cluster: m11.get(id)!.cluster,
          a: m12.get(id)!.listUsd - m11.get(id)!.listUsd,
          b: m22.get(id)!.listUsd - m21.get(id)!.listUsd,
        }));
        const passDid = clusteredPairedDelta(passDidPairs, {
          seed: deterministicSeedFor(seed, 'interaction-pass-did'),
          draws,
        });
        const listDid = clusteredPairedDelta(listDidPairs, {
          seed: deterministicSeedFor(seed, 'interaction-list-did'),
          draws,
        });
        interaction = {
          description: `(${m2}: ${i2} - ${i1}) - (${m1}: ${i2} - ${i1})`,
          n_matched_cases: common.length,
          n_clusters: passDid.n_clusters,
          pass_rate_did: round6(passDid.delta),
          pass_rate_did_ci95: roundInterval(passDid.ci95),
          list_usd_per_case_did: round6(listDid.delta),
          list_usd_per_case_did_ci95: roundInterval(listDid.ci95),
        };
      }
    }
  }

  const overallValid =
    headroomPreflightOk &&
    factorialBalanceOk &&
    completenessOk &&
    oracleIntegrityOk &&
    reconciliationOk &&
    budgetBoundsOk &&
    exposureGateOk &&
    issues.length === 0;

  const body: EconomicsReportBody = {
    schema_version: SCHEMA_VERSION_ECONOMICS_REPORT,
    plan_id: plan.plan_id,
    manifest_id: manifest.manifest_id,
    paid_runs_held: PAID_RUNS_HELD,
    external_api_spend_usd: options.externalApiSpendUsd ?? 0,
    bootstrap_seed: seed,
    bootstrap_draws: draws,
    gates: {
      headroom_preflight_ok: headroomPreflightOk,
      factorial_balance_ok: factorialBalanceOk,
      completeness_ok: completenessOk,
      oracle_integrity_ok: oracleIntegrityOk,
      reconciliation_ok: reconciliationOk,
      budget_bounds_ok: budgetBoundsOk,
      exposure_gate_ok: exposureGateOk,
      overall_valid: overallValid,
    },
    issues,
    cells: cellSummaries,
    contrasts,
    interaction,
    trials: gradedTrials,
  };

  const reportSha256 = createHash('sha256').update(canonicalJson(body)).digest('hex');
  return {
    body,
    report_sha256: reportSha256,
  };
}
