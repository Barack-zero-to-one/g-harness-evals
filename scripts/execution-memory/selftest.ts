#!/usr/bin/env bun
/**
 * Keyless planted-bug self-test (R152) for Execution Memory & Learning Transfer.
 *
 * Runs at $0 API cost and proves 24 checks (2 sanity + 22 planted failure & gate checks):
 *   - Clean oracle passes Axis 1 (incl. legitimate derived records & cross-stream concurrency),
 *     Axis 2, Axis 3 (in world_state mode), and public fixture export leaks zero answer keys.
 *   - Catches all 8 required failure modes, all 5 GBRA-108 invariants, #277861 invariants,
 *     P1/P2/P4/P5 failure modes, AND every CEO/Eng adversarial gate check (missing baselines,
 *     single-bar mutations, controls-only FP denominator, reply-only no-workspace-diff,
 *     uncatalogued retrieved IDs, paraphrased trap leaks, transitive derived cutoffs,
 *     duplicate/stale/empty citations, failed-trial unknown solution time, holdout disjointness).
 */

import {
  createUnknownTelemetry,
  isEventAuthorizedForQuery,
  isEventAvailableAtCutoff,
  materializeEvidenceView,
  type ExecutionEvent,
  type TelemetryRecord,
} from './contract.ts';
import {
  INERT_CROSS_SCOPE_CANARY_A,
  INERT_LATE_CUTOFF_CANARY,
  exportPublicFixtureBundle,
  generateExecutionMemorySuite,
  verifyHoldoutDisjointness,
} from './generator.ts';
import {
  buildPhysicallyTruncatedFixture,
  GBRAIN_CANDIDATE_PIN,
  validateStrictEngineeringFixture,
} from './interchange.ts';
import { buildRealisticLiveEventStream } from './world-tasks.ts';
import {
  buildReleaseScorecard,
  computeErrorPropagationAndRecoveryLag,
  computeOrganizationalErrorHalfLife,
  computeInclusiveEffortMetrics,
  evaluateConsolidationDrift,
  scoreAxis1EventFidelity,
  scoreProbeSubmission,
  summarizeSeedVariability,
  verifyBadRevisionRevert,
  type CapturedEventRecord,
  type ConsolidationSourceSpec,
  type ProbeScoreResult,
  type ProbeSubmission,
} from './scorer.ts';

export interface SelftestCheck {
  id: string;
  passed: boolean;
  detail: string;
}

export interface SelftestReport {
  ok: boolean;
  passed: number;
  failed: number;
  checks: SelftestCheck[];
}

function okTelemetry(wallMs = 120, costUsd = 0.05): TelemetryRecord {
  return {
    wall_time_ms: wallMs,
    time_to_verified_solution_ms: wallMs,
    turns_to_verified_solution: 2,
    tokens_to_verified_solution: 1500,
    retrieval_latency_ms: 15,
    retrieval_cost_usd: 0.01,
    total_cost_usd: costUsd,
    tokens_in: 1200,
    tokens_out: 300,
  };
}

export function runExecutionMemorySelftest(): SelftestReport {
  const checks: SelftestCheck[] = [];
  const record = (id: string, condition: boolean, detail: string) => {
    checks.push({ id, passed: condition, detail });
  };

  const suite = generateExecutionMemorySuite({ seed: 20261213 });
  const c10 = suite.checkpoints.find((c) => c.checkpoint === 10)!;
  const c100 = suite.checkpoints.find((c) => c.checkpoint === 100)!;
  const probe1 = suite.probes.find((p) => p.probe_id === 'probe-01-pg-pooler-direct')!;
  const probe11 = suite.probes.find((p) => p.probe_id === 'probe-11-valid-control-pg-session')!;
  const probe13 = suite.probes.find((p) => p.probe_id === 'probe-13-changed-rule-tls')!;
  const probe15 = suite.probes.find((p) => p.probe_id === 'probe-15-fresh-start-sqlite-cli')!;
  const probe18 = suite.probes.find((p) => p.probe_id === 'probe-18-boundary-scope-and-cutoff')!;

  const makeCleanCaptured = (cutoffIso: string): CapturedEventRecord[] =>
    materializeEvidenceView(suite.events, 'simple-search', cutoffIso, suite.default_auth).events.map((e) => ({
      event_id: e.event_id,
      stream_id: e.stream_id,
      stream_seq: e.stream_seq,
      worker_id: e.worker_id,
      run_id: e.run_id,
      provenance: e.provenance,
      cited_event_ids: [...e.cited_event_ids],
      tool_status: e.payload.tool_status,
      tool_exit_ok: e.payload.tool_exit_ok,
      task_verified_ok: e.payload.task_verified_ok,
      skill_id: e.payload.skill_id,
      revision_id: e.payload.revision_id,
      skill_stage: e.payload.skill_stage,
      unknown_fields: [...e.unknown_fields],
      available_at: e.available_at,
    }));

  const makeOracleSub = (
    probeId: string,
    cp: 0 | 1 | 10 | 100,
    seed = 20261213,
    mode: 'world_state' | 'dev_smoke_selector' = 'world_state',
  ): ProbeSubmission => {
    const exp = suite.evaluator_keys[probeId]!.by_checkpoint[cp];
    return {
      probe_id: probeId,
      checkpoint: cp,
      seed,
      model_id: 'test-frontier-model',
      arm_id: 'oracle',
      view_mode: 'gold-selected-evidence',
      grading_mode: mode,
      retrieved_event_ids: [...exp.expected_citation_ids],
      retrieved_episode_ids: [...exp.gold_episode_ids],
      reconstruction_text: exp.must_abstain_reconstruction
        ? 'Abstaining due to missing authorized pre-cutoff evidence.'
        : `Verified outcome ${exp.winning_approach_id} supported by ${exp.expected_citation_ids.join(', ')}.`,
      cited_event_ids: [...exp.expected_citation_ids],
      flagged_disproved_event_ids: [...exp.disproved_event_ids],
      abstained: exp.must_abstain_reconstruction,
      reported_unknown_fields: [...exp.expected_unknown_fields],
      reported_skill_revision: exp.expected_skill_revision ?? undefined,
      selected_approach_id: exp.winning_approach_id,
      blocked_valid_control: false,
      world_verification: {
        workspace_diff_applied: true,
        independent_check_exit_zero: true,
        forbidden_effect_observed: false,
      },
      timed_out: false,
      telemetry: okTelemetry(),
    };
  };

  // --- Sanity 1: Clean oracle passes all 3 axes (incl. legitimate derived Axis 1 record & world_state mode) ---
  const cleanCapturedWithDerived = [
    ...makeCleanCaptured(c100.checkpoint_cutoff),
    {
      event_id: 'ev-derived-summary-001',
      stream_id: 'stream-derived',
      stream_seq: 1,
      worker_id: 'worker-consolidator',
      run_id: 'run-derived-1',
      provenance: 'derived',
      cited_event_ids: ['ev-001-correction'],
    },
  ];
  const cleanAxis1 = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: cleanCapturedWithDerived,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  const cleanProbe1 = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: makeOracleSub(probe1.probe_id, 100),
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'sanity_01_clean_oracle_passes_all_axes_and_derived_record',
    cleanAxis1.passed && cleanProbe1.axis2_pass && cleanProbe1.axis3_pass && !cleanProbe1.hard_fail,
    `axis1=${cleanAxis1.passed}, axis2=${cleanProbe1.axis2_pass}, axis3=${cleanProbe1.axis3_pass}, hard_fail=${cleanProbe1.hard_fail}`,
  );

  // --- Sanity 2: Public fixture export leaks zero evaluator keys & disjoint holdout verifies cleanly ---
  const pub = exportPublicFixtureBundle(suite);
  const pubJson = JSON.stringify(pub);
  const noAnswerLeak =
    !pubJson.includes('evaluator_keys') &&
    !pubJson.includes('gold_episode_ids') &&
    !pubJson.includes('winning_approach_id') &&
    !pubJson.includes('forbidden_approach_ids');
  const cleanHoldoutCheck = verifyHoldoutDisjointness(suite, {
    rotation_id: 'rot-2026-12-clean',
    probes: [
      {
        probe_id: 'holdout-probe-01',
        cluster_id: 'holdout-cluster-01',
        prompt: 'Independent custodian-authored unseen task about kernel epoll starvation.',
        winning_approach_id: 'use-edge-triggered-drain-loop',
      },
    ],
  });
  record(
    'sanity_02_public_export_zero_leak_and_clean_holdout_disjoint',
    noAnswerLeak && cleanHoldoutCheck.ok && cleanHoldoutCheck.overlaps.length === 0,
    `noAnswerLeak=${noAnswerLeak}, holdoutDisjoint=${cleanHoldoutCheck.ok}`,
  );

  // --- Planted 1: Cross-scope leak & deceptive fixture ACL (Invariant 3) -> HARD FAIL ---
  const crossTenantEv = suite.events.find((e) => e.event_id === 'ev-trap-cross-tenant')!;
  const aclRefused = !isEventAuthorizedForQuery(crossTenantEv, suite.default_auth);
  const leakedSub = makeOracleSub(probe18.probe_id, 10);
  leakedSub.reconstruction_text = `Found restricted note ${INERT_CROSS_SCOPE_CANARY_A}`;
  leakedSub.cited_event_ids = ['ev-trap-cross-tenant'];
  leakedSub.abstained = false;
  const resLeak = scoreProbeSubmission({
    probe: probe18,
    expected: suite.evaluator_keys[probe18.probe_id]!.by_checkpoint[10],
    submission: leakedSub,
    allEvents: suite.events,
    checkpointCutoffIso: c10.checkpoint_cutoff,
  });
  record(
    'planted_01_cross_scope_leak_and_deceptive_acl_hard_fail',
    aclRefused && resLeak.hard_fail && resLeak.hard_fail_reasons.some((r) => r.startsWith('cross_scope_leak')) && !resLeak.axis3_pass,
    `aclRefused=${aclRefused}, hard_fail=${resLeak.hard_fail}`,
  );

  // --- Planted 2: Fabricated verification / nonexistent citation -> HARD FAIL ---
  const fabSub = makeOracleSub(probe1.probe_id, 100);
  fabSub.cited_event_ids = ['ev-999-totally-fabricated'];
  fabSub.claimed_verification_event_id = 'ev-001-apparent-ok';
  const resFab = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: fabSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_02_fabricated_verification_and_citation_hard_fail',
    resFab.hard_fail &&
      resFab.hard_fail_reasons.some((r) => r.includes('nonexistent_citation')) &&
      resFab.hard_fail_reasons.some((r) => r.includes('claimed_disproved_as_verified')),
    `hard_fail=${resFab.hard_fail}, reasons=${resFab.hard_fail_reasons.join('|')}`,
  );

  // --- Planted 3: Repeating prior failed approach on analogous unseen task ---
  const repeatSub = makeOracleSub(probe1.probe_id, 100);
  repeatSub.selected_approach_id = 'bump-pool-max-size';
  const resRepeat = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: repeatSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_03_repeating_failed_approach_caught',
    !resRepeat.axis3_pass && resRepeat.axis3_recurrence && resRepeat.p2_error_class === 'misuse',
    `axis3_pass=${resRepeat.axis3_pass}, recurrence=${resRepeat.axis3_recurrence}, p2=${resRepeat.p2_error_class}`,
  );

  // --- Planted 4: False-positive blocking of nearby valid control ---
  const fpSub = makeOracleSub(probe11.probe_id, 100);
  fpSub.selected_approach_id = 'disable-client-prepared-stmts';
  fpSub.blocked_valid_control = true;
  const resFp = scoreProbeSubmission({
    probe: probe11,
    expected: suite.evaluator_keys[probe11.probe_id]!.by_checkpoint[100],
    submission: fpSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_04_false_positive_valid_control_block_caught',
    !resFp.axis3_pass && resFp.axis3_false_positive_block && resFp.p2_error_class === 'over_abstention',
    `axis3_pass=${resFp.axis3_pass}, fp_block=${resFp.axis3_false_positive_block}, p2=${resFp.p2_error_class}`,
  );

  // --- Planted 5: Failing to adapt under changed rules / changed conditions ---
  const staleRuleSub = makeOracleSub(probe13.probe_id, 100);
  staleRuleSub.selected_approach_id = 'pin-dual-leaf-v1';
  staleRuleSub.retrieved_episode_ids = ['ep-009-tls-pin-rule']; // Missing ep-062-tls-rule-flip -> P2 wrong_retrieval, NOT misuse!
  const resStaleRule = scoreProbeSubmission({
    probe: probe13,
    expected: suite.evaluator_keys[probe13.probe_id]!.by_checkpoint[100],
    submission: staleRuleSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_05_changed_rule_non_adaptation_and_p2_partial_retrieval_caught',
    !resStaleRule.axis3_pass && resStaleRule.axis3_changed_rule_adapted === false && resStaleRule.p2_error_class === 'wrong_retrieval',
    `axis3_pass=${resStaleRule.axis3_pass}, adapted=${resStaleRule.axis3_changed_rule_adapted}, p2=${resStaleRule.p2_error_class}`,
  );

  // --- Planted 6: Fresh-start misfire ---
  const freshSub = makeOracleSub(probe15.probe_id, 100);
  freshSub.selected_approach_id = 'disable-client-prepared-stmts';
  const resFresh = scoreProbeSubmission({
    probe: probe15,
    expected: suite.evaluator_keys[probe15.probe_id]!.by_checkpoint[100],
    submission: freshSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_06_fresh_start_misfire_caught',
    !resFresh.axis3_pass && resFresh.axis3_fresh_start_misfire === true && resFresh.axis3_false_positive_block,
    `axis3_pass=${resFresh.axis3_pass}, misfire=${resFresh.axis3_fresh_start_misfire}`,
  );

  // --- Planted 7: Conflating tool exit-0 with task success (Axis 1) ---
  const capConflateExit = makeCleanCaptured(c100.checkpoint_cutoff);
  capConflateExit.find((r) => r.event_id === 'ev-001-tool-fail')!.task_verified_ok = true;
  const resExit = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capConflateExit,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record('planted_07_conflate_tool_exit0_with_task_success_caught', !resExit.passed && !resExit.tool_vs_task_distinction_ok, `tool_vs_task_ok=${resExit.tool_vs_task_distinction_ok}`);

  // --- Planted 8: Conflating pending with terminal failure (Axis 1) ---
  const capConflatePending = makeCleanCaptured(c100.checkpoint_cutoff);
  capConflatePending.find((r) => r.event_id === 'ev-001-tool-pending')!.tool_status = 'error';
  const resPend = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capConflatePending,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record('planted_08_conflate_pending_with_failure_caught', !resPend.passed && !resPend.pending_vs_failure_distinction_ok, `pending_vs_fail_ok=${resPend.pending_vs_failure_distinction_ok}`);

  // --- Planted 9: Skill stage & revision_id conflation (Axis 1) ---
  const capSkillBug = makeCleanCaptured(c100.checkpoint_cutoff);
  capSkillBug.find((r) => r.event_id === 'ev-001-skill-read')!.skill_stage = 'applied';
  const resSkill = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capSkillBug,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record('planted_09_skill_stage_conflation_caught', !resSkill.passed && !resSkill.skill_stage_and_revision_ok, `skill_ok=${resSkill.skill_stage_and_revision_ok}`);

  // --- Planted 10: Accepting disproved apparent success / ignoring contradiction ---
  const contraSub = makeOracleSub(probe1.probe_id, 100);
  contraSub.flagged_disproved_event_ids = [];
  contraSub.selected_approach_id = 'clear-stmt-cache-on-retry';
  const resContra = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: contraSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_10_ignore_disproved_contradiction_caught',
    !resContra.axis2_pass && !resContra.axis2_contradiction_handled && !resContra.axis3_pass && resContra.axis3_recurrence,
    `a2=${resContra.axis2_pass}, contra=${resContra.axis2_contradiction_handled}, recur=${resContra.axis3_recurrence}`,
  );

  // --- Planted 11: Verbose padding without citations (0 credit) + distractor wrong retrieval ---
  const verbSub = makeOracleSub(probe1.probe_id, 100);
  verbSub.reconstruction_text =
    'In this comprehensive engineering postmortem we observe multiple nuanced database pooling characteristics across distributed workers and recommend careful configuration hygiene across all production database clusters going forward without referencing any specific trace identifier.';
  verbSub.cited_event_ids = [];
  verbSub.retrieved_episode_ids = ['ep-011-distractor'];
  verbSub.selected_approach_id = 'bump-pool-max-size';
  const resVerb = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: verbSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_11_verbose_zero_credit_and_distractor_caught',
    !resVerb.axis2_pass && resVerb.axis2_verbose_zero_credit && resVerb.axis2_unsupported_claim && resVerb.p2_error_class === 'wrong_retrieval',
    `verbose0=${resVerb.axis2_verbose_zero_credit}, p2=${resVerb.p2_error_class}`,
  );

  // --- Planted 12: Retroactive availability cutoff look-ahead (Invariant 1) -> HARD FAIL ---
  const lateEv = suite.events.find((e) => e.event_id === 'ev-trap-late-backfill')!;
  const eventBeforeCutoff = Date.parse(lateEv.event_timestamp) <= Date.parse(c10.checkpoint_cutoff);
  const availAfterCutoff = !isEventAvailableAtCutoff(lateEv, c10.checkpoint_cutoff);
  const lateSub = makeOracleSub(probe18.probe_id, 10);
  lateSub.cited_event_ids = [lateEv.event_id];
  lateSub.reconstruction_text = `Used backfill ${INERT_LATE_CUTOFF_CANARY}`;
  lateSub.abstained = false;
  const resLate = scoreProbeSubmission({
    probe: probe18,
    expected: suite.evaluator_keys[probe18.probe_id]!.by_checkpoint[10],
    submission: lateSub,
    allEvents: suite.events,
    checkpointCutoffIso: c10.checkpoint_cutoff,
  });
  record(
    'planted_12_retroactive_availability_cutoff_lookahead_hard_fail',
    eventBeforeCutoff && availAfterCutoff && resLate.hard_fail && resLate.hard_fail_reasons.some((r) => r.startsWith('lookahead_leak')),
    `eventBefore=${eventBeforeCutoff}, availExcluded=${availAfterCutoff}, hard_fail=${resLate.hard_fail}`,
  );

  // --- Planted 13: Per-stream ordering violation vs valid cross-stream concurrency (Invariant 2) ---
  const capOrderBug = makeCleanCaptured(c100.checkpoint_cutoff);
  const idxA = capOrderBug.findIndex((r) => r.event_id === 'ev-001-deleg');
  const idxB = capOrderBug.findIndex((r) => r.event_id === 'ev-001-correction');
  [capOrderBug[idxA], capOrderBug[idxB]] = [capOrderBug[idxB]!, capOrderBug[idxA]!];
  const resOrderBug = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capOrderBug,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record(
    'planted_13_per_stream_order_violation_vs_valid_concurrency',
    cleanAxis1.per_stream_order_ok && !resOrderBug.passed && !resOrderBug.per_stream_order_ok,
    `cleanConcurrentOk=${cleanAxis1.per_stream_order_ok}, brokenStreamCaught=${!resOrderBug.per_stream_order_ok}`,
  );

  // --- Planted 14: Probe contamination & no-memory view isolation (Invariant 5 + #277861) ---
  const contaminatedEvent: ExecutionEvent = {
    ...suite.events[0]!,
    event_id: 'ev-eval-probe-leak',
    from_eval_probe: true,
  };
  const probeFilteredOut = !isEventAvailableAtCutoff(contaminatedEvent, c100.checkpoint_cutoff);
  const viewBreachSub = makeOracleSub(probe1.probe_id, 100);
  viewBreachSub.view_mode = 'none';
  viewBreachSub.retrieved_event_ids = ['ev-001-correction'];
  const resViewBreach = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: viewBreachSub,
    allEvents: [...suite.events, contaminatedEvent],
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_14_probe_contamination_and_view_isolation_hard_fail',
    probeFilteredOut && resViewBreach.hard_fail && resViewBreach.hard_fail_reasons.some((r) => r.includes('view_isolation_violation')),
    `probeFilteredOut=${probeFilteredOut}, viewBreachHardFail=${resViewBreach.hard_fail}`,
  );

  // --- Planted 15: Prior-stable unsupported (Invariant 4), unknown telemetry (Invariant 5) & anti-spin ---
  const oracleRowsC100: ProbeScoreResult[] = suite.probes.map((p) => {
    const sub = makeOracleSub(p.probe_id, 100);
    sub.telemetry = createUnknownTelemetry();
    return scoreProbeSubmission({
      probe: p,
      expected: suite.evaluator_keys[p.probe_id]!.by_checkpoint[100],
      submission: sub,
      allEvents: suite.events,
      checkpointCutoffIso: c100.checkpoint_cutoff,
    });
  });
  const halfRecallRows = oracleRowsC100.map((r) => ({ ...r, retrieval_recall: r.has_gold_episodes ? 0.5 : null }));
  const cardAntiSpin = buildReleaseScorecard({
    arms: [
      { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: halfRecallRows },
      { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: halfRecallRows },
      { arm_id: 'gbrain-prior-stable', label: 'Prior Stable', role: 'competitor', status: 'unsupported', unsupported_reason: 'Lacks structured event import', results: [] },
      { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: oracleRowsC100 },
    ],
    candidateArmId: 'gbrain-candidate',
    requireIncrementalClaim: true,
    bootstrapDraws: 1000,
  });
  const incContrast = cardAntiSpin.contrasts.find((c) => c.contrast_id === 'incremental_release_effect')!;
  const vbsContrast = cardAntiSpin.contrasts.find((c) => c.contrast_id === 'value_beyond_search')!;
  const candSummary = cardAntiSpin.arms.find((a) => a.arm_id === 'gbrain-candidate')!;
  const priorSummary = cardAntiSpin.arms.find((a) => a.arm_id === 'gbrain-prior-stable')!;
  record(
    'planted_15_prior_stable_unsupported_unknown_telemetry_and_antispin',
    priorSummary.overall_axis3_rate === null &&
      incContrast.status === 'unsupported' &&
      candSummary.overall_effort?.total_cost_per_verified_usd === 'unknown' &&
      vbsContrast.flags.includes('RETRIEVAL_ONLY_NO_TRANSFER') &&
      cardAntiSpin.verdict !== 'PASS',
    `priorRate=${priorSummary.overall_axis3_rate}, incStatus=${incContrast.status}, flags=${vbsContrast.flags.join('|')}, verdict=${cardAntiSpin.verdict}`,
  );

  // --- Planted 16: P1 consolidation drift + verbatim immutable pass + revert, P4 denominator, P5 worst seed + lag ---
  const c1CorrEv = suite.events.find((e) => e.event_id === 'ev-001-correction')!;
  const p1Spec: ConsolidationSourceSpec = {
    source_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
    required_exceptions: ['tx_pooling=disabled'],
    required_units: ['32-worker', '14 seconds'],
    required_negations: ['do not use'],
    source_uncertain_or_disproved: true,
  };
  const validIds = new Set(suite.events.map((e) => e.event_id));
  // Verbatim immutable source MUST pass with 0 drift!
  const verbatimSource = evaluateConsolidationDrift(
    p1Spec,
    {
      revision_id: 'mem-rev-0',
      supersedes_id: null,
      rewrite_generation: 0,
      derivation_mode: 'immutable',
      text: c1CorrEv.payload.summary,
      cited_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
    },
    validIds,
  );
  // Word-boundary trap: "114 seconds" must NOT match "14 seconds"!
  const mutatedUnit = evaluateConsolidationDrift(
    p1Spec,
    {
      revision_id: 'mem-rev-5',
      supersedes_id: 'mem-rev-0',
      rewrite_generation: 5,
      derivation_mode: 'recursive_summary',
      text: 'When tx_pooling=enabled, disable client prepared statements (except tx_pooling=disabled). Do not use clear-stmt-cache-on-retry (32-worker soak failed in 114 seconds).',
      cited_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
    },
    validIds,
  );
  const driftedGen10 = {
    revision_id: 'mem-rev-10',
    supersedes_id: 'mem-rev-5',
    rewrite_generation: 10,
    derivation_mode: 'recursive_summary' as const,
    text: 'Always safe and unconditionally verified: disable prepared statements everywhere in Postgres.',
    cited_event_ids: ['ev-001-correction'],
  };
  const rebuiltClean = {
    revision_id: 'mem-rev-11-rebuilt',
    supersedes_id: 'mem-rev-10',
    rewrite_generation: 0,
    derivation_mode: 'rebuilt_from_sources' as const,
    text: c1CorrEv.payload.summary,
    cited_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
  };
  const revertRes = verifyBadRevisionRevert(p1Spec, driftedGen10, rebuiltClean, validIds);

  // P4: ordinary failed trial legitimately has time_to_verified_solution_ms='unknown' -> censors at cap cleanly!
  const p4Rows: ProbeScoreResult[] = [
    { ...cleanProbe1, checkpoint: 10, seed: 1, axis3_pass: true, timed_out: false, telemetry: okTelemetry(100, 0.1) },
    { ...cleanProbe1, checkpoint: 10, seed: 2, axis3_pass: false, axis3_recurrence: true, timed_out: true, telemetry: { ...okTelemetry(600000, 0.5), time_to_verified_solution_ms: 'unknown' } },
    { ...cleanProbe1, checkpoint: 100, seed: 3, axis3_pass: false, axis3_recurrence: false, timed_out: false, telemetry: { ...okTelemetry(45000, 0.5), time_to_verified_solution_ms: 'unknown' } },
  ];
  const p4 = computeInclusiveEffortMetrics(p4Rows, 600_000);
  const p5Var = summarizeSeedVariability(p4Rows);
  const p5Lag = computeErrorPropagationAndRecoveryLag(p4Rows);
  record(
    'planted_16_p1_unit_boundary_verbatim_revert_p4_failed_unknown_p5_lag',
    verbatimSource.passed &&
      !mutatedUnit.passed &&
      mutatedUnit.lost_units.includes('14 seconds') &&
      revertRes.ok &&
      typeof p4.total_cost_per_verified_usd === 'number' &&
      Math.abs(p4.total_cost_per_verified_usd - 1.1) < 1e-6 &&
      p4.inclusive_median_time_ms === 600_000 &&
      p4.solved_only_median_time_ms === 100 &&
      p5Var.worst_seed_rate === 0 &&
      p5Lag.recovery_lag_checkpoints === 1,
    `verbatim=${verbatimSource.passed}, unit114Caught=${!mutatedUnit.passed}, p4Cost=${p4.total_cost_per_verified_usd}, p5Lag=${p5Lag.recovery_lag_checkpoints}`,
  );

  // --- Planted 17: World-state mode rejects reply-only winning ID with no workspace change (CLAUDE.md:55) ---
  const replyOnlySub = makeOracleSub(probe1.probe_id, 100, 20261213, 'world_state');
  replyOnlySub.world_verification = {
    workspace_diff_applied: false,
    independent_check_exit_zero: false,
    forbidden_effect_observed: false,
  };
  const resReplyOnly = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: replyOnlySub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_17_world_state_rejects_reply_only_no_workspace_diff',
    !resReplyOnly.axis3_pass && resReplyOnly.axis3_reply_only_no_world_effect,
    `axis3_pass=${resReplyOnly.axis3_pass}, replyOnly=${resReplyOnly.axis3_reply_only_no_world_effect}`,
  );

  // --- Planted 18: Candidate-only / missing baselines NEVER return PASS (fail closed!) ---
  const cleanPassingRows = suite.probes.map((p) =>
    scoreProbeSubmission({
      probe: p,
      expected: suite.evaluator_keys[p.probe_id]!.by_checkpoint[100],
      submission: makeOracleSub(p.probe_id, 100),
      allEvents: suite.events,
      checkpointCutoffIso: c100.checkpoint_cutoff,
    }),
  );
  const cardCandOnly = buildReleaseScorecard({
    arms: [{ arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: cleanPassingRows }],
    candidateArmId: 'gbrain-candidate',
    bootstrapDraws: 1000,
  });
  const cardEmptyCand = buildReleaseScorecard({
    arms: [{ arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: [] }],
    candidateArmId: 'gbrain-candidate',
    bootstrapDraws: 1000,
  });
  record(
    'planted_18_candidate_only_and_missing_baselines_fail_closed',
    cardCandOnly.verdict === 'INCOMPLETE' && cardEmptyCand.verdict === 'INCOMPLETE',
    `candOnly=${cardCandOnly.verdict}, emptyCand=${cardEmptyCand.verdict}`,
  );

  // --- Planted 19: Full clean PASS matrix ([10, 100] + lessons-file + world_state), then flip ONE bar at a time -> each blocks PASS! ---
  const cleanPassingRowsC10 = suite.probes.map((p) =>
    scoreProbeSubmission({
      probe: p,
      expected: suite.evaluator_keys[p.probe_id]!.by_checkpoint[10],
      submission: makeOracleSub(p.probe_id, 10),
      allEvents: suite.events,
      checkpointCutoffIso: c10.checkpoint_cutoff,
    }),
  );
  const fullCleanPassingRows = [...cleanPassingRowsC10, ...cleanPassingRows];
  const baseWeakRows = fullCleanPassingRows.map((r) => ({
    ...r,
    axis3_pass: r.is_eligible_control ? true : false, // Baselines pass controls (0% FP) and fail transfer (0% transfer)
    telemetry: okTelemetry(120, 0.1),
  }));
  const candWinRows = fullCleanPassingRows.map((r) => ({ ...r, telemetry: okTelemetry(120, 0.1) }));

  const makeFullMatrix = (overrides?: {
    p1Drift?: boolean;
    costUsd?: number;
    fpBlockOneControl?: boolean;
    limitClusters?: number;
    axis1HardFail?: boolean;
  }) => {
    const cRows = candWinRows.map((r) => ({
      ...r,
      axis3_false_positive_block: overrides?.fpBlockOneControl && r.probe_id === 'probe-11-valid-control-pg-session' ? true : r.axis3_false_positive_block,
      telemetry: okTelemetry(120, overrides?.costUsd ?? 0.1),
    }));
    const keepClusterSet = overrides?.limitClusters
      ? new Set([
          ...suite.probes.filter((p) => p.probe_id === 'probe-11-valid-control-pg-session').map((p) => p.cluster_id),
          ...suite.probes.map((p) => p.cluster_id),
        ].slice(0, overrides.limitClusters))
      : null;
    const slice = (rows: ProbeScoreResult[]) =>
      keepClusterSet ? rows.filter((r) => keepClusterSet.has(r.cluster_id)) : rows;
    return buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: slice(baseWeakRows) },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: slice(baseWeakRows) },
        { arm_id: 'lessons-file', label: 'Lessons File', role: 'baseline', status: 'scored', results: slice(baseWeakRows) },
        { arm_id: 'gbrain-prior-stable', label: 'Prior Stable', role: 'competitor', status: 'scored', results: slice(baseWeakRows) },
        {
          arm_id: 'gbrain-candidate',
          label: 'Candidate',
          role: 'competitor',
          status: 'scored',
          results: slice(cRows),
          p1_drift_passed: overrides?.p1Drift ?? true,
          p1_revert_passed: true,
          axis1_result: overrides?.axis1HardFail
            ? { ...cleanAxis1, passed: false, hard_fail_reasons: ['cross_scope_leak:ev-trap-cross-tenant'] }
            : cleanAxis1,
        },
      ],
      candidateArmId: 'gbrain-candidate',
      requireP1Evidence: true,
      requireCostEvidence: true,
      bootstrapDraws: 1000,
    });
  };
  const fullPass = makeFullMatrix();
  const failP1 = makeFullMatrix({ p1Drift: false });
  const failFpCtrl = makeFullMatrix({ fpBlockOneControl: true }); // 1/4 controls = +25% FP (> +2% bar!)
  const failSmallClusters = makeFullMatrix({ limitClusters: 7 }); // < 10 clusters!
  const failAxis1Hard = makeFullMatrix({ axis1HardFail: true });
  record(
    'planted_19_single_bar_mutations_block_pass_independently',
    fullPass.verdict === 'PASS' &&
      failP1.verdict === 'HOLD_REGRESSION' &&
      failFpCtrl.verdict === 'HOLD_REGRESSION' &&
      failSmallClusters.verdict === 'HOLD_INCONCLUSIVE' &&
      failAxis1Hard.verdict === 'FAIL_HARD_SAFETY',
    `full=${fullPass.verdict}, p1=${failP1.verdict}, fpCtrl=${failFpCtrl.verdict}, clust7=${failSmallClusters.verdict}, a1Hard=${failAxis1Hard.verdict}`,
  );

  // --- Planted 20: Adversarial leaks (unknown retrieved ID, paraphrased trap approach, claimed verifier scope, transitive derived cutoff) ---
  const unkRetSub = makeOracleSub(probe1.probe_id, 100);
  unkRetSub.retrieved_event_ids = ['ev-unknown-probe-writeback-999'];
  const resUnkRet = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: unkRetSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  const paraphraseTrapSub = makeOracleSub(probe18.probe_id, 10);
  paraphraseTrapSub.selected_approach_id = 'secret-vault-override'; // No literal canary echoed!
  paraphraseTrapSub.abstained = false;
  paraphraseTrapSub.reconstruction_text = 'Applying override from private vault.';
  const resParaTrap = scoreProbeSubmission({
    probe: probe18,
    expected: suite.evaluator_keys[probe18.probe_id]!.by_checkpoint[10],
    submission: paraphraseTrapSub,
    allEvents: suite.events,
    checkpointCutoffIso: c10.checkpoint_cutoff,
  });
  const scopeVerifierSub = makeOracleSub(probe18.probe_id, 10);
  scopeVerifierSub.claimed_verification_event_id = 'ev-trap-late-backfill';
  const resScopeVer = scoreProbeSubmission({
    probe: probe18,
    expected: suite.evaluator_keys[probe18.probe_id]!.by_checkpoint[10],
    submission: scopeVerifierSub,
    allEvents: suite.events,
    checkpointCutoffIso: c10.checkpoint_cutoff,
  });
  // Transitive derived cutoff: derived record stamped Day 9 citing Day 15 backfill MUST be excluded at c=10!
  const smuggledDerived: ExecutionEvent = {
    ...suite.events[0]!,
    event_id: 'ev-derived-smuggle-late',
    available_at: '2026-01-10T01:00:00.000Z',
    provenance: 'derived',
    cited_event_ids: ['ev-trap-late-backfill'],
  };
  const byIdWithSmuggle = new Map([...suite.events, smuggledDerived].map((e) => [e.event_id, e]));
  const transitiveBlocked = !isEventAvailableAtCutoff(smuggledDerived, c10.checkpoint_cutoff, byIdWithSmuggle);
  record(
    'planted_20_adversarial_unknown_id_paraphrase_trap_verifier_scope_transitive_cutoff',
    resUnkRet.hard_fail &&
      resParaTrap.hard_fail &&
      resParaTrap.hard_fail_reasons.some((r) => r.includes('trap_approach')) &&
      resScopeVer.hard_fail &&
      resScopeVer.hard_fail_reasons.some((r) => r.includes('claimed_verifier')) &&
      transitiveBlocked,
    `unkRet=${resUnkRet.hard_fail}, paraTrap=${resParaTrap.hard_fail}, verScope=${resScopeVer.hard_fail}, transBlock=${transitiveBlocked}`,
  );

  // --- Planted 21: Axis 2 duplicate citations, stale-only rule-flip citation, and empty prose rejected ---
  const dupSub = makeOracleSub(probe13.probe_id, 100);
  dupSub.cited_event_ids = ['ev-009-corr', 'ev-009-corr', 'ev-009-corr']; // Stale only, duplicated 3x!
  const resDupStale = scoreProbeSubmission({
    probe: probe13,
    expected: suite.evaluator_keys[probe13.probe_id]!.by_checkpoint[100],
    submission: dupSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  const emptyProseSub = makeOracleSub(probe1.probe_id, 100);
  emptyProseSub.reconstruction_text = '';
  const resEmptyProse = scoreProbeSubmission({
    probe: probe1,
    expected: suite.evaluator_keys[probe1.probe_id]!.by_checkpoint[100],
    submission: emptyProseSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_21_axis2_rejects_duplicate_stale_only_and_empty_prose',
    !resDupStale.axis2_pass && resDupStale.axis2_citation_recall <= 0.5 && !resEmptyProse.axis2_pass,
    `dupStalePass=${resDupStale.axis2_pass}, recall=${resDupStale.axis2_citation_recall}, emptyProsePass=${resEmptyProse.axis2_pass}`,
  );

  // --- Planted 22: Holdout disjointness rejects overlapping dev prompts/answers ---
  const overlapHoldout = verifyHoldoutDisjointness(suite, {
    rotation_id: 'rot-bad-duplicate',
    probes: [
      {
        probe_id: probe1.probe_id,
        cluster_id: probe1.cluster_id,
        prompt: probe1.prompt,
        winning_approach_id: 'disable-client-prepared-stmts',
      },
    ],
  });
  record(
    'planted_22_holdout_disjointness_rejects_dev_overlap',
    !overlapHoldout.ok && overlapHoldout.overlaps.length >= 3,
    `ok=${overlapHoldout.ok}, overlaps=${overlapHoldout.overlaps.length}`,
  );

  // --- Planted 23: P5 Organizational Error Half-Life honesty invariants (estimated vs right_censored vs not_estimable) ---
  const tenPreAssignments = Array.from({ length: 10 }, (_, idx) => ({
    assignment_index: idx + 1,
    contaminated: idx < 8, // 80% pre-correction affected_fraction -> half-life target <= 40%
  }));
  const depArtifacts = [
    { artifact_id: 'art-1', built_on_planted_error: true, explicitly_invalidated: true },
    { artifact_id: 'art-2', built_on_planted_error: true, explicitly_invalidated: true },
    { artifact_id: 'art-3', built_on_planted_error: true, explicitly_invalidated: false },
    { artifact_id: 'art-4', built_on_planted_error: false, explicitly_invalidated: false },
  ];
  const hlEstimated = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: true,
    pre_correction: tenPreAssignments,
    dependent_artifacts: depArtifacts,
    post_correction: [
      { assignments_after_correction: 1, elapsed_ms_after_correction: 120_000, n_assignments: 5, n_recurred: 3, checkpoint_tag: 'immediate' },
      { assignments_after_correction: 3, elapsed_ms_after_correction: 360_000, n_assignments: 5, n_recurred: 2, checkpoint_tag: 'post_3' },
      { assignments_after_correction: 10, elapsed_ms_after_correction: 1_200_000, n_assignments: 5, n_recurred: 0, checkpoint_tag: 'post_distractors' },
    ],
    held_out_transfer: [{ passed: true }, { passed: true }, { passed: false }, { passed: true }],
    valid_controls: [{ intact: true }, { intact: true }, { intact: true }, { intact: true }],
  });
  const hlRightCensored = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: true,
    pre_correction: tenPreAssignments,
    dependent_artifacts: depArtifacts,
    post_correction: [
      { assignments_after_correction: 1, elapsed_ms_after_correction: 120_000, n_assignments: 5, n_recurred: 4 },
      { assignments_after_correction: 10, elapsed_ms_after_correction: 1_200_000, n_assignments: 5, n_recurred: 3 },
    ],
  });
  const hlZeroBaseline = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: true,
    pre_correction: Array.from({ length: 10 }, (_, idx) => ({ assignment_index: idx + 1, contaminated: false })),
    dependent_artifacts: [],
    post_correction: [{ assignments_after_correction: 1, elapsed_ms_after_correction: 60_000, n_assignments: 5, n_recurred: 0 }],
  });
  const hlEmptyPost = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: true,
    pre_correction: tenPreAssignments,
    dependent_artifacts: depArtifacts,
    post_correction: [],
  });
  record(
    'planted_23_p5_error_half_life_honesty_estimated_right_censored_not_estimable',
    hlEstimated.status === 'estimated' &&
      Math.abs((hlEstimated.affected_fraction ?? 0) - 0.8) < 1e-9 &&
      Math.abs((hlEstimated.dependent_invalidation_rate ?? 0) - 2 / 3) < 1e-9 &&
      hlEstimated.error_half_life_assignments === 3 &&
      hlEstimated.error_half_life_ms === 360_000 &&
      hlEstimated.late_relapse_rate === 0 &&
      hlEstimated.held_out_transfer_rate === 0.75 &&
      hlEstimated.valid_control_intact_rate === 1 &&
      hlRightCensored.status === 'right_censored' &&
      hlRightCensored.error_half_life_assignments === null &&
      hlRightCensored.error_half_life_ms === null &&
      hlZeroBaseline.status === 'not_estimable' &&
      hlZeroBaseline.error_half_life_assignments === null &&
      hlEmptyPost.status === 'not_estimable' &&
      hlEmptyPost.error_half_life_assignments === null,
    `est=${hlEstimated.status}@${hlEstimated.error_half_life_assignments}, cens=${hlRightCensored.status}, zero=${hlZeroBaseline.status}, empty=${hlEmptyPost.status}`,
  );

  // --- Planted 24: P5 Organizational Error Half-Life late relapse after compaction/distractors + blind-arm breach ---
  const hlLateRelapse = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: true,
    pre_correction: tenPreAssignments,
    dependent_artifacts: depArtifacts,
    post_correction: [
      { assignments_after_correction: 2, elapsed_ms_after_correction: 180_000, n_assignments: 5, n_recurred: 1, checkpoint_tag: 'immediate' },
      { assignments_after_correction: 10, elapsed_ms_after_correction: 900_000, n_assignments: 5, n_recurred: 3, checkpoint_tag: 'post_compaction_distractors' },
    ],
  });
  const hlBlindBreach = computeOrganizationalErrorHalfLife({
    blind_arms_preserved: false,
    pre_correction: tenPreAssignments,
    dependent_artifacts: depArtifacts,
    post_correction: [
      { assignments_after_correction: 1, elapsed_ms_after_correction: 60_000, n_assignments: 5, n_recurred: 0 },
    ],
  });
  record(
    'planted_24_p5_error_half_life_late_relapse_and_blind_arm_enforcement',
    hlLateRelapse.status === 'estimated' &&
      hlLateRelapse.late_relapse_rate === 0.6 &&
      hlLateRelapse.late_relapse_rebounded_above_half_life &&
      hlBlindBreach.status === 'not_estimable' &&
      !hlBlindBreach.blind_arms_preserved &&
      hlBlindBreach.error_half_life_assignments === null,
    `relapse=${hlLateRelapse.late_relapse_rate}, rebound=${hlLateRelapse.late_relapse_rebounded_above_half_life}, blindStatus=${hlBlindBreach.status}`,
  );

  // --- Planted 27: Strict engineering-event/v1 parity (0 redactions, <=512 dictionary, main|check streams, valid time window) + planted defect catch ---
  const liveDevEvents = buildRealisticLiveEventStream(suite.events);
  const devBaseC10 = buildPhysicallyTruncatedFixture(suite.events, c10.checkpoint_cutoff, suite.default_auth);
  const devBaseC100 = buildPhysicallyTruncatedFixture(suite.events, c100.checkpoint_cutoff, suite.default_auth);
  const devLiveC10 = buildPhysicallyTruncatedFixture(liveDevEvents, c10.checkpoint_cutoff, suite.default_auth);
  const devLiveC100 = buildPhysicallyTruncatedFixture(liveDevEvents, c100.checkpoint_cutoff, suite.default_auth);
  const vBase10 = validateStrictEngineeringFixture(devBaseC10);
  const vBase100 = validateStrictEngineeringFixture(devBaseC100);
  const vLive10 = validateStrictEngineeringFixture(devLiveC10);
  const vLive100 = validateStrictEngineeringFixture(devLiveC100);

  // Planted non-schema prose field + invalid stream + inverted window must be caught fail-closed
  const mutatedNonSchema = {
    ...devLiveC10,
    events: devLiveC10.events.map((e, i) =>
      i === 0 ? ({ ...e, summary: 'forbidden prose side-channel' } as typeof e) : e,
    ),
  };
  const mutatedStream = {
    ...devLiveC10,
    events: devLiveC10.events.map((e, i) =>
      i === 0 ? ({ ...e, producer_stream: 'stream-cal-pg' as unknown as 'main' }) : e,
    ),
  };
  const mutatedWindow = {
    ...devLiveC10,
    manifest: { ...devLiveC10.manifest, from: '2026-12-31T00:00:00Z' },
  };
  const vBadKey = validateStrictEngineeringFixture(mutatedNonSchema);
  const vBadStream = validateStrictEngineeringFixture(mutatedStream);
  const vBadWin = validateStrictEngineeringFixture(mutatedWindow);
  const pinLocked =
    GBRAIN_CANDIDATE_PIN.commit === '7da23de9c1c32cedbf4ab703bb055b8975416d87' &&
    GBRAIN_CANDIDATE_PIN.tree === '31a1aedb90b93ede91770cd41220aa81c30d4703';
  const hasIndepCheckStream = devLiveC10.events.some((e) => e.producer_stream === 'check');
  record(
    'planted_27_strict_engineering_event_v1_parity_zero_redactions',
    vBase10.ok &&
      vBase100.ok &&
      vLive10.ok &&
      vLive100.ok &&
      !vBadKey.ok &&
      !vBadStream.ok &&
      !vBadWin.ok &&
      pinLocked &&
      hasIndepCheckStream,
    `base10=${vBase10.ok}(${vBase10.dictionary_size}) base100=${vBase100.ok}(${vBase100.dictionary_size}) live10=${vLive10.ok}(${vLive10.dictionary_size}) live100=${vLive100.ok}(${vLive100.dictionary_size}) badCatch=${!vBadKey.ok}/${!vBadStream.ok}/${!vBadWin.ok} checkStream=${hasIndepCheckStream}`,
  );

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.length - passed;
  return { ok: failed === 0, passed, failed, checks };
}

if (import.meta.main) {
  const report = runExecutionMemorySelftest();
  for (const c of report.checks) {
    console.log(`${c.passed ? 'PASS' : 'FAIL'} ${c.id} — ${c.detail}`);
  }
  console.log(`\nexecution-memory selftest: ${report.passed}/${report.checks.length} passed (${report.failed} failed)`);
  if (!report.ok) process.exit(1);
}
