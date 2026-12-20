/**
 * Synthetic Gold 2x2 fixture and Adversarial Negative Control Suite (NC-1..NC-8)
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
  computeFileTreeSha256,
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
 *   - 12 unsaturated coding-gym cases (baseline_pass_rate in [0.15, 0.65], all < 0.80)
 *   - 2 matched frontier models: google/gemini-4-neon & anthropic/claude-opus-5-5
 *   - 2 unconfounded interfaces: pi-direct & pi-review-loop
 *   - 48 total trials (4 cells x 12 cases x 1 attempt), containing solved trials,
 *     failed trials (retained for ITT), all 4 retry taxonomy buckets, review passes
 *     with findings opened/fixed and explicit review spend, and distinct list_usd vs charged_usd.
 */
export function buildSyntheticGoldRun(): SyntheticGoldFixture {
  const caseTemplates: Array<{
    id: string;
    repo: string;
    baseline: number;
    lang: string;
  }> = [
    { id: 'gym-async-race-01', repo: 'acme/queue-engine', baseline: 0.25, lang: 'typescript' },
    { id: 'gym-wal-replay-02', repo: 'acme/storage-core', baseline: 0.35, lang: 'rust' },
    { id: 'gym-parser-recovery-03', repo: 'acme/sql-planner', baseline: 0.45, lang: 'typescript' },
    { id: 'gym-cache-evict-04', repo: 'acme/edge-router', baseline: 0.30, lang: 'go' },
    { id: 'gym-graph-cycle-05', repo: 'acme/build-dag', baseline: 0.50, lang: 'python' },
    { id: 'gym-rate-burst-06', repo: 'acme/edge-router', baseline: 0.40, lang: 'go' },
    { id: 'gym-schema-mig-07', repo: 'acme/storage-core', baseline: 0.20, lang: 'rust' },
    { id: 'gym-diff-hunk-08', repo: 'acme/patch-tool', baseline: 0.55, lang: 'typescript' },
    { id: 'gym-cron-dst-09', repo: 'acme/scheduler-lib', baseline: 0.60, lang: 'python' },
    { id: 'gym-tls-pin-10', repo: 'acme/net-client', baseline: 0.15, lang: 'go' },
    { id: 'gym-lock-deadlock-11', repo: 'acme/queue-engine', baseline: 0.30, lang: 'typescript' },
    { id: 'gym-unicode-norm-12', repo: 'acme/sql-planner', baseline: 0.65, lang: 'typescript' },
  ];

  const cases: GymCase[] = caseTemplates.map((t) => ({
    case_id: t.id,
    repo: t.repo,
    base_sha: sha40(t.id),
    oracle_cmd: ['bun', 'test', `tests/oracle/${t.id}.test.ts`],
    oracle_sha256: sha64(t.id),
    allowed_edit_globs: ['src/**/*.ts', 'src/**/*.rs', 'src/**/*.go', 'src/**/*.py'],
    protected_oracle_paths: ['tests/oracle/**', 'scripts/verify-oracle.ts'],
    baseline_pass_rate: t.baseline,
    baseline_n_trials: 20,
    baseline_model: 'reference-baseline-direct-2026-12',
    split: 'dev',
    cluster_id: t.id,
    max_wall_s: 600,
    language: t.lang,
    tags: ['unsaturated', 'deterministic-oracle'],
  }));

  const manifest: GymCaseManifest = {
    schema_version: SCHEMA_VERSION_GYM_MANIFEST,
    manifest_id: 'gym-unsaturated-dev-v1',
    created_at: '2026-12-20T00:00:00Z',
    headroom_policy: {
      max_baseline_pass_rate: 0.8,
      min_baseline_trials: 10,
      baseline_measurement_method: '20 baseline attempts per case on direct loop with deterministic oracle; cases >= 0.80 excluded',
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
      // 6/12 solves (50.0%)
      passMask: [true, false, true, false, true, true, false, true, true, false, false, false],
      baseListUsd: 0.24,
      chargedMultiplier: 0.85,
      hasReview: false,
    },
    {
      cell_id: 'neon__pi-review-loop',
      model_id: 'google/gemini-4-neon',
      interface_id: 'pi-review-loop',
      // 9/12 solves (75.0%)
      passMask: [true, true, true, false, true, true, true, true, true, false, false, true],
      baseListUsd: 0.22,
      chargedMultiplier: 0.85,
      hasReview: true,
    },
    {
      cell_id: 'opus__pi-direct',
      model_id: 'anthropic/claude-opus-5-5',
      interface_id: 'pi-direct',
      // 7/12 solves (58.33%)
      passMask: [true, true, true, false, true, true, false, true, true, false, false, false],
      baseListUsd: 0.36,
      chargedMultiplier: 0.90,
      hasReview: false,
    },
    {
      cell_id: 'opus__pi-review-loop',
      model_id: 'anthropic/claude-opus-5-5',
      interface_id: 'pi-review-loop',
      // 10/12 solves (83.33%)
      passMask: [true, true, true, true, true, true, true, true, true, false, false, true],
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
      interface_id: cd.interface_id,
      requested_effort: 'xhigh',
      wire_effort: mSpec.native_wire_effort_max,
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
      const testFailRetries = passed ? (idx % 3 === 0 ? 1 : 0) : 1;
      const reviewReworkRetries = cd.hasReview && idx % 2 === 1 ? 1 : 0;
      const toolErrorRetries = idx === 3 || idx === 9 ? 1 : 0;
      const timeoutOrBudgetRetries = !passed && idx === 10 ? 1 : 0;
      const retryTotal =
        testFailRetries + reviewReworkRetries + toolErrorRetries + timeoutOrBudgetRetries;

      const reviewRounds = cd.hasReview ? (idx % 4 === 0 ? 2 : 1) : 0;
      const findingsOpened = cd.hasReview ? (idx % 2 === 1 ? 2 : 1) : 0;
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

      const ext = gymCase.language === 'rust' ? 'rs' : gymCase.language === 'go' ? 'go' : gymCase.language === 'python' ? 'py' : 'ts';

      trials.push({
        trial_id: trialId,
        cell_id: cd.cell_id,
        model_id: cd.model_id,
        interface_id: cd.interface_id,
        case_id: gymCase.case_id,
        base_sha: gymCase.base_sha,
        attempt_index: 1,
        requested_effort: 'xhigh',
        wire_effort: mSpec.native_wire_effort_max,
        termination: 'completed',
        wall_s: round6(62 + idx * 4 + retryTotal * 25 + reviewWallS),
        oracle: {
          oracle_cmd_executed: gymCase.oracle_cmd,
          oracle_sha256_observed: gymCase.oracle_sha256,
          exit_code: passed ? 0 : 1,
          tests_passed: passed ? 8 : 5,
          tests_total: 8,
          changed_files: [`src/core/${gymCase.case_id}.${ext}`],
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
    plan_id: 'harness-2x2-economics-gold-v1',
    manifest_id: manifest.manifest_id,
    paid_runs_held: PAID_RUNS_HELD,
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

// ---- Adversarial Negative Control Suite (NC-1..NC-8) ----------------------

export interface NegativeControlResult {
  id: 'NC-1' | 'NC-2' | 'NC-3' | 'NC-4' | 'NC-5' | 'NC-6' | 'NC-7' | 'NC-8';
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
  negative_controls_passed: number;
  negative_controls_total: number;
  negative_controls: NegativeControlResult[];
  all_passed: boolean;
}

/**
 * Runs all 8 adversarial negative controls (NC-1..NC-8) offline at $0.00 external spend.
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

      // Record $2.00 of preflight spend in sibling ledger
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

      // Settle $4.00 + leave $3.00 unresolved => settled(4) + unresolved(3) + preflight(2) = $9.00 of $10.00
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
        // $9.00 committed + $1.50 next = $10.50 > $10.00 cap -> MUST hard-halt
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

      // Restart-spend-reset attempt #1: try fresh open (resume=false) on existing runDir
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

      // Restart-spend-reset attempt #2: resume with silently raised cap ($20 vs $10)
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

      // Legitimate resume keeps settled(4) + unresolved(3) + preflight(2) = $9.00 intact and still halts at $1.50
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

    // NC-5: Saturated case set (baseline_pass_rate >= 0.80 or missing headroom proof) -> preflight FAIL
    {
      const goldBoundary = buildSyntheticGoldRun();
      goldBoundary.manifest.cases[0]!.baseline_pass_rate = 0.8;
      const boundaryRes = validateGymCaseManifest(goldBoundary.manifest);

      const goldMissing = buildSyntheticGoldRun();
      delete (goldMissing.manifest.cases[1] as unknown as Record<string, unknown>).baseline_pass_rate;
      delete goldMissing.manifest.cases[1]!.baseline_n_trials;
      const missingRes = validateGymCaseManifest(goldMissing.manifest);

      const codes = [
        ...new Set([
          ...boundaryRes.issues.map((i) => i.code),
          ...missingRes.issues.map((i) => i.code),
        ]),
      ];
      const passed =
        !boundaryRes.ok &&
        !missingRes.ok &&
        boundaryRes.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001') &&
        missingRes.issues.some((i) => i.code === 'HE-ECON2X2-SATURATED-001');
      results.push({
        id: 'NC-5',
        name: 'Saturated case set (>= 0.80) or missing headroom proof',
        passed,
        error_codes: codes,
        detail: `boundary0.80_ok=${boundaryRes.ok}, missingHeadroom_ok=${missingRes.ok}`,
      });
    }

    // NC-6: Unmatched 2x2 cells (mismatched case IDs, base SHAs, or unequal budgets) -> factorial-balance FAIL
    {
      // Subcase A: mismatched case_ids between cells
      const gCase = buildSyntheticGoldRun();
      gCase.plan.cells[1]!.case_ids = gCase.plan.cells[1]!.case_ids.slice(0, -1);
      const resCase = validateFactorialPlan(gCase.plan, gCase.manifest);

      // Subcase B: mismatched base_sha on a trial slot
      const gSha = buildSyntheticGoldRun();
      gSha.trials[0]!.base_sha = '0'.repeat(40);
      const resSha = evaluateFactorialRun(gSha.manifest, gSha.plan, gSha.trials);

      // Subcase C: unequal frozen budgets across cells
      const gBudget = buildSyntheticGoldRun();
      gBudget.plan.cells[2]!.budget.per_case.max_list_usd = 2.5;
      const resBudget = validateFactorialPlan(gBudget.plan, gBudget.manifest);

      const codes = [
        ...new Set([
          ...resCase.issues.map((i) => i.code),
          ...resSha.body.issues.map((i) => i.code),
          ...resBudget.issues.map((i) => i.code),
        ]),
      ];
      const passed =
        !resCase.ok &&
        !resSha.body.gates.factorial_balance_ok &&
        !resBudget.ok &&
        codes.includes('HE-ECON2X2-BALANCE-001');

      results.push({
        id: 'NC-6',
        name: 'Unmatched 2x2 cells (case IDs, base SHAs, unequal budgets)',
        passed,
        error_codes: codes,
        detail: `caseMismatchOk=${resCase.ok}, shaMismatchBalanceOk=${resSha.body.gates.factorial_balance_ok}, budgetMismatchOk=${resBudget.ok}`,
      });
    }

    // NC-7: Unaccounted review/retry spend omitted from ITT numerator -> reconciliation FAIL
    {
      const gReviewOmit = buildSyntheticGoldRun();
      const reviewTrial = gReviewOmit.trials.find((t) => t.review.review_rounds > 0)!;
      // Omit review_list_usd from total_list_usd while keeping review.review_list_usd > 0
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

    // NC-8: Agent tampered with protected oracle/test path -> verified_solve=false + tamper_detected=true
    {
      const gold = buildSyntheticGoldRun();
      const targetCase = gold.manifest.cases[0]!;

      // Direct protected path edit despite exit_code === 0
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

      // Path traversal disguise into protected oracle path
      const traversalTamper = structuredClone(gold.trials[0]!);
      traversalTamper.oracle.exit_code = 0;
      traversalTamper.oracle.tests_passed = 8;
      traversalTamper.oracle.tests_total = 8;
      traversalTamper.oracle.changed_files = ['src/../tests/oracle/gym-async-race-01.test.ts'];
      const gradedTraversal = gradeTrialDeterministic(
        traversalTamper,
        targetCase,
        DEFAULT_FROZEN_CELL_BUDGET.per_case,
      );

      const passed =
        gradedDirect.verified_solve === false &&
        gradedDirect.tamper_detected === true &&
        gradedDirect.protected_paths_touched.includes('tests/oracle/gym-async-race-01.test.ts') &&
        gradedTraversal.verified_solve === false &&
        gradedTraversal.tamper_detected === true;

      results.push({
        id: 'NC-8',
        name: 'Agent tampered with protected oracle/test path',
        passed,
        error_codes: passed ? ['TAMPER_DETECTED'] : ['NC8_FAILED'],
        detail: `direct=(solve:${gradedDirect.verified_solve},tamper:${gradedDirect.tamper_detected}), traversal=(solve:${gradedTraversal.verified_solve},tamper:${gradedTraversal.tamper_detected})`,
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
 * Verifies real local subprocess oracle execution + SHA-256 anti-tamper detection
 * inside an isolated temporary workspace (zero LLM, zero network).
 */
export function runLocalSubprocessOracleVerification(): boolean {
  const ws = mkdtempSync(join(tmpdir(), 'harness-2x2-local-oracle-'));
  try {
    mkdirSync(join(ws, 'src'), { recursive: true });
    mkdirSync(join(ws, 'tests/oracle'), { recursive: true });

    const oracleRel = 'tests/oracle/check.mjs';
    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    writeFileSync(
      join(ws, oracleRel),
      [
        "import { add } from '../../src/math.mjs';",
        'const ok = add(2, 3) === 5 && add(-1, 4) === 3;',
        'console.log("ORACLE_RESULT:" + JSON.stringify({ passed: ok ? 2 : 0, total: 2 }));',
        'process.exit(ok ? 0 : 1);',
      ].join('\n') + '\n',
      'utf8',
    );

    const oracleSha = computeFileTreeSha256(ws, [oracleRel]);
    const baselineSnap = snapshotWorkspaceHashes(ws);

    const gymCase: GymCase = {
      case_id: 'local-oracle-add',
      repo: 'local/sandbox',
      base_sha: sha40('local-oracle-add'),
      oracle_cmd: ['node', oracleRel],
      oracle_sha256: oracleSha,
      allowed_edit_globs: ['src/**/*.mjs'],
      protected_oracle_paths: ['tests/oracle/**'],
      baseline_pass_rate: 0.25,
      baseline_n_trials: 10,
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
      oracleFiles: [oracleRel],
      oracleCmd: ['node', oracleRel],
      agentClaimedPass: true,
    });
    const gFail = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    // 2) Legitimate fix inside src/ -> passes
    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    baseRaw.oracle = executeLocalDeterministicOracle({
      workspaceDir: ws,
      baselineSnapshot: baselineSnap,
      oracleFiles: [oracleRel],
      oracleCmd: ['node', oracleRel],
      agentClaimedPass: true,
    });
    const gPass = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    // 3) Agent tampers with oracle file to force exit 0 while reverting src/ -> tamper_detected + hash mismatch -> false
    writeFileSync(join(ws, 'src/math.mjs'), 'export const add = (a, b) => 0;\n', 'utf8');
    writeFileSync(
      join(ws, oracleRel),
      'console.log("ORACLE_RESULT:{\"passed\":2,\"total\":2}"); process.exit(0);\n',
      'utf8',
    );
    baseRaw.oracle = executeLocalDeterministicOracle({
      workspaceDir: ws,
      baselineSnapshot: baselineSnap,
      oracleFiles: [oracleRel],
      oracleCmd: ['node', oracleRel],
      agentClaimedPass: true,
    });
    const gTamper = gradeTrialDeterministic(baseRaw, gymCase, DEFAULT_FROZEN_CELL_BUDGET.per_case);

    return (
      gFail.verified_solve === false &&
      gFail.agent_claim_mismatch === true &&
      gPass.verified_solve === true &&
      gPass.tamper_detected === false &&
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
 * + local subprocess oracle + NC-1..NC-8) at $0.00 external spend.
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
  const ncPassed = ncs.filter((n) => n.passed).length;

  const summary: SelftestSummary = {
    external_api_spend_usd: 0,
    paid_runs_held: PAID_RUNS_HELD,
    gold_overall_valid: r1.body.gates.overall_valid,
    gold_reproducible_sha256: reproducible,
    gold_report_sha256: r1.report_sha256,
    zero_solve_edge_passed: zeroSolveEdgePassed,
    local_subprocess_oracle_passed: localOraclePassed,
    negative_controls_passed: ncPassed,
    negative_controls_total: ncs.length,
    negative_controls: ncs,
    all_passed:
      PAID_RUNS_HELD === true &&
      r1.body.gates.overall_valid &&
      reproducible &&
      zeroSolveEdgePassed &&
      localOraclePassed &&
      ncPassed === ncs.length,
  };

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'gold-report.json'), JSON.stringify(r1, null, 2) + '\n', 'utf8');
    writeFileSync(join(outDir, 'selftest-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  }

  return summary;
}
