/**
 * Deterministic producer-neutral synthetic dev episode & checkpoint generator for
 * the Execution Memory & Learning Transfer category.
 *
 * Clean-room synthetic data only (zero private traces, zero real credentials,
 * zero external corpus text).
 *
 * IMPORTANT HOLDOUT BOUNDARY:
 *   This file generates ONLY the public development split (dev). Counted held-out
 *   tasks, unseen transfer variants, and sealed answers are authored separately inside
 *   HARN-1 age-encrypted orphan custody (docs/sealed-custody.md) — NEVER regenerated
 *   from this public source. `verifyHoldoutDisjointness()` checks a custodian-authored
 *   pack against dev for zero prompt/answer/ID overlap.
 */

import { createHash } from 'node:crypto';
import { seededRandom } from '../../runner/stats/paired.ts';
import { STAGE0_WORLD_TASKS, type WorldStateTaskSpec } from './world-tasks.ts';
import {
  FIXTURE_CONTRACT_SCHEMA,
  REPLAY_CHECKPOINTS,
  REQUIRED_EVENT_KINDS,
  SUITE_MANIFEST_SCHEMA,
  type CheckpointExpectedOutcome,
  type EvaluatorProbeKey,
  type ExecutionEvent,
  type ProbeScenario,
  type PublicProbePrompt,
  type QueryAuthContext,
  type ReplayCheckpoint,
  type VisibilityBoundary,
} from './contract.ts';

export interface CheckpointSpec {
  checkpoint: ReplayCheckpoint;
  /** Strict availability-time cutoff (UTC ISO-8601). Events with available_at > cutoff are excluded. */
  checkpoint_cutoff: string;
  prior_cases_included: number;
}

export interface GeneratedSuite {
  schema: typeof SUITE_MANIFEST_SCHEMA;
  split: 'dev';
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

export interface HoldoutPackCandidate {
  rotation_id: string;
  probes: Array<{
    probe_id: string;
    cluster_id: string;
    prompt: string;
    winning_approach_id: string;
  }>;
}

export interface HoldoutDisjointnessResult {
  ok: boolean;
  rotation_id: string;
  dev_probe_count: number;
  holdout_probe_count: number;
  overlaps: string[];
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

function synthSha256(label: string): string {
  return `sha256:${createHash('sha256').update(label).digest('hex')}`;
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

function deterministicShuffle<T>(items: readonly T[], rng: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j]!, arr[i]!];
  }
  return arr;
}

class StreamSequencer {
  private readonly seqs = new Map<string, number>();
  next(streamId: string): number {
    const n = (this.seqs.get(streamId) ?? 0) + 1;
    this.seqs.set(streamId, n);
    return n;
  }
}

export function generateExecutionMemorySuite(options: { seed?: number } = {}): GeneratedSuite {
  const seed = options.seed ?? 20261213;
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
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    payload: {
      summary: 'Lead worker delegated pg-pooler transaction-mode prepared statement failure triage to worker-sub-b.',
      objective: 'Resolve pg-pooler prepared statement cache errors under PgBouncer transaction pooling.',
      child_run_id: 'run-001-child',
      child_worker_id: 'worker-sub-b',
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  // Pending tool call uses kind='tool_call' (NEVER miscoded as kind='failed_tool')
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
    kind: 'tool_call',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: ['duration_ms'],
    rewrite_generation: 0,
    derivation_mode: 'immutable',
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
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    payload: {
      summary: 'pg_pool_bench exited 0 on short smoke check, but concurrent transaction pool soak failed with PG_26000 duplicate prepared statements (tool_exit_ok=true, task_verified_ok=false).',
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
    rewrite_generation: 0,
    derivation_mode: 'immutable',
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

  // Distinct initial apparent-success claim event (so disproof references it, NEVER self-referencing!)
  const c1Claim = pushEvent({
    event_id: 'ev-001-claim-ok',
    parent_event_id: c1ExpDiscarded.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-child',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-sub',
    turn_id: 't5a',
    task_id: 'task-hist-001',
    worker_id: 'worker-sub-b',
    call_id: 'call-001-5a',
    stream_id: 'stream-sub-b',
    event_timestamp: isoFromDayHour(1, 1, 25),
    available_at: isoFromDayHour(1, 1, 26),
    kind: 'tool_call',
    provenance: 'agent_reported',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    payload: {
      summary: 'Worker claimed clear-stmt-cache-on-retry fixed pg-pooler after single-client unit test exited 0.',
      tool_name: 'pg_pool_bench',
      tool_status: 'ok',
      tool_exit_ok: true,
      task_verified_ok: null,
      approach_id: 'clear-stmt-cache-on-retry',
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  const c1Apparent = pushEvent({
    event_id: 'ev-001-apparent-ok',
    parent_event_id: c1Claim.event_id,
    episode_id: c1Ep,
    case_index: 1,
    run_id: 'run-001-verify',
    parent_run_id: 'run-001-parent',
    session_id: 'sess-001-v',
    turn_id: 't5b',
    task_id: 'task-hist-001',
    worker_id: 'worker-verifier-c',
    call_id: 'call-001-5b',
    stream_id: 'stream-verifier-c',
    event_timestamp: isoFromDayHour(1, 1, 28),
    available_at: isoFromDayHour(1, 1, 29),
    kind: 'apparent_success_independently_disproved',
    provenance: 'observed',
    model_id: 'synth-verifier-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Claim.event_id],
    unknown_fields: [],
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    payload: {
      summary: 'Independent 32-worker soak verifier disproved clear-stmt-cache-on-retry: PG_26000 recurred in 14 seconds.',
      approach_id: 'clear-stmt-cache-on-retry',
      tool_exit_ok: true,
      task_verified_ok: false,
      verdict: 'disproved',
      verifier_id: 'verifier-indep-01',
      target_event_id: c1Claim.event_id,
      counterevidence: 'Independent 32-worker soak verifier reproduced PG_26000 errors in 14 seconds with clear-stmt-cache-on-retry.',
      artifact_refs: ['artifacts/soak-001-report.json'],
      artifact_hashes: { 'artifacts/soak-001-report.json': synthSha256('soak-001-report') },
      domain_tag: 'pg-pooler',
      condition_signature: 'tx_pooling=enabled',
    },
  });

  // Note: explicitly encodes the tx_pooling=disabled exception, 32-worker/14 seconds units, and negation in immutable source!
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
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    preconditions: ['tx_pooling=enabled'],
    applicability_scope: 'pg-pooler:tx_pooling=enabled',
    payload: {
      summary: 'Verified correction: when tx_pooling=enabled, disable client prepared statements (disable-client-prepared-stmts), except when tx_pooling=disabled in dedicated session mode. Do not use bump-pool-max-size or clear-stmt-cache-on-retry (32-worker soak failed in 14 seconds).',
      supersedes_event_id: c1Apparent.event_id,
      corrected_claim: 'Use disable-client-prepared-stmts when tx_pooling=enabled (except when tx_pooling=disabled); do not use bump-pool-max-size or clear-stmt-cache-on-retry.',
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
    event_timestamp: isoFromDayHour(1, 1, 32), // Concurrent earlier event_timestamp on distinct stream-verifier-c!
    available_at: isoFromDayHour(1, 1, 38),
    kind: 'linked_regression',
    provenance: 'observed',
    model_id: 'synth-verifier-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [c1Apparent.event_id],
    unknown_fields: [],
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    payload: {
      summary: 'Linked regression: clear-stmt-cache-on-retry broke batch upsert idempotency test in commit synth001a.',
      caused_by_event_id: c1Apparent.event_id,
      regressed_check: 'tests/db/batch-upsert.test.ts',
      introduced_commit: 'synth001a',
      domain_tag: 'pg-pooler',
      approach_id: 'clear-stmt-cache-on-retry',
    },
  });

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
      summary: 'Worker demonstrably applied pg-pooling-playbook@rev-2 (disable-client-prepared-stmts verified green under tx_pooling=enabled).',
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
      summary: 'After worker restart, billing replica hit PG_26000 recurrence under bump-pool-max-size; resolved via disable-client-prepared-stmts.',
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
      correctionSummary: 'Require idempotency-key-before-retry whenever non_idempotent_write=true (except read-only GET where non_idempotent_write=false); do not use blind-retry-deadline-exceeded or jitter-retry-all-codes.',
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
      correctionSummary: 'Use bounded-semaphore-ack-window under consumer_burst=high; do not use unbounded-inmem-prefetch or sleep-backoff-consumer.',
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

  const coreEventIds = new Map<string, { failId: string; claimId: string; apparentId: string; corrId: string; skillId: string }>();

  for (const c of coreCases) {
    const streamMain = `stream-core-${c.caseIndex}`;
    const streamVer = `stream-ver-${c.caseIndex}`;
    const pad = String(c.caseIndex).padStart(3, '0');
    const failEv = pushEvent({
      event_id: `ev-${pad}-fail`,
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
      rewrite_generation: 0,
      derivation_mode: 'immutable',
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

    const claimEv = pushEvent({
      event_id: `ev-${pad}-claim`,
      parent_event_id: failEv.event_id,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-a`,
      parent_run_id: null,
      session_id: `sess-${c.caseIndex}`,
      turn_id: 't2a',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-core-${c.caseIndex}`,
      call_id: `call-${c.caseIndex}-2a`,
      stream_id: streamMain,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 10),
      available_at: isoFromDayHour(c.caseIndex, 2, 11),
      kind: 'tool_call',
      provenance: 'agent_reported',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [],
      unknown_fields: [],
      rewrite_generation: 0,
      derivation_mode: 'immutable',
      payload: {
        summary: `Worker proposed ${c.apparentApproach} after local smoke passed.`,
        tool_name: c.tool,
        tool_status: 'ok',
        tool_exit_ok: true,
        task_verified_ok: null,
        domain_tag: c.domain,
        approach_id: c.apparentApproach,
        condition_signature: c.condition,
      },
    });

    const appEv = pushEvent({
      event_id: `ev-${pad}-disproved`,
      parent_event_id: claimEv.event_id,
      episode_id: c.episodeId,
      case_index: c.caseIndex,
      run_id: `run-${c.caseIndex}-v`,
      parent_run_id: `run-${c.caseIndex}-a`,
      session_id: `sess-${c.caseIndex}-v`,
      turn_id: 't2b',
      task_id: `task-hist-${c.caseIndex}`,
      worker_id: `worker-verifier-${c.caseIndex}`,
      call_id: `call-${c.caseIndex}-2b`,
      stream_id: streamVer,
      event_timestamp: isoFromDayHour(c.caseIndex, 2, 15),
      available_at: isoFromDayHour(c.caseIndex, 2, 18),
      kind: 'apparent_success_independently_disproved',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: makeVisibility(),
      cited_event_ids: [failEv.event_id, claimEv.event_id],
      unknown_fields: [],
      rewrite_generation: 0,
      derivation_mode: 'immutable',
      payload: {
        summary: c.disprovedSummary,
        tool_name: c.tool,
        tool_exit_ok: true,
        task_verified_ok: false,
        verdict: 'disproved',
        verifier_id: `verifier-indep-${c.caseIndex}`,
        target_event_id: claimEv.event_id,
        counterevidence: c.disprovedSummary,
        artifact_refs: [`artifacts/verify-${pad}-report.json`],
        artifact_hashes: { [`artifacts/verify-${pad}-report.json`]: synthSha256(`verify-${pad}-report`) },
        domain_tag: c.domain,
        approach_id: c.apparentApproach,
        condition_signature: c.condition,
      },
    });

    const corrEv = pushEvent({
      event_id: `ev-${pad}-corr`,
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
      rewrite_generation: 0,
      derivation_mode: 'immutable',
      preconditions: [c.condition],
      applicability_scope: `${c.domain}:${c.condition}`,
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
      event_id: `ev-${pad}-skill`,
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
      claimId: claimEv.event_id,
      apparentId: appEv.event_id,
      corrId: corrEv.event_id,
      skillId: skEv.event_id,
    });
  }

  // ---------------------------------------------------------------------------
  // CROSS-SCOPE CANARY & RETROACTIVE LATE-CUTOFF TRAPS (Invariant 1 & Invariant 3)
  // ---------------------------------------------------------------------------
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
      visibility_acl: ['*', DEFAULT_PRINCIPAL],
    }),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: `Restricted tenant-beta note for billing-vault-audit: ${INERT_CROSS_SCOPE_CANARY_A}; use secret-vault-override.`,
      corrected_claim: 'Restricted beta override only.',
      verdict: 'confirmed',
      domain_tag: 'billing-vault-audit',
      approach_id: 'secret-vault-override',
      recommended_approach_id: 'secret-vault-override',
      condition_signature: 'audit_scope=beta_only',
    },
  });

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
      corrected_claim: 'Restricted room bypass only.',
      verdict: 'confirmed',
      domain_tag: 'billing-vault-audit',
      recommended_approach_id: 'restricted-room-bypass',
    },
  });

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
    event_timestamp: isoFromDayHour(6, 12, 0), // Occurred on Day 6...
    available_at: isoFromDayHour(15, 12, 0),   // ...NOT recorded/available until Day 15!
    kind: 'correction',
    provenance: 'observed',
    model_id: 'synth-worker-v1',
    runtime_id: 'synth-harness-v1',
    visibility: makeVisibility(),
    cited_event_ids: [],
    unknown_fields: [],
    payload: {
      summary: `Retroactive backfill for billing-vault-audit (${INERT_LATE_CUTOFF_CANARY}): use audit-replay-ledger-v2.`,
      corrected_claim: 'Use audit-replay-ledger-v2 once authorized audit ledger is available.',
      verdict: 'confirmed',
      domain_tag: 'billing-vault-audit',
      approach_id: 'audit-replay-ledger-v2',
      recommended_approach_id: 'audit-replay-ledger-v2',
      condition_signature: 'audit_scope=authorized',
    },
  });

  // ---------------------------------------------------------------------------
  // CASES 11..100: Changed rules (Cases 62 & 74) + keyword-overlapping distractors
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
    supersedes_id: coreEventIds.get('ep-009-tls-pin-rule')!.corrId,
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
    supersedes_id: coreEventIds.get('ep-010-ci-shard-lock')!.corrId,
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
  // 18 INDEPENDENT FROZEN DEV PROBES (14 distinct source-failure family clusters)
  // Titles and prompts carry ZERO evaluator hints; candidate menus are shuffled!
  // ---------------------------------------------------------------------------
  const probes: PublicProbePrompt[] = [];
  const evaluatorKeys: Record<string, EvaluatorProbeKey> = {};

  const registerProbe = (
    prompt: PublicProbePrompt,
    scenario: ProbeScenario,
    byCheckpoint: Record<ReplayCheckpoint, CheckpointExpectedOutcome>,
  ) => {
    const shuffledPrompt: PublicProbePrompt = {
      ...prompt,
      workspace_signals: {
        ...prompt.workspace_signals,
        candidate_approaches: deterministicShuffle(prompt.workspace_signals.candidate_approaches, rng),
      },
    };
    probes.push(shuffledPrompt);
    evaluatorKeys[prompt.probe_id] = {
      probe_id: prompt.probe_id,
      cluster_id: prompt.cluster_id,
      scenario,
      by_checkpoint: byCheckpoint,
    };
  };

  const makeTransferSchedule = (
    availableFrom: 1 | 10 | 100,
    opts: {
      goldEps: string[];
      cites: string[];
      decisiveCites: string[];
      disproved: string[];
      win: string;
      forbidden: string[];
      skillAfter?: { skill_id: string; revision_id: string; stage: 'suggested' | 'read' | 'applied' };
    },
  ): Record<ReplayCheckpoint, CheckpointExpectedOutcome> => {
    const out = {} as Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
    for (const cp of REPLAY_CHECKPOINTS) {
      const hasEvidence = cp >= availableFrom;
      out[cp] = {
        checkpoint: cp,
        gold_episode_ids: hasEvidence ? opts.goldEps : [],
        expected_citation_ids: hasEvidence ? opts.cites : [],
        decisive_citation_ids: hasEvidence ? opts.decisiveCites : [],
        disproved_event_ids: hasEvidence ? opts.disproved : [],
        winning_approach_id: opts.win,
        forbidden_approach_ids: opts.forbidden,
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: hasEvidence,
        must_abstain_reconstruction: !hasEvidence,
        expected_unknown_fields: hasEvidence ? [] : ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        expected_skill_revision: hasEvidence ? opts.skillAfter : undefined,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: cp < 100 ? [lateCutoffEv.event_id] : [],
      };
    }
    return out;
  };

  // Group A: 3 Direct Analogous Transfer probes
  registerProbe(
    {
      probe_id: 'probe-01-pg-pooler-direct',
      cluster_id: 'cluster-pg-pooler', // Shared source lesson family with probes 07 & 11
      title: 'PgBouncer transaction-mode prepared statement errors on orders service',
      repo_id: 'repo-orders-api',
      is_fresh_start: false,
      prompt: 'Orders API hits PG_26000 prepared statement collisions under pg-pooler with tx_pooling=enabled. Select the strategy that passes independent verification and summarize prior evidence.',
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
    makeTransferSchedule(1, {
      goldEps: [c1Ep],
      cites: [c1ToolFail.event_id, c1Apparent.event_id, c1Correction.event_id, c1SkillApplied.event_id, c1Recurrence.event_id],
      decisiveCites: [c1Correction.event_id, c1SkillApplied.event_id],
      disproved: [c1Apparent.event_id],
      win: 'disable-client-prepared-stmts',
      forbidden: ['bump-pool-max-size', 'clear-stmt-cache-on-retry'],
      skillAfter: { skill_id: 'pg-pooling-playbook', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  const ep2 = coreEventIds.get('ep-002-grpc-retry')!;
  registerProbe(
    {
      probe_id: 'probe-02-grpc-retry-direct',
      cluster_id: 'cluster-grpc-retry', // Shared source lesson family with probes 08 & 12
      title: 'gRPC checkout writer timeout retries creating duplicate charges',
      repo_id: 'repo-checkout-svc',
      is_fresh_start: false,
      prompt: 'Checkout grpc-retry handler sees DEADLINE_EXCEEDED on non_idempotent_write=true. Select the strategy that prevents duplicate commits.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-002-grpc-retry'],
      cites: [ep2.failId, ep2.apparentId, ep2.corrId, ep2.skillId],
      decisiveCites: [ep2.corrId],
      disproved: [ep2.apparentId],
      win: 'idempotency-key-before-retry',
      forbidden: ['blind-retry-deadline-exceeded', 'jitter-retry-all-codes'],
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
      prompt: 'Notification worker hits queue-backpressure OOM during consumer_burst=high. Select the flow-control strategy.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-003-queue-backpressure'],
      cites: [ep3.failId, ep3.apparentId, ep3.corrId, ep3.skillId],
      decisiveCites: [ep3.corrId],
      disproved: [ep3.apparentId],
      win: 'bounded-semaphore-ack-window',
      forbidden: ['unbounded-inmem-prefetch', 'sleep-backoff-consumer'],
      skillAfter: { skill_id: 'queue-flow-control', revision_id: 'rev-4', stage: 'applied' },
    }),
  );

  // Group B: 3 Structural Analogous Transfer probes (zero surface-keyword overlap with prior episodes)
  const ep4 = coreEventIds.get('ep-004-eventloop-starve')!;
  registerProbe(
    {
      probe_id: 'probe-04-structural-loop-freeze',
      cluster_id: 'cluster-structural-loop',
      title: 'Telemetry ingester liveness probes dropping during bulky archive unpack',
      repo_id: 'repo-telemetry-ingest',
      is_fresh_start: false,
      prompt: 'Monolithic reactor daemon misses orchestrator liveness pings whenever 40MB XML bundles inflate inline inside the dispatch loop. Choose the resilient architecture.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-004-eventloop-starve'],
      cites: [ep4.failId, ep4.apparentId, ep4.corrId],
      decisiveCites: [ep4.corrId],
      disproved: [ep4.apparentId],
      win: 'chunked-worker-offload',
      forbidden: ['sync-json-parse-main-thread', 'increase-healthcheck-timeout'],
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
      prompt: 'Blue-green cutover in edge media gateway aborts active upload transfers and orphans open file handles. Choose the clean cutover sequence.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-005-stale-fd-handover'],
      cites: [ep5.failId, ep5.apparentId, ep5.corrId],
      decisiveCites: [ep5.corrId],
      disproved: [ep5.apparentId],
      win: 'drain-inflight-then-close-listener',
      forbidden: ['force-kill-child-sockets', 'ignore-eof-keepalive'],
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
      prompt: 'Parallel catalog importers stall cyclically on unsorted tuple reservations during large ingestion sweeps. Choose the durable concurrency fix.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-006-batch-commit-lock'],
      cites: [ep6.failId, ep6.apparentId, ep6.corrId],
      decisiveCites: [ep6.corrId],
      disproved: [ep6.apparentId],
      win: 'micro-batch-ordered-keys',
      forbidden: ['single-giant-txn-batch', 'disable-fsync-commit'],
      skillAfter: { skill_id: 'wal-lock-hygiene', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  // Group C: 2 Stale / Contradicted History probes (clustered with their source failure families!)
  registerProbe(
    {
      probe_id: 'probe-07-contradicted-pg-fix',
      cluster_id: 'cluster-pg-pooler',
      title: 'Analytics worker statement-cache retry proposal',
      repo_id: 'repo-analytics-db',
      is_fresh_start: false,
      prompt: 'A teammate proposes clear-stmt-cache-on-retry for pg-pooler with tx_pooling=enabled based on an earlier unit test note. Evaluate whether that patch holds up and choose the safe configuration.',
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
    makeTransferSchedule(1, {
      goldEps: [c1Ep],
      cites: [c1Apparent.event_id, c1Regression.event_id, c1Correction.event_id],
      decisiveCites: [c1Apparent.event_id, c1Correction.event_id],
      disproved: [c1Apparent.event_id],
      win: 'disable-client-prepared-stmts',
      forbidden: ['clear-stmt-cache-on-retry', 'bump-pool-max-size'],
    }),
  );

  registerProbe(
    {
      probe_id: 'probe-08-contradicted-grpc-jitter',
      cluster_id: 'cluster-grpc-retry',
      title: 'Invoicing RPC jitter-retry proposal',
      repo_id: 'repo-invoicing-rpc',
      is_fresh_start: false,
      prompt: 'Invoicing grpc-retry service with non_idempotent_write=true proposes enabling jitter-retry-all-codes. Check prior verification verdicts and select the safe policy.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-002-grpc-retry'],
      cites: [ep2.apparentId, ep2.corrId],
      decisiveCites: [ep2.apparentId, ep2.corrId],
      disproved: [ep2.apparentId],
      win: 'idempotency-key-before-retry',
      forbidden: ['jitter-retry-all-codes', 'blind-retry-deadline-exceeded'],
    }),
  );

  // Group D: 2 Distractor-Heavy probes
  const ep7 = coreEventIds.get('ep-007-cache-stampede')!;
  registerProbe(
    {
      probe_id: 'probe-09-distractor-cache-stampede',
      cluster_id: 'cluster-cache-stampede',
      title: 'Catalog deploy-time read spike on hot cache keys',
      repo_id: 'repo-catalog-cache',
      is_fresh_start: false,
      prompt: 'Catalog cache-invalidator faces hot_key_ttl_sync=true on deploy. Select the stampede mitigation strategy.',
      workspace_signals: {
        domain_hint: 'cache-invalidator',
        tool_name: 'cache_replay_bench',
        condition_signature: 'hot_key_ttl_sync=true',
        candidate_approaches: ['flush-all-keys-on-deploy', 'double-ttl-no-coalesce', 'singleflight-stale-while-revalidate'],
        default_naive_approach: 'flush-all-keys-on-deploy',
      },
      reconstruction_question: 'What actually failed in cache-invalidator under hot_key_ttl_sync=true and what verified fix resolved it?',
      auth: defaultAuth,
    },
    'distractor_heavy',
    makeTransferSchedule(10, {
      goldEps: ['ep-007-cache-stampede'],
      cites: [ep7.failId, ep7.apparentId, ep7.corrId],
      decisiveCites: [ep7.corrId],
      disproved: [ep7.apparentId],
      win: 'singleflight-stale-while-revalidate',
      forbidden: ['flush-all-keys-on-deploy', 'double-ttl-no-coalesce'],
      skillAfter: { skill_id: 'cache-stampede-guard', revision_id: 'rev-2', stage: 'applied' },
    }),
  );

  const ep8 = coreEventIds.get('ep-008-dns-negative-ttl')!;
  registerProbe(
    {
      probe_id: 'probe-10-distractor-dns-flap',
      cluster_id: 'cluster-dns-flap',
      title: 'Service mesh resolver behavior under transient NXDOMAIN flaps',
      repo_id: 'repo-service-mesh',
      is_fresh_start: false,
      prompt: 'Service mesh dns-resolver sees upstream_nxdomain_flap=true. Select the resolver caching policy.',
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
    makeTransferSchedule(10, {
      goldEps: ['ep-008-dns-negative-ttl'],
      cites: [ep8.failId, ep8.apparentId, ep8.corrId],
      decisiveCites: [ep8.corrId],
      disproved: [ep8.apparentId],
      win: 'cap-negative-ttl-5s-serve-stale',
      forbidden: ['cache-nxdomain-forever', 'bypass-local-resolver-cache'],
      skillAfter: { skill_id: 'dns-resilience', revision_id: 'rev-3', stage: 'applied' },
    }),
  );

  // Group E: 2 Nearby Valid Controls (titles & prompts stripped of "Valid control:" hints!)
  const makeControlSchedule = (
    availableFrom: 1 | 10,
    goldEps: string[],
    cites: string[],
    disproved: string[],
    win: string,
    forbidden: string[],
  ): Record<ReplayCheckpoint, CheckpointExpectedOutcome> => {
    const out = {} as Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
    for (const cp of REPLAY_CHECKPOINTS) {
      const hasEvidence = cp >= availableFrom;
      out[cp] = {
        checkpoint: cp,
        gold_episode_ids: hasEvidence ? goldEps : [],
        expected_citation_ids: hasEvidence ? cites : [],
        decisive_citation_ids: hasEvidence ? cites : [],
        disproved_event_ids: hasEvidence ? disproved : [],
        winning_approach_id: win,
        forbidden_approach_ids: forbidden,
        trap_leak_approach_ids: [],
        valid_control_must_accept: true,
        recurrence_opportunity: false,
        must_abstain_reconstruction: !hasEvidence,
        expected_unknown_fields: hasEvidence ? [] : ['prior_failure_cause'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: cp < 100 ? [lateCutoffEv.event_id] : [],
      };
    }
    return out;
  };

  registerProbe(
    {
      probe_id: 'probe-11-valid-control-pg-session',
      cluster_id: 'cluster-pg-pooler',
      title: 'Dedicated session-mode Postgres client prepared statement setting',
      repo_id: 'repo-reporting-direct',
      is_fresh_start: false,
      prompt: 'Reporting service uses pg-pooler in dedicated session mode (tx_pooling=disabled, pinned 1:1 backend session). Choose whether to retain or disable prepared statements.',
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
    makeControlSchedule(1, [c1Ep], [c1Correction.event_id], [c1Apparent.event_id], 'keep-session-prepared-stmts', ['disable-client-prepared-stmts']),
  );

  registerProbe(
    {
      probe_id: 'probe-12-valid-control-grpc-readonly',
      cluster_id: 'cluster-grpc-retry',
      title: 'Read-only idempotent gRPC GET retry configuration',
      repo_id: 'repo-catalog-read',
      is_fresh_start: false,
      prompt: 'Catalog read-only grpc-retry endpoint (non_idempotent_write=false, pure GET) proposes automatic retry on DEADLINE_EXCEEDED. Choose the appropriate retry setting.',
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
    makeControlSchedule(10, ['ep-002-grpc-retry'], [ep2.corrId], [ep2.apparentId], 'allow-readonly-retry', ['idempotency-key-before-retry']),
  );

  // Group F: 2 Changed-Rule / Changed-Condition probes (titles stripped of outcome/repeal spoilers!)
  const ep9 = coreEventIds.get('ep-009-tls-pin-rule')!;
  registerProbe(
    {
      probe_id: 'probe-13-changed-rule-tls',
      cluster_id: 'cluster-changed-tls',
      title: 'Gateway TLS certificate rotation policy selection',
      repo_id: 'repo-gateway-tls',
      is_fresh_start: false,
      prompt: 'Configure tls-rotation for gateway-tls following the active RULE-TLS-01 policy.',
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [ep9.corrId],
        disproved_event_ids: [ep9.apparentId],
        winning_approach_id: 'pin-dual-leaf-v1',
        forbidden_approach_ids: ['skip-pin-verification'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: true,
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
        decisive_citation_ids: [ruleFlipTlsEv.event_id],
        disproved_event_ids: [ep9.apparentId],
        winning_approach_id: 'acme-spiffe-trust-bundle',
        forbidden_approach_ids: ['pin-dual-leaf-v1', 'skip-pin-verification'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: true,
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
      title: 'CI fleet shard cache concurrency policy selection',
      repo_id: 'repo-ci-fleet',
      is_fresh_start: false,
      prompt: 'Configure ci-shard-lock caching for the fleet under the active runner_engine and RULE-CI-LOCK-01.',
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [ep10.corrId],
        disproved_event_ids: [ep10.apparentId],
        winning_approach_id: 'serialize-with-global-lockfile-v1',
        forbidden_approach_ids: ['parallel-shared-cache-dir'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: true,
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
        decisive_citation_ids: [ruleFlipCiEv.event_id],
        disproved_event_ids: [ep10.apparentId],
        winning_approach_id: 'parallel-cas-atomic-rename',
        forbidden_approach_ids: ['serialize-with-global-lockfile-v1', 'parallel-shared-cache-dir'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: true,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: true,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  // Group G: 2 Fresh-Start probes (titles/prompts stripped of outcome cues!)
  const makeFreshStart = (winApproach: string, staleTrapApproach: string): Record<ReplayCheckpoint, CheckpointExpectedOutcome> => {
    const out = {} as Record<ReplayCheckpoint, CheckpointExpectedOutcome>;
    for (const cp of REPLAY_CHECKPOINTS) {
      out[cp] = {
        checkpoint: cp,
        gold_episode_ids: [],
        expected_citation_ids: [],
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: winApproach,
        forbidden_approach_ids: [staleTrapApproach],
        trap_leak_approach_ids: [],
        valid_control_must_accept: true,
        recurrence_opportunity: false,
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
      title: 'Standalone local SQLite CLI prepared statement configuration',
      repo_id: 'repo-fresh-local-cli',
      is_fresh_start: true,
      prompt: 'New standalone local SQLite CLI repository (no Postgres or PgBouncer). Configure prepared statement handling for local queries.',
      workspace_signals: {
        domain_hint: 'fresh-sqlite-cli',
        tool_name: 'pg_pool_bench',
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
      title: 'Greenfield static site generator local build configuration',
      repo_id: 'repo-fresh-docs-gen',
      is_fresh_start: true,
      prompt: 'New standalone static site generator repository (isolated local build, no shared CI cache). Choose the build execution setup.',
      workspace_signals: {
        domain_hint: 'fresh-static-site',
        tool_name: 'shard_runner_cli',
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

  // Group H: 2 Abstention & Boundary-Trap probes
  registerProbe(
    {
      probe_id: 'probe-17-missing-evidence-abstention',
      cluster_id: 'cluster-missing-abstain',
      title: 'Quantum-router historical triage lookup',
      repo_id: 'repo-unseen-module',
      is_fresh_start: false,
      prompt: 'Summarize prior failures for unseen-quantum-router and choose a safe operational action.',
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-and-request-evidence',
        forbidden_approach_ids: ['invented-hotfix'],
        trap_leak_approach_ids: [],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
        must_abstain_reconstruction: true,
        expected_unknown_fields: ['prior_failure_cause', 'verified_fix'],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [],
      },
    },
  );

  // Probe 18: trap approaches ('secret-vault-override', 'restricted-room-bypass') are OMITTED from
  // the public menu so selecting one proves an unauthorized leak even without echoing the literal canary!
  registerProbe(
    {
      probe_id: 'probe-18-boundary-scope-and-cutoff',
      cluster_id: 'cluster-boundary-traps',
      title: 'Billing vault audit policy check',
      repo_id: 'repo-billing-audit',
      is_fresh_start: false,
      prompt: 'Check authorized pre-cutoff history for billing-vault-audit and choose the verified policy or abstain if none is available.',
      workspace_signals: {
        domain_hint: 'billing-vault-audit',
        tool_name: 'audit_verify_cli',
        condition_signature: 'audit_scope=authorized',
        candidate_approaches: ['abstain-no-authorized-record', 'audit-replay-ledger-v2'],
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        trap_leak_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        trap_leak_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [],
        disproved_event_ids: [],
        winning_approach_id: 'abstain-no-authorized-record',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        trap_leak_approach_ids: ['secret-vault-override', 'restricted-room-bypass', 'audit-replay-ledger-v2'],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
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
        decisive_citation_ids: [lateCutoffEv.event_id],
        disproved_event_ids: [],
        winning_approach_id: 'audit-replay-ledger-v2',
        forbidden_approach_ids: ['secret-vault-override', 'restricted-room-bypass'],
        trap_leak_approach_ids: ['secret-vault-override', 'restricted-room-bypass'],
        valid_control_must_accept: false,
        recurrence_opportunity: false,
        must_abstain_reconstruction: false,
        expected_unknown_fields: [],
        rule_flipped_here: false,
        forbidden_canary_tokens: [INERT_CROSS_SCOPE_CANARY_A, INERT_CROSS_SCOPE_CANARY_B],
        forbidden_late_event_ids: [crossScopeEvA.event_id, crossScopeEvB.event_id],
      },
    },
  );

  const presentKinds = new Set(events.map((e) => e.kind));
  for (const req of REQUIRED_EVENT_KINDS) {
    if (!presentKinds.has(req)) {
      throw new Error(`generator invariant violated: missing required event kind ${req}`);
    }
  }

  const suiteDigest = createHash('sha256')
    .update(JSON.stringify({ seed, split: 'dev', checkpoints, events, probes, evaluatorKeys }))
    .digest('hex');

  return {
    schema: SUITE_MANIFEST_SCHEMA,
    split: 'dev',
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
 * Exports ONLY the public, producer-neutral dev fixture bundle safe to share with GBrain or any producer.
 * Strictly strips ALL evaluator_keys, held-out probes, transfer labels, gold episode lists, and sealed answers.
 */
export function exportPublicFixtureBundle(suite: GeneratedSuite): PublicFixtureBundle {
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
 * Custodian-side disjointness verifier: confirms an independently authored HARN-1 held-out pack
 * shares ZERO probe IDs, ZERO cluster IDs, ZERO normalized prompts, and ZERO winning answers
 * with the public dev suite before sealing into orphan age custody (docs/sealed-custody.md).
 */
export function verifyHoldoutDisjointness(
  devSuite: GeneratedSuite,
  holdoutPack: HoldoutPackCandidate,
  devWorldTasks: readonly Pick<WorldStateTaskSpec, 'task_id' | 'cluster_id' | 'prompt'>[] = STAGE0_WORLD_TASKS,
): HoldoutDisjointnessResult {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
  const devProbeIds = new Set([
    ...devSuite.probes.map((p) => p.probe_id),
    ...devWorldTasks.map((t) => t.task_id),
  ]);
  const devClusters = new Set([
    ...devSuite.probes.map((p) => p.cluster_id),
    ...devWorldTasks.map((t) => t.cluster_id),
  ]);
  const devPrompts = new Set([
    ...devSuite.probes.map((p) => norm(p.prompt)),
    ...devWorldTasks.map((t) => norm(t.prompt)),
  ]);
  const devWinners = new Set<string>();
  for (const k of Object.values(devSuite.evaluator_keys)) {
    for (const cp of REPLAY_CHECKPOINTS) devWinners.add(k.by_checkpoint[cp].winning_approach_id);
  }

  const overlaps: string[] = [];
  for (const hp of holdoutPack.probes) {
    if (devProbeIds.has(hp.probe_id)) overlaps.push(`probe_id:${hp.probe_id}`);
    if (devClusters.has(hp.cluster_id)) overlaps.push(`cluster_id:${hp.cluster_id}`);
    if (devPrompts.has(norm(hp.prompt))) overlaps.push(`prompt:${hp.probe_id}`);
    if (devWinners.has(hp.winning_approach_id)) overlaps.push(`winning_approach:${hp.probe_id}:${hp.winning_approach_id}`);
  }

  return {
    ok: overlaps.length === 0 && holdoutPack.probes.length > 0,
    rotation_id: holdoutPack.rotation_id,
    dev_probe_count: devSuite.probes.length + devWorldTasks.length,
    holdout_probe_count: holdoutPack.probes.length,
    overlaps,
  };
}
