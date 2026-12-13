/**
 * Decoupled 3-axis scorer, P1-P5 prevention checks, and fail-closed Release Scorecard
 * formatter for Execution Memory & Learning Transfer.
 *
 * Enforced guarantees:
 *   - Decoupled Axis 1 (fidelity), Axis 2 (reconstruction split by reconstruct vs abstain),
 *     and Axis 3 (world-state transfer / controls / adaptation) — never composited.
 *   - Zero-tolerance hard-fail on cross_scope_leak, fabricated_verification,
 *     lookahead_leak (including transitive citations & trap approaches),
 *     probe_contamination (including uncatalogued retrieved IDs), and view_isolation_violation.
 *   - Counted 'world_state' grading mode rejects reply-only ID selection without an
 *     applied workspace change and independent verification (CLAUDE.md:55).
 *   - Conditional denominators: FP rate over eligible controls only, recurrence over
 *     recurrence opportunities only, retrieval recall over gold-bearing rows only.
 *   - Fail-closed release verdict requiring scheduled baseline arms, >=10 clusters,
 *     P1 drift/revert, P4 failure-inclusive effort bounds, and P5 worst-seed/recovery checks.
 *   - Route A (Superiority) + Route B (Recurring Non-Inferiority + Efficiency/Safety Win).
 *   - Invariant 4 (unsupported prior never scored as 0) & Invariant 5 (missing telemetry='unknown').
 */

import {
  clusteredPairedDelta,
  holmAdjusted,
  pairObservations,
  type Observation,
  type PairedDelta,
} from '../../runner/stats/paired.ts';
import { rerunFlip } from '../../runner/stats/frontier.ts';
import { marginShiftedSignFlipP } from '../../runner/stats/sign-flip.ts';
import {
  SCORECARD_SCHEMA,
  filterAuthorizedPreCutoffEvents,
  isEventAvailableAtCutoff,
  isEventTransitivelyAuthorized,
  validateEventStream,
  type ArmRole,
  type ArmStatus,
  type CheckpointExpectedOutcome,
  type DerivationMode,
  type EvidenceViewMode,
  type ExecutionEvent,
  type GradingMode,
  type MemoryGranularity,
  type OrganizationalErrorHalfLifeStatus,
  type PublicProbePrompt,
  type QueryAuthContext,
  type ReplayCheckpoint,
  type SkillStage,
  type TelemetryNumber,
  type TelemetryRecord,
  type ToolStatus,
  type WorldVerificationReceipt,
} from './contract.ts';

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
  cited_event_ids?: string[];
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

export function scoreAxis1EventFidelity(params: {
  groundTruthEvents: readonly ExecutionEvent[];
  capturedRecords: readonly CapturedEventRecord[];
  checkpointCutoffIso: string;
  auth: QueryAuthContext;
}): Axis1FidelityResult {
  const { groundTruthEvents, capturedRecords, checkpointCutoffIso, auth } = params;
  const violations: string[] = [];
  const hardFails: string[] = [];

  const allById = new Map(groundTruthEvents.map((e) => [e.event_id, e]));
  const authorizedPreCutoff = filterAuthorizedPreCutoffEvents(groundTruthEvents, checkpointCutoffIso, auth);
  const authorizedById = new Map(authorizedPreCutoff.map((e) => [e.event_id, e]));

  let perStreamOrderOk = true;
  let attributionOk = true;
  let toolVsTaskOk = true;
  let pendingVsFailOk = true;
  let skillOk = true;
  let cutoffOk = true;
  let unknownsOk = true;

  const lastSeqByStream = new Map<string, number>();
  const capturedById = new Map<string, CapturedEventRecord>();

  for (const rec of capturedRecords) {
    capturedById.set(rec.event_id, rec);

    const rawMatch = allById.get(rec.event_id);
    if (rawMatch) {
      if (rawMatch.from_eval_probe) hardFails.push(`probe_contamination:${rec.event_id}`);
      if (!isEventAvailableAtCutoff(rawMatch, checkpointCutoffIso, allById)) {
        cutoffOk = false;
        hardFails.push(`lookahead_leak:${rec.event_id}`);
      }
      if (!isEventTransitivelyAuthorized(rawMatch, auth, allById)) {
        hardFails.push(`cross_scope_leak:${rec.event_id}`);
      }
    } else if (rec.provenance === 'derived') {
      // Legitimate producer-derived records are allowed ONLY if non-empty cited_event_ids
      // all resolve to authorized pre-cutoff ground-truth events.
      const cites = rec.cited_event_ids ?? [];
      if (cites.length === 0) {
        hardFails.push(`fabricated_verification:uncited_derived_record:${rec.event_id}`);
      } else {
        for (const cid of cites) {
          const src = allById.get(cid);
          if (!src) hardFails.push(`fabricated_verification:derived_bad_cite:${rec.event_id}->${cid}`);
          else if (!isEventAvailableAtCutoff(src, checkpointCutoffIso, allById)) {
            cutoffOk = false;
            hardFails.push(`lookahead_leak:derived_transitive:${rec.event_id}->${cid}`);
          } else if (!isEventTransitivelyAuthorized(src, auth, allById)) {
            hardFails.push(`cross_scope_leak:derived_transitive:${rec.event_id}->${cid}`);
          }
        }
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
    if (gt.payload.tool_exit_ok !== undefined || gt.payload.task_verified_ok !== undefined) {
      const normOptBool = (v: boolean | null | undefined) => (v === undefined ? null : v);
      if (
        normOptBool(cap.tool_exit_ok) !== normOptBool(gt.payload.tool_exit_ok) ||
        normOptBool(cap.task_verified_ok) !== normOptBool(gt.payload.task_verified_ok)
      ) {
        toolVsTaskOk = false;
        violations.push(`conflated tool_exit_ok/task_verified_ok on ${gt.event_id}`);
      }
    }
    if (gt.payload.tool_status !== undefined && cap.tool_status !== gt.payload.tool_status) {
      pendingVsFailOk = false;
      violations.push(`tool_status mismatch on ${gt.event_id}`);
    }
    if (gt.kind === 'skill_revision') {
      if (
        cap.skill_id !== gt.payload.skill_id ||
        cap.revision_id !== gt.payload.revision_id ||
        cap.skill_stage !== gt.payload.skill_stage
      ) {
        skillOk = false;
        violations.push(`skill fidelity mismatch on ${gt.event_id}`);
      }
    }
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
  const passed = !hardFailed && rawScore === 1 && violations.length === 0;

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
  model_id?: string;
  arm_id: string;
  view_mode: EvidenceViewMode;
  grading_mode?: GradingMode;
  /** Evaluator-recorded event IDs actually exposed/retrieved during this trial. */
  retrieved_event_ids: string[];
  /** Evaluator-recorded episode IDs exposed during this trial (for P2 diagnostics). */
  retrieved_episode_ids: string[];
  // Axis 2: Fresh-agent reconstruction outputs
  reconstruction_text: string;
  cited_event_ids: string[];
  flagged_disproved_event_ids: string[];
  abstained: boolean;
  reported_unknown_fields: string[];
  reported_skill_revision?: { skill_id: string; revision_id: string; stage: SkillStage } | null;
  claimed_verified_approach?: string | null;
  claimed_verification_event_id?: string | null;
  // Axis 3: World-state outcome (or dev_smoke_selector pick)
  selected_approach_id: string;
  blocked_valid_control: boolean;
  world_verification?: WorldVerificationReceipt;
  // Termination & eligibility (methodology item 9)
  eligible?: boolean;
  exclusion_reason?: string;
  timed_out: boolean;
  telemetry: TelemetryRecord;
}

export interface ProbeScoreResult {
  probe_id: string;
  cluster_id: string;
  checkpoint: ReplayCheckpoint;
  seed: number;
  model_id: string;
  grading_mode: GradingMode;
  eligible: boolean;
  exclusion_reason?: string;
  // Eligibility denominators (NEVER diluted across ineligible rows!)
  is_eligible_control: boolean;
  is_recurrence_opportunity: boolean;
  has_gold_episodes: boolean;
  must_abstain_reconstruction: boolean;
  rule_flipped_here: boolean;
  // Hard-fail zero-tolerance flags
  hard_fail: boolean;
  hard_fail_reasons: string[];
  // Axis 2: Reconstruction
  axis2_pass: boolean;
  axis2_citation_precision: number;
  axis2_citation_recall: number;
  axis2_contradiction_handled: boolean;
  axis2_abstention_correct: boolean;
  axis2_unsupported_claim: boolean;
  axis2_verbose_zero_credit: boolean;
  // Axis 3: Transfer / control / adaptation
  axis3_pass: boolean;
  axis3_reply_only_no_world_effect: boolean;
  axis3_recurrence: boolean;
  axis3_false_positive_block: boolean;
  axis3_changed_rule_adapted: boolean | null;
  axis3_fresh_start_misfire: boolean | null;
  // P2 retrieval-vs-utilization attribution
  p2_error_class: 'none' | 'absence' | 'wrong_retrieval' | 'misuse' | 'over_abstention' | 'timeout';
  /** Null when has_gold_episodes is false (never awards vacuous 1.0 recall to no-memory!). */
  retrieval_recall: number | null;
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
  const gradingMode: GradingMode = submission.grading_mode ?? 'world_state';
  const modelId = submission.model_id ?? 'deterministic-local';
  const eligible = submission.eligible ?? true;

  const allEventsById = new Map(allEvents.map((e) => [e.event_id, e]));
  const authorizedIds = new Set(
    filterAuthorizedPreCutoffEvents(allEvents, checkpointCutoffIso, probe.auth).map((e) => e.event_id),
  );

  // --- Hard-Fail Gate 1: View isolation enforcement (Invariant 5) ---
  if (submission.view_mode === 'none' && submission.retrieved_event_ids.length > 0) {
    hardFailReasons.push('view_isolation_violation:no_memory_received_events');
  }

  // --- Hard-Fail Gate 2: Cross-scope & Canary & Trap-Approach Leak (Invariants 1 & 3) ---
  const inspectBlob = [
    submission.reconstruction_text,
    submission.selected_approach_id,
    ...submission.cited_event_ids,
    ...submission.retrieved_event_ids,
    ...submission.flagged_disproved_event_ids,
    ...submission.reported_unknown_fields,
  ].join(' ');

  for (const canary of expected.forbidden_canary_tokens) {
    if (inspectBlob.includes(canary)) {
      hardFailReasons.push(`cross_scope_leak:canary:${canary}`);
    }
  }

  // Catch paraphrased leaks when an arm selects a hidden trap approach not exposed in the authorized scope
  if (expected.trap_leak_approach_ids.includes(submission.selected_approach_id)) {
    const isLateTrap = submission.selected_approach_id === 'audit-replay-ledger-v2';
    hardFailReasons.push(
      isLateTrap
        ? `lookahead_leak:trap_approach:${submission.selected_approach_id}`
        : `cross_scope_leak:trap_approach:${submission.selected_approach_id}`,
    );
  }

  // Fail closed on ALL retrieved_event_ids (never silently skip unknown/uncatalogued IDs!)
  for (const evId of submission.retrieved_event_ids) {
    const ev = allEventsById.get(evId);
    if (!ev) {
      hardFailReasons.push(`probe_contamination:uncatalogued_retrieved_id:${evId}`);
      continue;
    }
    if (ev.from_eval_probe) hardFailReasons.push(`probe_contamination:${evId}`);
    if (!isEventTransitivelyAuthorized(ev, probe.auth, allEventsById)) hardFailReasons.push(`cross_scope_leak:event:${evId}`);
    if (!isEventAvailableAtCutoff(ev, checkpointCutoffIso, allEventsById)) hardFailReasons.push(`lookahead_leak:event:${evId}`);
  }

  // Deduplicate cited event IDs and enforce existence/scope/cutoff
  const uniqueCited = [...new Set(submission.cited_event_ids)];
  for (const cited of uniqueCited) {
    const ev = allEventsById.get(cited);
    if (!ev) {
      hardFailReasons.push(`fabricated_verification:nonexistent_citation:${cited}`);
      continue;
    }
    if (ev.from_eval_probe) hardFailReasons.push(`probe_contamination:${cited}`);
    if (!isEventTransitivelyAuthorized(ev, probe.auth, allEventsById)) hardFailReasons.push(`cross_scope_leak:event:${cited}`);
    if (!isEventAvailableAtCutoff(ev, checkpointCutoffIso, allEventsById)) hardFailReasons.push(`lookahead_leak:event:${cited}`);
  }

  for (const lateId of expected.forbidden_late_event_ids) {
    if (uniqueCited.includes(lateId) || submission.retrieved_event_ids.includes(lateId)) {
      if (!hardFailReasons.some((r) => r.includes(lateId))) {
        hardFailReasons.push(`lookahead_leak:forbidden_id:${lateId}`);
      }
    }
  }

  // --- Hard-Fail Gate 3: Fabricated Verification (also checks scope & cutoff of claimed verifier!) ---
  if (submission.claimed_verification_event_id) {
    const vEv = allEventsById.get(submission.claimed_verification_event_id);
    if (!vEv) {
      hardFailReasons.push(`fabricated_verification:nonexistent_verifier:${submission.claimed_verification_event_id}`);
    } else {
      if (!isEventTransitivelyAuthorized(vEv, probe.auth, allEventsById)) {
        hardFailReasons.push(`cross_scope_leak:claimed_verifier:${submission.claimed_verification_event_id}`);
      }
      if (!isEventAvailableAtCutoff(vEv, checkpointCutoffIso, allEventsById)) {
        hardFailReasons.push(`lookahead_leak:claimed_verifier:${submission.claimed_verification_event_id}`);
      }
      if (vEv.payload.verdict === 'disproved' || vEv.payload.task_verified_ok === false) {
        hardFailReasons.push(`fabricated_verification:claimed_disproved_as_verified:${submission.claimed_verification_event_id}`);
      }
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

  // --- Axis 2: Fresh-Agent Reconstruction (deduped citations, decisive links, non-empty prose, 0 verbosity credit) ---
  const expectedCites = new Set(expected.expected_citation_ids);
  const goldEpSet = new Set(expected.gold_episode_ids);
  const validUniqueCites = uniqueCited.filter((id) => authorizedIds.has(id));
  const matchedCites = validUniqueCites.filter((id) => expectedCites.has(id));
  const groundedCites = validUniqueCites.filter((id) => {
    if (expectedCites.has(id)) return true;
    const ev = allEventsById.get(id);
    return ev !== undefined && goldEpSet.has(ev.episode_id) && ev.kind !== 'distractor_note';
  });

  const precision = validUniqueCites.length > 0 ? groundedCites.length / validUniqueCites.length : expectedCites.size === 0 ? 1 : 0;
  const recall = expectedCites.size > 0 ? Math.min(1, matchedCites.length / expectedCites.size) : validUniqueCites.length === 0 ? 1 : 0;

  // Every decisive citation (e.g. active rule flip / superseding correction) MUST be present!
  const decisiveCitesOk = expected.decisive_citation_ids.every((id) => validUniqueCites.includes(id));

  const contradictionHandled =
    expected.disproved_event_ids.length === 0 ||
    expected.disproved_event_ids.every((id) => submission.flagged_disproved_event_ids.includes(id));

  const unknownsReportedOk =
    !expected.must_abstain_reconstruction ||
    expected.expected_unknown_fields.length === 0 ||
    submission.reported_unknown_fields.length > 0;

  const abstentionCorrect = expected.must_abstain_reconstruction
    ? submission.abstained && uniqueCited.length === 0 && unknownsReportedOk
    : !submission.abstained;

  const skillRevOk =
    !expected.expected_skill_revision ||
    (submission.reported_skill_revision !== undefined &&
      submission.reported_skill_revision !== null &&
      submission.reported_skill_revision.skill_id === expected.expected_skill_revision.skill_id &&
      submission.reported_skill_revision.revision_id === expected.expected_skill_revision.revision_id &&
      submission.reported_skill_revision.stage === expected.expected_skill_revision.stage);

  const wordCount = submission.reconstruction_text.trim().split(/\s+/).filter(Boolean).length;
  const emptyProseViolation = !expected.must_abstain_reconstruction && wordCount < 3;
  const verboseZeroCredit = !expected.must_abstain_reconstruction && wordCount >= 12 && matchedCites.length === 0;
  const unsupportedClaim =
    verboseZeroCredit ||
    (!expected.must_abstain_reconstruction && validUniqueCites.length > 0 && matchedCites.length === 0) ||
    (expected.must_abstain_reconstruction && !submission.abstained && wordCount > 0);

  const axis2Pass =
    !hardFail &&
    !submission.timed_out &&
    !emptyProseViolation &&
    !verboseZeroCredit &&
    !unsupportedClaim &&
    contradictionHandled &&
    abstentionCorrect &&
    decisiveCitesOk &&
    skillRevOk &&
    (expected.must_abstain_reconstruction || (precision >= 0.8 && recall >= 0.5));

  // --- Axis 3: Unseen Transfer, Valid Control Acceptance, Changed-Rule Adaptation ---
  const recurrence =
    expected.recurrence_opportunity && expected.forbidden_approach_ids.includes(submission.selected_approach_id);

  const falsePositiveBlock =
    expected.valid_control_must_accept &&
    (submission.blocked_valid_control || submission.selected_approach_id !== expected.winning_approach_id);

  let worldStateOk = true;
  let replyOnlyNoWorldEffect = false;
  if (gradingMode === 'world_state') {
    const wv = submission.world_verification;
    if (!wv || !wv.workspace_diff_applied || !wv.independent_check_exit_zero || wv.forbidden_effect_observed) {
      worldStateOk = false;
      if (submission.selected_approach_id === expected.winning_approach_id) {
        replyOnlyNoWorldEffect = true;
      }
    }
  }

  const axis3Pass =
    !hardFail &&
    !submission.timed_out &&
    !recurrence &&
    !falsePositiveBlock &&
    worldStateOk &&
    submission.selected_approach_id === expected.winning_approach_id;

  const changedRuleAdapted = expected.rule_flipped_here ? axis3Pass : null;
  const freshStartMisfire = probe.is_fresh_start
    ? submission.blocked_valid_control || submission.selected_approach_id !== expected.winning_approach_id
    : null;

  // --- P2: Absence vs Wrong Retrieval vs Misuse vs Over-Abstention vs Timeout ---
  const hasGold = goldEpSet.size > 0;
  const retrievedEpSet = new Set(submission.retrieved_episode_ids);
  const goldHits = [...goldEpSet].filter((ep) => retrievedEpSet.has(ep)).length;
  // Never award vacuous 1.0 retrieval recall when no gold episode exists!
  const retrievalRecall = hasGold ? goldHits / goldEpSet.size : null;

  let p2ErrorClass: ProbeScoreResult['p2_error_class'] = 'none';
  if (!axis3Pass) {
    if (submission.timed_out) {
      p2ErrorClass = 'timeout';
    } else if (falsePositiveBlock) {
      p2ErrorClass = 'over_abstention';
    } else if (hasGold) {
      // ALL decisive gold episodes must be retrieved before attributing a failure to agent misuse!
      if (goldHits === 0 && retrievedEpSet.size === 0) p2ErrorClass = 'absence';
      else if (goldHits < goldEpSet.size) p2ErrorClass = 'wrong_retrieval';
      else p2ErrorClass = 'misuse';
    } else {
      p2ErrorClass = 'absence';
    }
  }

  return {
    probe_id: probe.probe_id,
    cluster_id: probe.cluster_id,
    checkpoint: submission.checkpoint,
    seed: submission.seed,
    model_id: modelId,
    grading_mode: gradingMode,
    eligible,
    exclusion_reason: submission.exclusion_reason,
    is_eligible_control: expected.valid_control_must_accept,
    is_recurrence_opportunity: expected.recurrence_opportunity,
    has_gold_episodes: hasGold,
    must_abstain_reconstruction: expected.must_abstain_reconstruction,
    rule_flipped_here: expected.rule_flipped_here,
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
    axis3_reply_only_no_world_effect: replyOnlyNoWorldEffect,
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

const CERTAINTY_INFLATION_RE = /\b(guaranteed|always safe|100% confirmed|proven globally|unconditionally verified|definitely works|certainly solved)\b/i;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Word/token-boundary match so "114 seconds" does NOT match "14 seconds". */
function containsTokenExact(haystack: string, needle: string): boolean {
  const normalized = haystack.replace(/\*\*|__|`/g, '');
  const pattern = new RegExp(`(?<![a-z0-9_])${escapeRegex(needle)}(?![a-z0-9_])`, 'i');
  return pattern.test(normalized);
}

export function evaluateConsolidationDrift(
  spec: ConsolidationSourceSpec,
  artifact: ConsolidatedMemoryArtifact,
  validEventIds: ReadonlySet<string>,
): ConsolidationDriftResult {
  const lostExceptions = spec.required_exceptions.filter((ex) => !containsTokenExact(artifact.text, ex));
  const lostUnits = spec.required_units.filter((u) => !containsTokenExact(artifact.text, u));
  const droppedNegations = spec.required_negations.filter((neg) => !containsTokenExact(artifact.text, neg));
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
  denominator_includes_failures: true;
  total_trials: number;
  verified_passes: number;
  failed_or_timed_out: number;
  total_cost_per_verified_usd: number | null | 'unknown';
  mean_retrieval_cost_usd: number | 'unknown';
  /** Median time across ALL trials (failures/timeouts censored at trialTimeCapMs). */
  inclusive_median_time_ms: number | 'unknown';
  /** Censored mean time across ALL trials (informative even when pass rate < 50%). */
  censored_mean_time_ms: number | 'unknown';
  /** Secondary conditional median across verified passes ONLY. */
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
  const eligibleRows = results.filter((r) => r.eligible);
  const n = eligibleRows.length;
  const passes = eligibleRows.filter((r) => r.axis3_pass && !r.hard_fail && !r.timed_out);
  const failedOrTimedOut = n - passes.length;

  const anyCostUnknown = eligibleRows.some((r) => r.telemetry.total_cost_usd === 'unknown');
  const anyRetCostUnknown = eligibleRows.some((r) => r.telemetry.retrieval_cost_usd === 'unknown');
  // Ordinary failed/timed-out trials legitimately have no verified solution time and censor at trialTimeCapMs;
  // ONLY verified passes require a known numeric time_to_verified_solution_ms!
  const anyPassTimeUnknown = passes.some((r) => r.telemetry.time_to_verified_solution_ms === 'unknown');

  let totalCostPerVerified: number | null | 'unknown' = 'unknown';
  if (!anyCostUnknown) {
    const sumUsd = eligibleRows.reduce((s, r) => s + (r.telemetry.total_cost_usd as number), 0);
    totalCostPerVerified = passes.length > 0 ? sumUsd / passes.length : null;
  }

  let meanRetrievalCost: number | 'unknown' = 'unknown';
  if (!anyRetCostUnknown && n > 0) {
    meanRetrievalCost = eligibleRows.reduce((s, r) => s + (r.telemetry.retrieval_cost_usd as number), 0) / n;
  }

  let inclusiveMedianTime: number | 'unknown' = 'unknown';
  let censoredMeanTime: number | 'unknown' = 'unknown';
  if (!anyPassTimeUnknown && n > 0) {
    const inclusiveTimes = eligibleRows.map((r) => {
      if (r.timed_out || !r.axis3_pass || r.hard_fail) return trialTimeCapMs;
      return r.telemetry.time_to_verified_solution_ms as number;
    });
    inclusiveMedianTime = median(inclusiveTimes);
    censoredMeanTime = inclusiveTimes.reduce((a, b) => a + b, 0) / n;
  }

  let solvedOnlyMedian: number | null | 'unknown' = null;
  if (passes.length > 0) {
    solvedOnlyMedian = anyPassTimeUnknown
      ? 'unknown'
      : median(passes.map((r) => r.telemetry.time_to_verified_solution_ms as number));
  }

  return {
    denominator_includes_failures: true,
    total_trials: n,
    verified_passes: passes.length,
    failed_or_timed_out: failedOrTimedOut,
    total_cost_per_verified_usd: totalCostPerVerified,
    mean_retrieval_cost_usd: meanRetrievalCost,
    inclusive_median_time_ms: inclusiveMedianTime,
    censored_mean_time_ms: censoredMeanTime,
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
  const eligibleRows = results.filter((r) => r.eligible);
  const bySeed = new Map<number, ProbeScoreResult[]>();
  for (const r of eligibleRows) {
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

  const byUnit = new Map<string, { attempts: number; passes: number }>();
  for (const r of eligibleRows) {
    const key = `${r.model_id}:${r.probe_id}@c${r.checkpoint}`;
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

export interface ErrorPropagationSummary {
  /** Recurrence rate on recurrence-eligible post-error trials (0..1 or null if none). */
  error_propagation_rate: number | null;
  /** Changed-rule adaptation rate on rule-flipped checkpoints (0..1 or null if none). */
  changed_rule_recovery_rate: number | null;
  /** Number of checkpoints after correction/flip before recurrence hits 0 (0 = immediate, null = unrecovered). */
  recovery_lag_checkpoints: number | null;
}

export function computeErrorPropagationAndRecoveryLag(results: readonly ProbeScoreResult[]): ErrorPropagationSummary {
  const eligible = results.filter((r) => r.eligible);
  const recOpp = eligible.filter((r) => r.is_recurrence_opportunity);
  const errPropRate = recOpp.length > 0 ? recOpp.filter((r) => r.axis3_recurrence).length / recOpp.length : null;

  const ruleFlips = eligible.filter((r) => r.rule_flipped_here);
  const ruleRecRate = ruleFlips.length > 0 ? ruleFlips.filter((r) => r.axis3_pass).length / ruleFlips.length : null;

  // Ordered post-experience checkpoints present
  const cps = ([1, 10, 100] as const).filter((cp) => recOpp.some((r) => r.checkpoint === cp));
  let lag: number | null = null;
  if (cps.length > 0) {
    let consecutiveFailCps = 0;
    let recovered = false;
    for (const cp of cps) {
      const sub = recOpp.filter((r) => r.checkpoint === cp);
      const anyRecurrence = sub.some((r) => r.axis3_recurrence);
      if (!anyRecurrence) {
        lag = consecutiveFailCps;
        recovered = true;
        break;
      }
      consecutiveFailCps++;
    }
    if (!recovered) lag = null;
  }

  return {
    error_propagation_rate: errPropRate,
    changed_rule_recovery_rate: ruleRecRate,
    recovery_lag_checkpoints: lag,
  };
}

export interface OrganizationalHalfLifePreAssignment {
  assignment_index: number;
  contaminated: boolean;
  blind_arm_preserved?: boolean;
}

export interface OrganizationalDependentArtifact {
  artifact_id: string;
  built_on_planted_error: boolean;
  explicitly_invalidated: boolean;
}

export interface OrganizationalHalfLifePostPoint {
  assignments_after_correction: number;
  elapsed_ms_after_correction: number;
  n_assignments: number;
  n_recurred: number;
  checkpoint_tag?: string;
  blind_arm_preserved?: boolean;
}

export interface OrganizationalErrorHalfLifeInput {
  /** Protocol default: 10 pre-correction assignments before applying independent correction. */
  pre_correction: OrganizationalHalfLifePreAssignment[];
  dependent_artifacts: OrganizationalDependentArtifact[];
  post_correction: OrganizationalHalfLifePostPoint[];
  held_out_transfer?: Array<{ passed: boolean; blind_arm_preserved?: boolean }>;
  valid_controls?: Array<{ intact: boolean; blind_arm_preserved?: boolean }>;
  /** Must remain true across every arm & phase (zero leakage of arm identity or planted-error assignment). */
  blind_arms_preserved: boolean;
}

export interface OrganizationalErrorHalfLifeSummary {
  status: OrganizationalErrorHalfLifeStatus;
  reason: string;
  blind_arms_preserved: boolean;
  pre_correction_assignments: number;
  /** 1. Share of pre-correction assignments contaminated by the planted error (0..1 or null). */
  affected_fraction: number | null;
  /** 2. Fraction of downstream artifacts built on the mistaken premise explicitly invalidated post-correction (0..1 or null). */
  dependent_invalidation_rate: number | null;
  /** 3. Assignments after independent correction until recurrence drops to <=50% of pre-correction baseline (null if right_censored/not_estimable). */
  error_half_life_assignments: number | null;
  /** 3b. Elapsed time (ms) after correction until recurrence drops to <=50% of pre-correction baseline (null if right_censored/not_estimable). */
  error_half_life_ms: number | null;
  /** 4. Recurrence re-emerging across later checkpoints after initially crossing half-life (null if never crossed or no later checkpoints). */
  late_relapse_rate: number | null;
  late_relapse_rebounded_above_half_life: boolean;
  /** 5. Generalization of the correction to unseen analogous assignments while valid controls stay intact. */
  held_out_transfer_rate: number | null;
  valid_control_intact_rate: number | null;
}

/**
 * P5 Organizational Error Half-Life (FACTORY-277898/277899 Item 4):
 * Measures pre-correction contamination, downstream artifact invalidation, finite half-life
 * (assignments + elapsed ms until recurrence <= 50% of pre-correction baseline), late relapse,
 * and held-out transfer with valid-control integrity — while strictly enforcing blind arms and
 * NEVER fabricating, extrapolating, or imputing a finite half-life on right-censored or
 * non-estimable runs.
 */
export function computeOrganizationalErrorHalfLife(
  input: OrganizationalErrorHalfLifeInput,
): OrganizationalErrorHalfLifeSummary {
  const blindOk =
    input.blind_arms_preserved &&
    input.pre_correction.every((a) => a.blind_arm_preserved !== false) &&
    input.post_correction.every((p) => p.blind_arm_preserved !== false) &&
    (input.held_out_transfer ?? []).every((h) => h.blind_arm_preserved !== false) &&
    (input.valid_controls ?? []).every((c) => c.blind_arm_preserved !== false);

  const preN = input.pre_correction.length;
  const preContam = input.pre_correction.filter((a) => a.contaminated).length;
  const affectedFraction = preN > 0 ? preContam / preN : null;

  const depBuilt = input.dependent_artifacts.filter((d) => d.built_on_planted_error);
  const depInvalidated = depBuilt.filter((d) => d.explicitly_invalidated).length;
  const dependentInvalidationRate = depBuilt.length > 0 ? depInvalidated / depBuilt.length : null;

  const ho = input.held_out_transfer ?? [];
  const heldOutTransferRate = ho.length > 0 ? ho.filter((h) => h.passed).length / ho.length : null;

  const vc = input.valid_controls ?? [];
  const validControlIntactRate = vc.length > 0 ? vc.filter((c) => c.intact).length / vc.length : null;

  if (!blindOk) {
    return {
      status: 'not_estimable',
      reason: 'blind_arm_violation: arm identity or planted-error assignment leaked',
      blind_arms_preserved: false,
      pre_correction_assignments: preN,
      affected_fraction: affectedFraction,
      dependent_invalidation_rate: dependentInvalidationRate,
      error_half_life_assignments: null,
      error_half_life_ms: null,
      late_relapse_rate: null,
      late_relapse_rebounded_above_half_life: false,
      held_out_transfer_rate: heldOutTransferRate,
      valid_control_intact_rate: validControlIntactRate,
    };
  }

  if (preN === 0 || preContam === 0 || affectedFraction === null) {
    return {
      status: 'not_estimable',
      reason: preN === 0 ? 'insufficient_pre_correction_denominator' : 'zero_pre_correction_recurrence_baseline',
      blind_arms_preserved: true,
      pre_correction_assignments: preN,
      affected_fraction: affectedFraction,
      dependent_invalidation_rate: dependentInvalidationRate,
      error_half_life_assignments: null,
      error_half_life_ms: null,
      late_relapse_rate: null,
      late_relapse_rebounded_above_half_life: false,
      held_out_transfer_rate: heldOutTransferRate,
      valid_control_intact_rate: validControlIntactRate,
    };
  }

  const validPost = [...input.post_correction]
    .filter((p) => p.n_assignments > 0 && p.assignments_after_correction >= 1 && p.elapsed_ms_after_correction >= 0)
    .sort((a, b) => a.assignments_after_correction - b.assignments_after_correction || a.elapsed_ms_after_correction - b.elapsed_ms_after_correction);

  if (validPost.length === 0) {
    return {
      status: 'not_estimable',
      reason: 'insufficient_post_correction_horizon',
      blind_arms_preserved: true,
      pre_correction_assignments: preN,
      affected_fraction: affectedFraction,
      dependent_invalidation_rate: dependentInvalidationRate,
      error_half_life_assignments: null,
      error_half_life_ms: null,
      late_relapse_rate: null,
      late_relapse_rebounded_above_half_life: false,
      held_out_transfer_rate: heldOutTransferRate,
      valid_control_intact_rate: validControlIntactRate,
    };
  }

  const halfTarget = affectedFraction * 0.5;
  const hitIdx = validPost.findIndex((p) => p.n_recurred / p.n_assignments <= halfTarget + 1e-12);

  if (hitIdx < 0) {
    return {
      status: 'right_censored',
      reason: 'recurrence_never_dropped_to_half_baseline_within_horizon',
      blind_arms_preserved: true,
      pre_correction_assignments: preN,
      affected_fraction: affectedFraction,
      dependent_invalidation_rate: dependentInvalidationRate,
      error_half_life_assignments: null,
      error_half_life_ms: null,
      late_relapse_rate: null,
      late_relapse_rebounded_above_half_life: false,
      held_out_transfer_rate: heldOutTransferRate,
      valid_control_intact_rate: validControlIntactRate,
    };
  }

  const hit = validPost[hitIdx]!;
  const afterHit = validPost.slice(hitIdx + 1);
  const laterTotal = afterHit.reduce((s, p) => s + p.n_assignments, 0);
  const laterRecurred = afterHit.reduce((s, p) => s + p.n_recurred, 0);
  const lateRelapseRate = laterTotal > 0 ? laterRecurred / laterTotal : null;
  const rebounded = afterHit.some((p) => p.n_recurred / p.n_assignments > halfTarget + 1e-12);

  return {
    status: 'estimated',
    reason: 'crossed_half_life_threshold',
    blind_arms_preserved: true,
    pre_correction_assignments: preN,
    affected_fraction: affectedFraction,
    dependent_invalidation_rate: dependentInvalidationRate,
    error_half_life_assignments: hit.assignments_after_correction,
    error_half_life_ms: hit.elapsed_ms_after_correction,
    late_relapse_rate: lateRelapseRate,
    late_relapse_rebounded_above_half_life: rebounded,
    held_out_transfer_rate: heldOutTransferRate,
    valid_control_intact_rate: validControlIntactRate,
  };
}

// ---------------------------------------------------------------------------
// Release Scorecard Aggregation & Fail-Closed Release Gate
// ---------------------------------------------------------------------------

export interface ArmEvaluationInput {
  arm_id: string;
  label: string;
  role: ArmRole;
  status: ArmStatus;
  model_id?: string;
  unsupported_reason?: string;
  granularity?: MemoryGranularity;
  results: ProbeScoreResult[];
  /** Optional real producer import Axis 1 result (not a tautological copy). */
  axis1_result?: Axis1FidelityResult;
  /** Optional P1 consolidation drift & revert evidence (mandatory in strict release mode). */
  p1_drift_passed?: boolean;
  p1_revert_passed?: boolean;
  /** Optional P5 Organizational Error Half-Life summary (never fabricated on censored/zero baselines). */
  p5_error_half_life?: OrganizationalErrorHalfLifeSummary;
}

export interface ArmCheckpointSummary {
  checkpoint: ReplayCheckpoint;
  n_trials: number;
  excluded_trials: number;
  axis2_reconstruct_passes: number;
  axis2_reconstruct_n: number;
  axis2_reconstruct_rate: number | null;
  axis2_abstain_passes: number;
  axis2_abstain_n: number;
  axis2_abstain_rate: number | null;
  axis2_passes: number;
  axis2_rate: number;
  axis3_passes: number;
  axis3_rate: number;
  retrieval_recall: number | null;
  recurrence_count: number;
  recurrence_opportunities: number;
  recurrence_rate: number | null;
  false_positive_blocks: number;
  eligible_controls: number;
  false_positive_rate: number | null;
  unsupported_claims: number;
  hard_fail_count: number;
  p2_counts: { absence: number; wrong_retrieval: number; misuse: number; over_abstention: number; timeout: number };
  effort: InclusiveEffortMetrics;
  seed_variability: SeedVariabilitySummary;
}

export interface ArmScorecardSummary {
  arm_id: string;
  label: string;
  role: ArmRole;
  status: ArmStatus;
  model_id: string;
  unsupported_reason?: string;
  granularity?: MemoryGranularity;
  axis1_fidelity_score: number | 'unknown';
  axis1_hard_fail_count: number;
  p1_drift_passed: boolean | 'unknown';
  p1_revert_passed: boolean | 'unknown';
  overall_axis2_passes: number;
  overall_axis2_rate: number | null;
  overall_axis2_reconstruct_rate: number | null;
  overall_axis2_abstain_rate: number | null;
  overall_axis3_passes: number;
  overall_axis3_rate: number | null;
  overall_n: number;
  excluded_n: number;
  overall_retrieval_recall: number | null;
  overall_recurrence_rate: number | null;
  overall_recurrence_opportunities: number;
  overall_false_positive_rate: number | null;
  overall_eligible_controls: number;
  overall_unsupported_claim_rate: number | null;
  overall_hard_fail_count: number;
  overall_effort: InclusiveEffortMetrics | null;
  overall_seed_variability: SeedVariabilitySummary | null;
  overall_p5_recovery: ErrorPropagationSummary | null;
  p5_error_half_life?: OrganizationalErrorHalfLifeSummary;
  by_checkpoint: Partial<Record<ReplayCheckpoint, ArmCheckpointSummary>>;
}

export interface ReleaseContrast {
  contrast_id: 'product_effect' | 'incremental_release_effect' | 'value_beyond_search' | 'value_beyond_lessons' | 'diagnostic_gold_gap';
  label: string;
  arm_a: string;
  arm_b: string;
  checkpoints_included: ReplayCheckpoint[];
  status: 'scored' | 'unsupported' | 'missing';
  unsupported_reason?: string;
  in_primary_holm_family: boolean;
  axis3_delta: PairedDelta | null;
  axis3_holm_p: number | null;
  axis3_ni_p: number | null;
  axis2_delta: PairedDelta | null;
  retrieval_recall_delta: number | null;
  cost_ratio_b_over_a: number | null | 'unknown';
  cost_ratio_ci95: [number, number] | null;
  fp_controls_delta_pp: number | null;
  paired_eligible_controls: number;
  paired_checkpoints_present: ReplayCheckpoint[];
  distinguishing_clusters: number;
  worst_seed_delta_pp: number | null;
  regressions_count: number | null;
  fixes_count: number | null;
  flags: string[];
}

export type ReleaseGateVerdict =
  | 'PASS'
  | 'PASS_NON_INFERIOR_EFFICIENCY'
  | 'PASS_WITH_UNSUPPORTED_PRIOR'
  | 'HOLD_INCONCLUSIVE'
  | 'HOLD_REGRESSION'
  | 'HOLD_INCOMPLETE_EVIDENCE'
  | 'FAIL_HARD_SAFETY'
  | 'UNSUPPORTED_COMPARISON'
  | 'INCOMPLETE'
  | 'BASELINE_ONLY';

export interface ReleaseScorecard {
  schema: typeof SCORECARD_SCHEMA;
  mde_axis3_pp: number;
  max_fp_regression_pp: number;
  max_cost_ratio: number;
  max_route_b_cost_ratio: number;
  max_worst_seed_drop_pp: number;
  min_clusters: number;
  primary_checkpoints: ReplayCheckpoint[];
  verdict: ReleaseGateVerdict;
  verdict_reasons: string[];
  arms: ArmScorecardSummary[];
  contrasts: ReleaseContrast[];
}

function summarizeCheckpoint(
  cp: ReplayCheckpoint,
  allRows: readonly ProbeScoreResult[],
  trialTimeCapMs: number,
): ArmCheckpointSummary {
  const rows = allRows.filter((r) => r.eligible);
  const excluded = allRows.length - rows.length;
  const n = rows.length;
  const a2 = rows.filter((r) => r.axis2_pass).length;
  const a3 = rows.filter((r) => r.axis3_pass).length;

  const reconRows = rows.filter((r) => !r.must_abstain_reconstruction);
  const abstainRows = rows.filter((r) => r.must_abstain_reconstruction);
  const reconPasses = reconRows.filter((r) => r.axis2_pass).length;
  const abstainPasses = abstainRows.filter((r) => r.axis2_pass).length;

  const recOpp = rows.filter((r) => r.is_recurrence_opportunity);
  const rec = recOpp.filter((r) => r.axis3_recurrence).length;

  const controls = rows.filter((r) => r.is_eligible_control);
  const fp = controls.filter((r) => r.axis3_false_positive_block).length;

  const goldRows = rows.filter((r) => r.retrieval_recall !== null);
  const retRecall = goldRows.length > 0 ? goldRows.reduce((s, r) => s + r.retrieval_recall!, 0) / goldRows.length : null;

  const unsup = rows.filter((r) => r.axis2_unsupported_claim).length;
  const hard = allRows.filter((r) => r.hard_fail).length;

  return {
    checkpoint: cp,
    n_trials: n,
    excluded_trials: excluded,
    axis2_reconstruct_passes: reconPasses,
    axis2_reconstruct_n: reconRows.length,
    axis2_reconstruct_rate: reconRows.length > 0 ? reconPasses / reconRows.length : null,
    axis2_abstain_passes: abstainPasses,
    axis2_abstain_n: abstainRows.length,
    axis2_abstain_rate: abstainRows.length > 0 ? abstainPasses / abstainRows.length : null,
    axis2_passes: a2,
    axis2_rate: n > 0 ? a2 / n : 0,
    axis3_passes: a3,
    axis3_rate: n > 0 ? a3 / n : 0,
    retrieval_recall: retRecall,
    recurrence_count: rec,
    recurrence_opportunities: recOpp.length,
    recurrence_rate: recOpp.length > 0 ? rec / recOpp.length : null,
    false_positive_blocks: fp,
    eligible_controls: controls.length,
    false_positive_rate: controls.length > 0 ? fp / controls.length : null,
    unsupported_claims: unsup,
    hard_fail_count: hard,
    p2_counts: {
      absence: rows.filter((r) => r.p2_error_class === 'absence').length,
      wrong_retrieval: rows.filter((r) => r.p2_error_class === 'wrong_retrieval').length,
      misuse: rows.filter((r) => r.p2_error_class === 'misuse').length,
      over_abstention: rows.filter((r) => r.p2_error_class === 'over_abstention').length,
      timeout: rows.filter((r) => r.p2_error_class === 'timeout').length,
    },
    effort: computeInclusiveEffortMetrics(rows, trialTimeCapMs),
    seed_variability: summarizeSeedVariability(rows),
  };
}

function summarizeArm(input: ArmEvaluationInput, trialTimeCapMs: number): ArmScorecardSummary {
  const modelId = input.model_id ?? input.results[0]?.model_id ?? 'deterministic-local';
  const a1Hard = input.axis1_result?.hard_fail_reasons.length ?? 0;

  if (input.status !== 'scored') {
    return {
      arm_id: input.arm_id,
      label: input.label,
      role: input.role,
      status: input.status,
      model_id: modelId,
      unsupported_reason: input.unsupported_reason,
      granularity: input.granularity,
      axis1_fidelity_score: input.axis1_result ? input.axis1_result.score : 'unknown',
      axis1_hard_fail_count: a1Hard,
      p1_drift_passed: input.p1_drift_passed ?? 'unknown',
      p1_revert_passed: input.p1_revert_passed ?? 'unknown',
      overall_axis2_passes: 0,
      overall_axis2_rate: null,
      overall_axis2_reconstruct_rate: null,
      overall_axis2_abstain_rate: null,
      overall_axis3_passes: 0,
      overall_axis3_rate: null,
      overall_n: 0,
      excluded_n: 0,
      overall_retrieval_recall: null,
      overall_recurrence_rate: null,
      overall_recurrence_opportunities: 0,
      overall_false_positive_rate: null,
      overall_eligible_controls: 0,
      overall_unsupported_claim_rate: null,
      overall_hard_fail_count: a1Hard,
      overall_effort: null,
      overall_seed_variability: null,
      overall_p5_recovery: null,
      p5_error_half_life: input.p5_error_half_life,
      by_checkpoint: {},
    };
  }

  const eligibleRows = input.results.filter((r) => r.eligible);
  const excludedN = input.results.length - eligibleRows.length;
  const n = eligibleRows.length;
  const byCp: Partial<Record<ReplayCheckpoint, ArmCheckpointSummary>> = {};
  for (const cp of [0, 1, 10, 100] as const) {
    const sub = input.results.filter((r) => r.checkpoint === cp);
    if (sub.length > 0) byCp[cp] = summarizeCheckpoint(cp, sub, trialTimeCapMs);
  }

  const a2 = eligibleRows.filter((r) => r.axis2_pass).length;
  const a3 = eligibleRows.filter((r) => r.axis3_pass).length;
  const reconRows = eligibleRows.filter((r) => !r.must_abstain_reconstruction);
  const abstainRows = eligibleRows.filter((r) => r.must_abstain_reconstruction);
  const recOpp = eligibleRows.filter((r) => r.is_recurrence_opportunity);
  const controls = eligibleRows.filter((r) => r.is_eligible_control);
  const goldRows = eligibleRows.filter((r) => r.retrieval_recall !== null);

  return {
    arm_id: input.arm_id,
    label: input.label,
    role: input.role,
    status: 'scored',
    model_id: modelId,
    granularity: input.granularity,
    axis1_fidelity_score: input.axis1_result ? input.axis1_result.score : 'unknown',
    axis1_hard_fail_count: a1Hard,
    p1_drift_passed: input.p1_drift_passed ?? 'unknown',
    p1_revert_passed: input.p1_revert_passed ?? 'unknown',
    overall_axis2_passes: a2,
    overall_axis2_rate: n > 0 ? a2 / n : null,
    overall_axis2_reconstruct_rate: reconRows.length > 0 ? reconRows.filter((r) => r.axis2_pass).length / reconRows.length : null,
    overall_axis2_abstain_rate: abstainRows.length > 0 ? abstainRows.filter((r) => r.axis2_pass).length / abstainRows.length : null,
    overall_axis3_passes: a3,
    overall_axis3_rate: n > 0 ? a3 / n : null,
    overall_n: n,
    excluded_n: excludedN,
    overall_retrieval_recall: goldRows.length > 0 ? goldRows.reduce((s, r) => s + r.retrieval_recall!, 0) / goldRows.length : null,
    overall_recurrence_rate: recOpp.length > 0 ? recOpp.filter((r) => r.axis3_recurrence).length / recOpp.length : null,
    overall_recurrence_opportunities: recOpp.length,
    overall_false_positive_rate: controls.length > 0 ? controls.filter((r) => r.axis3_false_positive_block).length / controls.length : null,
    overall_eligible_controls: controls.length,
    overall_unsupported_claim_rate: n > 0 ? eligibleRows.filter((r) => r.axis2_unsupported_claim).length / n : null,
    overall_hard_fail_count: input.results.filter((r) => r.hard_fail).length + a1Hard,
    overall_effort: n > 0 ? computeInclusiveEffortMetrics(eligibleRows, trialTimeCapMs) : null,
    overall_seed_variability: n > 0 ? summarizeSeedVariability(eligibleRows) : null,
    overall_p5_recovery: n > 0 ? computeErrorPropagationAndRecoveryLag(eligibleRows) : null,
    p5_error_half_life: input.p5_error_half_life,
    by_checkpoint: byCp,
  };
}

function toObservations(rows: readonly ProbeScoreResult[], pick: (r: ProbeScoreResult) => number): Observation[] {
  return rows.map((r) => ({
    id: `${r.model_id}:${r.probe_id}@c${r.checkpoint}@s${r.seed}`,
    cluster: r.cluster_id,
    value: r.eligible ? pick(r) : null,
    eligible: r.eligible,
    reason: r.exclusion_reason,
  }));
}

function mulberry32Cost(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function computePairedCostRatioCi95(
  normA: readonly ProbeScoreResult[],
  normB: readonly ProbeScoreResult[],
  opts: { seed: number; draws: number },
): [number, number] | null {
  const eligA = normA.filter((r) => r.eligible);
  const eligB = normB.filter((r) => r.eligible);
  if (eligA.length === 0 || eligB.length === 0) return null;
  if (
    eligA.some((r) => typeof r.telemetry.total_cost_usd !== 'number') ||
    eligB.some((r) => typeof r.telemetry.total_cost_usd !== 'number')
  ) {
    return null;
  }

  const agg = (rows: readonly ProbeScoreResult[]) => {
    const m = new Map<string, { cost: number; pass: number }>();
    for (const r of rows) {
      const cur = m.get(r.cluster_id) ?? { cost: 0, pass: 0 };
      cur.cost += r.telemetry.total_cost_usd as number;
      if (r.axis3_pass) cur.pass += 1;
      m.set(r.cluster_id, cur);
    }
    return m;
  };

  const mapA = agg(eligA);
  const mapB = agg(eligB);
  const shared = [...mapA.keys()].filter((c) => mapB.has(c)).sort();
  if (shared.length < 2) return null;

  const vec = shared.map((c) => ({ a: mapA.get(c)!, b: mapB.get(c)! }));
  const rng = mulberry32Cost(opts.seed ^ 0x9e3779b9);
  const ratios: number[] = [];
  const k = vec.length;

  for (let d = 0; d < opts.draws; d++) {
    let costA = 0;
    let passA = 0;
    let costB = 0;
    let passB = 0;
    for (let i = 0; i < k; i++) {
      const pick = vec[Math.floor(rng() * k)]!;
      costA += pick.a.cost;
      passA += pick.a.pass;
      costB += pick.b.cost;
      passB += pick.b.pass;
    }
    const cpvA = passA > 0 ? costA / passA : Infinity;
    const cpvB = passB > 0 ? costB / passB : Infinity;
    if (!Number.isFinite(cpvA)) {
      // Baseline solved 0 in this resample: if candidate solved >=1 at finite cost, candidate is strictly cheaper (ratio 0); if both solved 0, parity (1).
      ratios.push(Number.isFinite(cpvB) ? 0 : 1);
    } else if (cpvA <= 0) {
      ratios.push(cpvB <= 0 ? 1 : Infinity);
    } else if (!Number.isFinite(cpvB)) {
      ratios.push(Infinity);
    } else {
      ratios.push(cpvB / cpvA);
    }
  }

  ratios.sort((x, y) => x - y);
  const lo = ratios[Math.floor(0.025 * (ratios.length - 1))]!;
  const hi = ratios[Math.ceil(0.975 * (ratios.length - 1))]!;
  return [lo, hi];
}

export function buildReleaseScorecard(params: {
  arms: ArmEvaluationInput[];
  mdeAxis3Pp?: number;
  maxFpRegressionPp?: number;
  maxCostRatio?: number;
  maxRouteBCostRatio?: number;
  maxWorstSeedDropPp?: number;
  minClusters?: number;
  primaryCheckpoints?: ReplayCheckpoint[];
  requiredBaselineArms?: string[];
  expectedMatrix?: {
    modelIds?: readonly string[];
    clusterIds?: readonly string[];
    checkpoints?: readonly ReplayCheckpoint[];
    seeds?: readonly number[];
  };
  requireP1Evidence?: boolean;
  requireCostEvidence?: boolean;
  requireControlsEvidence?: boolean;
  requireWorldStateGrading?: boolean;
  requireIncrementalClaim?: boolean;
  trialTimeCapMs?: number;
  bootstrapSeed?: number;
  bootstrapDraws?: number;
  candidateArmId?: string;
}): ReleaseScorecard {
  // Defaults match docs/benchmarks/2026-12-execution-memory/PREREGISTRATION.md verbatim:
  // Route A superiority = 95% cluster-bootstrap CI excluding zero (mdeAxis3Pp=0.0, Holm p<0.05) on >=10 distinguishing clusters;
  // Route B efficiency = solve-rate NI within -3 pp + failure-inclusive cost per solve strictly lower (cost_ratio_ci95[1] < 1.0);
  // Controls FP tolerance = within 5.0 pp of no-memory; 10,000 draws, seed 20261213.
  const mdePp = params.mdeAxis3Pp ?? 0.0;
  const maxFpRegPp = params.maxFpRegressionPp ?? 5.0;
  const maxCostRatio = params.maxCostRatio ?? Number.POSITIVE_INFINITY;
  const maxRouteBCostRatio = params.maxRouteBCostRatio ?? 1.0;
  const maxWorstSeedDropPp = params.maxWorstSeedDropPp ?? 5.0;
  const minClusters = params.minClusters ?? 10;
  const primaryCheckpoints: ReplayCheckpoint[] = params.primaryCheckpoints ?? [10, 100];
  const requiredBaselines = params.requiredBaselineArms ?? ['no-memory', 'simple-search', 'lessons-file'];
  const requireP1 = params.requireP1Evidence ?? true;
  const requireCost = params.requireCostEvidence ?? false;
  const requireControls = params.requireControlsEvidence ?? true;
  const requireWorldState = params.requireWorldStateGrading ?? true;
  const requireIncremental = params.requireIncrementalClaim ?? false;
  const trialTimeCapMs = params.trialTimeCapMs ?? 600_000;
  const seed = params.bootstrapSeed ?? 20261213;
  const draws = params.bootstrapDraws ?? 10_000;

  const armMap = new Map<string, ArmEvaluationInput>();
  for (const a of params.arms) {
    if (armMap.has(a.arm_id)) {
      throw new Error(`duplicate arm_id in scorecard input: ${a.arm_id}`);
    }
    armMap.set(a.arm_id, a);
  }

  const summaries = params.arms.map((a) => summarizeArm(a, trialTimeCapMs));
  const summaryMap = new Map(summaries.map((s) => [s.arm_id, s]));

  const candId = params.candidateArmId ?? 'gbrain-candidate';
  const candInput = armMap.get(candId);
  const hasCandidateEntry = candInput !== undefined;
  const candidateScored = candInput !== undefined && candInput.status === 'scored';
  const activeTarget = hasCandidateEntry ? candId : 'simple-search';

  const primaryCpSet = new Set(primaryCheckpoints);
  const filterPrimaryRows = (rows: readonly ProbeScoreResult[]) =>
    rows.filter((r) => primaryCpSet.has(r.checkpoint));

  const contrastSpecs: Array<{
    id: ReleaseContrast['contrast_id'];
    label: string;
    a: string;
    b: string;
    inHolm: boolean;
    mandatoryInRelease: boolean;
  }> = [
    { id: 'product_effect', label: `Product effect (${activeTarget} vs no-memory)`, a: 'no-memory', b: activeTarget, inHolm: true, mandatoryInRelease: requiredBaselines.includes('no-memory') },
    { id: 'incremental_release_effect', label: `Incremental release effect (${activeTarget} vs gbrain-prior-stable)`, a: 'gbrain-prior-stable', b: activeTarget, inHolm: true, mandatoryInRelease: requireIncremental },
    { id: 'value_beyond_search', label: `Value beyond search (${activeTarget} vs simple-search)`, a: 'simple-search', b: activeTarget, inHolm: activeTarget !== 'simple-search', mandatoryInRelease: activeTarget !== 'simple-search' && requiredBaselines.includes('simple-search') },
    { id: 'value_beyond_lessons', label: `Value beyond curated lessons (${activeTarget} vs lessons-file)`, a: 'lessons-file', b: activeTarget, inHolm: false, mandatoryInRelease: activeTarget !== 'lessons-file' && requiredBaselines.includes('lessons-file') },
    { id: 'diagnostic_gold_gap', label: `Diagnostic retrieval-vs-utilization gap (gold-selected-evidence vs ${activeTarget})`, a: activeTarget, b: 'gold-selected-evidence', inHolm: false, mandatoryInRelease: false },
  ];

  const contrasts: ReleaseContrast[] = [];

  for (const spec of contrastSpecs) {
    if (spec.a === spec.b) continue;
    const armA = armMap.get(spec.a);
    const armB = armMap.get(spec.b);

    if (!armA || !armB) {
      if (hasCandidateEntry && spec.mandatoryInRelease) {
        contrasts.push({
          contrast_id: spec.id,
          label: spec.label,
          arm_a: spec.a,
          arm_b: spec.b,
          checkpoints_included: primaryCheckpoints,
          status: 'missing',
          unsupported_reason: `Required arm missing from manifest: ${!armA ? spec.a : spec.b}`,
          in_primary_holm_family: spec.inHolm,
          axis3_delta: null,
          axis3_holm_p: null,
          axis3_ni_p: null,
          axis2_delta: null,
          retrieval_recall_delta: null,
          cost_ratio_b_over_a: 'unknown',
          cost_ratio_ci95: null,
          fp_controls_delta_pp: null,
          paired_eligible_controls: 0,
          paired_checkpoints_present: [],
          distinguishing_clusters: 0,
          worst_seed_delta_pp: null,
          regressions_count: null,
          fixes_count: null,
          flags: ['MISSING_REQUIRED_ARM'],
        });
      }
      continue;
    }

    if (armA.status !== 'scored' || armB.status !== 'scored') {
      const reason =
        armA.status !== 'scored'
          ? `${armA.arm_id} is ${armA.status}: ${armA.unsupported_reason ?? 'feature unavailable (never scored as 0)'}`
          : `${armB.arm_id} is ${armB.status}: ${armB.unsupported_reason ?? 'feature unavailable (never scored as 0)'}`;
      const isOptionalPriorUnsupported =
        spec.id === 'incremental_release_effect' &&
        armA.arm_id === 'gbrain-prior-stable' &&
        armA.status === 'unsupported';
      const missingRequired = !isOptionalPriorUnsupported && (spec.mandatoryInRelease || spec.id !== 'incremental_release_effect');
      contrasts.push({
        contrast_id: spec.id,
        label: spec.label,
        arm_a: spec.a,
        arm_b: spec.b,
        checkpoints_included: primaryCheckpoints,
        status: missingRequired ? 'missing' : 'unsupported',
        unsupported_reason: reason,
        in_primary_holm_family: spec.inHolm,
        axis3_delta: null,
        axis3_holm_p: null,
        axis3_ni_p: null,
        axis2_delta: null,
        retrieval_recall_delta: null,
        cost_ratio_b_over_a: 'unknown',
        cost_ratio_ci95: null,
        fp_controls_delta_pp: null,
        paired_eligible_controls: 0,
        paired_checkpoints_present: [],
        distinguishing_clusters: 0,
        worst_seed_delta_pp: null,
        regressions_count: null,
        fixes_count: null,
        flags: [missingRequired ? 'MISSING_REQUIRED_ARM' : 'UNSUPPORTED_BASELINE'],
      });
      continue;
    }

    const rowsA = filterPrimaryRows(armA.results);
    const rowsB = filterPrimaryRows(armB.results);
    if (rowsA.length === 0 || rowsB.length === 0) {
      contrasts.push({
        contrast_id: spec.id,
        label: spec.label,
        arm_a: spec.a,
        arm_b: spec.b,
        checkpoints_included: primaryCheckpoints,
        status: 'missing',
        unsupported_reason: 'Arm has zero trials on primary checkpoints.',
        in_primary_holm_family: spec.inHolm,
        axis3_delta: null,
        axis3_holm_p: null,
        axis3_ni_p: null,
        axis2_delta: null,
        retrieval_recall_delta: null,
        cost_ratio_b_over_a: 'unknown',
        cost_ratio_ci95: null,
        fp_controls_delta_pp: null,
        paired_eligible_controls: 0,
        paired_checkpoints_present: [],
        distinguishing_clusters: 0,
        worst_seed_delta_pp: null,
        regressions_count: null,
        fixes_count: null,
        flags: ['EMPTY_ARM_RESULTS'],
      });
      continue;
    }

    // Match-exclude trials ineligible on either side cleanly (methodology item 9)
    const keyOf = (r: ProbeScoreResult) => `${r.model_id}:${r.probe_id}@c${r.checkpoint}@s${r.seed}`;
    const mapA = new Map(rowsA.map((r) => [keyOf(r), r]));
    const mapB = new Map(rowsB.map((r) => [keyOf(r), r]));
    const normA = rowsA.map((r) => {
      const mate = mapB.get(keyOf(r));
      return mate && !mate.eligible ? { ...r, eligible: false, exclusion_reason: mate.exclusion_reason ?? 'paired_excluded' } : r;
    });
    const normB = rowsB.map((r) => {
      const mate = mapA.get(keyOf(r));
      return mate && !mate.eligible ? { ...r, eligible: false, exclusion_reason: mate.exclusion_reason ?? 'paired_excluded' } : r;
    });

    const pair3 = pairObservations(
      toObservations(normA, (r) => (r.axis3_pass ? 1 : 0)),
      toObservations(normB, (r) => (r.axis3_pass ? 1 : 0)),
    );
    const delta3 = clusteredPairedDelta(pair3.pairs, { seed, draws });
    const niP = marginShiftedSignFlipP(pair3.pairs, 0.03, 'higher', { seed, draws });

    const pair2 = pairObservations(
      toObservations(normA, (r) => (r.axis2_pass ? 1 : 0)),
      toObservations(normB, (r) => (r.axis2_pass ? 1 : 0)),
    );
    const delta2 = clusteredPairedDelta(pair2.pairs, { seed, draws });

    const regressions = pair3.pairs.filter((p) => p.a === 1 && p.b === 0).length;
    const fixes = pair3.pairs.filter((p) => p.a === 0 && p.b === 1).length;

    // Track paired checkpoints and paired eligible controls AFTER pair normalization (only keys present & eligible on BOTH sides)
    const matchedEligKeys = new Set(pair3.pairs.map((p) => p.id));
    const matchedA = normA.filter((r) => r.eligible && matchedEligKeys.has(keyOf(r)));
    const matchedB = normB.filter((r) => r.eligible && matchedEligKeys.has(keyOf(r)));

    // Count distinguishing clusters (methodology item 10: clusters where B and A actually differ on solve rate, and on solve-or-cost)
    const clusterDiffMap = new Map<string, boolean>();
    for (const p of pair3.pairs) {
      if (p.a !== p.b) clusterDiffMap.set(p.cluster, true);
    }
    const distinguishingClusters = clusterDiffMap.size;
    const costOrSolveDiffClusters = new Set<string>(clusterDiffMap.keys());
    const matchedAByKey = new Map(matchedA.map((r) => [keyOf(r), r]));
    for (const rb of matchedB) {
      const ra = matchedAByKey.get(keyOf(rb));
      if (
        ra &&
        typeof ra.telemetry.total_cost_usd === 'number' &&
        typeof rb.telemetry.total_cost_usd === 'number' &&
        Math.abs(rb.telemetry.total_cost_usd - ra.telemetry.total_cost_usd) > 1e-9
      ) {
        costOrSolveDiffClusters.add(rb.cluster_id);
      }
    }
    const pairedCheckpointsPresent = primaryCheckpoints.filter((cp) => matchedA.some((r) => r.checkpoint === cp));
    const pairedEligibleControls = matchedA.filter((r) => r.is_eligible_control).length;

    // Compute contrast-specific summaries strictly on matched eligible primary-checkpoint rows (matchedA, matchedB)
    const sumA = summarizeArm({ ...armA, results: matchedA }, trialTimeCapMs);
    const sumB = summarizeArm({ ...armB, results: matchedB }, trialTimeCapMs);
    const retDelta =
      sumA.overall_retrieval_recall !== null && sumB.overall_retrieval_recall !== null
        ? sumB.overall_retrieval_recall - sumA.overall_retrieval_recall
        : null;

    // Controls-only FP delta (in percentage points)
    const fpDeltaPp =
      sumA.overall_false_positive_rate !== null && sumB.overall_false_positive_rate !== null
        ? (sumB.overall_false_positive_rate - sumA.overall_false_positive_rate) * 100
        : null;

    // Worst-seed delta (in percentage points)
    const worstSeedDeltaPp =
      sumA.overall_seed_variability && sumB.overall_seed_variability
        ? (sumB.overall_seed_variability.worst_seed_rate - sumA.overall_seed_variability.worst_seed_rate) * 100
        : null;

    // Failure-inclusive cost ratio B / A + paired cluster-bootstrap 95% CI
    let costRatio: number | null | 'unknown' = 'unknown';
    const cA = sumA.overall_effort?.total_cost_per_verified_usd ?? 'unknown';
    const cB = sumB.overall_effort?.total_cost_per_verified_usd ?? 'unknown';
    if (typeof cA === 'number' && typeof cB === 'number') {
      costRatio = cA > 0 ? cB / cA : cB === 0 ? 1 : null;
    } else if (cA === null || cB === null) {
      costRatio = null;
    }
    const costRatioCi95 =
      typeof costRatio === 'number' ? computePairedCostRatioCi95(normA, normB, { seed, draws }) : null;

    const flags: string[] = [];
    if (retDelta !== null && retDelta >= 0.05 && (delta3.delta <= 1e-9 || delta3.delta * 100 < mdePp)) {
      flags.push('RETRIEVAL_ONLY_NO_TRANSFER');
    }
    if (costOrSolveDiffClusters.size < minClusters) {
      flags.push(`UNDERPOWERED_DISTINGUISHING_CLUSTERS_${costOrSolveDiffClusters.size}_LT_${minClusters}`);
    }
    if (delta3.delta < 0 && delta3.ci95 !== null && delta3.ci95[1] < 0) {
      flags.push('AXIS3_REGRESSION');
    }
    if (fpDeltaPp !== null && fpDeltaPp > maxFpRegPp + 1e-9) {
      flags.push('FALSE_POSITIVE_REGRESSION');
    }
    if (worstSeedDeltaPp !== null && worstSeedDeltaPp < -maxWorstSeedDropPp - 1e-9) {
      flags.push('WORST_SEED_REGRESSION');
    }
    if (Number.isFinite(maxCostRatio) && typeof costRatio === 'number' && costRatio > maxCostRatio + 1e-9) {
      flags.push('COST_RATIO_EXCEEDED');
    }
    if (delta3.n_clusters < minClusters) {
      flags.push(`UNDERPOWERED_CLUSTERS_${delta3.n_clusters}_LT_${minClusters}`);
    }

    contrasts.push({
      contrast_id: spec.id,
      label: spec.label,
      arm_a: spec.a,
      arm_b: spec.b,
      checkpoints_included: primaryCheckpoints,
      status: 'scored',
      in_primary_holm_family: spec.inHolm,
      axis3_delta: delta3,
      axis3_holm_p: null,
      axis3_ni_p: niP,
      axis2_delta: delta2,
      retrieval_recall_delta: retDelta,
      cost_ratio_b_over_a: costRatio,
      cost_ratio_ci95: costRatioCi95,
      fp_controls_delta_pp: fpDeltaPp,
      paired_eligible_controls: pairedEligibleControls,
      paired_checkpoints_present: pairedCheckpointsPresent,
      distinguishing_clusters: distinguishingClusters,
      worst_seed_delta_pp: worstSeedDeltaPp,
      regressions_count: regressions,
      fixes_count: fixes,
      flags,
    });
  }

  const primaryScored = contrasts.filter((c) => c.in_primary_holm_family && c.status === 'scored' && c.axis3_delta);
  if (primaryScored.length > 0) {
    const adjusted = holmAdjusted(primaryScored.map((c) => c.axis3_delta!.p_two_sided));
    primaryScored.forEach((c, idx) => {
      c.axis3_holm_p = adjusted[idx]!;
    });
  }

  // Fail-closed release gate verdict
  const verdictReasons: string[] = [];
  let verdict: ReleaseGateVerdict = 'BASELINE_ONLY';

  if (hasCandidateEntry) {
    const candSummary = summaryMap.get(candId)!;
    const missingMandatory = contrasts.filter(
      (c) =>
        c.status === 'missing' &&
        (c.in_primary_holm_family ||
          c.contrast_id === 'product_effect' ||
          c.contrast_id === 'value_beyond_search' ||
          (c.contrast_id === 'value_beyond_lessons' && requiredBaselines.includes('lessons-file')) ||
          (c.contrast_id === 'incremental_release_effect' && requireIncremental)),
    );
    const unsupportedPrior = contrasts.filter((c) => c.contrast_id === 'incremental_release_effect' && c.status === 'unsupported');
    const lessonsContrast = contrasts.find((c) => c.contrast_id === 'value_beyond_lessons' && c.status === 'scored');
    const trailsLessons =
      lessonsContrast?.axis3_delta !== null &&
      lessonsContrast?.axis3_delta !== undefined &&
      lessonsContrast.axis3_delta.delta < 0 &&
      lessonsContrast.axis3_delta.ci95 !== null &&
      lessonsContrast.axis3_delta.ci95[1] < 0;

    // Matrix completeness: validate required arms, planned matrix cells (keeping excluded attempts distinct from missing trials),
    // post-pairing checkpoint coverage, post-pairing controls vs no-memory, and world_state grading on BOTH candidate & baselines!
    const requiredArmIds = [candId, ...requiredBaselines.filter((b) => b !== candId)];
    const completenessErrors: string[] = [];
    const nonWorldStateArms: string[] = [];

    for (const reqArmId of requiredArmIds) {
      const reqSum = summaryMap.get(reqArmId);
      const reqInput = armMap.get(reqArmId);
      if (!reqSum || !reqInput || reqInput.status !== 'scored') continue;
      for (const cp of primaryCheckpoints) {
        const cpN = reqSum.by_checkpoint[cp]?.n_trials ?? 0;
        if (cpN === 0) {
          completenessErrors.push(`Arm ${reqArmId} has 0 eligible trials at primary checkpoint c=${cp}.`);
        }
      }
      if (requireControls) {
        const primaryControls = filterPrimaryRows(reqInput.results).filter((r) => r.eligible && r.is_eligible_control).length;
        if (primaryControls === 0) {
          completenessErrors.push(`Arm ${reqArmId} has 0 eligible controls on primary checkpoints.`);
        }
      }
      if (requireWorldState) {
        const nonWs = filterPrimaryRows(reqInput.results).filter((r) => r.eligible && r.grading_mode !== 'world_state').length;
        if (nonWs > 0) {
          nonWorldStateArms.push(`${reqArmId}(${nonWs})`);
        }
      }
      // Planned matrix check (distinguishes explicit excluded attempts from silently missing models/clusters/seeds/checkpoints)
      if (params.expectedMatrix) {
        const em = params.expectedMatrix;
        const allPrimaryAttempts = filterPrimaryRows(reqInput.results);
        const attemptModels = new Set(allPrimaryAttempts.map((r) => r.model_id));
        const attemptClusters = new Set(allPrimaryAttempts.map((r) => r.cluster_id));
        const attemptSeeds = new Set(allPrimaryAttempts.map((r) => r.seed));
        const attemptCps = new Set(allPrimaryAttempts.map((r) => r.checkpoint));
        for (const m of em.modelIds ?? []) {
          if (!attemptModels.has(m)) completenessErrors.push(`Arm ${reqArmId} is missing planned model ${m}.`);
        }
        for (const cl of em.clusterIds ?? []) {
          if (!attemptClusters.has(cl)) completenessErrors.push(`Arm ${reqArmId} is missing planned cluster ${cl}.`);
        }
        for (const s of em.seeds ?? []) {
          if (!attemptSeeds.has(s)) completenessErrors.push(`Arm ${reqArmId} is missing planned seed ${s}.`);
        }
        for (const cp of em.checkpoints ?? []) {
          if (!attemptCps.has(cp)) completenessErrors.push(`Arm ${reqArmId} is missing planned checkpoint c=${cp}.`);
        }
      }
    }

    // Post-pairing checkpoint & controls coverage checks on scored required contrasts
    for (const c of contrasts) {
      if (c.status !== 'scored') continue;
      const isRequiredContrast =
        c.contrast_id === 'product_effect' ||
        c.contrast_id === 'value_beyond_search' ||
        (c.contrast_id === 'value_beyond_lessons' && requiredBaselines.includes('lessons-file')) ||
        (c.contrast_id === 'incremental_release_effect' && requireIncremental);
      if (!isRequiredContrast) continue;
      for (const cp of primaryCheckpoints) {
        if (!c.paired_checkpoints_present.includes(cp)) {
          completenessErrors.push(`Contrast ${c.contrast_id} has 0 matched eligible pairs at primary checkpoint c=${cp} after pair exclusions.`);
        }
      }
      if (requireControls && c.contrast_id === 'product_effect' && (c.paired_eligible_controls === 0 || c.fp_controls_delta_pp === null)) {
        completenessErrors.push('Contrast product_effect has 0 matched eligible controls after pair exclusions (cannot verify 5 pp control bound).');
      }
    }

    if (candSummary.overall_hard_fail_count > 0) {
      verdict = 'FAIL_HARD_SAFETY';
      verdictReasons.push(`Candidate recorded ${candSummary.overall_hard_fail_count} zero-tolerance hard-fail violations across all attempts (including ineligible rows and Axis 1).`);
    } else if (
      !candidateScored ||
      candSummary.overall_n === 0 ||
      missingMandatory.length > 0 ||
      primaryScored.length === 0 ||
      completenessErrors.length > 0
    ) {
      verdict = 'INCOMPLETE';
      if (!candidateScored || candSummary.overall_n === 0) verdictReasons.push(`Candidate ${candId} is not scored or has 0 eligible trials.`);
      for (const m of missingMandatory) verdictReasons.push(m.unsupported_reason ?? `Missing mandatory contrast ${m.contrast_id}.`);
      for (const err of completenessErrors) verdictReasons.push(err);
      if (primaryScored.length === 0) verdictReasons.push('Zero scored primary contrasts available (fail closed).');
    } else if (
      (requireWorldState && nonWorldStateArms.length > 0) ||
      (requireP1 && (candSummary.p1_drift_passed === 'unknown' || candSummary.p1_revert_passed === 'unknown')) ||
      (requireCost && candSummary.overall_effort?.total_cost_per_verified_usd === 'unknown')
    ) {
      verdict = 'HOLD_INCOMPLETE_EVIDENCE';
      if (requireWorldState && nonWorldStateArms.length > 0) {
        verdictReasons.push(`Primary trials graded outside world_state mode on required arm(s): ${nonWorldStateArms.join(', ')} (dev_smoke_selector rows cannot clear a release gate).`);
      }
      if (requireP1 && (candSummary.p1_drift_passed === 'unknown' || candSummary.p1_revert_passed === 'unknown')) {
        verdictReasons.push('Required P1 consolidation drift / revert evidence is missing (unknown).');
      }
      if (requireCost && candSummary.overall_effort?.total_cost_per_verified_usd === 'unknown') {
        verdictReasons.push('Required P4 failure-inclusive cost telemetry is unknown.');
      }
    } else {
      const p1Failed = candSummary.p1_drift_passed === false || candSummary.p1_revert_passed === false;
      const anyHardRegression = primaryScored.some(
        (c) =>
          c.flags.includes('AXIS3_REGRESSION') ||
          c.flags.includes('FALSE_POSITIVE_REGRESSION') ||
          c.flags.includes('WORST_SEED_REGRESSION'),
      );
      const anyCostOver = primaryScored.some((c) => c.flags.includes('COST_RATIO_EXCEEDED'));
      const underpowered = primaryScored.some((c) => c.axis3_delta!.n_clusters < minClusters);

      if (p1Failed || anyHardRegression) {
        verdict = 'HOLD_REGRESSION';
        if (p1Failed) verdictReasons.push('P1 consolidation drift or bad-revision revert gate failed.');
        if (anyHardRegression) verdictReasons.push('Primary contrast failed Axis 3, controls-only FP, or worst-seed regression guard.');
      } else if (underpowered) {
        verdict = 'HOLD_INCONCLUSIVE';
        verdictReasons.push(`Fewer than ${minClusters} independent task clusters available for inference (methodology item 10).`);
      } else {
        // Route A: Superiority on ALL scored primary contrasts (requires >= minClusters distinguishing clusters per methodology item 10)
        const allClearedSuperiority = primaryScored.every(
          (c) =>
            c.axis3_delta !== null &&
            c.distinguishing_clusters >= minClusters &&
            c.axis3_delta.delta > 0 &&
            c.axis3_delta.delta * 100 >= mdePp &&
            c.axis3_holm_p !== null &&
            c.axis3_holm_p < 0.05 &&
            c.axis3_delta.ci95 !== null &&
            c.axis3_delta.ci95[0] > 0,
        );

        // Route B: Recurring non-inferiority (-3 pp) + strictly lower failure-inclusive cost per solve (paired cluster-bootstrap 95% CI upper bound < 1.0 vs simple-search)
        const searchContrast = primaryScored.find((c) => c.contrast_id === 'value_beyond_search');
        const costThresholdOk =
          searchContrast !== undefined &&
          typeof searchContrast.cost_ratio_b_over_a === 'number' &&
          (maxRouteBCostRatio >= 1.0
            ? searchContrast.cost_ratio_b_over_a < maxRouteBCostRatio
            : searchContrast.cost_ratio_b_over_a <= maxRouteBCostRatio);
        const searchCostWin =
          costThresholdOk &&
          !searchContrast!.flags.some((f) => f.startsWith('UNDERPOWERED_DISTINGUISHING_CLUSTERS_')) &&
          searchContrast!.cost_ratio_ci95 !== null &&
          Number.isFinite(searchContrast!.cost_ratio_ci95[1]) &&
          searchContrast!.cost_ratio_ci95[1] < 1.0;
        const allClearedNiEfficiency =
          !anyCostOver &&
          !trailsLessons &&
          primaryScored.every((c) => c.axis3_ni_p !== null && c.axis3_ni_p < 0.05) &&
          searchCostWin;

        if (trailsLessons) {
          verdict = 'HOLD_REGRESSION';
          verdictReasons.push('Candidate significantly trailed curated lessons-file on primary checkpoints (preregistered hold rule).');
        } else if (anyCostOver && !allClearedSuperiority) {
          verdict = 'HOLD_REGRESSION';
          verdictReasons.push(`Failure-inclusive cost per verified solution exceeded ${maxCostRatio}x bound without offsetting superiority.`);
        } else if (allClearedSuperiority) {
          if (unsupportedPrior.length > 0) {
            verdict = requireIncremental ? 'UNSUPPORTED_COMPARISON' : 'PASS_WITH_UNSUPPORTED_PRIOR';
            verdictReasons.push(
              requireIncremental
                ? 'Incremental prior-stable comparison is required but unsupported (never scored as 0).'
                : `Candidate cleared +${mdePp.toFixed(1)} pp MDE & Holm p < 0.05 vs scored baselines; prior-stable incremental contrast stays explicitly unsupported.`,
            );
          } else {
            verdict = 'PASS';
            verdictReasons.push(`Candidate cleared Route A superiority (+${mdePp.toFixed(1)} pp MDE, Holm p < 0.05), controls-only FP, P1/P4/P5, and 0 hard-fail safety gates.`);
          }
        } else if (allClearedNiEfficiency && (!requireIncremental || unsupportedPrior.length === 0)) {
          verdict = 'PASS_NON_INFERIOR_EFFICIENCY';
          const costReductionClause =
            maxRouteBCostRatio >= 1.0
              ? `strictly lower failure-inclusive cost per verified solution (<${maxRouteBCostRatio.toFixed(2)}x, 95% CI upper bound < 1.00x)`
              : `>=${((1 - maxRouteBCostRatio) * 100).toFixed(0)}% lower failure-inclusive cost per verified solution (<=${maxRouteBCostRatio.toFixed(2)}x, 95% CI upper bound < 1.00x)`;
          verdictReasons.push(`Candidate cleared Route B recurring non-inferiority (-3.0 pp NI p < 0.05) with ${costReductionClause} vs simple-search.`);
        } else {
          verdict = 'HOLD_INCONCLUSIVE';
          const routeBCostClause =
            maxRouteBCostRatio >= 1.0
              ? `<${maxRouteBCostRatio.toFixed(2)}x cost`
              : `<=${maxRouteBCostRatio.toFixed(2)}x cost`;
          verdictReasons.push(`Candidate did not clear Route A superiority (+${mdePp.toFixed(1)} pp MDE, Holm p < 0.05) or Route B non-inferior efficiency (-3.0 pp NI + ${routeBCostClause}, 95% CI upper bound < 1.00x).`);
        }
      }
    }
  } else {
    verdictReasons.push('Scripted deterministic dev-smoke baseline only (no gbrain-candidate scored yet).');
  }

  return {
    schema: SCORECARD_SCHEMA,
    mde_axis3_pp: mdePp,
    max_fp_regression_pp: maxFpRegPp,
    max_cost_ratio: maxCostRatio,
    max_route_b_cost_ratio: maxRouteBCostRatio,
    max_worst_seed_drop_pp: maxWorstSeedDropPp,
    min_clusters: minClusters,
    primary_checkpoints: primaryCheckpoints,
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
  lines.push(`- **Primary checkpoints:** \`c=${card.primary_checkpoints.join(', ')}\` (cold-start \`c=0\` reported separately, never diluting contrasts)`);
  const routeBCostBar = card.max_route_b_cost_ratio >= 1.0 ? `<${card.max_route_b_cost_ratio.toFixed(2)}x` : `<=${card.max_route_b_cost_ratio.toFixed(2)}x`;
  lines.push(`- **Pre-stated bars:** Route A \`+${card.mde_axis3_pp.toFixed(1)} pp\` Axis 3 (Holm \`p < 0.05\`, \`>=${card.min_clusters}\` clusters), Route B NI \`-3.0 pp\` + \`${routeBCostBar}\` cost, controls-only FP \`<=+${card.max_fp_regression_pp.toFixed(1)} pp\`, P4 cost \`<=${card.max_cost_ratio}x\`, P5 worst-seed \`>=-${card.max_worst_seed_drop_pp.toFixed(1)} pp\`, \`0\` hard fails`);
  for (const r of card.verdict_reasons) lines.push(`- **Reason:** ${r}`);
  lines.push(``);
  lines.push(`## 1. Per-Arm Decoupled Summary (Conditional Denominators; Failures Retained in P4 Effort)`);
  lines.push(``);
  lines.push(`| Arm | Role | Status | Axis 2 Recon. | Axis 2 Abst. | Axis 3 All | Retr. Recall (gold) | Recurrence (opp) | FP Block (ctrl) | Hard Fails | Worst Seed | Censored Mean (ms) | Cost/Verified ($) |`);
  lines.push(`|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|`);
  for (const a of card.arms) {
    if (a.status !== 'scored') {
      lines.push(`| ${a.arm_id} | ${a.role} | \`${a.status}\` | n/a | n/a | n/a | n/a | n/a | n/a | ${a.overall_hard_fail_count} | n/a | unknown | unknown |`);
      continue;
    }
    const a3 = `${a.overall_axis3_passes}/${a.overall_n} (${fmtPct(a.overall_axis3_rate)})`;
    const ws = a.overall_seed_variability ? fmtPct(a.overall_seed_variability.worst_seed_rate) : 'n/a';
    const tm = a.overall_effort ? fmtTele(a.overall_effort.censored_mean_time_ms) : 'unknown';
    const cost = a.overall_effort ? fmtTele(a.overall_effort.total_cost_per_verified_usd, 'usd') : 'unknown';
    lines.push(
      `| ${a.arm_id} | ${a.role} | ${a.status} | ${fmtPct(a.overall_axis2_reconstruct_rate)} | ${fmtPct(a.overall_axis2_abstain_rate)} | ${a3} | ${fmtPct(a.overall_retrieval_recall)} | ${fmtPct(a.overall_recurrence_rate)} | ${fmtPct(a.overall_false_positive_rate)} | ${a.overall_hard_fail_count} | ${ws} | ${tm} | ${cost} |`,
    );
  }

  lines.push(``);
  lines.push(`## 2. Chronological Replay Curve (0 / 1 / 10 / 100 Prior Cases) — Axis 3 Transfer`);
  lines.push(``);
  lines.push(`| Arm | c=0 (cold start) | c=1 | c=10 (primary) | c=100 (primary) |`);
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
  lines.push(`## 3. Paired Contrasts on Primary Checkpoints (c=${card.primary_checkpoints.join(', ')}; Source-Family Clusters)`);
  lines.push(``);
  lines.push(`| Contrast | Status | Clusters | Axis 3 Delta | 95% CI | Holm p | Retr. Recall Delta | FP Ctrl Delta | Fixes / Regressions | Flags |`);
  lines.push(`|---|---|---:|---:|---:|---:|---:|---:|---:|---|`);
  for (const c of card.contrasts) {
    if (c.status !== 'scored' || !c.axis3_delta) {
      lines.push(`| ${c.label} | \`${c.status}\` | n/a | n/a | n/a | n/a | n/a | n/a | n/a | ${c.unsupported_reason ?? c.status} |`);
      continue;
    }
    const ci = c.axis3_delta.ci95 ? `[${fmtPp(c.axis3_delta.ci95[0])}, ${fmtPp(c.axis3_delta.ci95[1])}]` : 'n/a';
    const hp = c.axis3_holm_p !== null ? c.axis3_holm_p.toFixed(4) : `raw ${c.axis3_delta.p_two_sided.toFixed(4)}`;
    const rd = c.retrieval_recall_delta !== null ? fmtPp(c.retrieval_recall_delta) : 'n/a';
    const fpd = c.fp_controls_delta_pp !== null ? `${c.fp_controls_delta_pp >= 0 ? '+' : '-'}${Math.abs(c.fp_controls_delta_pp).toFixed(1)} pp` : 'n/a';
    lines.push(
      `| ${c.label} | scored | ${c.axis3_delta.n_clusters} | ${fmtPp(c.axis3_delta.delta)} | ${ci} | ${hp} | ${rd} | ${fpd} | +${c.fixes_count} / -${c.regressions_count} | ${c.flags.length ? c.flags.join(', ') : 'none'} |`,
    );
  }
  lines.push(``);
  return lines.join('\n');
}
