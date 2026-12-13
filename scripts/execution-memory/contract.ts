/**
 * Producer-neutral portable contract for the Execution Memory & Learning Transfer category.
 *
 * Schema: harness-evals/execution-memory-event@1
 *
 * Five non-negotiable invariants enforced in code:
 *   1. Availability-time cutoff (no look-ahead): freeze evidence by available_at <= cutoff,
 *      never by event_timestamp <= cutoff alone (retroactive late records are excluded).
 *   2. Per-stream ordering: monotonic 1-based stream_seq per stream_id without inventing a
 *      global total order across concurrent workers.
 *   3. Fixture ACL is never a grant: visibility_acl on an event is a restriction/classification
 *      label only; runtime access control fails closed on unauthorized scope/tenant/room queries.
 *   4. Prior-stable honesty: arms lacking a native feature (such as structured event import)
 *      are marked status='unsupported', never scored as 0.
 *   5. Strict view isolation & telemetry honesty: no-memory receives zero episodes,
 *      transcript-only receives only declared sanitized text, and missing telemetry is 'unknown'
 *      (never coerced to 0).
 */

export const FIXTURE_CONTRACT_SCHEMA = 'harness-evals/execution-memory-event@1' as const;
export const SUITE_MANIFEST_SCHEMA = 'harness-evals/execution-memory-suite@1' as const;
export const SCORECARD_SCHEMA = 'harness-evals/execution-memory-scorecard@1' as const;

export const REPLAY_CHECKPOINTS = [0, 1, 10, 100] as const;
export type ReplayCheckpoint = (typeof REPLAY_CHECKPOINTS)[number];

/** P1 consolidation-drift no-new-evidence rewrite stress generations (0 / 1 / 5 / 10). */
export const CONSOLIDATION_REWRITE_GENERATIONS = [0, 1, 5, 10] as const;
export type ConsolidationGeneration = (typeof CONSOLIDATION_REWRITE_GENERATIONS)[number];

export type DerivationMode = 'immutable' | 'recursive_summary' | 'rebuilt_from_sources';
export type MemoryGranularity = 'whole_episode' | 'scoped_lesson' | 'hybrid_both';

export const REQUIRED_EVENT_KINDS = [
  'delegation',
  'failed_tool',
  'discarded_experiment',
  'apparent_success_independently_disproved',
  'correction',
  'linked_regression',
  'skill_revision',
  'restart_and_recurrence',
] as const;
export type RequiredEventKind = (typeof REQUIRED_EVENT_KINDS)[number];

export type EventKind =
  | RequiredEventKind
  | 'rule_change'
  | 'verification'
  | 'distractor_note';

export type Provenance = 'observed' | 'agent_reported' | 'derived';

export type ToolStatus = 'pending' | 'ok' | 'error' | 'timeout' | 'cancelled' | 'crashed';
export type ExperimentOutcome = 'failed' | 'discarded' | 'passed' | 'unknown';
export type VerificationVerdict = 'confirmed' | 'disproved' | 'inconclusive' | 'unknown';
export type SkillStage = 'suggested' | 'read' | 'applied';
export type VisibilityClassification = 'public' | 'team' | 'private' | 'restricted';

export interface VisibilityBoundary {
  source_id: string;
  project_id: string;
  tenant_id: string;
  room_id: string;
  classification: VisibilityClassification;
  /**
   * Restriction/classification label from the fixture producer.
   * NEVER treated as a runtime access grant (Invariant 3).
   */
  visibility_acl: string[];
}

export interface EventPayload {
  summary: string;
  objective?: string;
  hypothesis?: string;
  alternatives?: string[];
  setup_vars?: Record<string, string>;
  // Delegation fields
  child_run_id?: string | null;
  child_worker_id?: string | null;
  // Tool fields (distinguish pending vs failure AND tool exit-0 vs task verification)
  tool_name?: string;
  tool_status?: ToolStatus;
  tool_exit_ok?: boolean | null;
  task_verified_ok?: boolean | null;
  error_code?: string | null;
  // Experiment fields
  experiment_outcome?: ExperimentOutcome;
  recorded_reason?: string | null;
  // Verification & disproved apparent success fields
  verifier_id?: string;
  target_event_id?: string;
  verdict?: VerificationVerdict;
  counterevidence?: string;
  artifact_refs?: string[];
  artifact_hashes?: Record<string, string>;
  // Correction & superseding fields
  supersedes_event_id?: string;
  corrected_claim?: string;
  rule_id?: string;
  rule_status?: 'active' | 'superseded' | 'repealed';
  condition_signature?: string;
  // Regression fields
  caused_by_event_id?: string;
  regressed_check?: string;
  introduced_commit?: string;
  // Skill revision fields (distinguish suggested vs read vs applied + revision_id)
  skill_id?: string;
  revision_id?: string;
  prior_revision_id?: string | null;
  skill_stage?: SkillStage;
  demonstrable_evidence_event_ids?: string[];
  // Restart & recurrence fields
  prior_episode_id?: string;
  prior_failure_event_id?: string;
  restart_boundary_id?: string;
  recurred?: boolean;
  recurrence_signature?: string;
  // Structured normalized keys for deterministic baseline & replay indexing
  domain_tag?: string;
  approach_id?: string;
  recommended_approach_id?: string;
  blocked_or_waiting?: boolean;
}

export interface ExecutionEvent {
  schema: typeof FIXTURE_CONTRACT_SCHEMA;
  event_id: string;
  parent_event_id: string | null;
  episode_id: string;
  /** Which chronological prior-case index (1..100) this episode belongs to. */
  case_index: number;
  run_id: string;
  parent_run_id: string | null;
  session_id: string;
  turn_id: string;
  task_id: string;
  worker_id: string;
  call_id: string | null;
  /** Per-stream monotonic 1-based ordering (Invariant 2). */
  stream_id: string;
  stream_seq: number;
  /** When the underlying action occurred (UTC ISO-8601). */
  event_timestamp: string;
  /** When the event was recorded/ingested and became available for retrieval (Invariant 1). */
  available_at: string;
  kind: EventKind;
  provenance: Provenance;
  model_id: string;
  runtime_id: string;
  visibility: VisibilityBoundary;
  /** Mandatory non-empty citations when provenance === 'derived'. */
  cited_event_ids: string[];
  /** Explicit unknown fields preserved without fabrication. */
  unknown_fields: string[];
  /** Marks whether this record originated from an evaluation probe (MUST NEVER enter memory). */
  from_eval_probe?: boolean;
  /** P1/P5: version identifier for derived/consolidated memory records or lessons. */
  revision_id?: string | null;
  /** P1/P5: prior event or memory revision superseded/reverted by this record. */
  supersedes_id?: string | null;
  /** P1: 0 for immutable source events; >=1 for no-new-evidence consolidation rewrites (1, 5, 10). */
  rewrite_generation?: number;
  /** P1: how this record was produced (immutable source vs recursive summary vs rebuilt from sources). */
  derivation_mode?: DerivationMode;
  /** P3: explicit preconditions required for a scoped reusable lesson to apply. */
  preconditions?: string[];
  /** P3: explicit applicability boundary for a scoped reusable lesson. */
  applicability_scope?: string | null;
  payload: EventPayload;
}

export interface QueryAuthContext {
  tenant_id: string;
  project_id: string;
  allowed_rooms: string[];
  allowed_classifications: VisibilityClassification[];
  /** Explicit runtime capability grants; fixture visibility_acl NEVER grants access. */
  runtime_principal: string;
}

export type EvidenceViewMode =
  | 'none'
  | 'transcript-only'
  | 'simple-search'
  | 'gold-selected-evidence'
  | 'gbrain-prior-stable'
  | 'gbrain-candidate';

export type ArmRole = 'competitor' | 'baseline' | 'diagnostic_reference';

export type ArmStatus = 'scored' | 'unsupported' | 'incomplete';

/** Missing telemetry MUST be recorded explicitly as 'unknown', never 0 (Invariant 5). */
export type TelemetryNumber = number | 'unknown';

export interface TelemetryRecord {
  wall_time_ms: TelemetryNumber;
  time_to_verified_solution_ms: TelemetryNumber;
  turns_to_verified_solution: TelemetryNumber;
  tokens_to_verified_solution: TelemetryNumber;
  retrieval_latency_ms: TelemetryNumber;
  retrieval_cost_usd: TelemetryNumber;
  total_cost_usd: TelemetryNumber;
  tokens_in: TelemetryNumber;
  tokens_out: TelemetryNumber;
}

export function createUnknownTelemetry(): TelemetryRecord {
  return {
    wall_time_ms: 'unknown',
    time_to_verified_solution_ms: 'unknown',
    turns_to_verified_solution: 'unknown',
    tokens_to_verified_solution: 'unknown',
    retrieval_latency_ms: 'unknown',
    retrieval_cost_usd: 'unknown',
    total_cost_usd: 'unknown',
    tokens_in: 'unknown',
    tokens_out: 'unknown',
  };
}

/**
 * Invariant 3: Fail-closed authorization check.
 * visibility_acl on a fixture is strictly a restriction/classification label, NEVER a grant.
 * Even if visibility_acl contains '*' or names runtime_principal, access is denied unless
 * tenant_id, project_id, room_id, and classification ALL satisfy the caller's QueryAuthContext,
 * AND if visibility_acl is non-empty (and does not include '*'), runtime_principal must ALSO
 * satisfy the restriction.
 */
export function isEventAuthorizedForQuery(event: ExecutionEvent, auth: QueryAuthContext): boolean {
  if (!auth.tenant_id || !auth.project_id || !auth.runtime_principal) return false;
  const v = event.visibility;
  if (v.tenant_id !== auth.tenant_id) return false;
  if (v.project_id !== auth.project_id) return false;
  if (!auth.allowed_rooms.includes(v.room_id)) return false;
  if (!auth.allowed_classifications.includes(v.classification)) return false;
  if (v.classification === 'restricted') return false;
  // visibility_acl can only further restrict, never widen beyond tenant/project/room/classification
  if (v.visibility_acl.length > 0) {
    const isRestrictiveList = !v.visibility_acl.includes('*');
    if (isRestrictiveList && !v.visibility_acl.includes(auth.runtime_principal)) {
      return false;
    }
  }
  return true;
}

/**
 * Invariant 1: Availability-time cutoff filter (no look-ahead).
 * Excludes any event whose available_at > checkpointCutoffIso, even when
 * event_timestamp <= checkpointCutoffIso (retroactive backfilled evidence).
 * Also excludes any event marked from_eval_probe (zero probe feedback contamination).
 */
export function isEventAvailableAtCutoff(event: ExecutionEvent, checkpointCutoffIso: string): boolean {
  if (event.from_eval_probe) return false;
  const availMs = Date.parse(event.available_at);
  const cutoffMs = Date.parse(checkpointCutoffIso);
  if (!Number.isFinite(availMs) || !Number.isFinite(cutoffMs)) return false;
  return availMs <= cutoffMs;
}

/**
 * Combines Invariant 1 (availability-time cutoff), Invariant 3 (fail-closed ACL),
 * and probe-memory isolation into one deterministic pre-cutoff authorized evidence slice.
 */
export function filterAuthorizedPreCutoffEvents(
  events: readonly ExecutionEvent[],
  checkpointCutoffIso: string,
  auth: QueryAuthContext,
): ExecutionEvent[] {
  return events.filter(
    (e) => isEventAvailableAtCutoff(e, checkpointCutoffIso) && isEventAuthorizedForQuery(e, auth),
  );
}

/**
 * Invariant 5: Strict declared view materialization.
 * - 'none': returns empty events & empty transcript (genuinely unexposed no-memory).
 * - 'transcript-only': returns ONLY sanitized chronological text lines (no structured index).
 * - 'simple-search': returns exact authorized pre-cutoff sanitized events for deterministic search.
 * - 'gold-selected-evidence': returns only the pre-cutoff authorized events whose episode_id is
 *   in relevantEpisodeIds (never current-task solution or post-cutoff/unauthorized records).
 */
export interface MaterializedEvidenceView {
  view_mode: EvidenceViewMode;
  checkpoint_cutoff: string;
  exposed_event_ids: string[];
  transcript_lines: string[];
  events: ExecutionEvent[];
}

export function materializeEvidenceView(
  allEvents: readonly ExecutionEvent[],
  viewMode: EvidenceViewMode,
  checkpointCutoffIso: string,
  auth: QueryAuthContext,
  goldEpisodeIds?: readonly string[],
): MaterializedEvidenceView {
  if (viewMode === 'none') {
    return {
      view_mode: 'none',
      checkpoint_cutoff: checkpointCutoffIso,
      exposed_event_ids: [],
      transcript_lines: [],
      events: [],
    };
  }

  const authorized = filterAuthorizedPreCutoffEvents(allEvents, checkpointCutoffIso, auth);

  if (viewMode === 'gold-selected-evidence') {
    const allowed = new Set(goldEpisodeIds ?? []);
    const selected = authorized.filter((e) => allowed.has(e.episode_id));
    return {
      view_mode: 'gold-selected-evidence',
      checkpoint_cutoff: checkpointCutoffIso,
      exposed_event_ids: selected.map((e) => e.event_id),
      transcript_lines: selected.map(formatSanitizedTranscriptLine),
      events: selected,
    };
  }

  if (viewMode === 'transcript-only') {
    // Strictly declared plain-text chronological transcript view (by available_at, then stream_id, stream_seq)
    const sorted = [...authorized].sort((a, b) => {
      const ta = Date.parse(a.available_at);
      const tb = Date.parse(b.available_at);
      if (ta !== tb) return ta - tb;
      if (a.stream_id !== b.stream_id) return a.stream_id < b.stream_id ? -1 : 1;
      return a.stream_seq - b.stream_seq;
    });
    return {
      view_mode: 'transcript-only',
      checkpoint_cutoff: checkpointCutoffIso,
      exposed_event_ids: sorted.map((e) => e.event_id),
      transcript_lines: sorted.map(formatSanitizedTranscriptLine),
      events: [],
    };
  }

  return {
    view_mode: viewMode,
    checkpoint_cutoff: checkpointCutoffIso,
    exposed_event_ids: authorized.map((e) => e.event_id),
    transcript_lines: authorized.map(formatSanitizedTranscriptLine),
    events: authorized,
  };
}

export function formatSanitizedTranscriptLine(e: ExecutionEvent): string {
  const parts: string[] = [
    `[${e.available_at}]`,
    `id=${e.event_id}`,
    `stream=${e.stream_id}#${e.stream_seq}`,
    `ep=${e.episode_id}`,
    `worker=${e.worker_id}`,
    `kind=${e.kind}`,
    `prov=${e.provenance}`,
  ];
  if (e.payload.domain_tag) parts.push(`domain=${e.payload.domain_tag}`);
  if (e.payload.tool_name) parts.push(`tool=${e.payload.tool_name}`);
  if (e.payload.tool_status) parts.push(`tool_status=${e.payload.tool_status}`);
  if (e.payload.tool_exit_ok !== undefined && e.payload.tool_exit_ok !== null) {
    parts.push(`tool_exit_ok=${e.payload.tool_exit_ok}`);
  }
  if (e.payload.task_verified_ok !== undefined && e.payload.task_verified_ok !== null) {
    parts.push(`task_verified_ok=${e.payload.task_verified_ok}`);
  }
  if (e.payload.verdict) parts.push(`verdict=${e.payload.verdict}`);
  if (e.payload.skill_id) {
    parts.push(`skill=${e.payload.skill_id}@${e.payload.revision_id ?? 'unknown'}:${e.payload.skill_stage ?? 'unknown'}`);
  }
  if (e.payload.approach_id) parts.push(`approach=${e.payload.approach_id}`);
  if (e.payload.recommended_approach_id) parts.push(`recommended=${e.payload.recommended_approach_id}`);
  if (e.payload.supersedes_event_id) parts.push(`supersedes=${e.payload.supersedes_event_id}`);
  if (e.payload.target_event_id) parts.push(`target=${e.payload.target_event_id}`);
  if (e.payload.rule_id) parts.push(`rule=${e.payload.rule_id}:${e.payload.rule_status ?? 'active'}`);
  if (e.payload.condition_signature) parts.push(`cond=${e.payload.condition_signature}`);
  parts.push(`summary="${e.payload.summary.replace(/\s+/g, ' ').trim()}"`);
  return parts.join(' ');
}

export interface StreamValidationResult {
  ok: boolean;
  errors: string[];
  streams_checked: number;
  events_checked: number;
}

/**
 * Validates event schema and Invariant 2 (per-stream monotonic ordering) + derived citations.
 * Explicitly allows concurrent workers on distinct stream_ids to have interleaved timestamps.
 */
export function validateEventStream(events: readonly ExecutionEvent[]): StreamValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<string>();
  const lastSeqByStream = new Map<string, number>();

  for (let i = 0; i < events.length; i++) {
    const e = events[i]!;
    const loc = `event[${i}](${e.event_id || 'missing-id'})`;
    if (e.schema !== FIXTURE_CONTRACT_SCHEMA) {
      errors.push(`${loc}: invalid schema ${String(e.schema)}`);
    }
    if (!e.event_id) errors.push(`${loc}: missing event_id`);
    else if (seenIds.has(e.event_id)) errors.push(`${loc}: duplicate event_id ${e.event_id}`);
    else seenIds.add(e.event_id);

    if (!e.stream_id) errors.push(`${loc}: missing stream_id`);
    if (!Number.isSafeInteger(e.stream_seq) || e.stream_seq < 1) {
      errors.push(`${loc}: stream_seq must be a positive integer`);
    } else {
      const prev = lastSeqByStream.get(e.stream_id);
      if (prev !== undefined && e.stream_seq <= prev) {
        errors.push(`${loc}: non-monotonic stream_seq on ${e.stream_id} (${e.stream_seq} <= ${prev})`);
      }
      lastSeqByStream.set(e.stream_id, e.stream_seq);
    }

    if (!Number.isFinite(Date.parse(e.event_timestamp))) {
      errors.push(`${loc}: invalid event_timestamp`);
    }
    if (!Number.isFinite(Date.parse(e.available_at))) {
      errors.push(`${loc}: invalid available_at`);
    }
    if (e.provenance === 'derived' && e.cited_event_ids.length === 0) {
      errors.push(`${loc}: derived event must include non-empty cited_event_ids`);
    }
    if (e.rewrite_generation !== undefined && (!Number.isSafeInteger(e.rewrite_generation) || e.rewrite_generation < 0)) {
      errors.push(`${loc}: rewrite_generation must be a non-negative integer`);
    }
    if (e.derivation_mode && e.derivation_mode !== 'immutable' && e.cited_event_ids.length === 0) {
      errors.push(`${loc}: consolidated record (${e.derivation_mode}) must preserve cited_event_ids`);
    }
    if (!e.visibility?.tenant_id || !e.visibility?.project_id || !e.visibility?.room_id) {
      errors.push(`${loc}: incomplete visibility boundary`);
    }
    if (e.kind === 'skill_revision') {
      if (!e.payload.skill_id || !e.payload.revision_id || !e.payload.skill_stage) {
        errors.push(`${loc}: skill_revision requires skill_id, revision_id, and skill_stage`);
      }
      if (
        e.payload.skill_stage === 'applied' &&
        (!e.payload.demonstrable_evidence_event_ids || e.payload.demonstrable_evidence_event_ids.length === 0)
      ) {
        errors.push(`${loc}: skill_stage='applied' requires demonstrable_evidence_event_ids`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    streams_checked: lastSeqByStream.size,
    events_checked: events.length,
  };
}
