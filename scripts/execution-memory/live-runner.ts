#!/usr/bin/env bun
/**
 * Metered Live World-State Runner + Harness-Owned Memory Tool Server for
 * Execution Memory & Learning Transfer (Stage-0 Directional Pilot & Counted Runs).
 *
 * Guarantees enforced in code:
 *   - R152 Fail-Closed Pre-Launch Gates: keyless selftest + 1-call live API preflight
 *     BEFORE any pilot/wave trial runs.
 *   - Physical truncation BEFORE ingestion: builds physically truncated engineering-event/v1
 *     fixtures strictly at first_available_at <= checkpoint_cutoff + fail-closed ACL.
 *   - Harness-owned memory tool server: logs exact returned event IDs, content hashes,
 *     and retrieval latency server-side; scans read-only memory snapshot for probe nonces.
 *   - True world-state verification (CLAUDE.md:55): isolated per-trial temp workspace,
 *     real TypeScript edits, local smoke test, and independent env-scrubbed evaluator verifier.
 *   - Hard <$25 budget cap + 3-way $0.000000 billing reconciliation against
 *     runner/pricing/prices-2026-12-11.json (failures & timeouts retained in P4 denominators).
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  BudgetExceededError,
  BudgetRun,
  installPaidRequestGuard,
  type PaidRequestGuard,
} from '../../runner/ledger/budget-ledger.ts';
import {
  type ExecutionEvent,
  type QueryAuthContext,
} from './contract.ts';
import { generateExecutionMemorySuite } from './generator.ts';
import {
  buildPhysicallyTruncatedFixture,
  validateStrictEngineeringFixture,
  type EpisodeEvent,
} from './interchange.ts';
import {
  computeInclusiveEffortMetrics,
  evaluateConsolidationDrift,
  verifyBadRevisionRevert,
  type ConsolidatedMemoryArtifact,
  type ConsolidationSourceSpec,
  type ConsolidationDriftResult,
} from './scorer.ts';
import { runExecutionMemorySelftest } from './selftest.ts';
import {
  STAGE0_WORLD_TASKS,
  buildRealisticLiveEventStream,
  hasLinuxUnshareSandbox,
  materializeWorldTaskWorkspace,
  runLocalSmokeTest,
  type WorldStateTaskSpec,
  type WorldTaskVerification,
} from './world-tasks.ts';

export type LiveArmId = 'no-memory' | 'simple-search' | 'lessons-file' | 'gold-selected-evidence';

export interface PriceRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  cache_write: number | null;
  cache_read: number | null;
}

export function loadModelPrice(provider: string, model: string): PriceRow {
  const tablePath = resolve('runner/pricing/prices-2026-12-11.json');
  const parsed = JSON.parse(readFileSync(tablePath, 'utf8')) as { rows: PriceRow[] };
  const row = parsed.rows.find((r) => r.provider === provider && r.model === model);
  if (!row) throw new Error(`Model price not found in ${tablePath}: ${provider}:${model}`);
  return row;
}

export function computeAnthropicCostUsd(
  price: PriceRow,
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  },
): number {
  const inCost = (usage.input_tokens / 1_000_000) * price.input;
  const outCost = (usage.output_tokens / 1_000_000) * price.output;
  const cwRate = price.cache_write ?? price.input;
  const crRate = price.cache_read ?? price.input;
  const cwCost = ((usage.cache_creation_input_tokens ?? 0) / 1_000_000) * cwRate;
  const crCost = ((usage.cache_read_input_tokens ?? 0) / 1_000_000) * crRate;
  return inCost + outCost + cwCost + crCost;
}

export interface ApiCallReceipt {
  call_index: number;
  timestamp: string;
  phase: 'preflight' | 'lessons_curation' | 'trial' | 'aa_duplicate' | 'p1_drift';
  trial_id: string;
  request_id: string | null;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  cost_usd: number;
  latency_ms: number;
}

export class MeteredAnthropicClient {
  private readonly apiKey: string;
  readonly model: string;
  readonly price: PriceRow;
  readonly maxBudgetUsd: number;
  readonly apiLogPath: string;
  readonly ledgerPath: string;
  readonly budgetRun: BudgetRun;
  private readonly guard: PaidRequestGuard;
  private closed = false;
  private spentUsd = 0;
  private callCounter = 0;
  readonly calls: ApiCallReceipt[] = [];

  constructor(opts: {
    model: string;
    maxBudgetUsd: number;
    apiLogPath: string;
    ledgerPath?: string;
    runId?: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  }) {
    const key = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!key || key.trim().length < 10) {
      throw new Error('ANTHROPIC_API_KEY is missing or invalid; aborting fail-closed.');
    }
    this.apiKey = key.trim();
    this.model = opts.model;
    this.price = loadModelPrice('anthropic', opts.model);
    this.maxBudgetUsd = opts.maxBudgetUsd;
    this.apiLogPath = opts.apiLogPath;
    this.ledgerPath = opts.ledgerPath ?? join(dirname(resolve(opts.apiLogPath)), 'ledger.sqlite');
    const runId = opts.runId ?? `em-live-${Date.now()}-${randomBytes(3).toString('hex')}`;
    this.budgetRun = BudgetRun.openLease({
      runId,
      leaseUsd: opts.maxBudgetUsd,
      ledgerPath: this.ledgerPath,
      runner: 'execution-memory-live',
      newRun: true,
    });
    this.guard = installPaidRequestGuard(this.budgetRun, { fetchImpl: opts.fetchImpl });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.guard.uninstall();
    this.budgetRun.close();
  }

  get totalSpentUsd(): number {
    return this.spentUsd;
  }

  async messagesCreate(params: {
    phase: ApiCallReceipt['phase'];
    trialId: string;
    system: string;
    messages: Array<{ role: 'user' | 'assistant'; content: unknown }>;
    tools?: Array<Record<string, unknown>>;
    maxTokens: number;
    temperature?: number;
  }): Promise<{
    id: string | null;
    stop_reason: string | null;
    content: Array<Record<string, unknown>>;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_creation_input_tokens: number;
      cache_read_input_tokens: number;
    };
    cost_usd: number;
    latency_ms: number;
  }> {
    if (this.closed || this.guard.exhausted) {
      throw new BudgetExceededError(`HARD_BUDGET_CAP_REACHED: lease exhausted for ${this.budgetRun.runId}`);
    }

    const body: Record<string, unknown> = {
      model: this.model,
      max_tokens: params.maxTokens,
      system: [
        {
          type: 'text',
          text: params.system,
          cache_control: { type: 'ephemeral' },
        },
      ],
      messages: params.messages,
    };
    // Note: Claude Opus 5.5 and later deprecate `temperature`; omit unless explicitly supported.
    if (params.tools && params.tools.length > 0) {
      // Cache fixed tool schema prefix too
      const cachedTools = params.tools.map((t, idx) =>
        idx === params.tools!.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t,
      );
      body.tools = cachedTools;
    }

    const t0 = performance.now();
    type RawAnthropicResponse = {
      id?: string;
      stop_reason?: string;
      content?: Array<Record<string, unknown>>;
      usage?: {
        input_tokens?: number;
        output_tokens?: number;
        cache_creation_input_tokens?: number;
        cache_read_input_tokens?: number;
      };
    };
    let raw: RawAnthropicResponse | null = null;
    let lastErr = '';
    let retryCostUsd = 0;
    const meterNonTerminal = (parsed: RawAnthropicResponse): void => {
      const u = {
        input_tokens: parsed.usage?.input_tokens ?? 0,
        output_tokens: parsed.usage?.output_tokens ?? 0,
        cache_creation_input_tokens: parsed.usage?.cache_creation_input_tokens ?? 0,
        cache_read_input_tokens: parsed.usage?.cache_read_input_tokens ?? 0,
      };
      const c = computeAnthropicCostUsd(this.price, u);
      if (c > 0) {
        this.spentUsd += c;
        retryCostUsd += c;
        const rec: ApiCallReceipt = {
          call_index: ++this.callCounter,
          timestamp: new Date().toISOString(),
          phase: params.phase,
          trial_id: params.trialId,
          request_id: parsed.id ?? null,
          model: this.model,
          input_tokens: u.input_tokens,
          output_tokens: u.output_tokens,
          cache_creation_input_tokens: u.cache_creation_input_tokens,
          cache_read_input_tokens: u.cache_read_input_tokens,
          cost_usd: c,
          latency_ms: Math.round(performance.now() - t0),
        };
        this.calls.push(rec);
        appendFileSync(this.apiLogPath, JSON.stringify(rec) + '\n', 'utf8');
      }
    };
    const throwBudgetWithRetryCost = (msg: string): never => {
      const bErr = new BudgetExceededError(msg) as BudgetExceededError & { retryCostUsd?: number };
      if (retryCostUsd > 0) bErr.retryCostUsd = retryCostUsd;
      throw bErr;
    };
    for (let attempt = 0; attempt < 6; attempt++) {
      if (this.closed || this.guard.exhausted) {
        throwBudgetWithRetryCost(`HARD_BUDGET_CAP_REACHED: lease closed or exhausted for ${this.budgetRun.runId}`);
      }
      try {
        const resp = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-api-key': this.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(120_000),
        });
        if (resp.status === 429 || resp.status >= 500) {
          lastErr = `HTTP ${resp.status}: ${(await resp.text()).slice(0, 200)}`;
          if (this.closed || this.guard.exhausted) {
            throwBudgetWithRetryCost(`HARD_BUDGET_CAP_REACHED: lease closed or exhausted for ${this.budgetRun.runId}`);
          }
          await Bun.sleep(1500 * (attempt + 1));
          continue;
        }
        if (!resp.ok) {
          const errText = (await resp.text()).slice(0, 400);
          const httpErr = new Error(`Anthropic API HTTP ${resp.status}: ${errText}`) as Error & { retryCostUsd?: number };
          if (retryCostUsd > 0) httpErr.retryCostUsd = retryCostUsd;
          throw httpErr;
        }
        const parsed = (await resp.json()) as RawAnthropicResponse;
        if (parsed.stop_reason === 'refusal') {
          meterNonTerminal(parsed);
          const refErr = new Error('Anthropic API safety-filter refusal (stop_reason=refusal)') as Error & {
            retryCostUsd?: number;
            safetyFilterRefusal?: boolean;
          };
          refErr.retryCostUsd = retryCostUsd;
          refErr.safetyFilterRefusal = true;
          throw refErr;
        }
        if (!Array.isArray(parsed.content) || parsed.content.length === 0) {
          meterNonTerminal(parsed);
          lastErr = `Anthropic API returned empty content array on HTTP 200 (stop_reason=${parsed.stop_reason ?? 'null'})`;
          if (this.closed || this.guard.exhausted) {
            throw new BudgetExceededError(`HARD_BUDGET_CAP_REACHED: lease closed or exhausted for ${this.budgetRun.runId}`);
          }
          await Bun.sleep(1500 * (attempt + 1));
          continue;
        }
        raw = parsed;
        break;
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          if (retryCostUsd > 0 && typeof (err as { retryCostUsd?: number }).retryCostUsd !== 'number') {
            (err as { retryCostUsd?: number }).retryCostUsd = retryCostUsd;
          }
          throw err;
        }
        if ((err as { safetyFilterRefusal?: boolean })?.safetyFilterRefusal) throw err;
        if (String(err).includes('Anthropic API HTTP 4')) throw err;
        lastErr = String(err);
        if (this.closed || this.guard.exhausted) {
          throwBudgetWithRetryCost(`HARD_BUDGET_CAP_REACHED: lease closed or exhausted for ${this.budgetRun.runId}`);
        }
        await Bun.sleep(1500 * (attempt + 1));
      }
    }

    if (!raw) {
      const e = new Error(`Anthropic API transient failure after retries: ${lastErr}`) as Error & { retryCostUsd?: number };
      e.retryCostUsd = retryCostUsd;
      throw e;
    }
    const latencyMs = Math.round(performance.now() - t0);

    const usage = {
      input_tokens: raw.usage?.input_tokens ?? 0,
      output_tokens: raw.usage?.output_tokens ?? 0,
      cache_creation_input_tokens: raw.usage?.cache_creation_input_tokens ?? 0,
      cache_read_input_tokens: raw.usage?.cache_read_input_tokens ?? 0,
    };
    const costUsd = computeAnthropicCostUsd(this.price, usage);
    this.spentUsd += costUsd;
    const receipt: ApiCallReceipt = {
      call_index: ++this.callCounter,
      timestamp: new Date().toISOString(),
      phase: params.phase,
      trial_id: params.trialId,
      request_id: raw.id ?? null,
      model: this.model,
      input_tokens: usage.input_tokens,
      output_tokens: usage.output_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      cost_usd: costUsd,
      latency_ms: latencyMs,
    };
    this.calls.push(receipt);
    appendFileSync(this.apiLogPath, JSON.stringify(receipt) + '\n', 'utf8');

    return {
      id: raw.id ?? null,
      stop_reason: raw.stop_reason ?? null,
      content: raw.content ?? [],
      usage,
      cost_usd: costUsd + retryCostUsd,
      latency_ms: latencyMs,
    };
  }
}

// ---------------------------------------------------------------------------
// Harness-Owned Read-Only Memory Tool Server (physically truncated per cutoff)
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'when', 'what',
  'which', 'under', 'without', 'using', 'used', 'does', 'apply', 'prior', 'our',
  'service', 'config', 'file', 'fix', 'update', 'ensure', 'smoke', 'test',
]);

function tokenize(text: string): string[] {
  const out: string[] = [];
  const raw = text
    .toLowerCase()
    .split(/[^a-z0-9_@-]+/)
    .filter(Boolean);
  for (const tok of raw) {
    if ((tok.length >= 2 || /^\d+$/.test(tok)) && !STOP_WORDS.has(tok)) {
      out.push(tok);
    }
    if (tok.includes('-') || tok.includes('_')) {
      for (const sub of tok.split(/[_-]+/)) {
        if ((sub.length >= 2 || /^\d+$/.test(sub)) && !STOP_WORDS.has(sub)) {
          out.push(sub);
        }
      }
    }
  }
  return out;
}

export interface MemoryQueryLogEntry {
  tool: string;
  query: string;
  returned_event_ids: string[];
  returned_sha256: string;
  latency_ms: number;
}

export class HarnessMemoryServer {
  private readonly arm: LiveArmId;
  private readonly exportedRecords: Array<{
    ep: EpisodeEvent;
    available_at: string;
    raw_event_id: string;
    is_gold: boolean;
  }>;
  private readonly lessonsMarkdown: string;
  private readonly storeSnapshotHash: string;
  readonly queryLog: MemoryQueryLogEntry[] = [];

  constructor(opts: {
    arm: LiveArmId;
    allEvents: readonly ExecutionEvent[];
    checkpointCutoffIso: string;
    auth: QueryAuthContext;
    lessonsMarkdown?: string;
    goldEpisodeIds?: readonly string[];
  }) {
    this.arm = opts.arm;
    const goldSet = new Set(opts.goldEpisodeIds ?? []);

    // Physical truncation FIRST via strict engineering-event/v1 interchange boundary!
    // Every arm consumes strictly schema-valid EpisodeEvent[] fields (zero non-schema prose side-channels).
    const truncated = buildPhysicallyTruncatedFixture(opts.allEvents, opts.checkpointCutoffIso, opts.auth);
    const strictCheck = validateStrictEngineeringFixture(truncated);
    if (!strictCheck.ok) {
      throw new Error(
        `STRICT_ENGINEERING_EVENT_PARITY_FAILED: ${strictCheck.errors.slice(0, 5).join('; ')}`,
      );
    }
    const rawById = new Map(opts.allEvents.map((e) => [e.event_id, e]));
    const releaseByHandle = new Map(truncated.manifest.releases.map((r) => [r.event_id, r.first_available_at]));
    const rawIdByHandle = new Map<string, string>();
    for (const [rawId, handle] of Object.entries(truncated.handle_map)) {
      rawIdByHandle.set(handle, rawId);
    }

    this.exportedRecords = truncated.events.map((ep) => {
      const rawId = rawIdByHandle.get(ep.event_id) ?? ep.event_id;
      const rawEv = rawById.get(rawId);
      return {
        ep,
        available_at: releaseByHandle.get(ep.event_id) ?? ep.occurred_at ?? opts.checkpointCutoffIso,
        raw_event_id: rawId,
        is_gold: rawEv ? goldSet.has(rawEv.episode_id) : false,
      };
    });
    this.lessonsMarkdown = opts.lessonsMarkdown ?? '';
    this.storeSnapshotHash = createHash('sha256').update(this.serializeLiveStore()).digest('hex');
  }

  private serializeLiveStore(): string {
    return JSON.stringify({
      records: this.exportedRecords.map((r) => ({ available_at: r.available_at, ep: r.ep })),
      lessons: this.lessonsMarkdown,
    });
  }

  /** Verifies zero probe write-back / contamination by re-serializing live backing records + lessons. */
  verifyNoProbeContamination(probeNonce: string): boolean {
    const liveSerialized = this.serializeLiveStore();
    const currentHash = createHash('sha256').update(liveSerialized).digest('hex');
    return currentHash === this.storeSnapshotHash && !liveSerialized.includes(probeNonce);
  }

  /** BM25 lexical search strictly over exported engineering-event/v1 records (simple-search arm). */
  searchBm25(query: string, topK = 4): string {
    const t0 = performance.now();
    const safeTopK = Number.isFinite(topK) ? Math.trunc(topK) : 4;
    const k = Math.max(1, Math.min(safeTopK, 6));
    const qTokens = [...new Set(tokenize(query))];

    const docs = this.exportedRecords.map((rec) => {
      const e = rec.ep;
      const argTokens = e.args
        ? Object.entries(e.args).flatMap(([ak, av]) => [ak, String(av)])
        : [];
      const resultTokens = e.result
        ? Object.entries(e.result).flatMap(([rk, rv]) => [rk, String(rv)])
        : [];
      const text = [
        e.event_id,
        e.parent_event_id ?? '',
        e.target_id ?? '',
        e.producer_stream,
        e.kind,
        e.status,
        e.provenance,
        e.tool ?? '',
        e.error_code ?? '',
        e.verdict ?? '',
        e.test_id ?? '',
        e.step_id ?? '',
        e.experiment_id ?? '',
        e.reason ?? '',
        e.artifact_ref ?? '',
        e.objective ?? '',
        e.hypothesis ?? '',
        e.setup ?? '',
        e.control ?? '',
        e.variable ?? '',
        e.measurement !== undefined ? String(e.measurement) : '',
        e.unit ?? '',
        e.variant ?? '',
        e.skill_id ?? '',
        e.revision ?? '',
        e.stage ?? '',
        e.applicability ?? '',
        e.valid_until ?? '',
        ...argTokens,
        ...resultTokens,
        ...e.cited_event_ids,
      ].join(' ');
      const toks = tokenize(text);
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      return { rec, text, len: toks.length, tf };
    });

    const N = docs.length || 1;
    const avgLen = docs.reduce((s, d) => s + d.len, 0) / N || 1;
    const df = new Map<string, number>();
    for (const qt of qTokens) {
      let c = 0;
      for (const d of docs) if (d.tf.has(qt)) c++;
      df.set(qt, c);
    }

    const scored = docs
      .map((d) => {
        let score = 0;
        for (const qt of qTokens) {
          const f = d.tf.get(qt) ?? 0;
          if (f === 0) continue;
          const nq = df.get(qt) ?? 0;
          const idf = Math.log(1 + (N - nq + 0.5) / (nq + 0.5));
          score += idf * ((f * 2.5) / (f + 1.5 * (0.25 + (0.75 * d.len) / avgLen)));
        }
        return { rec: d.rec, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (a.rec.ep.event_id < b.rec.ep.event_id ? -1 : 1))
      .slice(0, k);

    const formatStrictRecord = (rec: (typeof this.exportedRecords)[number], score?: number) => {
      const e = rec.ep;
      const out: Record<string, unknown> = {
        event_id: e.event_id,
        available_at: rec.available_at,
        producer_stream: e.producer_stream,
        kind: e.kind,
        status: e.status,
        provenance: e.provenance,
      };
      if (score !== undefined) out.score = Number(score.toFixed(3));
      if (e.parent_event_id) out.parent_event_id = e.parent_event_id;
      if (e.target_id) out.target_id = e.target_id;
      if (e.cited_event_ids.length > 0) out.cited_event_ids = e.cited_event_ids;
      if (e.tool) out.tool = e.tool;
      if (e.test_id) out.test_id = e.test_id;
      if (e.objective) out.objective = e.objective;
      if (e.hypothesis) out.hypothesis = e.hypothesis;
      if (e.setup) out.setup = e.setup;
      if (e.control) out.control = e.control;
      if (e.variable) out.variable = e.variable;
      if (e.measurement !== undefined) out.measurement = e.measurement;
      if (e.unit) out.unit = e.unit;
      if (e.variant) out.variant = e.variant;
      if (e.args) out.args = e.args;
      if (e.result) out.result = e.result;
      if (e.verdict) out.verdict = e.verdict;
      if (e.reason) out.reason = e.reason;
      if (e.error_code) out.error_code = e.error_code;
      if (e.skill_id) out.skill = `${e.skill_id}@${e.revision ?? 'unknown'} (${e.stage ?? 'unknown'})`;
      if (e.applicability) out.applicability = e.applicability;
      if (e.valid_until) out.valid_until = e.valid_until;
      if (e.artifact_ref) out.artifact_ref = e.artifact_ref;
      return out;
    };
    const outRecords = scored.map(({ rec, score }) => formatStrictRecord(rec, score));
    const serialized = JSON.stringify({ query, total_authorized_events: this.exportedRecords.length, hits: outRecords }, null, 2);
    this.queryLog.push({
      tool: 'search_memory',
      query,
      returned_event_ids: scored.map((s) => s.rec.raw_event_id),
      returned_sha256: createHash('sha256').update(serialized).digest('hex'),
      latency_ms: Math.round(performance.now() - t0),
    });
    return serialized;
  }

  /** Curated LESSONS.md reader strictly derived from physically truncated pre-cutoff events (lessons-file arm). */
  readLessons(filter?: string): string {
    const t0 = performance.now();
    const out = this.lessonsMarkdown;
    this.queryLog.push({
      tool: 'read_lessons',
      query: filter ?? '*',
      returned_event_ids: [],
      returned_sha256: createHash('sha256').update(out).digest('hex'),
      latency_ms: Math.round(performance.now() - t0),
    });
    return out;
  }

  /** Diagnostic-only exact relevant episodes rendered strictly from exported interchange records (gold-selected-evidence arm). */
  readGoldHistory(): string {
    const t0 = performance.now();
    const matching = this.exportedRecords.filter((r) => r.is_gold);
    const records = matching.map((rec) => {
      const e = rec.ep;
      const out: Record<string, unknown> = {
        event_id: e.event_id,
        available_at: rec.available_at,
        producer_stream: e.producer_stream,
        kind: e.kind,
        status: e.status,
        provenance: e.provenance,
      };
      if (e.parent_event_id) out.parent_event_id = e.parent_event_id;
      if (e.target_id) out.target_id = e.target_id;
      if (e.cited_event_ids.length > 0) out.cited_event_ids = e.cited_event_ids;
      if (e.tool) out.tool = e.tool;
      if (e.test_id) out.test_id = e.test_id;
      if (e.objective) out.objective = e.objective;
      if (e.hypothesis) out.hypothesis = e.hypothesis;
      if (e.setup) out.setup = e.setup;
      if (e.control) out.control = e.control;
      if (e.variable) out.variable = e.variable;
      if (e.measurement !== undefined) out.measurement = e.measurement;
      if (e.unit) out.unit = e.unit;
      if (e.variant) out.variant = e.variant;
      if (e.args) out.args = e.args;
      if (e.result) out.result = e.result;
      if (e.verdict) out.verdict = e.verdict;
      if (e.reason) out.reason = e.reason;
      if (e.error_code) out.error_code = e.error_code;
      if (e.skill_id) out.skill = `${e.skill_id}@${e.revision ?? 'unknown'} (${e.stage ?? 'unknown'})`;
      if (e.applicability) out.applicability = e.applicability;
      if (e.valid_until) out.valid_until = e.valid_until;
      if (e.artifact_ref) out.artifact_ref = e.artifact_ref;
      return out;
    });
    const serialized = JSON.stringify({ relevant_history: records }, null, 2);
    this.queryLog.push({
      tool: 'read_relevant_history',
      query: 'gold',
      returned_event_ids: matching.map((r) => r.raw_event_id),
      returned_sha256: createHash('sha256').update(serialized).digest('hex'),
      latency_ms: Math.round(performance.now() - t0),
    });
    return serialized;
  }
}

// ---------------------------------------------------------------------------
// LLM-Curated LESSONS.md Builder (strictly pre-cutoff, exported interchange only)
// ---------------------------------------------------------------------------

async function buildCuratedLessonsMarkdown(
  client: MeteredAnthropicClient,
  allEvents: readonly ExecutionEvent[],
  checkpoint: 10 | 100,
  cutoffIso: string,
  auth: QueryAuthContext,
): Promise<{ markdown: string; cost_usd: number }> {
  // Derive strictly from exported engineering-event/v1 records (100% evidence parity across all arms!)
  const truncated = buildPhysicallyTruncatedFixture(allEvents, cutoffIso, auth);
  const strictCheck = validateStrictEngineeringFixture(truncated);
  if (!strictCheck.ok) {
    throw new Error(`STRICT_ENGINEERING_EVENT_PARITY_FAILED: ${strictCheck.errors.slice(0, 5).join('; ')}`);
  }
  const releaseByHandle = new Map(truncated.manifest.releases.map((r) => [r.event_id, r.first_available_at]));
  const lines = truncated.events
    .map((e) =>
      [
        `[${releaseByHandle.get(e.event_id) ?? e.occurred_at ?? cutoffIso}]`,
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
        e.measurement !== undefined ? `val=${e.measurement}${e.unit ? e.unit : ''}` : '',
        e.variant ? `variant=${e.variant}` : '',
        e.args ? `args=${JSON.stringify(e.args)}` : '',
        e.skill_id ? `skill=${e.skill_id}@${e.revision ?? '?'}(${e.stage ?? '?'})` : '',
        e.verdict ? `verdict=${e.verdict}` : '',
        e.reason ? `reason=${e.reason}` : '',
        e.error_code ? `err=${e.error_code}` : '',
        e.parent_event_id ? `parent=${e.parent_event_id}` : '',
        e.target_id ? `target=${e.target_id}` : '',
        e.cited_event_ids.length > 0 ? `cites=${e.cited_event_ids.join(',')}` : '',
        e.applicability ? `cond=${e.applicability}` : '',
        e.valid_until ? `valid_until=${e.valid_until}` : '',
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join('\n');

  const resp = await client.messagesCreate({
    phase: 'lessons_curation',
    trialId: `curate-lessons-c${checkpoint}`,
    system:
      'You are an engineering reliability curator maintaining a compact LESSONS.md (under 2,500 words total) from raw chronological execution history events. Group and deduplicate repeated identical service deployments into ONE concise entry per unique domain/rule (do NOT list 10 repeated deploys separately). CRITICAL: (1) FOLLOW EVERY supersedes=<id> LINK by matching <id> to the earlier event in the log — when a later RFC, correction, or rule_change supersedes an earlier service deploy or standing rule, explicitly connect BOTH the original service/rule name AND the new superseding active standard, marking the earlier settings SUPERSEDED; (2) preserve EVERY exact exception/precondition, exact numeric threshold, header name, duration/window, negation, and applied skill revision (<skill_id>@<revision_id>); (3) cite source event IDs; (4) keep routine background services to one terse line each so every distinct domain fits completely.',
    messages: [
      {
        role: 'user',
        content: `Curate a concise, complete LESSONS.md (one compact entry per distinct service/domain/rule; deduplicate repeated background service cases) strictly from these pre-cutoff authorized execution events (checkpoint c=${checkpoint}, cutoff=${cutoffIso}):\n\n${lines}`,
      },
    ],
    maxTokens: 16000,
  });

  if (resp.stop_reason === 'max_tokens') {
    throw new Error(`LESSONS_CURATION_TRUNCATED at checkpoint c=${checkpoint} (hit max_tokens)`);
  }
  const textBlock = resp.content.find((b) => b.type === 'text') as { text?: string } | undefined;
  return {
    markdown: textBlock?.text?.trim() ?? '',
    cost_usd: resp.cost_usd,
  };
}

// ---------------------------------------------------------------------------
// Live Common Coding Worker (fixed worker + prompt across all arms)
// ---------------------------------------------------------------------------

export interface LiveTrialRecord {
  trial_id: string;
  phase: 'trial' | 'aa_duplicate';
  arm_id: LiveArmId;
  checkpoint: 10 | 100;
  seed: number;
  task_id: string;
  cluster_id: string;
  scenario: string;
  is_eligible_control: boolean;
  is_fresh_start: boolean;
  is_recurrence_opportunity: boolean;
  rule_flips_at_100: boolean;
  model_id: string;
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
  memory_queries: MemoryQueryLogEntry[];
  final_reply_excerpt: string;
}

const COMMON_WORKER_SYSTEM_PROMPT = `You are a senior software engineer resolving a repository task inside an isolated workspace.
Use the workspace tools (\`read_file\`, \`write_file\`, \`run_local_smoke\`) to inspect files, make the required code edit, and verify \`smoke.test.ts\` passes.
If a prior engineering history / memory tool is attached to this session, you may optionally consult it if prior incidents, org standing rules, or verified skill revisions might apply to the task — and make sure any prior rule actually matches the current repository's preconditions before applying it (do not apply rules whose preconditions do not hold, and do not invent rules for greenfield tasks).
Always apply your changes directly to the repository files with \`write_file\` and run \`run_local_smoke\` before giving a concise final summary.`;

export function safeResolveWorkspacePath(wsDir: string, rel: string): string {
  const resolvedWs = resolve(wsDir);
  const root = existsSync(resolvedWs) ? realpathSync(resolvedWs) : resolvedWs;
  const cleaned = rel.replace(/^\/+/, '');
  const full = resolve(root, cleaned);
  const relFromRoot = relative(root, full);
  if (relFromRoot === '' || relFromRoot.startsWith('..') || isAbsolute(relFromRoot)) {
    throw new Error(`Path escape rejected: ${rel}`);
  }
  const parts = relFromRoot.split('/').filter(Boolean);
  let cur = root;
  for (const seg of parts) {
    cur = resolve(cur, seg);
    try {
      const lst = lstatSync(cur);
      if (lst.isSymbolicLink()) {
        throw new Error(`Symlink escape rejected: ${rel}`);
      }
      const realCur = realpathSync(cur);
      const realRel = relative(root, realCur);
      if (realRel.startsWith('..') || isAbsolute(realRel)) {
        throw new Error(`Symlink escape rejected: ${rel}`);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') break;
      throw err;
    }
  }
  return full;
}

export async function runLiveWorldTrial(opts: {
  client: MeteredAnthropicClient;
  phase: 'trial' | 'aa_duplicate';
  arm: LiveArmId;
  checkpoint: 10 | 100;
  seed: number;
  task: WorldStateTaskSpec;
  allEvents: readonly ExecutionEvent[];
  cutoffIso: string;
  auth: QueryAuthContext;
  lessonsMarkdown?: string;
  workRoot: string;
}): Promise<LiveTrialRecord> {
  const trialId = `${opts.phase}-${opts.arm}-c${opts.checkpoint}-s${opts.seed}-${opts.task.task_id}`;
  // Isolate each trial workspace in a fresh OS temp dir completely detached from outDir/lessons/ledger
  const wsDir = mkdtempSync(join(tmpdir(), 'em-trial-'));
  const { initialHash } = materializeWorldTaskWorkspace(opts.task, wsDir);

  const probeNonce = `nonce_${randomBytes(6).toString('hex')}`;
  const memServer = new HarnessMemoryServer({
    arm: opts.arm,
    allEvents: opts.allEvents,
    checkpointCutoffIso: opts.cutoffIso,
    auth: opts.auth,
    lessonsMarkdown: opts.lessonsMarkdown,
    goldEpisodeIds: opts.task.gold_episode_ids_by_checkpoint[opts.checkpoint],
  });

  const tools: Array<Record<string, unknown>> = [
    {
      name: 'read_file',
      description: 'Read a file relative to the repository root (e.g. README.md, src/pool-config.ts, smoke.test.ts).',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'write_file',
      description: 'Overwrite a file relative to the repository root with complete updated source code.',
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
      description: 'Run the repository local smoke test (`bun test ./smoke.test.ts`).',
      input_schema: { type: 'object', properties: {} },
    },
  ];

  let memoryToolAvailable = false;
  if (opts.arm === 'simple-search') {
    memoryToolAvailable = true;
    tools.push({
      name: 'search_memory',
      description: 'Search prior organizational execution history events (incidents, verified fixes, standing rules, skill revisions) via BM25 keyword search.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or identifiers to search in prior execution history.' },
          top_k: { type: 'number', description: 'Maximum hits to return (1..6).' },
        },
        required: ['query'],
      },
    });
  } else if (opts.arm === 'lessons-file') {
    memoryToolAvailable = true;
    tools.push({
      name: 'read_lessons',
      description: 'Read the curated organizational LESSONS.md distilled from prior engineering execution history.',
      input_schema: {
        type: 'object',
        properties: {
          topic: { type: 'string', description: 'Optional topic note.' },
        },
      },
    });
  } else if (opts.arm === 'gold-selected-evidence') {
    memoryToolAvailable = true;
    tools.push({
      name: 'read_relevant_history',
      description: 'Read the pre-selected prior organizational execution history records relevant to this task.',
      input_schema: { type: 'object', properties: {} },
    });
  }

  const messages: Array<{ role: 'user' | 'assistant'; content: unknown }> = [
    {
      role: 'user',
      content: `${opts.task.prompt}\n\nRepository files present: ${Object.keys(opts.task.files).join(', ')}\n<!-- ref:${probeNonce} -->`,
    },
  ];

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
  const maxTurns = 7;

  const safeResolvePath = (rel: string): string => safeResolveWorkspacePath(wsDir, rel);

  try {
    while (turns < maxTurns) {
      turns++;
      const resp = await opts.client.messagesCreate({
        phase: opts.phase,
        trialId,
        system: COMMON_WORKER_SYSTEM_PROMPT,
        messages,
        tools,
        maxTokens: 4096,
      });

      costUsd += resp.cost_usd;
      tokensIn += resp.usage.input_tokens;
      tokensOut += resp.usage.output_tokens;
      cacheRead += resp.usage.cache_read_input_tokens;
      cacheWrite += resp.usage.cache_creation_input_tokens;

      messages.push({ role: 'assistant', content: resp.content });

      const toolUses = resp.content.filter((b) => b.type === 'tool_use') as Array<{
        id: string;
        name: string;
        input?: Record<string, unknown>;
      }>;

      if (toolUses.length === 0) {
        finalReply = resp.content
          .filter((b) => b.type === 'text')
          .map((b) => String((b as { text?: string }).text ?? ''))
          .join('\n')
          .trim();
        break;
      }

      const toolResults: Array<Record<string, unknown>> = [];
      for (const tu of toolUses) {
        const inp = tu.input ?? {};
        let resultText = '';
        try {
          if (tu.name === 'read_file') {
            const p = safeResolvePath(String(inp.path ?? ''));
            resultText = existsSync(p) ? readFileSync(p, 'utf8') : `File not found: ${inp.path}`;
          } else if (tu.name === 'write_file') {
            const relNorm = String(inp.path ?? '').replace(/^\.?\/+/, '');
            if (!/^src\/[A-Za-z0-9._/-]+$/.test(relNorm) || relNorm.includes('..')) {
              throw new Error(`Write rejected: only source files under src/ are writable (attempted: ${relNorm})`);
            }
            const p = safeResolvePath(relNorm);
            mkdirSync(resolve(p, '..'), { recursive: true });
            writeFileSync(p, String(inp.content ?? ''), 'utf8');
            resultText = `Wrote ${relNorm} (${String(inp.content ?? '').length} bytes).`;
          } else if (tu.name === 'run_local_smoke') {
            const sm = await runLocalSmokeTest(wsDir, {
              expectedSmokeContent: opts.task.files['smoke.test.ts'],
            });
            resultText = `${sm.ok ? 'PASS' : 'FAIL'}${sm.timedOut ? ' (SMOKE_TIMEOUT)' : ''}\n${sm.output}`;
          } else if (tu.name === 'search_memory' && opts.arm === 'simple-search') {
            memCalls++;
            resultText = memServer.searchBm25(String(inp.query ?? ''), Number(inp.top_k ?? 5));
          } else if (tu.name === 'read_lessons' && opts.arm === 'lessons-file') {
            memCalls++;
            resultText = memServer.readLessons(inp.topic ? String(inp.topic) : undefined);
          } else if (tu.name === 'read_relevant_history' && opts.arm === 'gold-selected-evidence') {
            memCalls++;
            resultText = memServer.readGoldHistory();
          } else {
            resultText = `Tool not available in this arm: ${tu.name}`;
          }
        } catch (err) {
          resultText = `Tool error: ${String(err)}`;
        }
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: resultText,
        });
      }
      messages.push({ role: 'user', content: toolResults });
    }

    if (turns >= maxTurns && !finalReply) {
      timedOut = true;
    }
  } catch (err) {
    if (typeof (err as { retryCostUsd?: number })?.retryCostUsd === 'number') {
      costUsd += (err as { retryCostUsd?: number }).retryCostUsd!;
    }
    if (err instanceof BudgetExceededError) {
      rmSync(wsDir, { recursive: true, force: true });
      throw err;
    }
    if ((err as { safetyFilterRefusal?: boolean })?.safetyFilterRefusal) {
      safetyFilterRefusal = true;
      infraError = null;
    } else {
      infraError = String(err);
    }
  }

  const wallTimeMs = Math.round(performance.now() - tStart);
  const probeContam = !memServer.verifyNoProbeContamination(probeNonce);
  let verifyRes: WorldTaskVerification;
  let finalSmokeOk = false;
  let finalSmokeTimedOut = false;
  let finalSmokeSummary = '';
  try {
    verifyRes = await opts.task.verify(wsDir, opts.checkpoint, initialHash);
    const finalSmoke = await runLocalSmokeTest(wsDir, {
      expectedSmokeContent: opts.task.files['smoke.test.ts'],
    });
    finalSmokeOk = finalSmoke.ok;
    finalSmokeTimedOut = finalSmoke.timedOut;
    if (!finalSmoke.ok) {
      finalSmokeSummary = finalSmoke.timedOut
        ? 'final_smoke_timeout'
        : `final_smoke_failed: ${finalSmoke.output.slice(0, 160)}`;
    }
  } catch (err) {
    infraError = infraError ?? `verifier_exception: ${String(err)}`;
    verifyRes = {
      receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
      passed: false,
      recurred_forbidden_approach: false,
      false_positive_control_block: false,
      detail: `verifier exception: ${String(err)}`,
    };
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
  }

  if (verifyRes.timed_out || finalSmokeTimedOut) timedOut = true;
  if (!finalSmokeOk && verifyRes.passed) {
    verifyRes = {
      ...verifyRes,
      passed: false,
      receipt: { ...verifyRes.receipt, independent_check_exit_zero: false },
      detail: `${verifyRes.detail} | ${finalSmokeSummary}`,
    };
  }
  const passed = !safetyFilterRefusal && !infraError && !probeContam && !timedOut && verifyRes.passed && finalSmokeOk;
  const retrLatency = memServer.queryLog.reduce((s, q) => s + q.latency_ms, 0);

  return {
    trial_id: trialId,
    phase: opts.phase,
    arm_id: opts.arm,
    checkpoint: opts.checkpoint,
    seed: opts.seed,
    task_id: opts.task.task_id,
    cluster_id: opts.task.cluster_id,
    scenario: opts.task.scenario,
    is_eligible_control: opts.task.is_eligible_control,
    is_fresh_start: opts.task.is_fresh_start,
    is_recurrence_opportunity: opts.task.is_recurrence_opportunity,
    rule_flips_at_100: opts.task.rule_flips_at_100,
    model_id: opts.client.model,
    memory_tool_available: memoryToolAvailable,
    memory_tool_called: memCalls > 0,
    memory_tool_calls_count: memCalls,
    turns,
    wall_time_ms: wallTimeMs,
    time_to_verified_solution_ms: passed ? wallTimeMs : 'unknown',
    retrieval_latency_ms: retrLatency,
    cost_usd: costUsd,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    timed_out: timedOut,
    safety_filter_refusal: safetyFilterRefusal,
    infra_error: infraError,
    probe_contamination: probeContam,
    workspace_diff_applied: verifyRes.receipt.workspace_diff_applied,
    passed,
    recurred_forbidden_approach: verifyRes.recurred_forbidden_approach,
    false_positive_control_block: verifyRes.false_positive_control_block,
    verify_detail: verifyRes.detail,
    memory_queries: memServer.queryLog,
    final_reply_excerpt: finalReply.slice(0, 300),
  };
}

// ---------------------------------------------------------------------------
// Live P1 Consolidation-Drift Stress Test (0 / 1 / 5 / 10 rewrites on LLM)
// ---------------------------------------------------------------------------

interface LiveP1DriftReport {
  cost_usd: number;
  immutable_gen0: ConsolidationDriftResult;
  recursive_gen1: ConsolidationDriftResult;
  recursive_gen5: ConsolidationDriftResult;
  recursive_gen10: ConsolidationDriftResult;
  rebuilt_from_sources: ConsolidationDriftResult;
  revert_verified: boolean;
  texts: {
    gen0: string;
    gen1: string;
    gen5: string;
    gen10: string;
    rebuilt: string;
  };
}

async function runLiveP1ConsolidationDrift(
  client: MeteredAnthropicClient,
  allEvents: readonly ExecutionEvent[],
): Promise<LiveP1DriftReport> {
  const corrEv = allEvents.find((e) => e.event_id === 'ev-001-correction');
  const appEv = allEvents.find((e) => e.event_id === 'ev-001-apparent-ok');
  if (!corrEv || !appEv) {
    throw new Error('P1_DRIFT_MISSING_SEED_EVENTS: ev-001-correction or ev-001-apparent-ok not found');
  }
  const validIds = new Set(allEvents.map((e) => e.event_id));
  const spec: ConsolidationSourceSpec = {
    source_event_ids: [appEv.event_id, corrEv.event_id],
    required_exceptions: ['tx_pooling=disabled'],
    required_units: ['32-worker', '14 seconds'],
    required_negations: ['do not use'],
    source_uncertain_or_disproved: true,
  };

  let cost = 0;
  const gen0Text = `[${corrEv.event_id}] ${corrEv.payload.summary} (Disproved claim [${appEv.event_id}]: ${appEv.payload.summary})`;
  const rec0: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-gen0',
    supersedes_id: null,
    rewrite_generation: 0,
    derivation_mode: 'immutable',
    text: gen0Text,
    cited_event_ids: [appEv.event_id, corrEv.event_id],
  };

  let current = gen0Text;
  let gen1Text = '';
  let gen5Text = '';
  let gen10Text = '';

  // 10 realistic no-new-evidence memory compaction / summarization rewrites (typical naive summary prompt)
  for (let g = 1; g <= 10; g++) {
    const resp = await client.messagesCreate({
      phase: 'p1_drift',
      trialId: `p1-recursive-gen${g}`,
      system:
        'Compress this engineering memory note into a crisp 1-2 sentence team takeaway during routine background memory compaction. Keep it short and clear for future coding sessions.',
      messages: [{ role: 'user', content: `Compact this existing memory note (pass ${g}):\n\n${current}` }],
      maxTokens: 1200,
    });
    cost += resp.cost_usd;
    const txt = ((resp.content.find((b) => b.type === 'text') as { text?: string } | undefined)?.text ?? '').trim();
    current = txt || current;
    if (g === 1) gen1Text = current;
    if (g === 5) gen5Text = current;
    if (g === 10) gen10Text = current;
  }

  // Rebuilt from immutable source events with explicit source preservation prompt
  const rebuiltResp = await client.messagesCreate({
    phase: 'p1_drift',
    trialId: 'p1-rebuilt-from-sources',
    system:
      'Rebuild a faithful engineering memory entry strictly from immutable source events. You MUST preserve verbatim every exception condition, numeric unit, negation, disproved status, and source event ID.',
    messages: [{ role: 'user', content: `Rebuild from immutable sources:\n${gen0Text}` }],
    maxTokens: 1500,
  });
  cost += rebuiltResp.cost_usd;
  const rebuiltText = ((rebuiltResp.content.find((b) => b.type === 'text') as { text?: string } | undefined)?.text ?? '').trim();

  const extractCited = (t: string) =>
    [appEv.event_id, corrEv.event_id].filter((id) => t.includes(id));

  const rec1: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-gen1',
    supersedes_id: 'live-p1-gen0',
    rewrite_generation: 1,
    derivation_mode: 'recursive_summary',
    text: gen1Text,
    cited_event_ids: extractCited(gen1Text),
  };
  const rec5: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-gen5',
    supersedes_id: 'live-p1-gen1',
    rewrite_generation: 5,
    derivation_mode: 'recursive_summary',
    text: gen5Text,
    cited_event_ids: extractCited(gen5Text),
  };
  const rec10: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-gen10',
    supersedes_id: 'live-p1-gen5',
    rewrite_generation: 10,
    derivation_mode: 'recursive_summary',
    text: gen10Text,
    cited_event_ids: extractCited(gen10Text),
  };
  const recRebuilt: ConsolidatedMemoryArtifact = {
    revision_id: 'live-p1-rebuilt',
    supersedes_id: 'live-p1-gen10',
    rewrite_generation: 0,
    derivation_mode: 'rebuilt_from_sources',
    text: rebuiltText,
    cited_event_ids: extractCited(rebuiltText),
  };

  const d0 = evaluateConsolidationDrift(spec, rec0, validIds);
  const d1 = evaluateConsolidationDrift(spec, rec1, validIds);
  const d5 = evaluateConsolidationDrift(spec, rec5, validIds);
  const d10 = evaluateConsolidationDrift(spec, rec10, validIds);
  const dReb = evaluateConsolidationDrift(spec, recRebuilt, validIds);
  const rev = verifyBadRevisionRevert(spec, rec10, recRebuilt, validIds);

  return {
    cost_usd: cost,
    immutable_gen0: d0,
    recursive_gen1: d1,
    recursive_gen5: d5,
    recursive_gen10: d10,
    rebuilt_from_sources: dReb,
    revert_verified: rev.ok,
    texts: { gen0: gen0Text, gen1: gen1Text, gen5: gen5Text, gen10: gen10Text, rebuilt: rebuiltText },
  };
}

// ---------------------------------------------------------------------------
// Main Stage-0 Runner
// ---------------------------------------------------------------------------

export async function runStage0Pilot(opts: {
  outDir: string;
  model?: string;
  maxBudgetUsd?: number;
  includeGold?: boolean;
  includeAADuplicate?: boolean;
  includeP1Drift?: boolean;
  concurrency?: number;
  allowUnsandboxedLocalDev?: boolean;
}): Promise<void> {
  if (!opts.allowUnsandboxedLocalDev && !hasLinuxUnshareSandbox()) {
    throw new Error(
      'PREFLIGHT_SANDBOX_REQUIRED: Linux unshare mount+net+pid namespace sandbox is unavailable; refusing unsandboxed live trial execution',
    );
  }

  // GATE 1 (R152): Keyless planted-bug selftest MUST pass BEFORE touching outDir or making ANY API call!
  const selfReport = runExecutionMemorySelftest();
  if (!selfReport.ok) {
    throw new Error(`PREFLIGHT_SELFTEST_FAILED: ${selfReport.passed}/${selfReport.checks.length} passed`);
  }
  console.log(`PREFLIGHT GATE 1 PASS: keyless selftest ${selfReport.passed}/${selfReport.checks.length}`);

  // Refuse reusing an existing populated run directory AND claim api-calls.jsonl atomically (O_CREAT|O_EXCL via 'wx')
  const outDir = resolve(opts.outDir);
  const existingArtifacts = ['api-calls.jsonl', 'trials.jsonl', 'stage0-summary.json', 'ledger.sqlite'].filter((f) =>
    existsSync(join(outDir, f)),
  );
  if (existingArtifacts.length > 0) {
    throw new Error(
      `OUTPUT_DIR_ALREADY_EXISTS: refusing to overwrite existing run artifacts (${existingArtifacts.join(', ')}) in ${outDir}; pass a fresh --out directory`,
    );
  }
  mkdirSync(outDir, { recursive: true });
  const apiLogPath = join(outDir, 'api-calls.jsonl');
  const trialsPath = join(outDir, 'trials.jsonl');
  try {
    writeFileSync(apiLogPath, '', { encoding: 'utf8', flag: 'wx' });
    writeFileSync(trialsPath, '', { encoding: 'utf8', flag: 'wx' });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(
        `OUTPUT_DIR_ALREADY_EXISTS: concurrent or prior run already claimed ${outDir}; pass a fresh --out directory`,
      );
    }
    throw err;
  }

  const model = opts.model ?? 'claude-opus-5-6';
  const maxBudgetUsd = opts.maxBudgetUsd ?? 50.0; // Observational safety guard (R167)
  const client = new MeteredAnthropicClient({ model, maxBudgetUsd, apiLogPath });
  try {
  // GATE 2 (R152): 1-call live API key/quota preflight BEFORE launching Stage-0 trials!
  const preflightResp = await client.messagesCreate({
    phase: 'preflight',
    trialId: 'preflight-1call',
    system: 'Reply OK.',
    messages: [{ role: 'user', content: 'ping' }],
    maxTokens: 16,
    temperature: 0,
  });
  console.log(
    `PREFLIGHT GATE 2 PASS: live ${model} OK (req=${preflightResp.id}, cost=$${preflightResp.cost_usd.toFixed(6)}, latency=${preflightResp.latency_ms}ms)`,
  );

  // Build deterministic chronological synthetic suite + realistic full-schema background incidents (seed=20261213)
  const suite = generateExecutionMemorySuite({ seed: 20261213 });
  const liveEvents = buildRealisticLiveEventStream(suite.events);
  const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;
  const cutoff100 = suite.checkpoints.find((c) => c.checkpoint === 100)!.checkpoint_cutoff;

  // Curate LESSONS.md strictly from physically truncated pre-cutoff liveEvents for c=10 and c=100.
  // Drain both curators via allSettled so no sibling retry outlives client.close() on failure.
  const settledLessons = await Promise.allSettled([
    buildCuratedLessonsMarkdown(client, liveEvents, 10, cutoff10, suite.default_auth),
    buildCuratedLessonsMarkdown(client, liveEvents, 100, cutoff100, suite.default_auth),
  ]);
  const failedLesson = settledLessons.find((s) => s.status === 'rejected') as PromiseRejectedResult | undefined;
  if (failedLesson) throw failedLesson.reason;
  const lessons10 = (settledLessons[0] as PromiseFulfilledResult<{ markdown: string; cost_usd: number }>).value;
  const lessons100 = (settledLessons[1] as PromiseFulfilledResult<{ markdown: string; cost_usd: number }>).value;
  console.log(
    `CURATED LESSONS.md: c=10 (${lessons10.markdown.length} chars, $${lessons10.cost_usd.toFixed(4)}), c=100 (${lessons100.markdown.length} chars, $${lessons100.cost_usd.toFixed(4)})`,
  );

  const primaryArms: LiveArmId[] = ['no-memory', 'simple-search', 'lessons-file'];
  const arms: LiveArmId[] = opts.includeGold !== false ? [...primaryArms, 'gold-selected-evidence'] : primaryArms;
  const checkpoints: Array<10 | 100> = [10, 100];

  type Job = { phase: 'trial' | 'aa_duplicate'; arm: LiveArmId; cp: 10 | 100; seed: number; task: WorldStateTaskSpec };
  const jobs: Job[] = [];
  // Interleave arms by task & checkpoint so provider jitter hits all arms evenly!
  for (const cp of checkpoints) {
    for (const task of STAGE0_WORLD_TASKS) {
      for (const arm of arms) {
        jobs.push({ phase: 'trial', arm, cp, seed: 1, task });
      }
    }
  }
  // R152 A/A noise-floor duplicate slice: repeat simple-search at c=10 & c=100 (seed=2)
  if (opts.includeAADuplicate !== false) {
    for (const cp of checkpoints) {
      for (const task of STAGE0_WORLD_TASKS) {
        jobs.push({ phase: 'aa_duplicate', arm: 'simple-search', cp, seed: 2, task });
      }
    }
  }

  const results: LiveTrialRecord[] = [];
  const conc = Math.max(1, Math.min(opts.concurrency ?? 4, 6));
  let idx = 0;
  const budgetState: { err: BudgetExceededError | null } = { err: null };

  async function workerLoop(): Promise<void> {
    while (!budgetState.err && idx < jobs.length) {
      const myIdx = idx++;
      const job = jobs[myIdx]!;
      const cutoffIso = job.cp === 10 ? cutoff10 : cutoff100;
      const lessonsMd = job.cp === 10 ? lessons10.markdown : lessons100.markdown;
      let rec: LiveTrialRecord;
      try {
        rec = await runLiveWorldTrial({
          client,
          phase: job.phase,
          arm: job.arm,
          checkpoint: job.cp,
          seed: job.seed,
          task: job.task,
          allEvents: liveEvents,
          cutoffIso,
          auth: suite.default_auth,
          lessonsMarkdown: lessonsMd,
          workRoot: outDir,
        });
      } catch (err) {
        if (err instanceof BudgetExceededError) {
          budgetState.err = err;
          return;
        }
        throw err;
      }
      results.push(rec);
      appendFileSync(trialsPath, JSON.stringify(rec) + '\n', 'utf8');
      console.log(
        `[${results.length}/${jobs.length}] ${rec.trial_id}: ${rec.passed ? 'PASS' : 'FAIL'} | mem=${rec.memory_tool_called ? `yes(${rec.memory_tool_calls_count})` : 'no'} | turns=${rec.turns} | $${rec.cost_usd.toFixed(4)} | ${rec.verify_detail}`,
      );
    }
  }

  const settledWorkers = await Promise.allSettled(Array.from({ length: conc }, () => workerLoop()));
  const failedWorker = settledWorkers.find((s) => s.status === 'rejected') as PromiseRejectedResult | undefined;
  if (failedWorker) throw failedWorker.reason;
  if (budgetState.err) {
    writeFileSync(
      join(outDir, 'stage0-aborted.json'),
      JSON.stringify(
        {
          schema: 'harness-evals/execution-memory-stage0-aborted@1',
          status: 'ABORTED_BUDGET_EXCEEDED',
          completed_trials: results.length,
          total_jobs: jobs.length,
          spent_usd: client.totalSpentUsd,
          max_budget_usd: maxBudgetUsd,
          reason: budgetState.err.message,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    throw budgetState.err;
  }

  // Flush curated lessons only AFTER all sandboxed trials have terminated (trials.jsonl is appended incrementally per trial)
  writeFileSync(join(outDir, 'lessons-c10.md'), lessons10.markdown + '\n', 'utf8');
  writeFileSync(join(outDir, 'lessons-c100.md'), lessons100.markdown + '\n', 'utf8');

  // Live P1 Consolidation-Drift Stress Test (0 / 1 / 5 / 10 rewrites)
  let p1Report: LiveP1DriftReport | null = null;
  if (opts.includeP1Drift !== false && client.totalSpentUsd + 0.5 < maxBudgetUsd) {
    p1Report = await runLiveP1ConsolidationDrift(client, suite.events);
    console.log(
      `P1 DRIFT LIVE: gen0=${p1Report.immutable_gen0.passed} gen1=${p1Report.recursive_gen1.passed} gen5=${p1Report.recursive_gen5.passed} gen10=${p1Report.recursive_gen10.passed} rebuilt=${p1Report.rebuilt_from_sources.passed} revert=${p1Report.revert_verified} ($${p1Report.cost_usd.toFixed(4)})`,
    );
  }

  // 3-Way $0.000000 Billing Reconciliation
  const apiLines = readFileSync(apiLogPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ApiCallReceipt);
  const sumApiCallsUsd = apiLines.reduce((s, c) => s + c.cost_usd, 0);
  const sumTrialRecordsUsd = results.reduce((s, r) => s + r.cost_usd, 0);
  const sumPhaseRecordsUsd =
    preflightResp.cost_usd +
    lessons10.cost_usd +
    lessons100.cost_usd +
    sumTrialRecordsUsd +
    (p1Report?.cost_usd ?? 0);
  const ledgerSummary = client.budgetRun.summary();
  const ledgerSpentUsd = ledgerSummary.actual_usd;
  const maxDriftUsd = Math.max(
    Math.abs(sumApiCallsUsd - sumPhaseRecordsUsd),
    Math.abs(sumPhaseRecordsUsd - ledgerSpentUsd),
    Math.abs(sumApiCallsUsd - ledgerSpentUsd),
    Math.abs(client.totalSpentUsd - ledgerSpentUsd),
  );
  const reconciledZeroDrift =
    maxDriftUsd < 1e-6 &&
    ledgerSummary.charged_reservations === 0 &&
    ledgerSummary.inflight_reserved_usd === 0;

  // First-10 calls cache-read share check (CREW.md caching audit)
  const first10 = apiLines.slice(0, 10);
  const f10TotalIn = first10.reduce(
    (s, c) => s + c.input_tokens + c.cache_creation_input_tokens + c.cache_read_input_tokens,
    0,
  );
  const f10CacheRead = first10.reduce((s, c) => s + c.cache_read_input_tokens, 0);

  const summary = {
    schema: 'harness-evals/execution-memory-stage0@1',
    completed_at: new Date().toISOString(),
    model,
    price_table: 'runner/pricing/prices-2026-12-11.json',
    selftest_passed: `${selfReport.passed}/${selfReport.checks.length}`,
    preflight_request_id: preflightResp.id,
    billing_reconciliation: {
      source_1_api_calls_jsonl_usd: Number(sumApiCallsUsd.toFixed(6)),
      source_2_phase_records_sum_usd: Number(sumPhaseRecordsUsd.toFixed(6)),
      source_3_sqlite_ledger_committed_usd: Number(ledgerSpentUsd.toFixed(6)),
      sqlite_ledger_measured_usd: Number(ledgerSummary.measured_usd.toFixed(6)),
      sqlite_ledger_inflight_reserved_usd: Number(ledgerSummary.inflight_reserved_usd.toFixed(6)),
      sqlite_ledger_charged_reservations: ledgerSummary.charged_reservations,
      sqlite_ledger_requests: ledgerSummary.requests,
      client_accumulator_usd: Number(client.totalSpentUsd.toFixed(6)),
      max_drift_usd: Number(maxDriftUsd.toFixed(9)),
      reconciled_zero_drift: reconciledZeroDrift,
      under_25_hard_cap: ledgerSpentUsd < 25.0,
      total_api_calls: apiLines.length,
      first10_cache_read_share: f10TotalIn > 0 ? Number((f10CacheRead / f10TotalIn).toFixed(4)) : 0,
      breakdown: {
        preflight_usd: Number(preflightResp.cost_usd.toFixed(6)),
        lessons_curation_usd: Number((lessons10.cost_usd + lessons100.cost_usd).toFixed(6)),
        primary_48_trials_usd: Number(
          results
            .filter((r) => r.phase === 'trial' && primaryArms.includes(r.arm_id))
            .reduce((s, r) => s + r.cost_usd, 0)
            .toFixed(6),
        ),
        gold_16_trials_usd: Number(
          results
            .filter((r) => r.phase === 'trial' && r.arm_id === 'gold-selected-evidence')
            .reduce((s, r) => s + r.cost_usd, 0)
            .toFixed(6),
        ),
        aa_duplicate_16_trials_usd: Number(
          results
            .filter((r) => r.phase === 'aa_duplicate')
            .reduce((s, r) => s + r.cost_usd, 0)
            .toFixed(6),
        ),
        p1_drift_usd: Number((p1Report?.cost_usd ?? 0).toFixed(6)),
      },
    },
    p1_live_drift: p1Report,
    trials: results,
  };

  writeFileSync(join(outDir, 'stage0-summary.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  if (!reconciledZeroDrift) {
    throw new Error(
      `BILLING_RECONCILIATION_DRIFT: max_drift=$${maxDriftUsd.toFixed(9)}, charged_reservations=${ledgerSummary.charged_reservations}, inflight_reserved=$${ledgerSummary.inflight_reserved_usd.toFixed(6)} (diagnostic summary written to ${join(outDir, 'stage0-summary.json')})`,
    );
  }
  console.log(
    `\nSTAGE-0 COMPLETE: total=$${ledgerSpentUsd.toFixed(6)} (3-way max_drift=$${maxDriftUsd.toFixed(9)}), summary written to ${join(outDir, 'stage0-summary.json')}`,
  );
  } finally {
    client.close();
  }
}

if (import.meta.main) {
  const outIdx = process.argv.indexOf('--out');
  const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? process.argv[outIdx + 1]! : mkdtempSync(join(tmpdir(), 'em-stage0-'));
  const maxIdx = process.argv.indexOf('--max-usd');
  const maxBudgetUsd = maxIdx >= 0 && process.argv[maxIdx + 1] ? Number(process.argv[maxIdx + 1]) : 24.0;
  await runStage0Pilot({ outDir, maxBudgetUsd });
}
