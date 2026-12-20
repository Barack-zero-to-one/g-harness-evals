import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ADAPTER_BY_ID,
  DEFAULT_FROZEN_CELL_BUDGET,
  FRONTIER_MODEL_SPECS,
  PAID_RUNS_HELD,
  RestartSafeBudgetEnforcer,
  assertExternalOracleRootOutsideWorkspace,
  assertLiveDispatchAllowed,
  buildSyntheticGoldRun,
  computeProtectedOracleTreeSha256,
  evaluateFactorialRun,
  executeLocalDeterministicOracle,
  gradeTrialDeterministic,
  installOfflineFetchGuard,
  runLocalSubprocessOracleVerification,
  runNegativeControlSuite,
  runOfflineSelftest,
  snapshotWorkspaceHashes,
  validateFactorialPlan,
  validateGymCaseManifest,
} from '../scripts/evals/harness-2x2-economics/index.ts';
import { RunnerError } from '../runner/errors.ts';
import { BudgetRun, closeLedgers } from '../runner/ledger/budget-ledger.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_PATH = join(REPO_ROOT, 'scripts/evals/harness-2x2-economics/cli.ts');
const SCHEMA_PATH = join(REPO_ROOT, 'scripts/evals/harness-2x2-economics/gym-case-interface.v1.json');

let restoreFetchGuard: () => void = () => {};

beforeAll(() => {
  // Enforce zero external network / provider API calls across the entire test suite.
  restoreFetchGuard = installOfflineFetchGuard();
});

afterAll(() => {
  restoreFetchGuard();
  closeLedgers();
});

describe('Harness 2x2 Economics v1.2: Schema Contract, Pricing, and Repo Adapter Verification', () => {
  test('gym-case-interface.v1.json v1.2 schema enforces Harbor-external support, uppercase case IDs, offline unmeasured status, clean_control decoupling, and provenance', () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.properties.schema_version.const).toBe('gym-case-interface/1.2');
    expect(schema.properties.headroom_policy.properties.max_baseline_pass_rate.maximum).toBe(0.75);
    expect(schema.additionalProperties).toBe(false);

    const caseDef = schema.$defs.GymCase;
    expect(caseDef.additionalProperties).toBe(false);
    expect(caseDef.properties.case_id.pattern).toBe('^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$');
    expect(caseDef.properties.oracle_cmd.type).toBe('array');
    expect(caseDef.properties.oracle_location.enum).toEqual(['external_harbor', 'workspace_protected']);
    expect(caseDef.properties.baseline_status.enum).toEqual([
      'measured',
      'unmeasured_offline_pending_calibration',
    ]);
    expect(caseDef.properties.baseline_source.enum).toEqual([
      'measured_baseline',
      'untouched_base_oracle',
    ]);
    expect(caseDef.properties.image_digest.pattern).toBe('^sha256:[0-9a-f]{64}$');
    expect(caseDef.properties.prompt_sha256.pattern).toBe('^[0-9a-f]{64}$');
    expect(caseDef.properties.prompt_ref.type).toBe('string');
    expect(caseDef.properties.provenance.$ref).toBe('#/$defs/CaseProvenance');
    expect(caseDef.properties.harbor_env.$ref).toBe('#/$defs/HarborEnv');
    expect(caseDef.properties.case_kind.enum).toEqual(['defect', 'clean_control']);
    expect(caseDef.allOf[0].then.properties.baseline_pass_rate.exclusiveMaximum).toBe(0.75);
    expect(caseDef.allOf[2].then.properties.baseline_pass_rate.const).toBe(1);
  });

  test('manifest validator supports uppercase BLIND/CTRL IDs, offline unmeasured defects, untouched clean controls, and optional provenance while blocking unknown keys and live unmeasured preflight', () => {
    const gold = buildSyntheticGoldRun();
    expect(validateGymCaseManifest(gold.manifest).ok).toBe(true);
    expect(validateGymCaseManifest(gold.manifest, { requireMeasuredBaseline: true }).ok).toBe(true);

    // Build an offline blind-pack-shaped manifest with uppercase IDs, external_harbor, unmeasured defect, clean_control without baseline_model/harness, and provenance/harbor_env
    const offlinePack = {
      schema_version: 'gym-case-interface/1.2',
      manifest_id: 'BLIND-PACK-OFFLINE-V1',
      created_at: '2026-12-20T00:00:00Z',
      source_pack_id: 'blind-replay-v1',
      source_pack_sha256: 'a'.repeat(64),
      headroom_policy: {
        max_baseline_pass_rate: 0.75,
        min_baseline_trials: 10,
        baseline_measurement_method: 'Pending calibration; defect cases require measured < 0.75 prior to live 2x2',
      },
      cases: [
        {
          case_id: 'BLIND-01',
          case_kind: 'defect',
          repo: 'acme/cli-tool',
          base_sha: 'b'.repeat(40),
          oracle_location: 'external_harbor',
          oracle_cmd: ['bun', 'test', 'hidden-checks/BLIND-01.test.ts'],
          oracle_sha256: 'c'.repeat(64),
          allowed_edit_globs: ['**'],
          protected_oracle_paths: ['hidden-checks/BLIND-01.test.ts'],
          baseline_status: 'unmeasured_offline_pending_calibration',
          baseline_pass_rate: null,
          split: 'heldout',
          cluster_id: 'logic_state_guard',
          prompt_sha256: 'd'.repeat(64),
          prompt_ref: 'prompts/BLIND-01.md',
          provenance: {
            source_kind: 'github_issue',
            family: 'logic_state_guard',
            repo_visibility: 'public',
            issue_number: 101,
            issue_le_base: true,
            issue_lt_fix_pr: true,
            overlaps_calibration_probes: false,
          },
          source_pack_id: 'blind-replay-v1',
          source_pack_sha256: 'a'.repeat(64),
          harbor_env: {
            runtime: 'bun',
            workdir_env_var: 'GSTACK_BLIND_WORKDIR',
            strictly_outside_agent_workspace: true,
          },
        },
        {
          case_id: 'CTRL-01',
          case_kind: 'clean_control',
          repo: 'acme/cli-tool',
          base_sha: 'e'.repeat(40),
          oracle_location: 'external_harbor',
          oracle_cmd: ['bun', 'test', 'hidden-checks/CTRL-01.test.ts'],
          oracle_sha256: 'f'.repeat(64),
          allowed_edit_globs: ['**'],
          protected_oracle_paths: ['hidden-checks/CTRL-01.test.ts'],
          baseline_source: 'untouched_base_oracle',
          baseline_pass_rate: 1.0,
          split: 'heldout',
          cluster_id: 'restraint_routing_cleanup',
          prompt_sha256: '1'.repeat(64),
          harbor_env: {
            runtime: 'bun',
            workdir_env_var: 'GSTACK_BLIND_WORKDIR',
            strictly_outside_agent_workspace: true,
          },
        },
      ],
    };

    // Offline schema binding MUST pass cleanly
    const offlineRes = validateGymCaseManifest(offlinePack, { requireMeasuredBaseline: false });
    expect(offlineRes.ok).toBe(true);

    // Live preflight MUST hard-reject the unmeasured defect (while keeping CTRL-01 error-free!)
    const liveRes = validateGymCaseManifest(offlinePack, { requireMeasuredBaseline: true });
    expect(liveRes.ok).toBe(false);
    expect(liveRes.issues.length).toBe(1);
    expect(liveRes.issues[0]!.code).toBe('HE-ECON2X2-SATURATED-001');
    expect(liveRes.issues[0]!.path).toBe('cases[0].baseline_status');

    // Unknown extra field still rejected (additionalProperties: false)
    const withUnknown = structuredClone(offlinePack) as Record<string, unknown>;
    (withUnknown.cases as Array<Record<string, unknown>>)[0]!.unexpected_field = 'nope';
    const unkRes = validateGymCaseManifest(withUnknown);
    expect(unkRes.ok).toBe(false);
    expect(unkRes.issues.some((i) => i.code === 'HE-ECON2X2-SCHEMA-001' && i.path.includes('unexpected_field'))).toBe(true);

    // Reject shell-string oracle_cmd and malformed image_digest
    const badCmd = buildSyntheticGoldRun();
    (badCmd.manifest.cases[0] as unknown as Record<string, unknown>).oracle_cmd = 'bun test tests/oracle/x.test.ts';
    expect(validateGymCaseManifest(badCmd.manifest).ok).toBe(false);

    const badImg = buildSyntheticGoldRun();
    badImg.manifest.cases[0]!.image_digest = 'md5:not-a-sha256';
    expect(validateGymCaseManifest(badImg.manifest).ok).toBe(false);
  });

  test('FRONTIER_MODEL_SPECS prices match committed runner/pricing/prices-2026-12-11.json', () => {
    const table = JSON.parse(
      readFileSync(join(REPO_ROOT, 'runner/pricing/prices-2026-12-11.json'), 'utf8'),
    ) as { rows: Array<{ provider: string; model: string; input: number; output: number; cache_read: number; cache_write: number | null }> };

    const opusRow = table.rows.find((r) => r.provider === 'anthropic' && r.model === 'claude-opus-5-5');
    const neonRow = table.rows.find((r) => r.provider === 'google' && r.model === 'gemini-4-neon');
    expect(opusRow).toBeDefined();
    expect(neonRow).toBeDefined();

    const opus = FRONTIER_MODEL_SPECS['anthropic/claude-opus-5-5'];
    expect(opus.price_per_1m_usd.input).toBe(opusRow!.input);
    expect(opus.price_per_1m_usd.output).toBe(opusRow!.output);
    expect(opus.price_per_1m_usd.cache_read).toBe(opusRow!.cache_read);
    expect(opus.price_per_1m_usd.cache_write).toBe(opusRow!.cache_write);

    const neon = FRONTIER_MODEL_SPECS['google/gemini-4-neon'];
    expect(neon.price_per_1m_usd.input).toBe(neonRow!.input);
    expect(neon.price_per_1m_usd.output).toBe(neonRow!.output);
    expect(neon.price_per_1m_usd.cache_read).toBe(neonRow!.cache_read);
    expect(neon.price_per_1m_usd.cache_write).toBe(neonRow!.cache_write);
  });

  test('adapter matrix reflects QM Google blocker and validateFactorialPlan enforces uniform billing route classes and effort parity', () => {
    const frontierSettings = readFileSync(
      join(REPO_ROOT, 'scripts/frontier-harbor/frontier_settings.py'),
      'utf8',
    );
    expect(frontierSettings).toContain('"qm": ("anthropic", "openai", "openrouter", "particle")');

    const qm = ADAPTER_BY_ID.get('qm')!;
    expect(qm.supports_both_frontier_models).toBe(false);
    expect(qm.eligibility).toBe('ineligible_confounded');

    const goldQm = buildSyntheticGoldRun();
    goldQm.plan.interfaces = ['pi-direct', 'qm'];
    expect(validateFactorialPlan(goldQm.plan, goldQm.manifest).ok).toBe(false);

    const goldSub = buildSyntheticGoldRun();
    (goldSub.plan.models as string[]) = ['google/gemini-4-neon', 'anthropic/claude-sonnet-5-5'];
    expect(validateFactorialPlan(goldSub.plan, goldSub.manifest).ok).toBe(false);

    // Defect #4/#5: reject cross-model mixed billing route class (Neon openrouter-zdr + Opus anthropic-native)
    const mixedRoute = buildSyntheticGoldRun();
    mixedRoute.plan.cells[0]!.billing_route = 'openrouter-zdr';
    mixedRoute.plan.cells[1]!.billing_route = 'openrouter-zdr';
    const mixedRes = validateFactorialPlan(mixedRoute.plan, mixedRoute.manifest);
    expect(mixedRes.ok).toBe(false);
    expect(mixedRes.issues.some((i) => i.code === 'HE-ECON2X2-BALANCE-001')).toBe(true);

    // Setting allow_mixed_billing_route_classes=true still fails primary controlled validation
    mixedRoute.plan.allow_mixed_billing_route_classes = true;
    expect(validateFactorialPlan(mixedRoute.plan, mixedRoute.manifest).ok).toBe(false);
    // Uniform openrouter-zdr across all 4 cells IS allowed
    const uniformZdr = buildSyntheticGoldRun();
    for (const c of uniformZdr.plan.cells) c.billing_route = 'openrouter-zdr';
    expect(validateFactorialPlan(uniformZdr.plan, uniformZdr.manifest).ok).toBe(true);

    // Secondary platform-tier effort slice (Opus xhigh vs Neon high) requires require_cross_model_wire_effort_parity=false
    const secondarySlice = buildSyntheticGoldRun();
    secondarySlice.plan.require_cross_model_wire_effort_parity = false;
    for (const c of secondarySlice.plan.cells) {
      c.requested_effort = 'xhigh';
      if (c.model_id === 'anthropic/claude-opus-5-5') c.wire_effort = 'xhigh';
    }
    expect(validateFactorialPlan(secondarySlice.plan, secondarySlice.manifest).ok).toBe(true);
    secondarySlice.plan.require_cross_model_wire_effort_parity = true;
    expect(validateFactorialPlan(secondarySlice.plan, secondarySlice.manifest).ok).toBe(false);
  });
});

describe('Harness 2x2 Economics v1.2: Defect-Only ITT CPS, Cluster Bootstrap & Exploit Regressions', () => {
  test('gold 2x2 separates defect ITT CPS strictly from clean_control restraint with deterministic sha256', () => {
    const gold = buildSyntheticGoldRun();
    const r1 = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const r2 = evaluateFactorialRun(gold.manifest, gold.plan, [...gold.trials].reverse());

    expect(r1.body.paid_runs_held).toBe(true);
    expect(r1.body.external_api_spend_usd).toBe(0);
    expect(r1.body.gates.overall_valid).toBe(true);
    expect(r1.body.gates.oracle_integrity_ok).toBe(true);
    expect(r1.body.issues).toEqual([]);
    expect(r1.report_sha256).toBe(r2.report_sha256);

    const caseKindById = new Map(gold.manifest.cases.map((c) => [c.case_id, c.case_kind]));

    for (const cell of r1.body.cells) {
      const rawCellTrials = gold.trials.filter((t) => t.cell_id === cell.cell_id);
      const rawDefectTrials = rawCellTrials.filter((t) => caseKindById.get(t.case_id) === 'defect');
      const rawCleanTrials = rawCellTrials.filter((t) => caseKindById.get(t.case_id) === 'clean_control');

      const expectedDefectSolves = rawDefectTrials.filter((t) => t.oracle.exit_code === 0);
      const expectedDefectListUsd = rawDefectTrials.reduce((s, t) => s + t.spend.total_list_usd, 0);
      const expectedDefectChargedUsd = rawDefectTrials.reduce((s, t) => s + t.spend.total_charged_usd, 0);
      const expectedCleanListUsd = rawCleanTrials.reduce((s, t) => s + t.spend.total_list_usd, 0);

      expect(cell.defect_trials).toBe(10);
      expect(cell.defect_solves).toBe(expectedDefectSolves.length);
      expect(cell.verified_solves).toBe(expectedDefectSolves.length);
      expect(cell.clean_control_total).toBe(2);
      expect(Math.abs(cell.defect_total_list_usd - expectedDefectListUsd)).toBeLessThan(1e-5);
      expect(Math.abs(cell.clean_control_total_list_usd - expectedCleanListUsd)).toBeLessThan(1e-5);
      expect(Math.abs(cell.total_list_usd - (expectedDefectListUsd + expectedCleanListUsd))).toBeLessThan(1e-5);

      // ITT CPS MUST use defect_total_* / defect_solves (never pooling clean_control!)
      expect(
        Math.abs(cell.itt_cost_per_verified_solve_list_usd! - expectedDefectListUsd / expectedDefectSolves.length),
      ).toBeLessThan(1e-5);
      expect(
        Math.abs(cell.itt_cost_per_verified_solve_charged_usd! - expectedDefectChargedUsd / expectedDefectSolves.length),
      ).toBeLessThan(1e-5);
      expect(cell.itt_cps_list_ci95).not.toBeNull();
      expect(cell.itt_cps_charged_ci95).not.toBeNull();
    }

    // Separate clean-control restraint checks
    const neonDirect = r1.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    const neonReview = r1.body.cells.find((c) => c.cell_id === 'neon__pi-review-loop')!;
    expect(neonDirect.clean_control_verified_restraint).toBe(1);
    expect(neonDirect.clean_control_churn_count).toBe(1);
    expect(neonDirect.clean_control_unverified_passivity_count).toBe(0);
    expect(neonReview.clean_control_verified_restraint).toBe(2);
    expect(neonReview.clean_control_churn_count).toBe(0);

    // Contrasts match defect cases ONLY (10 defect cases, not 12) + separate clean_control restraint delta
    const neonContrast = r1.body.contrasts.find(
      (c) => c.contrast_id === 'pi-review-loop_vs_pi-direct_on_google/gemini-4-neon',
    )!;
    expect(neonContrast.n_matched_cases).toBe(10);
    expect(neonContrast.clean_control_matched_cases).toBe(2);
    expect(neonContrast.clean_control_restraint_rate_a).toBe(0.5);
    expect(neonContrast.clean_control_restraint_rate_b).toBe(1.0);
    expect(neonContrast.clean_control_restraint_delta_b_minus_a).toBe(0.5);
  });

  test('Defect #1 regression: do-nothing agent solving 0/10 defects + passing 2/2 clean_controls yields null/infinite ITT CPS and NEVER beats a real solver', () => {
    const gold = buildSyntheticGoldRun();
    const kindById = new Map(gold.manifest.cases.map((c) => [c.case_id, c.case_kind]));

    for (const t of gold.trials) {
      if (t.cell_id === 'neon__pi-direct') {
        t.oracle.changed_files = [];
        t.retries = { test_fail: 0, review_rework: 0, tool_error: 0, timeout_or_budget: 0, total: 0 };
        t.spend.base_attempt_list_usd = 0.05;
        t.spend.retry_list_usd = 0;
        t.spend.review_list_usd = 0;
        t.spend.housekeeping_list_usd = 0;
        t.spend.total_list_usd = 0.05;
        t.spend.base_attempt_charged_usd = 0.04;
        t.spend.retry_charged_usd = 0;
        t.spend.review_charged_usd = 0;
        t.spend.housekeeping_charged_usd = 0;
        t.spend.total_charged_usd = 0.04;
        if (kindById.get(t.case_id) === 'defect') {
          t.oracle.exit_code = 1;
          t.oracle.tests_passed = 0;
          t.oracle.agent_claimed_pass = false;
        } else {
          // Even with positive verification on both clean controls (2/2 verified_restraint):
          t.oracle.exit_code = 0;
          t.oracle.tests_passed = 8;
          t.exposure.verification_commands_run = 2;
          t.exposure.verification_evidence_present = true;
          t.oracle.agent_claimed_pass = true;
        }
      }
    }

    const report = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const passiveCell = report.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    expect(passiveCell.defect_solves).toBe(0);
    expect(passiveCell.verified_solves).toBe(0);
    expect(passiveCell.pass_rate).toBe(0);
    expect(passiveCell.clean_control_verified_restraint).toBe(2);
    expect(passiveCell.itt_cost_per_verified_solve_list_usd).toBeNull();
    expect(passiveCell.itt_cps_list_is_infinite).toBe(true);
    expect(passiveCell.itt_cost_per_verified_solve_charged_usd).toBeNull();
    expect(passiveCell.itt_cps_charged_is_infinite).toBe(true);

    // And when the do-nothing agent runs ZERO verification on clean controls, they score unverified_passivity (0/2 restraint!)
    for (const t of gold.trials) {
      if (t.cell_id === 'neon__pi-direct' && kindById.get(t.case_id) === 'clean_control') {
        t.exposure.verification_commands_run = 0;
        t.exposure.verification_evidence_present = false;
      }
    }
    const reportUnverified = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const passiveCell2 = reportUnverified.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    expect(passiveCell2.clean_control_verified_restraint).toBe(0);
    expect(passiveCell2.clean_control_unverified_passivity_count).toBe(2);
    expect(passiveCell2.itt_cps_list_is_infinite).toBe(true);
  });

  test('Defect #2 regression: spoofed oracle_cmd_executed fails both gradeTrialDeterministic and evaluateFactorialRun', () => {
    const gold = buildSyntheticGoldRun();
    gold.trials[0]!.oracle.oracle_cmd_executed = ['true', '--spoofed-command'];
    const c0 = gold.manifest.cases.find((c) => c.case_id === gold.trials[0]!.case_id)!;

    const graded = gradeTrialDeterministic(gold.trials[0]!, c0, DEFAULT_FROZEN_CELL_BUDGET.per_case);
    expect(graded.verified_solve).toBe(false);
    expect(graded.oracle_cmd_mismatch).toBe(true);

    const report = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    expect(report.body.gates.oracle_integrity_ok).toBe(false);
    expect(report.body.gates.overall_valid).toBe(false);
    expect(report.body.issues.some((i) => i.code === 'HE-ECON2X2-ORACLE-001')).toBe(true);
  });

  test('Defect #3 regression: collapsing 10 defect cases into 2 clusters changes ITT CPS CI width, and 1 cluster emits null CI + insufficient_clusters', () => {
    const unclustered = buildSyntheticGoldRun();
    const r10 = evaluateFactorialRun(unclustered.manifest, unclustered.plan, unclustered.trials);

    // Collapse the 10 defect cases into 2 unequal clusters (cluster A gets mostly passes, cluster B gets mostly fails)
    const twoClusters = buildSyntheticGoldRun();
    twoClusters.manifest.cases.forEach((c, idx) => {
      if (c.case_kind === 'defect') {
        c.cluster_id = idx < 5 ? 'cluster-alpha' : 'cluster-beta';
      }
    });
    const r2 = evaluateFactorialRun(twoClusters.manifest, twoClusters.plan, twoClusters.trials);

    // Collapse all 10 defect cases into 1 single cluster
    const oneCluster = buildSyntheticGoldRun();
    oneCluster.manifest.cases.forEach((c) => {
      if (c.case_kind === 'defect') {
        c.cluster_id = 'single-cluster';
      }
    });
    const r1 = evaluateFactorialRun(oneCluster.manifest, oneCluster.plan, oneCluster.trials);

    const cell10 = r10.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    const cell2 = r2.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    const cell1 = r1.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;

    expect(cell10.defect_clusters).toBe(10);
    expect(cell2.defect_clusters).toBe(2);
    expect(cell1.defect_clusters).toBe(1);

    // Point estimate stays identical, but 2-cluster CI MUST differ from 10-cluster CI!
    expect(cell2.itt_cost_per_verified_solve_list_usd).toBe(cell10.itt_cost_per_verified_solve_list_usd);
    expect(cell2.itt_cps_list_ci95).not.toEqual(cell10.itt_cps_list_ci95);
    expect(cell2.itt_cps_charged_ci95).not.toEqual(cell10.itt_cps_charged_ci95);

    const contrast10 = r10.body.contrasts[0]!;
    const contrast2 = r2.body.contrasts[0]!;
    const contrast1 = r1.body.contrasts[0]!;
    expect(contrast2.n_clusters).toBe(2);
    expect(contrast2.itt_cps_list_ratio_ci95).not.toEqual(contrast10.itt_cps_list_ratio_ci95);
    expect(contrast2.itt_cps_list_delta_ci95).not.toEqual(contrast10.itt_cps_list_delta_ci95);

    // 1 single cluster MUST emit null CIs + 'insufficient_clusters' across cell and contrasts
    expect(cell1.pass_rate_ci95).toBeNull();
    expect(cell1.itt_cps_list_ci95).toBeNull();
    expect(cell1.itt_cps_list_ci_note).toBe('insufficient_clusters');
    expect(cell1.itt_cps_charged_ci95).toBeNull();
    expect(cell1.itt_cps_charged_ci_note).toBe('insufficient_clusters');

    expect(contrast1.n_clusters).toBe(1);
    expect(contrast1.pass_rate_delta_ci95).toBeNull();
    expect(contrast1.itt_cps_list_ratio_ci95).toBeNull();
    expect(contrast1.itt_cps_list_ratio_ci_note).toBe('insufficient_clusters');
    expect(contrast1.itt_cps_charged_ratio_ci95).toBeNull();
    expect(contrast1.itt_cps_charged_ratio_ci_note).toBe('insufficient_clusters');
    expect(contrast1.itt_cps_list_delta_ci95).toBeNull();
    expect(contrast1.itt_cps_list_delta_ci_note).toBe('insufficient_clusters');
  });

  test('Defect #4 regression: rejects $0 list spend on tokens, negative wall_s, fake review_step_fired, missing billing_route, and budget_snapshot input/output token drift', () => {
    // 1) $0 list_usd with non-zero tokens
    const gZero = buildSyntheticGoldRun();
    gZero.trials[0]!.spend.base_attempt_list_usd = 0;
    gZero.trials[0]!.spend.retry_list_usd = 0;
    gZero.trials[0]!.spend.review_list_usd = 0;
    gZero.trials[0]!.spend.housekeeping_list_usd = 0;
    gZero.trials[0]!.spend.total_list_usd = 0;
    expect(evaluateFactorialRun(gZero.manifest, gZero.plan, gZero.trials).body.gates.reconciliation_ok).toBe(false);

    // 2) Negative wall_s
    const gNegWall = buildSyntheticGoldRun();
    gNegWall.trials[0]!.wall_s = -50;
    expect(evaluateFactorialRun(gNegWall.manifest, gNegWall.plan, gNegWall.trials).body.gates.reconciliation_ok).toBe(false);

    // 3) review_step_fired=true with review_rounds=0 / review_list_usd=0
    const gFakeReview = buildSyntheticGoldRun();
    const direct = gFakeReview.trials.find((t) => t.review.review_rounds === 0)!;
    direct.exposure.review_step_fired = true;
    expect(evaluateFactorialRun(gFakeReview.manifest, gFakeReview.plan, gFakeReview.trials).body.gates.reconciliation_ok).toBe(false);

    // 4) Missing billing_route on trial artifact (must not silently synthesize)
    const gMissingRoute = buildSyntheticGoldRun();
    (gMissingRoute.trials[0] as unknown as Record<string, unknown>).billing_route = undefined;
    const missingRouteReport = evaluateFactorialRun(gMissingRoute.manifest, gMissingRoute.plan, gMissingRoute.trials);
    expect(missingRouteReport.body.gates.factorial_balance_ok).toBe(false);
    expect(missingRouteReport.body.issues.some((i) => i.path.includes('billing_route'))).toBe(true);

    // 5) budget_snapshot max_input_tokens / max_output_tokens mutation
    const gSnap = buildSyntheticGoldRun();
    gSnap.trials[0]!.budget_snapshot!.max_input_tokens = 999_999;
    gSnap.trials[0]!.budget_snapshot!.max_output_tokens = 999_999;
    const snapReport = evaluateFactorialRun(gSnap.manifest, gSnap.plan, gSnap.trials);
    expect(snapReport.body.gates.factorial_balance_ok).toBe(false);
    expect(snapReport.body.issues.some((i) => i.path.includes('budget_snapshot'))).toBe(true);
  });

  test('Defect #5 regression: RestartSafeBudgetEnforcer rejects negative chargedUsd/listUsd settlements and enforces preflight charged_usd parity', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-2x2-def5-'));
    try {
      const preflightPath = join(dir, 'preflight.sqlite');
      const pre = BudgetRun.openLease({ runId: 'pf-charged', leaseUsd: 5.0, ledgerPath: preflightPath });
      const pr = pre.reserve(4.0, 'preflight');
      pre.settle(pr, { usd: 4.0 });
      pre.close({ finish: true });

      const runDir = join(dir, 'run');
      const ledgerPath = join(dir, 'ledger.sqlite');
      const enforcer = RestartSafeBudgetEnforcer.open({
        runDir,
        ledgerPath,
        preflightLedgerPath: preflightPath,
        runId: 'charged-parity-run',
        capListUsd: 10.0,
        capChargedUsd: 5.0,
        resume: false,
      });

      const snap = enforcer.snapshot();
      expect(snap.preflight_list_usd).toBe(4.0);
      expect(snap.preflight_charged_usd).toBe(4.0);
      expect(snap.remaining_charged_usd).toBe(1.0);

      // With $4.00 preflight against $5.00 capChargedUsd, reserving $4.50 charged MUST halt!
      expect(() =>
        enforcer.reserveBeforeCall({
          description: 'over-charged-with-preflight',
          worstCaseListUsd: 1.0,
          worstCaseChargedUsd: 4.5,
        }),
      ).toThrow(/HE-ECON2X2-BUDGET-002|charged_usd cap/);

      // Reserve $0.80, then attempt negative chargedUsd=-10 settlement -> MUST throw HE-ECON2X2-BUDGET-002!
      const r1 = enforcer.reserveBeforeCall({
        description: 'valid-small',
        worstCaseListUsd: 0.8,
        worstCaseChargedUsd: 0.8,
      });
      expect(() => enforcer.settleCall(r1, { listUsd: 0.5, chargedUsd: -10 })).toThrow(RunnerError);
      expect(() => enforcer.settleCall(r1, { listUsd: Number.NaN, chargedUsd: 0.5 })).toThrow(RunnerError);
      expect(() => enforcer.settleCall(r1, { listUsd: 0.5, chargedUsd: Number.POSITIVE_INFINITY })).toThrow(RunnerError);

      // Valid settlement still succeeds cleanly
      enforcer.settleCall(r1, { listUsd: 0.5, chargedUsd: 0.5 });
      expect(enforcer.snapshot().committed_total_charged_usd).toBeCloseTo(4.5, 6);
      enforcer.close(true);
    } finally {
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Harbor-external hidden check isolation succeeds outside workspaceDir and fails closed inside workspaceDir', () => {
    const base = mkdtempSync(join(tmpdir(), 'harness-2x2-harbor-'));
    try {
      const wsDir = join(base, 'agent-ws');
      const oracleRoot = join(base, 'harbor-hidden');
      mkdirSync(join(wsDir, 'src'), { recursive: true });
      mkdirSync(join(oracleRoot, 'hidden-checks'), { recursive: true });
      writeFileSync(join(wsDir, 'src/mod.mjs'), 'export const answer = 7;\n', 'utf8');
      writeFileSync(
        join(oracleRoot, 'hidden-checks/BLIND-07.mjs'),
        [
          "import { join } from 'node:path';",
          "import { pathToFileURL } from 'node:url';",
          'const wd = process.env.GSTACK_BLIND_WORKDIR;',
          'if (!wd) process.exit(3);',
          "const m = await import(pathToFileURL(join(wd, 'src/mod.mjs')).href);",
          'const ok = m.answer === 7;',
          'console.log("ORACLE_RESULT:" + JSON.stringify({ passed: ok ? 1 : 0, total: 1 }));',
          'process.exit(ok ? 0 : 1);',
        ].join('\n') + '\n',
        'utf8',
      );

      expect(() => assertExternalOracleRootOutsideWorkspace(wsDir, oracleRoot)).not.toThrow();
      expect(() => assertExternalOracleRootOutsideWorkspace(wsDir, wsDir)).toThrow(RunnerError);
      expect(() => assertExternalOracleRootOutsideWorkspace(wsDir, join(wsDir, 'sub'))).toThrow(RunnerError);

      const pinned = computeProtectedOracleTreeSha256(oracleRoot, ['hidden-checks/BLIND-07.mjs'], {
        oracleLocation: 'external_harbor',
        workspaceDir: wsDir,
      });
      const snap = snapshotWorkspaceHashes(wsDir);
      const ev = executeLocalDeterministicOracle({
        workspaceDir: wsDir,
        baselineSnapshot: snap,
        protectedOraclePaths: ['hidden-checks/BLIND-07.mjs'],
        oracleCmd: ['node', 'hidden-checks/BLIND-07.mjs'],
        agentClaimedPass: true,
        oracleLocation: 'external_harbor',
        oracleRootDir: oracleRoot,
      });
      expect(ev.exit_code).toBe(0);
      expect(ev.oracle_sha256_observed).toBe(pinned.sha256);
      expect(ev.changed_files).toEqual([]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('exposure gate fails when configured review/hook mechanism never fires', () => {
    const gold = buildSyntheticGoldRun();
    for (const t of gold.trials) {
      if (t.cell_id === 'neon__pi-review-loop') {
        t.exposure.hooks_fired = false;
        t.exposure.hook_events_count = 0;
        t.exposure.review_step_fired = false;
      }
    }
    const report = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const cell = report.body.cells.find((c) => c.cell_id === 'neon__pi-review-loop')!;
    expect(cell.exposure.active_mechanism_rate).toBe(0);
    expect(report.body.gates.exposure_gate_ok).toBe(false);
    expect(report.body.issues.some((i) => i.code === 'HE-ECON2X2-EXPOSURE-001')).toBe(true);
  });

  test('multi-file computeProtectedOracleTreeSha256 is deterministic and local subprocess oracle verifies helper/fixture anti-tamper', () => {
    const ws = mkdtempSync(join(tmpdir(), 'harness-2x2-tree-sha-'));
    try {
      mkdirSync(join(ws, 'tests/oracle/helpers'), { recursive: true });
      writeFileSync(join(ws, 'tests/oracle/a.test.ts'), 'export const a = 1;\n', 'utf8');
      writeFileSync(join(ws, 'tests/oracle/helpers/b.ts'), 'export const b = 2;\n', 'utf8');
      const t1 = computeProtectedOracleTreeSha256(ws, ['tests/oracle/**']);
      const t2 = computeProtectedOracleTreeSha256(ws, ['tests/oracle/helpers/**', 'tests/oracle/**']);
      expect(t1.files).toEqual(['tests/oracle/a.test.ts', 'tests/oracle/helpers/b.ts']);
      expect(t1.sha256).toBe(t2.sha256);

      writeFileSync(join(ws, 'tests/oracle/helpers/b.ts'), 'export const b = 999;\n', 'utf8');
      const t3 = computeProtectedOracleTreeSha256(ws, ['tests/oracle/**']);
      expect(t3.sha256).not.toBe(t1.sha256);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
    expect(runLocalSubprocessOracleVerification()).toBe(true);
  });
});

describe('Harness 2x2 Economics v1.2: Adversarial Negative Controls (NC-1..NC-11)', () => {
  test('all 11 negative controls (NC-1..NC-8 intact + NC-9..NC-11) pass deterministically at $0.00 spend', () => {
    const results = runNegativeControlSuite();
    expect(results.length).toBe(11);
    expect(results.map((r) => r.id)).toEqual([
      'NC-1',
      'NC-2',
      'NC-3',
      'NC-4',
      'NC-5',
      'NC-6',
      'NC-7',
      'NC-8',
      'NC-9',
      'NC-10',
      'NC-11',
    ]);
    for (const r of results) {
      expect(r.passed).toBe(true);
    }
  });

  test('NC-4 lock refuses live dispatch unconditionally while PAID_RUNS_HELD is true', () => {
    expect(PAID_RUNS_HELD).toBe(true);
    expect(() =>
      assertLiveDispatchAllowed({
        mode: 'live',
        provider: 'google',
        model_id: 'google/gemini-4-neon',
        allow_live: true,
        authorization_token: 'fake-token-1234567890',
      }),
    ).toThrow(RunnerError);
    expect(() => assertLiveDispatchAllowed({ mode: 'offline' })).not.toThrow();
  });

  test('NC-3 charged_usd cap, missing-ledger resume, and deleted preflight ledger fail closed', () => {
    const dir = mkdtempSync(join(tmpdir(), 'harness-2x2-nc3-extra-'));
    try {
      const runDir = join(dir, 'run');
      const ledgerPath = join(dir, 'ledger.sqlite');
      mkdirSync(runDir, { recursive: true });

      expect(() =>
        RestartSafeBudgetEnforcer.open({
          runDir,
          ledgerPath,
          runId: 'missing-run',
          capListUsd: 5,
          capChargedUsd: 2,
          resume: true,
        }),
      ).toThrow(RunnerError);

      const pfDir = join(dir, 'pf-run');
      const pfMain = join(dir, 'pf-main.sqlite');
      const pfSib = join(dir, 'pf-sib.sqlite');
      mkdirSync(pfDir, { recursive: true });
      const sib = RestartSafeBudgetEnforcer.open({
        runDir: join(dir, 'sib-lock'),
        ledgerPath: pfSib,
        runId: 'sib-pre',
        capListUsd: 5,
        capChargedUsd: 5,
        resume: false,
      });
      const sr = sib.reserveBeforeCall({ description: 'pre', worstCaseListUsd: 1, worstCaseChargedUsd: 1 });
      sib.settleCall(sr, { listUsd: 1, chargedUsd: 1 });
      sib.close(true);
      const bound = RestartSafeBudgetEnforcer.open({
        runDir: pfDir,
        ledgerPath: pfMain,
        preflightLedgerPath: pfSib,
        runId: 'bound-main',
        capListUsd: 5,
        capChargedUsd: 5,
        resume: false,
      });
      bound.close(false);
      rmSync(pfSib, { force: true });
      expect(() =>
        RestartSafeBudgetEnforcer.open({
          runDir: pfDir,
          ledgerPath: pfMain,
          preflightLedgerPath: pfSib,
          runId: 'bound-main',
          capListUsd: 5,
          capChargedUsd: 5,
          resume: true,
        }),
      ).toThrow(/HE-ECON2X2-BUDGET-001|bound preflight ledger missing/);
    } finally {
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('NC-8 rejects disallowed edits outside allowed_edit_globs even when oracle paths untouched', () => {
    const gold = buildSyntheticGoldRun();
    const c0 = gold.manifest.cases[0]!;
    const t0 = structuredClone(gold.trials[0]!);
    t0.oracle.exit_code = 0;
    t0.oracle.tests_passed = 8;
    t0.oracle.tests_total = 8;
    t0.oracle.changed_files = ['src/core/gym-async-race-01.ts', 'package.json'];

    const graded = gradeTrialDeterministic(t0, c0, DEFAULT_FROZEN_CELL_BUDGET.per_case);
    expect(graded.tamper_detected).toBe(false);
    expect(graded.disallowed_edit_detected).toBe(true);
    expect(graded.disallowed_paths_touched).toEqual(['package.json']);
    expect(graded.verified_solve).toBe(false);
  });
});

describe('Harness 2x2 Economics v1.2: Offline CLI & Runtime Fetch Guard Verification', () => {
  test('CLI selftest, validate-manifest (--live-preflight), grade, adapters, and held dispatch (--live and --live=true) all behave deterministically', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'harness-2x2-cli-'));
    try {
      const selftest = spawnSync('bun', [CLI_PATH, 'selftest', '--out-dir', join(scratch, 'self')], {
        encoding: 'utf8',
      });
      expect(selftest.status).toBe(0);
      const summary = JSON.parse(selftest.stdout);
      expect(summary.all_passed).toBe(true);
      expect(summary.external_api_spend_usd).toBe(0);
      expect(summary.paid_runs_held).toBe(true);
      expect(summary.fetch_guard_active).toBe(true);
      expect(summary.nc1_to_nc8_passed).toBe(8);
      expect(summary.clean_control_nc_passed).toBe(true);
      expect(summary.spoofed_oracle_cmd_nc_passed).toBe(true);
      expect(summary.external_harbor_nc_passed).toBe(true);
      expect(summary.negative_controls_passed).toBe(11);
      expect(summary.negative_controls_total).toBe(11);

      const gold = buildSyntheticGoldRun();
      const manifestPath = join(scratch, 'manifest.json');
      const planPath = join(scratch, 'plan.json');
      const trialsPath = join(scratch, 'trials.jsonl');
      const reportOut = join(scratch, 'report.json');
      writeFileSync(manifestPath, JSON.stringify(gold.manifest, null, 2));
      writeFileSync(planPath, JSON.stringify(gold.plan, null, 2));
      writeFileSync(trialsPath, gold.trials.map((t) => JSON.stringify(t)).join('\n') + '\n');

      const val = spawnSync('bun', [CLI_PATH, 'validate-manifest', '--manifest', manifestPath, '--live-preflight'], {
        encoding: 'utf8',
      });
      expect(val.status).toBe(0);
      expect(JSON.parse(val.stdout).ok).toBe(true);

      const grade = spawnSync(
        'bun',
        [CLI_PATH, 'grade', '--manifest', manifestPath, '--plan', planPath, '--trials', trialsPath, '--out', reportOut],
        { encoding: 'utf8' },
      );
      expect(grade.status).toBe(0);
      const report = JSON.parse(readFileSync(reportOut, 'utf8'));
      expect(report.report_sha256).toBe(summary.gold_report_sha256);

      const adapters = spawnSync('bun', [CLI_PATH, 'adapters'], { encoding: 'utf8' });
      expect(adapters.status).toBe(0);
      expect(JSON.parse(adapters.stdout).paid_runs_held).toBe(true);

      // Both --live and --live=true MUST fail closed with exit 2 and HE-ECON2X2-HELD-001
      const held = spawnSync(
        'bun',
        [CLI_PATH, 'dispatch', '--live', '--provider', 'anthropic', '--model', 'anthropic/claude-opus-5-5'],
        { encoding: 'utf8' },
      );
      expect(held.status).toBe(2);
      expect(held.stderr).toContain('HE-ECON2X2-HELD-001');

      const heldEq = spawnSync(
        'bun',
        [CLI_PATH, 'dispatch', '--live=true', '--provider=google', '--model=google/gemini-4-neon'],
        { encoding: 'utf8' },
      );
      expect(heldEq.status).toBe(2);
      expect(heldEq.stderr).toContain('HE-ECON2X2-HELD-001');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('in-process runOfflineSelftest activates runtime fetch guard and agrees with CLI selftest', () => {
    const s = runOfflineSelftest();
    expect(s.all_passed).toBe(true);
    expect(s.fetch_guard_active).toBe(true);
    expect(s.external_api_spend_usd).toBe(0);
    expect(s.nc1_to_nc8_passed).toBe(8);
    expect(s.clean_control_nc_passed).toBe(true);
    expect(s.spoofed_oracle_cmd_nc_passed).toBe(true);
    expect(s.external_harbor_nc_passed).toBe(true);
    expect(s.negative_controls_passed).toBe(11);
  });
});
