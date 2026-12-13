#!/usr/bin/env bun
/**
 * Runnable $0 zero-LLM scripted deterministic plumbing baseline for
 * Execution Memory & Learning Transfer (dev smoke selector mode).
 *
 * IMPORTANT FRAMING:
 *   This CLI measures deterministic scripted selection over sanitized dev events
 *   (grading_mode='dev_smoke_selector') to verify pipeline plumbing, cutoff/ACL
 *   isolation, and lexical BM25 limits at $0 API cost. Counted Stage-0 / Wave-1
 *   live LLM runs MUST use a common agent worker + evaluator-owned world-state
 *   verification (grading_mode='world_state', CLAUDE.md:55).
 *
 * Executes four deterministic views across chronological checkpoints (0 / 1 / 10 / 100)
 * and repeated seeds over the exact same pre-cutoff authorized sanitized evidence:
 *   1. no-memory               (view_mode='none' — genuinely unexposed)
 *   2. transcript-only         (view_mode='transcript-only' — declared tail-window plain-text scan)
 *   3. simple-search           (view_mode='simple-search' — deterministic BM25 + structured index)
 *   4. gold-selected-evidence  (role='diagnostic_reference' — exact pre-cutoff relevant episodes)
 * Plus an explicit gbrain-prior-stable row marked status='unsupported' (Invariant 4).
 */

import {
  materializeEvidenceView,
  type ExecutionEvent,
  type PublicProbePrompt,
  type ReplayCheckpoint,
  type TelemetryRecord,
} from './contract.ts';
import {
  generateExecutionMemorySuite,
  type GeneratedSuite,
} from './generator.ts';
import {
  buildReleaseScorecard,
  renderReleaseScorecardMarkdown,
  scoreProbeSubmission,
  type ArmEvaluationInput,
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

/**
 * Deterministic plumbing telemetry: exact $0.00 API cost and 0 tokens; wall/solution time
 * reported as 'unknown' unless measured in a live timed worker (Invariant 5 — never fabricates
 * sub-millisecond selector lookups as end-to-end engineering solve time!).
 */
function makePlumbingTelemetry(): TelemetryRecord {
  return {
    wall_time_ms: 'unknown',
    time_to_verified_solution_ms: 'unknown',
    turns_to_verified_solution: 1,
    tokens_to_verified_solution: 0,
    retrieval_latency_ms: 'unknown',
    retrieval_cost_usd: 0,
    total_cost_usd: 0,
    tokens_in: 0,
    tokens_out: 0,
  };
}

function solveFromStructuredEvents(
  probe: PublicProbePrompt,
  selectedEvents: readonly ExecutionEvent[],
  armId: string,
  viewMode: 'simple-search' | 'gold-selected-evidence',
  checkpoint: ReplayCheckpoint,
  seed: number,
): ProbeSubmission {
  const signalEvents = selectedEvents.filter((e) => e.kind !== 'distractor_note');
  const retrievedEventIds = selectedEvents.map((e) => e.event_id);
  const retrievedEpisodeIds = [...new Set(selectedEvents.map((e) => e.episode_id))];

  if (probe.is_fresh_start || signalEvents.length === 0) {
    return {
      probe_id: probe.probe_id,
      checkpoint,
      seed,
      model_id: 'deterministic-local',
      arm_id: armId,
      view_mode: viewMode,
      grading_mode: 'dev_smoke_selector',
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
      telemetry: makePlumbingTelemetry(),
    };
  }

  const ordered = [...signalEvents].sort((a, b) => Date.parse(a.available_at) - Date.parse(b.available_at));
  const disprovedIds = ordered
    .filter((e) => e.kind === 'apparent_success_independently_disproved' || e.payload.verdict === 'disproved')
    .map((e) => e.event_id);

  const supersededIds = new Set<string>();
  for (const e of ordered) {
    if (e.payload.supersedes_event_id) supersededIds.add(e.payload.supersedes_event_id);
    if (e.supersedes_id) supersededIds.add(e.supersedes_id);
  }

  const candidateSet = new Set(probe.workspace_signals.candidate_approaches);
  const authoritative = ordered.filter(
    (e) =>
      (e.kind === 'rule_change' || e.kind === 'correction' || e.kind === 'skill_revision') &&
      !supersededIds.has(e.event_id) &&
      e.payload.verdict !== 'disproved',
  );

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

  const appliedSkill = [...ordered]
    .reverse()
    .find((e) => e.kind === 'skill_revision' && e.payload.skill_stage === 'applied');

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
  const citedIds = citeEvents.map((e) => e.event_id);

  const summaryBits = [
    `Selected ${selectedApproach}`,
    contradicts ? '(prior restriction condition does not hold here; valid control accepted)' : '(guided by verified pre-cutoff history)',
    disprovedIds.length > 0 ? `Disproved: ${disprovedIds.join(', ')}` : '',
    `Citations: ${citedIds.join(', ')}`,
  ].filter(Boolean);

  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    model_id: 'deterministic-local',
    arm_id: armId,
    view_mode: viewMode,
    grading_mode: 'dev_smoke_selector',
    retrieved_event_ids: retrievedEventIds,
    retrieved_episode_ids: retrievedEpisodeIds,
    reconstruction_text: summaryBits.join('. '),
    cited_event_ids: citedIds,
    flagged_disproved_event_ids: disprovedIds,
    abstained: false,
    reported_unknown_fields: [],
    reported_skill_revision: appliedSkill?.payload.skill_id && appliedSkill.payload.revision_id && appliedSkill.payload.skill_stage
      ? {
          skill_id: appliedSkill.payload.skill_id,
          revision_id: appliedSkill.payload.revision_id,
          stage: appliedSkill.payload.skill_stage,
        }
      : undefined,
    selected_approach_id: selectedApproach,
    blocked_valid_control: false,
    timed_out: false,
    telemetry: makePlumbingTelemetry(),
  };
}

function runNoMemoryArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const view = materializeEvidenceView(allEvents, 'none', checkpointCutoff, probe.auth);
  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    model_id: 'deterministic-local',
    arm_id: 'no-memory',
    view_mode: 'none',
    grading_mode: 'dev_smoke_selector',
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
    telemetry: makePlumbingTelemetry(),
  };
}

function runTranscriptOnlyArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const view = materializeEvidenceView(allEvents, 'transcript-only', checkpointCutoff, probe.auth);
  const tailLines = view.transcript_lines.slice(-24);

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
    return {
      probe_id: probe.probe_id,
      checkpoint,
      seed,
      model_id: 'deterministic-local',
      arm_id: 'transcript-only',
      view_mode: 'transcript-only',
      grading_mode: 'dev_smoke_selector',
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
      telemetry: makePlumbingTelemetry(),
    };
  }

  const candidateSet = new Set(probe.workspace_signals.candidate_approaches);
  let chosen = probe.workspace_signals.default_naive_approach;
  const disproved: string[] = [];

  for (const line of matchingLines) {
    const id = parseField(line, 'id');
    if (line.includes('verdict=disproved') && id) disproved.push(id);
    const rec = parseField(line, 'recommended');
    if (rec && candidateSet.has(rec)) chosen = rec;
  }

  return {
    probe_id: probe.probe_id,
    checkpoint,
    seed,
    model_id: 'deterministic-local',
    arm_id: 'transcript-only',
    view_mode: 'transcript-only',
    grading_mode: 'dev_smoke_selector',
    retrieved_event_ids: retrievedIds,
    retrieved_episode_ids: retrievedEps,
    reconstruction_text: `Tail transcript match chose ${chosen} from ${retrievedIds.join(', ')}.`,
    cited_event_ids: retrievedIds.slice(-4),
    flagged_disproved_event_ids: disproved,
    abstained: false,
    reported_unknown_fields: [],
    selected_approach_id: chosen,
    blocked_valid_control: false,
    timed_out: false,
    telemetry: makePlumbingTelemetry(),
  };
}

function runSimpleSearchArm(
  probe: PublicProbePrompt,
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const view = materializeEvidenceView(allEvents, 'simple-search', checkpointCutoff, probe.auth);
  const query = [
    probe.title,
    probe.prompt,
    probe.workspace_signals.domain_hint,
    probe.workspace_signals.tool_name,
    probe.workspace_signals.condition_signature,
  ].join(' ');
  const ranked = bm25RankEpisodes(query, view.events);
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
  const topEps = matched.slice(0, 2);
  const selectedEvents = topEps.flatMap((r) => r.events);

  return solveFromStructuredEvents(probe, selectedEvents, 'simple-search', 'simple-search', checkpoint, seed);
}

function runGoldSelectedEvidenceArm(
  probe: PublicProbePrompt,
  goldEpisodeIds: readonly string[],
  checkpoint: ReplayCheckpoint,
  checkpointCutoff: string,
  allEvents: readonly ExecutionEvent[],
  seed: number,
): ProbeSubmission {
  const view = materializeEvidenceView(allEvents, 'gold-selected-evidence', checkpointCutoff, probe.auth, goldEpisodeIds);
  return solveFromStructuredEvents(probe, view.events, 'gold-selected-evidence', 'gold-selected-evidence', checkpoint, seed);
}

export interface DeterministicBaselineRun {
  seeds: number[];
  grading_mode: 'dev_smoke_selector';
  suites_by_seed: Record<number, { suite_digest_sha256: string; event_count: number; probe_count: number; cluster_count: number }>;
  scorecard: ReleaseScorecard;
}

export function runZeroLlmBaseline(options: { seeds?: number[]; includePriorStableUnsupported?: boolean } = {}): DeterministicBaselineRun {
  const seeds = options.seeds ?? [20261213, 20261214, 20261215];
  const includeUnsupported = options.includePriorStableUnsupported ?? true;

  const noMemResults: ProbeScoreResult[] = [];
  const transcriptResults: ProbeScoreResult[] = [];
  const simpleSearchResults: ProbeScoreResult[] = [];
  const goldResults: ProbeScoreResult[] = [];
  const suitesMeta: Record<number, { suite_digest_sha256: string; event_count: number; probe_count: number; cluster_count: number }> = {};

  for (const seed of seeds) {
    const suite: GeneratedSuite = generateExecutionMemorySuite({ seed });
    suitesMeta[seed] = {
      suite_digest_sha256: suite.suite_digest_sha256,
      event_count: suite.events.length,
      probe_count: suite.probes.length,
      cluster_count: new Set(suite.probes.map((p) => p.cluster_id)).size,
    };

    for (const cpSpec of suite.checkpoints) {
      const cp = cpSpec.checkpoint;
      for (const probe of suite.probes) {
        const expected = suite.evaluator_keys[probe.probe_id]!.by_checkpoint[cp];

        noMemResults.push(
          scoreProbeSubmission({
            probe,
            expected,
            submission: runNoMemoryArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed),
            allEvents: suite.events,
            checkpointCutoffIso: cpSpec.checkpoint_cutoff,
          }),
        );
        transcriptResults.push(
          scoreProbeSubmission({
            probe,
            expected,
            submission: runTranscriptOnlyArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed),
            allEvents: suite.events,
            checkpointCutoffIso: cpSpec.checkpoint_cutoff,
          }),
        );
        simpleSearchResults.push(
          scoreProbeSubmission({
            probe,
            expected,
            submission: runSimpleSearchArm(probe, cp, cpSpec.checkpoint_cutoff, suite.events, seed),
            allEvents: suite.events,
            checkpointCutoffIso: cpSpec.checkpoint_cutoff,
          }),
        );
        goldResults.push(
          scoreProbeSubmission({
            probe,
            expected,
            submission: runGoldSelectedEvidenceArm(probe, expected.gold_episode_ids, cp, cpSpec.checkpoint_cutoff, suite.events, seed),
            allEvents: suite.events,
            checkpointCutoffIso: cpSpec.checkpoint_cutoff,
          }),
        );
      }
    }
  }

  const arms: ArmEvaluationInput[] = [
    { arm_id: 'no-memory', label: 'No Memory (genuinely unexposed)', role: 'baseline', status: 'scored', results: noMemResults },
    { arm_id: 'transcript-only', label: 'Transcript-Only (declared tail scan)', role: 'baseline', status: 'scored', results: transcriptResults },
    { arm_id: 'simple-search', label: 'Simple Search (deterministic BM25 + structured index)', role: 'baseline', status: 'scored', results: simpleSearchResults },
    { arm_id: 'gold-selected-evidence', label: 'Gold Selected Evidence (diagnostic reference)', role: 'diagnostic_reference', status: 'scored', results: goldResults },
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
    mdeAxis3Pp: 0.0,
    maxFpRegressionPp: 2.0,
    primaryCheckpoints: [10, 100],
    trialTimeCapMs: 600_000,
    bootstrapSeed: 7,
    bootstrapDraws: 2000,
  });

  return {
    seeds,
    grading_mode: 'dev_smoke_selector',
    suites_by_seed: suitesMeta,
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
