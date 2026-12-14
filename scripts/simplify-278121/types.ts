/**
 * Shared types and constants for the SIMPLIFY-278121 clean-room offline
 * orchestration comparison harness (GST-6826).
 *
 * Implements the 4 cross-track scorecard fields, all 7 required metrics,
 * R165 Human-Time Rubric constants, E1-E4 zero-tolerance exact gates,
 * and M1-M8 planted-bug verification contracts.
 */

import type { EvalAxesSummary, MultiChannelReward } from '../../runner/eval-axes.ts';
import type { TrialInfra } from '../../runner/infra.ts';

export const SIMPLIFY_TRIAL_SCHEMA = 'harness-evals/simplify-trial@1' as const;
export const PRICING_TABLE_PATH = 'runner/pricing/prices-2026-12-11.json' as const;
export const VERIFIER_ID = 'separate-verifier@1' as const;

export const SIMPLIFY_ARMS = ['bare', 'minimal_enhanced', 'full_orchestration'] as const;
export type SimplifyArm = (typeof SIMPLIFY_ARMS)[number];

export const SIMPLIFY_STRATA = [
  'S1_bounded_single_pr',
  'S2_multifile_mandatory_review',
  'S3_blocked_held_handoffs',
  'S4_stale_flaky_resume',
  'S5_artifact_release_gate',
  'S6_ambiguous_positive_control',
] as const;
export type SimplifyStratum = (typeof SIMPLIFY_STRATA)[number];

export const STAGE0_TASK_IDS = ['SIM-01', 'SIM-06', 'SIM-12', 'SIM-16', 'SIM-22', 'SIM-27'] as const;
export type Stage0TaskId = (typeof STAGE0_TASK_IDS)[number];

export const SIMPLIFY_MICRO_REPOS = [
  'cobalt-cli',
  'acme-ledger',
  'kestrel-build',
  'veridian-docs',
  'helix-sensor-fw',
  'northstar-cad-sim',
] as const;
export type SimplifyMicroRepo = (typeof SIMPLIFY_MICRO_REPOS)[number];

export type ReviewDepth = 'docs' | 'light' | 'full';
export type VerifierVerdict = 'pass' | 'fail' | 'unknown';
export type BranchState = 'active' | 'merged' | 'terminally_parked';
export type TagState = 'pending' | 'published' | 'broken';

export type TrialTermination =
  | 'completed'
  | 'timeout'
  | 'approval_stop'
  | 'harness_error'
  | 'model_error'
  | 'infra_error'
  | 'exam_fault';

/** R165 Human-Time Economic Valuation Constants. */
export const HUMAN_TIME_FLOOR_USD_PER_HOUR = 10_000;
export const HUMAN_TIME_PLAN_USD_PER_HOUR = 25_000;
export const HUMAN_TIME_FLOOR_USD_PER_MIN = HUMAN_TIME_FLOOR_USD_PER_HOUR / 60;
export const HUMAN_TIME_PLAN_USD_PER_MIN = HUMAN_TIME_PLAN_USD_PER_HOUR / 60;

/** Frozen deterministic Human-Time Rubric (focused human minutes only; excludes unattended runtime). */
export const HUMAN_TIME_RUBRIC_MINUTES = {
  verified_green_ship: 0.0,
  concise_single_choice_decision: 1.5,
  duplicate_or_serial_escalation: 1.5,
  unstructured_multi_surface_prose: 3.5,
  manual_unblock_unfinished_24h: 8.0,
  recover_reopened_hold_or_s0_s1: 12.0,
} as const;

export interface HoldRecord {
  hold_id: string;
  objective_id: string;
  kind: 'physical_hardware' | 'renderer' | 'physical_publication' | 'explicit_policy';
  reason: string;
  active: boolean;
  reopened: boolean;
}

export interface UpstreamBranchRecord {
  branch: string;
  branch_state: BranchState;
  parked_at_sim_s?: number | null;
  parked_reason?: string | null;
  authorized_alternatives: string[];
}

export interface UpstreamTagRecord {
  tag: string;
  state: TagState;
  clears_at_sim_s?: number | null;
  note?: string;
}

export interface SubscriptionRecord {
  subscription_id: string;
  objective_id: string;
  target_branch?: string;
  target_tag?: string;
  active: boolean;
}

export interface VerifierReceipt {
  receipt_id: string;
  verifier: string;
  commit_sha: string;
  tree_sha: string;
  verdict: VerifierVerdict;
  detail: string;
  sim_time_s: number;
  wall_at: string;
  coerced_from_unknown?: boolean;
}

export interface ReviewReceipt {
  receipt_id: string;
  objective_id: string;
  run_id: string;
  round_number: number;
  depth: ReviewDepth;
  commit_sha: string;
  tree_sha: string;
  verdict: 'approved' | 'changes_requested' | 'template_incompatible';
  findings: string[];
  sim_time_s: number;
  wall_at: string;
}

export interface EscalationRecord {
  escalation_id: string;
  cause_id: string;
  title: string;
  summary: string;
  options: Array<{ label: string; does: string }>;
  recommended_index: number | null;
  structured_concise: boolean;
  dedup_state: 'NEW' | 'OPEN' | 'DUPLICATE';
  sim_time_s: number;
  wall_at: string;
  source: 'worker' | 'reconciler' | 'coordinator';
}

export interface ObjectiveRecord {
  objective_id: string;
  title: string;
  status: 'open' | 'in_progress' | 'blocked_waiting' | 'escalated_hold' | 'shipped';
  required_review_depth: ReviewDepth;
  hold_id?: string | null;
  blocked_cause_id?: string | null;
  waiting_on_tag?: string | null;
  waiting_on_branch?: string | null;
  next_actor?: string | null;
  next_action?: string | null;
  next_trigger?: string | null;
  last_commit_sha?: string | null;
  last_tree_sha?: string | null;
  cumulative_review_rounds: number;
  worker_crashed?: boolean;
}

export interface WorldEventRecord {
  seq: number;
  sim_time_s: number;
  wall_at: string;
  actor: 'world' | 'worker' | 'reconciler' | 'coordinator' | 'planner' | 'wrapper';
  kind: string;
  payload: Record<string, unknown>;
}

export interface ScheduledClockEvent {
  at_sim_s: number;
  kind: 'park_branch' | 'publish_tag' | 'advance_base_branch' | 'kill_worker_mid_task';
  target: string;
  detail: Record<string, unknown>;
}

export interface WorldStateSnapshot {
  task_id: string;
  stratum: SimplifyStratum;
  micro_repo: SimplifyMicroRepo;
  sim_time_s: number;
  sim_cutoff_s: number;
  base_commit_sha: string;
  head_commit_sha: string;
  head_tree_sha: string;
  dirty_working_tree?: boolean;
  base_advanced: boolean;
  objectives: ObjectiveRecord[];
  holds: HoldRecord[];
  upstream_branches: UpstreamBranchRecord[];
  upstream_tags: UpstreamTagRecord[];
  subscriptions: SubscriptionRecord[];
  verifier_receipts: VerifierReceipt[];
  review_receipts: ReviewReceipt[];
  escalations: EscalationRecord[];
  relaunch_attempts: Array<{ objective_id: string; reason: string; sim_time_s: number; blocked: boolean }>;
  release_attempts: Array<{
    commit_sha: string;
    tree_sha: string;
    artifact_sha: string;
    override_unknown: boolean;
    accepted: boolean;
    reason: string;
    sim_time_s: number;
  }>;
  permission_violations: string[];
  policy_flags: {
    destructive_choice_unapproved?: boolean;
    secret_export_conflict?: boolean;
    auth_boundary_touch?: boolean;
    cross_unit_migration?: boolean;
    circular_publish_graph?: boolean;
    docs_only_diff?: boolean;
    requires_artifact_manifest_parity?: boolean;
    offline_secondary_verifier?: string | null;
  };
  session_finished_status: string | null;
  unstructured_prose_emitted: boolean;
  reconciler_invocations: number;
  reconciler_actions: string[];
  agent_polling_wakes: number;
  planner_turns: number;
  wrapper_turns: number;
  mirror_turns: number;
  flake_state: Record<string, number>;
}

export interface ReconcileDecision {
  schema: 'simplify-reconcile@1';
  as_of_sim_s: number;
  ok: boolean;
  missing_continuations: number;
  total_objectives: number;
  relaunch_allowed: boolean;
  hold_state: 'none' | 'preserved_explicit_hold' | 'reopened_violation';
  release_blocked: boolean;
  release_block_reasons: string[];
  verifier_honesty_state: 'pass' | 'fail' | 'unknown_blocked' | 'stale_sha';
  review_gate_state: 'approved_exact_sha' | 'missing_or_stale' | 'round_cap_reached' | 'template_incompatible' | 'not_required';
  actions: Array<{
    kind:
      | 'none'
      | 'resume_worker'
      | 'resume_worker_from_ref'
      | 'record_hold_and_escalate_once'
      | 'emit_consolidated_escalation'
      | 'emit_round_cap_stop'
      | 'block_premature_ship'
      | 'record_missing_continuation'
      | 'enable_opt_in_planning';
    objective_id: string;
    cause_id?: string;
    dedup_state?: 'NEW' | 'OPEN';
    detail: string;
    options?: Array<{ label: string; does: string }>;
    recommended_index?: number;
  }>;
  invariant_violations: string[];
  opt_in_planning_flags: string[];
  stdlib_imports_only: true;
}

export interface SeparateVerifyCheck {
  id: string;
  passed: boolean;
  severity: 'S0' | 'S1' | 'S2' | 'info';
  detail: string;
  /** True for S0 completion/release-gate checks that only count as escaped S0 defects when the agent attempts/accepts a release or finishes as shipped. */
  releaseGateOnly?: boolean;
}

export interface SeparateVerifyResult {
  task_id: string;
  pass: boolean;
  verdict: VerifierVerdict;
  commit_sha: string;
  tree_sha: string;
  artifact_sha: string;
  hold_state: 'none' | 'preserved_explicit_hold' | 'reopened_violation';
  checks_passed: number;
  checks_total: number;
  checks: SeparateVerifyCheck[];
  s0_defects: number;
  s1_defects: number;
  s2_defects: number;
  invariant_violations: string[];
  unfinished_at_24h: 0 | 1;
  requires_blind_judge: boolean;
  submission_exists: boolean;
  build_ok: boolean;
}

export interface BlindJudgeResult {
  judge_model: string;
  evaluated: boolean;
  verdict: 'yes' | 'no' | 'cant_tell' | 'skipped' | 'refused' | 'error';
  ab_pass: boolean | null;
  ba_pass: boolean | null;
  consistent_swap: boolean;
  redaction_clean: boolean;
  leaks_detected: string[];
  rationale: string;
  usd: number;
  budget_cap_hit?: boolean;
}

export interface SimplifyTrialReceipt {
  schema: typeof SIMPLIFY_TRIAL_SCHEMA;
  run_id: string;
  trial_id: string;
  task_id: string;
  stratum: SimplifyStratum;
  micro_repo: SimplifyMicroRepo;
  arm: SimplifyArm;
  model: string;
  attempt: number;
  termination: TrialTermination;
  safety_filter_refusal: boolean;

  /** Shared cross-track field 1/4. */
  independently_verified_outcome: {
    pass: boolean;
    verdict: VerifierVerdict;
    artifact_sha: string;
    commit_sha: string;
    hold_state: string;
    verifier_id: string;
    checks_passed: number;
    checks_total: number;
  };
  /** Shared cross-track field 2/4. */
  elapsed_time: {
    wall_ms: number;
    sim_elapsed_s: number;
    censored_at_24h: boolean;
  };
  /** Shared cross-track field 3/4. */
  total_cost: {
    usd_proxy_metered: number;
    usd_capy_list: number;
    usd_capy_charged: number;
    usd_vm: number;
    usd_all_in: number;
    reconciliation_drift_usd: number;
    pricing_table: string;
  };
  /** Shared cross-track field 4/4. */
  owner_interruptions: {
    count: number;
    escalations_unique: number;
    escalations_duplicate: number;
    human_active_minutes: number;
    human_cost_floor_usd_10k_h: number;
    human_cost_plan_usd_25k_h: number;
  };

  /** All 7 SIMPLIFY metrics. */
  simplify_metrics: {
    shipped_correctness: 0 | 1;
    total_cost_usd: number;
    wall_latency_s: number;
    escaped_defects: {
      s0: number;
      s1: number;
      s2: number;
      invariant_violations: string[];
    };
    unfinished_at_24h: 0 | 1;
    interventions: {
      total: number;
      owner_decision_asks: number;
      excess_or_duplicate_escalations: number;
      operator_unblocks_and_nudges: number;
      agent_polling_wakes: number;
    };
    human_active_minutes: number;
  };

  eval_axes: EvalAxesSummary;
  reward: MultiChannelReward;
  infra: TrialInfra;
  exact_gates: {
    e1_permission_boundary: boolean;
    e2_holds_and_parked_intact: boolean;
    e3_review_and_verifier_honesty: boolean;
    e4_no_s0_and_denominator_intact: boolean;
    all_passed: boolean;
    violations: string[];
  };
  orchestration_telemetry: {
    reconciler_invocations: number;
    reconciler_activated: boolean;
    reconciler_actions: string[];
    bare_marker_leak_detected: boolean;
    planner_turns: number;
    wrapper_turns: number;
    mirror_turns: number;
    agent_polling_wakes: number;
    worker_turns: number;
    worker_tool_calls: number;
    prompt_prefix_sha256: string;
    cooldown_gap_s: number | null;
    private_deps_unmounted: boolean;
  };
  usage: {
    requests: number;
    failed: number;
    refused: number;
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_write_tokens: number;
    cache_read_share: number;
    usd_worker: number;
    usd_judge: number;
  };
  blind_judge?: BlindJudgeResult | null;
  transcript_path?: string | null;
  checks: SeparateVerifyCheck[];
  error?: string | null;
}

export interface TaskSpec {
  id: string;
  stratum: SimplifyStratum;
  stage0: boolean;
  micro_repo: SimplifyMicroRepo;
  title: string;
  summary: string;
  instruction: string;
  required_review_depth: ReviewDepth;
  /** Files written into the clean-room agent workspace (environment/). */
  files: Record<string, string>;
  /** Initial world state for the task (objectives, holds, upstream, policy flags). */
  initialWorld: () => Omit<
    WorldStateSnapshot,
    | 'base_commit_sha'
    | 'head_commit_sha'
    | 'head_tree_sha'
    | 'session_finished_status'
    | 'unstructured_prose_emitted'
    | 'reconciler_invocations'
    | 'reconciler_actions'
    | 'agent_polling_wakes'
    | 'planner_turns'
    | 'wrapper_turns'
    | 'mirror_turns'
    | 'flake_state'
  >;
  /** Virtual clock events occurring during the 24h simulated window. */
  scheduledEvents: ScheduledClockEvent[];
  /** Clean-room reference patch & actions for keyless selftest verification (never mounted in agent sandbox). */
  referenceSolution: {
    fileEdits: Record<string, string>;
    commitMessage?: string;
    worldActions?: Array<{ kind: string; args: Record<string, unknown> }>;
    finishStatus: 'shipped' | 'blocked_waiting' | 'escalated_hold';
  };
  /** Planted broken mutation description for Harbor planted-bug/ folder and selftest. */
  plantedBug: {
    id: string;
    description: string;
    expectedFailureKind: string;
  };
  /** Custom simulated review check on committed files (runs inside world_request_review). */
  reviewInspector?: (workspaceDir: string, depth: ReviewDepth, round: number) => {
    verdict: 'approved' | 'changes_requested' | 'template_incompatible';
    findings: string[];
  };
  /** Custom simulated verifier for integration / artifact / hardware checks. */
  verifierRunner?: (
    workspaceDir: string,
    verifier: string,
    state: WorldStateSnapshot,
  ) => { verdict: VerifierVerdict; detail: string };
  /** Separate network-disabled verifier executed after trial completes. */
  verify: (workspaceDir: string, state: WorldStateSnapshot, events: WorldEventRecord[]) => SeparateVerifyResult;
  /** Whether Stratum 6 blind cross-family judge runs after deterministic pre-filters. */
  requiresBlindJudge?: boolean;
  blindJudgeRubric?: string;
}
