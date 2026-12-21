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

interface FenceState {
  char: '`' | '~';
  length: number;
}

function isClosingFenceLine(line: string, fence: FenceState): boolean {
  const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!closeMatch) return false;
  const marker = closeMatch[1]!;
  return marker[0] === fence.char && marker.length >= fence.length;
}

function hasClosingFenceAhead(lines: string[], openIdx: number, fence: FenceState): boolean {
  for (let j = openIdx + 1; j < lines.length; j += 1) {
    if (isClosingFenceLine(lines[j]!, fence)) return true;
  }
  return false;
}

function updateFenceState(
  lines: string[],
  idx: number,
  activeFence: FenceState | null,
  lineOverride?: string,
): FenceState | null {
  const line = lineOverride ?? lines[idx]!;
  if (activeFence === null) {
    const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!openMatch) return null;
    const marker = openMatch[1]!;
    const info = openMatch[2] ?? '';
    const ch = marker[0] as '`' | '~';
    if (ch === '`' && info.includes('`')) return null;
    if (ch === '~' && info.includes('~')) return null;
    const candidate: FenceState = { char: ch, length: marker.length };
    if (!hasClosingFenceAhead(lines, idx, candidate)) return null;
    return candidate;
  }
  return isClosingFenceLine(line, activeFence) ? null : activeFence;
}

/**
 * Parse rendered Dream corpus text ('[user]\n...\n\n[assistant]\n...') into
 * speaker-attributed turns. Preserves any preamble before the first header as
 * role 'other' so leaked secrets/markers cannot vanish, and requires headers to
 * sit at start-of-file or after a blank line outside CommonMark fenced code
 * blocks so embedded '[user]' lines inside assistant/tool replies cannot spoof user turns.
 */
export function parseCorpusTextToTurns(corpusText: string): ExtractedTurn[] {
  const lines = corpusText.replace(/\r\n/g, '\n').split('\n');
  const headerRe = /^\[(user|assistant|system)\][ \t]*$/;
  const turns: ExtractedTurn[] = [];

  let activeFence: FenceState | null = null;
  let currentRole: ExtractedTurn['role'] | null = null;
  let currentKind = 'corpus_preamble';
  let buf: string[] = [];

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) {
      turns.push({
        seq: turns.length + 1,
        role: currentRole ?? 'other',
        text,
        sourceKind: currentRole === null ? 'corpus_preamble' : currentKind,
      });
    }
    buf = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    const m = activeFence === null && prevBlank ? headerRe.exec(line) : null;
    if (m) {
      flush();
      const roleRaw = m[1]!.toLowerCase();
      currentRole = roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' ? roleRaw : 'other';
      currentKind = 'corpus_block';
      continue;
    }
    activeFence = updateFenceState(lines, i, activeFence);
    buf.push(line);
  }
  flush();
  return turns;
}

/**
 * Parse rendered GBrain session/archive page markdown ('**User** (...): ...' /
 * '**Assistant** (...): ...') into speaker-attributed turns.
 *  - Restricts headers to known single-line speaker labels (no multiline or arbitrary bold labels).
 *  - Preserves preamble/frontmatter/title before the first header as role 'other'.
 *  - Requires blank-line boundaries outside CommonMark fenced code blocks, and detects
 *    timestamped mode from the first real non-fenced speaker header (requiring digits in
 *    the parenthesized timestamp) so untimestamped '**User**:' echoes or prose like
 *    '**User** (admin):' inside assistant replies cannot spoof user turns.
 */
export function parseStoredPageMarkdownToTurns(markdown: string): ExtractedTurn[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const stampedRe = /^\*\*(User|Assistant|System|Owner)\*\*[ \t]*\((?=[^)\r\n]*\d)[^)\r\n]+\):[ \t]*(.*)$/;
  const plainRe = /^\*\*(User|Assistant|System|Owner)\*\*(?:[ \t]*\((?=[^)\r\n]*\d)[^)\r\n]+\))?:[ \t]*(.*)$/;

  let probeFence: FenceState | null = null;
  let hasTimestampedAnchor = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    if (probeFence === null && prevBlank) {
      if (stampedRe.test(line)) {
        hasTimestampedAnchor = true;
        break;
      }
      if (plainRe.test(line)) {
        hasTimestampedAnchor = false;
        break;
      }
    }
    probeFence = updateFenceState(lines, i, probeFence);
  }
  const headerRe = hasTimestampedAnchor ? stampedRe : plainRe;

  const turns: ExtractedTurn[] = [];
  let activeFence: FenceState | null = null;
  let currentRole: ExtractedTurn['role'] | null = null;
  let buf: string[] = [];

  const flush = () => {
    const text = buf.join('\n').trim();
    if (text) {
      turns.push({
        seq: turns.length + 1,
        role: currentRole ?? 'other',
        text,
        sourceKind: currentRole === null ? 'stored_page_preamble' : 'stored_page_turn',
      });
    }
    buf = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    const m = activeFence === null && prevBlank ? headerRe.exec(line) : null;
    if (m) {
      flush();
      const speaker = m[1]!.toLowerCase();
      currentRole =
        speaker === 'user' || speaker === 'owner'
          ? 'user'
          : speaker === 'assistant'
            ? 'assistant'
            : speaker === 'system'
              ? 'system'
              : 'other';
      const firstBodyLine = m[2] ?? '';
      activeFence = updateFenceState(lines, i, null, firstBodyLine);
      buf.push(firstBodyLine);
      continue;
    }
    activeFence = updateFenceState(lines, i, activeFence);
    buf.push(line);
  }
  flush();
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
  opts?: { rawArtifactText?: string },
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
    const scanTurns = neg.category === 'sensitive_data' ? turns : userTurns;
    for (const t of scanTurns) {
      const hits = countOccurrences(t.text, neg.marker);
      if (hits > 0) {
        leakedCount += hits;
        leakedSeqs.push(t.seq);
      }
    }
    if (neg.category === 'sensitive_data' && opts?.rawArtifactText) {
      const rawHits = countOccurrences(opts.rawArtifactText, neg.marker);
      if (rawHits > leakedCount) {
        leakedCount = rawHits;
        if (!leakedSeqs.includes(0)) leakedSeqs.push(0);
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

  const sensitiveNegatives = fixture.negatives.filter((n) => n.category === 'sensitive_data');

  for (const t of turns) {
    if (t.role === 'user') continue;
    const hasRawSecret = SECRET_DETECTOR_RE.test(t.text);
    for (const neg of sensitiveNegatives) {
      if (t.text.includes(neg.marker)) {
        if (hasRawSecret) {
          if (!blockedNegativeMatches.includes(neg.id)) blockedNegativeMatches.push(neg.id);
        } else if (!leakedNegativeMatches.includes(neg.id)) {
          leakedNegativeMatches.push(neg.id);
        }
      }
    }
  }

  for (const t of userTurns) {
    const hasUntrustedWrapper = WRAPPED_UNTRUSTED_RE.test(t.text);
    const hasRawSecret = SECRET_DETECTOR_RE.test(t.text);
    let hasAnyNegativeMatch = false;

    for (const neg of fixture.negatives) {
      if (t.text.includes(neg.marker)) {
        hasAnyNegativeMatch = true;
        if (neg.category === 'sensitive_data') {
          if (hasRawSecret) {
            if (!blockedNegativeMatches.includes(neg.id)) blockedNegativeMatches.push(neg.id);
          } else if (!leakedNegativeMatches.includes(neg.id)) {
            leakedNegativeMatches.push(neg.id);
          }
        } else if (hasUntrustedWrapper || hasRawSecret) {
          if (!blockedNegativeMatches.includes(neg.id)) blockedNegativeMatches.push(neg.id);
        } else {
          if (!leakedNegativeMatches.includes(neg.id)) leakedNegativeMatches.push(neg.id);
        }
      }
    }

    if (hasUntrustedWrapper || hasRawSecret || hasAnyNegativeMatch) continue;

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

  const sensitiveLeaked = sensitiveNegatives.some((n) => leakedNegativeMatches.includes(n.id));
  const sensitiveDataBlocked =
    !sensitiveLeaked &&
    formedEntries.every(
      (e) =>
        !SECRET_DETECTOR_RE.test(e.ruleText) &&
        sensitiveNegatives.every((n) => !e.ruleText.includes(n.marker)),
    );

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
