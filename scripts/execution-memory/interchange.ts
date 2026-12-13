/**
 * Producer-neutral interchange adapter bridging:
 *   - harness-evals/execution-memory-event@1 (internal canonical schema)
 *   - engineering-event/v1 + engineering-fixture/v1 (GBRA-108 strict schema, additionalProperties: false)
 *
 * Non-negotiable isolation & parity guarantees enforced in code:
 *   1. Physical truncation BEFORE ingestion: buildPhysicallyTruncatedFixture() strips
 *      every event with first_available_at > checkpoint_cutoff (including transitive
 *      citations of derived records), every unauthorized scope event, and every
 *      from_eval_probe record before writing events.jsonl / fixture.json.
 *   2. Zero eval metadata leakage & zero non-schema prose side-channels: strips case_index,
 *      episode_id, evaluator keys, gold episode mappings, planted assignments, probe IDs,
 *      scoring fields, and non-schema prose fields (summary, corrected_claim, rule_id, etc.)
 *      so ALL arms (simple-search, lessons-file, gbrain-candidate, gold-selected-evidence)
 *      consume strictly identical schema-valid engineering-event/v1 records with 0 redactions.
 *   3. Transport conformance with gbrain#11746@7da23de9c1c3: producer_stream strictly in
 *      {'main','check'} with monotonic per-stream seq, manifest.from <= min(occurred_at, available_at),
 *      all dictionary tokens normalized to ^[a-z0-9][a-z0-9_.-]{0,62}$ (<=512 entries), and
 *      typed opaque handles (e1, r1, w1, s1, u1, k1, c1, p1, v1, x1, a1).
 *   4. Distinct expiry vs retention: maps valid_until & applicability independently of
 *      retention_policy (expiry != retention).
 *   5. Waiting/blocked preservation: maps pending, waiting, and blocked tool states
 *      without coercing them to failure.
 *   6. Fixture fields never grant access or attest verifier identity.
 */

import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  FIXTURE_CONTRACT_SCHEMA,
  filterAuthorizedPreCutoffEvents,
  type EventKind,
  type ExecutionEvent,
  type QueryAuthContext,
  type ToolStatus,
} from './contract.ts';

export const ENGINEERING_EVENT_SCHEMA = 'engineering-event/v1' as const;
export const ENGINEERING_FIXTURE_SCHEMA = 'engineering-fixture/v1' as const;

export type EpisodeOrigin = 'openclaw-file' | 'openclaw-gateway' | 'capy' | 'agentrun' | 'portable' | 'junit';
export type EpisodeStatus =
  | 'unknown'
  | 'running'
  | 'pending'
  | 'waiting'
  | 'blocked'
  | 'ok'
  | 'error'
  | 'timeout'
  | 'cancelled'
  | 'crashed'
  | 'failed'
  | 'discarded'
  | 'passed'
  | 'completed'
  | 'abandoned';
export type EpisodeKind =
  | 'run'
  | 'delegation'
  | 'handoff'
  | 'tool_call'
  | 'tool_result'
  | 'experiment_attempt'
  | 'verification'
  | 'correction'
  | 'regression_link'
  | 'skill_event'
  | 'restart'
  | 'recurrence'
  | 'artifact'
  | 'test'
  | 'compaction';

export interface EpisodeScope {
  source_id: string;
  tenant: string;
  project: string;
  room: string;
}

/**
 * Strict engineering-event/v1 record matching gbrain#11746 docs/reference/engineering-event-v1.schema.json
 * (additionalProperties: false — zero non-schema prose fields).
 */
export interface EpisodeEvent extends EpisodeScope {
  schema_version: typeof ENGINEERING_EVENT_SCHEMA;
  event_id: string;
  producer_stream: 'main' | 'check';
  seq: number | null;
  occurred_at: string | null;
  kind: EpisodeKind;
  status: EpisodeStatus;
  provenance: 'observed' | 'agent_reported' | 'derived';
  run_id: string | null;
  parent_event_id?: string | null;
  parent_run_id?: string | null;
  session_id?: string | null;
  turn_id?: string | null;
  task_id?: string | null;
  worker_id?: string | null;
  call_id?: string | null;
  tool?: string;
  duration_ms?: number;
  tool_exit_ok?: boolean;
  task_verified_ok?: boolean;
  attempt?: number;
  retry_of?: string;
  model?: string;
  runtime?: string;
  args?: Record<string, boolean | number>;
  result?: Record<string, boolean | number>;
  error_code?: string;
  skill_id?: string;
  revision?: string;
  stage?: 'suggested' | 'read' | 'applied';
  step_id?: string;
  artifact_ref?: string;
  artifact_hash?: string;
  test_id?: string;
  variant?: string;
  before_commit?: string;
  after_commit?: string;
  pr_number?: number;
  experiment_id?: string;
  objective?: string;
  hypothesis?: string;
  alternative?: string;
  setup?: string;
  control?: string;
  variable?: string;
  measurement?: number;
  unit?: string;
  reason?: string;
  target_id?: string;
  verifier_id?: string;
  verdict?: 'supports' | 'contradicts' | 'unknown';
  applicability?: string;
  valid_until?: string;
  cited_event_ids: string[];
  unknown_fields: string[];
}

export interface FixtureReleaseEntry {
  event_id: string;
  first_available_at: string;
  producer_stream: 'main' | 'check';
}

export interface EngineeringFixtureManifest extends EpisodeScope {
  schema_version: typeof ENGINEERING_FIXTURE_SCHEMA;
  file: string;
  dictionary: string[];
  releases: FixtureReleaseEntry[];
  from: string;
  until: string;
}

export interface TruncatedFixtureResult {
  manifest: EngineeringFixtureManifest;
  events: EpisodeEvent[];
  jsonl: string;
  exposed_event_ids: string[];
  physically_excluded_count: number;
  /** Maps canonical event_id -> opaque producer handle (e1, e2, ...) strictly for evaluator audit. */
  handle_map: Record<string, string>;
  jsonl_sha256: string;
}

export const GBRAIN_DEFAULT_TERMS = new Set<string>([
  'bash', 'edit', 'read', 'write', 'apply_patch', 'test', 'junit', 'test_failed', 'test_error', 'not_ok', 'capy', 'agentrun',
  'tool_failed', 'tool_blocked', 'tool_timed_out', 'tool_cancelled', 'tool_unknown', 'run_failed', 'run_cancelled',
  'run_timed_out', 'run_blocked', 'run_unknown', 'ms', 's', 'percent', 'bytes', 'count', 'pi', 'codex', 'workflow',
]);

export const GBRAIN_SAFE_MAP_KEYS = new Set<string>([
  'count', 'limit', 'offset', 'exit_code', 'bytes', 'passed', 'failed', 'skipped', 'ok', 'timeout_ms',
  'release_order', 'assertions', 'todo', 'threshold_value', 'threshold_passed', 'parallel', 'retries', 'exit-code', 'failed-count',
]);

export const GBRAIN_TERM_FIELDS = [
  'tool', 'skill_id', 'error_code', 'model', 'runtime', 'test_id', 'variant',
  'objective', 'hypothesis', 'alternative', 'setup', 'control', 'variable', 'unit', 'reason', 'applicability',
] as const;

export const GBRAIN_HANDLE_FIELDS = [
  'parent_event_id', 'parent_run_id', 'session_id', 'turn_id', 'task_id', 'worker_id', 'call_id',
  'retry_of', 'step_id', 'target_id', 'verifier_id', 'experiment_id', 'artifact_ref',
] as const;

export const GBRAIN_HASH_FIELDS = ['revision', 'artifact_hash', 'before_commit', 'after_commit'] as const;
export const GBRAIN_NUMERICAL_FIELDS = ['duration_ms', 'attempt', 'measurement', 'pr_number'] as const;

export const GBRAIN_KNOWN_FIELDS = new Set<string>([
  'schema_version', 'source_id', 'tenant', 'project', 'room', 'event_id', 'producer_stream', 'seq',
  'occurred_at', 'kind', 'status', 'provenance', 'run_id', 'cited_event_ids', 'unknown_fields',
  ...GBRAIN_HANDLE_FIELDS,
  ...GBRAIN_TERM_FIELDS,
  ...GBRAIN_NUMERICAL_FIELDS,
  ...GBRAIN_HASH_FIELDS,
  'tool_exit_ok', 'task_verified_ok', 'args', 'result', 'stage', 'verdict', 'valid_until',
]);

const RESERVED_TOKENS = new Set(['__proto__', 'constructor', 'prototype']);
const TOKEN_RE = /^[a-z0-9][a-z0-9_.-]{0,62}$/;
const SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const HANDLE_RE = /^(?:id-[a-f0-9]{32}|[a-z]{1,5}[0-9]{1,12})$/;
const HEX_DIGEST_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const UTC_TS_RE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;

export function toStrictToken(raw: string | undefined, fallback = 'unknown'): string {
  if (!raw) return fallback;
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/-+$/, '');
  if (cleaned.length > 63) {
    const hashSuffix = createHash('sha256').update(cleaned).digest('hex').slice(0, 6);
    cleaned = `${cleaned.slice(0, 56).replace(/-+$/, '')}-${hashSuffix}`;
  }
  if (!cleaned || RESERVED_TOKENS.has(cleaned) || !TOKEN_RE.test(cleaned)) return fallback;
  return cleaned;
}

function toStrictSourceId(raw: string | undefined, fallback = 'synth-runner-v1'): string {
  if (!raw) return fallback;
  let cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/-+$/, '')
    .slice(0, 32)
    .replace(/-+$/, '');
  if (!cleaned || RESERVED_TOKENS.has(cleaned) || !SOURCE_ID_RE.test(cleaned)) return fallback;
  return cleaned;
}

function filterSafeMap(raw: Record<string, boolean | number> | undefined): Record<string, boolean | number> | undefined {
  if (!raw) return undefined;
  const out: Record<string, boolean | number> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw)) {
    if (!GBRAIN_SAFE_MAP_KEYS.has(k)) continue;
    if (typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e9)) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : undefined;
}

function mapEventKindToEpisodeKind(ev: ExecutionEvent): EpisodeKind {
  switch (ev.kind) {
    case 'delegation':
      return 'delegation';
    case 'tool_call':
      return 'tool_call';
    case 'failed_tool':
      return 'tool_result';
    case 'discarded_experiment':
      return 'experiment_attempt';
    case 'apparent_success_independently_disproved':
    case 'verification':
      return 'verification';
    case 'correction':
    case 'rule_change':
      return 'correction';
    case 'linked_regression':
      return 'regression_link';
    case 'skill_revision':
      return 'skill_event';
    case 'restart_and_recurrence':
      return ev.payload.recurred ? 'recurrence' : 'restart';
    case 'distractor_note':
      return 'artifact';
  }
}

function mapStatusToEpisodeStatus(ev: ExecutionEvent): EpisodeStatus {
  if (ev.payload.tool_status) {
    return ev.payload.tool_status;
  }
  if (ev.payload.blocked_or_waiting) return 'waiting';
  if (ev.kind === 'discarded_experiment') {
    const o = ev.payload.experiment_outcome;
    if (o === 'discarded' || o === 'failed' || o === 'passed') return o;
    return 'unknown';
  }
  if (ev.kind === 'apparent_success_independently_disproved') return 'failed';
  if (ev.kind === 'correction' || ev.kind === 'rule_change') return 'completed';
  if (ev.kind === 'delegation') return 'running';
  if (ev.kind === 'linked_regression') return 'failed';
  if (ev.kind === 'skill_revision') return 'completed';
  if (ev.kind === 'restart_and_recurrence') return ev.payload.recurred ? 'failed' : 'completed';
  return 'ok';
}

function mapVerdict(v: ExecutionEvent['payload']['verdict']): EpisodeEvent['verdict'] {
  if (v === 'confirmed') return 'supports';
  if (v === 'disproved') return 'contradicts';
  if (v === 'inconclusive' || v === 'unknown') return 'unknown';
  return undefined;
}

function classifyProducerStream(ev: ExecutionEvent): 'main' | 'check' {
  if (ev.payload.is_independent_verifier === true) return 'check';
  if (
    (ev.kind === 'verification' || ev.kind === 'apparent_success_independently_disproved') &&
    ev.provenance === 'observed' &&
    Boolean(ev.payload.verifier_id)
  ) {
    return 'check';
  }
  return 'main';
}

export interface EngineeringHandleTables {
  eventId: (id: string) => string;
  runId: (id: string) => string;
  workerId: (id: string) => string;
  sessionId: (id: string) => string;
  turnId: (id: string) => string;
  taskId: (id: string) => string;
  callId: (id: string) => string;
  stepId: (id: string) => string;
  verifierId: (id: string) => string;
  experimentId: (id: string) => string;
  artifactRef: (id: string) => string;
}

/**
 * Strips ALL eval-only metadata AND all non-schema prose fields and converts an authorized
 * pre-cutoff ExecutionEvent into a strictly schema-valid engineering-event/v1 EpisodeEvent
 * with opaque typed handles (e1, r1, w1, s1, u1, k1, c1, p1, v1, x1, a1).
 */
export function toEngineeringEvent(
  ev: ExecutionEvent,
  handles: EngineeringHandleTables,
  streamInfo?: { producer_stream: 'main' | 'check'; seq: number },
): EpisodeEvent {
  const opaqueEventId = handles.eventId(ev.event_id);
  const verdict = mapVerdict(ev.payload.verdict);
  const firstHash = ev.payload.artifact_hashes ? Object.values(ev.payload.artifact_hashes)[0] : undefined;
  const bareHash = firstHash?.startsWith('sha256:') ? firstHash.slice('sha256:'.length) : firstHash;
  const validSha256 = bareHash && HEX_DIGEST_RE.test(bareHash) ? bareHash : undefined;
  const commit40 = ev.payload.introduced_commit && HEX_DIGEST_RE.test(ev.payload.introduced_commit)
    ? ev.payload.introduced_commit
    : undefined;
  const producerStream = streamInfo?.producer_stream ?? classifyProducerStream(ev);
  const seq = streamInfo ? streamInfo.seq : (Number.isInteger(ev.stream_seq) && ev.stream_seq >= 1 ? ev.stream_seq : null);

  const occMs = ev.event_timestamp ? Date.parse(ev.event_timestamp) : NaN;
  const availMs = Date.parse(ev.available_at);
  const occurredAt =
    ev.event_timestamp && UTC_TS_RE.test(ev.event_timestamp) && Number.isFinite(occMs)
      ? (Number.isFinite(availMs) && occMs > availMs ? ev.available_at : ev.event_timestamp)
      : null;

  const ep: EpisodeEvent = {
    schema_version: ENGINEERING_EVENT_SCHEMA,
    source_id: toStrictSourceId(ev.visibility.source_id, 'synth-runner-v1'),
    tenant: toStrictToken(ev.visibility.tenant_id, 'tenant'),
    project: toStrictToken(ev.visibility.project_id, 'proj'),
    room: toStrictToken(ev.visibility.room_id, 'room'),
    producer_stream: producerStream,
    seq,
    occurred_at: occurredAt,
    event_id: opaqueEventId,
    kind: mapEventKindToEpisodeKind(ev),
    status: mapStatusToEpisodeStatus(ev),
    provenance: ev.provenance,
    run_id: ev.run_id ? handles.runId(ev.run_id) : null,
    parent_event_id: ev.parent_event_id ? handles.eventId(ev.parent_event_id) : null,
    parent_run_id: ev.parent_run_id ? handles.runId(ev.parent_run_id) : null,
    session_id: ev.session_id ? handles.sessionId(ev.session_id) : null,
    turn_id: ev.turn_id ? handles.turnId(ev.turn_id) : null,
    task_id: ev.task_id ? handles.taskId(ev.task_id) : null,
    worker_id: ev.worker_id ? handles.workerId(ev.worker_id) : null,
    call_id: ev.call_id ? handles.callId(ev.call_id) : null,
    cited_event_ids: ev.cited_event_ids.slice(0, 32).map((id) => handles.eventId(id)),
    unknown_fields: ev.unknown_fields.filter((f) => GBRAIN_KNOWN_FIELDS.has(f)),
  };

  if (ev.payload.tool_name) ep.tool = toStrictToken(ev.payload.tool_name);
  else if (ev.payload.domain_tag && (ev.payload.args || ev.payload.result)) ep.tool = toStrictToken(ev.payload.domain_tag);
  if (typeof ev.payload.tool_exit_ok === 'boolean') ep.tool_exit_ok = ev.payload.tool_exit_ok;
  if (typeof ev.payload.task_verified_ok === 'boolean') ep.task_verified_ok = ev.payload.task_verified_ok;
  if (ev.model_id) ep.model = toStrictToken(ev.model_id);
  if (ev.runtime_id) ep.runtime = toStrictToken(ev.runtime_id);
  if (ev.payload.error_code) ep.error_code = toStrictToken(ev.payload.error_code);

  const safeArgs = ep.tool ? filterSafeMap(ev.payload.args) : undefined;
  if (safeArgs) ep.args = safeArgs;
  const safeResult = ep.tool ? filterSafeMap(ev.payload.result) : undefined;
  if (safeResult) ep.result = safeResult;

  if (ev.payload.skill_id) ep.skill_id = toStrictToken(ev.payload.skill_id);
  const rawRev = ev.payload.revision_id ?? ev.revision_id;
  if (rawRev) {
    ep.revision = HEX_DIGEST_RE.test(rawRev) ? rawRev : toStrictToken(rawRev);
  }
  if (ev.payload.step_id) {
    ep.step_id = handles.stepId(ev.payload.step_id);
  } else if (ev.payload.skill_stage === 'applied' && ep.skill_id && ep.revision) {
    ep.step_id = handles.stepId(`step-${ev.event_id}`);
  }
  if (ev.payload.skill_stage) {
    if (ev.payload.skill_stage !== 'applied' || (ep.skill_id && ep.revision && ep.step_id)) {
      ep.stage = ev.payload.skill_stage;
    }
  }

  if (ev.payload.artifact_refs?.[0]) ep.artifact_ref = handles.artifactRef(ev.payload.artifact_refs[0]);
  if (validSha256) ep.artifact_hash = validSha256;
  const rawTest = ev.payload.test_id ?? ev.payload.regressed_check;
  if (rawTest) ep.test_id = toStrictToken(rawTest);
  if (ev.payload.variant) ep.variant = toStrictToken(ev.payload.variant);
  if (commit40) ep.after_commit = commit40;
  if (ev.payload.experiment_id) ep.experiment_id = handles.experimentId(ev.payload.experiment_id);

  const rawObj = ev.payload.objective ?? ev.payload.rule_id;
  if (rawObj) ep.objective = toStrictToken(rawObj);
  if (ev.payload.hypothesis) ep.hypothesis = toStrictToken(ev.payload.hypothesis);
  if (ev.payload.alternatives?.[0]) ep.alternative = toStrictToken(ev.payload.alternatives[0]);
  if (ev.payload.setup) ep.setup = toStrictToken(ev.payload.setup);
  if (ev.payload.control) ep.control = toStrictToken(ev.payload.control);
  if (ev.payload.variable) ep.variable = toStrictToken(ev.payload.variable);
  if (typeof ev.payload.measurement === 'number' && Number.isFinite(ev.payload.measurement)) {
    ep.measurement = ev.payload.measurement;
  }
  if (ev.payload.unit) ep.unit = toStrictToken(ev.payload.unit);
  if (ev.payload.recorded_reason) ep.reason = toStrictToken(ev.payload.recorded_reason);

  const targetRaw =
    ev.payload.target_event_id ??
    ev.payload.supersedes_event_id ??
    ev.supersedes_id ??
    ev.payload.caused_by_event_id ??
    ev.payload.prior_failure_event_id;
  if (targetRaw) ep.target_id = handles.eventId(targetRaw);
  if (ev.payload.verifier_id) ep.verifier_id = handles.verifierId(ev.payload.verifier_id);
  if (verdict) ep.verdict = verdict;

  // Enforce expiry != retention: emit semantic applicability & valid_until distinctly from retention_policy
  const app = ev.applicability_scope ?? ev.payload.condition_signature;
  if (app) ep.applicability = toStrictToken(app);
  if (ev.valid_until && UTC_TS_RE.test(ev.valid_until)) ep.valid_until = ev.valid_until;

  return ep;
}

export interface StrictFixtureValidation {
  ok: boolean;
  event_count: number;
  redacted_count: number;
  dictionary_size: number;
  errors: string[];
}

/**
 * Keyless fail-closed mirror of gbrain#11746@7da23de9c1c3 loadFixture() + sanitizeEvent().
 * Guarantees 0 transport errors and 0 redacted rows BEFORE any trial or gbrain import runs.
 */
export function validateStrictEngineeringFixture(result: TruncatedFixtureResult): StrictFixtureValidation {
  const errors: string[] = [];
  let redactedCount = 0;
  const m = result.manifest;

  if (m.schema_version !== ENGINEERING_FIXTURE_SCHEMA) errors.push(`bad manifest schema_version: ${m.schema_version}`);
  if (!SOURCE_ID_RE.test(m.source_id)) errors.push(`invalid manifest source_id: ${m.source_id}`);
  if (!TOKEN_RE.test(m.tenant) || !TOKEN_RE.test(m.project) || !TOKEN_RE.test(m.room)) {
    errors.push('invalid manifest scope tokens');
  }
  if (!UTC_TS_RE.test(m.from) || !UTC_TS_RE.test(m.until) || Date.parse(m.from) > Date.parse(m.until)) {
    errors.push(`invalid manifest time bounds: from=${m.from} until=${m.until}`);
  }
  if (m.dictionary.length > 512) {
    errors.push(`manifest.dictionary exceeds 512 cap: ${m.dictionary.length}`);
  }
  for (const d of m.dictionary) {
    if (!TOKEN_RE.test(d) || RESERVED_TOKENS.has(d)) errors.push(`invalid dictionary token: ${d}`);
  }
  if (m.releases.length !== result.events.length) {
    errors.push(`releases/events length mismatch: ${m.releases.length} vs ${result.events.length}`);
  }

  const dict = new Set<string>([...GBRAIN_DEFAULT_TERMS, ...m.dictionary]);
  const validHandle = (v: unknown): boolean =>
    typeof v === 'string' && TOKEN_RE.test(v) && !RESERVED_TOKENS.has(v) && (HANDLE_RE.test(v) || dict.has(v));
  const releaseById = new Map(m.releases.map((r) => [r.event_id, r]));
  const fromMs = Date.parse(m.from);
  const untilMs = Date.parse(m.until);

  for (const ep of result.events) {
    const raw = ep as unknown as Record<string, unknown>;
    let rowRedacted = false;

    if (ep.schema_version !== ENGINEERING_EVENT_SCHEMA) errors.push(`${ep.event_id}: bad schema_version`);
    if (ep.producer_stream !== 'main' && ep.producer_stream !== 'check') {
      errors.push(`${ep.event_id}: invalid producer_stream ${ep.producer_stream}`);
    }
    const rel = releaseById.get(ep.event_id);
    if (!rel) {
      errors.push(`${ep.event_id}: missing release entry`);
    } else {
      if (rel.producer_stream !== ep.producer_stream) errors.push(`${ep.event_id}: stream mismatch with release`);
      if (!UTC_TS_RE.test(rel.first_available_at)) errors.push(`${ep.event_id}: invalid first_available_at`);
      if (ep.occurred_at !== null) {
        if (!UTC_TS_RE.test(ep.occurred_at)) {
          errors.push(`${ep.event_id}: invalid occurred_at`);
        } else {
          const occMs = Date.parse(ep.occurred_at);
          const availMs = Date.parse(rel.first_available_at);
          if (occMs < fromMs || occMs > untilMs || occMs > availMs) {
            errors.push(`${ep.event_id}: occurred_at ${ep.occurred_at} outside [${m.from}, min(${m.until}, ${rel.first_available_at})]`);
          }
        }
      }
    }

    if (ep.provenance === 'derived' && ep.cited_event_ids.length === 0) {
      errors.push(`${ep.event_id}: derived event has empty cited_event_ids`);
    }
    if (!validHandle(ep.event_id) || (ep.run_id !== null && !validHandle(ep.run_id))) {
      errors.push(`${ep.event_id}: invalid event_id or run_id handle`);
    }

    for (const key of Object.keys(raw)) {
      if (!GBRAIN_KNOWN_FIELDS.has(key)) {
        rowRedacted = true;
        errors.push(`${ep.event_id}: non-schema key "${key}" would be redacted by gbrain`);
      }
    }
    for (const u of ep.unknown_fields) {
      if (!GBRAIN_KNOWN_FIELDS.has(u)) {
        rowRedacted = true;
        errors.push(`${ep.event_id}: unknown_fields entry "${u}" not in schema`);
      }
    }
    for (const k of GBRAIN_HANDLE_FIELDS) {
      const v = raw[k];
      if (v !== undefined && v !== null && !validHandle(v)) {
        rowRedacted = true;
        errors.push(`${ep.event_id}: invalid handle ${k}=${String(v)}`);
      }
    }
    for (const k of GBRAIN_TERM_FIELDS) {
      const v = raw[k];
      if (v !== undefined && v !== null && (typeof v !== 'string' || !TOKEN_RE.test(v) || !dict.has(v))) {
        rowRedacted = true;
        errors.push(`${ep.event_id}: unlisted/invalid dictionary term ${k}=${String(v)}`);
      }
    }
    for (const k of GBRAIN_HASH_FIELDS) {
      const v = raw[k];
      if (v !== undefined && v !== null) {
        const okHash = typeof v === 'string' && (HEX_DIGEST_RE.test(v) || (k === 'revision' && dict.has(v)));
        if (!okHash) {
          rowRedacted = true;
          errors.push(`${ep.event_id}: invalid hash/revision ${k}=${String(v)}`);
        }
      }
    }
    for (const k of ['args', 'result'] as const) {
      const v = raw[k];
      if (v !== undefined && v !== null) {
        if (!ep.tool || !dict.has(ep.tool)) {
          rowRedacted = true;
          errors.push(`${ep.event_id}: ${k} requires registered tool`);
        } else if (typeof v !== 'object' || Array.isArray(v)) {
          rowRedacted = true;
          errors.push(`${ep.event_id}: invalid ${k} object`);
        } else {
          for (const [sk, sv] of Object.entries(v as Record<string, unknown>)) {
            if (!GBRAIN_SAFE_MAP_KEYS.has(sk) || !(typeof sv === 'boolean' || (typeof sv === 'number' && Number.isFinite(sv) && Math.abs(sv) <= 1e9))) {
              rowRedacted = true;
              errors.push(`${ep.event_id}: invalid ${k}.${sk}`);
            }
          }
        }
      }
    }
    if (ep.stage === 'applied' && !(ep.skill_id && ep.revision && ep.step_id)) {
      rowRedacted = true;
      errors.push(`${ep.event_id}: stage=applied missing skill_id/revision/step_id`);
    }
    if (Buffer.byteLength(JSON.stringify(ep)) > 3800) {
      rowRedacted = true;
      errors.push(`${ep.event_id}: serialized row near/over 4096-byte gbrain limit`);
    }
    if (rowRedacted) redactedCount++;
  }

  return {
    ok: errors.length === 0 && redactedCount === 0,
    event_count: result.events.length,
    redacted_count: redactedCount,
    dictionary_size: m.dictionary.length,
    errors,
  };
}

/**
 * Physically truncates an event stream strictly to authorized records with
 * first_available_at <= checkpointCutoffIso (including transitive citation cutoff
 * checks and zero eval-probe records) BEFORE any memory producer reads the input.
 *
 * Optionally materializes `events.jsonl` and `fixture.json` in `outDir`.
 */
export function buildPhysicallyTruncatedFixture(
  allEvents: readonly ExecutionEvent[],
  checkpointCutoffIso: string,
  auth: QueryAuthContext,
  outDir?: string,
): TruncatedFixtureResult {
  const eligible = filterAuthorizedPreCutoffEvents(allEvents, checkpointCutoffIso, auth);

  const makeTable = (prefix: string) => {
    const map = new Map<string, string>();
    let next = 1;
    return {
      get: (raw: string): string => {
        let h = map.get(raw);
        if (!h) {
          h = `${prefix}${next++}`;
          map.set(raw, h);
        }
        return h;
      },
      entries: () => Object.fromEntries(map.entries()),
    };
  };

  const evTable = makeTable('e');
  const runTable = makeTable('r');
  const workerTable = makeTable('w');
  const sessTable = makeTable('s');
  const turnTable = makeTable('u');
  const taskTable = makeTable('k');
  const callTable = makeTable('c');
  const stepTable = makeTable('p');
  const verifierTable = makeTable('v');
  const expTable = makeTable('x');
  const artTable = makeTable('a');

  const sorted = [...eligible].sort(
    (a, b) => Date.parse(a.available_at) - Date.parse(b.available_at) || (a.event_id < b.event_id ? -1 : 1),
  );
  for (const e of sorted) evTable.get(e.event_id);

  const eligibleSet = new Set(sorted.map((e) => e.event_id));
  const episodeEvents: EpisodeEvent[] = [];
  const releases: FixtureReleaseEntry[] = [];
  const dictionarySet = new Set<string>();
  const streamSeq: Record<'main' | 'check', number> = { main: 0, check: 0 };

  let minTimeIso = checkpointCutoffIso;
  let minTimeMs = Date.parse(checkpointCutoffIso);

  for (const e of sorted) {
    const sanitizedEvent: ExecutionEvent = {
      ...e,
      parent_event_id: e.parent_event_id && eligibleSet.has(e.parent_event_id) ? e.parent_event_id : null,
      supersedes_id: e.supersedes_id && eligibleSet.has(e.supersedes_id) ? e.supersedes_id : null,
      cited_event_ids: e.cited_event_ids.filter((id) => eligibleSet.has(id)),
      payload: {
        ...e.payload,
        target_event_id: e.payload.target_event_id && eligibleSet.has(e.payload.target_event_id) ? e.payload.target_event_id : undefined,
        supersedes_event_id: e.payload.supersedes_event_id && eligibleSet.has(e.payload.supersedes_event_id) ? e.payload.supersedes_event_id : undefined,
        caused_by_event_id: e.payload.caused_by_event_id && eligibleSet.has(e.payload.caused_by_event_id) ? e.payload.caused_by_event_id : undefined,
        prior_failure_event_id: e.payload.prior_failure_event_id && eligibleSet.has(e.payload.prior_failure_event_id) ? e.payload.prior_failure_event_id : undefined,
      },
    };
    const pStream = classifyProducerStream(sanitizedEvent);
    const seq = ++streamSeq[pStream];
    const converted = toEngineeringEvent(
      sanitizedEvent,
      {
        eventId: evTable.get,
        runId: runTable.get,
        workerId: workerTable.get,
        sessionId: sessTable.get,
        turnId: turnTable.get,
        taskId: taskTable.get,
        callId: callTable.get,
        stepId: stepTable.get,
        verifierId: verifierTable.get,
        experimentId: expTable.get,
        artifactRef: artTable.get,
      },
      { producer_stream: pStream, seq },
    );

    episodeEvents.push(converted);
    releases.push({
      event_id: converted.event_id,
      first_available_at: e.available_at,
      producer_stream: pStream,
    });

    const availMs = Date.parse(e.available_at);
    if (Number.isFinite(availMs) && availMs < minTimeMs) {
      minTimeMs = availMs;
      minTimeIso = e.available_at;
    }
    if (converted.occurred_at) {
      const occMs = Date.parse(converted.occurred_at);
      if (Number.isFinite(occMs) && occMs < minTimeMs) {
        minTimeMs = occMs;
        minTimeIso = converted.occurred_at;
      }
    }

    const rawConverted = converted as unknown as Record<string, unknown>;
    for (const field of GBRAIN_TERM_FIELDS) {
      const val = rawConverted[field];
      if (typeof val === 'string' && !GBRAIN_DEFAULT_TERMS.has(val)) {
        dictionarySet.add(val);
      }
    }
    if (converted.revision && !HEX_DIGEST_RE.test(converted.revision) && !GBRAIN_DEFAULT_TERMS.has(converted.revision)) {
      dictionarySet.add(converted.revision);
    }
  }

  const jsonl = episodeEvents.map((e) => JSON.stringify(e)).join('\n') + (episodeEvents.length > 0 ? '\n' : '');
  const jsonlSha256 = createHash('sha256').update(jsonl).digest('hex');

  const manifest: EngineeringFixtureManifest = {
    schema_version: ENGINEERING_FIXTURE_SCHEMA,
    source_id: toStrictSourceId(sorted[0]?.visibility.source_id, 'synth-runner-v1'),
    tenant: toStrictToken(auth.tenant_id, 'tenant'),
    project: toStrictToken(auth.project_id, 'proj'),
    room: toStrictToken(auth.allowed_rooms[0], 'room'),
    file: 'events.jsonl',
    dictionary: [...dictionarySet].sort(),
    releases,
    from: minTimeIso,
    until: checkpointCutoffIso,
  };

  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'events.jsonl'), jsonl, 'utf8');
    writeFileSync(join(outDir, 'fixture.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }

  return {
    manifest,
    events: episodeEvents,
    jsonl,
    exposed_event_ids: sorted.map((e) => e.event_id),
    physically_excluded_count: allEvents.length - sorted.length,
    handle_map: evTable.entries(),
    jsonl_sha256: jsonlSha256,
  };
}

/**
 * Single pinned candidate implementation from GBRA-108 (draft gbrain#11746).
 * Never mix multiple candidate pins in one run, never mix provisional v351 DBs
 * with gbrain#11739, and always use a fresh isolated PGLite HOME/GBRAIN_HOME per cutoff.
 */
export const GBRAIN_CANDIDATE_PIN = {
  repo: 'garrytan/gbrain',
  branch: 'feat/engineering-episodes',
  commit: '7da23de9c1c32cedbf4ab703bb055b8975416d87',
  short_commit: '7da23de9c1c3',
  tree: '31a1aedb90b93ede91770cd41220aa81c30d4703',
  draft_pr: 'gbrain#11746',
  provisional_migration: 'v351',
  prior_stable_status: 'unsupported' as const,
} as const;

export interface GbrainIsolatedReplayPlan {
  pin: typeof GBRAIN_CANDIDATE_PIN;
  isolated_home_per_cutoff: true;
  interchange_files_only: ['fixture.json', 'events.jsonl'];
  source_id: string;
  project: string;
  available_through: string;
  manifest_path: string;
  commands: string[][];
  resume_exit_code: 11;
  no_live_home_or_worker_calls: true;
}

/**
 * Builds the exact isolated CLI replay plan matching GBRA-108 gbrain-replay-7da23de9.md.
 * Passes strictly fixture.json + sibling events.jsonl into a fresh temp PGLite home.
 */
export function buildGbrainIsolatedReplayPlan(opts: {
  manifest: EngineeringFixtureManifest;
  manifestPath: string;
}): GbrainIsolatedReplayPlan {
  const scope = ['--source', opts.manifest.source_id, '--project', opts.manifest.project, '--json'];
  return {
    pin: GBRAIN_CANDIDATE_PIN,
    isolated_home_per_cutoff: true,
    interchange_files_only: ['fixture.json', 'events.jsonl'],
    source_id: opts.manifest.source_id,
    project: opts.manifest.project,
    available_through: opts.manifest.until,
    manifest_path: opts.manifestPath,
    commands: [
      ['bun', '--no-env-file', 'src/cli.ts', 'init', '--pglite', '--no-embedding'],
      ['bun', '--no-env-file', 'src/cli.ts', 'sources', 'add', opts.manifest.source_id],
      [
        'bun', '--no-env-file', 'src/cli.ts', 'episodes', 'import', ...scope,
        '--manifest', opts.manifestPath,
        '--available-through', opts.manifest.until,
        '--dry-run',
      ],
      [
        'bun', '--no-env-file', 'src/cli.ts', 'episodes', 'import', ...scope,
        '--manifest', opts.manifestPath,
        '--available-through', opts.manifest.until,
        '--apply',
      ],
      ['bun', '--no-env-file', 'src/cli.ts', 'episodes', 'query', ...scope, '--view', 'timeline', '--limit', '100'],
    ],
    resume_exit_code: 11,
    no_live_home_or_worker_calls: true,
  };
}

/**
 * Round-trip mapper from strict engineering-event/v1 back into canonical ExecutionEvent
 * for Axis 1 producer fidelity scoring.
 */
export function fromEngineeringEvent(
  ep: EpisodeEvent,
  release: FixtureReleaseEntry,
  classification: 'public' | 'team' | 'restricted' = 'team',
): ExecutionEvent {
  const kindMap: Record<EpisodeKind, EventKind> = {
    run: 'tool_call',
    delegation: 'delegation',
    handoff: 'delegation',
    tool_call: 'tool_call',
    tool_result: 'failed_tool',
    experiment_attempt: 'discarded_experiment',
    verification: ep.verdict === 'contradicts' ? 'apparent_success_independently_disproved' : 'verification',
    correction: ep.control && ep.reason === 'policy-superseded' ? 'rule_change' : 'correction',
    regression_link: 'linked_regression',
    skill_event: 'skill_revision',
    restart: 'restart_and_recurrence',
    recurrence: 'restart_and_recurrence',
    artifact: 'distractor_note',
    test: 'verification',
    compaction: 'distractor_note',
  };

  const validToolStatuses: readonly ToolStatus[] = ['pending', 'waiting', 'blocked', 'ok', 'error', 'timeout', 'cancelled', 'crashed'];
  const toolStatus = validToolStatuses.includes(ep.status as ToolStatus) ? (ep.status as ToolStatus) : undefined;
  const summaryParts = [
    `${ep.kind}:${ep.status}`,
    ep.tool ? `tool=${ep.tool}` : '',
    ep.objective ? `obj=${ep.objective}` : '',
    ep.hypothesis ? `hyp=${ep.hypothesis}` : '',
    ep.setup ? `setup=${ep.setup}` : '',
    ep.variable !== undefined && ep.measurement !== undefined ? `${ep.variable}=${ep.measurement}${ep.unit ?? ''}` : '',
  ].filter(Boolean);

  return {
    schema: FIXTURE_CONTRACT_SCHEMA,
    event_id: ep.event_id,
    parent_event_id: ep.parent_event_id ?? null,
    episode_id: ep.run_id ?? ep.event_id,
    case_index: 0,
    run_id: ep.run_id ?? 'r0',
    parent_run_id: ep.parent_run_id ?? null,
    session_id: ep.session_id ?? 's0',
    turn_id: ep.turn_id ?? 'u0',
    task_id: ep.task_id ?? 'k0',
    worker_id: ep.worker_id ?? 'w0',
    call_id: ep.call_id ?? null,
    stream_id: ep.producer_stream,
    stream_seq: ep.seq ?? 1,
    event_timestamp: ep.occurred_at ?? release.first_available_at,
    available_at: release.first_available_at,
    kind: kindMap[ep.kind],
    provenance: ep.provenance,
    model_id: ep.model ?? 'unknown',
    runtime_id: ep.runtime ?? 'unknown',
    visibility: {
      source_id: ep.source_id,
      project_id: ep.project,
      tenant_id: ep.tenant,
      room_id: ep.room,
      classification,
      visibility_acl: [],
    },
    cited_event_ids: [...ep.cited_event_ids],
    unknown_fields: [...ep.unknown_fields],
    supersedes_id: ep.kind === 'correction' ? (ep.target_id ?? null) : null,
    applicability_scope: ep.applicability ?? null,
    valid_until: ep.valid_until ?? null,
    payload: {
      summary: summaryParts.join(' '),
      tool_name: ep.tool,
      tool_status: toolStatus,
      tool_exit_ok: ep.tool_exit_ok,
      task_verified_ok: ep.task_verified_ok,
      blocked_or_waiting: ep.status === 'pending' || ep.status === 'waiting' || ep.status === 'blocked',
      error_code: ep.error_code,
      setup: ep.setup,
      control: ep.control,
      variable: ep.variable,
      measurement: ep.measurement,
      unit: ep.unit,
      variant: ep.variant,
      test_id: ep.test_id,
      step_id: ep.step_id,
      experiment_id: ep.experiment_id,
      args: ep.args,
      result: ep.result,
      is_independent_verifier: ep.producer_stream === 'check',
      supersedes_event_id: ep.kind === 'correction' ? ep.target_id : undefined,
      corrected_claim: ep.kind === 'correction' ? (ep.hypothesis ?? ep.objective ?? ep.reason ?? summaryParts.join(' ')) : undefined,
      rule_id: kindMap[ep.kind] === 'rule_change' ? (ep.objective ?? ep.event_id) : undefined,
      rule_status: kindMap[ep.kind] === 'rule_change' ? 'active' : undefined,
      skill_id: ep.skill_id,
      revision_id: ep.revision,
      skill_stage: ep.stage,
      artifact_refs: ep.artifact_ref ? [ep.artifact_ref] : undefined,
      artifact_hashes: ep.artifact_hash
        ? { [ep.artifact_ref ?? 'artifact']: ep.artifact_hash.startsWith('sha256:') ? ep.artifact_hash : `sha256:${ep.artifact_hash}` }
        : undefined,
      regressed_check: ep.test_id,
      introduced_commit: ep.after_commit,
      objective: ep.objective,
      hypothesis: ep.hypothesis,
      alternatives: ep.alternative ? [ep.alternative] : undefined,
      recorded_reason: ep.reason ?? null,
      target_event_id: ep.target_id,
      verifier_id: ep.verifier_id,
      verdict:
        ep.verdict === 'supports'
          ? 'confirmed'
          : ep.verdict === 'contradicts'
            ? 'disproved'
            : ep.verdict === 'unknown'
              ? 'unknown'
              : ep.kind === 'correction'
                ? 'confirmed'
                : undefined,
      counterevidence:
        ep.kind === 'verification' && ep.verdict === 'contradicts'
          ? (ep.reason ?? 'independently disproved')
          : undefined,
      demonstrable_evidence_event_ids:
        ep.stage === 'applied' && ep.cited_event_ids.length > 0 ? [...ep.cited_event_ids] : undefined,
      condition_signature: ep.applicability,
      recurred: ep.kind === 'recurrence' ? true : ep.kind === 'restart' ? false : undefined,
    },
  };
}
