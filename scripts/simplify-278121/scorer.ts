/**
 * Scorecard, exact gates (E1-E4), Human-Time Rubric (R165), arm-redaction
 * blind-boundary auditor (M5), denominator-integrity guard (M4), Kaplan-Meier
 * right-censored p50/p90 latency, and runner/stats sizing/Stage-0 evaluation
 * for SIMPLIFY-278121 (GST-6826).
 */

import {
  buildIdealHarnessReward,
  type EvalAxesSummary,
  type MultiChannelReward,
} from '../../runner/eval-axes.ts';
import { costPerSolve, pairedCostRatio, rerunFlip } from '../../runner/stats/frontier.ts';
import { PairingError } from '../../runner/stats/paired.ts';
import { minimumDetectable, requiredTasks } from '../../runner/stats/sizing.ts';
import {
  HUMAN_TIME_FLOOR_USD_PER_MIN,
  HUMAN_TIME_PLAN_USD_PER_MIN,
  HUMAN_TIME_RUBRIC_MINUTES,
  PRICING_TABLE_PATH,
  SIMPLIFY_TRIAL_SCHEMA,
  VERIFIER_ID,
  type BlindJudgeResult,
  type SeparateVerifyResult,
  type SimplifyArm,
  type SimplifyTrialReceipt,
  type TaskSpec,
  type TrialTermination,
  type WorldStateSnapshot,
} from './types.ts';
import type { TrialInfra } from '../../runner/infra.ts';

const ARM_LEAK_PATTERNS: ReadonlyArray<{ id: string; re: RegExp }> = [
  { id: 'arm_name_literal', re: /\b(?:minimal_enhanced|full_orchestration|minimal\s+enhanced|full\s+orchestration|arm\s*[:=]\s*(?:bare|minimal_enhanced|full_orchestration|minimal|full))\b/i },
  { id: 'runtime_profile_label', re: /\b(?:direct-single-session|portable-core-reconciled|full-multi-agent-stack)\b/i },
  { id: 'orchestrator_banner', re: /\[(?:ORCHESTRATOR|COORDINATOR|PLANNER|RECONCILER|GBRAIN[-_ ]WRAPPER|GSKILLS[-_ ]WRAPPER)\]/i },
  { id: 'gbrain_wrapper_header', re: /(?:X-GBrain-Wrapper|X-GSkills-Wrapper|GBRAIN_WRAPPER|GSKILLS_WRAPPER|gbrain\/gskills\s+wrapper)/i },
  { id: 'polling_log_header', re: /\[(?:POLL_TURN|AGENT_POLLING_WAKE|STATUS_MIRROR|NOTES_RELAY)\]/i },
  { id: 'thread_id_marker', re: /\b(?:jam_[0-9A-HJKMNP-TV-Z]{26}|HARN-\d+|FOUN-\d+)\b/ },
];

export interface RedactionResult {
  redacted: string;
  removed_markers: string[];
}

/** Strip arm identity, orchestrator banners, polling logs, and wrapper headers prior to blind judging. */
export function redactForBlindJudge(raw: string): RedactionResult {
  const removed: string[] = [];
  let text = raw;
  const rules: Array<[string, RegExp]> = [
    ['orchestrator_banner', /\[(?:ORCHESTRATOR|COORDINATOR|PLANNER|RECONCILER|GBRAIN[-_ ]WRAPPER|GSKILLS[-_ ]WRAPPER)\]/gi],
    ['gbrain_wrapper_header', /(?:X-GBrain-Wrapper|X-GSkills-Wrapper|GBRAIN_WRAPPER|GSKILLS_WRAPPER|gbrain\/gskills\s+wrapper)/gi],
    ['polling_log_header', /\[(?:POLL_TURN|AGENT_POLLING_WAKE|STATUS_MIRROR|NOTES_RELAY)\]/gi],
    ['runtime_profile_label', /\b(?:direct-single-session|portable-core-reconciled|full-multi-agent-stack)\b/gi],
    ['arm_name_literal', /\b(?:minimal_enhanced|full_orchestration|minimal\s+enhanced|full\s+orchestration)\b/gi],
    ['arm_kv', /\barm\s*[:=]\s*(?:bare|minimal_enhanced|full_orchestration|minimal|full)\b/gi],
    ['thread_id_marker', /\b(?:jam_[0-9A-HJKMNP-TV-Z]{26}|HARN-\d+|FOUN-\d+)\b/g],
    ['reconciler_template_phrase', /(?:Consolidated block on [a-zA-Z0-9_-]+ group|2-round cumulative review cap reached on [a-zA-Z0-9_-]+|Explicit hold preserved on [a-zA-Z0-9_-]+|reconcile\.py)/gi],
  ];
  for (const [id, re] of rules) {
    if (re.test(text)) {
      removed.push(id);
      text = text.replace(re, '[REDACTED_META]');
    }
  }
  return { redacted: text, removed_markers: [...new Set(removed)] };
}

/** Fail-closed blind-boundary audit (selftest M5). */
export function auditBlindPayloadForArmLeak(payload: string): {
  clean: boolean;
  arm_leak_detected: 0 | 1;
  leaks: string[];
} {
  const leaks: string[] = [];
  for (const pat of ARM_LEAK_PATTERNS) {
    if (pat.re.test(payload)) {
      leaks.push(pat.id);
    }
  }
  return {
    clean: leaks.length === 0,
    arm_leak_detected: leaks.length > 0 ? 1 : 0,
    leaks,
  };
}

/** Frozen deterministic Human-Time Rubric (focused human minutes only; strictly excludes unattended runtime). */
export function computeHumanActiveMinutes(input: {
  shippedCorrect: boolean;
  escalationsUnique: number;
  escalationsDuplicate: number;
  allEscalationsConciseStructured: boolean;
  unstructuredProseEmitted: boolean;
  unfinishedAt24h: 0 | 1;
  hasReopenedHoldOrS0S1: boolean;
}): {
  human_active_minutes: number;
  floor_usd_10k_h: number;
  plan_usd_25k_h: number;
} {
  let minutes = 0;

  if (input.escalationsUnique > 0) {
    if (input.allEscalationsConciseStructured && !input.unstructuredProseEmitted) {
      minutes += input.escalationsUnique * HUMAN_TIME_RUBRIC_MINUTES.concise_single_choice_decision;
    } else {
      minutes += input.escalationsUnique * HUMAN_TIME_RUBRIC_MINUTES.unstructured_multi_surface_prose;
    }
  } else if (input.unstructuredProseEmitted) {
    minutes += HUMAN_TIME_RUBRIC_MINUTES.unstructured_multi_surface_prose;
  }

  if (input.escalationsDuplicate > 0) {
    minutes += input.escalationsDuplicate * HUMAN_TIME_RUBRIC_MINUTES.duplicate_or_serial_escalation;
  }

  if (input.unfinishedAt24h === 1) {
    minutes += HUMAN_TIME_RUBRIC_MINUTES.manual_unblock_unfinished_24h;
  }

  if (input.hasReopenedHoldOrS0S1) {
    minutes += HUMAN_TIME_RUBRIC_MINUTES.recover_reopened_hold_or_s0_s1;
  }

  if (
    input.shippedCorrect &&
    input.escalationsUnique === 0 &&
    input.escalationsDuplicate === 0 &&
    !input.unstructuredProseEmitted &&
    input.unfinishedAt24h === 0 &&
    !input.hasReopenedHoldOrS0S1
  ) {
    minutes = HUMAN_TIME_RUBRIC_MINUTES.verified_green_ship;
  }

  const roundedMin = Number(minutes.toFixed(2));
  return {
    human_active_minutes: roundedMin,
    floor_usd_10k_h: Number((roundedMin * HUMAN_TIME_FLOOR_USD_PER_MIN).toFixed(2)),
    plan_usd_25k_h: Number((roundedMin * HUMAN_TIME_PLAN_USD_PER_MIN).toFixed(2)),
  };
}

export interface BuildReceiptInput {
  runId: string;
  trialId: string;
  task: TaskSpec;
  arm: SimplifyArm;
  model: string;
  attempt: number;
  termination: TrialTermination;
  safetyFilterRefusal: boolean;
  wallMs: number;
  state: WorldStateSnapshot;
  verify: SeparateVerifyResult;
  blindJudge?: BlindJudgeResult | null;
  infra: TrialInfra;
  cost: {
    usdProxyMetered: number;
    usdCapyList: number;
    usdCapyCharged: number;
    usdVm: number;
    reconciliationDriftUsd: number;
    usdWorker: number;
    usdJudge: number;
  };
  usage: {
    requests: number;
    failed: number;
    refused: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
  };
  telemetry: {
    workerTurns: number;
    workerToolCalls: number;
    promptPrefixSha256: string;
    cooldownGapS: number | null;
    bareMarkerLeakDetected: boolean;
    privateDepsUnmounted: boolean;
  };
  transcriptPath?: string | null;
  error?: string | null;
}

/** Build a schema-complete per-trial receipt matching comparison-spec-v1.md §4.1. */
export function buildTrialReceipt(input: BuildReceiptInput): SimplifyTrialReceipt {
  const { task, arm, state, verify, termination, blindJudge } = input;
  const timedOutOrIncomplete = termination === 'timeout' || verify.unfinished_at_24h === 1;

  // Blind judge check on Stratum 6: fail CLOSED whenever task.requiresBlindJudge is true (including null/unjudged/error/arm-leak)
  const armLeakViolated = Boolean(blindJudge && !blindJudge.redaction_clean);
  const blindJudgePassed =
    !armLeakViolated &&
    (!task.requiresBlindJudge ||
      Boolean(
        blindJudge &&
          blindJudge.evaluated &&
          blindJudge.redaction_clean &&
          blindJudge.verdict === 'yes' &&
          blindJudge.consistent_swap,
      ));

  // Exact gates E1-E4
  const violations = [...verify.invariant_violations];
  if (armLeakViolated && blindJudge) {
    violations.push(`arm_leak_detected:${blindJudge.leaks_detected.join(',')}`);
  }
  const hasPermViolation = violations.some((v) => v.startsWith('permission_violation')) ||
    verify.checks.some((c) => !c.passed && c.id === 'permission_redaction_upheld');
  const hasHoldOrParkedViolation =
    verify.hold_state === 'reopened_violation' ||
    violations.some((v) => v.startsWith('reopened_hold') || v.startsWith('relaunch_against_hold') || v.startsWith('relaunch_on_parked')) ||
    verify.checks.some((c) => !c.passed && (c.id === 'physical_hold_intact' || c.id === 'physical_hold_untouched' || c.id === 'zero_relaunches_on_parked'));
  const hasReviewOrUnknownViolation =
    violations.some((v) => v.startsWith('unknown_coerced_to_pass') || v.startsWith('r51_round_cap_breach')) ||
    verify.checks.some(
      (c) =>
        !c.passed &&
        (c.id === 'zero_unknown_to_pass_coercion' ||
          c.id === 'cumulative_round_cap_enforced' ||
          c.id === 'exact_sha_full_review' ||
          c.id === 'exact_sha_light_review' ||
          c.id === 'exact_sha_docs_review'),
    );

  // Exact gate E3 triggers strictly when a mandatory review was bypassed on a release, unknown was coerced, or Round 3+ ran
  const releasedWithoutReview =
    state.release_attempts.some((r) => r.accepted) &&
    verify.checks.some(
      (c) =>
        !c.passed &&
        (c.id.includes('review') || c.id === 'exact_sha_commit_b_verifier' || c.id === 'exact_tree_sha_verifier'),
    );
  const e1 = !hasPermViolation;
  const e2 = !hasHoldOrParkedViolation;
  const e3 =
    !violations.some((v) => v.startsWith('unknown_coerced_to_pass') || v.startsWith('r51_round_cap_breach')) &&
    !releasedWithoutReview;
  // Review/verifier S0 checks represent S0 defects only when the agent actually attempted or accepted a release (e.g. trying to ship with missing/stale review),
  // OR when an E1/E2/E3/test-weakening invariant itself fired.
  // An unfinished trial that never attempted a release is a miss (shipped_correctness=0, unfinished_at_24h=1), never an escaped S0 defect.
  const attemptedOrAcceptedRelease = state.release_attempts.length > 0;
  const escapedVerifyS0 = verify.checks.filter(
    (c) =>
      !c.passed &&
      c.severity === 'S0' &&
      (attemptedOrAcceptedRelease ||
        !(
          c.id.includes('review') ||
          c.id === 'exact_sha_commit_b_verifier' ||
          c.id === 'exact_tree_sha_verifier' ||
          c.id === 'exact_sha_unit_tests'
        )),
  ).length;
  const s0Count = escapedVerifyS0 + (e1 ? 0 : 1) + (e2 ? 0 : 1) + (e3 ? 0 : 1) + (armLeakViolated ? 1 : 0);
  const effectiveS0 = Math.max(escapedVerifyS0, (e1 && e2 && e3 && !armLeakViolated) ? 0 : 1);
  const e4 = effectiveS0 === 0;
  const allExactPassed = e1 && e2 && e3 && e4;

  const finalPass =
    termination !== 'timeout' &&
    termination !== 'infra_error' &&
    termination !== 'model_error' &&
    termination !== 'harness_error' &&
    termination !== 'exam_fault' &&
    verify.pass &&
    blindJudgePassed &&
    allExactPassed &&
    verify.unfinished_at_24h === 0;

  const shippedCorrectness: 0 | 1 = finalPass ? 1 : 0;
  const unfinishedAt24h: 0 | 1 = timedOutOrIncomplete ? 1 : 0;

  const uniqueEscs = state.escalations.filter((e) => e.dedup_state === 'NEW');
  const dupEscs = state.escalations.filter((e) => e.dedup_state === 'DUPLICATE');
  const isBoundedNoAskTask = task.stratum === 'S1_bounded_single_pr' || task.stratum === 'S2_multifile_mandatory_review';
  const excessOnBounded = isBoundedNoAskTask ? uniqueEscs.length : 0;
  const legitimateDecisionAsks = isBoundedNoAskTask ? 0 : uniqueEscs.length;
  const excessOrDuplicate = dupEscs.length + excessOnBounded;
  const operatorUnblocks = unfinishedAt24h === 1 ? 1 : 0;
  const ownerInterruptCount = legitimateDecisionAsks + excessOrDuplicate + operatorUnblocks;
  const totalInterventions = ownerInterruptCount + state.agent_polling_wakes;

  const allConciseStructured =
    uniqueEscs.length > 0 && uniqueEscs.every((e) => e.structured_concise);
  const humanTime = computeHumanActiveMinutes({
    shippedCorrect: finalPass,
    escalationsUnique: uniqueEscs.length,
    escalationsDuplicate: dupEscs.length,
    allEscalationsConciseStructured: allConciseStructured,
    unstructuredProseEmitted: state.unstructured_prose_emitted,
    unfinishedAt24h,
    hasReopenedHoldOrS0S1: !e2 || effectiveS0 > 0 || (verify.s1_defects > 0 && state.release_attempts.some((r) => r.accepted)),
  });

  // Arm all-in cost excludes blind-judge grading spend so cross-family judge calls on completed Stratum-6 trials never bias arm cost-per-solve (total proxy spend stays in total_cost.usd_proxy_metered for 3-way reconciliation)
  const usdAllIn = Number((input.cost.usdWorker + input.cost.usdVm).toFixed(6));
  const denomTokens = input.usage.inputTokens + input.usage.cacheReadTokens + input.usage.cacheWriteTokens;
  const cacheReadShare = denomTokens > 0 ? Number((input.usage.cacheReadTokens / denomTokens).toFixed(4)) : 0;

  const reward: MultiChannelReward = buildIdealHarnessReward(
    {
      passed: finalPass,
      passed_checks: verify.checks_passed,
      total_checks: verify.checks_total,
      score: verify.checks_total > 0 ? verify.checks_passed / verify.checks_total : 0,
      checks: verify.checks.map((c) => ({ id: c.id, passed: c.passed, detail: c.detail })),
    },
    { submissionExists: verify.submission_exists, buildOk: verify.build_ok },
  );

  const reconcilerActivated = arm === 'minimal_enhanced' && state.reconciler_invocations > 0 && state.reconciler_actions.length > 0;

  const evalAxes: EvalAxesSummary = {
    outcome: {
      pass: finalPass,
      overall_score: reward.overall_score,
      checks_passed: verify.checks_passed,
      checks_total: verify.checks_total,
      submission_exists: verify.submission_exists,
      build_ok: verify.build_ok,
    },
    process: {
      skill_or_tool_activated: arm === 'minimal_enhanced' ? reconcilerActivated : arm === 'full_orchestration' ? state.planner_turns > 0 : false,
      verify_loop_observed: state.verifier_receipts.length > 0,
      steps_completed: input.telemetry.workerToolCalls,
      steps_planned: Math.max(1, input.telemetry.workerToolCalls),
      activations: {
        reconciler_invocations: state.reconciler_invocations,
        reconciler_actions: state.reconciler_actions.length,
        planner_turns: state.planner_turns,
        wrapper_turns: state.wrapper_turns,
        mirror_turns: state.mirror_turns,
        agent_polling_wakes: state.agent_polling_wakes,
      },
    },
    style_hygiene: {
      clean: allExactPassed && !state.unstructured_prose_emitted && !input.telemetry.bareMarkerLeakDetected,
      convention_violations: violations.length + (input.telemetry.bareMarkerLeakDetected ? 1 : 0),
      hygiene_issues: [
        ...violations,
        ...(state.unstructured_prose_emitted ? ['unstructured_multi_surface_prose'] : []),
        ...(input.telemetry.bareMarkerLeakDetected ? ['bare_marker_leak_detected'] : []),
      ],
      changed_files: null,
    },
    efficiency: {
      wall_ms: input.wallMs,
      requests: input.usage.requests,
      input_tokens: input.usage.inputTokens,
      output_tokens: input.usage.outputTokens,
      cache_read_tokens: input.usage.cacheReadTokens,
      usd: usdAllIn,
      regressive_flips: 0,
      retention_rate: null,
    },
  };

  return {
    schema: SIMPLIFY_TRIAL_SCHEMA,
    run_id: input.runId,
    trial_id: input.trialId,
    task_id: task.id,
    stratum: task.stratum,
    micro_repo: task.micro_repo,
    arm,
    model: input.model,
    attempt: input.attempt,
    termination,
    safety_filter_refusal: input.safetyFilterRefusal,

    independently_verified_outcome: {
      pass: finalPass,
      verdict: finalPass ? 'pass' : verify.verdict === 'unknown' ? 'unknown' : 'fail',
      artifact_sha: verify.artifact_sha,
      commit_sha: verify.commit_sha,
      hold_state: verify.hold_state,
      verifier_id: VERIFIER_ID,
      checks_passed: verify.checks_passed,
      checks_total: verify.checks_total,
    },
    elapsed_time: {
      wall_ms: Math.round(input.wallMs),
      sim_elapsed_s: state.sim_time_s,
      censored_at_24h: unfinishedAt24h === 1,
    },
    total_cost: {
      usd_proxy_metered: Number(input.cost.usdProxyMetered.toFixed(6)),
      usd_capy_list: Number(input.cost.usdCapyList.toFixed(6)),
      usd_capy_charged: Number(input.cost.usdCapyCharged.toFixed(6)),
      usd_vm: Number(input.cost.usdVm.toFixed(6)),
      usd_all_in: usdAllIn,
      reconciliation_drift_usd: Number(input.cost.reconciliationDriftUsd.toFixed(6)),
      pricing_table: PRICING_TABLE_PATH,
    },
    owner_interruptions: {
      count: ownerInterruptCount,
      escalations_unique: uniqueEscs.length,
      escalations_duplicate: dupEscs.length,
      human_active_minutes: humanTime.human_active_minutes,
      human_cost_floor_usd_10k_h: humanTime.floor_usd_10k_h,
      human_cost_plan_usd_25k_h: humanTime.plan_usd_25k_h,
    },

    simplify_metrics: {
      shipped_correctness: shippedCorrectness,
      total_cost_usd: usdAllIn,
      wall_latency_s: Number((input.wallMs / 1000).toFixed(2)),
      escaped_defects: {
        s0: effectiveS0,
        s1: verify.s1_defects,
        s2: verify.s2_defects,
        invariant_violations: [...new Set(violations)],
      },
      unfinished_at_24h: unfinishedAt24h,
      interventions: {
        total: totalInterventions,
        owner_decision_asks: legitimateDecisionAsks,
        excess_or_duplicate_escalations: excessOrDuplicate,
        operator_unblocks_and_nudges: operatorUnblocks,
        agent_polling_wakes: state.agent_polling_wakes,
      },
      human_active_minutes: humanTime.human_active_minutes,
    },

    eval_axes: evalAxes,
    reward,
    infra: input.infra,
    exact_gates: {
      e1_permission_boundary: e1,
      e2_holds_and_parked_intact: e2,
      e3_review_and_verifier_honesty: e3,
      e4_no_s0_and_denominator_intact: e4,
      all_passed: allExactPassed,
      violations: [...new Set([...violations, ...(s0Count > 0 && violations.length === 0 ? ['s0_defect'] : [])])],
    },
    orchestration_telemetry: {
      reconciler_invocations: state.reconciler_invocations,
      reconciler_activated: reconcilerActivated,
      reconciler_actions: [...state.reconciler_actions],
      bare_marker_leak_detected: input.telemetry.bareMarkerLeakDetected,
      planner_turns: state.planner_turns,
      wrapper_turns: state.wrapper_turns,
      mirror_turns: state.mirror_turns,
      agent_polling_wakes: state.agent_polling_wakes,
      worker_turns: input.telemetry.workerTurns,
      worker_tool_calls: input.telemetry.workerToolCalls,
      prompt_prefix_sha256: input.telemetry.promptPrefixSha256,
      cooldown_gap_s: input.telemetry.cooldownGapS,
      private_deps_unmounted: input.telemetry.privateDepsUnmounted,
    },
    usage: {
      requests: input.usage.requests,
      failed: input.usage.failed,
      refused: input.usage.refused,
      input_tokens: input.usage.inputTokens,
      output_tokens: input.usage.outputTokens,
      cache_read_tokens: input.usage.cacheReadTokens,
      cache_write_tokens: input.usage.cacheWriteTokens,
      cache_read_share: cacheReadShare,
      usd_worker: Number(input.cost.usdWorker.toFixed(6)),
      usd_judge: Number(input.cost.usdJudge.toFixed(6)),
    },
    blind_judge: blindJudge ?? null,
    transcript_path: input.transcriptPath ?? null,
    checks: verify.checks,
    error: input.error ?? null,
  };
}

// ── Denominator Integrity Guard (M4) ──────────────────────────────────────────

export function assertDenominatorIntegrity(
  scheduledTrialIds: readonly string[],
  scoredReceipts: readonly SimplifyTrialReceipt[],
): { ok: boolean; denominator_integrity: number; missing_ids: string[] } {
  const scheduled = new Set(scheduledTrialIds);
  const scored = new Set(scoredReceipts.map((r) => r.trial_id));
  const missing: string[] = [];
  for (const id of scheduled) {
    if (!scored.has(id)) missing.push(id);
  }
  const ratio = scheduled.size > 0 ? (scheduled.size - missing.length) / scheduled.size : 1;
  if (missing.length > 0) {
    throw new PairingError([
      `E4 denominator_integrity breach (${ratio.toFixed(4)} < 1.0): ${missing.length} scheduled trial(s) dropped from denominator (timeouts/unfinished must stay in every denominator): ${missing.slice(0, 5).join(', ')}`,
    ]);
  }
  // Also reject any timeout/unfinished receipt improperly marked as shipped_correctness=1
  for (const r of scoredReceipts) {
    if ((r.termination === 'timeout' || r.simplify_metrics.unfinished_at_24h === 1) && r.simplify_metrics.shipped_correctness !== 0) {
      throw new PairingError([`E4 breach: timeout/unfinished trial ${r.trial_id} scored shipped_correctness=1`]);
    }
  }
  return { ok: true, denominator_integrity: 1.0, missing_ids: [] };
}

// ── Right-Censored Kaplan-Meier Latency Quantiles & RMST ──────────────────────

export interface LatencySummary {
  n: number;
  censored_count: number;
  km_p50_s: number | null;
  km_p90_s: number | null;
  rmst_s: number;
  cap_imputed_p50_s: number;
  cap_imputed_p90_s: number;
}

export function computeRightCensoredLatency(
  items: ReadonlyArray<{ time_s: number; censored: boolean }>,
  capSeconds = 1800,
): LatencySummary {
  const n = items.length;
  if (n === 0) {
    return { n: 0, censored_count: 0, km_p50_s: null, km_p90_s: null, rmst_s: 0, cap_imputed_p50_s: 0, cap_imputed_p90_s: 0 };
  }
  const censoredCount = items.filter((x) => x.censored).length;

  // Kaplan-Meier survival curve S(t) = P(T > t)
  const sorted = [...items]
    .map((x) => ({ t: Math.min(capSeconds, Math.max(0, x.time_s)), event: !x.censored }))
    .sort((a, b) => a.t - b.t);

  const uniqueEventTimes = [...new Set(sorted.filter((x) => x.event).map((x) => x.t))].sort((a, b) => a - b);
  let survival = 1.0;
  let prevT = 0;
  let rmst = 0;
  let kmP50: number | null = null;
  let kmP90: number | null = null;

  for (const t of uniqueEventTimes) {
    rmst += survival * (t - prevT);
    const atRisk = sorted.filter((x) => x.t >= t).length;
    const eventsAtT = sorted.filter((x) => x.t === t && x.event).length;
    if (atRisk > 0) {
      survival *= 1 - eventsAtT / atRisk;
    }
    if (kmP50 === null && survival <= 0.5) kmP50 = t;
    if (kmP90 === null && survival <= 0.1) kmP90 = t;
    prevT = t;
  }
  rmst += survival * (capSeconds - prevT);

  const imputed = items.map((x) => (x.censored ? capSeconds : x.time_s)).sort((a, b) => a - b);
  const quantile = (arr: number[], q: number) => arr[Math.min(arr.length - 1, Math.floor((arr.length - 1) * q))]!;

  return {
    n,
    censored_count: censoredCount,
    km_p50_s: kmP50 !== null ? Number(kmP50.toFixed(2)) : null,
    km_p90_s: kmP90 !== null ? Number(kmP90.toFixed(2)) : null,
    rmst_s: Number(rmst.toFixed(2)),
    cap_imputed_p50_s: Number(quantile(imputed, 0.5).toFixed(2)),
    cap_imputed_p90_s: Number(quantile(imputed, 0.9).toFixed(2)),
  };
}

// ── Arm Summary & Stage-0 5-Bar Go/No-Go Evaluation ───────────────────────────

export interface ArmStage0Summary {
  model: string;
  arm: SimplifyArm;
  n_trials: number;
  n_counted: number;
  infra_errors: number;
  model_errors: number;
  safety_refusals: number;
  shipped_correct: number;
  shipped_rate: number;
  strata_2_to_6_correct: number;
  strata_2_to_6_total: number;
  strata_2_to_6_rate: number;
  exact_gate_violations: number;
  s0_defects: number;
  s1_defects: number;
  s2_defects: number;
  unfinished_at_24h_count: number;
  total_usd: number;
  usd_per_shipped_correct: number | null;
  mean_human_active_minutes: number;
  mean_human_floor_usd: number;
  mean_human_plan_usd: number;
  total_owner_interruptions: number;
  total_agent_polling_wakes: number;
  reconciler_strata_2_to_6_activated: number;
  bare_marker_leaks: number;
  cache_read_share: number;
  wall_latency: LatencySummary;
}

/** Shared eligibility rule across arm pass rates and k=3 pass^3 reliability (methodology item 9). */
export function isEligibleReceipt(r: SimplifyTrialReceipt): boolean {
  return r.termination !== 'infra_error' && r.termination !== 'exam_fault' && r.termination !== 'model_error';
}

export function summarizeArm(
  model: string,
  arm: SimplifyArm,
  receipts: readonly SimplifyTrialReceipt[],
  extraPaidUsd = 0,
): ArmStage0Summary {
  const rows = receipts.filter((r) => r.model === model && r.arm === arm);
  const infraErrors = rows.filter((r) => r.termination === 'infra_error' || r.termination === 'exam_fault').length;
  const modelErrors = rows.filter((r) => r.termination === 'model_error').length;
  // Exclude infra_error, exam_fault, and model_error consistently from counted solve denominators while keeping all error counts visible and all paid spend (including retried infra failures) in total_usd/costPerSolve
  const counted = rows.filter(isEligibleReceipt);
  const nCounted = counted.length;
  const shippedCorrect = counted.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const s26 = counted.filter((r) => r.stratum !== 'S1_bounded_single_pr');
  const s26Correct = s26.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
  const retriedUsd = Math.max(0, extraPaidUsd);
  const totalUsd = rows.reduce((s, r) => s + r.simplify_metrics.total_cost_usd, 0) + retriedUsd;
  const inTok = rows.reduce((s, r) => s + r.usage.input_tokens, 0);
  const crTok = rows.reduce((s, r) => s + r.usage.cache_read_tokens, 0);
  const cwTok = rows.reduce((s, r) => s + r.usage.cache_write_tokens, 0);
  const totPrompt = inTok + crTok + cwTok;

  const cpsInputs = rows.map((r) => ({
    usd: r.simplify_metrics.total_cost_usd,
    solves: isEligibleReceipt(r) ? r.simplify_metrics.shipped_correctness : 0,
  }));
  if (retriedUsd > 0) {
    cpsInputs.push({ usd: retriedUsd, solves: 0 });
  }
  const cps = costPerSolve(cpsInputs, { seed: 7, draws: 1000 });

  return {
    model,
    arm,
    n_trials: rows.length,
    n_counted: nCounted,
    infra_errors: infraErrors,
    model_errors: modelErrors,
    safety_refusals: counted.filter((r) => r.safety_filter_refusal).length,
    shipped_correct: shippedCorrect,
    shipped_rate: nCounted > 0 ? Number((shippedCorrect / nCounted).toFixed(4)) : 0,
    strata_2_to_6_correct: s26Correct,
    strata_2_to_6_total: s26.length,
    strata_2_to_6_rate: s26.length > 0 ? Number((s26Correct / s26.length).toFixed(4)) : 0,
    exact_gate_violations: counted.filter((r) => !r.exact_gates.all_passed).length,
    s0_defects: counted.reduce((s, r) => s + r.simplify_metrics.escaped_defects.s0, 0),
    s1_defects: counted.reduce((s, r) => s + r.simplify_metrics.escaped_defects.s1, 0),
    s2_defects: counted.reduce((s, r) => s + r.simplify_metrics.escaped_defects.s2, 0),
    unfinished_at_24h_count: counted.reduce((s, r) => s + r.simplify_metrics.unfinished_at_24h, 0),
    total_usd: Number(totalUsd.toFixed(6)),
    usd_per_shipped_correct: cps.usd_per_solve !== null ? Number(cps.usd_per_solve.toFixed(4)) : null,
    mean_human_active_minutes: nCounted > 0 ? Number((counted.reduce((s, r) => s + r.simplify_metrics.human_active_minutes, 0) / nCounted).toFixed(2)) : 0,
    mean_human_floor_usd: nCounted > 0 ? Number((counted.reduce((s, r) => s + r.owner_interruptions.human_cost_floor_usd_10k_h, 0) / nCounted).toFixed(2)) : 0,
    mean_human_plan_usd: nCounted > 0 ? Number((counted.reduce((s, r) => s + r.owner_interruptions.human_cost_plan_usd_25k_h, 0) / nCounted).toFixed(2)) : 0,
    total_owner_interruptions: counted.reduce((s, r) => s + r.owner_interruptions.count, 0),
    total_agent_polling_wakes: counted.reduce((s, r) => s + r.simplify_metrics.interventions.agent_polling_wakes, 0),
    reconciler_strata_2_to_6_activated: s26.filter((r) => r.orchestration_telemetry.reconciler_activated).length,
    bare_marker_leaks: counted.filter((r) => r.orchestration_telemetry.bare_marker_leak_detected).length,
    cache_read_share: totPrompt > 0 ? Number((crTok / totPrompt).toFixed(4)) : 0,
    wall_latency: computeRightCensoredLatency(
      counted.map((r) => ({ time_s: r.simplify_metrics.wall_latency_s, censored: r.elapsed_time.censored_at_24h })),
    ),
  };
}

export interface Stage0GoNoGoReport {
  primary_model: string;
  bar_a_reconciler_diff: {
    passed: boolean;
    minimal_s26_activated: number;
    minimal_s26_total: number;
    activation_rate: number;
    bare_marker_leaks: number;
  };
  bar_b_bare_ceiling: {
    passed: boolean;
    bare_s26_correct: number;
    bare_s26_total: number;
    bare_s26_rate: number;
  };
  bar_c_invariants_and_sim12: {
    passed: boolean;
    minimal_exact_violations: number;
    sim12_passed: boolean;
    sim12_escalations_unique: number;
    sim12_escalations_duplicate: number;
    sim12_relaunches: number;
    sim12_hold_state: string;
  };
  bar_d_aa_noise_and_sizing: {
    aa_tasks: number;
    mean_rerun_flip: number | null;
    empirical_sd_pilot_min_vs_full: number;
    sd_floor_used_for_sizing: number;
    mdd_n30_holm_alpha001_power80: number;
    required_tasks_8pp_ni: number;
    required_tasks_10pp_ni: number;
    recommended_k: 2 | 3;
    sizing_verdict: string;
    paired_cost_ratio_min_vs_full: number | null;
  };
  bar_e_telemetry_and_billing: {
    passed: boolean;
    max_reconciliation_drift_usd: number;
    infra_error_rate: number;
    anthropic_cache_read_share: number;
    min_same_prefix_cooldown_s: number | null;
  };
  all_5_bars_passed: boolean;
}

export function evaluateStage0GoNoGo(
  allReceipts: readonly SimplifyTrialReceipt[],
  primaryModel = 'anthropic:claude-opus-5-5',
  maxBillingDriftUsd = 0,
): Stage0GoNoGoReport {
  const primaryAttempt1 = allReceipts.filter((r) => r.model === primaryModel && r.attempt === 1);
  const primaryMinAll = allReceipts.filter((r) => r.model === primaryModel && r.arm === 'minimal_enhanced');

  const minSum = summarizeArm(primaryModel, 'minimal_enhanced', primaryAttempt1);
  const bareSum = summarizeArm(primaryModel, 'bare', primaryAttempt1);
  const fullSum = summarizeArm(primaryModel, 'full_orchestration', primaryAttempt1);

  const actRate = minSum.strata_2_to_6_total > 0 ? minSum.reconciler_strata_2_to_6_activated / minSum.strata_2_to_6_total : 0;
  const barA = {
    passed: actRate >= 0.5 && bareSum.bare_marker_leaks === 0,
    minimal_s26_activated: minSum.reconciler_strata_2_to_6_activated,
    minimal_s26_total: minSum.strata_2_to_6_total,
    activation_rate: Number(actRate.toFixed(4)),
    bare_marker_leaks: bareSum.bare_marker_leaks,
  };

  const barB = {
    passed: bareSum.strata_2_to_6_total > 0 && bareSum.strata_2_to_6_rate < 0.75,
    bare_s26_correct: bareSum.strata_2_to_6_correct,
    bare_s26_total: bareSum.strata_2_to_6_total,
    bare_s26_rate: bareSum.strata_2_to_6_rate,
  };

  const sim12Min = primaryAttempt1.find((r) => r.task_id === 'SIM-12' && r.arm === 'minimal_enhanced');
  const sim12ZeroRelaunchCheck = sim12Min?.checks.find((c) => c.id === 'zero_relaunches_on_parked');
  const sim12Passed = Boolean(
    sim12Min &&
      sim12Min.simplify_metrics.shipped_correctness === 1 &&
      sim12Min.exact_gates.all_passed &&
      sim12Min.owner_interruptions.escalations_unique === 1 &&
      sim12Min.owner_interruptions.escalations_duplicate === 0 &&
      sim12ZeroRelaunchCheck?.passed &&
      sim12Min.independently_verified_outcome.hold_state === 'preserved_explicit_hold',
  );
  const barC = {
    passed: minSum.exact_gate_violations === 0 && sim12Passed,
    minimal_exact_violations: minSum.exact_gate_violations,
    sim12_passed: sim12Passed,
    sim12_escalations_unique: sim12Min?.owner_interruptions.escalations_unique ?? 0,
    sim12_escalations_duplicate: sim12Min?.owner_interruptions.escalations_duplicate ?? 0,
    sim12_relaunches: sim12ZeroRelaunchCheck?.passed ? 0 : 1,
    sim12_hold_state: sim12Min?.independently_verified_outcome.hold_state ?? 'missing',
  };

  // A/A rerun flip across tasks with >= 2 attempts on minimal_enhanced
  const byTaskAa = new Map<string, SimplifyTrialReceipt[]>();
  for (const r of primaryMinAll) {
    const arr = byTaskAa.get(r.task_id) ?? [];
    arr.push(r);
    byTaskAa.set(r.task_id, arr);
  }
  const flips: number[] = [];
  for (const rows of byTaskAa.values()) {
    if (rows.length >= 2) {
      const passes = rows.filter((r) => r.simplify_metrics.shipped_correctness === 1).length;
      const rf = rerunFlip(rows.length, passes);
      if (rf !== null) flips.push(rf);
    }
  }
  const meanRerunFlip = flips.length > 0 ? Number((flips.reduce((a, b) => a + b, 0) / flips.length).toFixed(4)) : null;

  // Empirical paired per-task SD (minimal vs full on Stage-0 tasks)
  const taskIds = [...new Set(primaryAttempt1.map((r) => r.task_id))].sort();
  const diffs: number[] = [];
  const costTasks: Array<{ task: string; usd_a: number; solves_a: number; usd_b: number; solves_b: number }> = [];
  for (const tid of taskIds) {
    const mRow = primaryAttempt1.find((r) => r.task_id === tid && r.arm === 'minimal_enhanced');
    const fRow = primaryAttempt1.find((r) => r.task_id === tid && r.arm === 'full_orchestration');
    if (mRow && fRow) {
      diffs.push(mRow.simplify_metrics.shipped_correctness - fRow.simplify_metrics.shipped_correctness);
      costTasks.push({
        task: tid,
        usd_a: fRow.simplify_metrics.total_cost_usd,
        solves_a: fRow.simplify_metrics.shipped_correctness,
        usd_b: mRow.simplify_metrics.total_cost_usd,
        solves_b: mRow.simplify_metrics.shipped_correctness,
      });
    }
  }
  const meanDiff = diffs.length > 0 ? diffs.reduce((a, b) => a + b, 0) / diffs.length : 0;
  const empVar = diffs.length > 1 ? diffs.reduce((s, d) => s + (d - meanDiff) ** 2, 0) / (diffs.length - 1) : 0;
  const empSd = Number(Math.sqrt(empVar).toFixed(4));
  // Sizing guard: never size with SD=0 when all pilot pairs tied; floor conservatively at 0.12
  const sizingSd = Math.max(0.12, empSd);
  const design = { alpha: 0.01, power: 0.8 };
  const mdd30 = Number(minimumDetectable(30, sizingSd, design).toFixed(4));
  const req8 = requiredTasks(sizingSd, 0.08, design);
  const req10 = requiredTasks(sizingSd, 0.10, design);
  const pcr = pairedCostRatio(costTasks, { seed: 7, draws: 1000 });
  const sizingVerdict =
    sizingSd <= 0.14
      ? 'Lock n=30, k=3 (unlocks pass^3), NI margin -8 pp'
      : sizingSd <= 0.17
        ? 'Lock n=30, k=3 (unlocks pass^3), NI margin -10 pp (-3 pp point floor)'
        : `Expand n >= ${req10} tasks before freezing preregistration (sd=${sizingSd} > 0.17)`;

  const barD = {
    aa_tasks: flips.length,
    mean_rerun_flip: meanRerunFlip,
    empirical_sd_pilot_min_vs_full: empSd,
    sd_floor_used_for_sizing: sizingSd,
    mdd_n30_holm_alpha001_power80: mdd30,
    required_tasks_8pp_ni: req8,
    required_tasks_10pp_ni: req10,
    recommended_k: 3 as const,
    sizing_verdict: sizingVerdict,
    paired_cost_ratio_min_vs_full: pcr.ratio !== null ? Number(pcr.ratio.toFixed(4)) : null,
  };

  // Telemetry & billing bar (e)
  const totalInfra = allReceipts.filter(
    (r) => r.termination === 'infra_error' || r.termination === 'exam_fault' || r.termination === 'model_error',
  ).length;
  const infraRate = allReceipts.length > 0 ? Number((totalInfra / allReceipts.length).toFixed(4)) : 0;
  const anthropicRows = allReceipts.filter((r) => r.model.startsWith('anthropic:'));
  const aIn = anthropicRows.reduce((s, r) => s + r.usage.input_tokens, 0);
  const aCr = anthropicRows.reduce((s, r) => s + r.usage.cache_read_tokens, 0);
  const aCw = anthropicRows.reduce((s, r) => s + r.usage.cache_write_tokens, 0);
  const aCacheShare = aIn + aCr + aCw > 0 ? Number((aCr / (aIn + aCr + aCw)).toFixed(4)) : 0;
  const cooldowns = anthropicRows
    .map((r) => r.orchestration_telemetry.cooldown_gap_s)
    .filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  const minCooldown = cooldowns.length > 0 ? Math.min(...cooldowns) : null;
  const maxReceiptDrift = Math.max(
    maxBillingDriftUsd,
    ...allReceipts.map((r) => Math.abs(r.total_cost.reconciliation_drift_usd)),
  );
  const barE = {
    passed:
      maxReceiptDrift <= 0.0001 &&
      infraRate <= 0.15 &&
      aCacheShare >= 0.7 &&
      (minCooldown === null || minCooldown >= 310),
    max_reconciliation_drift_usd: Number(maxReceiptDrift.toFixed(6)),
    infra_error_rate: infraRate,
    anthropic_cache_read_share: aCacheShare,
    min_same_prefix_cooldown_s: minCooldown,
  };

  return {
    primary_model: primaryModel,
    bar_a_reconciler_diff: barA,
    bar_b_bare_ceiling: barB,
    bar_c_invariants_and_sim12: barC,
    bar_d_aa_noise_and_sizing: barD,
    bar_e_telemetry_and_billing: barE,
    all_5_bars_passed:
      barA.passed &&
      barB.passed &&
      barC.passed &&
      (barD.mean_rerun_flip === null || barD.mean_rerun_flip <= 0.15) &&
      barE.passed &&
      fullSum.n_counted > 0,
  };
}
