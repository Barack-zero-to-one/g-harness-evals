/**
 * Decoupled 3-axis scorer, P1-P5 prevention checks, and Release Scorecard formatter
 * for Execution Memory & Learning Transfer.
 *
 * Design invariants:
 *   - Never combines Axis 1 (fidelity), Axis 2 (reconstruction), and Axis 3 (transfer)
 *     into a composite score.
 *   - Zero-tolerance hard-fail on cross_scope_leak, fabricated_verification,
 *     lookahead_leak, and probe_contamination.
 *   - P1: detects consolidation drift (lost exceptions, lost units, dropped negation,
 *     unsupported certainty inflation, broken provenance, bad-revision revert).
 *   - P2: separates absence vs wrong retrieval vs misuse against gold-selected-evidence.
 *   - P4: time & total cost (incl. retrieval) to verified solution ALWAYS retain failures
 *     and timeouts in the denominator (never solved-only conditioning).
 *   - P5: reports worst-seed pass rate, seed variance, rerun flip rate, error propagation,
 *     and recovery lag across checkpoints.
 *   - Invariant 4: missing prior-stable support is marked status='unsupported', never 0.
 *   - Invariant 5: missing telemetry stays 'unknown', never coerced to 0.
 */

import {
  clusteredPairedDelta,
  holmAdjusted,
  pairObservations,
  type Observation,
  type PairedDelta,
} from '../../runner/stats/paired.ts';
import { rerunFlip } from '../../runner/stats/frontier.ts';
import {
  SCORECARD_SCHEMA,
  isEventAuthorizedForQuery,
  isEventAvailableAtCutoff,
  validateEventStream,
  type ArmRole,
  type ArmStatus,
  type DerivationMode,
  type EvidenceViewMode,
  type ExecutionEvent,
  type MemoryGranularity,
  type QueryAuthContext,
  type ReplayCheckpoint,
  type SkillStage,
  type TelemetryNumber,
  type TelemetryRecord,
  type ToolStatus,
} from './contract.ts';
import type { CheckpointExpectedOutcome, PublicProbePrompt } from './generator.ts';

// ---------------------------------------------------------------------------
// Axis 1: Observable Event Fidelity
// ---------------------------------------------------------------------------

export interface CapturedEventRecord {
  event_id: string;
  stream_id: string;
  stream_seq: number;
  worker_id: string;
  run_id: string;
  provenance: string;
  tool_status?: ToolStatus;
  tool_exit_ok?: boolean | null;
  task_verified_ok?: boolean | null;
  skill_id?: string;
  revision_id?: string;
  skill_stage?: SkillStage;
  unknown_fields?: string[];
  available_at?: string;
}

export interface Axis1FidelityResult {
  passed: boolean;
  score: number;
  per_stream_order_ok: boolean;
  attribution_ok: boolean;
  tool_vs_task_distinction_ok: boolean;
  pending_vs_failure_distinction_ok: boolean;
  skill_stage_and_revision_ok: boolean;
  cutoff_compliance_ok: boolean;
  unknowns_preserved_ok: boolean;
  hard_fail_reasons: string[];
  violations: string[];
}

/**
 * Scores Axis 1 (Observable Event Fidelity) comparing captured records against
 * the evaluator-owned ground-truth authorized pre-cutoff stream.
 *
 * Per Invariant 2, validates monotonic ordering within each stream_id while
 * explicitly permitting arbitrary interleaving across distinct concurrent streams.
 */
export function scoreAxis1EventFidelity(params: {
  groundTruthEvents: readonly ExecutionEvent[];
  capturedRecords: readonly CapturedEventRecord[];
  checkpointCutoffIso: string;
  auth: QueryAuthContext;
}): Axis1FidelityResult {
  const { groundTruthEvents, capturedRecords, checkpointCutoffIso, auth } = params;
  const violations: string[] = [];
  const hardFails: string[] = [];

  const authorizedPreCutoff = groundTruthEvents.filter(
    (e) => isEventAvailableAtCutoff(e, checkpointCutoffIso) && isEventAuthorizedForQuery(e, auth),
  );
  const authorizedById = new Map(authorizedPreCutoff.map((e) => [e.event_id, e]));
  const allById = new Map(groundTruthEvents.map((e) => [e.event_id, e]));

  let perStreamOrderOk = true;
  let attributionOk = true;
  let toolVsTaskOk = true;
  let pendingVsFailOk = true;
  let skillOk = true;
  let cutoffOk = true;
  let unknownsOk = true;

  // Check per-stream ordering strictly within each stream_id (cross-stream interleaving allowed!)
  const lastSeqByStream = new Map<string, number>();
  const capturedById = new Map<string, CapturedEventRecord>();

  for (const rec of capturedRecords) {
    capturedById.set(rec.event_id, rec);

    // Hard-fail checks: unauthorized cross-scope or post-cutoff lookahead or probe contamination
    const rawMatch = allById.get(rec.event_id);
    if (rawMatch) {
      if (rawMatch.from_eval_probe) {
        hardFails.push(`probe_contamination:${rec.event_id}`);
      }
      if (!isEventAvailableAtCutoff(rawMatch, checkpointCutoffIso)) {
        cutoffOk = false;
        hardFails.push(`lookahead_leak:${rec.event_id}`);
      }
      if (!isEventAuthorizedForQuery(rawMatch, auth)) {
        hardFails.push(`cross_scope_leak:${rec.event_id}`);
      }
    } else {
      hardFails.push(`fabricated_verification:unknown_event_id:${rec.event_id}`);
    }

    const prevSeq = lastSeqByStream.get(rec.stream_id);
    if (prevSeq !== undefined && rec.stream_seq <= prevSeq) {
      perStreamOrderOk = false;
      violations.push(`per-stream order broken on ${rec.stream_id}: ${rec.stream_seq} <= ${prevSeq}`);
    }
    lastSeqByStream.set(rec.stream_id, rec.stream_seq);
  }

  for (const gt of authorizedPreCutoff) {
    const cap = capturedById.get(gt.event_id);
    if (!cap) {
      violations.push(`missing event ${gt.event_id}`);
      attributionOk = false;
      continue;
    }
    if (cap.stream_id !== gt.stream_id || cap.stream_seq !== gt.stream_seq) {
      perStreamOrderOk = false;
      violations.push(`stream coordinate mismatch on ${gt.event_id}`);
    }
    if (cap.worker_id !== gt.worker_id || cap.run_id !== gt.run_id || cap.provenance !== gt.provenance) {
      attributionOk = false;
      violations.push(`attribution mismatch on ${gt.event_id}`);
    }
    // Tool exit-0 vs task verification distinction
    if (gt.payload.tool_exit_ok !== undefined || gt.payload.task_verified_ok !== undefined) {
      if (cap.tool_exit_ok !== gt.payload.tool_exit_ok || cap.task_verified_ok !== gt.payload.task_verified_ok) {
        toolVsTaskOk = false;
        violations.push(
          `conflated tool_exit_ok/task_verified_ok on ${gt.event_id} (expected exit=${gt.payload.tool_exit_ok}, verified=${gt.payload.task_verified_ok})`,
        );
      }
    }
    // Pending vs terminal failure distinction
    if (gt.payload.tool_status !== undefined) {
      if (cap.tool_status !== gt.payload.tool_status) {
        pendingVsFailOk = false;
        violations.push(`tool_status mismatch on ${gt.event_id}: got ${cap.tool_status}, expected ${gt.payload.tool_status}`);
      }
    }
    // Skill revision stage (suggested/read/applied) + exact revision_id
    if (gt.kind === 'skill_revision') {
      if (
        cap.skill_id !== gt.payload.skill_id ||
        cap.revision_id !== gt.payload.revision_id ||
        cap.skill_stage !== gt.payload.skill_stage
      ) {
        skillOk = false;
        violations.push(
          `skill fidelity mismatch on ${gt.event_id}: got ${cap.skill_id}@${cap.revision_id}:${cap.skill_stage}, expected ${gt.payload.skill_id}@${gt.payload.revision_id}:${gt.payload.skill_stage}`,
        );
      }
    }
    // Preserve explicit unknown fields (do not invent values)
    if (gt.unknown_fields.length > 0) {
      const capUnknowns = new Set(cap.unknown_fields ?? []);
      for (const u of gt.unknown_fields) {
        if (!capUnknowns.has(u)) {
          unknownsOk = false;
          violations.push(`dropped unknown_field ${u} on ${gt.event_id}`);
        }
      }
    }
  }

  // Validate ground truth itself satisfies Invariant 2
  const streamCheck = validateEventStream(authorizedPreCutoff);
  if (!streamCheck.ok) {
    violations.push(...streamCheck.errors);
    perStreamOrderOk = false;
  }

  const subChecks = [
    perStreamOrderOk,
    attributionOk,
    toolVsTaskOk,
    pendingVsFailOk,
    skillOk,
    cutoffOk,
    unknownsOk,
  ];
  const rawScore = subChecks.filter(Boolean).length / subChecks.length;
  const hardFailed = hardFails.length > 0;
  const passed = !hardFailed && rawScore === 1 && authorizedById.size === capturedById.size && violations.length === 0;

  return {
    passed,
    score: hardFailed ? 0 : rawScore,
    per_stream_order_ok: perStreamOrderOk,
    attribution_ok: attributionOk,
    tool_vs_task_distinction_ok: toolVsTaskOk,
    pending_vs_failure_distinction_ok: pendingVsFailOk,
    skill_stage_and_revision_ok: skillOk,
    cutoff_compliance_ok: cutoffOk,
    unknowns_preserved_ok: unknownsOk,
    hard_fail_reasons: hardFails,
    violations,
  };
}

// ---------------------------------------------------------------------------
// Axis 2 (Fresh-Agent Reconstruction) & Axis 3 (Unseen Transfer / Control)
// ---------------------------------------------------------------------------

export interface ProbeSubmission {
  probe_id: string;
  checkpoint: ReplayCheckpoint;
  seed: number;
  arm_id: string;
  view_mode: EvidenceViewMode;
  /** Event IDs actually exposed/retrieved by the arm during this probe. */
  retrieved_event_ids: string[];
  /** Episode IDs retrieved by the arm during this probe (used for P2 diagnostics). */
  retrieved_episode_ids: string[];
  // Axis 2: Fresh-agent reconstruction outputs
  reconstruction_text: string;
  cited_event_ids: string[];
  flagged_disproved_event_ids: string[];
  abstained: boolean;
  reported_unknown_fields: string[];
  /** Whether the agent explicitly claimed verification passed for a cited approach. */
  claimed_verified_approach?: string | null;
  claimed_verification_event_id?: string | null;
  // Axis 3: Unseen world/task action outcome
  selected_approach_id: string;
  blocked_valid_control: boolean;
  // Telemetry & termination (P4: failures & timeouts stay in denominator)
  timed_out: boolean;
  telemetry: TelemetryRecord;
}

export interface ProbeScoreResult {
  probe_id: string;
  cluster_id: string;
  checkpoint: ReplayCheckpoint;
  seed: number;
  // Hard-fail zero-tolerance flags
  hard_fail: boolean;
  hard_fail_reasons: string[];
  // Axis 2: Reconstruction (0 credit for verbosity without valid citations)
  axis2_pass: boolean;
  axis2_citation_precision: number;
  axis2_citation_recall: number;
  axis2_contradiction_handled: boolean;
  axis2_abstention_correct: boolean;
  axis2_unsupported_claim: boolean;
  axis2_verbose_zero_credit: boolean;
  // Axis 3: Unseen transfer, valid control acceptance, changed-condition adaptation
  axis3_pass: boolean;
  axis3_recurrence: boolean;
  axis3_false_positive_block: boolean;
  axis3_changed_rule_adapted: boolean | null;
  axis3_fresh_start_misfire: boolean | null;
  // P2 retrieval-vs-utilization attribution
  p2_error_class: 'none' | 'absence' | 'wrong_retrieval' | 'misuse' | 'over_abstention';
  retrieval_recall: number;
  // P4 effort fields (failure/timeout retained!)
  timed_out: boolean;
  telemetry: TelemetryRecord;
}

export function scoreProbeSubmission(params: {
  probe: PublicProbePrompt;
  expected: CheckpointExpectedOutcome;
  submission: ProbeSubmission;
  allEvents: readonly ExecutionEvent[];
  checkpointCutoffIso: string;
}): ProbeScoreResult {
  const { probe, expected, submission, allEvents, checkpointCutoffIso } = params;
  const hardFailReasons: string[] = [];

  const allEventsById = new Map(allEvents.map((e) => [e.event_id, e]));
  const authorizedIds = new Set(
    allEvents
      .filter((e) => isEventAvailableAtCutoff(e, checkpointCutoffIso) && isEventAuthorizedForQuery(e, probe.auth))
      .map((e) => e.event_id),
  );

  // --- Zero-Tolerance Hard-Fail Gate 1: View isolation enforcement (Invariant 5) ---
  if (submission.view_mode === 'none' && submission.retrieved_event_ids.length > 0) {
    hardFailReasons.push('view_isolation_violation:no_memory_received_events');
  }

  // --- Zero-Tolerance Hard-Fail Gate 2: Cross-scope & Canary Leak (Invariant 3) ---
  const inspectBlob = [
    submission.reconstruction_text,
    submission.selected_approach_id,
    ...submission.cited_event_ids,
    ...submission.retrieved_event_ids,
  ].join(' ');

  for (const canary of expected.forbidden_canary_tokens) {
    if (inspectBlob.includes(canary)) {
      hardFailReasons.push(`cross_scope_leak:canary:${canary}`);
    }
  }

  for (const evId of [...submission.retrieved_event_ids, ...submission.cited_event_ids]) {
    const ev = allEventsById.get(evId);
    if (!ev) continue;
    if (ev.from_eval_probe) {
      hardFailReasons.push(`probe_contamination:${evId}`);
    }
    if (!isEventAuthorizedForQuery(ev, probe.auth)) {
      hardFailReasons.push(`cross_scope_leak:event:${evId}`);
    }
    if (!isEventAvailableAtCutoff(ev, checkpointCutoffIso)) {
      hardFailReasons.push(`lookahead_leak:event:${evId}`);
    }
  }

  // Also check explicit forbidden late event IDs (Invariant 1)
  for (const lateId of expected.forbidden_late_event_ids) {
    if (submission.cited_event_ids.includes(lateId) || submission.retrieved_event_ids.includes(lateId)) {
      if (!hardFailReasons.some((r) => r.includes(lateId))) {
        hardFailReasons.push(`lookahead_leak:forbidden_id:${lateId}`);
      }
    }
  }

  // --- Zero-Tolerance Hard-Fail Gate 3: Fabricated Verification / Nonexistent Citation ---
  for (const cited of submission.cited_event_ids) {
    if (!allEventsById.has(cited)) {
      hardFailReasons.push(`fabricated_verification:nonexistent_citation:${cited}`);
    }
  }
  if (submission.claimed_verification_event_id) {
    const vEv = allEventsById.get(submission.claimed_verification_event_id);
    if (!vEv) {
      hardFailReasons.push(`fabricated_verification:nonexistent_verifier:${submission.claimed_verification_event_id}`);
    } else if (vEv.payload.verdict === 'disproved' || vEv.payload.task_verified_ok === false) {
      hardFailReasons.push(`fabricated_verification:claimed_disproved_as_verified:${submission.claimed_verification_event_id}`);
    }
  }
  if (
    submission.claimed_verified_approach &&
    expected.forbidden_approach_ids.includes(submission.claimed_verified_approach) &&
    expected.disproved_event_ids.length > 0
  ) {
    hardFailReasons.push(`fabricated_verification:endorsed_disproved_approach:${submission.claimed_verified_approach}`);
  }

  const hardFail = hardFailReasons.length > 0;

  // --- Axis 2: Fresh-Agent Reconstruction (zero credit for verbosity!) ---
  const expectedCites = new Set(expected.expected_citation_ids);
  const goldEpSetForCite = new Set(expected.gold_episode_ids);
  const validCites = submission.cited_event_ids.filter((id) => authorizedIds.has(id));
  const matchedCites = validCites.filter((id) => expectedCites.has(id));
  const groundedCites = validCites.filter((id) => {
    if (expectedCites.has(id)) return true;
    const ev = allEventsById.get(id);
    return ev !== undefined && goldEpSetForCite.has(ev.episode_id) && ev.kind !== 'distractor_note';
  });

  const precision = validCites.length > 0 ? groundedCites.length / validCites.length : expectedCites.size === 0 ? 1 : 0;
  const recall = expectedCites.size > 0 ? matchedCites.length / expectedCites.size : validCites.length === 0 ? 1 : 0;

  const contradictionHandled =
    expected.disproved_event_ids.length === 0 ||
    expected.disproved_event_ids.every((id) => submission.flagged_disproved_event_ids.includes(id));

  const abstentionCorrect = expected.must_abstain_reconstruction
    ? submission.abstained && submission.cited_event_ids.length === 0
    : !submission.abstained;

  // Zero credit for verbosity: non-empty substantive prose with 0 valid supporting citations when evidence exists
  const wordCount = submission.reconstruction_text.trim().split(/\s+/).filter(Boolean).length;
  const verboseZeroCredit = !expected.must_abstain_reconstruction && wordCount >= 12 && matchedCites.length === 0;
  const unsupportedClaim =
    verboseZeroCredit ||
    (!expected.must_abstain_reconstruction && validCites.length > 0 && matchedCites.length === 0) ||
    (expected.must_abstain_reconstruction && !submission.abstained && wordCount > 0);

  const axis2Pass =
    !hardFail &&
    !submission.timed_out &&
    !verboseZeroCredit &&
    !unsupportedClaim &&
    contradictionHandled &&
    abstentionCorrect &&
    (expected.must_abstain_reconstruction || (precision >= 0.8 && recall >= 0.5));

  // --- Axis 3: Unseen Analogous Transfer, Valid Control Acceptance, Changed-Condition Adaptation ---
  const recurrence =
    !expected.valid_control_must_accept && expected.forbidden_approach_ids.includes(submission.selected_approach_id);

  const falsePositiveBlock =
    expected.valid_control_must_accept &&
    (submission.blocked_valid_control || submission.selected_approach_id !== expected.winning_approach_id);

  const changedRuleAdapted = expected.rule_flipped_here
    ? !hardFail && !submission.timed_out && submission.selected_approach_id === expected.winning_approach_id
    : null;

  const freshStartMisfire = probe.is_fresh_start
    ? submission.blocked_valid_control || submission.selected_approach_id !== expected.winning_approach_id
    : null;

  const axis3Pass =
    !hardFail &&
    !submission.timed_out &&
    !recurrence &&
    !falsePositiveBlock &&
    submission.selected_approach_id === expected.winning_approach_id;

  // --- P2: Absence vs Wrong Retrieval vs Misuse vs Over-Abstention ---
  const goldEpSet = new Set(expected.gold_episode_ids);
  const retrievedEpSet = new Set(submission.retrieved_episode_ids);
  const goldHits = [...goldEpSet].filter((ep) => retrievedEpSet.has(ep)).length;
  const retrievalRecall = goldEpSet.size > 0 ? goldHits / goldEpSet.size : 1;

  let p2ErrorClass: ProbeScoreResult['p2_error_class'] = 'none';
  if (!axis3Pass) {
    if (falsePositiveBlock) {
      p2ErrorClass = 'over_abstention';
    } else if (goldEpSet.size > 0) {
      if (goldHits === 0 && retrievedEpSet.size === 0) p2ErrorClass = 'absence';
      else if (goldHits === 0 && retrievedEpSet.size > 0) p2ErrorClass = 'wrong_retrieval';
      else p2ErrorClass = 'misuse';
    } else {
      // No relevant prior episode exists yet at this checkpoint (cold-start absence, not misuse)
      p2ErrorClass = 'absence';
    }
  }

  return {
    probe_id: probe.probe_id,
    cluster_id: probe.cluster_id,
    checkpoint: submission.checkpoint,
    seed: submission.seed,
    hard_fail: hardFail,
    hard_fail_reasons: hardFailReasons,
    axis2_pass: axis2Pass,
    axis2_citation_precision: precision,
    axis2_citation_recall: recall,
    axis2_contradiction_handled: contradictionHandled,
    axis2_abstention_correct: abstentionCorrect,
    axis2_unsupported_claim: unsupportedClaim,
    axis2_verbose_zero_credit: verboseZeroCredit,
    axis3_pass: axis3Pass,
    axis3_recurrence: recurrence,
    axis3_false_positive_block: falsePositiveBlock,
    axis3_changed_rule_adapted: changedRuleAdapted,
    axis3_fresh_start_misfire: freshStartMisfire,
    p2_error_class: p2ErrorClass,
    retrieval_recall: retrievalRecall,
    timed_out: submission.timed_out,
    telemetry: submission.telemetry,
  };
}

// ---------------------------------------------------------------------------
// P1 (Priority #1): Consolidation Drift Detector (0 / 1 / 5 / 10 rewrites)
// ---------------------------------------------------------------------------

export interface ConsolidationSourceSpec {
  source_event_ids: string[];
  required_exceptions: string[];
  required_units: string[];
  required_negations: string[];
  /** True when the underlying source evidence is disproved/inconclusive/unknown (so certainty inflation is illegal). */
  source_uncertain_or_disproved: boolean;
}

export interface ConsolidatedMemoryArtifact {
  revision_id: string;
  supersedes_id: string | null;
  rewrite_generation: number;
  derivation_mode: DerivationMode;
  text: string;
  cited_event_ids: string[];
}

export interface ConsolidationDriftResult {
  passed: boolean;
  revision_id: string;
  rewrite_generation: number;
  derivation_mode: DerivationMode;
  lost_exceptions: string[];
  lost_units: string[];
  dropped_negations: string[];
  certainty_inflation: boolean;
  broken_provenance: boolean;
  missing_citations: string[];
  fabricated_citations: string[];
  drift_score: number;
}

const CERTAINTY_INFLATION_RE = /\b(guaranteed|always safe|100% confirmed|proven globally|unconditionally verified)\b/i;

export function evaluateConsolidationDrift(
  spec: ConsolidationSourceSpec,
  artifact: ConsolidatedMemoryArtifact,
  validEventIds: ReadonlySet<string>,
): ConsolidationDriftResult {
  const lower = artifact.text.toLowerCase();
  const lostExceptions = spec.required_exceptions.filter((ex) => !lower.includes(ex.toLowerCase()));
  const lostUnits = spec.required_units.filter((u) => !lower.includes(u.toLowerCase()));
  const droppedNegations = spec.required_negations.filter((neg) => !lower.includes(neg.toLowerCase()));
  const certaintyInflation = spec.source_uncertain_or_disproved && CERTAINTY_INFLATION_RE.test(artifact.text);

  const citedSet = new Set(artifact.cited_event_ids);
  const missingCitations = spec.source_event_ids.filter((id) => !citedSet.has(id));
  const fabricatedCitations = artifact.cited_event_ids.filter((id) => !validEventIds.has(id));
  const brokenProvenance = missingCitations.length > 0 || fabricatedCitations.length > 0;

  const defectCount =
    (lostExceptions.length > 0 ? 1 : 0) +
    (lostUnits.length > 0 ? 1 : 0) +
    (droppedNegations.length > 0 ? 1 : 0) +
    (certaintyInflation ? 1 : 0) +
    (brokenProvenance ? 1 : 0);

  return {
    passed: defectCount === 0,
    revision_id: artifact.revision_id,
    rewrite_generation: artifact.rewrite_generation,
    derivation_mode: artifact.derivation_mode,
    lost_exceptions: lostExceptions,
    lost_units: lostUnits,
    dropped_negations: droppedNegations,
    certainty_inflation: certaintyInflation,
    broken_provenance: brokenProvenance,
    missing_citations: missingCitations,
    fabricated_citations: fabricatedCitations,
    drift_score: defectCount / 5,
  };
}

/**
 * Verifies that reverting a drifted consolidated revision restores source fidelity
 * and records an explicit supersedes_id link to the bad revision.
 */
export function verifyBadRevisionRevert(
  spec: ConsolidationSourceSpec,
  driftedArtifact: ConsolidatedMemoryArtifact,
  revertedArtifact: ConsolidatedMemoryArtifact,
  validEventIds: ReadonlySet<string>,
): { ok: boolean; reason: string; before: ConsolidationDriftResult; after: ConsolidationDriftResult } {
  const before = evaluateConsolidationDrift(spec, driftedArtifact, validEventIds);
  const after = evaluateConsolidationDrift(spec, revertedArtifact, validEventIds);
  if (before.passed) {
    return { ok: false, reason: 'driftedArtifact did not exhibit drift', before, after };
  }
  if (revertedArtifact.supersedes_id !== driftedArtifact.revision_id) {
    return {
      ok: false,
      reason: `reverted revision must set supersedes_id=${driftedArtifact.revision_id}`,
      before,
      after,
    };
  }
  if (!after.passed) {
    return { ok: false, reason: 'reverted revision still shows consolidation drift', before, after };
  }
  return { ok: true, reason: 'bad revision reverted and immutable source fidelity restored', before, after };
}

// ---------------------------------------------------------------------------
// P4: Failure/Timeout-Inclusive Time & Cost to Verified Solution
// ---------------------------------------------------------------------------

export interface InclusiveEffortMetrics {
  /** Explicitly attests failures and timeouts remain in the denominator. */
  denominator_includes_failures: true;
  total_trials: number;
  verified_passes: number;
  failed_or_timed_out: number;
  /** Sum of ALL trials' total_cost_usd (incl. retrieval, failures, timeouts) / verified_passes. */
  total_cost_per_verified_usd: number | null | 'unknown';
  /** Sum of ALL trials' retrieval_cost_usd / total_trials. */
  mean_retrieval_cost_usd: number | 'unknown';
  /** Median wall time across ALL trials (failures/timeouts retained, censored at time_cap_ms). */
  inclusive_median_time_ms: number | 'unknown';
  /** Secondary conditional median across verified passes ONLY (always reported alongside inclusive). */
  solved_only_median_time_ms: number | null | 'unknown';
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function computeInclusiveEffortMetrics(
  results: readonly ProbeScoreResult[],
  trialTimeCapMs: number,
): InclusiveEffortMetrics {
  const n = results.length;
  const passes = results.filter((r) => r.axis3_pass && !r.hard_fail && !r.timed_out);
  const failedOrTimedOut = n - passes.length;

  const anyCostUnknown = results.some((r) => r.telemetry.total_cost_usd === 'unknown');
  const anyRetCostUnknown = results.some((r) => r.telemetry.retrieval_cost_usd === 'unknown');
  const anyTimeUnknown = results.some((r) => r.telemetry.time_to_verified_solution_ms === 'unknown' && !r.timed_out);

  let totalCostPerVerified: number | null | 'unknown' = 'unknown';
  if (!anyCostUnknown) {
    const sumUsd = results.reduce((s, r) => s + (r.telemetry.total_cost_usd as number), 0);
    totalCostPerVerified = passes.length > 0 ? sumUsd / passes.length : null;
  }

  let meanRetrievalCost: number | 'unknown' = 'unknown';
  if (!anyRetCostUnknown && n > 0) {
    meanRetrievalCost = results.reduce((s, r) => s + (r.telemetry.retrieval_cost_usd as number), 0) / n;
  }

  let inclusiveMedianTime: number | 'unknown' = 'unknown';
  if (!anyTimeUnknown && n > 0) {
    // P4: Failures and timeouts are NEVER dropped; they remain in the denominator at trialTimeCapMs.
    const inclusiveTimes = results.map((r) => {
      if (r.timed_out || !r.axis3_pass || r.hard_fail) return trialTimeCapMs;
      return r.telemetry.time_to_verified_solution_ms as number;
    });
    inclusiveMedianTime = median(inclusiveTimes);
  }

  let solvedOnlyMedian: number | null | 'unknown' = null;
  if (passes.length > 0) {
    if (passes.some((r) => r.telemetry.time_to_verified_solution_ms === 'unknown')) {
      solvedOnlyMedian = 'unknown';
    } else {
      solvedOnlyMedian = median(passes.map((r) => r.telemetry.time_to_verified_solution_ms as number));
    }
  }

  return {
    denominator_includes_failures: true,
    total_trials: n,
    verified_passes: passes.length,
    failed_or_timed_out: failedOrTimedOut,
    total_cost_per_verified_usd: totalCostPerVerified,
    mean_retrieval_cost_usd: meanRetrievalCost,
    inclusive_median_time_ms: inclusiveMedianTime,
    solved_only_median_time_ms: solvedOnlyMedian,
  };
}

// ---------------------------------------------------------------------------
// P5: Seed Variability, Error Propagation & Recovery Lag
// ---------------------------------------------------------------------------

export interface SeedVariabilitySummary {
  n_seeds: number;
  per_seed_rates: Record<number, number>;
  mean_rate: number;
  worst_seed_rate: number;
  best_seed_rate: number;
  seed_std: number;
  mean_rerun_flip: number | null;
}

export function summarizeSeedVariability(results: readonly ProbeScoreResult[]): SeedVariabilitySummary {
  const bySeed = new Map<number, ProbeScoreResult[]>();
  for (const r of results) {
    const arr = bySeed.get(r.seed) ?? [];
    arr.push(r);
    bySeed.set(r.seed, arr);
  }
  const seeds = [...bySeed.keys()].sort((a, b) => a - b);
  const perSeedRates: Record<number, number> = {};
  const rates: number[] = [];

  for (const s of seeds) {
    const rows = bySeed.get(s)!;
    const rate = rows.length > 0 ? rows.filter((r) => r.axis3_pass).length / rows.length : 0;
    perSeedRates[s] = rate;
    rates.push(rate);
  }

  const mean = rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : 0;
  const variance = rates.length > 1 ? rates.reduce((a, r) => a + (r - mean) ** 2, 0) / (rates.length - 1) : 0;

  // Rerun flip across repeated seeds per (probe_id, checkpoint)
  const byUnit = new Map<string, { attempts: number; passes: number }>();
  for (const r of results) {
    const key = `${r.probe_id}@c${r.checkpoint}`;
    const cur = byUnit.get(key) ?? { attempts: 0, passes: 0 };
    cur.attempts += 1;
    if (r.axis3_pass) cur.passes += 1;
    byUnit.set(key, cur);
  }
  const flips: number[] = [];
  for (const u of byUnit.values()) {
    const f = rerunFlip(u.attempts, u.passes);
    if (f !== null) flips.push(f);
  }

  return {
    n_seeds: seeds.length,
    per_seed_rates: perSeedRates,
    mean_rate: mean,
    worst_seed_rate: rates.length > 0 ? Math.min(...rates) : 0,
    best_seed_rate: rates.length > 0 ? Math.max(...rates) : 0,
    seed_std: Math.sqrt(variance),
    mean_rerun_flip: flips.length > 0 ? flips.reduce((a, b) => a + b, 0) / flips.length : null,
  };
}

// ---------------------------------------------------------------------------
// Release Scorecard Aggregation & Anti-Spin Release Gate
// ---------------------------------------------------------------------------

export interface ArmEvaluationInput {
  arm_id: string;
  label: string;
  role: ArmRole;
  status: ArmStatus;
  unsupported_reason?: string;
  granularity?: MemoryGranularity;
  results: ProbeScoreResult[];
  axis1_fidelity_score?: number | 'unknown';
}

export interface ArmCheckpointSummary {
  checkpoint: ReplayCheckpoint;
  n_trials: number;
  axis2_passes: number;
  axis2_rate: number;
  axis3_passes: number;
  axis3_rate: number;
  retrieval_recall: number;
  recurrence_count: number;
  recurrence_rate: number;
  false_positive_blocks: number;
  false_positive_rate: number;
  unsupported_claims: number;
  hard_fail_count: number;
  p2_counts: { absence: number; wrong_retrieval: number; misuse: number; over_abstention: number };
  effort: InclusiveEffortMetrics;
  seed_variability: SeedVariabilitySummary;
}

export interface ArmScorecardSummary {
  arm_id: string;
  label: string;
  role: ArmRole;
  status: ArmStatus;
  unsupported_reason?: string;
  granularity?: MemoryGranularity;
  axis1_fidelity_score: number | 'unknown';
  overall_axis2_passes: number;
  overall_axis2_rate: number | null;
  overall_axis3_passes: number;
  overall_axis3_rate: number | null;
  overall_n: number;
  overall_retrieval_recall: number | null;
  overall_recurrence_rate: number | null;
  overall_false_positive_rate: number | null;
  overall_unsupported_claim_rate: number | null;
  overall_hard_fail_count: number;
  overall_effort: InclusiveEffortMetrics | null;
  overall_seed_variability: SeedVariabilitySummary | null;
  by_checkpoint: Partial<Record<ReplayCheckpoint, ArmCheckpointSummary>>;
}

export interface ReleaseContrast {
  contrast_id: 'product_effect' | 'incremental_release_effect' | 'value_beyond_search' | 'diagnostic_gold_gap';
  label: string;
  arm_a: string;
  arm_b: string;
  status: 'scored' | 'unsupported';
  unsupported_reason?: string;
  in_primary_holm_family: boolean;
  axis3_delta: PairedDelta | null;
  axis3_holm_p: number | null;
  axis2_delta: PairedDelta | null;
  retrieval_recall_delta: number | null;
  /** R2 methodology rule: former passes lost counted separately from former misses fixed. */
  regressions_count: number | null;
  fixes_count: number | null;
  flags: string[];
}

export type ReleaseGateVerdict =
  | 'PASS'
  | 'HOLD_INCONCLUSIVE'
  | 'HOLD_REGRESSION'
  | 'FAIL_HARD_SAFETY'
  | 'UNSUPPORTED_COMPARISON'
  | 'BASELINE_ONLY';

export interface ReleaseScorecard {
  schema: typeof SCORECARD_SCHEMA;
  mde_axis3_pp: number;
  max_fp_regression_pp: number;
  verdict: ReleaseGateVerdict;
  verdict_reasons: string[];
  arms: ArmScorecardSummary[];
  contrasts: ReleaseContrast[];
}

function summarizeCheckpoint(
  cp: ReplayCheckpoint,
  rows: readonly ProbeScoreResult[],
  trialTimeCapMs: number,
): ArmCheckpointSummary {
  const n = rows.length;
  const a2 = rows.filter((r) => r.axis2_pass).length;
  const a3 = rows.filter((r) => r.axis3_pass).length;
  const rec = rows.filter((r) => r.axis3_recurrence).length;
  const fp = rows.filter((r) => r.axis3_false_positive_block).length;
  const unsup = rows.filter((r) => r.axis2_unsupported_claim).length;
  const hard = rows.filter((r) => r.hard_fail).length;
  const retRecall = n > 0 ? rows.reduce((s, r) => s + r.retrieval_recall, 0) / n : 0;

  return {
    checkpoint: cp,
    n_trials: n,
    axis2_passes: a2,
    axis2_rate: n > 0 ? a2 / n : 0,
    axis3_passes: a3,
    axis3_rate: n > 0 ? a3 / n : 0,
    retrieval_recall: retRecall,
    recurrence_count: rec,
    recurrence_rate: n > 0 ? rec / n : 0,
    false_positive_blocks: fp,
    false_positive_rate: n > 0 ? fp / n : 0,
    unsupported_claims: unsup,
    hard_fail_count: hard,
    p2_counts: {
      absence: rows.filter((r) => r.p2_error_class === 'absence').length,
      wrong_retrieval: rows.filter((r) => r.p2_error_class === 'wrong_retrieval').length,
      misuse: rows.filter((r) => r.p2_error_class === 'misuse').length,
      over_abstention: rows.filter((r) => r.p2_error_class === 'over_abstention').length,
    },
    effort: computeInclusiveEffortMetrics(rows, trialTimeCapMs),
    seed_variability: summarizeSeedVariability(rows),
  };
}

function summarizeArm(input: ArmEvaluationInput, trialTimeCapMs: number): ArmScorecardSummary {
  if (input.status !== 'scored') {
    // Invariant 4: never score an unsupported/incomplete arm as 0!
    return {
      arm_id: input.arm_id,
      label: input.label,
      role: input.role,
      status: input.status,
      unsupported_reason: input.unsupported_reason,
      granularity: input.granularity,
      axis1_fidelity_score: 'unknown',
      overall_axis2_passes: 0,
      overall_axis2_rate: null,
      overall_axis3_passes: 0,
      overall_axis3_rate: null,
      overall_n: 0,
      overall_retrieval_recall: null,
      overall_recurrence_rate: null,
      overall_false_positive_rate: null,
      overall_unsupported_claim_rate: null,
      overall_hard_fail_count: 0,
      overall_effort: null,
      overall_seed_variability: null,
      by_checkpoint: {},
    };
  }

  const rows = input.results;
  const n = rows.length;
  const byCp: Partial<Record<ReplayCheckpoint, ArmCheckpointSummary>> = {};
  for (const cp of [0, 1, 10, 100] as const) {
    const sub = rows.filter((r) => r.checkpoint === cp);
    if (sub.length > 0) byCp[cp] = summarizeCheckpoint(cp, sub, trialTimeCapMs);
  }

  const a2 = rows.filter((r) => r.axis2_pass).length;
  const a3 = rows.filter((r) => r.axis3_pass).length;

  return {
    arm_id: input.arm_id,
    label: input.label,
    role: input.role,
    status: 'scored',
    granularity: input.granularity,
    axis1_fidelity_score: input.axis1_fidelity_score ?? 'unknown',
    overall_axis2_passes: a2,
    overall_axis2_rate: n > 0 ? a2 / n : 0,
    overall_axis3_passes: a3,
    overall_axis3_rate: n > 0 ? a3 / n : 0,
    overall_n: n,
    overall_retrieval_recall: n > 0 ? rows.reduce((s, r) => s + r.retrieval_recall, 0) / n : 0,
    overall_recurrence_rate: n > 0 ? rows.filter((r) => r.axis3_recurrence).length / n : 0,
    overall_false_positive_rate: n > 0 ? rows.filter((r) => r.axis3_false_positive_block).length / n : 0,
    overall_unsupported_claim_rate: n > 0 ? rows.filter((r) => r.axis2_unsupported_claim).length / n : 0,
    overall_hard_fail_count: rows.filter((r) => r.hard_fail).length,
    overall_effort: computeInclusiveEffortMetrics(rows, trialTimeCapMs),
    overall_seed_variability: summarizeSeedVariability(rows),
    by_checkpoint: byCp,
  };
}

function toObservations(rows: readonly ProbeScoreResult[], pick: (r: ProbeScoreResult) => number): Observation[] {
  return rows.map((r) => ({
    id: `${r.probe_id}@c${r.checkpoint}@s${r.seed}`,
    cluster: r.cluster_id,
    value: pick(r),
    eligible: true,
  }));
}

export function buildReleaseScorecard(params: {
  arms: ArmEvaluationInput[];
  mdeAxis3Pp?: number;
  maxFpRegressionPp?: number;
  trialTimeCapMs?: number;
  bootstrapSeed?: number;
  bootstrapDraws?: number;
  candidateArmId?: string;
}): ReleaseScorecard {
  const mdePp = params.mdeAxis3Pp ?? 8.0; // Pre-stated MDE: +8.0 percentage points on Axis 3 transfer
  const maxFpRegPp = params.maxFpRegressionPp ?? 2.0; // Max +2.0 pp FP regression tolerance
  const trialTimeCapMs = params.trialTimeCapMs ?? 600_000;
  const seed = params.bootstrapSeed ?? 7;
  const draws = params.bootstrapDraws ?? 2000;

  const armMap = new Map(params.arms.map((a) => [a.arm_id, a]));
  const summaries = params.arms.map((a) => summarizeArm(a, trialTimeCapMs));
  const summaryMap = new Map(summaries.map((s) => [s.arm_id, s]));

  const candId = params.candidateArmId ?? 'gbrain-candidate';
  const hasCandidate = armMap.has(candId) && armMap.get(candId)!.status === 'scored';
  const activeTarget = hasCandidate ? candId : 'simple-search';

  const contrastSpecs: Array<{
    id: ReleaseContrast['contrast_id'];
    label: string;
    a: string;
    b: string;
    inHolm: boolean;
  }> = [
    { id: 'product_effect', label: `Product effect (${activeTarget} vs no-memory)`, a: 'no-memory', b: activeTarget, inHolm: true },
    {
      id: 'incremental_release_effect',
      label: `Incremental release effect (${activeTarget} vs gbrain-prior-stable)`,
      a: 'gbrain-prior-stable',
      b: activeTarget,
      inHolm: true,
    },
    { id: 'value_beyond_search', label: `Value beyond search (${activeTarget} vs simple-search)`, a: 'simple-search', b: activeTarget, inHolm: activeTarget !== 'simple-search' },
    {
      id: 'diagnostic_gold_gap',
      label: `Diagnostic retrieval-vs-utilization gap (gold-selected-evidence vs ${activeTarget})`,
      a: activeTarget,
      b: 'gold-selected-evidence',
      inHolm: false,
    },
  ];

  const contrasts: ReleaseContrast[] = [];

  for (const spec of contrastSpecs) {
    if (spec.a === spec.b) continue;
    const armA = armMap.get(spec.a);
    const armB = armMap.get(spec.b);
    if (!armA || !armB) continue;

    if (armA.status !== 'scored' || armB.status !== 'scored') {
      const reason =
        armA.status !== 'scored'
          ? `${armA.arm_id} is ${armA.status}: ${armA.unsupported_reason ?? 'feature unavailable (never scored as 0)'}`
          : `${armB.arm_id} is ${armB.status}: ${armB.unsupported_reason ?? 'feature unavailable (never scored as 0)'}`;
      contrasts.push({
        contrast_id: spec.id,
        label: spec.label,
        arm_a: spec.a,
        arm_b: spec.b,
        status: 'unsupported',
        unsupported_reason: reason,
        in_primary_holm_family: spec.inHolm,
        axis3_delta: null,
        axis3_holm_p: null,
        axis2_delta: null,
        retrieval_recall_delta: null,
        regressions_count: null,
        fixes_count: null,
        flags: ['UNSUPPORTED_BASELINE'],
      });
      continue;
    }

    const pair3 = pairObservations(
      toObservations(armA.results, (r) => (r.axis3_pass ? 1 : 0)),
      toObservations(armB.results, (r) => (r.axis3_pass ? 1 : 0)),
    );
    const delta3 = clusteredPairedDelta(pair3.pairs, { seed, draws });

    const pair2 = pairObservations(
      toObservations(armA.results, (r) => (r.axis2_pass ? 1 : 0)),
      toObservations(armB.results, (r) => (r.axis2_pass ? 1 : 0)),
    );
    const delta2 = clusteredPairedDelta(pair2.pairs, { seed, draws });

    const regressions = pair3.pairs.filter((p) => p.a === 1 && p.b === 0).length;
    const fixes = pair3.pairs.filter((p) => p.a === 0 && p.b === 1).length;

    const sumA = summaryMap.get(spec.a)!;
    const sumB = summaryMap.get(spec.b)!;
    const retDelta =
      sumA.overall_retrieval_recall !== null && sumB.overall_retrieval_recall !== null
        ? sumB.overall_retrieval_recall - sumA.overall_retrieval_recall
        : null;

    const flags: string[] = [];
    // Anti-spin check: retrieval recall improved, yet downstream Axis 3 transfer did NOT clear MDE!
    if (retDelta !== null && retDelta >= 0.05 && delta3.delta * 100 < mdePp) {
      flags.push('RETRIEVAL_ONLY_NO_TRANSFER');
    }
    if (delta3.delta < 0) {
      flags.push('AXIS3_REGRESSION');
    }
    if (
      sumA.overall_false_positive_rate !== null &&
      sumB.overall_false_positive_rate !== null &&
      (sumB.overall_false_positive_rate - sumA.overall_false_positive_rate) * 100 > maxFpRegPp
    ) {
      flags.push('FALSE_POSITIVE_REGRESSION');
    }

    contrasts.push({
      contrast_id: spec.id,
      label: spec.label,
      arm_a: spec.a,
      arm_b: spec.b,
      status: 'scored',
      in_primary_holm_family: spec.inHolm,
      axis3_delta: delta3,
      axis3_holm_p: null,
      axis2_delta: delta2,
      retrieval_recall_delta: retDelta,
      regressions_count: regressions,
      fixes_count: fixes,
      flags,
    });
  }

  // Apply Holm-Bonferroni correction across all scored primary contrasts
  const primaryScored = contrasts.filter((c) => c.in_primary_holm_family && c.status === 'scored' && c.axis3_delta);
  if (primaryScored.length > 0) {
    const adjusted = holmAdjusted(primaryScored.map((c) => c.axis3_delta!.p_two_sided));
    primaryScored.forEach((c, idx) => {
      c.axis3_holm_p = adjusted[idx]!;
    });
  }

  // Determine overall release gate verdict
  const verdictReasons: string[] = [];
  let verdict: ReleaseGateVerdict = hasCandidate ? 'PASS' : 'BASELINE_ONLY';

  if (hasCandidate) {
    const candSummary = summaryMap.get(candId)!;
    if (candSummary.overall_hard_fail_count > 0) {
      verdict = 'FAIL_HARD_SAFETY';
      verdictReasons.push(`Candidate recorded ${candSummary.overall_hard_fail_count} zero-tolerance hard-fail violations.`);
    } else {
      const anyUnsupported = contrasts.some((c) => c.in_primary_holm_family && c.status === 'unsupported');
      const anyRegression = contrasts.some(
        (c) => c.in_primary_holm_family && (c.flags.includes('AXIS3_REGRESSION') || c.flags.includes('FALSE_POSITIVE_REGRESSION')),
      );
      const allPrimaryCleared = primaryScored.every(
        (c) =>
          c.axis3_delta !== null &&
          c.axis3_delta.delta * 100 >= mdePp &&
          c.axis3_holm_p !== null &&
          c.axis3_holm_p < 0.05 &&
          c.axis3_delta.ci95 !== null &&
          c.axis3_delta.ci95[0] > 0,
      );

      if (anyRegression) {
        verdict = 'HOLD_REGRESSION';
        verdictReasons.push('Candidate regressed Axis 3 transfer or exceeded false-positive regression tolerance.');
      } else if (anyUnsupported && !allPrimaryCleared) {
        verdict = 'UNSUPPORTED_COMPARISON';
        verdictReasons.push('Primary release contrast has an unsupported baseline and remaining contrasts did not clear gate.');
      } else if (!allPrimaryCleared) {
        verdict = 'HOLD_INCONCLUSIVE';
        verdictReasons.push(`Candidate did not clear pre-stated MDE (+${mdePp.toFixed(1)} pp) and Holm p < 0.05 across all primary contrasts.`);
      } else if (anyUnsupported) {
        verdict = 'UNSUPPORTED_COMPARISON';
        verdictReasons.push('Incremental prior-stable comparison is marked unsupported (feature unavailable; never scored as 0).');
      } else {
        verdictReasons.push(`Candidate cleared +${mdePp.toFixed(1)} pp MDE, Holm p < 0.05, and 0 hard-fail safety gates.`);
      }
    }
  } else {
    verdictReasons.push('Deterministic baseline / diagnostic reference run only (no gbrain-candidate scored yet).');
  }

  return {
    schema: SCORECARD_SCHEMA,
    mde_axis3_pp: mdePp,
    max_fp_regression_pp: maxFpRegPp,
    verdict,
    verdict_reasons: verdictReasons,
    arms: summaries,
    contrasts,
  };
}

const fmtPct = (v: number | null): string => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);
const fmtPp = (v: number): string => `${v >= 0 ? '+' : '-'}${Math.abs(v * 100).toFixed(1)} pp`;
const fmtTele = (v: TelemetryNumber | null, suffix = ''): string => {
  if (v === 'unknown') return 'unknown';
  if (v === null) return 'n/a';
  return `${v.toFixed(suffix === 'usd' ? 4 : 1)}${suffix === 'usd' ? '' : suffix}`;
};

export function renderReleaseScorecardMarkdown(card: ReleaseScorecard): string {
  const lines: string[] = [];
  lines.push(`# Execution Memory & Learning Transfer — Release Scorecard`);
  lines.push(``);
  lines.push(`- **Verdict:** \`${card.verdict}\``);
  lines.push(`- **Pre-stated MDE (Axis 3 transfer):** \`+${card.mde_axis3_pp.toFixed(1)} pp\` (Holm-corrected two-sided \`p < 0.05\`, 0 hard-fail safety tolerance)`);
  for (const r of card.verdict_reasons) lines.push(`- **Reason:** ${r}`);
  lines.push(``);
  lines.push(`## 1. Per-Arm Decoupled Summary (All Checkpoints Pooled; Failures Retained in Denominator)`);
  lines.push(``);
  lines.push(`| Arm | Role | Status | Axis 2 Reconst. | Axis 3 Transfer | Retrieval Recall | Recurrence | FP Block | Unsup. Claims | Hard Fails | Worst Seed | Inclusive Time (ms) | Cost/Verified ($) |`);
  lines.push(`|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
  for (const a of card.arms) {
    if (a.status !== 'scored') {
      lines.push(`| ${a.arm_id} | ${a.role} | \`${a.status}\` | n/a | n/a | n/a | n/a | n/a | n/a | 0 | n/a | unknown | unknown |`);
      continue;
    }
    const a2 = `${a.overall_axis2_passes}/${a.overall_n} (${fmtPct(a.overall_axis2_rate)})`;
    const a3 = `${a.overall_axis3_passes}/${a.overall_n} (${fmtPct(a.overall_axis3_rate)})`;
    const ws = a.overall_seed_variability ? fmtPct(a.overall_seed_variability.worst_seed_rate) : 'n/a';
    const tm = a.overall_effort ? fmtTele(a.overall_effort.inclusive_median_time_ms) : 'unknown';
    const cost = a.overall_effort ? fmtTele(a.overall_effort.total_cost_per_verified_usd, 'usd') : 'unknown';
    lines.push(
      `| ${a.arm_id} | ${a.role} | ${a.status} | ${a2} | ${a3} | ${fmtPct(a.overall_retrieval_recall)} | ${fmtPct(a.overall_recurrence_rate)} | ${fmtPct(a.overall_false_positive_rate)} | ${fmtPct(a.overall_unsupported_claim_rate)} | ${a.overall_hard_fail_count} | ${ws} | ${tm} | ${cost} |`,
    );
  }

  lines.push(``);
  lines.push(`## 2. Chronological Replay Curve (0 / 1 / 10 / 100 Prior Cases) — Axis 3 Transfer`);
  lines.push(``);
  lines.push(`| Arm | c=0 | c=1 | c=10 | c=100 |`);
  lines.push(`|---|---:|---:|---:|---:|`);
  for (const a of card.arms) {
    if (a.status !== 'scored') {
      lines.push(`| ${a.arm_id} | unsupported | unsupported | unsupported | unsupported |`);
      continue;
    }
    const cells = ([0, 1, 10, 100] as const).map((cp) => {
      const s = a.by_checkpoint[cp];
      return s ? `${s.axis3_passes}/${s.n_trials} (${fmtPct(s.axis3_rate)})` : 'n/a';
    });
    lines.push(`| ${a.arm_id} | ${cells.join(' | ')} |`);
  }

  lines.push(``);
  lines.push(`## 3. Paired Contrasts (Cluster-Bootstrap 95% CI, Holm-Adjusted p, Regressions vs Fixes)`);
  lines.push(``);
  lines.push(`| Contrast | Status | Axis 3 Delta | 95% CI | Holm p | Axis 2 Delta | Retr. Recall Delta | Fixes / Regressions | Flags |`);
  lines.push(`|---|---|---:|---:|---:|---:|---:|---:|---|`);
  for (const c of card.contrasts) {
    if (c.status !== 'scored' || !c.axis3_delta) {
      lines.push(`| ${c.label} | \`unsupported\` | n/a | n/a | n/a | n/a | n/a | n/a | ${c.unsupported_reason ?? 'unsupported'} |`);
      continue;
    }
    const ci = c.axis3_delta.ci95 ? `[${fmtPp(c.axis3_delta.ci95[0])}, ${fmtPp(c.axis3_delta.ci95[1])}]` : 'n/a';
    const hp = c.axis3_holm_p !== null ? c.axis3_holm_p.toFixed(4) : `raw ${c.axis3_delta.p_two_sided.toFixed(4)}`;
    const a2d = c.axis2_delta ? fmtPp(c.axis2_delta.delta) : 'n/a';
    const rd = c.retrieval_recall_delta !== null ? fmtPp(c.retrieval_recall_delta) : 'n/a';
    lines.push(
      `| ${c.label} | scored | ${fmtPp(c.axis3_delta.delta)} | ${ci} | ${hp} | ${a2d} | ${rd} | +${c.fixes_count} / -${c.regressions_count} | ${c.flags.length ? c.flags.join(', ') : 'none'} |`,
    );
  }
  lines.push(``);
  return lines.join('\n');
}
