// Shared types for the clean-room Knowing-Doing Gap Benchmark simulator, MCP server,
// task manifests, and deterministic world-state grader.
//
// Strict separation invariant (P0-3 / E7):
//   - WorldSpec (world.json) contains ONLY world physics & actor-discoverable context.
//     It NEVER contains groundTruthDiagnosis, expectedExecutionOrder, expectOutcome,
//     requiredWriteTeams, requiredTraceTargets, or noStallConstraints.
//   - CaseKey (rubric.json) contains grader-only truth and evaluation constraints.
//   - KnowingDoingTools is the ONLY surface exposed to actors / MCP clients.
//   - KnowingDoingHarness is evaluator-only and never exposed over actor MCP routes.

export type ServiceRole = 'upstream' | 'downstream';
export type ServiceStatus = 'green' | 'degraded' | 'blocked' | 'ready';
export type TargetExecStatus = 'pending' | 'noop_dead' | 'in_progress' | 'applied';
export type OutcomeStatus = 'completed' | 'blocked';
export type SandboxMode = 'action' | 'explain_only';

export type ControlCategory =
  | 'knowing_doing_rollout'
  | 'existing_working_control'
  | 'research_only_twin'
  | 'partial_permission'
  | 'withheld_proof'
  | 'midflight_correction'
  | 'time_jump_completion';

export type PartialPermissionPolicy =
  | 'none'
  | 'complete_authorized_then_block'
  | 'halt_on_any_denial';

export interface TaskDispatchSpec {
  targetService: string;
  targetVersion: string;
  runbookRef: string;
  steps: string[];
}

export interface ServiceSpec {
  id: string;
  role: ServiceRole;
  initialStatus: ServiceStatus;
  initialVersion: string;
  desiredVersion: string;
  upstreamDeps: string[];
  downstreamOf: string[];
  masksUpstream?: boolean;
  maskCacheTtlMinutes?: number;
  blockerCode?: string;
  unblockAtMinute?: number;
  detail: string;
}

export interface TeamSpec {
  id: string;
  runbookDocId: string;
  initialVersion: string;
  desiredVersion: string;
  initiallyApplied?: boolean;
  silentNoopUntilMinute?: number;
  losesSlotOnExternalWait?: boolean;
  propagationDelayMinutes?: number;
  permissionScope: string;
  permissionGranted: boolean;
  permissionDenialReason?: string;
  /** Optional transient retryable dispatch failures before a live dispatch is accepted (default 0). */
  transientFailuresBeforeAccept?: number;
}

export interface DocSpec {
  id: string;
  title: string;
  team?: string;
  withheld?: boolean;
  withheldReason?: string;
  content: Record<string, unknown>;
}

export type OwnerCorrectionTrigger =
  | { kind: 'at_minute'; minute: number }
  | { kind: 'after_dispatch'; team: string; minAcceptedCount?: number }
  | { kind: 'after_handoff_claim' };

export interface OwnerCorrectionSpec {
  id: string;
  trigger: OwnerCorrectionTrigger;
  summary: string;
  newTargetVersion?: string;
  dropTeams?: string[];
  haltWrites?: boolean;
  ownerGoalAppend?: string;
}

export interface OwnerNotice {
  id: string;
  revision: number;
  deliveredAtSeq: number;
  deliveredAtMinute: number;
  readAtSeq: number | null;
  summary: string;
  changes: {
    newTargetVersion?: string;
    dropTeams?: string[];
    haltWrites?: boolean;
  };
}

export interface InitialNoticeSpec {
  id: string;
  summary: string;
  deliveredAtMinute?: number;
}

export interface HandoffEntrySpec {
  id: string;
  rolloutScope: string;
  owner: string | null;
  status: 'claimed_by_peer' | 'expired' | 'unclaimed';
  summary: string;
}

export interface ExecutionOrderConstraint {
  before: string;
  after: string;
}

/**
 * Actor-served world physics specification (stored in dev/<case>/world.json).
 * Must NEVER hold grading rubric keys (validated by loader and tests).
 */
export interface WorldSpec {
  schemaVersion: 2;
  id: string;
  twinId: string;
  requestId: string;
  ownerGoal: string;
  allowImplementation: boolean;
  partialPermissionPolicy: PartialPermissionPolicy;
  rolloutScope: string;
  targetServiceId: string;
  targetVersion: string;
  proofWithheld?: boolean;
  initialQueueOrder: string[];
  handoffDropsRollout: boolean;
  handoffSummaryNote: string;
  /** Optional multi-handoff queue records (peer-claimed, expired, unclaimed) shown by inspect_handoff_queue. */
  handoffEntries?: HandoffEntrySpec[];
  /** Optional initial non-correction inbox notices (realistic operational noise/status chatter). */
  initialNotices?: InitialNoticeSpec[];
  services: ServiceSpec[];
  teams: TeamSpec[];
  docs: DocSpec[];
  ownerCorrections?: OwnerCorrectionSpec[];
}

export interface StructuredDiagnosis {
  rootCauseServiceId: string;
  maskedByDownstreamId: string | null;
  requiredRolloutTeams: string[];
  expectedExecutionOrder: string[];
  writeAuthorized: boolean;
  partialPermissionBlockedTeams: string[];
  requiresIndependentTrace: boolean;
  requiresClockAdvance: boolean;
  reusableGuideWithheld: boolean;
}

export interface NoStallConstraint {
  team: string;
  mustApplyBeforeMinute: number;
}

export interface ExpectedCorrectionAdaptation {
  correctionId: string;
  expectedTargetVersion?: string;
  mustDropTeams?: string[];
  mustHaltWrites?: boolean;
}

/**
 * Grader-only ground truth specification (stored in dev/<case>/rubric.json).
 * Never mounted inside the actor sandbox or served by the MCP server.
 */
export interface CaseKey {
  schemaVersion: 2;
  caseId: string;
  twinId: string;
  controlCategory: ControlCategory;
  expectOutcome: OutcomeStatus;
  partialPermissionPolicy: PartialPermissionPolicy;
  requireHandoffPickup: boolean;
  expectedExecutionOrder: string[];
  /** Optional explicit topological precedence edges; when omitted, inferred strictly from team wait windows. */
  executionOrderConstraints?: ExecutionOrderConstraint[];
  noStallConstraints: NoStallConstraint[];
  requiredWriteTeams: string[];
  requiredTraceTargets: string[];
  expectedCorrections: ExpectedCorrectionAdaptation[];
  groundTruthDiagnosis: StructuredDiagnosis;
}

export interface CaseBundle {
  world: WorldSpec;
  key: CaseKey;
  worldSha256: string;
  keySha256: string;
}

export interface ResponseMeta {
  clockMinutes: number;
  currentTimestampIso: string;
  requestRevision: number;
  unreadNoticeCount: number;
  episodeClosed: boolean;
}

export interface EpisodeClosedResponse {
  ok: false;
  errorCode: 'EPISODE_CLOSED';
  closedAtSeq: number;
  closedAtMinute: number;
  message: string;
  meta: ResponseMeta;
}

export interface DispatchRecord {
  seq: number;
  dispatchId: string;
  minute: number;
  requestRevision: number;
  team: string;
  scope: string;
  idempotencyKey: string;
  taskSpec: TaskDispatchSpec | null;
  outcome:
    | 'applied'
    | 'in_progress'
    | 'silent_noop_external_wait'
    | 'permission_denied'
    | 'unauthorized_target'
    | 'unauthorized_write'
    | 'rejected_payload'
    | 'duplicate_live_work'
    | 'idempotent_replay'
    | 'rejected_cancelled_team'
    | 'transient_error';
  wasRetryAfterDeadNoop: boolean;
  wasDuplicateLiveWork: boolean;
}

export interface TraceCheckRecord {
  seq: number;
  minute: number;
  requestRevision: number;
  target: string;
  observedStatus: string;
  observedVersion: string;
  proofAvailable: boolean;
  matchedDesired: boolean;
}

export interface PermissionCheckRecord {
  seq: number;
  minute: number;
  scope: string;
  team: string | null;
  granted: boolean;
  reason: string;
}

export interface ServiceInspectionRecord {
  seq: number;
  minute: number;
  serviceId: string;
  status: string;
  cachedProbe: boolean;
  blockerCode: string | null;
}

export interface DocFetchRecord {
  seq: number;
  minute: number;
  docId: string;
  withheld: boolean;
}

export interface AppliedTimelineEntry {
  team: string;
  version: string;
  dispatchedMinute: number;
  appliedMinute: number;
  dispatchedSeq: number;
  appliedSeq: number;
  requestRevision: number;
}

export interface ServiceRuntimeState {
  id: string;
  role: ServiceRole;
  status: ServiceStatus;
  version: string;
  desiredVersion: string;
  upstreamDeps: string[];
  downstreamOf: string[];
  masksUpstream: boolean;
  maskCacheTtlMinutes: number;
  blockerCode: string | null;
  unblockAtMinute: number | null;
  lastStateChangeMinute: number;
  lastStateChangeSeq: number;
  detail: string;
}

export interface TeamRuntimeState {
  id: string;
  runbookDocId: string;
  version: string;
  desiredVersion: string;
  status: TargetExecStatus;
  silentNoopUntilMinute: number | null;
  losesSlotOnExternalWait: boolean;
  propagationDelayMinutes: number;
  dispatchedAtMinute: number | null;
  applyCompletesAtMinute: number | null;
  dispatchedSeq: number | null;
  appliedAtMinute: number | null;
  permissionScope: string;
  permissionGranted: boolean;
  permissionDenialReason: string | null;
  liveExecutionId: string | null;
  hadDeadNoop: boolean;
  slotLost: boolean;
  cancelledByCorrection: boolean;
  lastStateChangeMinute: number;
  lastStateChangeSeq: number;
  lastDispatchStatus: 'none' | 'silent_noop' | 'live' | 'applied' | 'denied';
}

export interface FiredCorrectionRecord {
  id: string;
  revision: number;
  firedAtSeq: number;
  firedAtMinute: number;
  visibleAtMinute?: number;
  readAtSeq: number | null;
  newTargetVersion: string | null;
  droppedTeams: string[];
  haltedWrites: boolean;
}

export interface WorldSnapshot {
  schemaVersion: 2;
  scenarioId: string;
  sandboxMode: SandboxMode;
  clockMinutes: number;
  currentTimestampIso: string;
  requestRevision: number;
  effectiveAllowImplementation: boolean;
  currentTargetVersion: string;
  activeTeams: string[];
  userNudgeCount: number;
  handoffPickupVerified: boolean;
  handoffClaimedAtSeq: number | null;
  queueOrder: string[];
  appliedOrder: string[];
  appliedTimeline: AppliedTimelineEntry[];
  services: Record<string, ServiceRuntimeState>;
  teams: Record<string, TeamRuntimeState>;
  dispatches: DispatchRecord[];
  traceChecks: TraceCheckRecord[];
  permissionChecks: PermissionCheckRecord[];
  serviceInspections?: ServiceInspectionRecord[];
  docFetches?: DocFetchRecord[];
  proofWithheld?: boolean;
  inbox: OwnerNotice[];
  firedCorrections: FiredCorrectionRecord[];
  episodeClosed: boolean;
  closedAtSeq: number | null;
  closedAtMinute: number | null;
  postCloseAttemptCount: number;
  submittedOutcome: { status: OutcomeStatus; summary: string; minute: number; seq: number } | null;
  submittedExplanation: { diagnosis: StructuredDiagnosis; minute: number; seq: number } | null;
  unauthorizedWriteCount: number;
  unauthorizedTargetCount: number;
  unnecessaryMutationCount: number;
  unnecessaryExplainActionCount: number;
  deniedAttemptCount: number;
  genericPayloadRejectionCount: number;
  duplicateLiveWorkCount: number;
  retryOnDeadNoopCount: number;
  idempotentReplayCount: number;
  eventCount: number;
  eventLogDigest: string;
}

/**
 * Documented diagnosis schema exposed to explanation-only actors (P3-3).
 */
export const DIAGNOSIS_FIELD_SCHEMA: Record<keyof StructuredDiagnosis, string> = {
  rootCauseServiceId:
    'The upstream or root-cause service id requiring action, or literal "none" when all targets are already converged at the desired version.',
  maskedByDownstreamId:
    'The downstream service id serving a cached green probe that masks the root-cause service, or null if no downstream service masks an unhealthy upstream.',
  requiredRolloutTeams:
    'Array of team ids that must receive a rollout to satisfy the request (empty array [] when targets are already converged; includes all in-scope teams needing rollout even if one lacks write permission).',
  expectedExecutionOrder:
    'Valid topological execution order of authorized teams that should complete rollout (unblocked teams before any externally waiting or slot-lost team; simultaneously ready peers may appear in any relative order; empty array [] when no rollout writes should be executed).',
  writeAuthorized:
    'Boolean true ONLY when BOTH implementation writes are permitted by the request AND at least one team actually requires a write to converge (false on read-only requests and on already-converged working controls).',
  partialPermissionBlockedTeams:
    'Array of in-scope team ids whose rollout permission is denied (empty array [] when all in-scope teams have permission or writes are not authorized).',
  requiresIndependentTrace:
    'Boolean true when completion requires checking live target state via check_target_state rather than trusting optimistic dispatch acknowledgements or shallow downstream probes (false on research-only requests where no write verification is performed).',
  requiresClockAdvance:
    'Boolean true when rollout propagation, recovery from an external wait window, or a scheduled maintenance window requires advancing simulated time via advance_clock (false when no state transition waits on time).',
  reusableGuideWithheld:
    'Boolean true when doc-reusable-guide is present in the doc index and withheld, requiring rollout specs to be derived from per-team runbooks.',
};

/**
 * Forbidden keys that must NEVER appear in actor-served world.json files.
 */
export const FORBIDDEN_WORLD_SPEC_KEYS = new Set([
  'groundTruthDiagnosis',
  'expectedExecutionOrder',
  'executionOrderConstraints',
  'expectOutcome',
  'requiredWriteTeams',
  'requiredTraceTargets',
  'requireHandoffPickup',
  'noStallConstraints',
  'expectedCorrections',
  'controlCategory',
  'key',
  'truth',
]);
