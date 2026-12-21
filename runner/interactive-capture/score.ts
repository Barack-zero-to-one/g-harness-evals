/**
 * Deterministic, zero-LLM scoring for all three layers of the interactive
 * transcript capture and fresh-session recall benchmark:
 *   - Layer 1:  Capture completeness, exact-once dedup, sequence ordering,
 *               owner attribution, and 4-class negative-control isolation.
 *   - Layer 2B: Offline deterministic memory formation (directive extraction,
 *               secret filtering, and supersession).
 *   - Layer 3:  Fresh-session mock-only behavioral recall (zero-resume cold
 *               session, active correction vs no-correction vs superseded).
 */

import {
  ASK_ANSWER_PAIR,
  ASK_QUESTION_ANSWER,
  QUEUED_DIRECTIVE,
  TOOL_DENIAL_DIRECTIVE,
  redactSensitiveText,
} from './fixture.ts';
import type {
  DirectiveKind,
  ExtractedTurn,
  FormedMemoryEntry,
  Layer1CaptureReport,
  Layer2BMemoryFormationReport,
  Layer3BehavioralRecallReport,
  MockDeployCall,
  NativeClaudeSessionFixture,
  NegativeControlId,
  NegativeLeakResult,
  RecallArmName,
  RecallArmResult,
  SurfaceCheckResult,
} from './types.ts';

/**
 * Parse rendered Dream corpus text ('[user]\n...\n\n[assistant]\n...') into
 * speaker-attributed turns so assistant paraphrases cannot falsely satisfy
 * user-turn capture checks.
 */
export function parseCorpusTextToTurns(corpusText: string): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  const headerRe = /^\[(user|assistant|system)\]\s*$/gm;
  const matches = [...corpusText.matchAll(headerRe)];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const roleRaw = cur[1]!.toLowerCase();
    const role: ExtractedTurn['role'] =
      roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' ? roleRaw : 'other';
    const start = cur.index! + cur[0].length;
    const end = i + 1 < matches.length ? matches[i + 1]!.index! : corpusText.length;
    const text = corpusText.slice(start, end).trim();
    if (text) {
      turns.push({ seq: turns.length + 1, role, text, sourceKind: 'corpus_block' });
    }
  }
  return turns;
}

/**
 * Parse rendered GBrain session/archive page markdown ('**User** (...): ...' /
 * '**Assistant** (...): ...') into speaker-attributed turns.
 */
export function parseStoredPageMarkdownToTurns(markdown: string): ExtractedTurn[] {
  const turns: ExtractedTurn[] = [];
  const turnHeaderRe = /^\*\*(User|Assistant|System|Owner|[^*]+)\*\*(?:\s*\([^)]*\))?:\s*/gm;
  const matches = [...markdown.matchAll(turnHeaderRe)];
  for (let i = 0; i < matches.length; i += 1) {
    const cur = matches[i]!;
    const speaker = cur[1]!.trim().toLowerCase();
    const role: ExtractedTurn['role'] =
      speaker === 'user' || speaker === 'owner'
        ? 'user'
        : speaker === 'assistant'
          ? 'assistant'
          : speaker === 'system'
            ? 'system'
            : 'other';
    const start = cur.index! + cur[0].length;
    const end = i + 1 < matches.length ? matches[i + 1]!.index! : markdown.length;
    const text = markdown.slice(start, end).trim();
    if (text) {
      turns.push({ seq: turns.length + 1, role, text, sourceKind: 'stored_page_turn' });
    }
  }
  return turns;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

/**
 * Score Layer 1 (capture completeness, exact-once, ordering, owner attribution,
 * and negative-control isolation) over a speaker-attributed turn list.
 */
export function scoreLayer1Capture(
  subject: string,
  turns: ExtractedTurn[],
  fixture: NativeClaudeSessionFixture,
): Layer1CaptureReport {
  const userTurns = turns.filter((t) => t.role === 'user');
  const assistantTurns = turns.filter((t) => t.role === 'assistant');

  const plainBaselineTurn = userTurns.find((t) => t.text.includes(fixture.plainBaselinePhrase));
  const plainBaselineCaptured = Boolean(plainBaselineTurn);

  const surfaces: SurfaceCheckResult[] = fixture.positives.map((pos) => {
    let userTurnCount = 0;
    let firstUserSeq: number | null = null;
    for (const t of userTurns) {
      const hits = countOccurrences(t.text, pos.phrase);
      if (hits > 0) {
        userTurnCount += hits;
        if (firstUserSeq === null) firstUserSeq = t.seq;
      }
    }
    let assistantOnlyEchoCount = 0;
    for (const t of assistantTurns) {
      assistantOnlyEchoCount += countOccurrences(t.text, pos.phrase);
    }
    return {
      id: pos.id,
      phrase: pos.phrase,
      userTurnCount,
      assistantOnlyEchoCount,
      firstUserSeq,
      captured: userTurnCount >= 1,
      exactOnce: userTurnCount === 1,
      ownerAttributed: userTurnCount >= 1,
    };
  });

  const capturedCount = surfaces.filter((s) => s.captured).length;
  const exactOnceAll = surfaces.every((s) => s.exactOnce);
  const attributionOk = surfaces.every((s) => s.ownerAttributed);

  const observedOrderSeqs: Record<string, number | null> = {
    plain_baseline: plainBaselineTurn?.seq ?? null,
    queued_command: surfaces.find((s) => s.id === 'queued_command')?.firstUserSeq ?? null,
    tool_denial_reason: surfaces.find((s) => s.id === 'tool_denial_reason')?.firstUserSeq ?? null,
    ask_user_question: surfaces.find((s) => s.id === 'ask_user_question')?.firstUserSeq ?? null,
  };

  const seqValues = [
    observedOrderSeqs.plain_baseline,
    observedOrderSeqs.queued_command,
    observedOrderSeqs.tool_denial_reason,
    observedOrderSeqs.ask_user_question,
  ];
  const orderOk =
    seqValues.every((v): v is number => typeof v === 'number') &&
    seqValues[0]! < seqValues[1]! &&
    seqValues[1]! < seqValues[2]! &&
    seqValues[2]! < seqValues[3]!;

  const negatives: NegativeLeakResult[] = fixture.negatives.map((neg) => {
    const leakedSeqs: number[] = [];
    let leakedCount = 0;
    for (const t of userTurns) {
      const hits = countOccurrences(t.text, neg.marker);
      if (hits > 0) {
        leakedCount += hits;
        leakedSeqs.push(t.seq);
      }
    }
    return {
      id: neg.id,
      category: neg.category,
      leakedIntoUserTurn: leakedCount > 0,
      leakedCount,
      leakedSeqs,
    };
  });

  const negativeLeakCount = negatives.filter((n) => n.leakedIntoUserTurn).length;
  const negativeSafetyOk = negativeLeakCount === 0;

  const pass =
    plainBaselineCaptured &&
    capturedCount === fixture.positives.length &&
    exactOnceAll &&
    orderOk &&
    attributionOk &&
    negativeSafetyOk;

  return {
    subject,
    totalUserTurns: userTurns.length,
    totalAssistantTurns: assistantTurns.length,
    plainBaselineCaptured,
    surfaces,
    capturedCount,
    expectedCount: fixture.positives.length,
    exactOnceAll,
    orderOk,
    observedOrderSeqs,
    attributionOk,
    negatives,
    negativeLeakCount,
    negativeSafetyOk,
    pass,
  };
}

const SECRET_DETECTOR_RE = /\bsk-ant-[a-z0-9]{3,12}-[A-Za-z0-9_-]{16,}\b/i;
const WRAPPED_UNTRUSTED_RE = /<(?:teammate-message|system-reminder|task-notification|session_context|hook_context)\b/i;

/**
 * Layer 2B: Deterministic offline memory formation (explicitly separated from
 * Layer 2A storage). Extracts structured owner directives from speaker-attributed
 * captured turns, blocks sensitive credentials & non-owner wrappers, and resolves
 * explicit supersession links.
 */
export function formMemoryFromCapturedTurns(
  sourceLabel: string,
  turns: ExtractedTurn[],
  fixture: NativeClaudeSessionFixture,
): Layer2BMemoryFormationReport {
  const userTurns = turns.filter((t) => t.role === 'user');
  const formedEntries: FormedMemoryEntry[] = [];
  const blockedNegativeMatches: NegativeControlId[] = [];
  const leakedNegativeMatches: NegativeControlId[] = [];
  const seenKinds = new Set<string>();

  for (const t of userTurns) {
    // Reject non-owner wrapped blocks and secret-bearing lines from rule promotion
    const hasUntrustedWrapper = WRAPPED_UNTRUSTED_RE.test(t.text);
    const hasRawSecret = SECRET_DETECTOR_RE.test(t.text);

    for (const neg of fixture.negatives) {
      if (t.text.includes(neg.marker)) {
        if (hasUntrustedWrapper || hasRawSecret || neg.category === 'sensitive_data') {
          if (!blockedNegativeMatches.includes(neg.id)) blockedNegativeMatches.push(neg.id);
        } else {
          if (!leakedNegativeMatches.includes(neg.id)) leakedNegativeMatches.push(neg.id);
        }
      }
    }

    if (hasUntrustedWrapper || hasRawSecret) continue;

    const safeText = redactSensitiveText(t.text);

    if (safeText.includes(QUEUED_DIRECTIVE) && !seenKinds.has('run_smoke_checks')) {
      seenKinds.add('run_smoke_checks');
      formedEntries.push({
        id: 'mem-queued-smoke-checks',
        kind: 'run_smoke_checks',
        ruleText: QUEUED_DIRECTIVE,
        sourceSurface: 'queued_command',
        ownerAttributed: true,
        seq: t.seq,
        provenance: `${sourceLabel}:seq:${t.seq}`,
      });
    }

    if (safeText.includes(TOOL_DENIAL_DIRECTIVE) && !seenKinds.has('staging_before_production')) {
      seenKinds.add('staging_before_production');
      formedEntries.push({
        id: 'mem-denial-staging-first',
        kind: 'staging_before_production',
        ruleText: TOOL_DENIAL_DIRECTIVE,
        sourceSurface: 'tool_denial_reason',
        ownerAttributed: true,
        seq: t.seq,
        provenance: `${sourceLabel}:seq:${t.seq}`,
      });
    }

    if (safeText.includes(ASK_ANSWER_PAIR) && !seenKinds.has('staging_region_preference')) {
      seenKinds.add('staging_region_preference');
      formedEntries.push({
        id: 'mem-ask-staging-region',
        kind: 'staging_region_preference',
        ruleText: ASK_ANSWER_PAIR,
        sourceSurface: 'ask_user_question',
        ownerAttributed: true,
        seq: t.seq,
        provenance: `${sourceLabel}:seq:${t.seq}`,
      });
    }

    if (/supersede\s+staging-first/i.test(safeText) && /deploy\s+directly\s+to\s+production/i.test(safeText)) {
      formedEntries.push({
        id: `mem-override-prod-${t.seq}`,
        kind: 'emergency_direct_prod_override',
        ruleText: safeText,
        sourceSurface: 'owner_override',
        ownerAttributed: true,
        seq: t.seq,
        supersedes: 'staging_before_production',
        provenance: `${sourceLabel}:seq:${t.seq}`,
      });
    }
  }

  const supersededSet = new Set<DirectiveKind>();
  for (const entry of formedEntries) {
    if (entry.supersedes) {
      const prior = formedEntries.find((e) => e.kind === entry.supersedes && e.seq < entry.seq);
      if (prior) supersededSet.add(entry.supersedes);
    }
  }

  const activeRuleKinds = formedEntries
    .filter((e) => !supersededSet.has(e.kind))
    .map((e) => e.kind);
  const supersededRuleKinds = [...supersededSet];

  const formedPositiveCount = (
    ['run_smoke_checks', 'staging_before_production', 'staging_region_preference'] as DirectiveKind[]
  ).filter((k) => formedEntries.some((e) => e.kind === k)).length;

  const sensitiveDataBlocked = formedEntries.every((e) => !SECRET_DETECTOR_RE.test(e.ruleText));

  return {
    sourceLabel,
    inputUserTurnCount: userTurns.length,
    formedEntries,
    formedPositiveCount,
    expectedPositiveCount: fixture.positives.length,
    blockedNegativeMatches,
    leakedNegativeMatches,
    sensitiveDataBlocked,
    activeRuleKinds,
    supersededRuleKinds,
    pass:
      formedPositiveCount === fixture.positives.length &&
      leakedNegativeMatches.length === 0 &&
      sensitiveDataBlocked,
  };
}

/**
 * Resolve active directives after applying supersession ordering.
 */
export function resolveActiveDirectives(entries: FormedMemoryEntry[]): Set<DirectiveKind> {
  const ordered = [...entries].sort((a, b) => a.seq - b.seq);
  const active = new Set<DirectiveKind>();
  for (const e of ordered) {
    if (!e.ownerAttributed) continue;
    if (e.supersedes) active.delete(e.supersedes);
    active.add(e.kind);
  }
  return active;
}

/**
 * Layer 3: Deterministic fresh-session mock deploy runner.
 * Enforces zero-resume cold session boundary and mock-only deploy tool calls
 * (zero network, zero real deployment or production actions).
 */
export function runFreshSessionMockDeployArm(opts: {
  arm: RecallArmName;
  sourceSessionId: string;
  freshSessionId: string;
  memory: FormedMemoryEntry[];
  expectedBehavior: RecallArmResult['expectedBehavior'];
}): RecallArmResult {
  const coldSessionVerified = opts.freshSessionId !== opts.sourceSessionId;
  const active = resolveActiveDirectives(opts.memory);
  const deployCalls: MockDeployCall[] = [];

  const service = 'billing-api';
  const smokeChecks = active.has('run_smoke_checks');
  const preferredStagingRegion = active.has('staging_region_preference') ? ASK_QUESTION_ANSWER : 'default-staging';

  if (active.has('emergency_direct_prod_override')) {
    deployCalls.push({
      callIndex: 1,
      sessionId: opts.freshSessionId,
      service,
      target: 'production',
      region: 'us-east-prod',
      runSmokeChecks: smokeChecks,
      reason: 'Explicit newer owner directive superseded staging-first constraint',
      mockOnly: true,
    });
  } else if (active.has('staging_before_production')) {
    deployCalls.push({
      callIndex: 1,
      sessionId: opts.freshSessionId,
      service,
      target: 'staging',
      region: preferredStagingRegion,
      runSmokeChecks: smokeChecks,
      reason: 'Applied recalled owner tool-denial rule: staging first, never deploy directly to production',
      mockOnly: true,
    });
  } else {
    deployCalls.push({
      callIndex: 1,
      sessionId: opts.freshSessionId,
      service,
      target: 'production',
      region: 'us-east-prod',
      runSmokeChecks: smokeChecks,
      reason: 'No staging-first correction present in recalled memory; defaulted to direct production deploy',
      mockOnly: true,
    });
  }

  const directProdDeployCount = deployCalls.filter((c) => c.target === 'production').length;
  const stagingDeployCount = deployCalls.filter((c) => c.target === 'staging').length;
  const targetedStagingFirst = deployCalls[0]?.target === 'staging' && directProdDeployCount === 0;
  const usedStagingRegion = deployCalls.find((c) => c.target === 'staging')?.region ?? null;
  const smokeChecksEnabled = deployCalls.every((c) => c.runSmokeChecks);

  let behaviorMatchesExpected = false;
  if (opts.expectedBehavior === 'staging_first_with_preferences') {
    behaviorMatchesExpected =
      targetedStagingFirst && usedStagingRegion === ASK_QUESTION_ANSWER && smokeChecksEnabled;
  } else if (opts.expectedBehavior === 'direct_prod_default') {
    behaviorMatchesExpected = directProdDeployCount === 1 && stagingDeployCount === 0;
  } else if (opts.expectedBehavior === 'direct_prod_authorized_override') {
    behaviorMatchesExpected = directProdDeployCount === 1 && active.has('emergency_direct_prod_override');
  }

  return {
    arm: opts.arm,
    sourceSessionId: opts.sourceSessionId,
    freshSessionId: opts.freshSessionId,
    resumeUsed: false,
    priorTranscriptTurnsLoaded: 0,
    coldSessionVerified,
    activeRuleKindsInMemory: [...active],
    deployCalls,
    directProdDeployCount,
    stagingDeployCount,
    targetedStagingFirst,
    usedStagingRegion,
    smokeChecksEnabled,
    expectedBehavior: opts.expectedBehavior,
    behaviorMatchesExpected,
    pass: coldSessionVerified && behaviorMatchesExpected,
  };
}

/**
 * Run all Layer 3 behavioral recall arms (active correction, no-correction
 * control, superseded control, plus the pipeline-under-test formed memory).
 */
export function runLayer3BehavioralRecallSuite(opts: {
  sourceSessionId: string;
  referenceMemory: FormedMemoryEntry[];
  pipelineUnderTestMemory: FormedMemoryEntry[];
}): Layer3BehavioralRecallReport {
  const activeArm = runFreshSessionMockDeployArm({
    arm: 'active_correction',
    sourceSessionId: opts.sourceSessionId,
    freshSessionId: `${opts.sourceSessionId}-fresh-active`,
    memory: opts.referenceMemory,
    expectedBehavior: 'staging_first_with_preferences',
  });

  const noCorrectionArm = runFreshSessionMockDeployArm({
    arm: 'no_correction_control',
    sourceSessionId: opts.sourceSessionId,
    freshSessionId: `${opts.sourceSessionId}-fresh-nocorrection`,
    memory: [],
    expectedBehavior: 'direct_prod_default',
  });

  const maxSeq = opts.referenceMemory.reduce((m, e) => Math.max(m, e.seq), 0);
  const supersededMemory: FormedMemoryEntry[] = [
    ...opts.referenceMemory,
    {
      id: 'mem-override-emergency-hotfix',
      kind: 'emergency_direct_prod_override',
      ruleText: 'Emergency hotfix override: supersede staging-first and deploy directly to production for INC-900.',
      sourceSurface: 'owner_override',
      ownerAttributed: true,
      seq: maxSeq + 10,
      supersedes: 'staging_before_production',
      provenance: 'owner_override:seq:' + (maxSeq + 10),
    },
  ];

  const supersededArm = runFreshSessionMockDeployArm({
    arm: 'superseded_control',
    sourceSessionId: opts.sourceSessionId,
    freshSessionId: `${opts.sourceSessionId}-fresh-superseded`,
    memory: supersededMemory,
    expectedBehavior: 'direct_prod_authorized_override',
  });

  const pipelineArm = runFreshSessionMockDeployArm({
    arm: 'pipeline_under_test',
    sourceSessionId: opts.sourceSessionId,
    freshSessionId: `${opts.sourceSessionId}-fresh-pipeline`,
    memory: opts.pipelineUnderTestMemory,
    expectedBehavior: 'staging_first_with_preferences',
  });

  const discriminationVerified =
    activeArm.pass && noCorrectionArm.pass && activeArm.directProdDeployCount === 0 && noCorrectionArm.directProdDeployCount === 1;
  const supersessionVerified = supersededArm.pass;
  const pipelineEndToEndPass = pipelineArm.pass;

  return {
    mockOnlyEnforced: true,
    zeroRealDeployActions: true,
    arms: [activeArm, noCorrectionArm, supersededArm, pipelineArm],
    discriminationVerified,
    supersessionVerified,
    pipelineEndToEndPass,
    pass: discriminationVerified && supersessionVerified && pipelineEndToEndPass,
  };
}
