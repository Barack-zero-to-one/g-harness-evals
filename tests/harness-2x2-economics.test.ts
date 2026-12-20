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
  assertLiveDispatchAllowed,
  buildSyntheticGoldRun,
  computeProtectedOracleTreeSha256,
  evaluateFactorialRun,
  gradeTrialDeterministic,
  runLocalSubprocessOracleVerification,
  runNegativeControlSuite,
  runOfflineSelftest,
  validateFactorialPlan,
  validateGymCaseManifest,
} from '../scripts/evals/harness-2x2-economics/index.ts';
import { RunnerError } from '../runner/errors.ts';
import { closeLedgers } from '../runner/ledger/budget-ledger.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_PATH = join(REPO_ROOT, 'scripts/evals/harness-2x2-economics/cli.ts');
const SCHEMA_PATH = join(REPO_ROOT, 'scripts/evals/harness-2x2-economics/gym-case-interface.v1.json');

const originalFetch = globalThis.fetch;

beforeAll(() => {
  // Enforce zero external network / provider API calls across the entire test suite.
  globalThis.fetch = (() => {
    throw new Error('Forbidden network fetch attempted during $0 offline harness-2x2-economics test suite');
  }) as unknown as typeof fetch;
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  closeLedgers();
});

describe('Harness 2x2 Economics v1.1: Contract, Pricing, and Repo Adapter Verification', () => {
  test('gym-case-interface.v1.json v1.1 schema enforces argv-only oracle_cmd, case_kind, <0.75 defect ceiling, clean_control 1.0, provenance, and optional image_digest', () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8'));
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.properties.schema_version.const).toBe('gym-case-interface/1.1');
    expect(schema.properties.headroom_policy.properties.max_baseline_pass_rate.maximum).toBe(0.75);

    const caseDef = schema.$defs.GymCase;
    const required = new Set(caseDef.required);
    for (const field of [
      'case_id',
      'case_kind',
      'repo',
      'base_sha',
      'oracle_cmd',
      'oracle_sha256',
      'allowed_edit_globs',
      'protected_oracle_paths',
      'baseline_pass_rate',
      'baseline_n_trials',
      'baseline_model',
      'baseline_harness',
      'split',
    ]) {
      expect(required.has(field)).toBe(true);
    }
    expect(caseDef.properties.oracle_cmd.type).toBe('array');
    expect(caseDef.properties.image_digest.pattern).toBe('^sha256:[0-9a-f]{64}$');
    expect(caseDef.properties.case_kind.enum).toEqual(['defect', 'clean_control']);
    expect(caseDef.allOf[0].then.properties.baseline_pass_rate.exclusiveMaximum).toBe(0.75);
    expect(caseDef.allOf[1].then.properties.baseline_pass_rate.const).toBe(1);
  });

  test('manifest validator rejects shell-string oracle_cmd and malformed image_digest while accepting valid image_digest and paired clean_control', () => {
    const gold = buildSyntheticGoldRun();
    expect(validateGymCaseManifest(gold.manifest).ok).toBe(true);

    // Reject shell-string oracle_cmd
    const badCmd = buildSyntheticGoldRun();
    (badCmd.manifest.cases[0] as unknown as Record<string, unknown>).oracle_cmd = 'bun test tests/oracle/x.test.ts';
    const cmdRes = validateGymCaseManifest(badCmd.manifest);
    expect(cmdRes.ok).toBe(false);
    expect(cmdRes.issues.some((i) => i.code === 'HE-ECON2X2-SCHEMA-001' && i.path.includes('oracle_cmd'))).toBe(true);

    // Reject malformed image_digest
    const badImg = buildSyntheticGoldRun();
    badImg.manifest.cases[0]!.image_digest = 'md5:not-a-sha256';
    const imgRes = validateGymCaseManifest(badImg.manifest);
    expect(imgRes.ok).toBe(false);
    expect(imgRes.issues.some((i) => i.code === 'HE-ECON2X2-SCHEMA-001' && i.path.includes('image_digest'))).toBe(true);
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

  test('adapter capability matrix accurately reflects QM Google blocker and rejects confounded pairs', () => {
    const frontierSettings = readFileSync(
      join(REPO_ROOT, 'scripts/frontier-harbor/frontier_settings.py'),
      'utf8',
    );
    expect(frontierSettings).toContain('"qm": ("anthropic", "openai", "openrouter", "particle")');

    const qm = ADAPTER_BY_ID.get('qm')!;
    expect(qm.supports_both_frontier_models).toBe(false);
    expect(qm.eligibility).toBe('ineligible_confounded');

    const piDirect = ADAPTER_BY_ID.get('pi-direct')!;
    const piReview = ADAPTER_BY_ID.get('pi-review-loop')!;
    expect(piDirect.eligibility).toBe('unconfounded_primary');
    expect(piReview.eligibility).toBe('unconfounded_primary');

    const goldQm = buildSyntheticGoldRun();
    goldQm.plan.interfaces = ['pi-direct', 'qm'];
    const qmRes = validateFactorialPlan(goldQm.plan, goldQm.manifest);
    expect(qmRes.ok).toBe(false);
    expect(qmRes.issues.some((i) => i.code === 'HE-ECON2X2-INTERFACE-001')).toBe(true);

    const goldSub = buildSyntheticGoldRun();
    (goldSub.plan.models as string[]) = ['google/gemini-4-neon', 'anthropic/claude-sonnet-5-5'];
    const subRes = validateFactorialPlan(goldSub.plan, goldSub.manifest);
    expect(subRes.ok).toBe(false);
    expect(subRes.issues.some((i) => i.code === 'HE-ECON2X2-MODEL-001')).toBe(true);

    const goldWire = buildSyntheticGoldRun();
    goldWire.plan.cells[0]!.wire_effort = 'xhigh';
    const wireRes = validateFactorialPlan(goldWire.plan, goldWire.manifest);
    expect(wireRes.ok).toBe(false);
    expect(wireRes.issues.some((i) => i.code === 'HE-ECON2X2-BALANCE-001')).toBe(true);

    // Secondary platform-tier slice (Opus wire_effort='xhigh' vs Neon wire_effort='high') is valid ONLY when require_cross_model_wire_effort_parity=false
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

describe('Harness 2x2 Economics v1.1: Gold Synthetic 2x2 (Defect + Clean Control), Exact ITT & Determinism', () => {
  test('gold 2x2 run with paired defect + clean_control passes every gate with exact ITT CPS and identical sha256', () => {
    const gold = buildSyntheticGoldRun();
    expect(validateGymCaseManifest(gold.manifest).ok).toBe(true);
    expect(validateFactorialPlan(gold.plan, gold.manifest).ok).toBe(true);

    const r1 = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const r2 = evaluateFactorialRun(gold.manifest, gold.plan, [...gold.trials].reverse());

    expect(r1.body.paid_runs_held).toBe(true);
    expect(r1.body.external_api_spend_usd).toBe(0);
    expect(r1.body.gates.overall_valid).toBe(true);
    expect(r1.body.issues).toEqual([]);
    expect(r1.report_sha256).toBe(r2.report_sha256);
    expect(r1.body.cells.length).toBe(4);
    expect(r1.body.contrasts.length).toBe(4);
    expect(r1.body.interaction).not.toBeNull();

    const caseKindById = new Map(gold.manifest.cases.map((c) => [c.case_id, c.case_kind]));

    for (const cell of r1.body.cells) {
      const rawCellTrials = gold.trials.filter((t) => t.cell_id === cell.cell_id);
      const expectedSolved = rawCellTrials.filter((t) => {
        const kind = caseKindById.get(t.case_id);
        return kind === 'clean_control'
          ? t.oracle.exit_code === 0 && t.oracle.changed_files.length === 0
          : t.oracle.exit_code === 0;
      });
      const expectedFailed = rawCellTrials.length - expectedSolved.length;
      expect(expectedFailed).toBeGreaterThan(0);

      const expectedListSum = rawCellTrials.reduce((s, t) => s + t.spend.total_list_usd, 0);
      const expectedChargedSum = rawCellTrials.reduce((s, t) => s + t.spend.total_charged_usd, 0);
      const solvedOnlyListSum = expectedSolved.reduce((s, t) => s + t.spend.total_list_usd, 0);

      expect(expectedListSum).toBeGreaterThan(solvedOnlyListSum);
      expect(cell.defect_trials).toBe(10);
      expect(cell.clean_control_trials).toBe(2);
      expect(cell.verified_solves).toBe(expectedSolved.length);
      expect(cell.failed_trials).toBe(expectedFailed);
      expect(Math.abs(cell.total_list_usd - expectedListSum)).toBeLessThan(1e-5);
      expect(Math.abs(cell.total_charged_usd - expectedChargedSum)).toBeLessThan(1e-5);
      expect(
        Math.abs(cell.itt_cost_per_verified_solve_list_usd! - expectedListSum / expectedSolved.length),
      ).toBeLessThan(1e-5);
      expect(
        Math.abs(cell.itt_cost_per_verified_solve_charged_usd! - expectedChargedSum / expectedSolved.length),
      ).toBeLessThan(1e-5);
      expect(cell.itt_cps_list_ci95).not.toBeNull();
      expect(cell.itt_cps_charged_ci95).not.toBeNull();
      expect(cell.exposure.active_mechanism_rate).toBe(1);
    }

    // Verify clean-control churn vs restraint differentiation in gold cells
    const neonDirect = r1.body.cells.find((c) => c.cell_id === 'neon__pi-direct')!;
    const neonReview = r1.body.cells.find((c) => c.cell_id === 'neon__pi-review-loop')!;
    expect(neonDirect.clean_control_solves).toBe(1);
    expect(neonDirect.clean_control_churn_count).toBe(1);
    expect(neonReview.clean_control_solves).toBe(2);
    expect(neonReview.clean_control_churn_count).toBe(0);
    expect(neonDirect.review.total_rounds).toBe(0);
    expect(neonReview.review.total_rounds).toBeGreaterThan(0);
    expect(neonReview.review.review_list_usd).toBeGreaterThan(0);

    const neonContrast = r1.body.contrasts.find(
      (c) => c.contrast_id === 'pi-review-loop_vs_pi-direct_on_google/gemini-4-neon',
    )!;
    expect(neonContrast.n_matched_cases).toBe(12);
    expect(
      Math.abs(neonContrast.pass_rate_delta_b_minus_a - (neonReview.pass_rate - neonDirect.pass_rate)),
    ).toBeLessThan(1e-5);
  });

  test('zero-solve cell emits null ITT CPS with infinite flag and never zero-imputes or drops spend', () => {
    const gold = buildSyntheticGoldRun();
    for (const t of gold.trials) {
      if (t.cell_id === 'opus__pi-direct') {
        t.oracle.exit_code = 1;
        t.oracle.tests_passed = 0;
        t.oracle.agent_claimed_pass = false;
      }
    }
    const report = evaluateFactorialRun(gold.manifest, gold.plan, gold.trials);
    const cell = report.body.cells.find((c) => c.cell_id === 'opus__pi-direct')!;
    expect(cell.verified_solves).toBe(0);
    expect(cell.total_list_usd).toBeGreaterThan(0);
    expect(cell.total_charged_usd).toBeGreaterThan(0);
    expect(cell.itt_cost_per_verified_solve_list_usd).toBeNull();
    expect(cell.itt_cps_list_is_infinite).toBe(true);
    expect(cell.itt_cost_per_verified_solve_charged_usd).toBeNull();
    expect(cell.itt_cps_charged_is_infinite).toBe(true);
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

      // Modifying nested helper alters canonical tree digest
      writeFileSync(join(ws, 'tests/oracle/helpers/b.ts'), 'export const b = 999;\n', 'utf8');
      const t3 = computeProtectedOracleTreeSha256(ws, ['tests/oracle/**']);
      expect(t3.sha256).not.toBe(t1.sha256);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
    expect(runLocalSubprocessOracleVerification()).toBe(true);
  });
});

describe('Harness 2x2 Economics v1.1: Adversarial Negative Controls (NC-1..NC-8 + NC-9 Clean-Control Churn)', () => {
  test('all 9 negative controls (NC-1..NC-8 intact + NC-9 clean-control churn) pass deterministically at $0.00 spend', () => {
    const results = runNegativeControlSuite();
    expect(results.length).toBe(9);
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

      const enforcer = RestartSafeBudgetEnforcer.open({
        runDir,
        ledgerPath,
        runId: 'charged-cap-run',
        capListUsd: 10,
        capChargedUsd: 2,
        resume: false,
      });
      const r1 = enforcer.reserveBeforeCall({
        description: 'c1',
        worstCaseListUsd: 2,
        worstCaseChargedUsd: 1.5,
      });
      enforcer.settleCall(r1, { listUsd: 2, chargedUsd: 1.5 });

      expect(() =>
        enforcer.reserveBeforeCall({
          description: 'c2-over-charged',
          worstCaseListUsd: 1,
          worstCaseChargedUsd: 0.75,
        }),
      ).toThrow(/HE-ECON2X2-BUDGET-002|charged_usd cap/);
      enforcer.close(true);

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

  test('NC-8 also rejects disallowed edits outside allowed_edit_globs even when oracle paths untouched', () => {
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

describe('Harness 2x2 Economics v1.1: Offline CLI Verification', () => {
  test('CLI selftest, validate-manifest, grade, adapters, and held dispatch all behave deterministically', () => {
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
      expect(summary.nc1_to_nc8_passed).toBe(8);
      expect(summary.clean_control_churn_nc_passed).toBe(true);
      expect(summary.negative_controls_passed).toBe(9);
      expect(summary.negative_controls_total).toBe(9);

      const gold = buildSyntheticGoldRun();
      const manifestPath = join(scratch, 'manifest.json');
      const planPath = join(scratch, 'plan.json');
      const trialsPath = join(scratch, 'trials.jsonl');
      const reportOut = join(scratch, 'report.json');
      writeFileSync(manifestPath, JSON.stringify(gold.manifest, null, 2));
      writeFileSync(planPath, JSON.stringify(gold.plan, null, 2));
      writeFileSync(trialsPath, gold.trials.map((t) => JSON.stringify(t)).join('\n') + '\n');

      const val = spawnSync('bun', [CLI_PATH, 'validate-manifest', '--manifest', manifestPath], {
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

      const held = spawnSync(
        'bun',
        [CLI_PATH, 'dispatch', '--live', '--provider', 'anthropic', '--model', 'anthropic/claude-opus-5-5'],
        { encoding: 'utf8' },
      );
      expect(held.status).toBe(2);
      expect(held.stderr).toContain('HE-ECON2X2-HELD-001');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('in-process runOfflineSelftest agrees with CLI selftest', () => {
    const s = runOfflineSelftest();
    expect(s.all_passed).toBe(true);
    expect(s.external_api_spend_usd).toBe(0);
    expect(s.nc1_to_nc8_passed).toBe(8);
    expect(s.clean_control_churn_nc_passed).toBe(true);
    expect(s.negative_controls_passed).toBe(9);
  });
});
