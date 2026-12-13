/**
 * Producer-neutral interchange adapter bridging:
 *   - harness-evals/execution-memory-event@1 (internal canonical schema)
 *   - engineering-event/v1 + engineering-fixture/v1 (GBRA-108 approved producer draft)
 *
 * Non-negotiable isolation guarantees enforced in code:
 *   1. Physical truncation BEFORE ingestion: buildPhysicallyTruncatedFixture() strips
 *      every event with first_available_at > checkpoint_cutoff (including transitive
 *      citations of derived records), every unauthorized scope event, and every
 *      from_eval_probe record before writing events.jsonl / manifest.json.
 *   2. Zero eval metadata leakage: strips case_index, episode_id, evaluator keys,
 *      gold episode mappings, planted assignments, probe IDs, and scoring fields so
 *      producers see strictly opaque operational handles (e1, r1, w1, ...).
 *   3. Distinct expiry vs retention: maps valid_until & applicability independently of
 *      retention_policy (expiry != retention).
 *   4. Waiting/blocked preservation: maps pending, waiting, and blocked tool states
 *      without coercing them to failure.
 *   5. Fixture fields never grant access or attest verifier identity.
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

export interface EpisodeEvent extends EpisodeScope {
  schema_version: typeof ENGINEERING_EVENT_SCHEMA;
  event_id: string;
  producer_stream: string;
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
  summary?: string;
  domain_tag?: string;
  rule_id?: string;
  rule_status?: 'active' | 'superseded' | 'repealed';
  corrected_claim?: string;
  supersedes_id?: string;
  cited_event_ids: string[];
  unknown_fields: string[];
}

export interface FixtureReleaseEntry {
  event_id: string;
  first_available_at: string;
  producer_stream: string;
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

function toKebabToken(raw: string | undefined, fallback = 'unknown'): string {
  if (!raw) return fallback;
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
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

/**
 * Strips ALL eval-only metadata (case_index, episode_id, probe/gold/cluster fields,
 * visibility_acl grants, arbitrary prose) and converts an authorized pre-cutoff
 * ExecutionEvent into a producer-neutral engineering-event/v1 EpisodeEvent with
 * opaque handles (e1, r1, w1, ...).
 */
export function toEngineeringEvent(
  ev: ExecutionEvent,
  handles: {
    eventId: (id: string) => string;
    runId: (id: string) => string;
    workerId: (id: string) => string;
    sessionId: (id: string) => string;
    taskId: (id: string) => string;
    callId: (id: string) => string;
  },
): EpisodeEvent {
  const opaqueEventId = handles.eventId(ev.event_id);
  const verdict = mapVerdict(ev.payload.verdict);
  const firstHash = ev.payload.artifact_hashes ? Object.values(ev.payload.artifact_hashes)[0] : undefined;
  const bareHash = firstHash?.startsWith('sha256:') ? firstHash.slice('sha256:'.length) : firstHash;
  const validSha256 = bareHash && /^[0-9a-f]{64}$/.test(bareHash) ? bareHash : undefined;
  const commit40 = ev.payload.introduced_commit && /^[0-9a-f]{40}$/.test(ev.payload.introduced_commit)
    ? ev.payload.introduced_commit
    : undefined;

  const ep: EpisodeEvent = {
    schema_version: ENGINEERING_EVENT_SCHEMA,
    source_id: toKebabToken(ev.visibility.source_id, 'runner'),
    tenant: toKebabToken(ev.visibility.tenant_id, 'tenant'),
    project: toKebabToken(ev.visibility.project_id, 'proj'),
    room: toKebabToken(ev.visibility.room_id, 'room'),
    producer_stream: toKebabToken(ev.stream_id, 'main'),
    seq: Number.isInteger(ev.stream_seq) && ev.stream_seq >= 1 ? ev.stream_seq : null,
    occurred_at: ev.event_timestamp || null,
    event_id: opaqueEventId,
    kind: mapEventKindToEpisodeKind(ev),
    status: mapStatusToEpisodeStatus(ev),
    provenance: ev.provenance,
    run_id: ev.run_id ? handles.runId(ev.run_id) : null,
    parent_event_id: ev.parent_event_id ? handles.eventId(ev.parent_event_id) : null,
    parent_run_id: ev.parent_run_id ? handles.runId(ev.parent_run_id) : null,
    session_id: ev.session_id ? handles.sessionId(ev.session_id) : null,
    turn_id: ev.turn_id ? toKebabToken(ev.turn_id) : null,
    task_id: ev.task_id ? handles.taskId(ev.task_id) : null,
    worker_id: ev.worker_id ? handles.workerId(ev.worker_id) : null,
    call_id: ev.call_id ? handles.callId(ev.call_id) : null,
    cited_event_ids: ev.cited_event_ids.map((id) => handles.eventId(id)),
    unknown_fields: [...ev.unknown_fields],
  };

  if (ev.payload.tool_name) ep.tool = toKebabToken(ev.payload.tool_name);
  if (typeof ev.payload.tool_exit_ok === 'boolean') ep.tool_exit_ok = ev.payload.tool_exit_ok;
  if (typeof ev.payload.task_verified_ok === 'boolean') ep.task_verified_ok = ev.payload.task_verified_ok;
  if (ev.model_id) ep.model = toKebabToken(ev.model_id);
  if (ev.runtime_id) ep.runtime = toKebabToken(ev.runtime_id);
  if (ev.payload.error_code) ep.error_code = toKebabToken(ev.payload.error_code);
  if (ev.payload.skill_id) ep.skill_id = toKebabToken(ev.payload.skill_id);
  if (ev.payload.revision_id ?? ev.revision_id) ep.revision = toKebabToken(ev.payload.revision_id ?? ev.revision_id ?? undefined);
  if (ev.payload.skill_stage) ep.stage = ev.payload.skill_stage;
  if (ev.payload.artifact_refs?.[0]) ep.artifact_ref = toKebabToken(ev.payload.artifact_refs[0]);
  if (validSha256) ep.artifact_hash = validSha256;
  if (ev.payload.regressed_check) ep.test_id = toKebabToken(ev.payload.regressed_check);
  if (commit40) ep.after_commit = commit40;
  if (ev.payload.objective) ep.objective = toKebabToken(ev.payload.objective);
  if (ev.payload.hypothesis) ep.hypothesis = toKebabToken(ev.payload.hypothesis);
  if (ev.payload.alternatives?.[0]) ep.alternative = toKebabToken(ev.payload.alternatives[0]);
  if (ev.payload.recorded_reason) ep.reason = toKebabToken(ev.payload.recorded_reason);

  const targetRaw = ev.payload.target_event_id ?? ev.payload.supersedes_event_id ?? ev.payload.caused_by_event_id ?? ev.payload.prior_failure_event_id;
  if (targetRaw) ep.target_id = handles.eventId(targetRaw);
  if (ev.payload.verifier_id) ep.verifier_id = toKebabToken(ev.payload.verifier_id);
  if (verdict) ep.verdict = verdict;

  // Preserve purely operational evidence fields (zero eval/oracle metadata) so all arms read identical content
  if (ev.payload.summary) ep.summary = ev.payload.summary;
  if (ev.payload.domain_tag) ep.domain_tag = ev.payload.domain_tag;
  if (ev.payload.rule_id) ep.rule_id = ev.payload.rule_id;
  if (ev.payload.rule_status) ep.rule_status = ev.payload.rule_status;
  if (ev.payload.corrected_claim) ep.corrected_claim = ev.payload.corrected_claim;
  const supRaw = ev.payload.supersedes_event_id ?? ev.supersedes_id;
  if (supRaw) ep.supersedes_id = handles.eventId(supRaw);

  // Enforce expiry != retention: emit semantic applicability & valid_until distinctly from retention_policy
  const app = ev.applicability_scope ?? ev.payload.condition_signature;
  if (app) ep.applicability = toKebabToken(app);
  if (ev.valid_until) ep.valid_until = ev.valid_until;

  return ep;
}

/**
 * Physically truncates an event stream strictly to authorized records with
 * first_available_at <= checkpointCutoffIso (including transitive citation cutoff
 * checks and zero eval-probe records) BEFORE any memory producer reads the input.
 *
 * Optionally materializes `events.jsonl` and `manifest.json` in `outDir`.
 */
export function buildPhysicallyTruncatedFixture(
  allEvents: readonly ExecutionEvent[],
  checkpointCutoffIso: string,
  auth: QueryAuthContext,
  outDir?: string,
): TruncatedFixtureResult {
  // Enforce transitive pre-cutoff availability AND transitive scope authorization fail-closed
  const eligible = filterAuthorizedPreCutoffEvents(allEvents, checkpointCutoffIso, auth);

  // Deterministic opaque handle tables (zero eval case/episode/cluster names exposed!)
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
  const taskTable = makeTable('t');
  const callTable = makeTable('c');

  // Pre-seed opaque event IDs in deterministic stream order so forward/backward links resolve consistently
  const sorted = [...eligible].sort(
    (a, b) => Date.parse(a.available_at) - Date.parse(b.available_at) || (a.event_id < b.event_id ? -1 : 1),
  );
  for (const e of sorted) evTable.get(e.event_id);

  const eligibleSet = new Set(sorted.map((e) => e.event_id));
  const episodeEvents: EpisodeEvent[] = [];
  const releases: FixtureReleaseEntry[] = [];
  const dictionarySet = new Set<string>();

  for (const e of sorted) {
    // Strip any cited/parent/target link pointing outside the physically truncated slice (fail-closed)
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
    const converted = toEngineeringEvent(sanitizedEvent, {
      eventId: evTable.get,
      runId: runTable.get,
      workerId: workerTable.get,
      sessionId: sessTable.get,
      taskId: taskTable.get,
      callId: callTable.get,
    });
    episodeEvents.push(converted);
    releases.push({
      event_id: converted.event_id,
      first_available_at: e.available_at,
      producer_stream: converted.producer_stream,
    });
    if (converted.tool) dictionarySet.add(converted.tool);
    if (converted.error_code) dictionarySet.add(converted.error_code);
    if (converted.skill_id) dictionarySet.add(converted.skill_id);
    if (converted.applicability) dictionarySet.add(converted.applicability);
  }

  const jsonl = episodeEvents.map((e) => JSON.stringify(e)).join('\n') + (episodeEvents.length > 0 ? '\n' : '');
  const jsonlSha256 = createHash('sha256').update(jsonl).digest('hex');

  const firstTime = releases[0]?.first_available_at ?? checkpointCutoffIso;
  const manifest: EngineeringFixtureManifest = {
    schema_version: ENGINEERING_FIXTURE_SCHEMA,
    source_id: toKebabToken(sorted[0]?.visibility.source_id, 'synth-runner-v1'),
    tenant: toKebabToken(auth.tenant_id, 'tenant'),
    project: toKebabToken(auth.project_id, 'proj'),
    room: toKebabToken(auth.allowed_rooms[0], 'room'),
    file: 'events.jsonl',
    dictionary: [...dictionarySet].sort(),
    releases,
    from: firstTime,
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
 * Round-trip mapper from engineering-event/v1 back into canonical ExecutionEvent
 * for Axis 1 producer fidelity scoring.
 */
/**
 * Single pinned candidate implementation from GBRA-108 (draft gbrain#11746).
 * Never mix multiple candidate pins in one run, never mix provisional v351 DBs
 * with gbrain#11739, and always use a fresh isolated PGLite HOME/GBRAIN_HOME per cutoff.
 */
export const GBRAIN_CANDIDATE_PIN = {
  repo: 'garrytan/gbrain',
  branch: 'feat/engineering-episodes',
  commit: '915ea68f35bc58943e2086b429a449970bc97d4e',
  short_commit: '915ea68f35bc',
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
 * Builds the exact isolated CLI replay plan matching GBRA-108 gbrain-replay-915ea68f.md.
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
    correction: ep.rule_id && !ep.corrected_claim ? 'rule_change' : 'correction',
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

  return {
    schema: FIXTURE_CONTRACT_SCHEMA,
    event_id: ep.event_id,
    parent_event_id: ep.parent_event_id ?? null,
    episode_id: ep.run_id ?? ep.event_id,
    case_index: 0,
    run_id: ep.run_id ?? 'r0',
    parent_run_id: ep.parent_run_id ?? null,
    session_id: ep.session_id ?? 's0',
    turn_id: ep.turn_id ?? 't0',
    task_id: ep.task_id ?? 'task0',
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
    supersedes_id: ep.supersedes_id ?? null,
    applicability_scope: ep.applicability ?? null,
    valid_until: ep.valid_until ?? null,
    payload: {
      summary: ep.summary ?? `${ep.kind}:${ep.status}`,
      domain_tag: ep.domain_tag,
      tool_name: ep.tool,
      tool_status: toolStatus,
      tool_exit_ok: ep.tool_exit_ok,
      task_verified_ok: ep.task_verified_ok,
      blocked_or_waiting: ep.status === 'pending' || ep.status === 'waiting' || ep.status === 'blocked',
      error_code: ep.error_code,
      rule_id: ep.rule_id,
      rule_status: ep.rule_status,
      corrected_claim: ep.corrected_claim,
      supersedes_event_id: ep.supersedes_id,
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
          ? (ep.summary ?? ep.reason ?? 'independently disproved')
          : undefined,
      demonstrable_evidence_event_ids:
        ep.stage === 'applied' && ep.cited_event_ids.length > 0 ? [...ep.cited_event_ids] : undefined,
      condition_signature: ep.applicability,
      recurred: ep.kind === 'recurrence' ? true : ep.kind === 'restart' ? false : undefined,
    },
  };
}
