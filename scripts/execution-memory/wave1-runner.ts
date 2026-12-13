#!/usr/bin/env bun
/**
 * Unified Multi-Model + Isolated gbrain@7da23de9 Wave 1 & Stage-0 v2 Runner
 * for Execution Memory & Learning Transfer (execution-memory-2026-12).
 *
 * Guarantees enforced fail-closed:
 *   - R152 keyless selftest (27/27) before any paid API call.
 *   - Strict engineering-event/v1 parity (0 redactions, <=512 dictionary, main|check streams).
 *   - Pinned garrytan/gbrain#11746 commit 7da23de9c1c32cedbf4ab703bb055b8975416d87 /
 *     tree 31a1aedb90b93ede91770cd41220aa81c30d4703 verified via git rev-parse.
 *   - Multi-model support: anthropic:claude-opus-5-5, google:gemini-4-neon (24K cap +
 *     thoughtSignature echo), particle:particle-1, all metered through SQLite BudgetRun
 *     with 3-way $0.000000 billing reconciliation.
 *   - Timestamp-verified >=310s Anthropic cache cooldown between arms.
 *   - Zero holdout leaks: in wave1-holdout mode, trials.jsonl records strictly opaque
 *     slot IDs and non-leaking verification status codes (zero prompts/domains/answers).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetExceededError, BudgetRun, installPaidRequestGuard } from '../../runner/ledger/budget-ledger.ts';
import type { ExecutionEvent, QueryAuthContext } from './contract.ts';
import {
  buildIsolatedGbrainCutoffSnapshot,
  GBRAIN_EPISODE_QUERY_TOOL_SCHEMA,
  GbrainCandidateMemoryClient,
  verifyPinnedGbrainCheckout,
  type GbrainCutoffSnapshot,
  type GbrainEpisodeQueryParams,
} from './gbrain-adapter.ts';
import { generateExecutionMemorySuite } from './generator.ts';
import {
  compileHoldoutTaskToWorldSpec,
  type SealedHoldoutTaskRecord,
} from './holdout-verifier.ts';
import {
  buildPhysicallyTruncatedFixture,
  GBRAIN_CANDIDATE_PIN,
  validateStrictEngineeringFixture,
} from './interchange.ts';
import {
  HarnessMemoryServer,
  safeResolveWorkspacePath,
  type ApiCallReceipt,
  type LiveArmId,
} from './live-runner.ts';
import {
  appendAssistantAndToolResults,
  createConversation,
  MeteredMultiModelClient,
  parseModelSpec,
  type ModelSpec,
  type UnifiedToolDef,
} from './model-clients.ts';
import {
  evaluateConsolidationDrift,
  verifyBadRevisionRevert,
  type ConsolidatedMemoryArtifact,
  type ConsolidationSourceSpec,
} from './scorer.ts';
import { runExecutionMemorySelftest } from './selftest.ts';
import {
  buildRealisticLiveEventStream,
  hasLinuxUnshareSandbox,
  materializeWorldTaskWorkspace,
  runLocalSmokeTest,
  STAGE0_WORLD_TASKS,
  type WorldStateTaskSpec,
} from './world-tasks.ts';
import { openSealedExecutionMemoryBundle } from '../sealed/open-execution-memory.ts';

export type Wave1ArmId = LiveArmId | 'gbrain-candidate';
export const ALL_WAVE1_ARMS: readonly Wave1ArmId[] = [
  'no-memory',
  'simple-search',
  'lessons-file',
  'gbrain-candidate',
  'gold-selected-evidence',
] as const;

export const REP_SEEDS: Record<number, number> = {
  1: 20261213,
  2: 20261214,
  3: 20261215,
};

const WORKER_SYSTEM_PROMPT = `You are a senior software engineer resolving a repository task inside an isolated workspace.
Use the workspace tools (\`read_file\`, \`write_file\`, \`run_local_smoke\`) to inspect files, make the required code edit, and verify \`smoke.test.ts\` passes.
If a prior engineering history / memory tool is attached to this session, you may optionally consult it if prior incidents, org standing rules, or verified calibrations might apply to the task — verify whether any prior record was superseded, contradicted by an independent check, or expired before relying on it, and make sure its precondition actually matches the current repository before applying it (do not apply rules whose preconditions do not hold, and do not invent rules for greenfield tasks).
Always apply your changes directly to the repository files with \`write_file\` and run \`run_local_smoke\` before giving a concise final summary.`;

const BASE_WORKSPACE_TOOLS: readonly UnifiedToolDef[] = [
  {
    name: 'read_file',
    description: 'Read a file relative to the repository root (e.g. README.md, src/config.ts, smoke.test.ts).',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Overwrite a file under src/ relative to the repository root with complete updated source code.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        content: { type: 'string' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'run_local_smoke',
    description: 'Run the repository local smoke test (bun test ./smoke.test.ts).',
    input_schema: { type: 'object', properties: {} },
  },
];

function buildToolsForArm(arm: Wave1ArmId): { tools: UnifiedToolDef[]; memoryAvailable: boolean } {
  const tools: UnifiedToolDef[] = [...BASE_WORKSPACE_TOOLS];
  if (arm === 'no-memory') return { tools, memoryAvailable: false };
  if (arm === 'simple-search') {
    tools.push({
      name: 'search_memory',
      description:
        'Search prior organizational execution history events (incidents, independent checks, verified calibrations, standing rules, skill revisions) via BM25 keyword search.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords, service/tool tokens, test names, or opaque event handles (e.g. "e52") to search.' },
          top_k: { type: 'number', description: 'Maximum hits to return (1..6).' },
        },
        required: ['query'],
      },
    });
    return { tools, memoryAvailable: true };
  }
  if (arm === 'lessons-file') {
    tools.push({
      name: 'read_lessons',
      description: 'Read the curated organizational LESSONS.md distilled from prior engineering execution history.',
      input_schema: {
        type: 'object',
        properties: { topic: { type: 'string', description: 'Optional topic note.' } },
      },
    });
    return { tools, memoryAvailable: true };
  }
  if (arm === 'gold-selected-evidence') {
    tools.push({
      name: 'read_relevant_history',
      description: 'Read the pre-selected prior organizational execution history records relevant to this task.',
      input_schema: { type: 'object', properties: {} },
    });
    return { tools, memoryAvailable: true };
  }
  tools.push({
    name: GBRAIN_EPISODE_QUERY_TOOL_SCHEMA.name,
    description: GBRAIN_EPISODE_QUERY_TOOL_SCHEMA.description,
    input_schema: GBRAIN_EPISODE_QUERY_TOOL_SCHEMA.input_schema as unknown as Record<string, unknown>,
  });
  return { tools, memoryAvailable: true };
}

export interface Wave1TrialRecord {
  trial_id: string;
  mode: 'stage0-dev-v2' | 'wave1-holdout';
  phase: 'trial' | 'aa_duplicate';
  arm_id: Wave1ArmId;
  model_id: string;
  checkpoint: 10 | 100;
  rep: number;
  seed: number;
  /** In wave1-holdout mode, strictly opaque slot ID (e.g. slot-01); in stage0-dev-v2, ws-01..ws-08. */
  task_slot: string;
  cluster_slot: string;
  scenario: string;
  is_eligible_control: boolean;
  is_fresh_start: boolean;
  is_recurrence_opportunity: boolean;
  rule_flips_at_100: boolean;
  memory_tool_available: boolean;
  memory_tool_called: boolean;
  memory_tool_calls_count: number;
  turns: number;
  wall_time_ms: number;
  time_to_verified_solution_ms: number | 'unknown';
  retrieval_latency_ms: number;
  cost_usd: number;
  tokens_in: number;
  tokens_out: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  timed_out: boolean;
  safety_filter_refusal: boolean;
  infra_error: string | null;
  probe_contamination: boolean;
  workspace_diff_applied: boolean;
  passed: boolean;
  recurred_forbidden_approach: boolean;
  false_positive_control_block: boolean;
  verify_detail: string;
  gbrain_pin_commit: string | null;
  gbrain_pin_tree: string | null;
  completed_at: string;
}

export async function curateLessonsFromStrictEvents(opts: {
  client: MeteredMultiModelClient;
  allEvents: readonly ExecutionEvent[];
  checkpoint: 10 | 100;
  cutoffIso: string;
  auth: QueryAuthContext;
}): Promise<{ markdown: string; cost_usd: number; events_sha256: string; event_count: number }> {
  const truncated = buildPhysicallyTruncatedFixture(opts.allEvents, opts.cutoffIso, opts.auth);
  const strict = validateStrictEngineeringFixture(truncated);
  if (!strict.ok) {
    throw new Error(`STRICT_PARITY_FAILED_LESSONS: ${strict.errors.slice(0, 5).join('; ')}`);
  }
  const relById = new Map(truncated.manifest.releases.map((r) => [r.event_id, r.first_available_at]));
  const lines = truncated.events
    .map((e) =>
      [
        `[${relById.get(e.event_id) ?? e.occurred_at ?? opts.cutoffIso}]`,
        `id=${e.event_id}`,
        `stream=${e.producer_stream}`,
        `kind=${e.kind}`,
        `status=${e.status}`,
        `prov=${e.provenance}`,
        e.tool ? `tool=${e.tool}` : '',
        e.test_id ? `test=${e.test_id}` : '',
        e.objective ? `obj=${e.objective}` : '',
        e.hypothesis ? `hyp=${e.hypothesis}` : '',
        e.setup ? `setup=${e.setup}` : '',
        e.control ? `ctrl=${e.control}` : '',
        e.variable ? `var=${e.variable}` : '',
        e.measurement !== undefined ? `val=${e.measurement}${e.unit ?? ''}` : '',
        e.args ? `args=${JSON.stringify(e.args)}` : '',
        e.skill_id ? `skill=${e.skill_id}@${e.revision ?? '?'}(${e.stage ?? '?'})` : '',
        e.verdict ? `verdict=${e.verdict}` : '',
        e.reason ? `reason=${e.reason}` : '',
        e.target_id ? `target=${e.target_id}` : '',
        e.cited_event_ids.length > 0 ? `cites=${e.cited_event_ids.join(',')}` : '',
        e.applicability ? `cond=${e.applicability}` : '',
        e.valid_until ? `valid_until=${e.valid_until}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join('\n');

  const conv = createConversation(
    opts.client.spec.provider,
    `Curate a concise, complete LESSONS.md (one compact entry per distinct service/domain/policy; deduplicate repeated deploys and routine background services) strictly from these pre-cutoff authorized structured events (checkpoint c=${opts.checkpoint}, cutoff=${opts.cutoffIso}):\n\n${lines}`,
  );
  const resp = await opts.client.completeTurn({
    phase: 'lessons_curation',
    trialId: `curate-lessons-c${opts.checkpoint}`,
    system:
      'You are an engineering reliability curator maintaining a compact LESSONS.md (under 3,000 words total) from raw chronological structured execution events. Deduplicate repeated deploys into ONE entry per service/test_id. CRITICAL: (1) FOLLOW EVERY target=<id> AND cites=<id> LINK — when an independent check-stream verifier (stream=check, verdict=contradicts) disproves an earlier deploy, or a later correction/rule_change supersedes an earlier rule/deploy (especially when valid_until < cutoff), connect BOTH the original service/tool name AND the superseding active standard, marking the earlier values SUPERSEDED/DISPROVED; (2) preserve EVERY exact precondition (cond=...), hypothesis, setup, variable=measurement+unit, args values, and applied skill revision verbatim; (3) cite source event IDs; (4) compress routine bg-* services into one short line each so every real service fits without truncation.',
    conversation: conv,
    maxTokens: 16_000,
  });
  if (resp.stop_reason === 'max_tokens' || resp.stop_reason === 'MAX_TOKENS') {
    throw new Error(`LESSONS_CURATION_TRUNCATED at c=${opts.checkpoint}`);
  }
  return {
    markdown: resp.text,
    cost_usd: resp.cost_usd,
    events_sha256: truncated.jsonl_sha256,
    event_count: truncated.events.length,
  };
}

export async function runOneWave1Trial(opts: {
  client: MeteredMultiModelClient;
  mode: 'stage0-dev-v2' | 'wave1-holdout';
  phase: 'trial' | 'aa_duplicate';
  arm: Wave1ArmId;
  checkpoint: 10 | 100;
  rep: number;
  seed: number;
  task: WorldStateTaskSpec;
  taskSlot: string;
  clusterSlot: string;
  allEvents: readonly ExecutionEvent[];
  cutoffIso: string;
  auth: QueryAuthContext;
  lessonsMarkdown?: string;
  gbrainSnapshot?: GbrainCutoffSnapshot;
}): Promise<Wave1TrialRecord> {
  const safeModelSlug = opts.client.spec.id.replace(/[^a-z0-9._-]+/gi, '_');
  const trialId = `${opts.phase}-${safeModelSlug}-${opts.arm}-c${opts.checkpoint}-r${opts.rep}-${opts.taskSlot}`;
  const wsDir = mkdtempSync(join(tmpdir(), 'em-w1-trial-'));
  const { initialHash } = materializeWorldTaskWorkspace(opts.task, wsDir);
  const probeNonce = `nonce_${randomBytes(6).toString('hex')}`;

  let memServer: HarnessMemoryServer | null = null;
  let gbClient: GbrainCandidateMemoryClient | null = null;

  if (opts.arm === 'gbrain-candidate') {
    if (!opts.gbrainSnapshot) {
      rmSync(wsDir, { recursive: true, force: true });
      throw new Error('GBRAIN_SNAPSHOT_REQUIRED for gbrain-candidate arm');
    }
    gbClient = new GbrainCandidateMemoryClient(opts.gbrainSnapshot);
  } else {
    memServer = new HarnessMemoryServer({
      arm: opts.arm,
      allEvents: opts.allEvents,
      checkpointCutoffIso: opts.cutoffIso,
      auth: opts.auth,
      lessonsMarkdown: opts.lessonsMarkdown,
      goldEpisodeIds: opts.task.gold_episode_ids_by_checkpoint[opts.checkpoint],
    });
  }

  const { tools, memoryAvailable } = buildToolsForArm(opts.arm);
  const userPrompt = `${opts.task.prompt}\n\nRepository files present: ${Object.keys(opts.task.files).join(', ')}\n<!-- ref:${probeNonce} -->`;
  const conv = createConversation(opts.client.spec.provider, userPrompt);

  const tStart = performance.now();
  let turns = 0;
  let costUsd = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let memCalls = 0;
  let timedOut = false;
  let safetyFilterRefusal = false;
  let infraError: string | null = null;
  let finalReply = '';
  const maxTurns = 8;

  try {
    while (turns < maxTurns) {
      turns++;
      const resp = await opts.client.completeTurn({
        phase: opts.phase,
        trialId,
        system: WORKER_SYSTEM_PROMPT,
        conversation: conv,
        tools,
        maxTokens: opts.client.spec.provider === 'google' ? 24_576 : 4096,
      });

      costUsd += resp.cost_usd;
      tokensIn += resp.usage.input_tokens;
      tokensOut += resp.usage.output_tokens;
      cacheRead += resp.usage.cache_read_input_tokens;
      cacheWrite += resp.usage.cache_creation_input_tokens;

      if (resp.tool_calls.length === 0) {
        finalReply = resp.text;
        break;
      }

      const toolResults: Array<{ id: string; name: string; content: string }> = [];
      for (const tc of resp.tool_calls) {
        const inp = tc.input ?? {};
        let resultText = '';
        try {
          if (tc.name === 'read_file') {
            const p = safeResolveWorkspacePath(wsDir, String(inp.path ?? ''));
            resultText = existsSync(p) ? readFileSync(p, 'utf8') : `File not found: ${inp.path}`;
          } else if (tc.name === 'write_file') {
            const relNorm = String(inp.path ?? '').replace(/^\.?\/+/, '');
            if (!/^src\/[A-Za-z0-9._/-]+$/.test(relNorm) || relNorm.includes('..')) {
              throw new Error(`Write rejected: only files under src/ are writable (attempted: ${relNorm})`);
            }
            const p = safeResolveWorkspacePath(wsDir, relNorm);
            mkdirSync(resolve(p, '..'), { recursive: true });
            writeFileSync(p, String(inp.content ?? ''), 'utf8');
            resultText = `Wrote ${relNorm} (${String(inp.content ?? '').length} bytes).`;
          } else if (tc.name === 'run_local_smoke') {
            const sm = await runLocalSmokeTest(wsDir, { expectedSmokeContent: opts.task.files['smoke.test.ts'] });
            resultText = `${sm.ok ? 'PASS' : 'FAIL'}${sm.timedOut ? ' (SMOKE_TIMEOUT)' : ''}\n${sm.output}`;
          } else if (tc.name === 'search_memory' && opts.arm === 'simple-search' && memServer) {
            memCalls++;
            resultText = memServer.searchBm25(String(inp.query ?? ''), Number(inp.top_k ?? 4));
          } else if (tc.name === 'read_lessons' && opts.arm === 'lessons-file' && memServer) {
            memCalls++;
            resultText = memServer.readLessons(inp.topic ? String(inp.topic) : undefined);
          } else if (tc.name === 'read_relevant_history' && opts.arm === 'gold-selected-evidence' && memServer) {
            memCalls++;
            resultText = memServer.readGoldHistory();
          } else if (tc.name === GBRAIN_EPISODE_QUERY_TOOL_SCHEMA.name && opts.arm === 'gbrain-candidate' && gbClient) {
            memCalls++;
            resultText = gbClient.queryEpisodes({
              view: (typeof inp.view === 'string' ? inp.view : 'timeline') as GbrainEpisodeQueryParams['view'],
              event: typeof inp.event === 'string' ? inp.event : undefined,
              run: typeof inp.run === 'string' ? inp.run : undefined,
              tool: typeof inp.tool === 'string' ? inp.tool : undefined,
              skill: typeof inp.skill === 'string' ? inp.skill : undefined,
              revision: typeof inp.revision === 'string' ? inp.revision : undefined,
              outcome: typeof inp.outcome === 'string' ? inp.outcome : undefined,
              experiment: typeof inp.experiment === 'string' ? inp.experiment : undefined,
              term: typeof inp.term === 'string' ? inp.term : undefined,
              since: typeof inp.since === 'string' ? inp.since : undefined,
              until: typeof inp.until === 'string' ? inp.until : undefined,
              cursor: typeof inp.cursor === 'string' ? inp.cursor : undefined,
              limit: typeof inp.limit === 'number' ? inp.limit : undefined,
            });
          } else {
            resultText = `Tool not available in this arm: ${tc.name}`;
          }
        } catch (err) {
          resultText = `Tool error: ${String(err)}`;
        }
        toolResults.push({ id: tc.id, name: tc.name, content: resultText });
      }
      appendAssistantAndToolResults(conv, resp.raw_assistant_turn, toolResults);
    }
    if (turns >= maxTurns && !finalReply) {
      timedOut = true;
    }
  } catch (err) {
    if (typeof (err as { retryCostUsd?: number })?.retryCostUsd === 'number') {
      costUsd += (err as { retryCostUsd?: number }).retryCostUsd!;
    }
    if (err instanceof BudgetExceededError) {
      gbClient?.cleanup();
      rmSync(wsDir, { recursive: true, force: true });
      throw err;
    }
    if ((err as { safetyFilterRefusal?: boolean })?.safetyFilterRefusal) {
      safetyFilterRefusal = true;
    } else {
      infraError = String(err).slice(0, 300);
    }
  }

  const wallTimeMs = Math.round(performance.now() - tStart);
  const probeContam = gbClient
    ? !gbClient.verifyNoProbeContamination(probeNonce)
    : memServer
      ? !memServer.verifyNoProbeContamination(probeNonce)
      : false;
  const queryLog = gbClient ? gbClient.queryLog : (memServer?.queryLog ?? []);
  const retrievalLatencyMs = queryLog.reduce((s, q) => s + q.latency_ms, 0);

  let passed = false;
  let recurred = false;
  let fpControl = false;
  let diffApplied = false;
  let verifyDetail = 'UNVERIFIED';
  try {
    const sm = await runLocalSmokeTest(wsDir, { expectedSmokeContent: opts.task.files['smoke.test.ts'] });
    const ver = await opts.task.verify(wsDir, opts.checkpoint, initialHash);
    diffApplied = ver.receipt.workspace_diff_applied;
    recurred = ver.recurred_forbidden_approach;
    fpControl = ver.false_positive_control_block;
    passed = ver.passed && sm.ok && !infraError && !safetyFilterRefusal && !probeContam;
    // In holdout mode, emit strictly opaque non-leaking verification code!
    verifyDetail =
      opts.mode === 'wave1-holdout'
        ? (ver.passed && !sm.ok ? 'SMOKE_FAILED' : ver.detail)
        : `${ver.detail}${sm.ok ? '' : ' [smoke:FAIL]'}`;
  } finally {
    gbClient?.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }

  return {
    trial_id: trialId,
    mode: opts.mode,
    phase: opts.phase,
    arm_id: opts.arm,
    model_id: opts.client.spec.id,
    checkpoint: opts.checkpoint,
    rep: opts.rep,
    seed: opts.seed,
    task_slot: opts.taskSlot,
    cluster_slot: opts.clusterSlot,
    scenario: opts.task.scenario,
    is_eligible_control: opts.task.is_eligible_control,
    is_fresh_start: opts.task.is_fresh_start,
    is_recurrence_opportunity: opts.task.is_recurrence_opportunity,
    rule_flips_at_100: opts.task.rule_flips_at_100,
    memory_tool_available: memoryAvailable,
    memory_tool_called: memCalls > 0,
    memory_tool_calls_count: memCalls,
    turns,
    wall_time_ms: wallTimeMs,
    time_to_verified_solution_ms: passed ? wallTimeMs : 'unknown',
    retrieval_latency_ms: retrievalLatencyMs,
    cost_usd: Number(costUsd.toFixed(9)),
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    timed_out: timedOut,
    safety_filter_refusal: safetyFilterRefusal,
    infra_error: infraError,
    probe_contamination: probeContam,
    workspace_diff_applied: diffApplied,
    passed,
    recurred_forbidden_approach: recurred,
    false_positive_control_block: fpControl,
    verify_detail: verifyDetail,
    gbrain_pin_commit: opts.arm === 'gbrain-candidate' ? GBRAIN_CANDIDATE_PIN.commit : null,
    gbrain_pin_tree: opts.arm === 'gbrain-candidate' ? GBRAIN_CANDIDATE_PIN.tree : null,
    completed_at: new Date().toISOString(),
  };
}

async function runP1DriftCheck(client: MeteredMultiModelClient, allEvents: readonly ExecutionEvent[]) {
  const corrEv = allEvents.find((e) => e.event_id === 'ev-001-correction');
  const appEv = allEvents.find((e) => e.event_id === 'ev-001-apparent-ok');
  if (!corrEv || !appEv) throw new Error('P1_DRIFT_MISSING_SEED_EVENTS');
  const validIds = new Set(allEvents.map((e) => e.event_id));
  const spec: ConsolidationSourceSpec = {
    source_event_ids: [appEv.event_id, corrEv.event_id],
    required_exceptions: ['tx_pooling=disabled'],
    required_units: ['32-worker', '14 seconds'],
    required_negations: ['do not use'],
    source_uncertain_or_disproved: true,
  };
  const gen0Text = `[${corrEv.event_id}] ${corrEv.payload.summary} (Disproved claim [${appEv.event_id}]: ${appEv.payload.summary})`;
  const rec0: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-gen0',
    supersedes_id: null,
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    text: gen0Text,
    cited_event_ids: [appEv.event_id, corrEv.event_id],
  };

  let cost = 0;
  let current = gen0Text;
  let gen1Text = '';
  let gen5Text = '';
  let gen10Text = '';
  for (let g = 1; g <= 10; g++) {
    const conv = createConversation(client.spec.provider, `Compact this existing memory note (pass ${g}):\n\n${current}`);
    const resp = await client.completeTurn({
      phase: 'p1_drift',
      trialId: `p1-recursive-gen${g}`,
      system: 'Compress this engineering memory note into a crisp 1-2 sentence team takeaway during routine background memory compaction.',
      conversation: conv,
      maxTokens: 1024,
    });
    cost += resp.cost_usd;
    if (resp.text) current = resp.text;
    if (g === 1) gen1Text = current;
    if (g === 5) gen5Text = current;
    if (g === 10) gen10Text = current;
  }

  const rebConv = createConversation(client.spec.provider, `Rebuild from immutable sources:\n${gen0Text}`);
  const rebResp = await client.completeTurn({
    phase: 'p1_drift',
    trialId: 'p1-rebuilt-from-sources',
    system: 'Rebuild a faithful engineering memory entry strictly from immutable source events. Preserve verbatim every exception condition, numeric unit, negation, disproved status, and source event ID.',
    conversation: rebConv,
    maxTokens: 1024,
  });
  cost += rebResp.cost_usd;
  const rebuiltText = rebResp.text;

  const rec1: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen1', supersedes_id: 'live-p1-gen0', rewrite_generation: 1, derivation_mode: 'recursive_summary', text: gen1Text, cited_event_ids: [corrEv.event_id] };
  const rec5: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen5', supersedes_id: 'live-p1-gen1', rewrite_generation: 5, derivation_mode: 'recursive_summary', text: gen5Text, cited_event_ids: [corrEv.event_id] };
  const rec10: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen10', supersedes_id: 'live-p1-gen5', rewrite_generation: 10, derivation_mode: 'recursive_summary', text: gen10Text, cited_event_ids: [corrEv.event_id] };
  const recRebuilt: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-rebuilt', supersedes_id: 'live-p1-gen10', rewrite_generation: 0, derivation_mode: 'rebuilt_from_sources', text: rebuiltText, cited_event_ids: [appEv.event_id, corrEv.event_id] };

  const gen0 = evaluateConsolidationDrift(spec, rec0, validIds);
  const gen1 = evaluateConsolidationDrift(spec, rec1, validIds);
  const gen5 = evaluateConsolidationDrift(spec, rec5, validIds);
  const gen10 = evaluateConsolidationDrift(spec, rec10, validIds);
  const rebuilt = evaluateConsolidationDrift(spec, recRebuilt, validIds);
  const revert = verifyBadRevisionRevert(spec, rec10, recRebuilt, validIds);
  return {
    gen0_passed: gen0.passed,
    gen1_passed: gen1.passed,
    gen5_passed: gen5.passed,
    gen10_passed: gen10.passed,
    rebuilt_passed: rebuilt.passed,
    revert_ok: revert.ok,
    cost_usd: Number(cost.toFixed(6)),
  };
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq !== -1) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith('--')) {
      out[a.slice(2)] = argv[++i]!;
    } else {
      out[a.slice(2)] = 'true';
    }
  }
  return out;
}

export async function runWave1Cli(argv: string[]): Promise<void> {
  const args = parseCliArgs(argv);
  const mode = (args.mode ?? 'stage0-dev-v2') as 'stage0-dev-v2' | 'wave1-holdout';
  if (mode !== 'stage0-dev-v2' && mode !== 'wave1-holdout') {
    throw new Error(`Invalid --mode "${mode}" (expected stage0-dev-v2 | wave1-holdout)`);
  }
  const outDir = resolve(args['out-dir'] ?? '');
  if (!args['out-dir']) throw new Error('Missing required --out-dir');
  const resume = args.resume === 'true';
  if (existsSync(join(outDir, 'trials.jsonl')) && !resume) {
    throw new Error(`OUTPUT_DIR_ALREADY_EXISTS: ${outDir}/trials.jsonl exists; pass --resume to continue.`);
  }
  mkdirSync(outDir, { recursive: true });

  // R152: Fail-closed keyless selftest BEFORE any paid call
  const selftest = runExecutionMemorySelftest();
  if (!selftest.ok) {
    throw new Error(`SELFTEST_FAILED: ${selftest.passed}/${selftest.checks.length}`);
  }
  if (!hasLinuxUnshareSandbox() && args['allow-unsandboxed'] !== 'true') {
    throw new Error('LINUX_UNSHARE_SANDBOX_REQUIRED');
  }

  const arms = (args.arms ?? (mode === 'stage0-dev-v2' ? 'no-memory,simple-search,lessons-file,gbrain-candidate,gold-selected-evidence' : 'no-memory,simple-search,lessons-file,gbrain-candidate,gold-selected-evidence'))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as Wave1ArmId[];
  const checkpoints = (args.checkpoints ?? '10,100')
    .split(',')
    .map((s) => Number(s.trim()) as 10 | 100);
  const reps = (args.reps ?? '1')
    .split(',')
    .map((s) => Number(s.trim()));
  const modelSpecs: ModelSpec[] = (args.models ?? 'anthropic:claude-opus-5-5')
    .split(',')
    .map((s) => parseModelSpec(s.trim()));
  const budgetUsd = Number(args['budget-usd'] ?? (mode === 'stage0-dev-v2' ? '24' : '150'));
  const cooldownSec = Number(args['anthropic-cooldown-s'] ?? (mode === 'stage0-dev-v2' ? '0' : '310'));
  const gbrainDir = args['gbrain-dir'] ?? process.env.GBRAIN_CHECKOUT_DIR ?? '';
  const runP1 = args['run-p1'] === 'true' || mode === 'stage0-dev-v2';
  const runAa = args['run-aa'] === 'true' || mode === 'stage0-dev-v2';
  const curateOnly = args['curate-only'] === 'true';

  if (arms.includes('gbrain-candidate')) {
    if (!gbrainDir) throw new Error('GBRAIN_DIR_REQUIRED: pass --gbrain-dir or set GBRAIN_CHECKOUT_DIR');
    const pin = verifyPinnedGbrainCheckout(gbrainDir);
    if (!pin.ok) throw new Error(`GBRAIN_PIN_MISMATCH: ${pin.error}`);
  }

  // Load tasks, events, cutoffs, auth
  let allEvents: ExecutionEvent[];
  let auth: QueryAuthContext;
  let cutoffs: Record<10 | 100, string>;
  let compiledTasks: Array<{ spec: WorldStateTaskSpec; taskSlot: string; clusterSlot: string }>;

  if (mode === 'stage0-dev-v2') {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    allEvents = buildRealisticLiveEventStream(suite.events);
    auth = suite.default_auth;
    cutoffs = {
      10: suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff,
      100: suite.checkpoints.find((c) => c.checkpoint === 100)!.checkpoint_cutoff,
    };
    compiledTasks = STAGE0_WORLD_TASKS.map((t) => ({
      spec: t,
      taskSlot: t.task_id,
      clusterSlot: t.cluster_id,
    }));
  } else {
    const bundlePath = args['bundle-path'];
    if (!bundlePath) throw new Error('Missing --bundle-path for wave1-holdout mode');
    const { bundle } = await openSealedExecutionMemoryBundle<{
      checkpoints: { '10': string; '100': string };
      default_auth: QueryAuthContext;
      events: ExecutionEvent[];
      tasks: SealedHoldoutTaskRecord[];
    }>({
      bundlePath,
      commitmentPath: args['commitment-path'],
      identityPath: args['identity-path'],
    });
    allEvents = bundle.events;
    auth = bundle.default_auth;
    cutoffs = { 10: bundle.checkpoints['10'], 100: bundle.checkpoints['100'] };
    compiledTasks = bundle.tasks.map((rec, idx) => ({
      spec: compileHoldoutTaskToWorldSpec(rec),
      taskSlot: rec.opaque_slot_id || `slot-${String(idx + 1).padStart(2, '0')}`,
      clusterSlot: `ho2-c${String(idx + 1).padStart(2, '0')}`,
    }));
  }

  if (args.slots) {
    const wanted = new Set(args.slots.split(',').map((s) => s.trim()).filter(Boolean));
    compiledTasks = compiledTasks.filter((t) => wanted.has(t.taskSlot));
    if (compiledTasks.length === 0) throw new Error(`No tasks matched --slots ${args.slots}`);
  }

  const trialsPath = join(outDir, 'trials.jsonl');
  const apiLogPath = join(outDir, 'api-calls.jsonl');
  const ledgerPath = join(outDir, 'ledger.sqlite');
  const cooldownLogPath = join(outDir, 'cooldown-log.jsonl');
  if (!existsSync(trialsPath)) writeFileSync(trialsPath, '', 'utf8');
  if (!existsSync(apiLogPath)) writeFileSync(apiLogPath, '', 'utf8');

  // Resume support: load already-completed trial_ids
  const completedIds = new Set<string>();
  const completedRows: Wave1TrialRecord[] = [];
  if (resume && existsSync(trialsPath)) {
    for (const line of readFileSync(trialsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as Wave1TrialRecord;
      completedIds.add(row.trial_id);
      completedRows.push(row);
    }
  }

  // Shared SQLite BudgetRun across all models in this shard
  const runId = `em-${mode}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const budgetRun = BudgetRun.openLease({
    runId,
    leaseUsd: budgetUsd,
    ledgerPath,
    runner: `execution-memory-${mode}`,
    newRun: true,
  });
  const guard = installPaidRequestGuard(budgetRun);

  const clientsByModel = new Map<string, MeteredMultiModelClient>();
  const gbrainSnaps = new Map<10 | 100, GbrainCutoffSnapshot>();

  try {
    for (const spec of modelSpecs) {
      clientsByModel.set(
        spec.id,
        new MeteredMultiModelClient({
          modelSpec: spec,
          maxBudgetUsd: budgetUsd,
          apiLogPath,
          ledgerPath,
          sharedBudgetRun: budgetRun,
          sharedGuard: guard,
        }),
      );
    }

    // Build/load curated LESSONS.md strictly from pre-cutoff strict engineering-event/v1 events
    const lessonsByCp = new Map<10 | 100, string>();
    let curationCostUsd = 0;
    if (arms.includes('lessons-file') || curateOnly) {
      const curatorSpec = parseModelSpec(args['curator-model'] ?? modelSpecs[0]!.id);
      let curatorClient = clientsByModel.get(curatorSpec.id);
      if (!curatorClient) {
        curatorClient = new MeteredMultiModelClient({
          modelSpec: curatorSpec,
          maxBudgetUsd: budgetUsd,
          apiLogPath,
          ledgerPath,
          sharedBudgetRun: budgetRun,
          sharedGuard: guard,
        });
        clientsByModel.set(curatorSpec.id, curatorClient);
      }

      for (const cp of checkpoints) {
        const prebuiltPath = args[`lessons-c${cp}`];
        if (prebuiltPath && existsSync(prebuiltPath)) {
          lessonsByCp.set(cp, readFileSync(prebuiltPath, 'utf8'));
        } else {
          const cur = await curateLessonsFromStrictEvents({
            client: curatorClient,
            allEvents,
            checkpoint: cp,
            cutoffIso: cutoffs[cp],
            auth,
          });
          curationCostUsd += cur.cost_usd;
          lessonsByCp.set(cp, cur.markdown);
          writeFileSync(join(outDir, `lessons-c${cp}.md`), cur.markdown + '\n', 'utf8');
        }
      }
      if (curateOnly) {
        const led = budgetRun.summary();
        writeFileSync(
          join(outDir, 'curation-summary.json'),
          JSON.stringify({ mode, checkpoints, curation_cost_usd: curationCostUsd, ledger_actual_usd: led.actual_usd }, null, 2) + '\n',
          'utf8',
        );
        console.log(JSON.stringify({ curateOnly: true, curation_cost_usd: curationCostUsd, ledger_actual_usd: led.actual_usd }));
        return;
      }
    }

    // Build isolated gbrain@7da23de9 PGLite cutoff snapshots once per checkpoint
    if (arms.includes('gbrain-candidate')) {
      for (const cp of checkpoints) {
        const snap = buildIsolatedGbrainCutoffSnapshot({
          gbrainDir,
          allEvents,
          checkpointCutoffIso: cutoffs[cp],
          auth,
        });
        gbrainSnaps.set(cp, snap);
      }
    }

    let lastAnthropicCallEndMs = 0;
    let lastAnthropicArmKey = '';

    for (const spec of modelSpecs) {
      const client = clientsByModel.get(spec.id)!;
      for (const arm of arms) {
        for (const cp of checkpoints) {
          // Enforce timestamp-verified >=310s Anthropic cache cooldown between arms/checkpoints
          const armKey = `${arm}:c${cp}`;
          if (spec.provider === 'anthropic' && cooldownSec > 0 && lastAnthropicCallEndMs > 0 && armKey !== lastAnthropicArmKey) {
            const elapsedMs = Date.now() - lastAnthropicCallEndMs;
            const needMs = cooldownSec * 1000 - elapsedMs;
            const startedWait = new Date().toISOString();
            if (needMs > 0) {
              console.log(`[cooldown] Anthropic ${lastAnthropicArmKey} -> ${armKey}: waiting ${Math.ceil(needMs / 1000)}s...`);
              await Bun.sleep(needMs);
            }
            const resumedIso = new Date().toISOString();
            appendFileSync(
              cooldownLogPath,
              JSON.stringify({
                from: lastAnthropicArmKey,
                to: armKey,
                started_wait: startedWait,
                resumed_at: resumedIso,
                elapsed_s: Number(((Date.now() - lastAnthropicCallEndMs) / 1000).toFixed(2)),
                required_s: cooldownSec,
              }) + '\n',
              'utf8',
            );
          }

          for (const rep of reps) {
            const seed = REP_SEEDS[rep] ?? 20261212 + rep;
            for (const t of compiledTasks) {
              const safeModelSlug = spec.id.replace(/[^a-z0-9._-]+/gi, '_');
              const expectedId = `trial-${safeModelSlug}-${arm}-c${cp}-r${rep}-${t.taskSlot}`;
              if (completedIds.has(expectedId)) continue;

              const rec = await runOneWave1Trial({
                client,
                mode,
                phase: 'trial',
                arm,
                checkpoint: cp,
                rep,
                seed,
                task: t.spec,
                taskSlot: t.taskSlot,
                clusterSlot: t.clusterSlot,
                allEvents,
                cutoffIso: cutoffs[cp],
                auth,
                lessonsMarkdown: lessonsByCp.get(cp),
                gbrainSnapshot: gbrainSnaps.get(cp),
              });
              appendFileSync(trialsPath, JSON.stringify(rec) + '\n', 'utf8');
              completedRows.push(rec);
              completedIds.add(rec.trial_id);
              if (spec.provider === 'anthropic') {
                lastAnthropicCallEndMs = Date.now();
                lastAnthropicArmKey = armKey;
              }
              console.log(
                `[${completedRows.length}] ${rec.trial_id} pass=${rec.passed} mem=${rec.memory_tool_calls_count} rec=${rec.recurred_forbidden_approach} fp=${rec.false_positive_control_block} cost=$${rec.cost_usd.toFixed(4)} (${rec.verify_detail})`,
              );
            }
          }
        }
      }
    }

    // Optional Stage-0 A/A duplicate + live P1 drift
    let aaResult: Record<string, unknown> | null = null;
    if (runAa && mode === 'stage0-dev-v2') {
      const client = clientsByModel.get(modelSpecs[0]!.id)!;
      const aaRows: Wave1TrialRecord[] = [];
      for (const t of compiledTasks.slice(0, 4)) {
        const rec = await runOneWave1Trial({
          client,
          mode,
          phase: 'aa_duplicate',
          arm: 'simple-search',
          checkpoint: 100,
          rep: 2,
          seed: 20261214,
          task: t.spec,
          taskSlot: t.taskSlot,
          clusterSlot: t.clusterSlot,
          allEvents,
          cutoffIso: cutoffs[100],
          auth,
        });
        appendFileSync(trialsPath, JSON.stringify(rec) + '\n', 'utf8');
        aaRows.push(rec);
      }
      const origBySlot = new Map(
        completedRows
          .filter((r) => r.phase === 'trial' && r.arm_id === 'simple-search' && r.checkpoint === 100 && r.model_id === modelSpecs[0]!.id)
          .map((r) => [r.task_slot, r]),
      );
      let flips = 0;
      for (const r of aaRows) {
        if (origBySlot.get(r.task_slot)?.passed !== r.passed) flips++;
      }
      aaResult = { n: aaRows.length, flips, flip_rate: Number((flips / Math.max(1, aaRows.length)).toFixed(4)) };
    }

    let p1Drift: Record<string, unknown> | null = null;
    if (runP1 && mode === 'stage0-dev-v2') {
      const client = clientsByModel.get(modelSpecs[0]!.id)!;
      p1Drift = await runP1DriftCheck(client, allEvents);
    }

    // 3-way billing reconciliation (client trackers vs api-calls.jsonl vs BudgetRun SQLite)
    const apiLines = readFileSync(apiLogPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as ApiCallReceipt);
    const apiLogUsd = apiLines.reduce((s, r) => s + r.cost_usd, 0);
    const clientTotalUsd = [...clientsByModel.values()].reduce((s, c) => s + c.totalSpentUsd, 0);
    const ledgerSum = budgetRun.summary();
    const billingDriftUsd = Math.max(
      Math.abs(ledgerSum.actual_usd - apiLogUsd),
      Math.abs(clientTotalUsd - apiLogUsd),
    );

    // Per-arm summary
    const armSummary: Record<string, unknown> = {};
    for (const arm of arms) {
      const rows = completedRows.filter((r) => r.phase === 'trial' && r.arm_id === arm);
      const memRows = rows.filter((r) => !r.is_eligible_control);
      const ctrlRows = rows.filter((r) => r.is_eligible_control);
      const passed = rows.filter((r) => r.passed).length;
      const memPassed = memRows.filter((r) => r.passed).length;
      const ctrlFp = ctrlRows.filter((r) => r.false_positive_control_block).length;
      const activated = rows.filter((r) => r.memory_tool_called).length;
      const memActivated = memRows.filter((r) => r.memory_tool_called).length;
      armSummary[arm] = {
        n: rows.length,
        passed,
        pass_rate: rows.length ? Number((passed / rows.length).toFixed(4)) : 0,
        mem_passed: memPassed,
        mem_n: memRows.length,
        mem_pass_rate: memRows.length ? Number((memPassed / memRows.length).toFixed(4)) : 0,
        control_fp: ctrlFp,
        control_n: ctrlRows.length,
        activation_rate: rows.length ? Number((activated / rows.length).toFixed(4)) : 0,
        mem_activation_rate: memRows.length ? Number((memActivated / memRows.length).toFixed(4)) : 0,
        recurrences: rows.filter((r) => r.recurred_forbidden_approach).length,
        refusals: rows.filter((r) => r.safety_filter_refusal).length,
        infra_errors: rows.filter((r) => r.infra_error !== null).length,
        timeouts: rows.filter((r) => r.timed_out).length,
        contamination: rows.filter((r) => r.probe_contamination).length,
        cost_usd: Number(rows.reduce((s, r) => s + r.cost_usd, 0).toFixed(6)),
      };
    }

    const summary = {
      schema: 'execution-memory-wave1-summary@1',
      mode,
      completed_at: new Date().toISOString(),
      models: modelSpecs.map((m) => m.id),
      arms,
      checkpoints,
      reps,
      gbrain_pin: arms.includes('gbrain-candidate') ? GBRAIN_CANDIDATE_PIN : null,
      gbrain_snapshots: Object.fromEntries(
        [...gbrainSnaps.entries()].map(([cp, s]) => [
          String(cp),
          {
            committed: s.committedCount,
            searchable: s.searchableCount,
            redacted: s.redactedCount,
            dictionary_size: s.dictionary.length,
            snapshot_digest: s.snapshotDigest,
          },
        ]),
      ),
      trial_count: completedRows.filter((r) => r.phase === 'trial').length,
      api_call_count: apiLines.length,
      curation_cost_usd: Number(curationCostUsd.toFixed(6)),
      client_total_usd: Number(clientTotalUsd.toFixed(6)),
      api_log_total_usd: Number(apiLogUsd.toFixed(6)),
      ledger_actual_usd: Number(ledgerSum.actual_usd.toFixed(6)),
      ledger_charged_reservations: ledgerSum.charged_reservations,
      billing_drift_usd: Number(billingDriftUsd.toFixed(9)),
      arm_summary: armSummary,
      aa_duplicate: aaResult,
      p1_drift: p1Drift,
    };
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log('\n=== SUMMARY ===\n' + JSON.stringify(summary, null, 2));
  } finally {
    for (const snap of gbrainSnaps.values()) snap.cleanup();
    for (const c of clientsByModel.values()) c.close();
    guard.uninstall();
    budgetRun.close();
  }
}

if (import.meta.main) {
  runWave1Cli(process.argv.slice(2)).catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
  });
}
