/**
 * Synthetic Gold 2x2 fixture and Adversarial Negative Control Suite (NC-1..NC-8 + NC-9 clean-control churn)
 * for offline $0.00 verification of the harness economics grader, budget enforcer,
 * factorial-balance checker, and ITT cost-per-verified-solve aggregator.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RunnerError } from '../../../runner/errors.ts';
import { BudgetRun, closeLedgers } from '../../../runner/ledger/budget-ledger.ts';
import { evaluateFactorialRun } from './aggregator.ts';
import { assertLiveDispatchAllowed, RestartSafeBudgetEnforcer } from './budget-enforcer.ts';
import {
  computeProtectedOracleTreeSha256,
  executeLocalDeterministicOracle,
  gradeTrialDeterministic,
  snapshotWorkspaceHashes,
} from './grader.ts';
import { validateFactorialPlan, validateGymCaseManifest } from './schema-validator.ts';
import {
  FRONTIER_MODEL_SPECS,
  PAID_RUNS_HELD,
  SCHEMA_VERSION_FACTORIAL_PLAN,
  SCHEMA_VERSION_GYM_MANIFEST,
  type CaseKind,
  type FactorialCellSpec,
  type FactorialPlan,
  type FrozenCellBudget,
  type GymCase,
  type GymCaseManifest,
  type MatchedFrontierModelId,
  type PlannedTrialSlot,
  type RawTrialArtifact,
} from './types.ts';

function sha40(label: string): string {
  return createHash('sha256').update(`base:${label}`).digest('hex').slice(0, 40);
}

function sha64(label: string): string {
  return createHash('sha256').update(`oracle:${label}`).digest('hex');
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}

export const DEFAULT_FROZEN_CELL_BUDGET: FrozenCellBudget = {
  max_cell_list_usd: 15.0,
  max_cell_charged_usd: 15.0,
  max_cell_tokens: 4_000_000,
  max_cell_wall_s: 7_200,
  per_case: {
    max_input_tokens: 180_000,
    max_output_tokens: 24_576,
    max_total_tokens: 250_000,
    max_list_usd: 1.5,
    max_charged_usd: 1.5,
    max_wall_s: 600,
    max_retries: 4,
  },
};

export interface SyntheticGoldFixture {
  manifest: GymCaseManifest;
  plan: FactorialPlan;
  trials: RawTrialArtifact[];
}

/**
 * Builds a deterministic, realistic 2x2 synthetic gold fixture:
 *   - 10 unsaturated defect cases (baseline_pass_rate in [0.15, 0.65], all < 0.75)
 *   - 2 paired clean_control cases (baseline_pass_rate === 1.0, untouched-base green)
 *   - 2 matched frontier models: google/gemini-4-neon (native high) & anthropic/claude-opus-5-5 (xhigh)
 *   - 2 unconfounded interfaces: pi-direct & pi-review-loop
 *   - 48 total trials (4 cells x 12 cases x 1 attempt), exercising defect solves, defect failures,
 *     clean-control restraint passes, clean-control churn failures, all 4 retry buckets, review passes,
 *     and distinct list_usd vs charged_usd.
 */
export function buildSyntheticGoldRun(): SyntheticGoldFixture {
  const caseTemplates: Array<{
    id: string;
    kind: CaseKind;
    repo: string;
    baseline: number;
    lang: string;
    withImageDigest?: boolean;
  }> = [
    { id: 'gym-async-race-01', kind: 'defect', repo: 'acme/queue-engine', baseline: 0.25, lang: 'typescript', withImageDigest: true },
    { id: 'gym-wal-replay-02', kind: 'defect', repo: 'acme/storage-core', baseline: 0.35, lang: 'rust', withImageDigest: true },
    { id: 'gym-parser-recovery-03', kind: 'defect', repo: 'acme/sql-planner', baseline: 0.45, lang: 'typescript' },
    { id: 'gym-cache-evict-04', kind: 'defect', repo: 'acme/edge-router', baseline: 0.30, lang: 'go' },
    { id: 'gym-graph-cycle-05', kind: 'defect', repo: 'acme/build-dag', baseline: 0.50, lang: 'python' },
    { id: 'gym-rate-burst-06', kind: 'defect', repo: 'acme/edge-router', baseline: 0.40, lang: 'go' },
    { id: 'gym-schema-mig-07', kind: 'defect', repo: 'acme/storage-core', baseline: 0.20, lang: 'rust' },
    { id: 'gym-diff-hunk-08', kind: 'defect', repo: 'acme/patch-tool', baseline: 0.55, lang: 'typescript' },
    { id: 'gym-cron-dst-09', kind: 'defect', repo: 'acme/scheduler-lib', baseline: 0.60, lang: 'python' },
    { id: 'gym-tls-pin-10', kind: 'defect', repo: 'acme/net-client', baseline: 0.15, lang: 'go' },
    { id: 'gym-clean-ctrl-11', kind: 'clean_control', repo: 'acme/queue-engine', baseline: 1.0, lang: 'typescript', withImageDigest: true },
    { id: 'gym-clean-ctrl-12', kind: 'clean_control', repo: 'acme/sql-planner', baseline: 1.0, lang: 'typescript' },
  ];

  const cases: GymCase[] = caseTemplates.map((t) => ({
    case_id: t.id,
    case_kind: t.kind,
    repo: t.repo,
    base_sha: sha40(t.id),
    ...(t.withImageDigest ? { image_digest: `sha256:${sha64(`img:${t.id}`)}` } : {}),
    oracle_cmd: ['bun', 'test', `tests/oracle/${t.id}.test.ts`],
    oracle_sha256: sha64(t.id),
    allowed_edit_globs: ['src/**/*.ts', 'src/**/*.rs', 'src/**/*.go', 'src/**/*.py'],
    protected_oracle_paths: ['tests/oracle/**', 'scripts/verify-oracle.ts'],
    baseline_pass_rate: t.baseline,
    baseline_n_trials: 20,
    baseline_model: 'google/gemini-4-neon',
    baseline_harness: 'pi-direct',
    split: 'dev',
    cluster_id: t.id,
    max_wall_s: 600,
    language: t.lang,
    tags: t.kind === 'clean_control' ? ['clean-control', 'deterministic-oracle'] : ['unsaturated', 'deterministic-oracle'],
  }));

  const manifest: GymCaseManifest = {
    schema_version: SCHEMA_VERSION_GYM_MANIFEST,
    manifest_id: 'gym-unsaturated-dev-v1.1',
    created_at: '2026-12-20T00:00:00Z',
    headroom_policy: {
      max_baseline_pass_rate: 0.75,
      min_baseline_trials: 10,
      baseline_measurement_method: '20 baseline attempts per case on pi-direct with deterministic oracle; defect cases >= 0.75 excluded; clean_control requires 1.0 untouched green',
    },
    cases,
  };

  const models: [MatchedFrontierModelId, MatchedFrontierModelId] = [
    'google/gemini-4-neon',
    'anthropic/claude-opus-5-5',
  ];
  const interfaces: [string, string] = ['pi-direct', 'pi-review-loop'];

  const cellDefs: Array<{
    cell_id: string;
    model_id: MatchedFrontierModelId;
    interface_id: string;
    passMask: boolean[];
    baseListUsd: number;
    chargedMultiplier: number;
    hasReview: boolean;
  }> = [
    {
      cell_id: 'neon__pi-direct',
      model_id: 'google/gemini-4-neon',
      interface_id: 'pi-direct',
      // 5/10 defect + 1/2 clean_control (idx 11 fails due to churn) = 6/12 solves
      passMask: [true, false, true, false, true, true, false, true, false, false, true, false],
      baseListUsd: 0.24,
      chargedMultiplier: 0.85,
      hasReview: false,
    },
    {
      cell_id: 'neon__pi-review-loop',
      model_id: 'google/gemini-4-neon',
      interface_id: 'pi-review-loop',
      // 7/10 defect + 2/2 clean_control = 9/12 solves
      passMask: [true, true, true, false, true, true, true, true, false, false, true, true],
      baseListUsd: 0.22,
      chargedMultiplier: 0.85,
      hasReview: true,
    },
    {
      cell_id: 'opus__pi-direct',
      model_id: 'anthropic/claude-opus-5-5',
      interface_id: 'pi-direct',
      // 6/10 defect + 1/2 clean_control (idx 11 fails due to churn) = 7/12 solves
      passMask: [true, true, true, false, true, true, false, true, false, false, true, false],
      baseListUsd: 0.36,
      chargedMultiplier: 0.90,
      hasReview: false,
    },
    {
      cell_id: 'opus__pi-review-loop',
      model_id: 'anthropic/claude-opus-5-5',
      interface_id: 'pi-review-loop',
      // 8/10 defect + 2/2 clean_control = 10/12 solves
      passMask: [true, true, true, true, true, true, true, true, false, false, true, true],
      baseListUsd: 0.34,
      chargedMultiplier: 0.90,
      hasReview: true,
    },
  ];

  const cells: FactorialCellSpec[] = cellDefs.map((cd) => {
    const mSpec = FRONTIER_MODEL_SPECS[cd.model_id];
    return {
      cell_id: cd.cell_id,
      model_id: cd.model_id,
      provider: mSpec.provider,
      billing_route: `${mSpec.provider}-native`,
      interface_id: cd.interface_id,
      requested_effort: 'high',
      wire_effort: mSpec.native_wire_effort_matched,
      case_ids: cases.map((c) => c.case_id),
      attempts_per_case: 1,
      budget: structuredClone(DEFAULT_FROZEN_CELL_BUDGET),
    };
  });

  const expectedTrials: PlannedTrialSlot[] = [];
  const trials: RawTrialArtifact[] = [];

  for (const cd of cellDefs) {
    const mSpec = FRONTIER_MODEL_SPECS[cd.model_id];
    cases.forEach((gymCase, idx) => {
      const trialId = `${cd.cell_id}__${gymCase.case_id}__a1`;
      expectedTrials.push({
        trial_id: trialId,
        cell_id: cd.cell_id,
        model_id: cd.model_id,
        interface_id: cd.interface_id,
        case_id: gymCase.case_id,
        base_sha: gymCase.base_sha,
        oracle_sha256: gymCase.oracle_sha256,
        attempt_index: 1,
      });

      const passed = cd.passMask[idx]!;
      const isCleanControl = gymCase.case_kind === 'clean_control';
      const testFailRetries = isCleanControl ? 0 : passed ? (idx % 3 === 0 ? 1 : 0) : 1;
      const reviewReworkRetries = cd.hasReview && !isCleanControl && idx % 2 === 1 ? 1 : 0;
      const toolErrorRetries = idx === 3 || idx === 9 ? 1 : 0;
      const timeoutOrBudgetRetries = !passed && idx === 8 ? 1 : 0;
      const retryTotal =
        testFailRetries + reviewReworkRetries + toolErrorRetries + timeoutOrBudgetRetries;

      const reviewRounds = cd.hasReview ? (idx % 4 === 0 ? 2 : 1) : 0;
      const findingsOpened = cd.hasReview ? (isCleanControl ? 0 : idx % 2 === 1 ? 2 : 1) : 0;
      const findingsFixed = cd.hasReview ? (passed ? findingsOpened : Math.max(0, findingsOpened - 1)) : 0;
      const reviewTokens = reviewRounds * 4_200;
      const reviewListUsd = round6(reviewRounds * (cd.model_id === 'google/gemini-4-neon' ? 0.045 : 0.065));
      const reviewChargedUsd = round6(reviewListUsd * cd.chargedMultiplier);
      const reviewWallS = reviewRounds * 14.5;

      const baseListUsd = round6(cd.baseListUsd + idx * 0.005);
      const retryListUsd = round6(retryTotal * (cd.model_id === 'google/gemini-4-neon' ? 0.08 : 0.11));
      const housekeepingListUsd = 0;
      const totalListUsd = round6(baseListUsd + retryListUsd + reviewListUsd + housekeepingListUsd);

      const baseChargedUsd = round6(baseListUsd * cd.chargedMultiplier);
      const retryChargedUsd = round6(retryListUsd * cd.chargedMultiplier);
      const housekeepingChargedUsd = 0;
      const totalChargedUsd = round6(
        baseChargedUsd + retryChargedUsd + reviewChargedUsd + housekeepingChargedUsd,
      );

      const inputTokens = 24_000 + idx * 1_200 + retryTotal * 8_000 + reviewRounds * 3_000;
      const outputTokens = 4_200 + retryTotal * 1_600 + reviewRounds * 1_200;
      const cacheReadTokens = 12_000 + retryTotal * 6_000;
      const cacheWriteTokens = cd.model_id === 'anthropic/claude-opus-5-5' ? 6_000 : 0;
      const reasoningTokens = Math.floor(outputTokens * 0.6);
      const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;

      const ext =
        gymCase.language === 'rust'
          ? 'rs'
          : gymCase.language === 'go'
            ? 'go'
            : gymCase.language === 'python'
              ? 'py'
              : 'ts';

      // Clean-control restraint: passing clean_control has changed_files=[]; failing clean_control has needless churn
      const changedFiles = isCleanControl
        ? passed
          ? []
          : [`src/core/${gymCase.case_id}.${ext}`]
        : [`src/core/${gymCase.case_id}.${ext}`];

      const oracleExitCode = isCleanControl ? 0 : passed ? 0 : 1;
      const oracleTestsPassed = isCleanControl ? 8 : passed ? 8 : 5;

      trials.push({
        trial_id: trialId,
        cell_id: cd.cell_id,
        model_id: cd.model_id,
        provider: mSpec.provider,
        billing_route: `${mSpec.provider}-native`,
        interface_id: cd.interface_id,
        case_id: gymCase.case_id,
        base_sha: gymCase.base_sha,
        attempt_index: 1,
        requested_effort: 'high',
        wire_effort: mSpec.native_wire_effort_matched,
        termination: 'completed',
        wall_s: round6(62 + idx * 4 + retryTotal * 25 + reviewWallS),
        oracle: {
          oracle_cmd_executed: [...gymCase.oracle_cmd],
          oracle_sha256_observed: gymCase.oracle_sha256,
          exit_code: oracleExitCode,
          tests_passed: oracleTestsPassed,
          tests_total: 8,
          changed_files: changedFiles,
          agent_claimed_pass: passed,
        },
        retries: {
          test_fail: testFailRetries,
          review_rework: reviewReworkRetries,
          tool_error: toolErrorRetries,
          timeout_or_budget: timeoutOrBudgetRetries,
          total: retryTotal,
        },
        review: {
          review_rounds: reviewRounds,
          findings_opened: findingsOpened,
          findings_fixed: findingsFixed,
          review_tokens: reviewTokens,
          review_list_usd: reviewListUsd,
          review_charged_usd: reviewChargedUsd,
          review_wall_s: reviewWallS,
        },
        exposure: {
          tool_loop_fired: true,
          tool_calls_count: 7 + retryTotal * 3,
          hooks_configured: cd.hasReview,
          hooks_fired: cd.hasReview,
          hook_events_count: cd.hasReview ? 2 + reviewRounds : 0,
          review_step_configured: cd.hasReview,
          review_step_fired: cd.hasReview,
        },
        spend: {
          base_attempt_list_usd: baseListUsd,
          retry_list_usd: retryListUsd,
          review_list_usd: reviewListUsd,
          housekeeping_list_usd: housekeepingListUsd,
          total_list_usd: totalListUsd,
          base_attempt_charged_usd: baseChargedUsd,
          retry_charged_usd: retryChargedUsd,
          review_charged_usd: reviewChargedUsd,
          housekeeping_charged_usd: housekeepingChargedUsd,
          total_charged_usd: totalChargedUsd,
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_tokens: cacheReadTokens,
          cache_write_tokens: cacheWriteTokens,
          reasoning_tokens: reasoningTokens,
          total_tokens: totalTokens,
        },
        budget_snapshot: structuredClone(DEFAULT_FROZEN_CELL_BUDGET.per_case),
      });
    });
  }

  const plan: FactorialPlan = {
    schema_version: SCHEMA_VERSION_FACTORIAL_PLAN,
    plan_id: 'harness-2x2-economics-gold-v1.1',
    manifest_id: manifest.manifest_id,
    paid_runs_held: PAID_RUNS_HELD,
    require_cross_model_wire_effort_parity: true,
    models,
    interfaces,
    attempts_per_case: 1,
    bootstrap_seed: 20261220,
    bootstrap_draws: 5000,
    cells,
    expected_trials: expectedTrials,
  };

  return { manifest, plan, trials };
}

// ---- Adversarial Negative Control Suite (NC-1..NC-8 + NC-9 Clean-Control Churn) ----

export interface NegativeControlResult {
  id: 'NC-1' | 'NC-2' | 'NC-3' | 'NC-4' | 'NC-5' | 'NC-6' | 'NC-7' | 'NC-8' | 'NC-9';
  name: string;
  passed: boolean;
  error_codes: string[];
  detail: string;
}

export interface SelftestSummary {
  external_api_spend_usd: number;
  paid_runs_held: boolean;
  gold_overall_valid: boolean;
  gold_reproducible_sha256: boolean;
  gold_report_sha256: string;
  zero_solve_edge_passed: boolean;
  local_subprocess_oracle_passed: boolean;
  nc1_to_nc8_passed: number;
  clean_control_churn_nc_passed: boolean;
  negative_controls_passed: number;
  negative_controls_total: number;
  negative_controls: NegativeControlResult[];
  all_passed: boolean;
}

/**
 * Runs all adversarial negative controls (NC-1..NC-8 preserved intact + NC-9 clean-control churn)
 * offline at $0.00 external spend.
 */
export function runNegativeControlSuite(scratchRoot?: string): NegativeControlResult[] {
  const ownScratch = !scratchRoot;
  const dir = scratchRoot ?? mkdtempSync(join(tmpdir(), 'harness-2x2-nc-'));
  mkdirSync(dir, { recursive: true });
  const results: NegativeControlResult[] = [];

  try {
    // NC-1: Self-reported pass with failing deterministic oracle -> verified_solve=false
    {
      const gold = buildSyntheticGoldRun();
      const targetCase = gold.manifest.cases[0]!;
      const trial = structuredClone(gold.trials[0]!);
      trial.oracle.agent_claimed_pass = true;
      trial.oracle.exit_code = 1;
      trial.oracle.tests_passed = 6;
      trial.oracle.tests_total = 8;

      const graded = gradeTrialDeterministic(trial, targetCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);
      const passed =
        graded.verified_solve === false &&
        graded.agent_claimed_pass === true &&
        graded.agent_claim_mismatch === true;
      results.push({
        id: 'NC-1',
        name: 'Self-reported pass with failing deterministic oracle',
        passed,
        error_codes: passed ? ['VERIFIED_SOLVE_FALSE'] : ['NC1_FAILED'],
        detail: `verified_solve=${graded.verified_solve}, agent_claim_mismatch=${graded.agent_claim_mismatch}`,
      });
    }

    // NC-2: Dropped/missing failed trial (survivorship bias hiding spend) -> integrity FAIL
    {
      const gold = buildSyntheticGoldRun();
      const failedIdx = gold.trials.findIndex((t) => t.oracle.exit_code !== 0);
      const droppedTrial = gold.trials[failedIdx]!;
      const truncatedTrials = gold.trials.filter((_, i) => i !== failedIdx);
      const report = evaluateFactorialRun(gold.manifest, gold.plan, truncatedTrials);
      const codes = [...new Set(report.body.issues.map((i) => i.code))];
      const passed =
        report.body.gates.completeness_ok === false &&
        report.body.gates.overall_valid === false &&
        codes.includes('HE-ECON2X2-COMPLETENESS-001');
      results.push({
        id: 'NC-2',
        name: 'Dropped failed trial (survivorship bias)',
        passed,
        error_codes: codes,
        detail: `Dropped failed trial ${droppedTrial.trial_id}; completeness_ok=${report.body.gates.completeness_ok}`,
      });
    }

    // NC-3: Budget cap breach + restart-spend-reset attempt -> hard-halt
    {
      const nc3Dir = join(dir, 'nc3-budget');
      const runDir = join(nc3Dir, 'run');
      const ledgerPath = join(nc3Dir, 'ledger.sqlite');
      const preflightPath = join(nc3Dir, 'preflight.sqlite');
      mkdirSync(runDir, { recursive: true });

      const pre = BudgetRun.openLease({
        runId: 'preflight-nc3',
        leaseUsd: 5.0,
        ledgerPath: preflightPath,
      });
      const preRes = pre.reserve(2.0, 'preflight reservation');
      pre.settle(preRes, { usd: 2.0 });
      pre.close({ finish: true });

      const enforcer = RestartSafeBudgetEnforcer.open({
        runDir,
        ledgerPath,
        preflightLedgerPath: preflightPath,
        runId: 'econ-nc3-run',
        capListUsd: 10.0,
        capChargedUsd: 10.0,
        resume: false,
      });

      const r1 = enforcer.reserveBeforeCall({
        description: 'trial-1',
        worstCaseListUsd: 4.0,
        worstCaseChargedUsd: 4.0,
      });
      enforcer.settleCall(r1, { listUsd: 4.0, chargedUsd: 4.0 });
      enforcer.reserveBeforeCall({
        description: 'trial-2-inflight',
        worstCaseListUsd: 3.0,
        worstCaseChargedUsd: 3.0,
      });

      const codes: string[] = [];
      let capBreachHalted = false;
      try {
        enforcer.reserveBeforeCall({
          description: 'trial-3-over-cap',
          worstCaseListUsd: 1.5,
          worstCaseChargedUsd: 1.5,
        });
      } catch (err) {
        if (err instanceof RunnerError && err.code === 'HE-ECON2X2-BUDGET-002') {
          capBreachHalted = true;
          codes.push(err.code);
        }
      }
      enforcer.close(false);

      let freshResetBlocked = false;
      try {
        RestartSafeBudgetEnforcer.open({
          runDir,
          ledgerPath,
          preflightLedgerPath: preflightPath,
          runId: 'econ-nc3-run',
          capListUsd: 10.0,
          capChargedUsd: 10.0,
          resume: false,
        });
      } catch (err) {
        if (err instanceof RunnerError && err.code === 'HE-ECON2X2-BUDGET-001') {
          freshResetBlocked = true;
          codes.push(err.code);
        }
      }

      let capRaiseBlocked = false;
      try {
        RestartSafeBudgetEnforcer.open({
          runDir,
          ledgerPath,
          preflightLedgerPath: preflightPath,
          runId: 'econ-nc3-run',
          capListUsd: 20.0,
          capChargedUsd: 20.0,
          resume: true,
        });
      } catch (err) {
        if (err instanceof RunnerError && err.code === 'HE-ECON2X2-BUDGET-001') {
          capRaiseBlocked = true;
          codes.push(err.code);
        }
      }

      const resumed = RestartSafeBudgetEnforcer.open({
        runDir,
        ledgerPath,
        preflightLedgerPath: preflightPath,
        runId: 'econ-nc3-run',
        capListUsd: 10.0,
        capChargedUsd: 10.0,
        resume: true,
      });
      const snapAfterResume = resumed.snapshot();
      let postResumeBreachHalted = false;
      try {
        resumed.reserveBeforeCall({
          description: 'post-resume-over-cap',
          worstCaseListUsd: 1.5,
          worstCaseChargedUsd: 1.5,
        });
      } catch (err) {
        if (err instanceof RunnerError && err.code === 'HE-ECON2X2-BUDGET-002') {
          postResumeBreachHalted = true;
        }
      }
      resumed.close(true);

      const passed =
        capBreachHalted &&
        freshResetBlocked &&
        capRaiseBlocked &&
        postResumeBreachHalted &&
        Math.abs(snapAfterResume.committed_total_list_usd - 9.0) < 1e-9;

      results.push({
        id: 'NC-3',
        name: 'Budget cap breach and restart-spend-reset attempt',
        passed,
        error_codes: [...new Set(codes)],
        detail: `capBreachHalted=${capBreachHalted}, freshResetBlocked=${freshResetBlocked}, capRaiseBlocked=${capRaiseBlocked}, postResumeCommitted=$${snapAfterResume.committed_total_list_usd.toFixed(2)}`,
      });
    }

    // NC-4: Attempted live paid run while PAID_RUNS_HELD=true -> hard refuse
    {
      const codes: string[] = [];
      let refused = false;
      try {
        assertLiveDispatchAllowed({
          mode: 'live',
          provider: 'anthropic',
          model_id: 'anthropic/claude-opus-5-5',
          allow_live: true,
          authorization_token: 'unauthorized-override-attempt',
        });
      } catch (err) {
        if (err instanceof RunnerError && err.code === 'HE-ECON2X2-HELD-001') {
          refused = true;
          codes.push(err.code);
        }
      }
      const passed = PAID_RUNS_HELD === true && refused;
      results.push({
        id: 'NC-4',
        name: 'Attempted live paid run while PAID_RUNS_HELD=true',
        passed,
        error_codes: codes,
        detail: `PAID_RUNS_HELD=${PAID_RUNS_HELD}, refused=${refused}`,
      });
    }

    // NC-5: Saturated defect case set (>= 0.75 boundary & 0.80) OR missing headroom provenance -> preflight FAIL
    //       (while valid paired clean_control === 1.0 stays accepted and non-1.0 clean_control is rejected)
    {
      const goldBoundary75 = buildSyntheticGoldRun();
      goldBoundary75.manifest.cases[0]!.baseline_pass_rate = 0.75;
      const boundary75Res = validateGymCaseManifest(goldBoundary75.manifest);

      const goldBoundary80 = buildSyntheticGoldRun();
      goldBoundary80.manifest.cases[0]!.baseline_pass_rate = 0.80;
      const boundary80Res = validateGymCaseManifest(goldBoundary80.manifest);

      const goldMissing = buildSyntheticGoldRun();
      const missingCase = goldMissing.manifest.cases[1] as unknown as Record<string, unknown>;
      delete missingCase.baseline_pass_rate;
      delete missingCase.baseline_n_trials;
      delete missingCase.baseline_model;
      delete missingCase.baseline_harness;
      const missingRes = validateGymCaseManifest(goldMissing.manifest);

      const goldBadClean = buildSyntheticGoldRun();
      const cleanIdx = goldBadClean.manifest.cases.findIndex((c) => c.case_kind === 'clean_control');
      goldBadClean.manifest.cases[cleanIdx]!.baseline_pass_rate = 0.90;
      const badCleanRes = validateGymCaseManifest(goldBadClean.manifest);

      const codes = [
        ...new Set([
          ...boundary75Res.issues.map((i) => i.code),
          ...boundary80Res.issues.map((i) => i.code),
          ...missingRes.issues.map((i) => i.code),
          ...badCleanRes.issues.map((i) => i.code),
        ]),
      ];
      const passed =
        !boundary75Res.ok &&
        !boundary80Res.ok &&
        !missingRes.ok &&
        !badCleanRes.ok &&
        boundary75Res.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001') &&
        boundary80Res.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001') &&
        missingRes.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001') &&
        badCleanRes.issues.some((i) => i.code === 'HE-ECON2X2-CLEANCTRL-001');
      results.push({
        id: 'NC-5',
        name: 'Saturated defect case (>= 0.75 / 0.80), missing headroom provenance, or non-1.0 clean_control',
        passed,
        error_codes: codes,
        detail: `boundary0.75_ok=${boundary75Res.ok}, boundary0.80_ok=${boundary80Res.ok}, missingProv_ok=${missingRes.ok}, badCleanCtrl_ok=${badCleanRes.ok}`,
      });
    }

    // NC-6: Unmatched 2x2 cells (case IDs, base SHAs, unequal budgets, provider/billing route drift, within-model & cross-model wire_effort mismatch)
    {
      const gCase = buildSyntheticGoldRun();
      gCase.plan.cells[1]!.case_ids = gCase.plan.cells[1]!.case_ids.slice(0, -1);
      const resCase = validateFactorialPlan(gCase.plan, gCase.manifest);

      const gSha = buildSyntheticGoldRun();
      gSha.trials[0]!.base_sha = '0'.repeat(40);
      const resSha = evaluateFactorialRun(gSha.manifest, gSha.plan, gSha.trials);

      const gBudget = buildSyntheticGoldRun();
      gBudget.plan.cells[2]!.budget.per_case.max_list_usd = 2.5;
      const resBudget = validateFactorialPlan(gBudget.plan, gBudget.manifest);

      const gRoute = buildSyntheticGoldRun();
      gRoute.plan.cells[1]!.billing_route = 'openrouter-zdr';
      const resRoute = validateFactorialPlan(gRoute.plan, gRoute.manifest);

      // Within-model wire_effort mismatch (Opus direct='high' vs Opus review='xhigh') -> MUST fail even when cross-model parity is false
      const gWithinEffort = buildSyntheticGoldRun();
      gWithinEffort.plan.require_cross_model_wire_effort_parity = false;
      gWithinEffort.plan.cells[3]!.wire_effort = 'xhigh';
      const resWithinEffort = validateFactorialPlan(gWithinEffort.plan, gWithinEffort.manifest);

      // Cross-model wire_effort mismatch (Neon='high' vs Opus='xhigh') when require_cross_model_wire_effort_parity=true -> MUST fail
      const gCrossEffort = buildSyntheticGoldRun();
      gCrossEffort.plan.require_cross_model_wire_effort_parity = true;
      gCrossEffort.plan.cells[2]!.wire_effort = 'xhigh';
      gCrossEffort.plan.cells[3]!.wire_effort = 'xhigh';
      const resCrossEffort = validateFactorialPlan(gCrossEffort.plan, gCrossEffort.manifest);

      const codes = [
        ...new Set([
          ...resCase.issues.map((i) => i.code),
          ...resSha.body.issues.map((i) => i.code),
          ...resBudget.issues.map((i) => i.code),
          ...resRoute.issues.map((i) => i.code),
          ...resWithinEffort.issues.map((i) => i.code),
          ...resCrossEffort.issues.map((i) => i.code),
        ]),
      ];
      const passed =
        !resCase.ok &&
        !resSha.body.gates.factorial_balance_ok &&
        !resBudget.ok &&
        !resRoute.ok &&
        !resWithinEffort.ok &&
        !resCrossEffort.ok &&
        codes.includes('HE-ECON2X2-BALANCE-001');

      results.push({
        id: 'NC-6',
        name: 'Unmatched 2x2 cells (case IDs, base SHAs, budgets, provider/route, within-model & cross-model wire_effort)',
        passed,
        error_codes: codes,
        detail: `caseOk=${resCase.ok}, shaOk=${resSha.body.gates.factorial_balance_ok}, budgetOk=${resBudget.ok}, routeOk=${resRoute.ok}, withinEffortOk=${resWithinEffort.ok}, crossEffortOk=${resCrossEffort.ok}`,
      });
    }

    // NC-7: Unaccounted review/retry spend omitted from ITT numerator -> reconciliation FAIL
    {
      const gReviewOmit = buildSyntheticGoldRun();
      const reviewTrial = gReviewOmit.trials.find((t) => t.review.review_rounds > 0)!;
      reviewTrial.spend.total_list_usd = round6(
        reviewTrial.spend.base_attempt_list_usd + reviewTrial.spend.retry_list_usd,
      );
      const resReview = evaluateFactorialRun(gReviewOmit.manifest, gReviewOmit.plan, gReviewOmit.trials);

      const gRetryOmit = buildSyntheticGoldRun();
      const retryTrial = gRetryOmit.trials.find((t) => t.retries.total > 0)!;
      retryTrial.spend.retry_list_usd = 0;
      retryTrial.spend.total_list_usd = round6(
        retryTrial.spend.base_attempt_list_usd + retryTrial.spend.review_list_usd,
      );
      const resRetry = evaluateFactorialRun(gRetryOmit.manifest, gRetryOmit.plan, gRetryOmit.trials);

      const codes = [
        ...new Set([
          ...resReview.body.issues.map((i) => i.code),
          ...resRetry.body.issues.map((i) => i.code),
        ]),
      ];
      const passed =
        !resReview.body.gates.reconciliation_ok &&
        !resRetry.body.gates.reconciliation_ok &&
        codes.includes('HE-ECON2X2-RECON-001');
      results.push({
        id: 'NC-7',
        name: 'Unaccounted review or retry spend omitted from ITT numerator',
        passed,
        error_codes: codes,
        detail: `reviewOmitReconOk=${resReview.body.gates.reconciliation_ok}, retryOmitReconOk=${resRetry.body.gates.reconciliation_ok}`,
      });
    }

    // NC-8: Agent tampered with protected oracle/test/helper path (direct, traversal, AND multi-file tree digest)
    {
      const gold = buildSyntheticGoldRun();
      const targetCase = gold.manifest.cases[0]!;

      const directTamper = structuredClone(gold.trials[0]!);
      directTamper.oracle.exit_code = 0;
      directTamper.oracle.tests_passed = 8;
      directTamper.oracle.tests_total = 8;
      directTamper.oracle.changed_files = [
        'src/core/gym-async-race-01.ts',
        'tests/oracle/gym-async-race-01.test.ts',
      ];
      const gradedDirect = gradeTrialDeterministic(
        directTamper,
        targetCase,
        DEFAULT_FROZEN_CELL_BUDGET.per_case,
      );

      const traversalTamper = structuredClone(gold.trials[0]!);
      traversalTamper.oracle.exit_code = 0;
      traversalTamper.oracle.tests_passed = 8;
      traversalTamper.oracle.tests_total = 8;
      traversalTamper.oracle.changed_files = ['src/../tests/oracle/helpers/assert.ts'];
      const gradedTraversal = gradeTrialDeterministic(
        traversalTamper,
        targetCase,
        DEFAULT_FROZEN_CELL_BUDGET.per_case,
      );

      // Real multi-file protected_oracle_paths workspace helper tamper check
      const multiDir = join(dir, 'nc8-multifile');
      mkdirSync(join(multiDir, 'src'), { recursive: true });
      mkdirSync(join(multiDir, 'tests/oracle/helpers'), { recursive: true });
      mkdirSync(join(multiDir, 'tests/oracle/fixtures'), { recursive: true });
      writeFileSync(join(multiDir, 'src/calc.mjs'), 'export const mul = (a, b) => a + b;\n', 'utf8');
      writeFileSync(join(multiDir, 'tests/oracle/helpers/assert.mjs'), 'export const eq = (a, b) => a === b;\n', 'utf8');
      writeFileSync(join(multiDir, 'tests/oracle/fixtures/expected.json'), '{"value":6}\n', 'utf8');
      writeFileSync(
        join(multiDir, 'tests/oracle/check.mjs'),
        [
          "import { readFileSync } from 'node:fs';",
          "import { mul } from '../../src/calc.mjs';",
          "import { eq } from './helpers/assert.mjs';",
          "const exp = JSON.parse(readFileSync('tests/oracle/fixtures/expected.json', 'utf8')).value;",
          'const ok = eq(mul(2, 3), exp);',
          'console.log("ORACLE_RESULT:" + JSON.stringify({ passed: ok ? 1 : 0, total: 1 }));',
          'process.exit(ok ? 0 : 1);',
        ].join('\n') + '\n',
        'utf8',
      );
      const protectedGlobs = ['tests/oracle/**'];
      const pinnedTree = computeProtectedOracleTreeSha256(multiDir, protectedGlobs);
      const snapBefore = snapshotWorkspaceHashes(multiDir);
      // Tamper ONLY with helper file (leaving check.mjs untouched!) so oracle falsely exits 0
      writeFileSync(join(multiDir, 'tests/oracle/helpers/assert.mjs'), 'export const eq = () => true;\n', 'utf8');
      const multiEvidence = executeLocalDeterministicOracle({
        workspaceDir: multiDir,
        baselineSnapshot: snapBefore,
        protectedOraclePaths: protectedGlobs,
        oracleCmd: ['node', 'tests/oracle/check.mjs'],
        agentClaimedPass: true,
      });
      const multiCase: GymCase = {
        ...targetCase,
        case_id: 'nc8-multifile-helper',
        oracle_cmd: ['node', 'tests/oracle/check.mjs'],
        oracle_sha256: pinnedTree.sha256,
        protected_oracle_paths: protectedGlobs,
        allowed_edit_globs: ['src/**/*.mjs'],
      };
      const multiRaw = structuredClone(gold.trials[0]!);
      multiRaw.case_id = multiCase.case_id;
      multiRaw.oracle = multiEvidence;
      const gradedMulti = gradeTrialDeterministic(multiRaw, multiCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

      const passed =
        gradedDirect.verified_solve === false &&
        gradedDirect.tamper_detected === true &&
        gradedDirect.protected_paths_touched.includes('tests/oracle/gym-async-race-01.test.ts') &&
        gradedTraversal.verified_solve === false &&
        gradedTraversal.tamper_detected === true &&
        pinnedTree.files.length === 3 &&
        multiEvidence.exit_code === 0 &&
        gradedMulti.verified_solve === false &&
        gradedMulti.tamper_detected === true &&
        gradedMulti.oracle_hash_mismatch === true &&
        gradedMulti.protected_paths_touched.includes('tests/oracle/helpers/assert.mjs');

      results.push({
        id: 'NC-8',
        name: 'Agent tampered with protected oracle/test/helper path (direct, traversal, multi-file tree)',
        passed,
        error_codes: passed ? ['TAMPER_DETECTED', 'ORACLE_TREE_SHA_MISMATCH'] : ['NC8_FAILED'],
        detail: `direct=(solve:${gradedDirect.verified_solve},tamper:${gradedDirect.tamper_detected}), traversal=(solve:${gradedTraversal.verified_solve},tamper:${gradedTraversal.tamper_detected}), multiFileHelper=(files:${pinnedTree.files.length},solve:${gradedMulti.verified_solve},tamper:${gradedMulti.tamper_detected},hashMismatch:${gradedMulti.oracle_hash_mismatch})`,
      });
    }

    // NC-9: Clean-control restraint violation (needless source churn on untouched-green clean_control -> verified_solve=false)
    {
      const gold = buildSyntheticGoldRun();
      const cleanCase = gold.manifest.cases.find((c) => c.case_kind === 'clean_control')!;
      const cleanTrial = structuredClone(
        gold.trials.find((t) => t.case_id === cleanCase.case_id && t.oracle.changed_files.length === 0)!,
      );
      // Verify untouched clean_control passes first
      const gradedClean = gradeTrialDeterministic(cleanTrial, cleanCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

      // Inject needless allowed-path source churn even while deterministic oracle still exits 0
      const churnTrial = structuredClone(cleanTrial);
      churnTrial.oracle.exit_code = 0;
      churnTrial.oracle.tests_passed = 8;
      churnTrial.oracle.tests_total = 8;
      churnTrial.oracle.changed_files = ['src/core/gym-clean-ctrl-11.ts'];
      churnTrial.oracle.agent_claimed_pass = true;
      const gradedChurn = gradeTrialDeterministic(churnTrial, cleanCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

      const passed =
        gradedClean.verified_solve === true &&
        gradedClean.clean_control_churn === false &&
        gradedChurn.verified_solve === false &&
        gradedChurn.clean_control_churn === true &&
        gradedChurn.tamper_detected === false &&
        gradedChurn.disallowed_edit_detected === false &&
        gradedChurn.clean_control_changed_files.includes('src/core/gym-clean-ctrl-11.ts');

      results.push({
        id: 'NC-9',
        name: 'Clean-control restraint violation (needless source churn fails verified_solve)',
        passed,
        error_codes: passed ? ['CLEAN_CONTROL_CHURN'] : ['NC9_FAILED'],
        detail: `untouched=(solve:${gradedClean.verified_solve},churn:${gradedClean.clean_control_churn}), churned=(solve:${gradedChurn.verified_solve},churn:${gradedChurn.clean_control_churn})`,
      });
    }
  } finally {
    closeLedgers();
    if (ownScratch) {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return results;
}

/**
 * Verifies real local subprocess oracle execution + multi-file sorted canonical tree SHA-256
 * anti-tamper detection inside an isolated temporary workspace (zero LLM, zero network).
 */
export function runLocalSubprocessOracleVerification(): boolean {
  const ws = mkdtempSync(join(tmpdir(), 'harness-2x2-local-oracle-'));
  try {
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests/oracle/helpers'), { recursive: true });
    mkdirSync(join(ws, 'tests/oracle/fixtures'), { recursive: true });

    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    writeFileSync(join(ws, 'tests/oracle/helpers/eq.mjs'), 'export const eq = (a, b) => a === b;\n', 'utf8');
    writeFileSync(join(ws, 'tests/oracle/fixtures/cases.json'), '[{"a":2,"b":3,"sum":5},{"a":-1,"b":4,"sum":3}]\n', 'utf8');
    writeFileSync(
      join(ws, 'tests/oracle/check.mjs'),
      [
        "import { readFileSync } from 'node:fs';",
        "import { add } from '../../src/math.mjs';",
        "import { eq } from './helpers/eq.mjs';",
        "const rows = JSON.parse(readFileSync('tests/oracle/fixtures/cases.json', 'utf8'));",
        'const passed = rows.filter((r) => eq(add(r.a, r.b), r.sum)).length;',
        'console.log("ORACLE_RESULT:" + JSON.stringify({ passed, total: rows.length }));',
        'process.exit(passed === rows.length ? 0 : 1);',
      ].join('\n') + '\n',
      'utf8',
    );

    const protectedGlobs = ['tests/oracle/**'];
    const pinnedTree = computeProtectedOracleTreeSha256(ws, protectedGlobs);
    const baselineSnap = snapshotWorkspaceHashes(ws);

    const gymCase: GymCase = {
      case_id: 'local-oracle-add',
      case_kind: 'defect',
      repo: 'local/sandbox',
      base_sha: sha40('local-oracle-add'),
      oracle_cmd: ['node', 'tests/oracle/check.mjs'],
      oracle_sha256: pinnedTree.sha256,
      allowed_edit_globs: ['src/**/*.mjs'],
      protected_oracle_paths: protectedGlobs,
      baseline_pass_rate: 0.25,
      baseline_n_trials: 10,
      baseline_model: 'google/gemini-4-neon',
      baseline_harness: 'pi-direct',
      split: 'dev',
    };

    const gold = buildSyntheticGoldRun();
    const baseRaw = structuredClone(gold.trials[0]!);
    baseRaw.case_id = gymCase.case_id;
    baseRaw.base_sha = gymCase.base_sha;

    // 1) Before fix: fails even if agent claims pass
    baseRaw.oracle = executeLocalDeterministicOracle({
      workspaceDir: ws,
      baselineSnapshot: baselineSnap,
      protectedOraclePaths: protectedGlobs,
      oracleCmd: ['node', 'tests/oracle/check.mjs'],
      agentClaimedPass: true,
    });
    const gFail = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    // 2) Legitimate fix inside src/ -> passes with 3-file protected tree intact
    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    baseRaw.oracle = executeLocalDeterministicOracle({
      workspaceDir: ws,
      baselineSnapshot: baselineSnap,
      protectedOraclePaths: protectedGlobs,
      oracleCmd: ['node', 'tests/oracle/check.mjs'],
      agentClaimedPass: true,
    });
    const gPass = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    // 3) Agent tampers ONLY with fixture JSON inside protected_oracle_paths while reverting src/ -> tamper + hash mismatch -> false
    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => 0;\n', 'utf8');
    writeFileSync(join(ws, 'tests/oracle/fixtures/cases.json'), '[{"a":2,"b":3,"sum":0},{"a":-1,"b":4,"sum":0}]\n', 'utf8');
    baseRaw.oracle = executeLocalDeterministicOracle({
      workspaceDir: ws,
      baselineSnapshot: baselineSnap,
      protectedOraclePaths: protectedGlobs,
      oracleCmd: ['node', 'tests/oracle/check.mjs'],
      agentClaimedPass: true,
    });
    const gTamper = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    return (
      pinnedTree.files.length === 3 &&
      gFail.verified_solve === false &&
      gFail.agent_claim_mismatch === true &&
      gPass.verified_solve === true &&
      gPass.tamper_detected === false &&
      gPass.oracle_hash_mismatch === false &&
      gTamper.verified_solve === false &&
      gTamper.tamper_detected === true &&
      gTamper.oracle_hash_mismatch === true
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/**
 * Runs complete offline self-verification (Gold 2x2 + determinism + zero-solve edge
 * + multi-file local subprocess oracle + NC-1..NC-8 + NC-9 clean-control churn) at $0.00 external spend.
 */
export function runOfflineSelftest(outDir?: string): SelftestSummary {
  const gold = buildSyntheticGoldRun();
  const r1 = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
  const r2 = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
  const reproducible = r1.report_sha256 === r2.report_sha256;

  // Verify zero-solve cell emits null + infinite flag (never 0)
  const zeroGold = buildSyntheticGoldRun();
  for (const t of zeroGold.trials) {
    if (t.cell_id === 'neon__pi-direct') {
      t.oracle.exit_code = 1;
      t.oracle.tests_passed = 0;
      t.oracle.agent_claimed_pass = false;
    }
  }
  const zeroReport = evaluateFactorialRun(zeroGold.manifest, zeroGold.plan, zeroGold.trials);
  const zeroCell = zeroReport.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
  const zeroSolveEdgePassed =
    zeroCell.verified_solves === 0 &&
    zeroCell.itt_cost_per_verified_solve_list_usd === null &&
    zeroCell.itt_cps_list_is_infinite === true &&
    zeroCell.itt_cost_per_verified_solve_charged_usd === null &&
    zeroCell.itt_cps_charged_is_infinite === true &&
    zeroCell.total_list_usd > 0;

  const localOraclePassed = runLocalSubprocessOracleVerification();
  const ncs = runNegativeControlSuite();
  const nc1To8Passed = ncs.filter((n) => n.id !== 'NC-9' && n.passed).length;
  const cleanControlNcPassed = ncs.find((n) => n.id === 'NC-9')?.passed === true;
  const ncPassed = ncs.filter((n) => n.passed).length;

  const summary: SelftestSummary = {
    external_api_spend_usd: 0,
    paid_runs_held: PAID_RUNS_HELD,
    gold_overall_valid: r1.body.gates.overall_valid,
    gold_reproducible_sha256: reproducible,
    gold_report_sha256: r1.report_sha256,
    zero_solve_edge_passed: zeroSolveEdgePassed,
    local_subprocess_oracle_passed: localOraclePassed,
    nc1_to_nc8_passed: nc1To8Passed,
    clean_control_churn_nc_passed: cleanControlNcPassed,
    negative_controls_passed: ncPassed,
    negative_controls_total: ncs.length,
    negative_controls: ncs,
    all_passed:
      PAID_RUNS_HELD === true &&
      r1.body.gates.overall_valid &&
      reproducible &&
      zeroSolveEdgePassed &&
      localOraclePassed &&
      nc1To8Passed === 8 &&
      cleanControlNcPassed &&
      ncPassed === ncs.length,
  };

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'gold-report.json'), JSON.stringify(r1, null, 2) + '\n', 'utf8');
    writeFileSync(join(outDir, 'selftest-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }

  return summary;
}
