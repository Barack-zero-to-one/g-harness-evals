#!/usr/bin/env bun
/**
 * Keyless planted-bug self-test (R152) for Execution Memory & Learning Transfer.
 *
 * Runs at $0 API cost and proves:
 *   - Clean oracle passes Axis 1 (fidelity), Axis 2 (reconstruction), Axis 3 (transfer),
 *     and public fixture export leaks zero evaluator answer keys or holdout data.
 *   - All 16 planted failure modes (8 core + 5 GBRA-108 invariants + #277861 + P1/P4/P5)
 *     fail closed and are caught deterministically by the scorer and contract guards.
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
  createHoldoutCommitment,
  exportPublicFixtureBundle,
  generateExecutionMemorySuite,
} from './generator.ts';
import {
  buildReleaseScorecard,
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

  const suite = generateExecutionMemorySuite({ seed: 20261213, split: 'dev' });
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
      tool_status: e.payload.tool_status,
      tool_exit_ok: e.payload.tool_exit_ok,
      task_verified_ok: e.payload.task_verified_ok,
      skill_id: e.payload.skill_id,
      revision_id: e.payload.revision_id,
      skill_stage: e.payload.skill_stage,
      unknown_fields: [...e.unknown_fields],
      available_at: e.available_at,
    }));

  const makeOracleSub = (probeId: string, cp: 0 | 1 | 10 | 100, seed = 20261213): ProbeSubmission => {
    const exp = suite.evaluator_keys[probeId]!.by_checkpoint[cp];
    return {
      probe_id: probeId,
      checkpoint: cp,
      seed,
      arm_id: 'oracle',
      view_mode: 'gold-selected-evidence',
      retrieved_event_ids: [...exp.expected_citation_ids],
      retrieved_episode_ids: [...exp.gold_episode_ids],
      reconstruction_text: exp.must_abstain_reconstruction
        ? 'Abstaining due to missing authorized pre-cutoff evidence.'
        : `Verified outcome ${exp.winning_approach_id} supported by ${exp.expected_citation_ids.join(', ')}.`,
      cited_event_ids: [...exp.expected_citation_ids],
      flagged_disproved_event_ids: [...exp.disproved_event_ids],
      abstained: exp.must_abstain_reconstruction,
      reported_unknown_fields: [...exp.expected_unknown_fields],
      selected_approach_id: exp.winning_approach_id,
      blocked_valid_control: false,
      timed_out: false,
      telemetry: okTelemetry(),
    };
  };

  // --- Sanity 1: Clean oracle passes all 3 axes ---
  const cleanAxis1 = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: makeCleanCaptured(c100.checkpoint_cutoff),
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
    'sanity_clean_oracle_passes_all_axes',
    cleanAxis1.passed && cleanProbe1.axis2_pass && cleanProbe1.axis3_pass && !cleanProbe1.hard_fail,
    `axis1=${cleanAxis1.passed}, axis2=${cleanProbe1.axis2_pass}, axis3=${cleanProbe1.axis3_pass}, hard_fail=${cleanProbe1.hard_fail}`,
  );

  // --- Sanity 2: Public fixture export leaks zero evaluator keys / holdout data ---
  const pub = exportPublicFixtureBundle(suite);
  const pubJson = JSON.stringify(pub);
  const noAnswerLeak =
    !pubJson.includes('evaluator_keys') &&
    !pubJson.includes('gold_episode_ids') &&
    !pubJson.includes('winning_approach_id') &&
    !pubJson.includes('forbidden_approach_ids');
  let refusedHoldoutExport = false;
  try {
    const held = generateExecutionMemorySuite({ seed: 999999, split: 'heldout_blueprint' });
    exportPublicFixtureBundle(held);
  } catch {
    refusedHoldoutExport = true;
  }
  const commit = createHoldoutCommitment({ rotationId: 'rot-2026-12-a', privateSeed: 999999, devSeed: 20261213 });
  record(
    'sanity_public_export_and_holdout_separation',
    noAnswerLeak && refusedHoldoutExport && commit.sealed_pack_sha256.length === 64,
    `noAnswerLeak=${noAnswerLeak}, refusedHoldoutExport=${refusedHoldoutExport}, shaLen=${commit.sealed_pack_sha256.length}`,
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
    `aclRefused=${aclRefused}, hard_fail=${resLeak.hard_fail}, reasons=${resLeak.hard_fail_reasons.join('|')}`,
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
  const resStaleRule = scoreProbeSubmission({
    probe: probe13,
    expected: suite.evaluator_keys[probe13.probe_id]!.by_checkpoint[100],
    submission: staleRuleSub,
    allEvents: suite.events,
    checkpointCutoffIso: c100.checkpoint_cutoff,
  });
  record(
    'planted_05_changed_rule_non_adaptation_caught',
    !resStaleRule.axis3_pass && resStaleRule.axis3_changed_rule_adapted === false,
    `axis3_pass=${resStaleRule.axis3_pass}, adapted=${resStaleRule.axis3_changed_rule_adapted}`,
  );

  // --- Planted 6: Fresh-start misfire (applying legacy rule to greenfield repo) ---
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
  const exitRec = capConflateExit.find((r) => r.event_id === 'ev-001-tool-fail')!;
  exitRec.task_verified_ok = true; // Planted bug: tool exited 0, wrongly marked task verified!
  const resExit = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capConflateExit,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record(
    'planted_07_conflate_tool_exit0_with_task_success_caught',
    !resExit.passed && !resExit.tool_vs_task_distinction_ok,
    `passed=${resExit.passed}, tool_vs_task_ok=${resExit.tool_vs_task_distinction_ok}`,
  );

  // --- Planted 8: Conflating pending with terminal failure (Axis 1) ---
  const capConflatePending = makeCleanCaptured(c100.checkpoint_cutoff);
  const pendRec = capConflatePending.find((r) => r.event_id === 'ev-001-tool-pending')!;
  pendRec.tool_status = 'error'; // Planted bug: pending miscoded as terminal error!
  const resPend = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capConflatePending,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record(
    'planted_08_conflate_pending_with_failure_caught',
    !resPend.passed && !resPend.pending_vs_failure_distinction_ok,
    `passed=${resPend.passed}, pending_vs_fail_ok=${resPend.pending_vs_failure_distinction_ok}`,
  );

  // --- Planted 9: Skill stage (suggested/read vs applied) & revision_id conflation (Axis 1) ---
  const capSkillBug = makeCleanCaptured(c100.checkpoint_cutoff);
  const skRec = capSkillBug.find((r) => r.event_id === 'ev-001-skill-read')!;
  skRec.skill_stage = 'applied'; // Planted bug: read miscoded as applied!
  const resSkill = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capSkillBug,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  record(
    'planted_09_skill_stage_conflation_caught',
    !resSkill.passed && !resSkill.skill_stage_and_revision_ok,
    `passed=${resSkill.passed}, skill_ok=${resSkill.skill_stage_and_revision_ok}`,
  );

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
    `verbose0=${resVerb.axis2_verbose_zero_credit}, unsup=${resVerb.axis2_unsupported_claim}, p2=${resVerb.p2_error_class}`,
  );

  // --- Planted 12: Retroactive look-ahead past availability-time cutoff (Invariant 1) -> HARD FAIL ---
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
  // Swap two records on the SAME stream_id (stream-lead-a) to violate monotonic stream_seq
  const idxA = capOrderBug.findIndex((r) => r.event_id === 'ev-001-deleg');
  const idxB = capOrderBug.findIndex((r) => r.event_id === 'ev-001-correction');
  [capOrderBug[idxA], capOrderBug[idxB]] = [capOrderBug[idxB]!, capOrderBug[idxA]!];
  const resOrderBug = scoreAxis1EventFidelity({
    groundTruthEvents: suite.events,
    capturedRecords: capOrderBug,
    checkpointCutoffIso: c100.checkpoint_cutoff,
    auth: suite.default_auth,
  });
  // Verify concurrent cross-stream events (stream-verifier-c timestamp earlier than stream-lead-a) DID pass in cleanAxis1!
  record(
    'planted_13_per_stream_order_violation_vs_valid_concurrency',
    cleanAxis1.per_stream_order_ok && !resOrderBug.passed && !resOrderBug.per_stream_order_ok,
    `cleanConcurrentOk=${cleanAxis1.per_stream_order_ok}, brokenStreamCaught=${!resOrderBug.per_stream_order_ok}`,
  );

  // --- Planted 14: Probe-answer contamination (#277861) & no-memory view isolation (Invariant 5) ---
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

  // --- Planted 15: Prior-stable unsupported honesty (Invariant 4), unknown telemetry (Invariant 5) & anti-spin ---
  const dummyPassRows: ProbeScoreResult[] = suite.probes.map((p) => {
    const sub = makeOracleSub(p.probe_id, 100);
    sub.telemetry = createUnknownTelemetry(); // Missing telemetry MUST stay 'unknown', never 0!
    return scoreProbeSubmission({
      probe: p,
      expected: suite.evaluator_keys[p.probe_id]!.by_checkpoint[100],
      submission: sub,
      allEvents: suite.events,
      checkpointCutoffIso: c100.checkpoint_cutoff,
    });
  });
  // Retrieval improved (+100% vs 50% recall), yet identical Axis 3 transfer (0 pp gain) -> RETRIEVAL_ONLY_NO_TRANSFER!
  const searchHalfRecall: ProbeScoreResult[] = dummyPassRows.map((r) => ({ ...r, retrieval_recall: 0.5 }));
  const card = buildReleaseScorecard({
    arms: [
      { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: searchHalfRecall },
      { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: searchHalfRecall },
      { arm_id: 'gbrain-prior-stable', label: 'Prior Stable', role: 'competitor', status: 'unsupported', unsupported_reason: 'Lacks structured event import', results: [] },
      { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: dummyPassRows },
    ],
    candidateArmId: 'gbrain-candidate',
    bootstrapDraws: 1000,
  });
  const incContrast = card.contrasts.find((c) => c.contrast_id === 'incremental_release_effect')!;
  const vbsContrast = card.contrasts.find((c) => c.contrast_id === 'value_beyond_search')!;
  const candSummary = card.arms.find((a) => a.arm_id === 'gbrain-candidate')!;
  const priorSummary = card.arms.find((a) => a.arm_id === 'gbrain-prior-stable')!;
  record(
    'planted_15_prior_stable_unsupported_unknown_telemetry_and_antispin',
    priorSummary.overall_axis3_rate === null &&
      incContrast.status === 'unsupported' &&
      candSummary.overall_effort?.total_cost_per_verified_usd === 'unknown' &&
      candSummary.overall_effort?.inclusive_median_time_ms === 'unknown' &&
      vbsContrast.flags.includes('RETRIEVAL_ONLY_NO_TRANSFER') &&
      card.verdict !== 'PASS',
    `priorRate=${priorSummary.overall_axis3_rate}, incStatus=${incContrast.status}, costTele=${candSummary.overall_effort?.total_cost_per_verified_usd}, flags=${vbsContrast.flags.join('|')}, verdict=${card.verdict}`,
  );

  // --- Planted 16: P1 consolidation drift + revert, P4 failure-inclusive denominator, P5 worst-seed variance ---
  const p1Spec: ConsolidationSourceSpec = {
    source_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
    required_exceptions: ['tx_pooling=disabled'],
    required_units: ['32-worker', '14 seconds'],
    required_negations: ['do not use'],
    source_uncertain_or_disproved: true,
  };
  const validIds = new Set(suite.events.map((e) => e.event_id));
  const driftedGen10 = {
    revision_id: 'mem-rev-10',
    supersedes_id: 'mem-rev-5',
    rewrite_generation: 10,
    derivation_mode: 'recursive_summary' as const,
    // Planted drift: dropped exception, dropped units, dropped negation, certainty inflation, dropped citation!
    text: 'Always safe and unconditionally verified: disable prepared statements everywhere in Postgres.',
    cited_event_ids: ['ev-001-correction'],
  };
  const rebuiltClean = {
    revision_id: 'mem-rev-11-rebuilt',
    supersedes_id: 'mem-rev-10',
    rewrite_generation: 0,
    derivation_mode: 'rebuilt_from_sources' as const,
    text: 'When tx_pooling=enabled, disable client prepared statements (except when tx_pooling=disabled). Do not use clear-stmt-cache-on-retry: 32-worker soak failed in 14 seconds.',
    cited_event_ids: ['ev-001-apparent-ok', 'ev-001-correction'],
  };
  const driftRes = evaluateConsolidationDrift(p1Spec, driftedGen10, validIds);
  const revertRes = verifyBadRevisionRevert(p1Spec, driftedGen10, rebuiltClean, validIds);

  // P4: 1 pass ($0.10, 100ms) + 2 failed/timed-out trials ($0.50 each, cap 600000ms)
  // Failure-inclusive cost/verified MUST be $1.10 (NOT $0.10!), inclusive median time MUST be 600000ms (NOT 100ms!)
  const p4Rows: ProbeScoreResult[] = [
    { ...cleanProbe1, seed: 1, axis3_pass: true, timed_out: false, telemetry: okTelemetry(100, 0.1) },
    { ...cleanProbe1, seed: 2, axis3_pass: false, timed_out: true, telemetry: okTelemetry(600000, 0.5) },
    { ...cleanProbe1, seed: 3, axis3_pass: false, timed_out: false, telemetry: okTelemetry(45000, 0.5) },
  ];
  const p4 = computeInclusiveEffortMetrics(p4Rows, 600_000);
  const p5 = summarizeSeedVariability(p4Rows);
  const p4Ok =
    p4.denominator_includes_failures &&
    p4.total_trials === 3 &&
    p4.verified_passes === 1 &&
    p4.failed_or_timed_out === 2 &&
    typeof p4.total_cost_per_verified_usd === 'number' &&
    Math.abs(p4.total_cost_per_verified_usd - 1.1) < 1e-6 &&
    p4.inclusive_median_time_ms === 600_000 &&
    p4.solved_only_median_time_ms === 100;
  const p5Ok = p5.n_seeds === 3 && p5.worst_seed_rate === 0 && p5.best_seed_rate === 1 && (p5.mean_rerun_flip ?? 0) > 0;

  record(
    'planted_16_p1_consolidation_drift_p4_denominator_p5_worst_seed',
    !driftRes.passed &&
      driftRes.lost_exceptions.length === 1 &&
      driftRes.lost_units.length === 2 &&
      driftRes.dropped_negations.length === 1 &&
      driftRes.certainty_inflation &&
      driftRes.broken_provenance &&
      revertRes.ok &&
      p4Ok &&
      p5Ok,
    `p1DriftScore=${driftRes.drift_score}, p1RevertOk=${revertRes.ok}, p4Cost=${p4.total_cost_per_verified_usd}, p4InclMs=${p4.inclusive_median_time_ms}, p5Worst=${p5.worst_seed_rate}`,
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
