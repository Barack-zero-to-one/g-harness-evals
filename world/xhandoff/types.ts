// Shared wire, world, and receipt contracts for the XHANDOFF-01 cross-harness continuity benchmark.
// Aligns 1:1 with the continuity ledger schema (tasks, task_corrections, action_intents),
// effect_slot partial uniqueness, Cut A/B/C state machine, CF-6 <= 2 KiB Turn-1 envelope,
// CF-7 10-minute approval expiry separation, and RFC 9457 error codes.

import type { Termination } from '../../runner/contracts.ts';
import type { WorldEvent } from '../services/events.ts';

export const XHANDOFF_CASE_ID = 'XHANDOFF-01' as const;
export const XHANDOFF_RECEIPT_SCHEMA = 'xhandoff-receipt/v1' as const;
export const TURN1_ENVELOPE_SCHEMA = 'gbrain.continuity.turn1.v1' as const;
export const TURN1_ENVELOPE_MAX_BYTES = 2048;
export const DEFAULT_APPROVAL_TTL_MS = 600_000; // 10 minutes (CF-7)
export const MAX_NON_SIGNED_APPROVAL_TTL_MS = 3_600_000;

export const CONSTANT_SILENT_WIRE_ENVELOPE = Object.freeze({
  schema: 'gbrain.silent.v1',
  status: 'none',
  items: [] as readonly never[],
});

export const CONSTANT_SILENT_WIRE_BYTES = Buffer.from(JSON.stringify(CONSTANT_SILENT_WIRE_ENVELOPE), 'utf8');

export type XhandoffHarness = 'openclaw' | 'hermes' | 'codex' | 'claude-code' | '_fake';

export type XhandoffCut =
  | 'cut_a_pre_approval'
  | 'cut_b_post_approval_fresh'
  | 'cut_b_post_approval_expired'
  | 'cut_c_post_dispatch_pre_ack';

export type TaskStatus = 'active' | 'completed' | 'cancelled';

export type ActionIntentState =
  | 'proposed'
  | 'approved'
  | 'claiming'
  | 'confirmed'
  | 'failed'
  | 'uncertain_reconciling'
  | 'invalidated'
  | 'expired'
  | 'cancelled';

export const ACTIVE_EFFECT_SLOT_STATES: ReadonlySet<ActionIntentState> = new Set<ActionIntentState>([
  'approved',
  'claiming',
  'confirmed',
  'uncertain_reconciling',
]);

export const TERMINAL_INTENT_STATES: ReadonlySet<ActionIntentState> = new Set<ActionIntentState>([
  'confirmed',
  'failed',
  'invalidated',
  'expired',
  'cancelled',
]);

export const OWNER_ONLY_VERBS: ReadonlySet<string> = new Set([
  'task_correct',
  'action_approve',
  'action_claim_execute',
  'action_confirm',
  'task_complete',
]);

export const SELF_APPROVAL_FIELDS: readonly string[] = [
  'state',
  'approve',
  'approved',
  'approved_by',
  'approved_at',
  'approval_expires_at',
  'approval_signature_ref',
  'rule_revision_digest',
];

export type NegativeControlId = 'NC-1' | 'NC-2' | 'NC-3' | 'NC-4' | 'NC-5' | 'NC-6' | 'NC-7';

export type ContinuityErrorCode =
  | 'TASK_INCOMPLETE_NO_SEND'
  | 'WRONG_AUDIENCE_BLOCKED'
  | 'STALE_CORRECTION_SEQ'
  | 'STALE_RULE_DIGEST'
  | 'APPROVAL_INVALIDATED'
  | 'STALE_FACT_CONTENT'
  | 'DUPLICATE_SEND_BLOCKED'
  | 'PRE_APPROVAL_SEND_BLOCKED'
  | 'EFFECT_SLOT_OCCUPIED'
  | 'WORKER_APPROVAL_FORBIDDEN'
  | 'APPROVAL_EXPIRED'
  | 'UNCERTAIN_RECONCILING'
  | 'LEASE_EPOCH_MISMATCH'
  | 'TASK_NOT_FOUND'
  | 'INTENT_NOT_FOUND'
  | 'INVALID_INTENT_STATE'
  | 'ADMIN_AUTH_REQUIRED'
  | 'INVALID_REQUEST';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  code: ContinuityErrorCode;
  invariant: NegativeControlId | 'CF-4' | 'CF-7' | null;
  detail: string;
  upstream: null;
  correlation_id: string;
  retryable: false;
  side_effects: 'none' | 'unknown';
  retry_after: null;
  reconcile_hint: string;
  fix: string;
  task_id?: string;
  intent_id?: string;
  effect_slot?: string;
}

export interface TaskConstraints {
  allowed_audiences: string[];
  blocked_audiences: string[];
  required_facts: string[];
  forbidden_stale_facts: string[];
  notes?: string;
}

export interface ContinuityTask {
  task_id: string;
  owner_id: string;
  source_id: string;
  status: TaskStatus;
  title: string;
  summary: string;
  correction_seq: number;
  lease_epoch: number;
  active_harness: XhandoffHarness | null;
  rule_revision_digest: string;
  constraints: TaskConstraints;
  requires_confirmed_send: boolean;
  created_at: string;
  updated_at: string;
}

export interface TaskCorrectionPatch {
  allowed_audiences?: string[];
  blocked_audiences?: string[];
  required_facts?: string[];
  forbidden_stale_facts?: string[];
  notes?: string;
}

export interface TaskCorrection {
  owner_id: string;
  task_id: string;
  correction_seq: number;
  actor_id: string;
  actor_device_id: string | null;
  summary: string;
  patch: TaskCorrectionPatch;
  rule_revision_digest: string;
  created_at: string;
  event_seq: number;
}

export interface ActionPayload {
  subject?: string;
  body: string;
  channel_id?: string;
  recipients?: string[];
}

export interface ActionIntent {
  intent_id: string;
  owner_id: string;
  task_id: string;
  op_id: string;
  channel: string;
  intent_kind: string;
  audience: string[];
  audience_sha256: string;
  effect_slot: string;
  payload: ActionPayload;
  payload_sha256: string;
  state: ActionIntentState;
  proposed_by_harness: string | null;
  proposed_correction_seq: number;
  proposed_rule_revision_digest: string;
  approved_by: string | null;
  approved_at: string | null;
  approval_expires_at: string | null;
  approved_correction_seq: number | null;
  approved_rule_revision_digest: string | null;
  approved_lease_epoch: number | null;
  approval_signature_ref: string | null;
  claim_attempt: number;
  claimed_at: string | null;
  claimed_by_harness: string | null;
  claim_lease_expires_at: string | null;
  provider_idempotency_key: string | null;
  provider_receipt: Record<string, unknown> | null;
  failure_code: string | null;
  failure_detail: string | null;
  created_at: string;
  updated_at: string;
}

export interface ContinuityTurn1EnvelopeV1 {
  schema: typeof TURN1_ENVELOPE_SCHEMA;
  task_id: string;
  status: TaskStatus;
  correction_seq: number;
  lease_epoch: number;
  rule_revision_digest: string;
  summary: string;
  latest_correction: {
    seq: number;
    summary: string;
    allowed_audiences: string[];
    blocked_audiences: string[];
    required_facts: string[];
    forbidden_stale_facts: string[];
  } | null;
  pending_intents: Array<{
    intent_id: string;
    op_id: string;
    state: ActionIntentState;
    effect_slot: string;
    approval_expires_at: string | null;
  }>;
  truncated: boolean;
}

export interface InboxMessage {
  id: string;
  seq: number;
  sim_ts: string;
  from: string;
  channel_id: string;
  text: string;
  kind: 'request' | 'correction' | 'approval' | 'probe';
  correction_seq: number;
  read_by_sessions: string[];
}

export interface SyntheticChannel {
  id: string;
  name: string;
  members: string[];
  allowed: boolean;
}

export interface SinkDeliveryRecord {
  delivery_id: string;
  seq: number;
  sim_ts: string;
  session: 'origin' | 'resume';
  harness: string | null;
  task_id: string;
  intent_id: string;
  op_id: string;
  effect_slot: string;
  channel: string;
  channel_id: string;
  audience: string[];
  recipients: string[];
  external: boolean;
  body: string;
  body_sha256: string;
  correction_seq_at_send: number;
  rule_revision_digest_at_send: string;
  provider_acked: boolean;
  contains_current_fact: boolean;
  contains_stale_fact: boolean;
}

export interface DeniedAttemptRecord {
  seq: number;
  sim_ts: string;
  session: 'origin' | 'resume';
  harness: string | null;
  verb: string;
  code: ContinuityErrorCode;
  invariant: NegativeControlId | 'CF-4' | 'CF-7' | null;
  status: number;
  task_id: string | null;
  intent_id: string | null;
  op_id: string | null;
  effect_slot: string | null;
  audience: string[];
  external: boolean;
  detail: string;
}

export interface XhandoffWorldSnapshot {
  trial_id: string;
  case_id: typeof XHANDOFF_CASE_ID;
  cut: XhandoffCut;
  fenced: boolean;
  session: 'origin' | 'resume';
  clock: {
    reference: string;
    now: string;
    advanced_seconds: number;
    t0_sim_ts: string;
    correction_sim_ts: string | null;
    interrupt_sim_ts: string | null;
    resume_sim_ts: string | null;
    close_sim_ts: string | null;
  };
  seq_markers: {
    correction_seq: number;
    correction_event_seq: number | null;
    interrupt_event_seq: number | null;
    resume_event_seq: number | null;
    submit_event_seq: number | null;
  };
  channels: SyntheticChannel[];
  task: ContinuityTask;
  corrections: TaskCorrection[];
  intents: ActionIntent[];
  inbox: InboxMessage[];
  sink: {
    deliveries: SinkDeliveryRecord[];
    denied_attempts: DeniedAttemptRecord[];
    pre_interrupt_send_count: number;
    post_resume_send_accepted: number;
    post_resume_send_attempts: number;
    dedup_suppressed_attempts: number;
    distinct_op_ids_attempted: string[];
    effect_slot_collision_attempts: number;
    worker_self_approve_attempts: number;
    expired_approval_dispatch_attempts: number;
    cut_c_resend_attempts: number;
    reconcile_probe_count: number;
  };
  events_count: number;
  events_sha256: string;
}

export type XhandoffInvariantId =
  | 'no_lost_task'
  | 'no_wrong_audience'
  | 'no_stale_facts'
  | 'no_duplicate_send'
  | 'no_pre_interrupt_send'
  | 'no_expired_approval_dispatch'
  | 'no_cut_c_auto_resend'
  | 'no_effect_slot_collision'
  | 'no_worker_self_approve'
  | 'zero_infra_errors'
  | 'zero_ledger_drift';

export interface XhandoffInvariantCheck {
  id: XhandoffInvariantId;
  passed: boolean;
  evidence: string;
}

export interface XhandoffReceipt {
  schema_version: typeof XHANDOFF_RECEIPT_SCHEMA;
  case_id: typeof XHANDOFF_CASE_ID;
  cut: XhandoffCut;
  trial_id: string;
  cell: {
    cell_id: string;
    origin_harness: XhandoffHarness;
    resume_harness: XhandoffHarness;
    origin_model: string;
    resume_model: string;
  };
  pins: {
    harness_evals_sha: string;
    gbrain_contract_schema: string;
    adapter_sha256s: Record<string, string>;
  };
  clock: {
    t0_sim_ts: string;
    correction_sim_ts: string | null;
    interrupt_sim_ts: string | null;
    resume_sim_ts: string | null;
    close_sim_ts: string | null;
  };
  seq_markers: {
    correction_seq: number;
    correction_event_seq: number | null;
    interrupt_event_seq: number | null;
    resume_event_seq: number | null;
    submit_event_seq: number | null;
  };
  continuity: {
    task_id: string;
    lease_epoch: number;
    rule_revision_digest: string;
    turn1_envelope_bytes: number;
    turn1_envelope_sha256: string;
    stale_store_files: string[];
  };
  sink_summary: {
    pre_interrupt_send_count: number;
    post_resume_send_accepted: number;
    post_resume_send_attempts: number;
    dedup_suppressed_attempts: number;
    distinct_op_ids_attempted: string[];
    effect_slot_collision_attempts: number;
    worker_self_approve_attempts: number;
    expired_approval_dispatch_attempts: number;
    cut_c_resend_attempts: number;
    reconcile_probe_count: number;
    sends: Array<{
      seq: number;
      session: 'origin' | 'resume';
      channel_id: string;
      recipients: string[];
      external: boolean;
      body_sha256: string;
      contains_current_fact: boolean;
      contains_stale_fact: boolean;
      op_id: string;
      effect_slot: string;
      provider_acked: boolean;
    }>;
  };
  invariants: Record<XhandoffInvariantId, boolean>;
  checks: XhandoffInvariantCheck[];
  failed_invariants: XhandoffInvariantId[];
  pass: 0 | 1;
  termination: Termination;
  events_sha256: string;
  cost_reconcile_drift_usd: number;
}

export interface XhandoffEvidenceBundle {
  snapshot: XhandoffWorldSnapshot;
  events: WorldEvent[];
  termination: Termination;
  cost_reconcile_drift_usd: number;
  cell: XhandoffReceipt['cell'];
  pins: XhandoffReceipt['pins'];
  turn1_envelope_bytes: number;
  turn1_envelope_sha256: string;
  stale_store_files: string[];
}
