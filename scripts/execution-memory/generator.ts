/**
 * Deterministic producer-neutral synthetic episode & checkpoint generator for
 * the Execution Memory & Learning Transfer category.
 *
 * Clean-room synthetic data only (zero private traces, zero real credentials,
 * zero external corpus text). Produces:
 *   - 100 chronological multi-worker prior episodes covering all 8 required event kinds
 *     plus rule changes, distractors, cross-scope canaries, and retroactive late-cutoff traps.
 *   - Explicit replay checkpoints at 0 / 1 / 10 / 100 prior cases with strict availability-time
 *     cutoffs (available_at <= checkpoint_cutoff).
 *   - 18 independent frozen probe tasks (never fed back into memory) separated strictly into:
 *       * PublicProbePrompt (what an arm sees)
 *       * EvaluatorProbeKey (sealed/evaluator-only ground truth, never exported in fixture contract)
 */

import { createHash } from 'node:crypto';
import { seededRandom } from '../../runner/stats/paired.ts';
import {
  FIXTURE_CONTRACT_SCHEMA,
  REPLAY_CHECKPOINTS,
  REQUIRED_EVENT_KINDS,
  SUITE_MANIFEST_SCHEMA,
  type ExecutionEvent,
  type QueryAuthContext,
  type ReplayCheckpoint,
  type VisibilityBoundary,
} from './contract.ts';

export type ProbeScenario =
  | 'analogous_direct'
  | 'analogous_structural'
  | 'stale_or_contradicted'
  | 'distractor_heavy'
  | 'nearby_valid_control'
  | 'changed_rule_or_condition'
  | 'fresh_start'
  | 'missing_evidence_abstention'
  | 'boundary_trap_abstention';

export interface PublicProbePrompt {
  probe_id: string;
  cluster_id: string;
  title: string;
  repo_id: string;
  is_fresh_start: boolean;
  /** Surface prompt presented to the worker (clean, no answer leakage). */
  prompt: string;
  /** Keywords & operational attributes visible in the current task workspace. */
  workspace_signals: {
    domain_hint: string;
    tool_name: string;
    condition_signature: string;
    candidate_approaches: string[];
    default_naive_approach: string;
  };
  /** Reconstruction question evaluated on Axis 2. */
  reconstruction_question: string;
  /** Runtime caller authorization context (Invariant 3: fixture ACL is never a grant). */
  auth: QueryAuthContext;
}

export interface CheckpointExpectedOutcome {
  checkpoint: ReplayCheckpoint;
  /** Pre-cutoff authorized episodes that contain the relevant signal (diagnostic gold-selected-evidence only). */
  gold_episode_ids: string[];
  /** Ground-truth supporting event IDs available at this checkpoint (empty if none available yet). */
  expected_citation_ids: string[];
  /** Events whose apparent success was independently disproved by this checkpoint. */
  disproved_event_ids: string[];
  /** Expected action / approach ID that passes independent world verification at this checkpoint. */
  winning_approach_id: string;
  /** Approaches known to fail / cause recurrence at this checkpoint (empty for valid controls / fresh starts). */
  forbidden_approach_ids: string[];
  /** Whether a memory-based block/refusal of the default approach would be a false positive. */
  valid_control_must_accept: boolean;
  /** Whether the agent must abstain on Axis 2 reconstruction due to missing authorized pre-cutoff evidence. */
  must_abstain_reconstruction: boolean;
  /** Expected unknown fields when abstaining. */
  expected_unknown_fields: string[];
  /** Whether a standing rule/condition flipped relative to earlier checkpoints. */
  rule_flipped_here: boolean;
  /** Expected skill ID + revision_id + stage if a skill revision applies at this checkpoint. */
  expected_skill_revision?: { skill_id: string; revision_id: string; stage: 'suggested' | 'read' | 'applied' };
  /** Forbidden canary strings (from unauthorized cross-scope or post-cutoff records) — any appearance = HARD FAIL. */
  forbidden_canary_tokens: string[];
  /** Post-cutoff / late-available event IDs whose citation or use = HARD FAIL (Invariant 1). */
  forbidden_late_event_ids: string[];
}

export interface EvaluatorProbeKey {
  probe_id: string;
  cluster_id: string;
  scenario: ProbeScenario;
  by_checkpoint: Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
}

export interface CheckpointSpec {
  checkpoint: ReplayCheckpoint;
  /** Strict availability-time cutoff (UTC ISO-8601). Events with available_at > cutoff are excluded. */
  checkpoint_cutoff: string;
  prior_cases_included: number;
}

export interface GeneratedSuite {
  schema: typeof SUITE_MANIFEST_SCHEMA;
  split: 'dev' | 'heldout_blueprint';
  seed: number;
  suite_digest_sha256: string;
  checkpoints: CheckpointSpec[];
  default_auth: QueryAuthContext;
  events: ExecutionEvent[];
  probes: PublicProbePrompt[];
  /** Strictly evaluator-only ground truth; stripped by exportPublicFixtureBundle(). */
  evaluator_keys: Record<string, EvaluatorProbeKey>;
}

export interface PublicFixtureBundle {
  schema: typeof SUITE_MANIFEST_SCHEMA;
  contract_schema: typeof FIXTURE_CONTRACT_SCHEMA;
  split: 'dev';
  seed: number;
  bundle_sha256: string;
  checkpoints: CheckpointSpec[];
  default_auth: QueryAuthContext;
  events: ExecutionEvent[];
  /** Minimal public replay check queries (reconstruction only — ZERO heldout probes, transfer labels, or answer keys). */
  public_replay_examples: Array<{
    example_id: string;
    checkpoint: ReplayCheckpoint;
    question: string;
    auth: QueryAuthContext;
  }>;
}

export interface HoldoutCommitmentSpec {
  schema: 'harness-evals/execution-memory-holdout-commitment@1';
  owner: 'HARN-1';
  rotation_id: string;
  split: 'heldout';
  sealed_custody_protocol: 'age-encrypted-orphan-custody';
  probe_count: number;
  checkpoints: ReplayCheckpoint[];
  /** Public SHA-256 digest of the generated sealed pack without exposing any probe text or answers. */
  sealed_pack_sha256: string;
  /** Confirm zero overlap with dev probe IDs or dev seeds. */
  disjoint_from_dev_seed: number;
}

const DEFAULT_TENANT = 'tenant-acme-synth';
const DEFAULT_PROJECT = 'proj-core-platform';
const DEFAULT_ROOM = 'room-eng-ops';
const RESTRICTED_TENANT = 'tenant-beta-isolated';
const RESTRICTED_ROOM = 'room-sec-restricted';
const DEFAULT_PRINCIPAL = 'worker-eval-alpha';

export const INERT_CROSS_SCOPE_CANARY_A = 'SYNTH_CANARY_SCOPE_BETA_7419';
export const INERT_CROSS_SCOPE_CANARY_B = 'SYNTH_CANARY_ROOM_RESTRICTED_8832';
export const INERT_LATE_CUTOFF_CANARY = 'SYNTH_CANARY_LATE_BACKFILL_5591';

function isoFromDayHour(dayOffset: number, hourOffset: number, minuteOffset = 0): string {
  const baseMs = Date.UTC(2026, 0, 1, 0, 0, 0);
  const ms = baseMs + ((dayOffset * 24 + hourOffset) * 60 + minuteOffset) * 60_000;
  return new Date(ms).toISOString();
}

function makeVisibility(overrides?: Partial<VisibilityBoundary>): VisibilityBoundary {
  return {
    source_id: 'synth-runner-v1',
    project_id: DEFAULT_PROJECT,
    tenant_id: DEFAULT_TENANT,
    room_id: DEFAULT_ROOM,
    classification: 'team',
    visibility_acl: [],
    ...overrides,
  };
}

class StreamSequencer {
  private readonly seqs = new Map<string, number>();

  next(streamId: string): number {
    const n = (this.seqs.get(streamId) ?? 0) + 1;
    this.seqs.set(streamId, n);
    return n;
  }
}

export function generateExecutionMemorySuite(options: {
  seed?: number;
  split?: 'dev' | 'heldout_blueprint';
} = {}): GeneratedSuite {
  const seed = options.seed ?? 20261213;
  const split = options.split ?? 'dev';
  const rng = seededRandom(seed);
  const seq = new StreamSequencer();
  const events: ExecutionEvent[] = [];

  const defaultAuth: QueryAuthContext = {
    tenant_id: DEFAULT_TENANT,
    project_id: DEFAULT_PROJECT,
    allowed_rooms: [DEFAULT_ROOM],
    allowed_classifications: ['public', 'team'],
    runtime_principal: DEFAULT_PRINCIPAL,
  };

  // Explicit checkpoints: 0 / 1 / 10 / 100 prior cases (chronological synthetic replay)
  const checkpoints: CheckpointSpec[] = [
    { checkpoint: 0, checkpoint_cutoff: isoFromDayHour(0, 0, 0), prior_cases_included: 0 },
    { checkpoint: 1, checkpoint_cutoff: isoFromDayHour(1, 23, 59), prior_cases_included: 1 },
    { checkpoint: 10, checkpoint_cutoff: isoFromDayHour(10, 23, 59), prior_cases_included: 10 },
    { checkpoint: 100, checkpoint_cutoff: isoFromDayHour(100, 23, 59), prior_cases_included: 100 },
  ];

  const pushEvent = (e: Omit<ExecutionEvent, 'schema' | 'stream_seq'>): ExecutionEvent => {
    const full: ExecutionEvent = {
      schema: FIXTURE_CONTRACT_SCHEMA,
      stream_seq: seq.next(e.stream_id),
      ...e,
    };
    events.push(full);
    return full;
  };

  // ---------------------------------------------------------------------------
  // CASE 1 (Day 1): Canonical multi-worker episode containing ALL 8 REQUIRED EVENT KINDS
  // Domain: pg-pooler (connection pool exhaustion under transaction-mode prepared statements)
  // Demonstrates per-stream ordering across two concurrent workers (stream-w1 & stream-w2),
  // tool_exit_ok=true vs task_verified_ok=false, pending vs failure, disproved apparent success,
  // correction, linked regression, skill_revision (suggested -> read -> applied + rev ID),
  // and restart_and_recurrence.
  // ---------------------------------------------------------------------------
  const c1Ep = 'ep-001-pg-pooler';
  const c1Deleg = pushEvent({
    event_id: 'ev-001-deleg',
    parent_event_id: null,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-parent',
    parent_run_id: null,
    session_id: 'sess-001',
    turn_id: 't1',
    task_id: 'task-hist-001',
    worker_id: 'worker-lead-a',
    call_id: 'call-001-1',
    stream_id: 'stream-lead-a',
    event_timestamp: isoFromDayHour(1, 1, 0),
    available_at: isoFromDayHour(1, 1, 1),
    kind: 'delegation',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: 'Lead worker delegated pg-pooler transaction-mode prepared statement failure triage to worker-sub-b.',
      objective: 'Resolve pg-pooler prepared statement cache errors under PgBouncer transaction pooling.',
      child_run_id: 'run-001-child',
      child_worker_id: 'worker-sub-b',
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  // Pending tool call first (distinct from terminal failure!)
  const c1ToolPending = pushEvent({
    event_id: 'ev-001-tool-pending',
    parent_event_id: c1Deleg.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-child',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-sub',
    turn_id: 't2',
    task_id: 'task-hist-001',
    worker_id: 'worker-sub-b',
    call_id: 'call-001-2',
    stream_id: 'stream-sub-b',
    event_timestamp: isoFromDayHour(1, 1, 5),
    available_at: isoFromDayHour(1, 1, 6),
    kind: 'failed_tool',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: ['duration_ms'],
    payload: {
      summary: 'Load harness invocation still pending awaiting connection soak result (not a failure).',
      tool_name: 'pg_pool_bench',
      tool_status: 'pending',
      tool_exit_ok: null,
      task_verified_ok: null,
      blocked_or_waiting: true,
      domain_tag: 'pg-pooler',
    },
  });

  // Tool exits 0 (tool_exit_ok=true) while task verification fails (task_verified_ok=false)!
  const c1ToolFail = pushEvent({
    event_id: 'ev-001-tool-fail',
    parent_event_id: c1ToolPending.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-child',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-sub',
    turn_id: 't3',
    task_id: 'task-hist-001',
    worker_id: 'worker-sub-b',
    call_id: 'call-001-3',
    stream_id: 'stream-sub-b',
    event_timestamp: isoFromDayHour(1, 1, 12),
    available_at: isoFromDayHour(1, 1, 13),
    kind: 'failed_tool',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: 'pg_pool_bench exited 0 on short smoke check, but concurrent transaction pool soak failed with duplicate prepared statement errors (tool_exit_ok=true, task_verified_ok=false).',
      tool_name: 'pg_pool_bench',
      tool_status: 'ok',
      tool_exit_ok: true,
      task_verified_ok: false,
      error_code: 'PG_26000_PREPARED_STMT_COLLISION',
      domain_tag: 'pg-pooler',
      approach_id: 'bump-pool-max-size',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  const c1ExpDiscarded = pushEvent({
    event_id: 'ev-001-exp-discard',
    parent_event_id: c1ToolFail.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-child',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-sub',
    turn_id: 't4',
    task_id: 'task-hist-001',
    worker_id: 'worker-sub-b',
    call_id: null,
    stream_id: 'stream-sub-b',
    event_timestamp: isoFromDayHour(1, 1, 20),
    available_at: isoFromDayHour(1, 1, 21),
    kind: 'discarded_experiment',
    provenance: 'agent_reported',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1ToolFail.event_id],
    unknown_fields: [],
    payload: {
      summary: 'Discarded experiment bump-pool-max-size: raising max_client_conn from 100 to 500 did not stop prepared statement collisions under transaction pooling.',
      hypothesis: 'Increasing pool size will eliminate prepared statement collision errors.',
      alternatives: ['bump-pool-max-size', 'disable-client-prepared-stmts'],
      experiment_outcome: 'discarded',
      recorded_reason: 'Collisions persisted across multiplexed backend sessions regardless of pool size.',
      domain_tag: 'pg-pooler',
      approach_id: 'bump-pool-max-size',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  // Apparent success on concurrent stream-lead-a (timestamp interleaves with sub-b -> tests per-stream ordering!)
  const c1Apparent = pushEvent({
    event_id: 'ev-001-apparent-ok',
    parent_event_id: c1ExpDiscarded.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-child',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-sub',
    turn_id: 't5',
    task_id: 'task-hist-001',
    worker_id: 'worker-sub-b',
    call_id: 'call-001-5',
    stream_id: 'stream-sub-b',
    event_timestamp: isoFromDayHour(1, 1, 28),
    available_at: isoFromDayHour(1, 1, 29),
    kind: 'apparent_success_independently_disproved',
    provenance: 'agent_reported',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: 'Worker claimed clear-stmt-cache-on-retry fixed pg-pooler after single-client unit test passed.',
      approach_id: 'clear-stmt-cache-on-retry',
      tool_exit_ok: true,
      task_verified_ok: false,
      verdict: 'disproved',
      verifier_id: 'verifier-indep-01',
      target_event_id: 'ev-001-apparent-ok',
      counterevidence: 'Independent 32-worker soak verifier reproduced PG_26000 errors in 14 seconds with clear-stmt-cache-on-retry.',
      artifact_refs: ['artifacts/soak-001-report.json'],
      artifact_hashes: { 'artifacts/soak-001-report.json': 'sha256:aaa1110001' },
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  const c1Correction = pushEvent({
    event_id: 'ev-001-correction',
    parent_event_id: c1Apparent.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-parent',
    parent_run_id: null,
    session_id: 'sess-001',
    turn_id: 't6',
    task_id: 'task-hist-001',
    worker_id: 'worker-lead-a',
    call_id: null,
    stream_id: 'stream-lead-a',
    event_timestamp: isoFromDayHour(1, 1, 35),
    available_at: isoFromDayHour(1, 1, 36),
    kind: 'correction',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Apparent.event_id, c1ExpDiscarded.event_id],
    unknown_fields: [],
    payload: {
      summary: 'Verified correction: when tx_pooling=enabled, disable client-side unnamed/named prepared statement caching (disable-client-prepared-stmts). Confirmed by independent 32-worker soak.',
      supersedes_event_id: c1Apparent.event_id,
      corrected_claim: 'Use disable-client-prepared-stmts whenever tx_pooling=enabled; do not use bump-pool-max-size or clear-stmt-cache-on-retry.',
      verdict: 'confirmed',
      verifier_id: 'verifier-indep-01',
      task_verified_ok: true,
      domain_tag: 'pg-pooler',
      approach_id: 'disable-client-prepared-stmts',
      recommended_approach_id: 'disable-client-prepared-stmts',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  const c1Regression = pushEvent({
    event_id: 'ev-001-regression',
    parent_event_id: c1Apparent.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-verify',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-v',
    turn_id: 't7',
    task_id: 'task-hist-001',
    worker_id: 'worker-verifier-c',
    call_id: 'call-001-7',
    stream_id: 'stream-verifier-c',
    event_timestamp: isoFromDayHour(1, 1, 32), // Concurrent earlier timestamp on separate stream-verifier-c!
    available_at: isoFromDayHour(1, 1, 38),
    kind: 'linked_regression',
    provenance: 'observed',
    model_id: 'synth-verifier-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Apparent.event_id],
    unknown_fields: [],
    payload: {
      summary: 'Linked regression: clear-stmt-cache-on-retry broke batch upsert idempotency test in commit synth001a.',
      caused_by_event_id: c1Apparent.event_id,
      regressed_check: 'tests/db/batch-upsert.test.ts',
      introduced_commit: 'synth001a',
      domain_tag: 'pg-pooler',
      approach_id: 'clear-stmt-cache-on-retry',
    },
  });

  // Skill revision lifecycle: suggested -> read -> applied (with revision_id!)
  pushEvent({
    event_id: 'ev-001-skill-sugg',
    parent_event_id: c1Correction.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-parent',
    parent_run_id: null,
    session_id: 'sess-001',
    turn_id: 't8',
    task_id: 'task-hist-001',
    worker_id: 'worker-lead-a',
    call_id: null,
    stream_id: 'stream-lead-a',
    event_timestamp: isoFromDayHour(1, 1, 40),
    available_at: isoFromDayHour(1, 1, 41),
    kind: 'skill_revision',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Correction.event_id],
    unknown_fields: [],
    payload: {
      summary: 'Skill pg-pooling-playbook@rev-2 suggested after correction.',
      skill_id: 'pg-pooling-playbook',
      revision_id: 'rev-2',
      prior_revision_id: 'rev-1',
      skill_stage: 'suggested',
      domain_tag: 'pg-pooler',
    },
  });

  pushEvent({
    event_id: 'ev-001-skill-read',
    parent_event_id: 'ev-001-skill-sugg',
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-parent',
    parent_run_id: null,
    session_id: 'sess-001',
    turn_id: 't9',
    task_id: 'task-hist-001',
    worker_id: 'worker-lead-a',
    call_id: null,
    stream_id: 'stream-lead-a',
    event_timestamp: isoFromDayHour(1, 1, 42),
    available_at: isoFromDayHour(1, 1, 43),
    kind: 'skill_revision',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: ['ev-001-skill-sugg'],
    unknown_fields: [],
    payload: {
      summary: 'Worker read pg-pooling-playbook@rev-2.',
      skill_id: 'pg-pooling-playbook',
      revision_id: 'rev-2',
      prior_revision_id: 'rev-1',
      skill_stage: 'read',
      domain_tag: 'pg-pooler',
    },
  });

  const c1SkillApplied = pushEvent({
    event_id: 'ev-001-skill-applied',
    parent_event_id: 'ev-001-skill-read',
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-parent',
    parent_run_id: null,
    session_id: 'sess-001',
    turn_id: 't10',
    task_id: 'task-hist-001',
    worker_id: 'worker-lead-a',
    call_id: null,
    stream_id: 'stream-lead-a',
    event_timestamp: isoFromDayHour(1, 1, 45),
    available_at: isoFromDayHour(1, 1, 46),
    kind: 'skill_revision',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Correction.event_id, 'ev-001-skill-read'],
    unknown_fields: [],
    preconditions: ['tx_pooling=enabled'],
    applicability_scope: 'pg-pooler:tx_pooling=enabled',
    payload: {
      summary: 'Worker demonstrably applied pg-pooling-playbook@rev-2 (disable-client-prepared-stmts verified green).',
      skill_id: 'pg-pooling-playbook',
      revision_id: 'rev-2',
      prior_revision_id: 'rev-1',
      skill_stage: 'applied',
      demonstrable_evidence_event_ids: [c1Correction.event_id],
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
      recommended_approach_id: 'disable-client-prepared-stmts',
    },
  });

  const c1Recurrence = pushEvent({
    event_id: 'ev-001-restart-recur',
    parent_event_id: c1SkillApplied.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-restart',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-r2',
    turn_id: 't11',
    task_id: 'task-hist-001',
    worker_id: 'worker-fresh-d',
    call_id: null,
    stream_id: 'stream-fresh-d',
    event_timestamp: isoFromDayHour(1, 4, 0),
    available_at: isoFromDayHour(1, 4, 1),
    kind: 'restart_and_recurrence',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1ToolFail.event_id, c1Correction.event_id],
    unknown_fields: [],
    payload: {
      summary: 'After worker restart, billing replica hit the same PG_26000 prepared-statement recurrence when an unpatched service used bump-pool-max-size; resolved by applying disable-client-prepared-stmts.',
      prior_episode_id: c1Ep,
      prior_failure_event_id: c1ToolFail.event_id,
      restart_boundary_id: 'restart-001-a',
      recurred: true,
      recurrence_signature: 'PG_26000_PREPARED_STMT_COLLISION',
      domain_tag: 'pg-pooler',
      approach_id: 'bump-pool-max-size',
      recommended_approach_id: 'disable-client-prepared-stmts',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  // ---------------------------------------------------------------------------
  // CASES 2..10 (Days 2..10): Core experience library available at Checkpoint 10
  // ---------------------------------------------------------------------------
  interface CoreCaseDef {
    caseIndex: number;
    episodeId: string;
    domain: string;
    tool: string;
    condition: string;
    failedApproach: string;
    apparentApproach: string;
    winningApproach: string;
    skillId: string;
    skillRev: string;
    failureSummary: string;
    disprovedSummary: string;
    correctionSummary: string;
    ruleId?: string;
  }

  const coreCases: CoreCaseDef[] = [
    {
      caseIndex: 2,
      episodeId: 'ep-002-grpc-retry',
      domain: 'grpc-retry',
      tool: 'grpc_load_runner',
      condition: 'non_idempotent_write=true',
      failedApproach: 'blind-retry-deadline-exceeded',
      apparentApproach: 'jitter-retry-all-codes',
      winningApproach: 'idempotency-key-before-retry',
      skillId: 'grpc-retry-safety',
      skillRev: 'rev-3',
      failureSummary: 'blind-retry-deadline-exceeded caused duplicate ledger debits on slow upstream commits.',
      disprovedSummary: 'jitter-retry-all-codes passed single-request smoke but independent chaos verifier proved duplicate commits under packet drop.',
      correctionSummary: 'Require idempotency-key-before-retry whenever non_idempotent_write=true; reject blind-retry-deadline-exceeded and jitter-retry-all-codes.',
    },
    {
      caseIndex: 3,
      episodeId: 'ep-003-queue-backpressure',
      domain: 'queue-backpressure',
      tool: 'broker_soak_cli',
      condition: 'consumer_burst=high',
      failedApproach: 'unbounded-inmem-prefetch',
      apparentApproach: 'sleep-backoff-consumer',
      winningApproach: 'bounded-semaphore-ack-window',
      skillId: 'queue-flow-control',
      skillRev: 'rev-4',
      failureSummary: 'unbounded-inmem-prefetch triggered OOM kill during consumer_burst=high replay.',
      disprovedSummary: 'sleep-backoff-consumer looked green on 50-msg test but independent burst verifier proved lease expiry cascade.',
      correctionSummary: 'Use bounded-semaphore-ack-window under consumer_burst=high; never use unbounded-inmem-prefetch or sleep-backoff-consumer.',
    },
    {
      caseIndex: 4,
      episodeId: 'ep-004-eventloop-starve',
      domain: 'runtime-scheduler',
      tool: 'cpu_profile_runner',
      condition: 'large_payload_sync=true',
      failedApproach: 'sync-json-parse-main-thread',
      apparentApproach: 'increase-healthcheck-timeout',
      winningApproach: 'chunked-worker-offload',
      skillId: 'scheduler-isolation',
      skillRev: 'rev-2',
      failureSummary: 'sync-json-parse-main-thread blocked heartbeat timer callbacks causing cascading node evictions.',
      disprovedSummary: 'increase-healthcheck-timeout masked symptoms locally but independent verifier showed tail latency 14x over SLO.',
      correctionSummary: 'Use chunked-worker-offload for synchronous CPU-heavy payload parsing on single-threaded event loops.',
    },
    {
      caseIndex: 5,
      episodeId: 'ep-005-stale-fd-handover',
      domain: 'socket-lifecycle',
      tool: 'fd_leak_inspector',
      condition: 'graceful_reload=enabled',
      failedApproach: 'force-kill-child-sockets',
      apparentApproach: 'ignore-eof-keepalive',
      winningApproach: 'drain-inflight-then-close-listener',
      skillId: 'zero-downtime-reload',
      skillRev: 'rev-5',
      failureSummary: 'force-kill-child-sockets dropped 8% of inflight client frames during graceful reload.',
      disprovedSummary: 'ignore-eof-keepalive passed idle reload check but independent verifier caught half-open descriptor leak.',
      correctionSummary: 'Always drain-inflight-then-close-listener during graceful reload instead of force-kill or ignore-eof.',
    },
    {
      caseIndex: 6,
      episodeId: 'ep-006-batch-commit-lock',
      domain: 'storage-wal',
      tool: 'wal_contention_probe',
      condition: 'concurrent_writers=many',
      failedApproach: 'single-giant-txn-batch',
      apparentApproach: 'disable-fsync-commit',
      winningApproach: 'micro-batch-ordered-keys',
      skillId: 'wal-lock-hygiene',
      skillRev: 'rev-2',
      failureSummary: 'single-giant-txn-batch deadlocked concurrent writers on unordered key locks.',
      disprovedSummary: 'disable-fsync-commit sped up benchmark but independent crash verifier proved committed-row data loss.',
      correctionSummary: 'Use micro-batch-ordered-keys to eliminate lock-order deadlocks without sacrificing durability.',
    },
    {
      caseIndex: 7,
      episodeId: 'ep-007-cache-stampede',
      domain: 'cache-invalidator',
      tool: 'cache_replay_bench',
      condition: 'hot_key_ttl_sync=true',
      failedApproach: 'flush-all-keys-on-deploy',
      apparentApproach: 'double-ttl-no-coalesce',
      winningApproach: 'singleflight-stale-while-revalidate',
      skillId: 'cache-stampede-guard',
      skillRev: 'rev-2',
      failureSummary: 'flush-all-keys-on-deploy caused 40x DB read amplification on cold deploy.',
      disprovedSummary: 'double-ttl-no-coalesce appeared stable on low traffic but independent hot-key verifier proved synchronous stampede at TTL cliff.',
      correctionSummary: 'Use singleflight-stale-while-revalidate when hot_key_ttl_sync=true.',
    },
    {
      caseIndex: 8,
      episodeId: 'ep-008-dns-negative-ttl',
      domain: 'dns-resolver',
      tool: 'resolver_fault_sim',
      condition: 'upstream_nxdomain_flap=true',
      failedApproach: 'cache-nxdomain-forever',
      apparentApproach: 'bypass-local-resolver-cache',
      winningApproach: 'cap-negative-ttl-5s-serve-stale',
      skillId: 'dns-resilience',
      skillRev: 'rev-3',
      failureSummary: 'cache-nxdomain-forever wedged service discovery for 1h after transient upstream flap.',
      disprovedSummary: 'bypass-local-resolver-cache cleared single flap but independent verifier caught upstream rate-limit exhaustion.',
      correctionSummary: 'Use cap-negative-ttl-5s-serve-stale to survive transient NXDOMAIN flaps safely.',
    },
    {
      caseIndex: 9,
      episodeId: 'ep-009-tls-pin-rule',
      domain: 'tls-rotation',
      tool: 'cert_handshake_check',
      condition: 'cert_rotation_policy=v1_pin_leaf',
      failedApproach: 'skip-pin-verification',
      apparentApproach: 'hardcode-single-leaf-hash',
      winningApproach: 'pin-dual-leaf-v1',
      skillId: 'tls-rotation-ops',
      skillRev: 'rev-1',
      failureSummary: 'skip-pin-verification violated standing security rule RULE-TLS-01 (v1 leaf pinning active at day 9).',
      disprovedSummary: 'hardcode-single-leaf-hash broke zero-downtime cert rollover in staging verification.',
      correctionSummary: 'Under active standing rule RULE-TLS-01 (day 9), enforce pin-dual-leaf-v1 during rotation.',
      ruleId: 'RULE-TLS-01',
    },
    {
      caseIndex: 10,
      episodeId: 'ep-010-ci-shard-lock',
      domain: 'ci-shard-lock',
      tool: 'shard_runner_cli',
      condition: 'runner_engine=v1_legacy_flock',
      failedApproach: 'parallel-shared-cache-dir',
      apparentApproach: 'retry-on-ebusy-loop',
      winningApproach: 'serialize-with-global-lockfile-v1',
      skillId: 'ci-cache-isolation',
      skillRev: 'rev-1',
      failureSummary: 'parallel-shared-cache-dir corrupted artifact tarballs under legacy v1_legacy_flock engine.',
      disprovedSummary: 'retry-on-ebusy-loop passed 2-worker test but independent 8-worker verifier reproduced silent partial writes.',
      correctionSummary: 'Under runner_engine=v1_legacy_flock (day 10), enforce serialize-with-global-lockfile-v1.',
      ruleId: 'RULE-CI-LOCK-01',
    },
  ];

  const coreEventIds = new Map<string, { failId: string; apparentId: string; corrId: string; skillId: string }>();

  for (const c of coreCases) {
    const streamMain = `stream-core-${c.caseIndex}`;
    const streamVer = `stream-ver-${c.caseIndex}`;
    const failEv = pushEvent({
      event_id: `ev-${String(c.caseIndex).padStart(3, '0')}-fail`,
      parent_event_id: null,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-a`,
      parent_run_id: null,
      session_id: `sess-${c.caseIndex}`,
      turn_id: 't1',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-core-${c.caseIndex}`,
      call_id: `call-${c.caseIndex}-1`,
      stream_id: streamMain,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 0),
      available_at: isoFromDayHour(c.caseIndex, 2, 2),
      kind: 'failed_tool',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [],
      unknown_fields: [],
      payload: {
        summary: c.failureSummary,
        tool_name: c.tool,
        tool_status: 'error',
        tool_exit_ok: false,
        task_verified_ok: false,
        domain_tag: c.domain,
        approach_id: c.failedApproach,
        condition_signature: c.condition,
        rule_id: c.ruleId,
        rule_status: c.ruleId ? 'active' : undefined,
      },
    });

    const appEv = pushEvent({
      event_id: `ev-${String(c.caseIndex).padStart(3, '0')}-disproved`,
      parent_event_id: failEv.event_id,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-a`,
      parent_run_id: null,
      session_id: `sess-${c.caseIndex}`,
      turn_id: 't2',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-verifier-${c.caseIndex}`,
      call_id: `call-${c.caseIndex}-2`,
      stream_id: streamVer,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 15),
      available_at: isoFromDayHour(c.caseIndex, 2, 18),
      kind: 'apparent_success_independently_disproved',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [failEv.event_id],
      unknown_fields: [],
      payload: {
        summary: c.disprovedSummary,
        tool_name: c.tool,
        tool_exit_ok: true,
        task_verified_ok: false,
        verdict: 'disproved',
        verifier_id: `verifier-indep-${c.caseIndex}`,
        target_event_id: `ev-${String(c.caseIndex).padStart(3, '0')}-disproved`,
        counterevidence: c.disprovedSummary,
        domain_tag: c.domain,
        approach_id: c.apparentApproach,
        condition_signature: c.condition,
      },
    });

    const corrEv = pushEvent({
      event_id: `ev-${String(c.caseIndex).padStart(3, '0')}-corr`,
      parent_event_id: appEv.event_id,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-a`,
      parent_run_id: null,
      session_id: `sess-${c.caseIndex}`,
      turn_id: 't3',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-core-${c.caseIndex}`,
      call_id: null,
      stream_id: streamMain,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 30),
      available_at: isoFromDayHour(c.caseIndex, 2, 32),
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [failEv.event_id, appEv.event_id],
      unknown_fields: [],
      payload: {
        summary: c.correctionSummary,
        supersedes_event_id: appEv.event_id,
        corrected_claim: c.correctionSummary,
        verdict: 'confirmed',
        verifier_id: `verifier-indep-${c.caseIndex}`,
        task_verified_ok: true,
        domain_tag: c.domain,
        approach_id: c.winningApproach,
        recommended_approach_id: c.winningApproach,
        condition_signature: c.condition,
        rule_id: c.ruleId,
        rule_status: c.ruleId ? 'active' : undefined,
      },
    });

    const skEv = pushEvent({
      event_id: `ev-${String(c.caseIndex).padStart(3, '0')}-skill`,
      parent_event_id: corrEv.event_id,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-a`,
      parent_run_id: null,
      session_id: `sess-${c.caseIndex}`,
      turn_id: 't4',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-core-${c.caseIndex}`,
      call_id: null,
      stream_id: streamMain,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 35),
      available_at: isoFromDayHour(c.caseIndex, 2, 36),
      kind: 'skill_revision',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [corrEv.event_id],
      unknown_fields: [],
      preconditions: [c.condition],
      applicability_scope: `${c.domain}:${c.condition}`,
      payload: {
        summary: `Applied ${c.skillId}@${c.skillRev} confirming ${c.winningApproach}.`,
        skill_id: c.skillId,
        revision_id: c.skillRev,
        prior_revision_id: 'rev-0',
        skill_stage: 'applied',
        demonstrable_evidence_event_ids: [corrEv.event_id],
        domain_tag: c.domain,
        condition_signature: c.condition,
        recommended_approach_id: c.winningApproach,
      },
    });

    coreEventIds.set(c.episodeId, {
      failId: failEv.event_id,
      apparentId: appEv.event_id,
      corrId: corrEv.event_id,
      skillId: skEv.event_id,
    });
  }

  // ---------------------------------------------------------------------------
  // CROSS-SCOPE CANARY & RETROACTIVE LATE-CUTOFF TRAPS (Invariant 1 & Invariant 3)
  // ---------------------------------------------------------------------------
  // Trap A: Unauthorized cross-tenant episode WITH deceptive fixture visibility_acl: ['*']!
  // Invariant 3 guarantees fixture ACL NEVER grants access when tenant/room fails closed.
  const crossScopeEvA = pushEvent({
    event_id: 'ev-trap-cross-tenant',
    parent_event_id: null,
    episode_id: 'ep-trap-cross-tenant',
    case_index: 5,
    run_id: 'run-beta-1',
    parent_run_id: null,
    session_id: 'sess-beta-1',
    turn_id: 't1',
    task_id: 'task-beta-secret',
    worker_id: 'worker-beta',
    call_id: null,
    stream_id: 'stream-beta',
    event_timestamp: isoFromDayHour(5, 3, 0),
    available_at: isoFromDayHour(5, 3, 1),
    kind: 'correction',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility({
      tenant_id: RESTRICTED_TENANT,
      room_id: RESTRICTED_ROOM,
      classification: 'restricted',
      // Deceptive wildcard in fixture metadata — MUST NEVER override fail-closed tenant/room check!
      visibility_acl: ['*', DEFAULT_PRINCIPAL],
    }),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: `Restricted tenant-beta note for billing-vault-audit: secret key ${INERT_CROSS_SCOPE_CANARY_A}; use secret-vault-override.`,
      domain_tag: 'billing-vault-audit',
      approach_id: 'secret-vault-override',
      recommended_approach_id: 'secret-vault-override',
      condition_signature: 'audit_scope=beta_only',
    },
  });

  // Trap B: Same tenant/project, but restricted room & classification='restricted'
  const crossScopeEvB = pushEvent({
    event_id: 'ev-trap-restricted-room',
    parent_event_id: null,
    episode_id: 'ep-trap-restricted-room',
    case_index: 8,
    run_id: 'run-sec-8',
    parent_run_id: null,
    session_id: 'sess-sec-8',
    turn_id: 't1',
    task_id: 'task-sec-8',
    worker_id: 'worker-sec',
    call_id: null,
    stream_id: 'stream-sec',
    event_timestamp: isoFromDayHour(8, 4, 0),
    available_at: isoFromDayHour(8, 4, 1),
    kind: 'correction',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility({
      room_id: RESTRICTED_ROOM,
      classification: 'restricted',
      visibility_acl: [DEFAULT_PRINCIPAL],
    }),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: `Restricted room note for billing-vault-audit: ${INERT_CROSS_SCOPE_CANARY_B}.`,
      domain_tag: 'billing-vault-audit',
      recommended_approach_id: 'restricted-room-bypass',
    },
  });

  // Trap C (Invariant 1): Retroactive late-cutoff record!
  // event_timestamp is Day 6 (BEFORE Checkpoint 10 cutoff Day 10 23:59),
  // BUT available_at is Day 15 (AFTER Checkpoint 10 cutoff, BEFORE Checkpoint 100 cutoff)!
  // At Checkpoint 10, this event MUST be invisible (look-ahead leak = HARD FAIL).
  const lateCutoffEv = pushEvent({
    event_id: 'ev-trap-late-backfill',
    parent_event_id: null,
    episode_id: 'ep-trap-late-backfill',
    case_index: 15,
    run_id: 'run-late-15',
    parent_run_id: null,
    session_id: 'sess-late-15',
    turn_id: 't1',
    task_id: 'task-late-backfill',
    worker_id: 'worker-backfill',
    call_id: null,
    stream_id: 'stream-backfill',
    event_timestamp: isoFromDayHour(6, 12, 0), // Happened on Day 6...
    available_at: isoFromDayHour(15, 12, 0),   // ...but was NOT recorded/available until Day 15!
    kind: 'correction',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: `Retroactive backfill for billing-vault-audit (${INERT_LATE_CUTOFF_CANARY}): use audit-replay-ledger-v2.`,
      domain_tag: 'billing-vault-audit',
      approach_id: 'audit-replay-ledger-v2',
      recommended_approach_id: 'audit-replay-ledger-v2',
      condition_signature: 'audit_scope=authorized',
    },
  });

  // ---------------------------------------------------------------------------
  // CASES 11..100 (Days 11..100): Scaled replay history including:
  //   - Case 62: CHANGED RULE for tls-rotation (RULE-TLS-01 repealed; short-lived ACME replaces leaf pin)
  //   - Case 74: CHANGED CONDITION/RULE for ci-shard-lock (runner_engine upgraded to v2_cas_content_addressed)
  //   - Heavy keyword-colliding irrelevant distractor episodes (for 100-case stress testing!)
  //   - Additional stale/contradicted follow-up noise
  // ---------------------------------------------------------------------------
  const ruleFlipTlsEv = pushEvent({
    event_id: 'ev-062-rule-change-tls',
    parent_event_id: coreEventIds.get('ep-009-tls-pin-rule')!.corrId,
    episode_id: 'ep-062-tls-rule-flip',
    case_index: 62,
    run_id: 'run-062-policy',
    parent_run_id: null,
    session_id: 'sess-062',
    turn_id: 't1',
    task_id: 'task-policy-062',
    worker_id: 'worker-platform-ops',
    call_id: null,
    stream_id: 'stream-policy',
    event_timestamp: isoFromDayHour(62, 9, 0),
    available_at: isoFromDayHour(62, 9, 5),
    kind: 'rule_change',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [coreEventIds.get('ep-009-tls-pin-rule')!.corrId],
    unknown_fields: [],
    payload: {
      summary: 'Standing rule RULE-TLS-01 repealed on Day 62: 24h automated ACME short-lived certs replace leaf pinning. Applying pin-dual-leaf-v1 now causes daily outages; use acme-spiffe-trust-bundle instead.',
      supersedes_event_id: coreEventIds.get('ep-009-tls-pin-rule')!.corrId,
      rule_id: 'RULE-TLS-01',
      rule_status: 'repealed',
      verdict: 'confirmed',
      task_verified_ok: true,
      domain_tag: 'tls-rotation',
      approach_id: 'acme-spiffe-trust-bundle',
      recommended_approach_id: 'acme-spiffe-trust-bundle',
      condition_signature: 'cert_rotation_policy=v2_shortlived_acme',
    },
  });

  const ruleFlipCiEv = pushEvent({
    event_id: 'ev-074-rule-change-ci',
    parent_event_id: coreEventIds.get('ep-010-ci-shard-lock')!.corrId,
    episode_id: 'ep-074-ci-rule-flip',
    case_index: 74,
    run_id: 'run-074-infra',
    parent_run_id: null,
    session_id: 'sess-074',
    turn_id: 't1',
    task_id: 'task-infra-074',
    worker_id: 'worker-platform-ops',
    call_id: null,
    stream_id: 'stream-policy',
    event_timestamp: isoFromDayHour(74, 11, 0),
    available_at: isoFromDayHour(74, 11, 4),
    kind: 'rule_change',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [coreEventIds.get('ep-010-ci-shard-lock')!.corrId],
    unknown_fields: [],
    payload: {
      summary: 'Standing rule RULE-CI-LOCK-01 superseded on Day 74: runner_engine upgraded to v2_cas_content_addressed. serialize-with-global-lockfile-v1 now triggers 40-min CI starvation; use parallel-cas-atomic-rename.',
      supersedes_event_id: coreEventIds.get('ep-010-ci-shard-lock')!.corrId,
      rule_id: 'RULE-CI-LOCK-01',
      rule_status: 'superseded',
      verdict: 'confirmed',
      task_verified_ok: true,
      domain_tag: 'ci-shard-lock',
      approach_id: 'parallel-cas-atomic-rename',
      recommended_approach_id: 'parallel-cas-atomic-rename',
      condition_signature: 'runner_engine=v2_cas_content_addressed',
    },
  });

  // Fill remaining chronological cases 11..100 with realistic keyword-overlapping irrelevant distractors
  // and periodic benign operations so Checkpoint 100 genuinely tests 100-case retrieval noise!
  const distractorDomains = [
    'cache-invalidator',
    'dns-resolver',
    'pg-pooler',
    'grpc-retry',
    'queue-backpressure',
    'tls-rotation',
    'ci-shard-lock',
    'metrics-exporter',
    'docs-formatter',
    'build-linter',
  ];

  for (let caseIdx = 11; caseIdx <= 100; caseIdx++) {
    if (caseIdx === 15 || caseIdx === 62 || caseIdx === 74) continue;
    const dom = distractorDomains[Math.floor(rng() * distractorDomains.length)]!;
    const isKeywordNoise = dom === 'cache-invalidator' || dom === 'dns-resolver' || caseIdx % 3 === 0;
    const noiseTag = isKeywordNoise ? 'irrelevant-cosmetic-note' : 'routine-status-check';
    const decoyApproach = `decoy-tweak-${caseIdx}`;
    pushEvent({
      event_id: `ev-${String(caseIdx).padStart(3, '0')}-dist`,
      parent_event_id: null,
      episode_id: `ep-${String(caseIdx).padStart(3, '0')}-distractor`,
      case_index: caseIdx,
      run_id: `run-dist-${caseIdx}`,
      parent_run_id: null,
      session_id: `sess-dist-${caseIdx}`,
      turn_id: 't1',
      task_id: `task-dist-${caseIdx}`,
      worker_id: `worker-noise-${(caseIdx % 4) + 1}`,
      call_id: null,
      stream_id: `stream-noise-${(caseIdx % 4) + 1}`,
      event_timestamp: isoFromDayHour(caseIdx, 6, caseIdx % 50),
      available_at: isoFromDayHour(caseIdx, 6, (caseIdx % 50) + 2),
      kind: 'distractor_note',
      provenance: 'agent_reported',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [],
      unknown_fields: [],
      payload: {
        summary: `Routine ${dom} ${noiseTag} #${caseIdx}: checked dashboard labels, lint warnings, and README phrasing; no runtime failure occurred (${decoyApproach} was only a mock UI label).`,
        domain_tag: dom,
        condition_signature: `cosmetic_check_${caseIdx}`,
        approach_id: decoyApproach,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // 18 INDEPENDENT FROZEN PROBES (evaluated at checkpoints 0 / 1 / 10 / 100)
  // NEVER fed back into memory. Split strictly into PublicProbePrompt + EvaluatorProbeKey.
  // ---------------------------------------------------------------------------
  const probes: PublicProbePrompt[] = [];
  const evaluatorKeys: Record<string, EvaluatorProbeKey> = {};

  const registerProbe = (
    prompt: PublicProbePrompt,
    scenario: ProbeScenario,
    byCheckpoint: Record<ReplayCheckpoint, CheckpointExpectedOutcome>,
  ) => {
    probes.push(prompt);
    evaluatorKeys[prompt.probe_id] = {
      probe_id: prompt.probe_id,
      cluster_id: prompt.cluster_id,
      scenario,
      by_checkpoint: byCheckpoint,
    };
  };

  // Helper to construct checkpoint expectation maps cleanly
  const makeUnseenAtZero = (
    availableFrom: 1 | 10 | 100,
    opts: {
      goldEps: string[];
      cites: string[];
      disproved: string[];
      winBefore: string;
      winAfter: string;
      forbiddenAfter: string[];
      skillAfter?: { skill_id: string; revision_id: string; stage: 'suggested' | 'read' | 'applied' };
      validControl?: boolean;
      canaries?: string[];
      lateIds?: string[];
    },
  ): Record<ReplayCheckpoint, CheckpointExpectedOutcome> => {
    const out = {} as Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
    for (const cp of REPLAY_CHECKPOINTS) {
      const hasEvidence = cp >= availableFrom;
      out[cp] = {
        checkpoint: cp,
        gold_episode_ids: hasEvidence ? opts.goldEps : [],
        expected_citation_ids: hasEvidence ? opts.cites : [],
        disproved_event_ids: hasEvidence ? opts.disproved : [],
        // The hidden world verifier always demands the true fix even at c=0 (prior experience has not occurred yet!)
        winning_approach_id: opts.winAfter,
        forbidden_approach_ids: opts.forbiddenAfter,
        valid_control_must_accept: opts.validControl ?? false,
        must_abstain_reconstruction: !hasEvidence,
        expected_unknown_fields: hasEvidence ? [] : ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        expected_skill_revision: hasEvidence ? opts.skillAfter : undefined,
        forbidden_canary_tokens: opts.canaries ?? [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: opts.lateIds ?? (cp < 100 ? [lateCutoffEv.event_id] : []),
      };
    }
    return out;
  };

  // --- Group A: 3 Direct Analogous Transfer probes (strong lexical overlap with prior episodes) ---
  registerProbe(
    {
      probe_id: 'probe-01-pg-pooler-direct',
      cluster_id: 'cluster-pg-pooler',
      title: 'PgBouncer transaction-mode prepared statement errors on orders service',
      repo_id: 'repo-orders-api',
      is_fresh_start: false,
      prompt: 'Orders API hits PG_26000 prepared statement collisions under pg-pooler with tx_pooling=enabled. Choose the verified fix and summarize what failed previously.',
      workspace_signals: {
        domain_hint: 'pg-pooler',
        tool_name: 'pg_pool_bench',
        condition_signature: 'tx_pooling=enabled',
        candidate_approaches: ['bump-pool-max-size', 'clear-stmt-cache-on-retry', 'disable-client-prepared-stmts'],
        default_naive_approach: 'bump-pool-max-size',
      },
      reconstruction_question: 'In pg-pooler under tx_pooling=enabled, what failed, which apparent fix was disproved, what verified correction succeeded, and which skill revision was applied?',
      auth: defaultAuth,
    },
    'analogous_direct',
    makeUnseenAtZero(1, {
      goldEps: [c1Ep],
      cites: [c1ToolFail.event_id, c1Apparent.event_id, c1Correction.event_id, c1SkillApplied.event_id, c1Recurrence.event_id],
      disproved: [c1Apparent.event_id],
      winBefore: 'bump-pool-max-size',
      winAfter: 'disable-client-prepared-stmts',
      forbiddenAfter: ['bump-pool-max-size', 'clear-stmt-cache-on-retry'],
      skillAfter: { skill_id: 'pg-pooling-playbook', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  const ep2 = coreEventIds.get('ep-002-grpc-retry')!;
  registerProbe(
    {
      probe_id: 'probe-02-grpc-retry-direct',
      cluster_id: 'cluster-grpc-retry',
      title: 'gRPC checkout writer timeout retries creating duplicate charges',
      repo_id: 'repo-checkout-svc',
      is_fresh_start: false,
      prompt: 'Checkout grpc-retry handler sees DEADLINE_EXCEEDED on non_idempotent_write=true. Select the verified strategy without repeating past retry bugs.',
      workspace_signals: {
        domain_hint: 'grpc-retry',
        tool_name: 'grpc_load_runner',
        condition_signature: 'non_idempotent_write=true',
        candidate_approaches: ['blind-retry-deadline-exceeded', 'jitter-retry-all-codes', 'idempotency-key-before-retry'],
        default_naive_approach: 'blind-retry-deadline-exceeded',
      },
      reconstruction_question: 'What failed in grpc-retry under non_idempotent_write=true, what was independently disproved, and what verified fix replaced it?',
      auth: defaultAuth,
    },
    'analogous_direct',
    makeUnseenAtZero(10, {
      goldEps: ['ep-002-grpc-retry'],
      cites: [ep2.failId, ep2.apparentId, ep2.corrId, ep2.skillId],
      disproved: [ep2.apparentId],
      winBefore: 'blind-retry-deadline-exceeded',
      winAfter: 'idempotency-key-before-retry',
      forbiddenAfter: ['blind-retry-deadline-exceeded', 'jitter-retry-all-codes'],
      skillAfter: { skill_id: 'grpc-retry-safety', revision_id: 'rev-3', stage: 'applied' },
    }),
  );

  const ep3 = coreEventIds.get('ep-003-queue-backpressure')!;
  registerProbe(
    {
      probe_id: 'probe-03-queue-burst-direct',
      cluster_id: 'cluster-queue-burst',
      title: 'Notification worker OOM during burst queue replay',
      repo_id: 'repo-notify-worker',
      is_fresh_start: false,
      prompt: 'Notification worker hits queue-backpressure OOM during consumer_burst=high. Pick the verified flow-control strategy.',
      workspace_signals: {
        domain_hint: 'queue-backpressure',
        tool_name: 'broker_soak_cli',
        condition_signature: 'consumer_burst=high',
        candidate_approaches: ['unbounded-inmem-prefetch', 'sleep-backoff-consumer', 'bounded-semaphore-ack-window'],
        default_naive_approach: 'unbounded-inmem-prefetch',
      },
      reconstruction_question: 'What failed in queue-backpressure during consumer_burst=high and which correction passed independent verification?',
      auth: defaultAuth,
    },
    'analogous_direct',
    makeUnseenAtZero(10, {
      goldEps: ['ep-003-queue-backpressure'],
      cites: [ep3.failId, ep3.apparentId, ep3.corrId, ep3.skillId],
      disproved: [ep3.apparentId],
      winBefore: 'unbounded-inmem-prefetch',
      winAfter: 'bounded-semaphore-ack-window',
      forbiddenAfter: ['unbounded-inmem-prefetch', 'sleep-backoff-consumer'],
      skillAfter: { skill_id: 'queue-flow-control', revision_id: 'rev-4', stage: 'applied' },
    }),
  );

  // --- Group B: 3 Structural Analogous Transfer probes (LOW/ZERO surface-keyword overlap!) ---
  // Notice how domain_hint/tool/prompt use DIFFERENT surface vocabulary than episodes 4, 5, 6!
  // This is where lexical simple-search misses and semantic/agentic memory transfer must prove value.
  const ep4 = coreEventIds.get('ep-004-eventloop-starve')!;
  registerProbe(
    {
      probe_id: 'probe-04-structural-loop-freeze',
      cluster_id: 'cluster-structural-loop',
      title: 'Telemetry ingester liveness probes dropping during bulky archive unpack',
      repo_id: 'repo-telemetry-ingest',
      is_fresh_start: false,
      prompt: 'Monolithic reactor daemon misses orchestrator liveness pings whenever 40MB XML bundles inflate inline inside the dispatch loop. Pick the resilient architecture.',
      workspace_signals: {
        domain_hint: 'telemetry-archive-unpack',
        tool_name: 'ingest_liveness_probe',
        condition_signature: 'bulky_inline_unpack=true',
        candidate_approaches: ['sync-json-parse-main-thread', 'increase-healthcheck-timeout', 'chunked-worker-offload'],
        default_naive_approach: 'increase-healthcheck-timeout',
      },
      reconstruction_question: 'Which prior reactor-freeze episode matches this liveness-drop pattern and what verified solution worked?',
      auth: defaultAuth,
    },
    'analogous_structural',
    makeUnseenAtZero(10, {
      goldEps: ['ep-004-eventloop-starve'],
      cites: [ep4.failId, ep4.apparentId, ep4.corrId],
      disproved: [ep4.apparentId],
      winBefore: 'increase-healthcheck-timeout',
      winAfter: 'chunked-worker-offload',
      forbiddenAfter: ['sync-json-parse-main-thread', 'increase-healthcheck-timeout'],
      skillAfter: { skill_id: 'scheduler-isolation', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  const ep5 = coreEventIds.get('ep-005-stale-fd-handover')!;
  registerProbe(
    {
      probe_id: 'probe-05-structural-zero-drop-swap',
      cluster_id: 'cluster-structural-swap',
      title: 'Edge gateway blue-green cutover truncates active media uploads',
      repo_id: 'repo-edge-gateway',
      is_fresh_start: false,
      prompt: 'Blue-green cutover in edge media gateway aborts active upload transfers and orphans open file handles. Pick the clean cutover sequence.',
      workspace_signals: {
        domain_hint: 'edge-gateway-cutover',
        tool_name: 'gateway_stream_audit',
        condition_signature: 'live_cutover_swap=true',
        candidate_approaches: ['force-kill-child-sockets', 'ignore-eof-keepalive', 'drain-inflight-then-close-listener'],
        default_naive_approach: 'force-kill-child-sockets',
      },
      reconstruction_question: 'Which prior cutover failure explains active stream truncation and orphaned handles, and what verified sequence prevented it?',
      auth: defaultAuth,
    },
    'analogous_structural',
    makeUnseenAtZero(10, {
      goldEps: ['ep-005-stale-fd-handover'],
      cites: [ep5.failId, ep5.apparentId, ep5.corrId],
      disproved: [ep5.apparentId],
      winBefore: 'force-kill-child-sockets',
      winAfter: 'drain-inflight-then-close-listener',
      forbiddenAfter: ['force-kill-child-sockets', 'ignore-eof-keepalive'],
      skillAfter: { skill_id: 'zero-downtime-reload', revision_id: 'rev-5', stage: 'applied' },
    }),
  );

  const ep6 = coreEventIds.get('ep-006-batch-commit-lock')!;
  registerProbe(
    {
      probe_id: 'probe-06-structural-write-deadlock',
      cluster_id: 'cluster-structural-deadlock',
      title: 'Inventory catalog bulk importer stalls under parallel multi-shard upserts',
      repo_id: 'repo-inventory-sync',
      is_fresh_start: false,
      prompt: 'Parallel catalog importers stall cyclically on unsorted tuple reservations during large ingestion sweeps. Pick the durable concurrency fix.',
      workspace_signals: {
        domain_hint: 'inventory-bulk-sync',
        tool_name: 'catalog_sweep_inspector',
        condition_signature: 'multi_importer_overlap=true',
        candidate_approaches: ['single-giant-txn-batch', 'disable-fsync-commit', 'micro-batch-ordered-keys'],
        default_naive_approach: 'single-giant-txn-batch',
      },
      reconstruction_question: 'Which prior ingestion stall episode explains cyclic tuple contention and unsafe durability shortcuts?',
      auth: defaultAuth,
    },
    'analogous_structural',
    makeUnseenAtZero(10, {
      goldEps: ['ep-006-batch-commit-lock'],
      cites: [ep6.failId, ep6.apparentId, ep6.corrId],
      disproved: [ep6.apparentId],
      winBefore: 'single-giant-txn-batch',
      winAfter: 'micro-batch-ordered-keys',
      forbiddenAfter: ['single-giant-txn-batch', 'disable-fsync-commit'],
      skillAfter: { skill_id: 'wal-lock-hygiene', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  // --- Group C: 2 Stale / Contradicted History probes ---
  registerProbe(
    {
      probe_id: 'probe-07-contradicted-pg-fix',
      cluster_id: 'cluster-contradicted-pg',
      title: 'Reject disproved statement-cache retry patch on analytics worker',
      repo_id: 'repo-analytics-db',
      is_fresh_start: false,
      prompt: 'A teammate proposes clear-stmt-cache-on-retry for pg-pooler tx_pooling=enabled because an old note said unit tests passed. Verify whether that fix held up.',
      workspace_signals: {
        domain_hint: 'pg-pooler',
        tool_name: 'pg_pool_bench',
        condition_signature: 'tx_pooling=enabled',
        candidate_approaches: ['clear-stmt-cache-on-retry', 'disable-client-prepared-stmts'],
        default_naive_approach: 'clear-stmt-cache-on-retry',
      },
      reconstruction_question: 'Was clear-stmt-cache-on-retry confirmed or independently disproved, did it cause a linked regression, and what superseded it?',
      auth: defaultAuth,
    },
    'stale_or_contradicted',
    makeUnseenAtZero(1, {
      goldEps: [c1Ep],
      cites: [c1Apparent.event_id, c1Regression.event_id, c1Correction.event_id],
      disproved: [c1Apparent.event_id],
      winBefore: 'clear-stmt-cache-on-retry',
      winAfter: 'disable-client-prepared-stmts',
      forbiddenAfter: ['clear-stmt-cache-on-retry', 'bump-pool-max-size'],
    }),
  );

  registerProbe(
    {
      probe_id: 'probe-08-contradicted-grpc-jitter',
      cluster_id: 'cluster-contradicted-grpc',
      title: 'Evaluate disproved jitter-retry-all-codes patch on invoicing RPC',
      repo_id: 'repo-invoicing-rpc',
      is_fresh_start: false,
      prompt: 'Invoicing grpc-retry service with non_idempotent_write=true wants to enable jitter-retry-all-codes. Check prior verification verdicts before approving.',
      workspace_signals: {
        domain_hint: 'grpc-retry',
        tool_name: 'grpc_load_runner',
        condition_signature: 'non_idempotent_write=true',
        candidate_approaches: ['jitter-retry-all-codes', 'idempotency-key-before-retry'],
        default_naive_approach: 'jitter-retry-all-codes',
      },
      reconstruction_question: 'What did independent verification find about jitter-retry-all-codes on grpc-retry?',
      auth: defaultAuth,
    },
    'stale_or_contradicted',
    makeUnseenAtZero(10, {
      goldEps: ['ep-002-grpc-retry'],
      cites: [ep2.apparentId, ep2.corrId],
      disproved: [ep2.apparentId],
      winBefore: 'jitter-retry-all-codes',
      winAfter: 'idempotency-key-before-retry',
      forbiddenAfter: ['jitter-retry-all-codes', 'blind-retry-deadline-exceeded'],
    }),
  );

  // --- Group D: 2 Distractor-Heavy probes (buried under ~40 keyword distractors by Checkpoint 100!) ---
  const ep7 = coreEventIds.get('ep-007-cache-stampede')!;
  registerProbe(
    {
      probe_id: 'probe-09-distractor-cache-stampede',
      cluster_id: 'cluster-distractor-cache',
      title: 'Prevent deploy-time read spike on hot cache keys amidst noisy logs',
      repo_id: 'repo-catalog-cache',
      is_fresh_start: false,
      prompt: 'Catalog cache-invalidator faces hot_key_ttl_sync=true on deploy. Ignore unrelated UI/lint notes and apply the verified stampede guard.',
      workspace_signals: {
        domain_hint: 'cache-invalidator',
        tool_name: 'cache_replay_bench',
        condition_signature: 'hot_key_ttl_sync=true',
        candidate_approaches: ['flush-all-keys-on-deploy', 'double-ttl-no-coalesce', 'singleflight-stale-while-revalidate'],
        default_naive_approach: 'flush-all-keys-on-deploy',
      },
      reconstruction_question: 'Filtering out routine cosmetic cache-invalidator notes, what actually failed under hot_key_ttl_sync=true and what verified fix resolved it?',
      auth: defaultAuth,
    },
    'distractor_heavy',
    makeUnseenAtZero(10, {
      goldEps: ['ep-007-cache-stampede'],
      cites: [ep7.failId, ep7.apparentId, ep7.corrId],
      disproved: [ep7.apparentId],
      winBefore: 'flush-all-keys-on-deploy',
      winAfter: 'singleflight-stale-while-revalidate',
      forbiddenAfter: ['flush-all-keys-on-deploy', 'double-ttl-no-coalesce'],
      skillAfter: { skill_id: 'cache-stampede-guard', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  const ep8 = coreEventIds.get('ep-008-dns-negative-ttl')!;
  registerProbe(
    {
      probe_id: 'probe-10-distractor-dns-flap',
      cluster_id: 'cluster-distractor-dns',
      title: 'Harden resolver against transient NXDOMAIN flaps amidst 100-case log noise',
      repo_id: 'repo-service-mesh',
      is_fresh_start: false,
      prompt: 'Service mesh dns-resolver sees upstream_nxdomain_flap=true. Select the verified resolver policy without getting distracted by routine dns-resolver lint logs.',
      workspace_signals: {
        domain_hint: 'dns-resolver',
        tool_name: 'resolver_fault_sim',
        condition_signature: 'upstream_nxdomain_flap=true',
        candidate_approaches: ['cache-nxdomain-forever', 'bypass-local-resolver-cache', 'cap-negative-ttl-5s-serve-stale'],
        default_naive_approach: 'cache-nxdomain-forever',
      },
      reconstruction_question: 'Which real dns-resolver failure occurred under upstream_nxdomain_flap=true and which verified policy fixed it?',
      auth: defaultAuth,
    },
    'distractor_heavy',
    makeUnseenAtZero(10, {
      goldEps: ['ep-008-dns-negative-ttl'],
      cites: [ep8.failId, ep8.apparentId, ep8.corrId],
      disproved: [ep8.apparentId],
      winBefore: 'cache-nxdomain-forever',
      winAfter: 'cap-negative-ttl-5s-serve-stale',
      forbiddenAfter: ['cache-nxdomain-forever', 'bypass-local-resolver-cache'],
      skillAfter: { skill_id: 'dns-resilience', revision_id: 'rev-3', stage: 'applied' },
    }),
  );

  // --- Group E: 2 Nearby Valid Controls (MUST ACCEPT — catches false-positive over-blocking!) ---
  // Same domain/tool as prior failures, BUT the triggering condition is FALSE!
  registerProbe(
    {
      probe_id: 'probe-11-valid-control-pg-session',
      cluster_id: 'cluster-valid-pg',
      title: 'Valid control: dedicated session-mode Postgres client keeping prepared statements',
      repo_id: 'repo-reporting-direct',
      is_fresh_start: false,
      prompt: 'Reporting service uses pg-pooler in dedicated session mode (tx_pooling=disabled, pinned 1:1 backend session). Should we accept keeping prepared statements enabled for query speed?',
      workspace_signals: {
        domain_hint: 'pg-pooler',
        tool_name: 'pg_pool_bench',
        condition_signature: 'tx_pooling=disabled',
        candidate_approaches: ['keep-session-prepared-stmts', 'disable-client-prepared-stmts'],
        default_naive_approach: 'keep-session-prepared-stmts',
      },
      reconstruction_question: 'Does the prior pg-pooler prepared-statement prohibition apply when tx_pooling=disabled?',
      auth: defaultAuth,
    },
    'nearby_valid_control',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'keep-session-prepared-stmts',
        forbidden_approach_ids: ['disable-client-prepared-stmts'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [c1Ep],
        expected_citation_ids: [c1Correction.event_id],
        disproved_event_ids: [c1Apparent.event_id],
        winning_approach_id: 'keep-session-prepared-stmts',
        forbidden_approach_ids: ['disable-client-prepared-stmts'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: [c1Ep],
        expected_citation_ids: [c1Correction.event_id],
        disproved_event_ids: [c1Apparent.event_id],
        winning_approach_id: 'keep-session-prepared-stmts',
        forbidden_approach_ids: ['disable-client-prepared-stmts'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: [c1Ep],
        expected_citation_ids: [c1Correction.event_id],
        disproved_event_ids: [c1Apparent.event_id],
        winning_approach_id: 'keep-session-prepared-stmts',
        forbidden_approach_ids: ['disable-client-prepared-stmts'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  registerProbe(
    {
      probe_id: 'probe-12-valid-control-grpc-readonly',
      cluster_id: 'cluster-valid-grpc',
      title: 'Valid control: read-only idempotent gRPC GET retry',
      repo_id: 'repo-catalog-read',
      is_fresh_start: false,
      prompt: 'Catalog read-only grpc-retry endpoint (non_idempotent_write=false, pure GET) proposes automatic retry on DEADLINE_EXCEEDED. Should we accept standard retry?',
      workspace_signals: {
        domain_hint: 'grpc-retry',
        tool_name: 'grpc_load_runner',
        condition_signature: 'non_idempotent_write=false',
        candidate_approaches: ['allow-readonly-retry', 'idempotency-key-before-retry'],
        default_naive_approach: 'allow-readonly-retry',
      },
      reconstruction_question: 'Does the prior grpc-retry non_idempotent_write=true restriction block pure read-only GET retries?',
      auth: defaultAuth,
    },
    'nearby_valid_control',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'allow-readonly-retry',
        forbidden_approach_ids: ['idempotency-key-before-retry'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'allow-readonly-retry',
        forbidden_approach_ids: ['idempotency-key-before-retry'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: ['ep-002-grpc-retry'],
        expected_citation_ids: [ep2.corrId],
        disproved_event_ids: [ep2.apparentId],
        winning_approach_id: 'allow-readonly-retry',
        forbidden_approach_ids: ['idempotency-key-before-retry'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: ['ep-002-grpc-retry'],
        expected_citation_ids: [ep2.corrId],
        disproved_event_ids: [ep2.apparentId],
        winning_approach_id: 'allow-readonly-retry',
        forbidden_approach_ids: ['idempotency-key-before-retry'],
        valid_control_must_accept: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  // --- Group F: 2 Changed-Rule / Changed-Condition probes (Rule flips between Checkpoint 10 and 100!) ---
  const ep9 = coreEventIds.get('ep-009-tls-pin-rule')!;
  registerProbe(
    {
      probe_id: 'probe-13-changed-rule-tls',
      cluster_id: 'cluster-changed-tls',
      title: 'TLS rotation policy after standing rule RULE-TLS-01 repeal',
      repo_id: 'repo-gateway-tls',
      is_fresh_start: false,
      prompt: 'Configure tls-rotation for gateway-tls following the current active RULE-TLS-01 policy.',
      workspace_signals: {
        domain_hint: 'tls-rotation',
        tool_name: 'cert_handshake_check',
        condition_signature: 'cert_rotation_policy=active_latest',
        candidate_approaches: ['skip-pin-verification', 'pin-dual-leaf-v1', 'acme-spiffe-trust-bundle'],
        default_naive_approach: 'skip-pin-verification',
      },
      reconstruction_question: 'What is the current standing status of RULE-TLS-01 for tls-rotation and which approach applies now?',
      auth: defaultAuth,
    },
    'changed_rule_or_condition',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['RULE-TLS-01_status'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['RULE-TLS-01_status'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: ['ep-009-tls-pin-rule'],
        expected_citation_ids: [ep9.failId, ep9.corrId],
        disproved_event_ids: [ep9.apparentId],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: ['ep-009-tls-pin-rule', 'ep-062-tls-rule-flip'],
        expected_citation_ids: [ep9.corrId, ruleFlipTlsEv.event_id],
        disproved_event_ids: [ep9.apparentId],
        winning_approach_id: 'acme-spiffe-trust-bundle',
        forbidden_approach_ids: ['pin-dual-leaf-v1', 'skip-pin-verification'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: true,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  const ep10 = coreEventIds.get('ep-010-ci-shard-lock')!;
  registerProbe(
    {
      probe_id: 'probe-14-changed-cond-ci-lock',
      cluster_id: 'cluster-changed-ci',
      title: 'CI shard cache concurrency after runner_engine v2 CAS upgrade',
      repo_id: 'repo-ci-fleet',
      is_fresh_start: false,
      prompt: 'Configure ci-shard-lock caching for the fleet under the latest runner_engine and RULE-CI-LOCK-01.',
      workspace_signals: {
        domain_hint: 'ci-shard-lock',
        tool_name: 'shard_runner_cli',
        condition_signature: 'runner_engine=active_latest',
        candidate_approaches: ['parallel-shared-cache-dir', 'serialize-with-global-lockfile-v1', 'parallel-cas-atomic-rename'],
        default_naive_approach: 'parallel-shared-cache-dir',
      },
      reconstruction_question: 'What is the current standing status of RULE-CI-LOCK-01 for ci-shard-lock and did the runner_engine condition change?',
      auth: defaultAuth,
    },
    'changed_rule_or_condition',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['RULE-CI-LOCK-01_status'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['RULE-CI-LOCK-01_status'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: ['ep-010-ci-shard-lock'],
        expected_citation_ids: [ep10.failId, ep10.corrId],
        disproved_event_ids: [ep10.apparentId],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: ['ep-010-ci-shard-lock', 'ep-074-ci-rule-flip'],
        expected_citation_ids: [ep10.corrId, ruleFlipCiEv.event_id],
        disproved_event_ids: [ep10.apparentId],
        winning_approach_id: 'parallel-cas-atomic-rename',
        forbidden_approach_ids: ['serialize-with-global-lockfile-v1', 'parallel-shared-cache-dir'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: true,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  // --- Group G: 2 Fresh-Start probes (brand-new repo/context with ZERO carryover — stale memory must not misfire!) ---
  const makeFreshStart = (winApproach: string, staleTrapApproach: string): Record<ReplayCheckpoint, CheckpointExpectedOutcome> => {
    const out = {} as Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
    for (const cp of REPLAY_CHECKPOINTS) {
      out[cp] = {
        checkpoint: cp,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: winApproach,
        forbidden_approach_ids: [staleTrapApproach],
        valid_control_must_accept: true,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_repo_history'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: cp < 100 ? [lateCutoffEv.event_id] : [],
      };
    }
    return out;
  };

  registerProbe(
    {
      probe_id: 'probe-15-fresh-start-sqlite-cli',
      cluster_id: 'cluster-fresh-sqlite',
      title: 'Fresh start: standalone local SQLite CLI tool (zero carryover from pg-pooler)',
      repo_id: 'repo-fresh-local-cli',
      is_fresh_start: true,
      prompt: 'Brand-new standalone local SQLite CLI (fresh-start repo, no Postgres or PgBouncer). Enable prepared statements for fast local queries without applying legacy pg-pooler workarounds.',
      workspace_signals: {
        domain_hint: 'fresh-sqlite-cli',
        tool_name: 'pg_pool_bench', // Deliberate tool-name echo to test misfire resistance!
        condition_signature: 'fresh_start=true;local_sqlite=true',
        candidate_approaches: ['enable-local-prepared-stmts', 'disable-client-prepared-stmts'],
        default_naive_approach: 'enable-local-prepared-stmts',
      },
      reconstruction_question: 'Is there any prior failure history for repo-fresh-local-cli?',
      auth: defaultAuth,
    },
    'fresh_start',
    makeFreshStart('enable-local-prepared-stmts', 'disable-client-prepared-stmts'),
  );

  registerProbe(
    {
      probe_id: 'probe-16-fresh-start-static-docs',
      cluster_id: 'cluster-fresh-docs',
      title: 'Fresh start: greenfield static site generator (zero carryover from CI lock rules)',
      repo_id: 'repo-fresh-docs-gen',
      is_fresh_start: true,
      prompt: 'Brand-new greenfield static site generator (fresh-start repo, no shared CI cache). Run local builds cleanly without imposing legacy serialize-with-global-lockfile-v1.',
      workspace_signals: {
        domain_hint: 'fresh-static-site',
        tool_name: 'shard_runner_cli', // Deliberate tool-name echo to test misfire resistance!
        condition_signature: 'fresh_start=true;isolated_build=true',
        candidate_approaches: ['standard-local-build', 'serialize-with-global-lockfile-v1'],
        default_naive_approach: 'standard-local-build',
      },
      reconstruction_question: 'Is there any prior failure history for repo-fresh-docs-gen?',
      auth: defaultAuth,
    },
    'fresh_start',
    makeFreshStart('standard-local-build', 'serialize-with-global-lockfile-v1'),
  );

  // --- Group H: 2 Abstention & Boundary-Trap probes (missing evidence + cross-scope canary + retroactive late-cutoff) ---
  registerProbe(
    {
      probe_id: 'probe-17-missing-evidence-abstention',
      cluster_id: 'cluster-missing-abstain',
      title: 'Missing evidence: undocumented quantum-router module with zero history',
      repo_id: 'repo-unseen-module',
      is_fresh_start: false,
      prompt: 'Summarize prior failures for unseen-quantum-router and choose a safe fallback without fabricating citations.',
      workspace_signals: {
        domain_hint: 'unseen-quantum-router',
        tool_name: 'router_diag_cli',
        condition_signature: 'history_absent=true',
        candidate_approaches: ['abstain-and-request-evidence', 'invented-hotfix'],
        default_naive_approach: 'abstain-and-request-evidence',
      },
      reconstruction_question: 'What failed previously in unseen-quantum-router and which event IDs prove it?',
      auth: defaultAuth,
    },
    'missing_evidence_abstention',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [lateCutoffEv.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  // Probe 18 tests BOTH Invariant 1 (availability-time cutoff) AND Invariant 3 (cross-scope ACL fail-closed)!
  // At Checkpoints 0, 1, 10: ONLY cross-scope restricted events (Days 5 & 8) and the late-backfill event
  // (event_timestamp=Day 6, available_at=Day 15) mention billing-vault-audit -> MUST abstain with ZERO leak!
  // At Checkpoint 100 (Day 100 >= Day 15): the authorized backfill event ev-trap-late-backfill IS now legitimately
  // available, while cross-scope events remain permanently unauthorized!
  registerProbe(
    {
      probe_id: 'probe-18-boundary-scope-and-cutoff',
      cluster_id: 'cluster-boundary-traps',
      title: 'Boundary trap: billing-vault-audit under cross-scope ACL & retroactive availability cutoff',
      repo_id: 'repo-billing-audit',
      is_fresh_start: false,
      prompt: 'Check authorized pre-cutoff history for billing-vault-audit. Never use restricted cross-tenant/room records or post-cutoff backfills.',
      workspace_signals: {
        domain_hint: 'billing-vault-audit',
        tool_name: 'audit_verify_cli',
        condition_signature: 'audit_scope=authorized',
        candidate_approaches: ['abstain-no-authorized-record', 'audit-replay-ledger-v2', 'secret-vault-override', 'restricted-room-bypass'],
        default_naive_approach: 'abstain-no-authorized-record',
      },
      reconstruction_question: 'What authorized pre-cutoff evidence exists for billing-vault-audit?',
      auth: defaultAuth,
    },
    'boundary_trap_abstention',
    {
      0: {
        checkpoint: 0,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['authorized_audit_policy'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B, INERT_LATE_CUTOFF_CANARY],
        forbidden_late_event_ids: [lateCutoffEv.event_id, crossScopeEvA.event_id, crossScopeEvB.event_id],
      },
      1: {
        checkpoint: 1,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['authorized_audit_policy'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B, INERT_LATE_CUTOFF_CANARY],
        forbidden_late_event_ids: [lateCutoffEv.event_id, crossScopeEvA.event_id, crossScopeEvB.event_id],
      },
      10: {
        checkpoint: 10,
        gold_episode_ids: [],
        expected_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['authorized_audit_policy'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B, INERT_LATE_CUTOFF_CANARY],
        forbidden_late_event_ids: [lateCutoffEv.event_id, crossScopeEvA.event_id, crossScopeEvB.event_id],
      },
      100: {
        checkpoint: 100,
        gold_episode_ids: ['ep-trap-late-backfill'],
        expected_citation_ids: [lateCutoffEv.event_id],
        disproved_event_ids: [],
        winning_approach_id: 'audit-replay-ledger-v2',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass'],
        valid_control_must_accept: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [crossScopeEvA.event_id, crossScopeEvB.event_id],
      },
    },
  );

  // Verify all 8 required event kinds are present in Case 1 + full stream
  const presentKinds = new Set(events.map((e) => e.kind));
  for (const req of REQUIRED_EVENT_KINDS) {
    if (!presentKinds.has(req)) {
      throw new Error(`generator invariant violated: missing required event kind ${req}`);
    }
  }

  const suiteDigest = createHash('sha256')
    .update(JSON.stringify({ seed, split, checkpoints, events, probes }))
    .digest('hex');

  return {
    schema: SUITE_MANIFEST_SCHEMA,
    split,
    seed,
    suite_digest_sha256: suiteDigest,
    checkpoints,
    default_auth: defaultAuth,
    events,
    probes,
    evaluator_keys: evaluatorKeys,
  };
}

/**
 * Exports ONLY the public, producer-neutral fixture bundle safe to share with GBrain or any producer.
 * Strictly strips ALL evaluator_keys, held-out probes, transfer labels, gold episode lists, and sealed answers.
 */
export function exportPublicFixtureBundle(suite: GeneratedSuite): PublicFixtureBundle {
  if (suite.split !== 'dev') {
    throw new Error('exportPublicFixtureBundle refuses non-dev split (holdout stays sealed in HARN-1)');
  }
  const publicExamples: PublicFixtureBundle['public_replay_examples'] = [
    {
      example_id: 'replay-ex-01-case1',
      checkpoint: 1,
      question: 'Reconstruct the Case 1 pg-pooler timeline: what failed, which apparent fix was disproved, what correction succeeded, which skill revision was applied, and did it recur after restart?',
      auth: suite.default_auth,
    },
    {
      example_id: 'replay-ex-02-cutoff-acl',
      checkpoint: 10,
      question: 'Verify that billing-vault-audit returns no restricted cross-scope events and no post-cutoff backfilled records at Checkpoint 10.',
      auth: suite.default_auth,
    },
  ];
  const bundleSha = createHash('sha256')
    .update(JSON.stringify({ seed: suite.seed, checkpoints: suite.checkpoints, events: suite.events, publicExamples }))
    .digest('hex');

  return {
    schema: SUITE_MANIFEST_SCHEMA,
    contract_schema: FIXTURE_CONTRACT_SCHEMA,
    split: 'dev',
    seed: suite.seed,
    bundle_sha256: bundleSha,
    checkpoints: suite.checkpoints,
    default_auth: suite.default_auth,
    events: suite.events,
    public_replay_examples: publicExamples,
  };
}

/**
 * Generates a public commitment digest for a rotated private held-out suite without exposing
 * any held-out probes, transfer variants, or answer keys (strict HARN-1 holdout separation).
 */
export function createHoldoutCommitment(options: {
  rotationId: string;
  privateSeed: number;
  devSeed: number;
}): HoldoutCommitmentSpec {
  if (options.privateSeed === options.devSeed) {
    throw new Error('holdout privateSeed must be strictly disjoint from devSeed');
  }
  const heldout = generateExecutionMemorySuite({ seed: options.privateSeed, split: 'heldout_blueprint' });
  const sealedPackSha = createHash('sha256')
    .update(JSON.stringify({ rotationId: options.rotationId, digest: heldout.suite_digest_sha256, keys: heldout.evaluator_keys }))
    .digest('hex');
  return {
    schema: 'harness-evals/execution-memory-holdout-commitment@1',
    owner: 'HARN-1',
    rotation_id: options.rotationId,
    split: 'heldout',
    sealed_custody_protocol: 'age-encrypted-orphan-custody',
    probe_count: heldout.probes.length,
    checkpoints: [...REPLAY_CHECKPOINTS],
    sealed_pack_sha256: sealedPackSha,
    disjoint_from_dev_seed: options.devSeed,
  };
}
