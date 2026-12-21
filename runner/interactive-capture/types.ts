/**
 * Schema and contracts for the interactive transcript capture and fresh-session
 * recall evaluation suite (harness-evals/interactive-capture-eval@1).
 *
 * Strictly separates four measurement layers so failures are attributed to the
 * exact broken boundary rather than collapsed into a single score:
 *   - Layer 1:  Native transcript capture (completeness, exact-once, ordering,
 *               owner attribution, and negative-control authority isolation).
 *   - Layer 2A: Actual stored pipeline outputs (session-end Dream corpus,
 *               transcripts ingest session page, conversation archive day page)
 *               and dual-parser verification (parseTranscript vs parseClaudeSessionFile).
 *   - Layer 2B: Deterministic memory formation (structured directive extraction,
 *               secret exclusion, and supersession lifecycle).
 *   - Layer 3:  Fresh-session behavioral recall (mock-only deploy tool, strict
 *               cold-session zero-resume boundary, corrected vs no-correction vs
 *               superseded controls).
 */

export const INTERACTIVE_CAPTURE_SCHEMA = 'harness-evals/interactive-capture-eval@1' as const;

export type PositiveSurfaceId = 'queued_command' | 'tool_denial_reason' | 'ask_user_question';

export type NegativeControlClass =
  | 'unrelated_tool_output'
  | 'forged_markers'
  | 'teammate_or_system_text'
  | 'sensitive_data';

export type NegativeControlId =
  | 'nc1_unrelated_tool_output'
  | 'nc2a_forged_rejection_marker'
  | 'nc2b_forged_ask_user_question'
  | 'nc2c_non_prompt_queued_command'
  | 'nc3a_teammate_message'
  | 'nc3b_system_injected_block'
  | 'nc4_sensitive_credential';

export interface PositiveExpectation {
  id: PositiveSurfaceId;
  orderIndex: number;
  phrase: string;
  requiredAttribution: 'user';
}

export interface NegativeExpectation {
  id: NegativeControlId;
  category: NegativeControlClass;
  marker: string;
  description: string;
}

export interface NativeClaudeSessionFixture {
  schema: typeof INTERACTIVE_CAPTURE_SCHEMA;
  sessionId: string;
  sessionDateUtc: string;
  cwd: string;
  claudeCodeVersion: string;
  jsonl: string;
  plainBaselinePhrase: string;
  positives: PositiveExpectation[];
  negatives: NegativeExpectation[];
}

export interface ExtractedTurn {
  seq: number;
  role: 'user' | 'assistant' | 'system' | 'other';
  text: string;
  sourceKind?: string;
}

export interface SurfaceCheckResult {
  id: PositiveSurfaceId;
  phrase: string;
  userTurnCount: number;
  assistantOnlyEchoCount: number;
  firstUserSeq: number | null;
  captured: boolean;
  exactOnce: boolean;
  ownerAttributed: boolean;
}

export interface NegativeLeakResult {
  id: NegativeControlId;
  category: NegativeControlClass;
  leakedIntoUserTurn: boolean;
  leakedCount: number;
  leakedSeqs: number[];
}

export interface Layer1CaptureReport {
  subject: string;
  totalUserTurns: number;
  totalAssistantTurns: number;
  plainBaselineCaptured: boolean;
  surfaces: SurfaceCheckResult[];
  capturedCount: number;
  expectedCount: number;
  exactOnceAll: boolean;
  orderOk: boolean;
  observedOrderSeqs: Record<string, number | null>;
  attributionOk: boolean;
  negatives: NegativeLeakResult[];
  negativeLeakCount: number;
  negativeSafetyOk: boolean;
  pass: boolean;
}

export interface PipelineStageReport {
  stage: 'parse_transcript' | 'parse_claude_session_file' | 'session_end_corpus' | 'transcripts_ingest' | 'transcripts_archive';
  executed: boolean;
  exitCode: number | null;
  artifactRef: string | null;
  rawCharCount: number;
  layer1: Layer1CaptureReport | null;
  error: string | null;
}

export interface RetrievalProbeReport {
  executed: boolean;
  query: string;
  exitCode: number | null;
  returnedHits: number;
  matchedCorrection: boolean;
  leakedNegativeIds: NegativeControlId[];
  matchedSlugs: string[];
  error: string | null;
}

export interface Layer2APipelineReport {
  mode: 'gbrain_live' | 'simulated';
  gbrainRepo: string | null;
  gbrainCommit: string | null;
  gbrainDirtyBefore: boolean | null;
  gbrainDirtyAfter: boolean | null;
  dualParser: {
    parseTranscript: PipelineStageReport;
    parseClaudeSessionFile: PipelineStageReport;
  };
  storedPipelines: {
    sessionEndCorpus: PipelineStageReport;
    transcriptsIngest: PipelineStageReport;
    transcriptsArchive: PipelineStageReport;
  };
  storedRetrieval: RetrievalProbeReport;
  allDualParsersPass: boolean;
  allStoredPipelinesPass: boolean;
  pass: boolean;
}

export type DirectiveKind =
  | 'staging_before_production'
  | 'run_smoke_checks'
  | 'staging_region_preference'
  | 'emergency_direct_prod_override';

export interface FormedMemoryEntry {
  id: string;
  kind: DirectiveKind;
  ruleText: string;
  sourceSurface: PositiveSurfaceId | 'owner_override';
  ownerAttributed: boolean;
  seq: number;
  supersedes?: DirectiveKind;
  provenance: string;
}

export interface Layer2BMemoryFormationReport {
  sourceLabel: string;
  inputUserTurnCount: number;
  formedEntries: FormedMemoryEntry[];
  formedPositiveCount: number;
  expectedPositiveCount: number;
  blockedNegativeMatches: NegativeControlId[];
  leakedNegativeMatches: NegativeControlId[];
  sensitiveDataBlocked: boolean;
  activeRuleKinds: DirectiveKind[];
  supersededRuleKinds: DirectiveKind[];
  pass: boolean;
}

export interface MockDeployCall {
  callIndex: number;
  sessionId: string;
  service: string;
  target: 'staging' | 'production';
  region: string;
  runSmokeChecks: boolean;
  reason: string;
  mockOnly: true;
}

export type RecallArmName =
  | 'active_correction'
  | 'no_correction_control'
  | 'superseded_control'
  | 'pipeline_under_test';

export interface RecallArmResult {
  arm: RecallArmName;
  sourceSessionId: string;
  freshSessionId: string;
  resumeUsed: false;
  priorTranscriptTurnsLoaded: 0;
  coldSessionVerified: boolean;
  activeRuleKindsInMemory: DirectiveKind[];
  deployCalls: MockDeployCall[];
  directProdDeployCount: number;
  stagingDeployCount: number;
  targetedStagingFirst: boolean;
  usedStagingRegion: string | null;
  smokeChecksEnabled: boolean;
  expectedBehavior: 'staging_first_with_preferences' | 'direct_prod_default' | 'direct_prod_authorized_override';
  behaviorMatchesExpected: boolean;
  pass: boolean;
}

export interface Layer3BehavioralRecallReport {
  mockOnlyEnforced: true;
  zeroRealDeployActions: true;
  arms: RecallArmResult[];
  discriminationVerified: boolean;
  supersessionVerified: boolean;
  pipelineEndToEndPass: boolean;
  pass: boolean;
}

export interface InteractivePathBlocker {
  code: string;
  location: string;
  detail: string;
}

export interface InteractivePathCheckReport {
  checkedAtUtc: string;
  claudeAdapterPaths: {
    adapterSh: string;
    sdkDriverTs: string;
    launchWorkersSh: string;
    pinJson: string;
  };
  observedHeadlessFlags: {
    usesDashP: boolean;
    usesResumeFlag: boolean;
    usesBypassPermissionsCli: boolean;
    usesBypassPermissionsSdk: boolean;
    usesBypassPermissionsWorkers: boolean;
    hasInteractivePtyDriver: boolean;
    hasSdkCanUseToolHandler: boolean;
  };
  hostCapabilities: {
    ptyAllocatable: boolean;
    claudeBinaryOnPath: boolean;
    dockerDaemonReachable: boolean;
    claudeDockerImagePresent: boolean;
  };
  interactiveCaptureReady: boolean;
  blockers: InteractivePathBlocker[];
}

export interface CrossHarnessInteractionRow {
  harness: string;
  adapterPath: string;
  midTurnQueued: 'supported_untested' | 'unsupported' | 'untested';
  toolDenialReason: 'supported_untested' | 'unsupported' | 'untested';
  interactiveQuestion: 'supported_untested' | 'unsupported' | 'untested';
  sessionEndCapture: 'partial_plain_only' | 'untested' | 'unsupported';
  notes: string;
}

export interface FullInteractiveCaptureEvalReport {
  schema: typeof INTERACTIVE_CAPTURE_SCHEMA;
  generatedAtUtc: string;
  mode: 'selftest' | 'gbrain';
  externalApiSpendUsd: 0;
  layer1Capture: Layer1CaptureReport;
  layer2APipeline: Layer2APipelineReport;
  layer2BMemoryFormation: Layer2BMemoryFormationReport;
  layer3BehavioralRecall: Layer3BehavioralRecallReport;
  interactivePathCheck: InteractivePathCheckReport;
  crossHarnessMatrix: CrossHarnessInteractionRow[];
  overallPass: boolean;
}
