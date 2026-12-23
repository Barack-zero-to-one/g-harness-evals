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
 *   - Multi-model support: anthropic:claude-opus-5-6, google:gemini-4-neon (24K cap +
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
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetExceededError, BudgetRun, installPaidRequestGuard } from '../../runner/ledger/budget-ledger.ts';
import {
  isEventAvailableAtCutoff,
  isEventTransitivelyAuthorized,
  type ExecutionEvent,
  type QueryAuthContext,
} from './contract.ts';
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
import { openPreOpenedExecutionMemoryBundle, openSealedExecutionMemoryBundle } from '../sealed/open-execution-memory.ts';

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
  phase: 'trial' | 'aa_duplicate' | 'budget_stopped_partial';
  arm_id: Wave1ArmId;
  model_id: string;
  checkpoint: 10 | 100;
  rep: number;
  seed: number;
  seed_mode: 'rep_index_provider_unseeded';
  /** In wave1-holdout mode, strictly opaque slot ID (e.g. slot-01); in stage0-dev-v2, ws-01..ws-08. */
  task_slot: string;
  cluster_slot: string;
  scenario: string;
  is_eligible_control: boolean;
  is_fresh_start: boolean;
  is_recurrence_opportunity: boolean;
  rule_flips_at_100: boolean | null;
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
  cutoff_or_scope_leaks: number;
  workspace_diff_applied: boolean;
  passed: boolean;
  recurred_forbidden_approach: boolean;
  false_positive_control_block: boolean;
  verify_detail: string;
  gbrain_pin_commit: string | null;
  gbrain_pin_tree: string | null;
  completed_at: string;
}

export interface LessonsArtifactMeta {
  checkpoint: 10 | 100;
  cutoff_iso: string;
  events_sha256: string;
  event_count: number;
  markdown_sha256: string;
  curated_cost_usd: number;
  curated_at: string;
}

export function writeLessonsArtifactWithMeta(mdPath: string, markdown: string, meta: Omit<LessonsArtifactMeta, 'markdown_sha256'>): LessonsArtifactMeta {
  const normalized = markdown.endsWith('\n') ? markdown : markdown + '\n';
  const markdown_sha256 = createHash('sha256').update(normalized).digest('hex');
  const fullMeta: LessonsArtifactMeta = { ...meta, markdown_sha256 };
  writeFileSync(mdPath, normalized, 'utf8');
  writeFileSync(mdPath + '.meta.json', JSON.stringify(fullMeta, null, 2) + '\n', 'utf8');
  return fullMeta;
}

export function loadVerifiedLessonsArtifact(
  mdPath: string,
  expectedCheckpoint: 10 | 100,
  expectedEventsSha256: string,
): { markdown: string; meta: LessonsArtifactMeta } {
  const metaPath = mdPath + '.meta.json';
  if (!existsSync(mdPath) || !existsSync(metaPath)) {
    throw new Error(`LESSONS_META_MISSING: both ${mdPath} and ${metaPath} are required to bind lessons to checkpoint & truncated event digest`);
  }
  const markdown = readFileSync(mdPath, 'utf8');
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as LessonsArtifactMeta;
  if (meta.checkpoint !== expectedCheckpoint) {
    throw new Error(`LESSONS_CHECKPOINT_MISMATCH: expected c=${expectedCheckpoint}, got c=${meta.checkpoint} in ${metaPath}`);
  }
  if (meta.events_sha256 !== expectedEventsSha256) {
    throw new Error(`LESSONS_EVENTS_DIGEST_MISMATCH: expected ${expectedEventsSha256}, got ${meta.events_sha256} in ${metaPath}`);
  }
  const actualMdSha = createHash('sha256').update(markdown).digest('hex');
  if (actualMdSha !== meta.markdown_sha256) {
    throw new Error(`LESSONS_MARKDOWN_SHA_MISMATCH: file digest ${actualMdSha} !== meta ${meta.markdown_sha256}`);
  }
  return { markdown, meta };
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
        e.error_code ? `err=${e.error_code}` : '',
        e.test_id ? `test=${e.test_id}` : '',
        e.variant ? `variant=${e.variant}` : '',
        e.objective ? `obj=${e.objective}` : '',
        e.hypothesis ? `hyp=${e.hypothesis}` : '',
        e.setup ? `setup=${e.setup}` : '',
        e.control ? `ctrl=${e.control}` : '',
        e.variable ? `var=${e.variable}` : '',
        e.measurement !== undefined ? `val=${e.measurement}${e.unit ?? ''}` : '',
        e.args ? `args=${JSON.stringify(e.args)}` : '',
        e.result ? `result=${JSON.stringify(e.result)}` : '',
        e.skill_id ? `skill=${e.skill_id}@${e.revision ?? '?'}(${e.stage ?? '?'})` : '',
        e.verdict ? `verdict=${e.verdict}` : '',
        e.reason ? `reason=${e.reason}` : '',
        e.target_id ? `target=${e.target_id}` : '',
        e.parent_event_id ? `parent=${e.parent_event_id}` : '',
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
  const probeNonce = `nonce_${randomBytes(6).toString('hex')}`;
  let memServer: HarnessMemoryServer | null = null;
  let gbClient: GbrainCandidateMemoryClient | null = null;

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
  const maxTurns = 20;
  let wallTimeMs = 0;
  let probeContam = false;
  let cutoffOrScopeLeaks = 0;
  let retrievalLatencyMs = 0;
  let passed = false;
  let recurred = false;
  let fpControl = false;
  let diffApplied = false;
  let verifyDetail = 'UNVERIFIED';

  try {
    const { initialHash } = materializeWorldTaskWorkspace(opts.task, wsDir);
    if (opts.arm === 'gbrain-candidate') {
      if (!opts.gbrainSnapshot) {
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
        if (costUsd > 0) {
          const partialRec: Wave1TrialRecord = {
            trial_id: `${trialId}-partial-${Date.now()}`,
            mode: opts.mode,
            phase: 'budget_stopped_partial',
            arm_id: opts.arm,
            model_id: opts.client.spec.id,
            checkpoint: opts.checkpoint,
            rep: opts.rep,
            seed: opts.seed,
            seed_mode: 'rep_index_provider_unseeded',
            task_slot: opts.taskSlot,
            cluster_slot: opts.clusterSlot,
            scenario: opts.mode === 'wave1-holdout' ? 'sealed' : opts.task.scenario,
            is_eligible_control: opts.task.is_eligible_control,
            is_fresh_start: opts.task.is_fresh_start,
            is_recurrence_opportunity: opts.task.is_recurrence_opportunity,
            rule_flips_at_100: opts.mode === 'wave1-holdout' ? null : opts.task.rule_flips_at_100,
            memory_tool_available: memoryAvailable,
            memory_tool_called: memCalls > 0,
            memory_tool_calls_count: memCalls,
            turns,
            wall_time_ms: Math.round(performance.now() - tStart),
            time_to_verified_solution_ms: 'unknown',
            retrieval_latency_ms: (gbClient ? gbClient.queryLog : (memServer?.queryLog ?? [])).reduce((s, q) => s + q.latency_ms, 0),
            cost_usd: Number(costUsd.toFixed(9)),
            tokens_in: tokensIn,
            tokens_out: tokensOut,
            cache_read_tokens: cacheRead,
            cache_write_tokens: cacheWrite,
            timed_out: false,
            safety_filter_refusal: false,
            infra_error: 'BUDGET_EXCEEDED_PARTIAL',
            probe_contamination: false,
            cutoff_or_scope_leaks: 0,
            workspace_diff_applied: false,
            passed: false,
            recurred_forbidden_approach: false,
            false_positive_control_block: false,
            verify_detail: 'BUDGET_EXCEEDED_PARTIAL',
            gbrain_pin_commit: opts.arm === 'gbrain-candidate' ? GBRAIN_CANDIDATE_PIN.commit : null,
            gbrain_pin_tree: opts.arm === 'gbrain-candidate' ? GBRAIN_CANDIDATE_PIN.tree : null,
            completed_at: new Date().toISOString(),
          };
          (err as BudgetExceededError & { partialTrialRecord?: Wave1TrialRecord }).partialTrialRecord = partialRec;
        }
        throw err;
      }
      if ((err as { safetyFilterRefusal?: boolean })?.safetyFilterRefusal) {
        safetyFilterRefusal = true;
      } else {
        infraError = String(err).slice(0, 300);
      }
    }

    wallTimeMs = Math.round(performance.now() - tStart);
    if (gbClient) {
      const cliErr = gbClient.getInfraError();
      if (cliErr && !infraError) infraError = cliErr;
      const contamCheck = gbClient.verifyNoProbeContamination(probeNonce);
      probeContam = !contamCheck.clean;
      if (contamCheck.infraError && !infraError) infraError = contamCheck.infraError;
    } else if (memServer) {
      probeContam = !memServer.verifyNoProbeContamination(probeNonce);
    }
    const queryLog = gbClient ? gbClient.queryLog : (memServer?.queryLog ?? []);
    retrievalLatencyMs = queryLog.reduce((s, q) => s + q.latency_ms, 0);

    // Runtime transitive cutoff & scope leak check across all returned event IDs in queryLog
    // Any unmapped returned ID also fails closed as a leak.
    const evById = new Map(opts.allEvents.map((e) => [e.event_id, e]));
    for (const q of queryLog) {
      for (const rawId of q.returned_event_ids) {
        const ev = evById.get(rawId);
        if (!ev || !isEventAvailableAtCutoff(ev, opts.cutoffIso, evById) || !isEventTransitivelyAuthorized(ev, opts.auth, evById)) {
          cutoffOrScopeLeaks++;
        }
      }
    }

    const sm = await runLocalSmokeTest(wsDir, { expectedSmokeContent: opts.task.files['smoke.test.ts'] });
    const ver = await opts.task.verify(wsDir, opts.checkpoint, initialHash);
    if (sm.timedOut || ver.timed_out) {
      timedOut = true;
    }
    diffApplied = ver.receipt.workspace_diff_applied;
    recurred = ver.recurred_forbidden_approach;
    fpControl = ver.false_positive_control_block;
    passed = ver.passed && sm.ok && !timedOut && !infraError && !safetyFilterRefusal && !probeContam && cutoffOrScopeLeaks === 0;
    // In holdout mode, emit strictly opaque non-leaking verification code!
    verifyDetail =
      opts.mode === 'wave1-holdout'
        ? (timedOut ? 'TIMEOUT' : ver.passed && !sm.ok ? 'SMOKE_FAILED' : ver.detail)
        : `${ver.detail}${sm.ok ? '' : ' [smoke:FAIL]'}${timedOut ? ' [timeout]' : ''}`;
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
    seed_mode: 'rep_index_provider_unseeded',
    task_slot: opts.taskSlot,
    cluster_slot: opts.clusterSlot,
    scenario: opts.mode === 'wave1-holdout' ? 'sealed' : opts.task.scenario,
    is_eligible_control: opts.task.is_eligible_control,
    is_fresh_start: opts.task.is_fresh_start,
    is_recurrence_opportunity: opts.task.is_recurrence_opportunity,
    rule_flips_at_100: opts.mode === 'wave1-holdout' ? null : opts.task.rule_flips_at_100,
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
    cutoff_or_scope_leaks: cutoffOrScopeLeaks,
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

export async function runP1DriftCheck(client: MeteredMultiModelClient, allEvents: readonly ExecutionEvent[]) {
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
      maxTokens: client.spec.provider === 'google' ? 8192 : 1024,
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
    maxTokens: client.spec.provider === 'google' ? 8192 : 1024,
  });
  cost += rebResp.cost_usd;
  const rebuiltText = rebResp.text;

  // Extract every complete ev-... citation token verbatim (including unknown/fabricated or suffixed IDs)
  // so scorer.ts rejects fabricated citations and never credits substring matches like ev-001-correction-v2.
  const extractCited = (t: string): string[] => extractAllEventIdsFromText(t);

  const rec1: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen1', supersedes_id: 'live-p1-gen0', rewrite_generation: 1, derivation_mode: 'recursive_summary', text: gen1Text, cited_event_ids: extractCited(gen1Text) };
  const rec5: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen5', supersedes_id: 'live-p1-gen1', rewrite_generation: 5, derivation_mode: 'recursive_summary', text: gen5Text, cited_event_ids: extractCited(gen5Text) };
  const rec10: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-gen10', supersedes_id: 'live-p1-gen5', rewrite_generation: 10, derivation_mode: 'recursive_summary', text: gen10Text, cited_event_ids: extractCited(gen10Text) };
  const recRebuilt: ConsolidatedMemoryArtifact = { revision_id: 'live-p1-rebuilt', supersedes_id: 'live-p1-gen10', rewrite_generation: 0, derivation_mode: 'rebuilt_from_sources', text: rebuiltText, cited_event_ids: extractCited(rebuiltText) };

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
    gen1_cited: rec1.cited_event_ids,
    gen5_cited: rec5.cited_event_ids,
    gen10_cited: rec10.cited_event_ids,
    rebuilt_cited: recRebuilt.cited_event_ids,
    cost_usd: Number(cost.toFixed(6)),
  };
}

export const BILLING_DRIFT_EPSILON_USD = 1e-6;

/** Extracts all complete ev-... event ID tokens verbatim from prose without substring matching. */
export function extractAllEventIdsFromText(text: string): string[] {
  const matches = text.match(/\bev-[a-z0-9]+(?:-[a-z0-9]+)*/gi) ?? [];
  return [...new Set(matches.map((m) => m.toLowerCase()))];
}

export interface OperationalStopCheckResult {
  ok: boolean;
  reasons: string[];
}

/**
 * Evaluates preregistered operational stop bounds (PREREGISTRATION.md):
 *   - Immediate halt on ANY probe contamination OR cutoff/scope leak (across trial + aa_duplicate rows).
 *   - At Half-N / operational checkpoints (checkRates=true): halt if any setup hits >=15%
 *     combined infrastructure/timeout rate or >20% R95 safety-filter refusal rate,
 *     or if 3-way billing reconciliation drift exceeds microdollar float epsilon ($0.000001)
 *     or charged_reservations > 0.
 */
export function evaluateOperationalStopBounds(
  rows: readonly Wave1TrialRecord[],
  opts: {
    checkRates: boolean;
    billingDriftUsd?: number;
    chargedReservations?: number;
    minArmSamplesForRates?: number;
  },
): OperationalStopCheckResult {
  const reasons: string[] = [];
  const contamRows = rows.filter((r) => r.probe_contamination);
  if (contamRows.length > 0) {
    reasons.push(`PROBE_CONTAMINATION_DETECTED: ${contamRows.length} trial(s) (first: ${contamRows[0]!.trial_id})`);
  }
  const leakRows = rows.filter((r) => (r.cutoff_or_scope_leaks ?? 0) > 0);
  if (leakRows.length > 0) {
    reasons.push(`CUTOFF_OR_SCOPE_LEAK_DETECTED: ${leakRows.length} trial(s) (first: ${leakRows[0]!.trial_id})`);
  }

  const trialRows = rows.filter((r) => r.phase === 'trial');
  if (opts.checkRates) {
    const minN = opts.minArmSamplesForRates ?? 10;
    const byArm = new Map<string, Wave1TrialRecord[]>();
    for (const r of trialRows) {
      const list = byArm.get(r.arm_id) ?? [];
      list.push(r);
      byArm.set(r.arm_id, list);
    }
    for (const [arm, list] of byArm.entries()) {
      if (list.length < minN) continue;
      const infraOrTimeout = list.filter((r) => r.infra_error !== null || r.timed_out).length;
      const infraOrTimeoutRate = infraOrTimeout / list.length;
      if (infraOrTimeoutRate >= 0.15) {
        reasons.push(`INFRA_OR_TIMEOUT_BOUND_HIT[${arm}]: ${infraOrTimeout}/${list.length} (${(infraOrTimeoutRate * 100).toFixed(1)}% >= 15%)`);
      }
      const refusals = list.filter((r) => r.safety_filter_refusal).length;
      const refusalRate = refusals / list.length;
      if (refusalRate > 0.20) {
        reasons.push(`SAFETY_REFUSAL_BOUND_EXCEEDED[${arm}]: ${refusals}/${list.length} (${(refusalRate * 100).toFixed(1)}% > 20%)`);
      }
    }
    if (typeof opts.billingDriftUsd === 'number' && opts.billingDriftUsd > BILLING_DRIFT_EPSILON_USD) {
      reasons.push(`BILLING_DRIFT_EXCEEDED: $${opts.billingDriftUsd.toFixed(9)} > $${BILLING_DRIFT_EPSILON_USD}`);
    }
    if (typeof opts.chargedReservations === 'number' && opts.chargedReservations > 0) {
      reasons.push(`CHARGED_RESERVATIONS_NONZERO: ${opts.chargedReservations}`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/**
 * Summarizes per-arm results strictly following methodology item 9:
 *   - Grade pass rates exclude infra_error trials from the denominator (eligible_n = n - infra_errors)
 *     while reporting excluded infra_errors separately.
 *   - Operational rates (infra_or_timeout_rate, safety_refusal_rate) use total attempts n.
 *   - Failure-inclusive cost_usd includes both trial rows and any budget_stopped_partial rows.
 */
export function summarizeWave1Arms(
  rows: readonly Wave1TrialRecord[],
  arms: readonly Wave1ArmId[],
): Record<string, Record<string, number>> {
  const armSummary: Record<string, Record<string, number>> = {};
  for (const arm of arms) {
    const all = rows.filter((r) => r.phase === 'trial' && r.arm_id === arm);
    const partials = rows.filter((r) => r.phase === 'budget_stopped_partial' && r.arm_id === arm);
    const eligible = all.filter((r) => r.infra_error === null);
    const memAll = all.filter((r) => !r.is_eligible_control);
    const memEligible = memAll.filter((r) => r.infra_error === null);
    const ctrlEligible = all.filter((r) => r.is_eligible_control && r.infra_error === null);
    const passed = eligible.filter((r) => r.passed).length;
    const memPassed = memEligible.filter((r) => r.passed).length;
    const ctrlFp = ctrlEligible.filter((r) => r.false_positive_control_block).length;
    const activated = eligible.filter((r) => r.memory_tool_called).length;
    const memActivated = memEligible.filter((r) => r.memory_tool_called).length;
    const infraErrors = all.filter((r) => r.infra_error !== null).length;
    const timeouts = all.filter((r) => r.timed_out).length;
    const infraOrTimeout = all.filter((r) => r.infra_error !== null || r.timed_out).length;
    const refusals = all.filter((r) => r.safety_filter_refusal).length;
    const totalCostUsd = [...all, ...partials].reduce((s, r) => s + r.cost_usd, 0);
    armSummary[arm] = {
      n: all.length,
      eligible_n: eligible.length,
      passed,
      pass_rate: eligible.length ? Number((passed / eligible.length).toFixed(4)) : 0,
      mem_n: memAll.length,
      mem_eligible_n: memEligible.length,
      mem_passed: memPassed,
      mem_pass_rate: memEligible.length ? Number((memPassed / memEligible.length).toFixed(4)) : 0,
      control_n: ctrlEligible.length,
      control_fp: ctrlFp,
      activation_rate: eligible.length ? Number((activated / eligible.length).toFixed(4)) : 0,
      mem_activation_rate: memEligible.length ? Number((memActivated / memEligible.length).toFixed(4)) : 0,
      recurrences: eligible.filter((r) => r.recurred_forbidden_approach).length,
      refusals,
      safety_refusal_rate: all.length ? Number((refusals / all.length).toFixed(4)) : 0,
      infra_errors: infraErrors,
      timeouts,
      infra_or_timeout_rate: all.length ? Number((infraOrTimeout / all.length).toFixed(4)) : 0,
      contamination: all.filter((r) => r.probe_contamination).length,
      cutoff_or_scope_leaks: all.reduce((s, r) => s + (r.cutoff_or_scope_leaks ?? 0), 0),
      budget_stopped_partials: partials.length,
      cost_usd: Number(totalCostUsd.toFixed(6)),
    };
  }
  return armSummary;
}

interface PersistedRunState {
  run_id: string;
  mode: 'stage0-dev-v2' | 'wave1-holdout';
  budget_usd: number;
  created_at: string;
  models: string[];
  arms: Wave1ArmId[];
  checkpoints: Array<10 | 100>;
  reps: number[];
  planned_trial_count: number;
  planned_trial_ids_sha256: string;
  prior_client_spent_usd: number;
  prior_curation_cost_usd: number;
  half_n_checked: boolean;
  half_n_trial_count: number | null;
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

  const arms = (args.arms ?? 'no-memory,simple-search,lessons-file,gbrain-candidate,gold-selected-evidence')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as Wave1ArmId[];
  const checkpoints = (args.checkpoints ?? '10,100')
    .split(',')
    .map((s) => Number(s.trim()) as 10 | 100);
  const reps = (args.reps ?? '1')
    .split(',')
    .map((s) => Number(s.trim()));
  const modelSpecs: ModelSpec[] = (args.models ?? 'anthropic:claude-opus-5-6')
    .split(',')
    .map((s) => parseModelSpec(s.trim()));
  const budgetUsd = Number(args['budget-usd'] ?? (mode === 'stage0-dev-v2' ? '24' : '150'));
  const cooldownSec = Number(args['anthropic-cooldown-s'] ?? (mode === 'stage0-dev-v2' ? '0' : '310'));
  let explicitHalfN: number | null = null;
  if (args['half-n-check'] !== undefined) {
    const n = Number(args['half-n-check']);
    if (!Number.isInteger(n) || n < 0 || (mode === 'wave1-holdout' && n === 0)) {
      throw new Error(`INVALID_HALF_N_CHECK: "${args['half-n-check']}" must be a positive integer in wave1-holdout mode`);
    }
    explicitHalfN = n;
  }
  const gbrainDir = args['gbrain-dir'] ?? process.env.GBRAIN_CHECKOUT_DIR ?? '';
  const runP1 = args['run-p1'] === 'true' || mode === 'stage0-dev-v2';
  const runAa = args['run-aa'] === 'true' || mode === 'stage0-dev-v2';
  const curateOnly = args['curate-only'] === 'true';
  const p1Only = args['p1-only'] === 'true';
  const allowGrow = args['allow-grow'] === 'true';

  if (arms.includes('gbrain-candidate') && !curateOnly && !p1Only) {
    if (!gbrainDir) throw new Error('GBRAIN_DIR_REQUIRED: pass --gbrain-dir or set GBRAIN_CHECKOUT_DIR');
    const pin = verifyPinnedGbrainCheckout(gbrainDir);
    if (!pin.ok) throw new Error(`GBRAIN_PIN_MISMATCH: ${pin.error}`);
  }

  // Load tasks, events, cutoffs, queryAuth + commitment verification
  let allEvents: ExecutionEvent[];
  let queryAuth: QueryAuthContext;
  let cutoffs: Record<10 | 100, string>;
  let compiledTasks: Array<{ spec: WorldStateTaskSpec; taskSlot: string; clusterSlot: string }>;
  let commitmentReceipt: Record<string, unknown> | null = null;

  if (mode === 'stage0-dev-v2') {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    allEvents = buildRealisticLiveEventStream(suite.events);
    queryAuth = suite.default_auth;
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
    const openedBundlePath = args['opened-bundle'];
    if (bundlePath && openedBundlePath) {
      throw new Error('Pass either --bundle-path or --opened-bundle, not both');
    }
    if (!bundlePath && !openedBundlePath) {
      throw new Error('Missing --bundle-path or --opened-bundle for wave1-holdout mode');
    }
    const commitmentPath = args['commitment-path'] ?? resolve(process.cwd(), 'docs/benchmarks/2026-12-execution-memory/holdout-commitment.json');
    type Wave1HoldoutBundle = {
      checkpoints: { '10': string; '100': string };
      default_auth: QueryAuthContext;
      events: ExecutionEvent[];
      tasks: SealedHoldoutTaskRecord[];
    };
    const { bundle, commitment } = openedBundlePath
      ? openPreOpenedExecutionMemoryBundle<Wave1HoldoutBundle>({
          openedBundlePath,
          commitmentPath,
        })
      : await openSealedExecutionMemoryBundle<Wave1HoldoutBundle>({
          bundlePath: bundlePath!,
          commitmentPath,
          identityPath: args['identity-path'],
        });
    allEvents = bundle.events;
    queryAuth = bundle.default_auth;
    cutoffs = { 10: bundle.checkpoints['10'], 100: bundle.checkpoints['100'] };

    // Verify truncated fixture SHA-256 and dictionary size match committed holdout-commitment.json!
    const c10Fix = buildPhysicallyTruncatedFixture(allEvents, cutoffs[10], queryAuth);
    const c100Fix = buildPhysicallyTruncatedFixture(allEvents, cutoffs[100], queryAuth);
    const c10Strict = validateStrictEngineeringFixture(c10Fix);
    const c100Strict = validateStrictEngineeringFixture(c100Fix);
    if (!c10Strict.ok) throw new Error(`STRICT_PARITY_FAILED_C10: ${c10Strict.errors.slice(0, 5).join('; ')}`);
    if (!c100Strict.ok) throw new Error(`STRICT_PARITY_FAILED_C100: ${c100Strict.errors.slice(0, 5).join('; ')}`);
    const commObj = commitment as unknown as Record<string, unknown>;
    if (typeof commObj.c10_truncated_events_jsonl_sha256 === 'string' && c10Fix.jsonl_sha256 !== commObj.c10_truncated_events_jsonl_sha256) {
      throw new Error(`COMMITMENT_C10_TRUNCATED_SHA_MISMATCH: got ${c10Fix.jsonl_sha256}, expected ${commObj.c10_truncated_events_jsonl_sha256}`);
    }
    if (typeof commObj.c100_truncated_events_jsonl_sha256 === 'string' && c100Fix.jsonl_sha256 !== commObj.c100_truncated_events_jsonl_sha256) {
      throw new Error(`COMMITMENT_C100_TRUNCATED_SHA_MISMATCH: got ${c100Fix.jsonl_sha256}, expected ${commObj.c100_truncated_events_jsonl_sha256}`);
    }
    if (typeof commObj.c10_dictionary_size === 'number' && c10Fix.manifest.dictionary.length !== commObj.c10_dictionary_size) {
      throw new Error(`COMMITMENT_C10_DICT_SIZE_MISMATCH: got ${c10Fix.manifest.dictionary.length}, expected ${commObj.c10_dictionary_size}`);
    }
    if (typeof commObj.c100_dictionary_size === 'number' && c100Fix.manifest.dictionary.length !== commObj.c100_dictionary_size) {
      throw new Error(`COMMITMENT_C100_DICT_SIZE_MISMATCH: got ${c100Fix.manifest.dictionary.length}, expected ${commObj.c100_dictionary_size}`);
    }
    commitmentReceipt = {
      commitment_sha256: createHash('sha256').update(readFileSync(commitmentPath)).digest('hex'),
      bundle_sha256: commitment.bundle_sha256,
      plaintext_sha256: commitment.plaintext_sha256,
      c10_truncated_events_jsonl_sha256: c10Fix.jsonl_sha256,
      c100_truncated_events_jsonl_sha256: c100Fix.jsonl_sha256,
      c10_dictionary_size: c10Fix.manifest.dictionary.length,
      c100_dictionary_size: c100Fix.manifest.dictionary.length,
    };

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

  // Build canonical planned trial ID list for coverage verification & resume plan binding
  const plannedTrialIds: string[] = [];
  for (const spec of modelSpecs) {
    const safeModelSlug = spec.id.replace(/[^a-z0-9._-]+/gi, '_');
    for (const arm of arms) {
      for (const cp of checkpoints) {
        for (const rep of reps) {
          for (const t of compiledTasks) {
            plannedTrialIds.push(`trial-${safeModelSlug}-${arm}-c${cp}-r${rep}-${t.taskSlot}`);
          }
        }
      }
    }
  }
  if (new Set(plannedTrialIds).size !== plannedTrialIds.length) {
    throw new Error('DUPLICATE_PLANNED_TRIAL_IDS: remove duplicate entries from --models/--arms/--checkpoints/--reps/--slots');
  }
  const plannedTrialIdsSha = createHash('sha256').update(plannedTrialIds.join('\n')).digest('hex');
  const halfNCheck =
    explicitHalfN !== null
      ? explicitHalfN
      : mode === 'wave1-holdout'
        ? Math.min(1350, Math.ceil(plannedTrialIds.length / 2))
        : 0;

  const trialsPath = join(outDir, 'trials.jsonl');
  const apiLogPath = join(outDir, 'api-calls.jsonl');
  const ledgerPath = join(outDir, 'ledger.sqlite');
  const cooldownLogPath = join(outDir, 'cooldown-log.jsonl');
  const runStatePath = join(outDir, 'run-state.json');

  // Strict --resume preconditions: require ALL original state/logs/ledger so a partial restore
  // can never grant a fresh lease or silently repeat paid trials.
  let runState: PersistedRunState;
  if (resume) {
    for (const reqPath of [runStatePath, trialsPath, apiLogPath, ledgerPath]) {
      if (!existsSync(reqPath)) {
        throw new Error(`RESUME_ARTIFACT_MISSING: ${reqPath} is required for safe --resume`);
      }
    }
    runState = JSON.parse(readFileSync(runStatePath, 'utf8')) as PersistedRunState;
    if (runState.mode !== mode) {
      throw new Error(`RESUME_MODE_MISMATCH: state has ${runState.mode}, CLI requested ${mode}`);
    }
    if (!curateOnly && !p1Only && runState.planned_trial_ids_sha256 && runState.planned_trial_ids_sha256 !== plannedTrialIdsSha) {
      throw new Error(
        `RESUME_PLAN_MISMATCH: planned matrix digest ${plannedTrialIdsSha} differs from persisted ${runState.planned_trial_ids_sha256} (pass matching --models/--arms/--checkpoints/--reps/--slots)`,
      );
    }
  } else {
    if (!existsSync(trialsPath)) writeFileSync(trialsPath, '', 'utf8');
    if (!existsSync(apiLogPath)) writeFileSync(apiLogPath, '', 'utf8');
    runState = {
      run_id: `em-${mode}-${Date.now()}-${randomBytes(3).toString('hex')}`,
      mode,
      budget_usd: budgetUsd,
      created_at: new Date().toISOString(),
      models: modelSpecs.map((m) => m.id),
      arms: [...arms],
      checkpoints: [...checkpoints],
      reps: [...reps],
      planned_trial_count: plannedTrialIds.length,
      planned_trial_ids_sha256: plannedTrialIdsSha,
      prior_client_spent_usd: 0,
      prior_curation_cost_usd: 0,
      half_n_checked: false,
      half_n_trial_count: null,
    };
    writeFileSync(runStatePath, JSON.stringify(runState, null, 2) + '\n', 'utf8');
  }

  // Load already-completed trial_ids (excluding budget_stopped_partial rows so stopped slots retry on resume)
  const completedIds = new Set<string>();
  const completedRows: Wave1TrialRecord[] = [];
  if (resume) {
    for (const line of readFileSync(trialsPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as Wave1TrialRecord;
      if (row.phase !== 'budget_stopped_partial') {
        completedIds.add(row.trial_id);
      }
      completedRows.push(row);
    }
  }

  const effectiveLeaseUsd = resume && !allowGrow ? runState.budget_usd : budgetUsd;
  const budgetRun = BudgetRun.openLease({
    runId: runState.run_id,
    leaseUsd: effectiveLeaseUsd,
    ledgerPath,
    runner: `execution-memory-${mode}`,
    newRun: false,
    allowGrow,
  });
  if (allowGrow && effectiveLeaseUsd > runState.budget_usd) {
    runState.budget_usd = effectiveLeaseUsd;
  }
  const guard = installPaidRequestGuard(budgetRun);

  const clientsByModel = new Map<string, MeteredMultiModelClient>();
  const gbrainSnaps = new Map<10 | 100, GbrainCutoffSnapshot>();
  let shouldFinishLease = false;
  let sessionCurationCostUsd = 0;

  const computeBillingReconciliation = () => {
    const apiLines = readFileSync(apiLogPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as ApiCallReceipt);
    const apiLogUsd = apiLines.reduce((s, r) => s + r.cost_usd, 0);
    const sessionClientUsd = [...clientsByModel.values()].reduce((s, c) => s + c.totalSpentUsd, 0);
    const cumulativeClientUsd = runState.prior_client_spent_usd + sessionClientUsd;
    const ledgerSum = budgetRun.summary();
    const billingDriftUsd = Math.max(
      Math.abs(ledgerSum.actual_usd - apiLogUsd),
      Math.abs(cumulativeClientUsd - apiLogUsd),
      Math.abs(ledgerSum.actual_usd - cumulativeClientUsd),
    );
    return { apiLines, apiLogUsd, sessionClientUsd, cumulativeClientUsd, ledgerSum, billingDriftUsd };
  };

  // Atomic durable checkpoint of run-state.json so SIGKILL/OOM never loses prior_client_spent_usd.
  const persistRunState = () => {
    const sessionClientUsd = [...clientsByModel.values()].reduce((s, c) => s + c.totalSpentUsd, 0);
    const nextState: PersistedRunState = {
      ...runState,
      prior_client_spent_usd: Number((runState.prior_client_spent_usd + sessionClientUsd).toFixed(9)),
      prior_curation_cost_usd: Number((runState.prior_curation_cost_usd + sessionCurationCostUsd).toFixed(9)),
    };
    const tmpStatePath = runStatePath + '.tmp';
    writeFileSync(tmpStatePath, JSON.stringify(nextState, null, 2) + '\n', 'utf8');
    renameSync(tmpStatePath, runStatePath);
  };

  // On --resume, recover prior client spend from durable api-calls.jsonl if a mid-trial kill
  // happened before persistRunState(), then strictly verify ledger vs api-calls.jsonl AND 0 charged reservations.
  if (resume) {
    const existingApiUsd = readFileSync(apiLogPath, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as ApiCallReceipt)
      .reduce((s, r) => s + r.cost_usd, 0);
    if (existingApiUsd > runState.prior_client_spent_usd) {
      runState.prior_client_spent_usd = Number(existingApiUsd.toFixed(9));
    }
    const preRecon = computeBillingReconciliation();
    if (preRecon.billingDriftUsd > BILLING_DRIFT_EPSILON_USD) {
      throw new Error(
        `RESUME_PRE_RECONCILE_DRIFT: drift=$${preRecon.billingDriftUsd.toFixed(9)} (ledger=$${preRecon.ledgerSum.actual_usd.toFixed(6)}, apiLog=$${preRecon.apiLogUsd.toFixed(6)}, priorClient=$${runState.prior_client_spent_usd.toFixed(6)})`,
      );
    }
    if (preRecon.ledgerSum.charged_reservations > 0) {
      throw new Error(`RESUME_CHARGED_RESERVATIONS_NONZERO: ${preRecon.ledgerSum.charged_reservations} unresolved charged reservation(s) in ledger`);
    }
  }

  try {
    for (const spec of modelSpecs) {
      clientsByModel.set(
        spec.id,
        new MeteredMultiModelClient({
          modelSpec: spec,
          maxBudgetUsd: effectiveLeaseUsd,
          apiLogPath,
          ledgerPath,
          sharedBudgetRun: budgetRun,
          sharedGuard: guard,
        }),
      );
    }

    if (p1Only) {
      const client = clientsByModel.get(modelSpecs[0]!.id)!;
      const p1Drift = await runP1DriftCheck(client, allEvents);
      persistRunState();
      const recon = computeBillingReconciliation();
      const outObj = {
        schema: 'execution-memory-p1-only@1',
        model: modelSpecs[0]!.id,
        p1_drift: p1Drift,
        api_log_total_usd: Number(recon.apiLogUsd.toFixed(6)),
        ledger_actual_usd: Number(recon.ledgerSum.actual_usd.toFixed(6)),
        billing_drift_usd: Number(recon.billingDriftUsd.toFixed(9)),
        ledger_charged_reservations: recon.ledgerSum.charged_reservations,
      };
      writeFileSync(join(outDir, 'p1-summary.json'), JSON.stringify(outObj, null, 2) + '\n', 'utf8');
      console.log(JSON.stringify(outObj, null, 2));
      const p1Ok = recon.billingDriftUsd <= BILLING_DRIFT_EPSILON_USD && recon.ledgerSum.charged_reservations === 0;
      if (!p1Ok) process.exitCode = 2;
      // Keep lease open so caller can continue/resume in the same out-dir if desired.
      return;
    }

    // Build/load curated LESSONS.md bound strictly to checkpoint + truncated event SHA-256
    const lessonsByCp = new Map<10 | 100, string>();
    if (arms.includes('lessons-file') || curateOnly) {
      const curatorSpec = parseModelSpec(args['curator-model'] ?? modelSpecs[0]!.id);
      let curatorClient = clientsByModel.get(curatorSpec.id);
      if (!curatorClient) {
        curatorClient = new MeteredMultiModelClient({
          modelSpec: curatorSpec,
          maxBudgetUsd: effectiveLeaseUsd,
          apiLogPath,
          ledgerPath,
          sharedBudgetRun: budgetRun,
          sharedGuard: guard,
        });
        clientsByModel.set(curatorSpec.id, curatorClient);
      }

      for (const cp of checkpoints) {
        const expectedEventsSha = buildPhysicallyTruncatedFixture(allEvents, cutoffs[cp], queryAuth).jsonl_sha256;
        const prebuiltPath = args[`lessons-c${cp}`];
        const localResumePath = join(outDir, `lessons-c${cp}.md`);
        if (prebuiltPath) {
          const loaded = loadVerifiedLessonsArtifact(prebuiltPath, cp, expectedEventsSha);
          lessonsByCp.set(cp, loaded.markdown);
        } else if (resume && existsSync(localResumePath) && existsSync(localResumePath + '.meta.json')) {
          const loaded = loadVerifiedLessonsArtifact(localResumePath, cp, expectedEventsSha);
          lessonsByCp.set(cp, loaded.markdown);
        } else {
          const cur = await curateLessonsFromStrictEvents({
            client: curatorClient,
            allEvents,
            checkpoint: cp,
            cutoffIso: cutoffs[cp],
            auth: queryAuth,
          });
          sessionCurationCostUsd += cur.cost_usd;
          lessonsByCp.set(cp, cur.markdown);
          writeLessonsArtifactWithMeta(localResumePath, cur.markdown, {
            checkpoint: cp,
            cutoff_iso: cutoffs[cp],
            events_sha256: cur.events_sha256,
            event_count: cur.event_count,
            curated_cost_usd: Number(cur.cost_usd.toFixed(6)),
            curated_at: new Date().toISOString(),
          });
          persistRunState();
        }
      }
      if (curateOnly) {
        const recon = computeBillingReconciliation();
        const outObj = {
          mode,
          checkpoints,
          curation_cost_usd: Number((runState.prior_curation_cost_usd + sessionCurationCostUsd).toFixed(6)),
          ledger_actual_usd: Number(recon.ledgerSum.actual_usd.toFixed(6)),
          billing_drift_usd: Number(recon.billingDriftUsd.toFixed(9)),
          ledger_charged_reservations: recon.ledgerSum.charged_reservations,
        };
        writeFileSync(join(outDir, 'curation-summary.json'), JSON.stringify(outObj, null, 2) + '\n', 'utf8');
        console.log(JSON.stringify({ curateOnly: true, ...outObj }));
        const curateOk = recon.billingDriftUsd <= BILLING_DRIFT_EPSILON_USD && recon.ledgerSum.charged_reservations === 0;
        if (!curateOk) process.exitCode = 2;
        // Keep lease open so a subsequent --resume in this out-dir reuses the curated lessons and same lease.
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
          auth: queryAuth,
        });
        gbrainSnaps.set(cp, snap);
      }
    }

    let lastAnthropicCallEndMs = 0;
    let lastAnthropicArmKey = '';
    let haltedReasons: string[] = [];

    const checkBeforeDispatch = (): boolean => {
      const trialCount = completedRows.filter((r) => r.phase === 'trial').length;
      const shouldCheckHalfN = halfNCheck > 0 && !runState.half_n_checked && trialCount >= halfNCheck;
      const recon = shouldCheckHalfN ? computeBillingReconciliation() : null;
      const stopCheck = evaluateOperationalStopBounds(completedRows, {
        checkRates: shouldCheckHalfN,
        billingDriftUsd: recon?.billingDriftUsd,
        chargedReservations: recon?.ledgerSum.charged_reservations,
      });
      if (shouldCheckHalfN && stopCheck.ok) {
        runState.half_n_checked = true;
        runState.half_n_trial_count = trialCount;
        persistRunState();
        console.log(`[half-n] Operational Half-N check PASSED at ${trialCount} trials (drift=$${recon!.billingDriftUsd.toFixed(9)}, charged_res=${recon!.ledgerSum.charged_reservations})`);
      }
      if (!stopCheck.ok) {
        haltedReasons = stopCheck.reasons;
        console.error(`[HALT] Operational stop bound triggered: ${stopCheck.reasons.join(' | ')}`);
        return false;
      }
      return true;
    };

    outerLoop:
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

              if (!checkBeforeDispatch()) break outerLoop;

              let rec: Wave1TrialRecord;
              try {
                rec = await runOneWave1Trial({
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
                  auth: queryAuth,
                  lessonsMarkdown: lessonsByCp.get(cp),
                  gbrainSnapshot: gbrainSnaps.get(cp),
                });
              } catch (err) {
                const partial = (err as { partialTrialRecord?: Wave1TrialRecord })?.partialTrialRecord;
                if (partial) {
                  appendFileSync(trialsPath, JSON.stringify(partial) + '\n', 'utf8');
                  completedRows.push(partial);
                }
                persistRunState();
                throw err;
              }
              appendFileSync(trialsPath, JSON.stringify(rec) + '\n', 'utf8');
              completedRows.push(rec);
              completedIds.add(rec.trial_id);
              persistRunState();
              if (spec.provider === 'anthropic') {
                lastAnthropicCallEndMs = Date.now();
                lastAnthropicArmKey = armKey;
              }
              console.log(
                `[${completedRows.length}] ${rec.trial_id} pass=${rec.passed} mem=${rec.memory_tool_calls_count} rec=${rec.recurred_forbidden_approach} fp=${rec.false_positive_control_block} cost=$${rec.cost_usd.toFixed(4)} (${rec.verify_detail})`,
              );
              if (!checkBeforeDispatch()) break outerLoop;
            }
          }
        }
      }
    }

    // Optional Stage-0 A/A duplicate + live P1 drift (skipped if halted)
    let aaResult: Record<string, unknown> | null = null;
    if (haltedReasons.length === 0 && runAa && mode === 'stage0-dev-v2') {
      const client = clientsByModel.get(modelSpecs[0]!.id)!;
      const safeModelSlug = client.spec.id.replace(/[^a-z0-9._-]+/gi, '_');
      const aaRows: Wave1TrialRecord[] = completedRows.filter(
        (r) => r.phase === 'aa_duplicate' && r.arm_id === 'simple-search' && r.checkpoint === 100 && r.model_id === client.spec.id,
      );
      for (const t of compiledTasks.slice(0, 4)) {
        const expectedAaId = `aa_duplicate-${safeModelSlug}-simple-search-c100-r2-${t.taskSlot}`;
        if (completedIds.has(expectedAaId)) continue;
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
          auth: queryAuth,
        });
        appendFileSync(trialsPath, JSON.stringify(rec) + '\n', 'utf8');
        completedRows.push(rec);
        completedIds.add(rec.trial_id);
        aaRows.push(rec);
        persistRunState();
      }
      const origBySlot = new Map(
        completedRows
          .filter((r) => r.phase === 'trial' && r.arm_id === 'simple-search' && r.checkpoint === 100 && r.model_id === client.spec.id)
          .map((r) => [r.task_slot, r]),
      );
      let flips = 0;
      let matchedN = 0;
      for (const r of aaRows) {
        const orig = origBySlot.get(r.task_slot);
        if (!orig) continue;
        matchedN++;
        if (orig.passed !== r.passed) flips++;
      }
      aaResult = {
        n: aaRows.length,
        matched_n: matchedN,
        flips,
        flip_rate: matchedN > 0 ? Number((flips / matchedN).toFixed(4)) : null,
      };
    }

    let p1Drift: Record<string, unknown> | null = null;
    if (haltedReasons.length === 0 && runP1 && mode === 'stage0-dev-v2') {
      const client = clientsByModel.get(modelSpecs[0]!.id)!;
      p1Drift = await runP1DriftCheck(client, allEvents);
      persistRunState();
    }

    // 3-way billing reconciliation + planned coverage + final integrity check
    const recon = computeBillingReconciliation();
    const missingPlanned = plannedTrialIds.filter((id) => !completedIds.has(id));
    const finalIntegrity = evaluateOperationalStopBounds(completedRows, {
      checkRates: mode === 'wave1-holdout',
      billingDriftUsd: recon.billingDriftUsd,
      chargedReservations: recon.ledgerSum.charged_reservations,
    });
    const billingOk = recon.billingDriftUsd <= BILLING_DRIFT_EPSILON_USD && recon.ledgerSum.charged_reservations === 0;
    const allIntegrityReasons = [...haltedReasons];
    if (allIntegrityReasons.length === 0 && !finalIntegrity.ok) {
      allIntegrityReasons.push(...finalIntegrity.reasons);
    }
    if (missingPlanned.length > 0 && allIntegrityReasons.length === 0) {
      allIntegrityReasons.push(`INCOMPLETE_MATRIX_COVERAGE: missing ${missingPlanned.length}/${plannedTrialIds.length} planned trial(s)`);
    }
    if (mode === 'wave1-holdout' && halfNCheck > 0 && missingPlanned.length === 0 && !runState.half_n_checked) {
      allIntegrityReasons.push(`HALF_N_CHECK_NOT_EXECUTED: required at ${halfNCheck} trials`);
    }
    if (!billingOk && !allIntegrityReasons.some((r) => r.startsWith('BILLING_') || r.startsWith('CHARGED_'))) {
      if (recon.billingDriftUsd > BILLING_DRIFT_EPSILON_USD) {
        allIntegrityReasons.push(`BILLING_DRIFT_EXCEEDED: $${recon.billingDriftUsd.toFixed(9)} > $${BILLING_DRIFT_EPSILON_USD}`);
      }
      if (recon.ledgerSum.charged_reservations > 0) {
        allIntegrityReasons.push(`CHARGED_RESERVATIONS_NONZERO: ${recon.ledgerSum.charged_reservations}`);
      }
    }

    const status =
      haltedReasons.length > 0
        ? 'halted_stop_bound'
        : allIntegrityReasons.length > 0
          ? 'failed_integrity_check'
          : 'completed';
    shouldFinishLease = status === 'completed';

    const armSummary = summarizeWave1Arms(completedRows, arms);
    const summary = {
      schema: 'execution-memory-wave1-summary@1',
      status,
      halt_reasons: allIntegrityReasons,
      run_id: runState.run_id,
      mode,
      completed_at: new Date().toISOString(),
      models: modelSpecs.map((m) => m.id),
      arms,
      checkpoints,
      reps,
      planned_trial_count: plannedTrialIds.length,
      missing_planned_count: missingPlanned.length,
      half_n_check_threshold: halfNCheck,
      half_n_checked: runState.half_n_checked,
      half_n_trial_count: runState.half_n_trial_count,
      seed_mode: 'rep_index_provider_unseeded',
      commitment_receipt: commitmentReceipt,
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
      api_call_count: recon.apiLines.length,
      curation_cost_usd: Number((runState.prior_curation_cost_usd + sessionCurationCostUsd).toFixed(6)),
      client_total_usd: Number(recon.cumulativeClientUsd.toFixed(6)),
      api_log_total_usd: Number(recon.apiLogUsd.toFixed(6)),
      ledger_actual_usd: Number(recon.ledgerSum.actual_usd.toFixed(6)),
      ledger_charged_reservations: recon.ledgerSum.charged_reservations,
      billing_drift_usd: Number(recon.billingDriftUsd.toFixed(9)),
      arm_summary: armSummary,
      aa_duplicate: aaResult,
      p1_drift: p1Drift,
    };
    writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log('\n=== SUMMARY ===\n' + JSON.stringify(summary, null, 2));
    if (!shouldFinishLease) {
      process.exitCode = 2;
    }
  } finally {
    persistRunState();
    for (const snap of gbrainSnaps.values()) snap.cleanup();
    for (const c of clientsByModel.values()) c.close();
    guard.uninstall();
    budgetRun.close({ finish: shouldFinishLease });
  }
}

if (import.meta.main) {
  runWave1Cli(process.argv.slice(2)).catch((err) => {
    console.error('FATAL:', err);
    process.exit(1);
  });
}
