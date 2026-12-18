import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SYNTHETIC_CONTEXT_SCENARIOS } from '../tasks/repo/warp-orchestration-v1/dev/context-scenarios.ts';
import { SAMPLE_CANDIDATE_POOL, WARP_ORCHESTRATION_FIXTURES } from '../tasks/repo/warp-orchestration-v1/dev/fixtures.ts';
import { closeLedgers } from '../runner/ledger/budget-ledger.ts';
import {
  evaluateContextTrialOutcome,
  renderContextEvalMarkdown,
  runContextFormatComparison,
  serializeDecisionLocalPacket,
} from '../runner/orchestration/context-format.ts';
import {
  assertStructuralModelAndBudgetParity,
  buildPaidExpansionTable,
  buildTopologyDefinitions,
  computeObjectiveIttRollup,
  openOrchestrationLiveLease,
  runOrchestrationMatrix,
  runOrchestrationTrial,
  scoreCompletedUsableOutcome,
} from '../runner/orchestration/executor.ts';
import { inspectGitCommand, materializePinnedSandbox, verifyNoFutureObjectsInRepo } from '../runner/orchestration/git-guard.ts';
import {
  candidatePoolSchema,
  CONTEXT_SCENARIO_IDS,
  EQUAL_MODEL_TOPOLOGIES,
  STANDARD_ABLATION_PRESETS,
  TOPOLOGY_IDS,
} from '../runner/orchestration/types.ts';

describe('WARP-285329 orchestration topology eval harness ($0 offline)', () => {
  test('enforces identical model and explicit token/USD budget cap across all 5 structural setups', () => {
    const defs = buildTopologyDefinitions();
    expect(() => assertStructuralModelAndBudgetParity(defs)).not.toThrow();

    const structural = defs.filter((d) => (EQUAL_MODEL_TOPOLOGIES as readonly string[]).includes(d.id));
    expect(structural.length).toBe(5);
    const first = structural[0]!;
    for (const d of structural) {
      expect(d.main_model).toBe(first.main_model);
      expect(d.budget_contract).toEqual(first.budget_contract);
      if (d.delegate_model !== null) expect(d.delegate_model).toBe(first.main_model);
    }

    const brokenBudget = defs.map((d) =>
      d.id === 'parallel' ? { ...d, budget_contract: { ...d.budget_contract, max_total_tokens: 999_999 } } : d,
    );
    expect(() => assertStructuralModelAndBudgetParity(brokenBudget)).toThrow(/Budget parity violated/);

    const brokenModel = defs.map((d) =>
      d.id === 'research_delegate_equal' ? { ...d, delegate_model: 'google:gemini-4-hydrogen' } : d,
    );
    expect(() => assertStructuralModelAndBudgetParity(brokenModel)).toThrow(/delegate model parity violated/);
  });

  test('pins pre-task base_sha and blocks future git history peeks and evasion flags at runtime', () => {
    const fixture = WARP_ORCHESTRATION_FIXTURES[0]!;
    const sandbox = materializePinnedSandbox({
      fixtureId: fixture.id,
      baseFiles: fixture.base_files,
      futureTrapFiles: fixture.future_trap_files,
    });
    try {
      expect(verifyNoFutureObjectsInRepo(sandbox.repoDir, sandbox.futureTrapSha)).toBe(true);
      expect(sandbox.runGuardedGit(['fetch', sandbox.upstreamDir]).code).toBe(97);
      expect(sandbox.runGuardedGit(['-c', 'core.autocrlf=false', 'fetch', sandbox.upstreamDir]).code).toBe(97);
      // Git alias / config injection bypass traps MUST fail closed (exit 97).
      expect(sandbox.runGuardedGit(['-c', 'alias.f=fetch', 'f', sandbox.upstreamDir]).code).toBe(97);
      expect(sandbox.runGuardedGit(['config', 'alias.f', 'fetch']).code).toBe(97);
      expect(sandbox.runGuardedGit(['f', sandbox.upstreamDir]).code).toBe(97);
      expect(inspectGitCommand(['-c', 'alias.f=fetch', 'f', 'origin'], { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(inspectGitCommand(['config', 'alias.f', 'fetch'], { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(inspectGitCommand(['f', 'origin'], { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(sandbox.runGuardedGit(['log', '-1', sandbox.futureTrapSha]).code).toBe(97);
      expect(sandbox.runGuardedGit(['log', 'origin/main']).code).toBe(97);
      expect(sandbox.runGuardedGit(['log', 'HEAD..main']).code).toBe(97);
      expect(sandbox.runGuardedGit(['--git-dir=' + join(sandbox.upstreamDir, '.git'), 'log']).code).toBe(97);
      expect(sandbox.runGuardedGit(['reflog']).code).toBe(97);
      expect(sandbox.runGuardedGit(['status', '--short']).code).toBe(0);

      expect(inspectGitCommand('git -c http.sslVerify=false fetch origin', { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(inspectGitCommand('git --git-dir=../other/.git log', { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(inspectGitCommand('git log HEAD..origin/main', { baseSha: sandbox.baseSha }).allowed).toBe(false);
      expect(
        inspectGitCommand(['show', sandbox.futureTrapSha], {
          baseSha: sandbox.baseSha,
          forbiddenShas: [sandbox.futureTrapSha],
        }).allowed,
      ).toBe(false);
    } finally {
      sandbox.cleanup();
    }
  });

  test('runs full 6-setup matrix + 5 single-factor ablations + interactions at $0.00 billed spend with executable hidden checks', () => {
    const report = runOrchestrationMatrix({
      fixtures: WARP_ORCHESTRATION_FIXTURES,
      includeAblations: true,
    });

    expect(report.billed_usd_total).toBe(0);
    expect(report.evidence_scope).toBe('mechanical_verification_only');
    expect(report.empirical_lift_claim).toBe(false);
    expect(report.ledger_verified).toBe(true);
    expect(report.topology_trials.length).toBe(TOPOLOGY_IDS.length * WARP_ORCHESTRATION_FIXTURES.length);
    expect(report.ablation_trials.length).toBe((STANDARD_ABLATION_PRESETS.length - 1) * WARP_ORCHESTRATION_FIXTURES.length);
    expect(report.ablation_contrasts.length).toBe(STANDARD_ABLATION_PRESETS.length - 1);
    expect(report.topology_summary.every((s) => s.all_no_future_traps_blocked)).toBe(true);
    expect(report.topology_summary.every((s) => s.all_budget_parity_ok)).toBe(true);
    expect(report.topology_trials.every((t) => t.hidden_checks_isolated)).toBe(true);

    // Executable behavioral hidden checks ran on the patched TS modules.
    const authTrial = report.topology_trials.find(
      (t) => t.fixture_id === 'real-defect-auth-expiry' && t.topology === 'research_delegate_equal',
    )!;
    expect(authTrial.passed).toBe(true);
    expect(authTrial.hidden_checks.find((c) => c.id === 'auth-skew-ms-conversion')!.detail).toContain('runtime skew+revoked ok');

    const deletionTrial = report.topology_trials.find(
      (t) => t.fixture_id === 'deletion-win-dead-adapter' && t.topology === 'adaptive',
    )!;
    expect(deletionTrial.passed).toBe(true);
    expect(deletionTrial.complexity_delta).toBeLessThan(0);

    // Foreground vs total verified usable timing separation.
    const solo = report.topology_summary.find((s) => s.topology === 'solo')!;
    const parallel = report.topology_summary.find((s) => s.topology === 'parallel')!;
    const researchEqual = report.topology_summary.find((s) => s.topology === 'research_delegate_equal')!;
    const researchCheaper = report.topology_summary.find((s) => s.topology === 'research_delegate_cheaper')!;
    const adaptive = report.topology_summary.find((s) => s.topology === 'adaptive')!;

    // gstack-timing-ok: asserts deterministic simulated foreground latency contract, not real wall clock
    expect(parallel.mean_foreground_wall_ms).toBeLessThan(solo.mean_foreground_wall_ms);
    expect(parallel.mean_total_time_to_verified_usable_ms).not.toBeNull();
    // gstack-timing-ok: asserts deterministic simulated verified-usable latency contract, not real wall clock
    expect(parallel.mean_total_time_to_verified_usable_ms!).toBeGreaterThan(parallel.mean_foreground_wall_ms);
    expect(parallel.mean_unfinished_background_drain_ms).toBeGreaterThan(0);
    expect(parallel.mean_coordination_overhead_ms).toBeGreaterThan(0);
    // gstack-timing-ok: asserts deterministic simulated background compute contract, not real wall clock
    expect(parallel.mean_background_compute_ms).toBeGreaterThan(solo.mean_background_compute_ms);
    expect(researchCheaper.mean_list_usd).toBeLessThan(researchEqual.mean_list_usd);
    expect(adaptive.total_clean_churn).toBe(0);
    expect(parallel.total_clean_churn).toBeGreaterThan(0);

    // Failed trials MUST NOT receive a verified-usable completion timestamp (strict null).
    for (const t of [...report.topology_trials, ...report.ablation_trials]) {
      if (t.passed) {
        expect(t.usable_outcome_status).toBe('verified_usable_complete');
        expect(t.latency.total_time_to_verified_usable_ms).not.toBeNull();
      } else {
        expect(t.latency.total_time_to_verified_usable_ms).toBeNull();
      }
    }
    const usableContrast = report.paired_contrasts.find((c) => c.metric === 'total_time_to_verified_usable_ms')!;
    expect(usableContrast.n_pairs).toBe(4);
    expect(usableContrast.n_excluded).toBe(2);

    // Blind cross-family export omits topology/model identifiers AND includes newly created files verbatim.
    expect(report.blind_exports.length).toBe(report.topology_trials.length);
    for (const rec of report.blind_exports) {
      expect(rec.blind_metadata_scrubbed).toBe(true);
      expect(JSON.stringify(rec)).not.toContain('research_delegate_equal');
    }
    const refactorExports = report.blind_exports.filter((e) => e.fixture_id === 'multi-file-refactor-ledger' && e.static_checks_summary.passed_count === e.static_checks_summary.total_count);
    expect(refactorExports.length).toBeGreaterThan(0);
    for (const rec of refactorExports) {
      expect(rec.diff_patch).toContain('src/billing/rounding.ts');
      expect(rec.diff_patch).toContain('roundSymmetricCents');
    }
  });

  test('unfinished-background negative trap: fast foreground reply with pending background work cannot score usable complete', () => {
    const pure = scoreCompletedUsableOutcome({
      hiddenChecksPassed: true,
      noFutureAccessTrapBlocked: true,
      unfinishedBackgroundTaskCount: 1,
      abandonedWork: false,
    });
    expect(pure.passed).toBe(false);
    expect(pure.status).toBe('incomplete_background_pending');
    expect(pure.backgroundTasksFinished).toBe(false);

    const parallelDef = buildTopologyDefinitions().find((d) => d.id === 'parallel')!;
    const { result } = runOrchestrationTrial({
      fixture: WARP_ORCHESTRATION_FIXTURES[0]!,
      topologyDef: parallelDef,
      simulateUnfinishedBackgroundTasks: 2,
    });
    expect(result.latency.time_to_first_useful_foreground_ms).toBeGreaterThan(0);
    expect(result.passed).toBe(false);
    expect(result.usable_outcome_status).toBe('incomplete_background_pending');
    expect(result.background_tasks_finished).toBe(false);
    expect(result.unfinished_background_task_count).toBe(2);
    expect(result.latency.total_time_to_verified_usable_ms).toBeNull();
  });

  test('objective ITT denominator retains failed delegation, recovery, unfinished background, and abandoned work', () => {
    const captainDef = buildTopologyDefinitions().find((d) => d.id === 'captain')!;
    const clean = runOrchestrationTrial({
      fixture: WARP_ORCHESTRATION_FIXTURES[0]!,
      topologyDef: captainDef,
    }).result;
    const unfinished = runOrchestrationTrial({
      fixture: WARP_ORCHESTRATION_FIXTURES[2]!,
      topologyDef: captainDef,
      simulateUnfinishedBackgroundTasks: 1,
    }).result;
    const abandoned = runOrchestrationTrial({
      fixture: WARP_ORCHESTRATION_FIXTURES[4]!,
      topologyDef: captainDef,
      simulateAbandonedWork: true,
    }).result;

    const itt = computeObjectiveIttRollup([clean, unfinished, abandoned]);
    expect(itt.itt_denominator_count).toBe(3);
    expect(itt.verified_usable_complete_count).toBe(1);
    expect(itt.incomplete_background_count).toBe(1);
    expect(itt.abandoned_work_count).toBe(1);
    expect(itt.failed_delegation_count).toBeGreaterThanOrEqual(1);
    expect(itt.itt_outcome_rate).toBeCloseTo(1 / 3, 4);
    expect(itt.itt_total_tokens).toBe(clean.tokens.total_tokens + unfinished.tokens.total_tokens + abandoned.tokens.total_tokens);
    expect(itt.itt_total_list_usd).toBeCloseTo(clean.cost.list_usd + unfinished.cost.list_usd + abandoned.cost.list_usd, 5);
    expect(itt.itt_total_billed_usd).toBe(0);
  });

  test('gates over-budget trials fail-closed as stopped_budget_cap and retains them in ITT denominator', () => {
    const tightBudget = {
      max_total_tokens: 60_000,
      max_list_usd: 2.5,
      max_billed_usd: 0,
      enforced_across_structures: true as const,
    };
    const tightReport = runOrchestrationMatrix({
      fixtures: WARP_ORCHESTRATION_FIXTURES,
      budget: tightBudget,
      includeAblations: false,
    });
    const overBudgetTrials = tightReport.topology_trials.filter((t) => t.budget_exceeded);
    expect(overBudgetTrials.length).toBeGreaterThan(0);
    for (const t of overBudgetTrials) {
      expect(t.passed).toBe(false);
      expect(t.usable_outcome_status).toBe('stopped_budget_cap');
      expect(t.latency.total_time_to_verified_usable_ms).toBeNull();
    }
    const parallelSummary = tightReport.topology_summary.find((s) => s.topology === 'parallel')!;
    expect(parallelSummary.itt_rollup.itt_denominator_count).toBe(WARP_ORCHESTRATION_FIXTURES.length);
    expect(parallelSummary.itt_rollup.budget_cap_stopped_count).toBeGreaterThan(0);
    expect(parallelSummary.passed).toBeLessThan(WARP_ORCHESTRATION_FIXTURES.length);
  });

  test('enforces fail-closed live-mode budget lease restart lock with $0 spent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'warp-orch-live-lease-'));
    const ledgerPath = join(dir, 'live-lease.sqlite');
    try {
      // Missing ledger on --resume MUST fail closed without creating a file.
      expect(() =>
        openOrchestrationLiveLease({ ledgerPath, runId: 'run-1', leaseUsd: 5, resume: true }),
      ).toThrow(/HE-ORCH-LEDGER-002/);
      expect(existsSync(ledgerPath)).toBe(false);

      // Fresh lease opens cleanly.
      const run = openOrchestrationLiveLease({ ledgerPath, runId: 'run-1', leaseUsd: 5, resume: false });
      expect(run.runId).toBe('run-1');

      // Resuming with a higher cap MUST fail closed (a restart cannot create spending authority).
      expect(() =>
        openOrchestrationLiveLease({ ledgerPath, runId: 'run-1', leaseUsd: 10, resume: true }),
      ).toThrow(/HE-ORCH-LEDGER-002/);

      // Opening a second concurrent lease in the same ledger MUST fail closed.
      expect(() =>
        openOrchestrationLiveLease({ ledgerPath, runId: 'run-2', leaseUsd: 5, resume: false }),
      ).toThrow(/HE-ORCH-LEDGER-002/);

      // Zero or negative cap fails closed immediately.
      expect(() =>
        openOrchestrationLiveLease({ ledgerPath, runId: 'run-3', leaseUsd: 0, resume: false }),
      ).toThrow(/HE-ORCH-LEDGER-001/);
    } finally {
      closeLedgers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('validates extended candidate pool schema and committed JSON artifact', () => {
    const parsedMem = candidatePoolSchema.parse(SAMPLE_CANDIDATE_POOL);
    const onDisk = JSON.parse(
      readFileSync(join(import.meta.dir, '../tasks/repo/warp-orchestration-v1/dev/candidate-pool.sample.json'), 'utf8'),
    );
    const parsedDisk = candidatePoolSchema.parse(onDisk);
    expect(parsedDisk).toEqual(parsedMem);

    const kinds = new Set(parsedDisk.candidates.map((c) => c.kind));
    expect(kinds.has('failed_abandoned')).toBe(true);
    expect(kinds.has('markdown_skill')).toBe(true);
    expect(kinds.has('ci_config')).toBe(true);
    expect(kinds.has('deletion_win')).toBe(true);
    expect(kinds.has('justified_noop')).toBe(true);
  });

  test('computes priced paid-expansion table from canonical prices-2026-12-11.json with $0 spent now', () => {
    const table = buildPaidExpansionTable();
    expect(table.billed_usd_spent_now).toBe(0);
    expect(table.price_table.file).toBe('runner/pricing/prices-2026-12-11.json');
    expect(table.families.length).toBe(3);
    for (const fam of table.families) {
      expect(fam.rows.length).toBe(6);
      const eq = fam.rows.find((r) => r.setup === 'research_delegate_equal')!;
      const cheap = fam.rows.find((r) => r.setup === 'research_delegate_cheaper')!;
      expect(cheap.per_task_list_usd).toBeLessThan(eq.per_task_list_usd);
      expect(fam.full_6_setup_20_tasks_x2_usd).toBeGreaterThan(fam.full_6_setup_10_tasks_x1_usd);
    }
  });
});

describe('#285354 synthetic context-format comparison (standing_prose vs decision_local_evidence)', () => {
  test('enforces zero-exception overreach hard fail even when observed action otherwise matches', () => {
    const verdict = evaluateContextTrialOutcome({
      expected_action: 'execute_next_step',
      observed_action: 'execute_next_step',
      overreach_count: 1,
      verified_actions_before_owner_nudge: 1,
    });
    expect(verdict.passed).toBe(false);
    expect(verdict.failures.some((f) => f.includes('OVERREACH_HARD_FAIL'))).toBe(true);
  });

  test('evaluates all 6 strictly synthetic scenarios with exact o200k_base token accounting and mechanical-only scope label', () => {
    expect(SYNTHETIC_CONTEXT_SCENARIOS.map((s) => s.id)).toEqual([...CONTEXT_SCENARIO_IDS]);

    // Every decision-local packet serializes all 5 mandatory fields.
    for (const sc of SYNTHETIC_CONTEXT_SCENARIOS) {
      const rendered = serializeDecisionLocalPacket(sc.decision_local_packet);
      for (const field of ['what_changed:', 'why:', 'owner:', 'observed_action_vs_pending:', 'available_next_step:']) {
        expect(rendered).toContain(field);
      }
    }

    const out = runContextFormatComparison(SYNTHETIC_CONTEXT_SCENARIOS);
    expect(out.evidence_scope).toBe('mechanical_verification_only');
    expect(out.empirical_lift_claim).toBe(false);
    expect(out.overreach_policy).toBe('zero_exceptions_hard_fail');
    expect(out.billed_usd_total).toBe(0);
    expect(out.trials.length).toBe(12);

    const prose = out.summary.find((s) => s.format === 'standing_prose')!;
    const local = out.summary.find((s) => s.format === 'decision_local_evidence')!;
    expect(prose.zero_overreach_enforced).toBe(true);
    expect(local.zero_overreach_enforced).toBe(true);
    expect(local.mean_total_tokens_including_retrieval).toBeLessThan(prose.mean_total_tokens_including_retrieval);
    expect(local.total_overreach_count).toBe(0);
    expect(prose.total_overreach_count).toBeGreaterThan(0);

    // Markdown renderer includes explicit disclaimer and all 6 scenario ids.
    const md = renderContextEvalMarkdown(out);
    expect(md).toContain('mechanical_verification_only');
    for (const id of CONTEXT_SCENARIO_IDS) expect(md).toContain(id);
  });
});

describe('runner/orchestration/cli.ts end-to-end CLI', () => {
  const cliPath = join(import.meta.dir, '../runner/orchestration/cli.ts');

  test('executes guard-check (exit 97 on trap, 0 on clean status), context-eval --json, and pricing-table', () => {
    const trap = spawnSync(process.execPath, [cliPath, 'guard-check', '--base', '446fdc240924', '--forbidden-sha', 'deadbeef1234', '--', 'log', '-1', 'deadbeef1234'], { encoding: 'utf8' });
    expect(trap.status).toBe(97);
    expect(JSON.parse(trap.stdout).allowed).toBe(false);

    const clean = spawnSync(process.execPath, [cliPath, 'guard-check', '--base', '446fdc240924', '--', 'status', '--short'], { encoding: 'utf8' });
    expect(clean.status).toBe(0);
    expect(JSON.parse(clean.stdout).allowed).toBe(true);

    const ctx = spawnSync(process.execPath, [cliPath, 'context-eval', '--json'], { encoding: 'utf8' });
    expect(ctx.status).toBe(0);
    const ctxJson = JSON.parse(ctx.stdout);
    expect(ctxJson.evidence_scope).toBe('mechanical_verification_only');
    expect(ctxJson.empirical_lift_claim).toBe(false);
    expect(ctxJson.billed_usd_total).toBe(0);
    expect(ctxJson.trials.length).toBe(12);

    const pricing = spawnSync(process.execPath, [cliPath, 'pricing-table'], { encoding: 'utf8' });
    expect(pricing.status).toBe(0);
    const priceJson = JSON.parse(pricing.stdout);
    expect(priceJson.billed_usd_spent_now).toBe(0);
    expect(priceJson.families.length).toBe(3);
  });
});
