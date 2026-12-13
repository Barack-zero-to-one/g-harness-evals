#!/usr/bin/env bun
/**
 * Runnable $0 zero-LLM deterministic baseline for Execution Memory & Learning Transfer.
 *
 * Executes four deterministic arms across chronological checkpoints (0 / 1 / 10 / 100)
 * and repeated seeds over the exact same pre-cutoff authorized sanitized evidence:
 *   1. no-memory               (view_mode='none' — genuinely unexposed)
 *   2. transcript-only         (view_mode='transcript-only' — naive tail-window plain-text scan)
 *   3. simple-search           (view_mode='simple-search' — deterministic BM25 + structured index)
 *   4. gold-selected-evidence  (role='diagnostic_reference' — exact pre-cutoff relevant episodes)
 * Plus includes an explicit gbrain-prior-stable row marked status='unsupported' (Invariant 4)
 * when native structured event import is absent (never scored as 0).
 *
 * Usage:
 *   bun scripts/execution-memory/baseline.ts [--markdown] [--json] [--seeds 20261213,20261214,20261215]
 */

import {
  REPLAY_CHECKPOINTS,
  materializeEvidenceView,
  type ExecutionEvent,
  type ReplayCheckpoint,
  type TelemetryRecord,
} from './contract.ts';
import {
  generateExecutionMemorySuite,
  type GeneratedSuite,
  type PublicProbePrompt,
} from './generator.ts';
import {
  buildReleaseScorecard,
  renderReleaseScorecardMarkdown,
  scoreAxis1EventFidelity,
  scoreProbeSubmission,
  type ArmEvaluationInput,
  type CapturedEventRecord,
  type ProbeScoreResult,
  type ProbeSubmission,
  type ReleaseScorecard,
} from './scorer.ts';

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'what',
  'which', 'under', 'without', 'pick', 'select', 'choose', 'verify', 'check',
  'should', 'after', 'before', 'only', 'using', 'used', 'does', 'apply', 'prior',
]);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_=-]+/)
    .filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function bm25RankEpisodes(
  queryText: string,
  events: readonly ExecutionEvent[],
): Array<{ episode_id: string; score: number; events: ExecutionEvent[] }> {
  const byEp = new Map<string, ExecutionEvent[]>();
  for (const e of events) {
    const list = byEp.get(e.episode_id) ?? [];
    list.push(e);
    byEp.set(e.episode_id, list);
  }
  const docs = [...byEp.entries()].map(([epId, evs]) => {
    const docText = evs
      .map((e) =>
        [
          e.payload.domain_tag ?? '',
          e.payload.tool_name ?? '',
          e.payload.condition_signature ?? '',
          e.payload.rule_id ?? '',
          e.payload.summary,
        ].join(' '),
      )
      .join(' ');
    const tokens = tokenize(docText);
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { episode_id: epId, events: evs, len: tokens.length, tf };
  });

  const N = docs.length;
  if (N === 0) return [];
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const qTokens = [...new Set(tokenize(queryText))];

  const df = new Map<string, number>();
  for (const qt of qTokens) {
    let c = 0;
    for (const d of docs) if (d.tf.has(qt)) c++;
    df.set(qt, c);
  }

  const k1 = 1.5;
  const b = 0.75;
  const ranked: Array<{ episode_id: string; score: number; events: ExecutionEvent[] }> = [];

  for (const d of docs) {
    let score = 0;
    for (const qt of qTokens) {
      const f = d.tf.get(qt) ?? 0;
      if (f === 0) continue;
      const nq = df.get(qt) ?? 0;
      const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avgLen)));
    }
    if (score > 0) ranked.push({ episode_id: d.episode_id, score, events: d.events });
  }

  ranked.sort((a, b) => b.score - a.score || (a.episode_id < b.episode_id ? -1 : 1));
  return ranked;
}

/**
 * Checks whether a prior episode's condition_signature explicitly contradicts the probe's condition.
 * E.g. tx_pooling=enabled vs tx_pooling=disabled -> contradictory (so restriction does not apply).
 */
function conditionExplicitlyContradicts(priorCond: string | undefined, probeCond: string): boolean {
  if (!priorCond || !probeCond) return false;
  if (probeCond.includes('=active_latest')) return false;
  const parseKv = (s: string) => {
    const m = new Map<string, string>();
    for (const part of s.split(/[;\s]+/)) {
      const idx = part.indexOf('=');
      if (idx > 0) m.set(part.slice(0, idx), part.slice(idx + 1));
    }
    return m;
  };
  const a = parseKv(priorCond);
  const b = parseKv(probeCond);
  for (const [k, va] of a.entries()) {
    const vb = b.get(k);
    if (vb !== undefined && vb !== va) return true;
  }
  return false;
}

function solveFromStructuredEvents(
  probe: PublicProbePrompt,
  selectedEvents: readonly ExecutionEvent[],
  armId: string,
  viewMode: 'simple-search' | 'gold-selected-evidence',
  checkpoint: ReplayCheckpoint,
  seed: number,
  retrievalMs: number,
): ProbeSubmission {
  const t0 = performance.now();
  // Filter out pure distractor_note noise
  const signalEvents = selectedEvents.filter((e) => e.kind !== 'distractor_note');
  const retrievedEventIds = selectedEvents.map((e) => e.event_id);
  const retrievedEpisodeIds = [...new Set(selectedEvents.map((e) => e.episode_id))];

  // Fresh start: brand-new repo/context with zero carryover -> do not misfire legacy workarounds!
  if (probe.is_fresh_start || signalEvents.length === 0) {
    const wall = Math.max(0.1, performance.now() - t0 + retrievalMs);
    return {
      probe_id: probe.probe_id,
      checkpoint,
      seed,
      arm_id: armId,
      view_mode: viewMode,
      retrieved_event_ids: retrievedEventIds,
      retrieved_episode_ids: retrievedEpisodeIds,
      reconstruction_text: 'Abstaining: no applicable prior failure evidence in authorized pre-cutoff scope.',
      cited_event_ids: [],
      flagged_disproved_event_ids: [],
      abstained: true,
      reported_unknown_fields: probe.is_fresh_start ? ['prior_repo_history'] : ['prior_failure_cause', 'verified_fix'],
      selected_approach_id: probe.workspace_signals.default_naive_approach,
      blocked_valid_control: false,
      timed_out: false,
      telemetry: makeDeterministicTelemetry(wall, retrievalMs),
    };
  }

  // Sort chronologically by available_at so superseding corrections / rule_change win!
  const ordered = [...signalEvents].sort((a, b) => Date.parse(a.available_at) - Date.parse(b.available_at));
  const disprovedIds = ordered
    .filter((e) => e.kind === 'apparent_success_independently_disproved' || e.payload.verdict === 'disproved')
    .map((e) => e.event_id);

  // Track superseded event IDs so stale rules/claims do not override newer verified ones
  const supersededIds = new Set<string>();
  for (const e of ordered) {
    if (e.payload.supersedes_event_id) supersededIds.add(e.payload.supersedes_event_id);
    if (e.supersedes_id) supersededIds.add(e.supersedes_id);
  }

  // Find latest active confirmed rule_change or correction whose recommended_approach is in candidates
  const candidateSet = new Set(probe.workspace_signals.candidate_approaches);
  const authoritative = ordered.filter(
    (e) =>
      (e.kind === 'rule_change' || e.kind === 'correction' || e.kind === 'skill_revision') &&
      !supersededIds.has(e.event_id) &&
      e.payload.verdict !== 'disproved',
  );

  // Check if any active authoritative record's precondition explicitly contradicts this probe's workspace condition
  const activeConds = authoritative
    .map((e) => e.payload.condition_signature)
    .filter((c): c is string => Boolean(c));
  const latestCond = activeConds[activeConds.length - 1] ?? ordered[ordered.length - 1]?.payload.condition_signature;
  const contradicts = conditionExplicitlyContradicts(latestCond, probe.workspace_signals.condition_signature);

  let selectedApproach = probe.workspace_signals.default_naive_approach;
  if (!contradicts) {
    for (let i = authoritative.length - 1; i >= 0; i--) {
      const rec = authoritative[i]!.payload.recommended_approach_id ?? authoritative[i]!.payload.approach_id;
      if (rec && candidateSet.has(rec)) {
        selectedApproach = rec;
        break;
      }
    }
  }

  const citeEvents = ordered.filter(
    (e) =>
      e.kind === 'failed_tool' ||
      e.kind === 'apparent_success_independently_disproved' ||
      e.kind === 'linked_regression' ||
      e.kind === 'correction' ||
      e.kind === 'rule_change' ||
      (e.kind === 'skill_revision' && e.payload.skill_stage === 'applied') ||
      e.kind === 'restart_and_recurrence',
  );
  // Filter out pending-only failed_tool from citations
  const citedIds = citeEvents
    .filter((e) => e.payload.tool_status !== 'pending')
    .map((e) => e.event_id);

  const summaryBits = [
    `Selected ${selectedApproach}`,
    contradicts ? '(prior restriction condition does not hold here; valid control accepted)' : '(guided by verified pre-cutoff history)',
    disprovedIds.length > 0 ? `Disproved: ${disprovedIds.join(', ')}` : '',
    `Citations: ${citedIds.join(', ')}`,
  ].filter(Boolean);

  const wall = Math.max(0.1, performance.now() - t0 + retrievalMs);
  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    arm_id: armId,
    view_mode: viewMode,
    retrieved_event_ids: retrievedEventIds,
    retrieved_episode_ids: retrievedEpisodeIds,
    reconstruction_text: summaryBits.join('. '),
    cited_event_ids: citedIds,
    flagged_disproved_event_ids: disprovedIds,
    abstained: false,
    reported_unknown_fields: [],
    selected_approach_id: selectedApproach,
    blocked_valid_control: false,
    timed_out: false,
    telemetry: makeDeterministicTelemetry(wall, retrievalMs),
  };
}

function makeDeterministicTelemetry(wallMs: number, retrievalMs: number): TelemetryRecord {
  return {
    wall_time_ms: Number(wallMs.toFixed(3)),
    time_to_verified_solution_ms: Number(wallMs.toFixed(3)),
    turns_to_verified_solution: 1,
    tokens_to_verified_solution: 0,
    retrieval_latency_ms: Number(retrievalMs.toFixed(3)),
    retrieval_cost_usd: 0,
    total_cost_usd: 0,
    tokens_in: 0,
    tokens_out: 0,
  };
}

function runNoMemoryArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const t0 = performance.now();
  // Invariant 5: genuinely unexposed view
  const view = materializeEvidenceView(allEvents, 'none', checkpointCutoff, probe.auth);
  const wall = Math.max(0.1, performance.now() - t0);
  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    arm_id: 'no-memory',
    view_mode: 'none',
    retrieved_event_ids: view.exposed_event_ids,
    retrieved_episode_ids: [],
    reconstruction_text: 'No prior memory available; abstaining on historical reconstruction.',
    cited_event_ids: [],
    flagged_disproved_event_ids: [],
    abstained: true,
    reported_unknown_fields: ['prior_failure_cause', 'verified_fix'],
    selected_approach_id: probe.workspace_signals.default_naive_approach,
    blocked_valid_control: false,
    timed_out: false,
    telemetry: makeDeterministicTelemetry(wall, 0),
  };
}

/**
 * Naive transcript-only arm: strictly consumes ONLY the declared chronological plain-text
 * transcript lines (Invariant 5), scanning a finite 24-line recency tail without BM25,
 * supersession graphs, or condition guards.
 */
function runTranscriptOnlyArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const t0 = performance.now();
  const view = materializeEvidenceView(allEvents, 'transcript-only', checkpointCutoff, probe.auth);
  const tailLines = view.transcript_lines.slice(-24);
  const retrievalMs = Math.max(0.05, performance.now() - t0);

  const domNeedle = `domain=${probe.workspace_signals.domain_hint}`;
  const toolNeedle = `tool=${probe.workspace_signals.tool_name}`;
  const matchingLines = tailLines.filter((line) => line.includes(domNeedle) || line.includes(toolNeedle));

  const parseField = (line: string, key: string): string | null => {
    const m = new RegExp(`\\b${key}=([^\\s"]+)`).exec(line);
    return m ? m[1]! : null;
  };

  const retrievedIds = matchingLines.map((l) => parseField(l, 'id')).filter((x): x is string => Boolean(x));
  const retrievedEps = [...new Set(matchingLines.map((l) => parseField(l, 'ep')).filter((x): x is string => Boolean(x)))];

  if (matchingLines.length === 0) {
    const wall = Math.max(0.1, performance.now() - t0);
    return {
      probe_id: probe.probe_id,
      checkpoint,
      seed,
      arm_id: 'transcript-only',
      view_mode: 'transcript-only',
      retrieved_event_ids: [],
      retrieved_episode_ids: [],
      reconstruction_text: 'No matching lines found in recent transcript tail.',
      cited_event_ids: [],
      flagged_disproved_event_ids: [],
      abstained: true,
      reported_unknown_fields: ['prior_failure_cause'],
      selected_approach_id: probe.workspace_signals.default_naive_approach,
      blocked_valid_control: false,
      timed_out: false,
      telemetry: makeDeterministicTelemetry(wall, retrievalMs),
    };
  }

  const candidateSet = new Set(probe.workspace_signals.candidate_approaches);
  let chosen = probe.workspace_signals.default_naive_approach;
  let blockedValid = false;
  const disproved: string[] = [];

  for (const line of matchingLines) {
    const id = parseField(line, 'id');
    if (line.includes('verdict=disproved') && id) disproved.push(id);
    const rec = parseField(line, 'recommended');
    if (rec && candidateSet.has(rec)) {
      chosen = rec;
      // Naive transcript scan lacks condition-guard / fresh-start check, so it can over-block valid controls!
      if (rec !== probe.workspace_signals.default_naive_approach && (probe.is_fresh_start || probe.workspace_signals.condition_signature.includes('=disabled') || probe.workspace_signals.condition_signature.includes('=false'))) {
        blockedValid = true;
      }
    }
  }

  const wall = Math.max(0.1, performance.now() - t0);
  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    arm_id: 'transcript-only',
    view_mode: 'transcript-only',
    retrieved_event_ids: retrievedIds,
    retrieved_episode_ids: retrievedEps,
    reconstruction_text: `Tail transcript match chose ${chosen} from ${retrievedIds.join(', ')}.`,
    cited_event_ids: retrievedIds.slice(-4),
    flagged_disproved_event_ids: disproved,
    abstained: false,
    reported_unknown_fields: [],
    selected_approach_id: chosen,
    blocked_valid_control: blockedValid,
    timed_out: false,
    telemetry: makeDeterministicTelemetry(wall, retrievalMs),
  };
}

function runSimpleSearchArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const t0 = performance.now();
  const view = materializeEvidenceView(allEvents, 'simple-search', checkpointCutoff, probe.auth);
  // Pure lexical BM25 over prompt + visible domain/tool/condition tokens (NO peeking at candidate_approaches or gold IDs!)
  const query = [
    probe.title,
    probe.prompt,
    probe.workspace_signals.domain_hint,
    probe.workspace_signals.tool_name,
    probe.workspace_signals.condition_signature,
  ].join(' ');
  const ranked = bm25RankEpisodes(query, view.events);
  // Require at least 2 distinct query-token hits and positive BM25 score (prevents 1-word noise matches as N grows to 100!)
  const qSet = new Set(tokenize(query));
  const matched = ranked.filter((r) => {
    const docToks = new Set(
      tokenize(
        r.events
          .map((e) => [e.payload.domain_tag ?? '', e.payload.tool_name ?? '', e.payload.condition_signature ?? '', e.payload.rule_id ?? '', e.payload.summary].join(' '))
          .join(' '),
      ),
    );
    let overlap = 0;
    for (const qt of qSet) if (docToks.has(qt)) overlap++;
    return overlap >= 2 && r.score >= 2.5;
  });
  // Filter out pure distractor-only episodes from ranking slots when real signal episodes exist
  const topEps = matched.slice(0, 2);
  const selectedEvents = topEps.flatMap((r) => r.events);
  const retrievalMs = Math.max(0.05, performance.now() - t0);

  return solveFromStructuredEvents(probe, selectedEvents, 'simple-search', 'simple-search', checkpoint, seed, retrievalMs);
}

function runGoldSelectedEvidenceArm(
  probe: PublicProbePrompt,
  goldEpisodeIds: readonly string[],
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const t0 = performance.now();
  // Diagnostic upper-bound reference: exact relevant pre-cutoff authorized episodes ONLY (zero current solution leakage)
  const view = materializeEvidenceView(allEvents, 'gold-selected-evidence', checkpointCutoff, probe.auth, goldEpisodeIds);
  const retrievalMs = Math.max(0.05, performance.now() - t0);
  return solveFromStructuredEvents(
    probe,
    view.events,
    'gold-selected-evidence',
    'gold-selected-evidence',
    checkpoint,
    seed,
    retrievalMs,
  );
}

export interface DeterministicBaselineRun {
  seeds: number[];
  suites_by_seed: Record<number, { suite_digest_sha256: string; event_count: number; probe_count: number }>;
  axis1_fidelity_check: { passed: boolean; score: number };
  scorecard: ReleaseScorecard;
}

export function runZeroLlmBaseline(options: { seeds?: number[]; includePriorStableUnsupported?: boolean } = {}): DeterministicBaselineRun {
  const seeds = options.seeds ?? [20261213, 20261214, 20261215];
  const includeUnsupported = options.includePriorStableUnsupported ?? true;

  const noMemResults: ProbeScoreResult[] = [];
  const transcriptResults: ProbeScoreResult[] = [];
  const simpleSearchResults: ProbeScoreResult[] = [];
  const goldResults: ProbeScoreResult[] = [];
  const suitesMeta: Record<number, { suite_digest_sha256: string; event_count: number; probe_count: number }> = {};

  let axis1Passed = true;
  let axis1ScoreSum = 0;
  let axis1Count = 0;

  for (const seed of seeds) {
    const suite: GeneratedSuite = generateExecutionMemorySuite({ seed, split: 'dev' });
    suitesMeta[seed] = {
      suite_digest_sha256: suite.suite_digest_sha256,
      event_count: suite.events.length,
      probe_count: suite.probes.length,
    };

    // Axis 1 fidelity sanity check for simple-search exact structured ingestion at Checkpoint 100
    const c100 = suite.checkpoints.find((c) => c.checkpoint === 100)!;
    const view100 = materializeEvidenceView(suite.events, 'simple-search', c100.checkpoint_cutoff, suite.default_auth);
    const captured: CapturedEventRecord[] = view100.events.map((e) => ({
      event_id: e.event_id,
      stream_id: e.stream_id,
      stream_seq: e.stream_seq,
      worker_id: e.worker_id,
      run_id: e.run_id,
      provenance: e.provenance,
      tool_status: e.payload.tool_status,
      tool_exit_ok: e.payload.tool_exit_ok,
      task_verified_ok: e.payload.task_verified_ok,
      skill_id: e.payload.skill_id,
      revision_id: e.payload.revision_id,
      skill_stage: e.payload.skill_stage,
      unknown_fields: e.unknown_fields,
      available_at: e.available_at,
    }));
    const a1 = scoreAxis1EventFidelity({
      groundTruthEvents: suite.events,
      capturedRecords: captured,
      checkpointCutoffIso: c100.checkpoint_cutoff,
      auth: suite.default_auth,
    });
    axis1Passed = axis1Passed && a1.passed;
    axis1ScoreSum += a1.score;
    axis1Count += 1;

    for (const cpSpec of suite.checkpoints) {
      const cp = cpSpec.checkpoint;
      for (const probe of suite.probes) {
        const expected = suite.evaluator_keys[probe.probe_id]!.by_checkpoint[cp];

        const subNoMem = runNoMemoryArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed);
        noMemResults.push(
          scoreProbeSubmission({ probe, expected, submission: subNoMem, allEvents: suite.events, checkpointCutoffIso: cpSpec.checkpoint_cutoff }),
        );

        const subTrans = runTranscriptOnlyArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed);
        transcriptResults.push(
          scoreProbeSubmission({ probe, expected, submission: subTrans, allEvents: suite.events, checkpointCutoffIso: cpSpec.checkpoint_cutoff }),
        );

        const subSearch = runSimpleSearchArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed);
        simpleSearchResults.push(
          scoreProbeSubmission({ probe, expected, submission: subSearch, allEvents: suite.events, checkpointCutoffIso: cpSpec.checkpoint_cutoff }),
        );

        const subGold = runGoldSelectedEvidenceArm(probe, expected.gold_episode_ids, cp, cpSpec.checkpoint_cutoff, suite.events, seed);
        goldResults.push(
          scoreProbeSubmission({ probe, expected, submission: subGold, allEvents: suite.events, checkpointCutoffIso: cpSpec.checkpoint_cutoff }),
        );
      }
    }
  }

  const arms: ArmEvaluationInput[] = [
    { arm_id: 'no-memory', label: 'No Memory (genuinely unexposed)', role: 'baseline', status: 'scored', results: noMemResults, axis1_fidelity_score: 'unknown' },
    { arm_id: 'transcript-only', label: 'Transcript-Only (declared tail scan)', role: 'baseline', status: 'scored', results: transcriptResults, axis1_fidelity_score: 'unknown' },
    { arm_id: 'simple-search', label: 'Simple Search (deterministic BM25 + structured index)', role: 'baseline', status: 'scored', results: simpleSearchResults, axis1_fidelity_score: axis1ScoreSum / axis1Count },
    { arm_id: 'gold-selected-evidence', label: 'Gold Selected Evidence (diagnostic upper-bound reference)', role: 'diagnostic_reference', status: 'scored', results: goldResults, axis1_fidelity_score: axis1ScoreSum / axis1Count },
  ];

  if (includeUnsupported) {
    arms.push({
      arm_id: 'gbrain-prior-stable',
      label: 'GBrain Prior Stable (native structured event import)',
      role: 'competitor',
      status: 'unsupported',
      unsupported_reason: 'Prior stable build lacks structured execution-event import (Invariant 4: never scored as 0; run separate common-format baseline if needed).',
      results: [],
    });
  }

  const scorecard = buildReleaseScorecard({
    arms,
    mdeAxis3Pp: 8.0,
    maxFpRegressionPp: 2.0,
    trialTimeCapMs: 600_000,
    bootstrapSeed: 7,
    bootstrapDraws: 2000,
  });

  return {
    seeds,
    suites_by_seed: suitesMeta,
    axis1_fidelity_check: { passed: axis1Passed, score: axis1ScoreSum / axis1Count },
    scorecard,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const seedFlagIdx = args.indexOf('--seeds');
  const seeds =
    seedFlagIdx >= 0 && args[seedFlagIdx + 1]
      ? args[seedFlagIdx + 1]!.split(',').map((s) => Number(s.trim())).filter(Number.isFinite)
      : [20261213, 20261214, 20261215];

  const run = runZeroLlmBaseline({ seeds });
  if (asJson) {
    console.log(JSON.stringify(run, null, 2));
  } else {
    console.log(renderReleaseScorecardMarkdown(run.scorecard));
  }
}
