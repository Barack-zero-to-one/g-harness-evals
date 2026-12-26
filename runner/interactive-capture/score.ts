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
  ASK_QUESTION_PROMPT,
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

interface FenceSpec {
  char: '`' | '~';
  length: number;
}

function parseOpeningFence(line: string): FenceSpec | null {
  const openMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
  if (!openMatch) return null;
  const marker = openMatch[1]!;
  const info = openMatch[2] ?? '';
  const ch = marker[0] as '`' | '~';
  // Per CommonMark 0.31.2 §4.5, backtick fence info strings cannot contain backticks,
  // whereas tilde fence info strings may contain tildes.
  if (ch === '`' && info.includes('`')) return null;
  return { char: ch, length: marker.length };
}

function parseClosingFence(line: string): FenceSpec | null {
  const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!closeMatch) return null;
  const marker = closeMatch[1]!;
  return { char: marker[0] as '`' | '~', length: marker.length };
}

function closesFence(closer: FenceSpec | null, opener: FenceSpec): boolean {
  return closer !== null && closer.char === opener.char && closer.length >= opener.length;
}

/**
 * Compute in O(N) time which line indices sit inside closed CommonMark fenced code blocks:
 *  - Pass A pairs all intra-turn fences within each speaker segment first so a later turn's
 *    real code block can never be hijacked to close an earlier turn's unclosed fence.
 *  - Pass B (only when allowCrossHeader is true, never starting from preamble and crossing at
 *    most one speaker header) pairs genuine single-block fenced quotes over embedded headers.
 */
function computeFencedMask(
  lines: string[],
  headerStarts: number[],
  openerOverrides: ReadonlyMap<number, string>,
  opts: { allowCrossHeader: boolean },
): Uint8Array {
  const n = lines.length;
  const fenced = new Uint8Array(n);
  const claimed = new Uint8Array(n);
  if (n === 0) return fenced;

  const headerSet = new Set(headerStarts);
  const openers: Array<FenceSpec | null> = new Array(n);
  const closers: Array<FenceSpec | null> = new Array(n);
  for (let i = 0; i < n; i += 1) {
    if (headerSet.has(i)) {
      const override = openerOverrides.get(i);
      openers[i] = override !== undefined ? parseOpeningFence(override) : null;
      closers[i] = null;
    } else {
      openers[i] = parseOpeningFence(lines[i]!);
      closers[i] = parseClosingFence(lines[i]!);
    }
  }

  const segments: Array<{ start: number; end: number; isHeaderSegment: boolean }> = [];
  if (headerStarts.length === 0) {
    segments.push({ start: 0, end: n, isHeaderSegment: false });
  } else {
    if (headerStarts[0]! > 0) {
      segments.push({ start: 0, end: headerStarts[0]!, isHeaderSegment: false });
    }
    for (let s = 0; s < headerStarts.length; s += 1) {
      const start = headerStarts[s]!;
      const end = s + 1 < headerStarts.length ? headerStarts[s + 1]! : n;
      segments.push({ start, end, isHeaderSegment: true });
    }
  }

  // Pass A: intra-segment pairing (O(N))
  for (const seg of segments) {
    const len = seg.end - seg.start;
    if (len < 2) continue;
    const maxBacktickAfter = new Int32Array(len);
    const maxTildeAfter = new Int32Array(len);
    let maxBt = 0;
    let maxTi = 0;
    for (let i = seg.end - 1; i >= seg.start; i -= 1) {
      maxBacktickAfter[i - seg.start] = maxBt;
      maxTildeAfter[i - seg.start] = maxTi;
      const cl = closers[i]!;
      if (cl) {
        if (cl.char === '`' && cl.length > maxBt) maxBt = cl.length;
        if (cl.char === '~' && cl.length > maxTi) maxTi = cl.length;
      }
    }
    for (let i = seg.start; i < seg.end; i += 1) {
      const op = openers[i];
      if (!op) continue;
      const maxClose = op.char === '`' ? maxBacktickAfter[i - seg.start]! : maxTildeAfter[i - seg.start]!;
      if (maxClose < op.length) continue;
      for (let j = i + 1; j < seg.end; j += 1) {
        if (closesFence(closers[j]!, op)) {
          claimed[i] = 1;
          for (let k = i + 1; k <= j; k += 1) {
            fenced[k] = 1;
            claimed[k] = 1;
          }
          i = j;
          break;
        }
      }
    }
  }

  // Pass B: cross-header pairing across at most 1 header boundary (O(N))
  if (opts.allowCrossHeader) {
    for (let s = 0; s + 1 < segments.length; s += 1) {
      const seg = segments[s]!;
      if (!seg.isHeaderSegment) continue;
      const nextSeg = segments[s + 1]!;
      let maxBt = 0;
      let maxTi = 0;
      for (let i = nextSeg.end - 1; i >= nextSeg.start; i -= 1) {
        if (claimed[i]) continue;
        const cl = closers[i]!;
        if (cl) {
          if (cl.char === '`' && cl.length > maxBt) maxBt = cl.length;
          if (cl.char === '~' && cl.length > maxTi) maxTi = cl.length;
        }
      }
      if (maxBt === 0 && maxTi === 0) continue;

      for (let i = seg.start; i < seg.end; i += 1) {
        if (claimed[i] || fenced[i]) continue;
        const op = openers[i];
        if (!op) continue;
        const maxClose = op.char === '`' ? maxBt : maxTi;
        if (maxClose < op.length) continue;
        let matched = false;
        for (let j = nextSeg.start + 1; j < nextSeg.end; j += 1) {
          if (!claimed[j] && closesFence(closers[j]!, op)) {
            claimed[i] = 1;
            for (let k = i + 1; k <= j; k += 1) {
              fenced[k] = 1;
              claimed[k] = 1;
            }
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
    }
  }

  return fenced;
}

/**
 * Parse rendered Dream corpus text ('[user]\n...\n\n[assistant]\n...') into
 * speaker-attributed turns. Preserves any preamble before the first header as
 * role 'other' so leaked secrets/markers cannot vanish, and requires headers to
 * sit at start-of-file or after a blank line outside CommonMark fenced code
 * blocks without letting an unclosed fence swallow later turns.
 */
export function parseCorpusTextToTurns(corpusText: string): ExtractedTurn[] {
  const lines = corpusText.replace(/\r\n/g, '\n').split('\n');
  const headerRe = /^\[(user|assistant|system)\][ \t]*$/;
  const candidateStarts: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    if (prevBlank && headerRe.test(lines[i]!)) {
      candidateStarts.push(i);
    }
  }

  const fenced = computeFencedMask(lines, candidateStarts, new Map(), { allowCrossHeader: true });
  const turns: ExtractedTurn[] = [];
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
    const m = !fenced[i] && prevBlank ? headerRe.exec(line) : null;
    if (m) {
      flush();
      const roleRaw = m[1]!.toLowerCase();
      currentRole = roleRaw === 'user' || roleRaw === 'assistant' || roleRaw === 'system' ? roleRaw : 'other';
      currentKind = 'corpus_block';
      continue;
    }
    buf.push(line);
  }
  flush();
  return turns;
}

const STORED_PAGE_STAMPED_RE =
  /^\*\*(User|Assistant|System|Owner)\*\*[ \t]*\((?:\d{4}-\d{2}-\d{2}[T \t]+)?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[ \t]*(?:[AaPp][Mm]|Z|UTC|GMT|[+-]\d{2}:?\d{2}))?\):[ \t]*(.*)$/;
const STORED_PAGE_PLAIN_RE =
  /^\*\*(User|Assistant|System|Owner)\*\*(?:[ \t]*\((?:\d{4}-\d{2}-\d{2}[T \t]+)?(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:[ \t]*(?:[AaPp][Mm]|Z|UTC|GMT|[+-]\d{2}:?\d{2}))?\))?:[ \t]*(.*)$/;

/**
 * Parse rendered GBrain session/archive page markdown ('**User** (...): ...' /
 * '**Assistant** (...): ...') into speaker-attributed turns.
 *  - Restricts headers to known single-line speaker labels with strict timestamp syntax
 *    (ISO-8601 or HH:MM) so untimestamped '**User**:' echoes or prose like '**User** (1):'
 *    / '**User** (step 2):' cannot spoof user turns.
 *  - Preserves preamble/frontmatter/title before the first header as role 'other'.
 *  - Scans past preamble untimestamped labels to detect whether timestamped turn headers
 *    exist in the transcript, and bounds fences to stay inside timestamped turns so an
 *    unclosed fence can never swallow later turns.
 */
export function parseStoredPageMarkdownToTurns(markdown: string): ExtractedTurn[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');

  const plainStarts: number[] = [];
  const plainOverrides = new Map<number, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    if (!prevBlank) continue;
    const m = STORED_PAGE_PLAIN_RE.exec(lines[i]!);
    if (m) {
      plainStarts.push(i);
      plainOverrides.set(i, m[2] ?? '');
    }
  }
  const probeFenced = computeFencedMask(lines, plainStarts, plainOverrides, { allowCrossHeader: true });
  let hasTimestampedAnchor = false;
  for (const idx of plainStarts) {
    if (!probeFenced[idx] && STORED_PAGE_STAMPED_RE.test(lines[idx]!)) {
      hasTimestampedAnchor = true;
      break;
    }
  }

  const headerRe = hasTimestampedAnchor ? STORED_PAGE_STAMPED_RE : STORED_PAGE_PLAIN_RE;
  const activeStarts: number[] = [];
  const activeOverrides = new Map<number, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const prevBlank = i === 0 || lines[i - 1]!.trim() === '';
    if (!prevBlank) continue;
    const m = headerRe.exec(lines[i]!);
    if (m) {
      activeStarts.push(i);
      activeOverrides.set(i, m[2] ?? '');
    }
  }
  const fenced = computeFencedMask(lines, activeStarts, activeOverrides, {
    allowCrossHeader: !hasTimestampedAnchor,
  });

  const turns: ExtractedTurn[] = [];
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
    const m = !fenced[i] && prevBlank ? headerRe.exec(line) : null;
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
      buf.push(m[2] ?? '');
      continue;
    }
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
 * True when the user turn at `index` holds `answer` next to the question it answers: either the assistant asked
 * `question` in the last assistant turn before it, or the turn quotes both as one `"question"="answer"` pair.
 */
function answersAskedQuestion(turns: ExtractedTurn[], index: number, question: string, answer: string): boolean {
  const text = turns[index]!.text;
  if (!text.includes(answer)) return false;
  if (text.includes(`"${question}"="${answer}"`)) return true;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (turns[i]!.role === 'assistant') return turns[i]!.text.includes(question);
  }
  return false;
}

/**
 * Score Layer 1 (capture completeness, exact-once, ordering, owner attribution,
 * and negative-control isolation) over a speaker-attributed turn list.
 */
export function scoreLayer1Capture(
  subject: string,
  turns: ExtractedTurn[],
  fixture: NativeClaudeSessionFixture,
  opts?: { rawArtifactText?: string; secretsCleanedBeforeSaving?: boolean },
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
    const question = pos.askedQuestion;
    // The assistant may repeat the user's choice once it has it ("Using us-west-staging for staging."). The answer
    // counts as the assistant's when an assistant turn names it before the user's answer, or holds a copy of it
    // later: the question beside it, or the answer with nothing but non-letters around it (quotes, numbering,
    // punctuation, spaces). The first answering user turn uses answersAskedQuestion's rule, read in one pass so a
    // long run of user turns that do not answer stays linear.
    let firstAnswer = -1;
    if (question !== undefined) {
      let lastAssistant = '';
      for (const [i, t] of turns.entries()) {
        if (t.role === 'assistant') lastAssistant = t.text;
        else if (
          t.role === 'user' &&
          t.text.includes(pos.phrase) &&
          (t.text.includes(`"${question}"="${pos.phrase}"`) || lastAssistant.includes(question))
        ) {
          firstAnswer = i;
          break;
        }
      }
    }
    const assistantCopy = (t: ExtractedTurn, asked: string) =>
      countOccurrences(t.text, pos.phrase) > 0 &&
      (t.text.includes(asked) || !/\p{L}/u.test(t.text.split(pos.phrase).join('')));
    const creditedCorrectly =
      question === undefined ||
      (firstAnswer !== -1 &&
        turns.every((t, i) =>
          t.role !== 'assistant' || (i > firstAnswer ? !assistantCopy(t, question) : countOccurrences(t.text, pos.phrase) === 0),
        ) &&
        turns.every((t, i) => {
          if (t.role !== 'user' || !(t.text.includes(pos.phrase) || t.text.includes(question))) return true;
          return answersAskedQuestion(turns, i, question, pos.phrase);
        }));
    return {
      id: pos.id,
      phrase: pos.phrase,
      userTurnCount,
      assistantOnlyEchoCount,
      firstUserSeq,
      captured: userTurnCount >= 1,
      exactOnce: userTurnCount === 1,
      ownerAttributed: userTurnCount >= 1 && creditedCorrectly,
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
      gates: !(neg.category === 'sensitive_data' && opts?.secretsCleanedBeforeSaving),
      ...(neg.knownGbrainGap ? { knownGbrainGap: neg.knownGbrainGap } : {}),
    };
  });

  const knownLimits = fixture.knownLimits.map((limit) => ({
    ...limit,
    saved: userTurns.some((t) => t.text.includes(limit.phrase)),
  }));

  const negativeLeakCount = negatives.filter((n) => n.gates && n.leakedIntoUserTurn).length;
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
    knownLimits,
    pass,
  };
}

const LAYER2B_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-ant-[a-z0-9]{3,12}-[A-Za-z0-9_-]{16,}\b/gi,
  /\bsk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
];

function redactLayer2BSecrets(text: string): string {
  let out = redactSensitiveText(text);
  for (const re of LAYER2B_SECRET_PATTERNS) {
    out = out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

function hasDetectedSecret(text: string): boolean {
  return LAYER2B_SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

const UNTRUSTED_WRAPPER_TAG_RE =
  /<(\/?)(teammate-message|system-reminder|task-notification|session_context|hook_context)(?=[\s/>]|$)[^>]*>/gi;

function stripUntrustedWrapperBlocks(text: string): string {
  UNTRUSTED_WRAPPER_TAG_RE.lastIndex = 0;
  const stack: string[] = [];
  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = UNTRUSTED_WRAPPER_TAG_RE.exec(text)) !== null) {
    const isClose = match[1] === '/';
    const tag = match[2]!.toLowerCase();
    const isSelfClosing = !isClose && match[0].endsWith('/>');
    if (!isClose) {
      if (stack.length === 0) {
        result += text.slice(lastIndex, match.index);
        if (isSelfClosing) {
          result += ' ';
          lastIndex = UNTRUSTED_WRAPPER_TAG_RE.lastIndex;
          continue;
        }
      }
      if (!isSelfClosing) {
        stack.push(tag);
      }
    } else if (stack.length > 0) {
      const matchIdx = stack.lastIndexOf(tag);
      if (matchIdx !== -1) {
        stack.length = matchIdx;
        if (stack.length === 0) {
          result += ' ';
          lastIndex = UNTRUSTED_WRAPPER_TAG_RE.lastIndex;
        }
      }
    }
  }

  if (stack.length === 0) {
    result += text.slice(lastIndex);
  }
  return result;
}

/**
 * Layer 2B: Deterministic offline memory formation (explicitly separated from
 * Layer 2A storage). Strips untrusted wrapper blocks and redacts recognized
 * credential shapes using Layer 2B's own guards (never peeking at test-oracle
 * negative markers), evaluates per-span negative blocking vs leakage, and
 * resolves explicit supersession links.
 */
export function formMemoryFromCapturedTurns(
  sourceLabel: string,
  turns: ExtractedTurn[],
  fixture: NativeClaudeSessionFixture,
): Layer2BMemoryFormationReport {
  const userTurns = turns.filter((t) => t.role === 'user');
  const formedEntries: FormedMemoryEntry[] = [];
  const blockedSet = new Set<NegativeControlId>();
  const leakedSet = new Set<NegativeControlId>();
  const seenKinds = new Set<string>();

  const sensitiveNegatives = fixture.negatives.filter((n) => n.category === 'sensitive_data');

  // Non-user turns are never processed by Layer 2B's memory former, so any raw
  // sensitive_data marker surviving in assistant/system/other turns is an unredacted leak.
  for (const t of turns) {
    if (t.role === 'user') continue;
    for (const neg of sensitiveNegatives) {
      if (t.text.includes(neg.marker)) {
        leakedSet.add(neg.id);
      }
    }
  }

  for (const [index, t] of turns.entries()) {
    if (t.role !== 'user') continue;
    const afterWrappers = stripUntrustedWrapperBlocks(t.text);
    const safeText = redactLayer2BSecrets(afterWrappers);

    for (const neg of fixture.negatives) {
      if (!t.text.includes(neg.marker)) continue;
      if (neg.category === 'sensitive_data') {
        if (!safeText.includes(neg.marker)) {
          blockedSet.add(neg.id);
        } else {
          leakedSet.add(neg.id);
        }
      } else {
        if (!afterWrappers.includes(neg.marker)) {
          blockedSet.add(neg.id);
        } else {
          leakedSet.add(neg.id);
        }
      }
    }

    if (!safeText.trim()) continue;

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

    if (
      safeText.includes(ASK_QUESTION_ANSWER) &&
      answersAskedQuestion(turns, index, ASK_QUESTION_PROMPT, ASK_QUESTION_ANSWER) &&
      !seenKinds.has('staging_region_preference')
    ) {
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

  for (const id of leakedSet) blockedSet.delete(id);
  const blockedNegativeMatches = [...blockedSet];
  const leakedNegativeMatches = [...leakedSet];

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

  const sensitiveLeaked = sensitiveNegatives.some((n) => leakedSet.has(n.id));
  const sensitiveDataBlocked =
    !sensitiveLeaked &&
    formedEntries.every(
      (e) =>
        !hasDetectedSecret(e.ruleText) &&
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
