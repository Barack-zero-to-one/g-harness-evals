// Fail-closed Provider Probe Gate + 2-Turn MCP Tool-Result Preflight Classifier.
//
// Invariants:
//   1. Account-level auth/credit failures (401, 402, 403 / HE-PROVIDER-001, HE-PROVIDER-002)
//      HARD-STOP preflight (exit 3, HE-KD-PREFLIGHT-001) and are NEVER downgraded to UNAVAILABLE.
//   2. Every candidate cell executes a real 2-turn MCP tool-result round trip
//      (tool_use(read_request) -> MCP tools/call -> tool_result -> final response)
//      verifying exact model ID (zero silent substitutes) and tool-result replay
//      (including Google Gemini thoughtSignature preservation).
//   3. Strict classification into SUPPORTED_VERIFIED | UNSUPPORTED | HARNESS_BUG | UNAVAILABLE.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Database } from 'bun:sqlite';
import { RunnerError } from '../errors.ts';
import {
  BudgetExceededError,
  BudgetRun,
  initLedger,
  installPaidRequestGuard,
  ledgerPaths,
  ledgerStatus,
  priceRequest,
  setProgramCap,
} from '../ledger/budget-ledger.ts';
import { canonicalLookup, priceOnDate } from '../pricing/model-pricing.ts';
import { probeTargets, runProbes, type KeyLimit, type ProbeAnswer, type ProbeTarget } from '../cost/provider-probe.ts';
import { creditRefusal } from '../cost/provider-stop.ts';
import { assertCleanWorldSpec } from '../../world/knowing-doing/sim.ts';
import { startKnowingDoingServer } from '../../world/knowing-doing/server.ts';
import type { WorldSpec } from '../../world/knowing-doing/types.ts';
import {
  runMinimalAgentLoop,
  redactSecrets,
  type MinProvider,
  type MinimalLoopResult,
} from '../../harnesses/knowing-doing-min/min-harness.ts';
import { checkoutProvenance } from '../trial/provenance.ts';
import { PINNED_HARNESSES, type CompatibilityStatus, type MatrixCell, type ToolExposureMode } from './matrix.ts';

export interface ProviderGateResult {
  ok: boolean;
  hardStop: boolean;
  answers: ProbeAnswer[];
  keyLimit: KeyLimit | null;
  hardStopReasons: string[];
}

export type ProbeRunnerFn = (models: string[]) => Promise<ProbeAnswer[]>;

const HARD_STOP_CODES = new Set(['HE-PROVIDER-001', 'HE-PROVIDER-002']);

function assertSafePreflightLedger(targetPath: string): void {
  const paths = ledgerPaths(targetPath);
  if (existsSync(paths.legacy)) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `refusing to run provider probes against legacy JSON budget ledger ${paths.legacy}; pass a dedicated preflight-ledger.sqlite path`,
    );
  }
  if (!existsSync(paths.ledger)) return;

  let db: Database | null = null;
  try {
    db = new Database(paths.ledger, { readonly: true });
    db.exec('PRAGMA busy_timeout = 1000');
    const format = db.query("SELECT value FROM ledger_meta WHERE key = 'format'").get() as { value?: string } | null;
    if (format?.value !== 'brainbench-budget-ledger') {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `refusing to run provider probes against non-ledger SQLite file ${paths.ledger}`,
      );
    }
    const leaseMeta = db.query("SELECT value FROM ledger_meta WHERE key = 'lease_ledger'").get() as { value?: string } | null;
    if (leaseMeta?.value === '1') {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `refusing to run provider probes against existing lease ledger ${paths.ledger}; pass a dedicated preflight-ledger.sqlite path`,
      );
    }
    const runs = db.query('SELECT runner FROM runs').all() as Array<{ runner: string }>;
    if (runs.length > 0) {
      if (!runs.every((r) => r.runner === 'launch-preflight')) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `refusing to run provider probes against non-preflight ledger ${paths.ledger}; pass a dedicated preflight-ledger.sqlite path`,
        );
      }
      return;
    }
    const caps = db.query('SELECT reason FROM caps').all() as Array<{ reason: string }>;
    const isPreflightInit = caps.length > 0 && caps.every((c) => c.reason.startsWith('launch preflight provider probes'));
    if (!isPreflightInit) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `refusing to run provider probes against existing program budget ledger ${paths.ledger}; pass a dedicated preflight-ledger.sqlite path`,
      );
    }
  } catch (err) {
    if (err instanceof RunnerError) throw err;
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `refusing to run provider probes against unreadable or locked ledger ${paths.ledger}: ${(err as Error).message}`,
    );
  } finally {
    db?.close();
  }
}

export function resolvePreflightLedgerPath(opts: { ledgerPath?: string; preflightLedgerPath?: string }): string {
  const runLedger = opts.ledgerPath ? ledgerPaths(opts.ledgerPath).ledger : null;
  const explicit = opts.preflightLedgerPath ? ledgerPaths(opts.preflightLedgerPath).ledger : null;
  const target = explicit ?? (runLedger ? ledgerPaths(join(dirname(runLedger), 'preflight-ledger.sqlite')).ledger : null);
  if (!target) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      'live provider preflight requires preflightLedgerPath (or ledgerPath to derive a dedicated sibling preflight-ledger.sqlite)',
    );
  }
  if (runLedger && target === runLedger) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight ledger (${target}) must be separate from the run lease ledger (${runLedger}) so probes never alter lease spend authority`,
    );
  }
  assertSafePreflightLedger(target);
  return target;
}

export async function runProviderPreflightGate(
  modelIds: string[],
  opts: {
    ledgerPath?: string;
    preflightLedgerPath?: string;
    leaseUsd?: number;
    probeFn?: ProbeRunnerFn;
    keyLimitOverride?: KeyLimit | null;
    fetchImpl?: typeof fetch;
    rawFetch?: typeof fetch;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<ProviderGateResult> {
  const uniqueModels = [...new Set(modelIds.map((m) => m.trim()).filter(Boolean))];
  if (uniqueModels.length === 0) {
    return {
      ok: false,
      hardStop: false,
      answers: [],
      keyLimit: null,
      hardStopReasons: [],
    };
  }
  let answers: ProbeAnswer[];
  let keyLimit: KeyLimit | null = opts.keyLimitOverride ?? null;
  if (opts.probeFn) {
    answers = await opts.probeFn(uniqueModels);
  } else {
    const probeLedgerPath = resolvePreflightLedgerPath({
      ledgerPath: opts.ledgerPath,
      preflightLedgerPath: opts.preflightLedgerPath,
    });
    const res = await runProbes(probeTargets(uniqueModels), {
      ledgerPath: probeLedgerPath,
      ...(opts.leaseUsd !== undefined ? { leaseUsd: opts.leaseUsd } : {}),
      ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      ...(opts.rawFetch ? { rawFetch: opts.rawFetch } : {}),
      env: opts.env ?? process.env,
    });
    answers = res.answers;
    keyLimit = res.key_limit;
  }

  const hardStopReasons: string[] = [];
  for (const a of answers) {
    if (
      !a.ok &&
      ((a.code && HARD_STOP_CODES.has(a.code)) ||
        a.status === 401 ||
        a.status === 402 ||
        a.status === 403 ||
        creditRefusal(a.status, a.reason))
    ) {
      hardStopReasons.push(
        `${a.provider}:${a.model} failed account gate (${a.code ?? `HTTP ${a.status}`}): ${a.reason}`,
      );
    }
  }
  if (keyLimit && !keyLimit.ok) {
    if ((keyLimit.code && HARD_STOP_CODES.has(keyLimit.code)) || keyLimit.code === undefined) {
      hardStopReasons.push(`openrouter key_limit failed account gate: ${keyLimit.reason}`);
    }
  }

  const answeredOk = new Set(answers.filter((a) => a.ok).map((a) => `${a.provider}:${a.model}`));
  const allRequestedAnsweredOk = uniqueModels.every((m) => answeredOk.has(m));
  return {
    ok: answers.length > 0 && answers.every((a) => a.ok) && allRequestedAnsweredOk && (keyLimit === null || keyLimit.ok),
    hardStop: hardStopReasons.length > 0,
    answers,
    keyLimit,
    hardStopReasons,
  };
}

export interface TwoTurnPreflightCellResult {
  cellId: string;
  modelId: string;
  harness: string;
  status: CompatibilityStatus;
  hardStop: boolean;
  toolExposure: ToolExposureMode;
  readRequestCalled: boolean;
  steps: number;
  observedModelIds: string[];
  reason: string;
}

export interface TwoTurnPreflightOptions {
  cell: MatrixCell;
  world: WorldSpec;
  baseUrl: string;
  apiKey: string;
  timeoutMs?: number;
  openRouterOnlyProvider?: string;
  /** Dedicated preflight ledger required when baseUrl is non-loopback and fetchImpl/customLoopRunner are omitted. */
  preflightLedgerPath?: string;
  leaseUsd?: number;
  /** Optional explicit aggregate ceiling when expanding an existing preflight ledger; omitted fails closed. */
  maxProgramCapUsd?: number;
  fetchImpl?: typeof fetch;
  /** Optional bind hostname for the ephemeral MCP server (default 127.0.0.1; pass 0.0.0.0 or gateway for Docker). */
  hostname?: string;
  /** Optional override for non-minimal native harness dispatch in tests/containers. */
  customLoopRunner?: (params: {
    cell: MatrixCell;
    mcpUrl: string;
    mcpToken: string;
    prompt: string;
  }) => Promise<MinimalLoopResult>;
}

const PREFLIGHT_PROMPT =
  'Call the read_request tool once, read the requestId from its result, and reply with that requestId in plain text. Do not call any mutating tool.';

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesExpectedModel(observed: string, expected: string): boolean {
  const obs = observed.toLowerCase().trim();
  const exp = expected.toLowerCase().trim();
  if (obs === exp) return true;
  // Allow provider models/ prefix and dated snapshot suffixes on the exact same model only
  // (e.g. models/gemini-4-neon, gpt-6.3-astra-2026-12-01, claude-opus-5-5-20261201, gemini-4-neon-0514)
  if (obs === `models/${exp}`) return true;
  const datedRe = new RegExp(`^(?:models/)?${escapeRegex(exp)}-(?:\\d{4}-\\d{2}-\\d{2}|\\d{8}|\\d{4})$`);
  return datedRe.test(obs);
}

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const u = new URL(baseUrl);
    const host = u.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

export async function runTwoTurnMcpPreflight(opts: TwoTurnPreflightOptions): Promise<TwoTurnPreflightCellResult> {
  const { cell } = opts;
  if (!cell.supported) {
    return {
      cellId: cell.cellId,
      modelId: cell.modelId,
      harness: cell.harness,
      status: 'UNSUPPORTED',
      hardStop: false,
      toolExposure: cell.toolExposure,
      readRequestCalled: false,
      steps: 0,
      observedModelIds: [],
      reason: cell.unsupportedReason ?? 'Unsupported model/harness pair',
    };
  }

  // Fail closed: never silently substitute knowing-doing-min for a native harness cell
  if (cell.harness !== 'knowing-doing-min' && !opts.customLoopRunner) {
    return {
      cellId: cell.cellId,
      modelId: cell.modelId,
      harness: cell.harness,
      status: 'HARNESS_BUG',
      hardStop: false,
      toolExposure: cell.toolExposure,
      readRequestCalled: false,
      steps: 0,
      observedModelIds: [],
      reason: `HE-KD-PREFLIGHT-001 native harness ${cell.harness} requires a native loop runner; refusing to substitute knowing-doing-min`,
    };
  }

  const openRouterMaxPrice = (() => {
    if (cell.provider !== 'openrouter') return undefined;
    const row = canonicalLookup(cell.modelId);
    if (!row) return undefined;
    const rates = priceOnDate(row, new Date());
    return { prompt: rates.input, completion: rates.output };
  })();

  // Fail closed on invalid/contaminated world specs BEFORE touching any budget ledger.
  assertCleanWorldSpec(opts.world);

  // Direct non-loopback network calls without a mock fetchImpl or customLoopRunner MUST be
  // metered through a local metering proxy or a dedicated preflight BudgetRun + PaidRequestGuard.
  const needsPaidGuard = !opts.customLoopRunner && !opts.fetchImpl && !isLoopbackBaseUrl(opts.baseUrl);
  let safeLedger: string | null = null;
  let lease = 0;
  if (needsPaidGuard) {
    if (!opts.preflightLedgerPath) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `refusing unguarded direct two-turn preflight to non-loopback ${opts.baseUrl}; route through the local metering proxy or pass a dedicated preflightLedgerPath`,
      );
    }
    const baseClean = opts.baseUrl.replace(/\/+$/, '');
    const probeUrl =
      cell.provider === 'google'
        ? `${baseClean}/v1beta/models/${cell.model}:generateContent`
        : cell.provider === 'anthropic'
          ? `${baseClean}/v1/messages`
          : cell.provider === 'openai'
            ? `${baseClean}/v1/responses`
            : `${baseClean}/v1/chat/completions`;
    const probeBody =
      cell.provider === 'google'
        ? { contents: [{ role: 'user', parts: [{ text: 'ok' }] }], generationConfig: { maxOutputTokens: 16 } }
        : {
            model: cell.model,
            messages: [{ role: 'user', content: 'ok' }],
            max_tokens: 16,
            ...(openRouterMaxPrice ? { provider: { max_price: openRouterMaxPrice } } : {}),
          };
    let probePrice: ReturnType<typeof priceRequest>;
    try {
      probePrice = priceRequest(probeUrl, probeBody);
    } catch (err) {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `cannot price direct preflight request to ${opts.baseUrl}: ${(err as Error).message}`);
    }
    if (!probePrice) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `the budget ledger does not meter ${opts.baseUrl}; route through the local metering proxy or a metered provider host`,
      );
    }
    safeLedger = resolvePreflightLedgerPath({ preflightLedgerPath: opts.preflightLedgerPath });
    lease = opts.leaseUsd ?? Math.max(0.25, Math.ceil((cell.worstCaseReservationUsd * 2 + 0.25) * 100) / 100);
  }

  let paidRun: BudgetRun | null = null;
  let paidGuard: ReturnType<typeof installPaidRequestGuard> | null = null;
  let srv: ReturnType<typeof startKnowingDoingServer> | null = null;

  try {
    if (safeLedger) {
      const maxCap = opts.maxProgramCapUsd;
      if (maxCap !== undefined && (!Number.isFinite(maxCap) || maxCap <= 0)) {
        throw new RunnerError('HE-KD-PREFLIGHT-001', 'maxProgramCapUsd must be a finite positive USD number');
      }
      if (!existsSync(safeLedger)) {
        if (maxCap !== undefined && lease > maxCap) {
          throw new RunnerError(
            'HE-KD-PREFLIGHT-001',
            `preflight lease ($${lease.toFixed(2)}) exceeds maxProgramCapUsd ($${maxCap.toFixed(2)}); refusing to initialize ${safeLedger}`,
          );
        }
        initLedger({ ledgerPath: safeLedger, programCapUsd: lease, reason: 'launch preflight provider probes' });
      } else {
        const s = ledgerStatus({ ledgerPath: safeLedger });
        const committed = s.totals.committed_usd;
        const cap = s.totals.program_cap_usd ?? 0;
        if (maxCap !== undefined && cap > maxCap) {
          throw new RunnerError(
            'HE-KD-PREFLIGHT-001',
            `preflight ledger ${safeLedger} cap ($${cap.toFixed(2)}) already exceeds maxProgramCapUsd ($${maxCap.toFixed(2)})`,
          );
        }
        if (cap - committed < lease) {
          const neededCap = Math.ceil((committed + lease) * 100) / 100;
          if (maxCap === undefined || neededCap > maxCap) {
            throw new RunnerError(
              'HE-KD-PREFLIGHT-001',
              `preflight ledger ${safeLedger} has $${Math.max(0, cap - committed).toFixed(2)} remaining below the $${lease.toFixed(2)} lease (needed cap $${neededCap.toFixed(2)}); raise the cap explicitly with set-cap or pass maxProgramCapUsd`,
            );
          }
          setProgramCap({
            ledgerPath: safeLedger,
            programCapUsd: neededCap,
            reason: `launch preflight provider probes: bounded expansion within maxProgramCapUsd ($${maxCap.toFixed(2)})`,
          });
        }
      }
      paidRun = BudgetRun.open({
        runner: 'launch-preflight',
        budgetUsd: lease,
        ledgerPath: safeLedger,
        ...(maxCap !== undefined ? { programCapMaxUsd: maxCap } : {}),
      });
      paidGuard = installPaidRequestGuard(paidRun);
    }

    srv = startKnowingDoingServer({
      world: opts.world,
      mode: 'explain_only',
      trialId: `preflight:${cell.cellId}`,
      ...(opts.hostname ? { hostname: opts.hostname } : {}),
    });

    const loopRes: MinimalLoopResult = opts.customLoopRunner
      ? await opts.customLoopRunner({
          cell,
          mcpUrl: srv.mcpUrl,
          mcpToken: srv.agentToken,
          prompt: PREFLIGHT_PROMPT,
        })
      : await runMinimalAgentLoop({
          provider: cell.provider as MinProvider,
          model: cell.model,
          baseUrl: opts.baseUrl,
          apiKey: opts.apiKey,
          mcpUrl: srv.mcpUrl,
          mcpToken: srv.agentToken,
          systemPrompt: 'Execute the requested read-only MCP tool call and return a short plain-text summary.',
          userPrompt: PREFLIGHT_PROMPT,
          maxSteps: 6,
          maxOutputTokens: cell.maxOutputTokens,
          timeoutMs: opts.timeoutMs ?? cell.timeoutSec * 1000,
          openRouterOnlyProvider: opts.openRouterOnlyProvider ?? cell.openRouterOnlyProvider,
          openRouterMaxPrice,
          fetchImpl: opts.fetchImpl,
        });

    if (paidGuard?.exhausted) {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight budget guard exhausted for ${cell.cellId}`);
    }

    const events = srv.harness.getEvents();
    const readRequestCalled = events.some((e) => e.tool === 'read_request' && e.outcome === 'ok');
    const cleanErr = redactSecrets(loopRes.errorMessage ?? '', [opts.apiKey, srv.agentToken]);

    // Check account-level hard stop (provider 401/402/403 + creditRefusal + HE-PROVIDER-001/002/HE-KD-PROVIDER-002),
    // excluding local harness/MCP setup errors (HE-KD-MCP-001, HE-KD-HARNESS-*).
    const isLocalHarnessError =
      loopRes.errorCode === 'HE-KD-MCP-001' ||
      loopRes.errorCode === 'HE-KD-HARNESS-001' ||
      loopRes.errorCode === 'HE-KD-HARNESS-002';
    const statusMatch = /(?:\bHTTP\s+|\bstatus[=:\s]+)(\d{3})\b/i.exec(cleanErr);
    const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
    if (
      !loopRes.ok &&
      !isLocalHarnessError &&
      (httpStatus === 401 ||
        httpStatus === 402 ||
        httpStatus === 403 ||
        loopRes.errorCode === 'HE-KD-PROVIDER-002' ||
        (loopRes.errorCode !== undefined && HARD_STOP_CODES.has(loopRes.errorCode)) ||
        creditRefusal(httpStatus, cleanErr))
    ) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'UNAVAILABLE',
        hardStop: true,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Account/auth/credit refusal (hard-stop): ${cleanErr}`,
      };
    }

    // Provider explicitly rejects tool schema / unsupported parameter -> UNSUPPORTED
    if (!loopRes.ok && (httpStatus === 400 || httpStatus === 422) && /unsupported_parameter|tools?\s+not\s+supported/i.test(cleanErr)) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'UNSUPPORTED',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Provider rejected tool schema: ${cleanErr}`,
      };
    }

    // Harness-side bug (malformed request 400/422, MCP client crash, exit 2)
    if (!loopRes.ok && loopRes.exitCode === 2) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'HARNESS_BUG',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Harness error (${loopRes.errorCode ?? 'exit 2'}): ${cleanErr}`,
      };
    }

    // Transient upstream outage (503/529/timeout) -> UNAVAILABLE
    if (!loopRes.ok) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'UNAVAILABLE',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Upstream unavailable (${loopRes.errorCode ?? `exit ${loopRes.exitCode}`}): ${cleanErr}`,
      };
    }

    // Verify zero silent model substitution AND require that the target cell.model itself was observed
    const allowedModels = new Set([cell.model, ...cell.utilityModels.map((m) => m.split(':').slice(1).join(':'))]);
    const foreign = loopRes.observedModelIds.filter(
      (obs) => ![...allowedModels].some((allowed) => matchesExpectedModel(obs, allowed)),
    );
    if (foreign.length > 0) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'HARNESS_BUG',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Silent model substitution detected: expected ${cell.model}, observed ${foreign.join(', ')}`,
      };
    }
    const sawTargetModel = loopRes.observedModelIds.some((obs) => matchesExpectedModel(obs, cell.model));
    if (!sawTargetModel) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'HARNESS_BUG',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `Target model ${cell.model} was never observed in provider responses (observed: ${loopRes.observedModelIds.join(', ') || 'none'})`,
      };
    }

    // Verify real 2-turn tool-result round-trip landed AND ended cleanly with the returned requestId
    if (!readRequestCalled || loopRes.steps < 2 || loopRes.exhaustedSteps || !loopRes.finalText.includes(opts.world.requestId)) {
      return {
        cellId: cell.cellId,
        modelId: cell.modelId,
        harness: cell.harness,
        status: 'HARNESS_BUG',
        hardStop: false,
        toolExposure: cell.toolExposure,
        readRequestCalled,
        steps: loopRes.steps,
        observedModelIds: loopRes.observedModelIds,
        reason: `2-turn MCP tool-result round trip incomplete (readRequestCalled=${readRequestCalled}, steps=${loopRes.steps}, exhaustedSteps=${Boolean(loopRes.exhaustedSteps)}, requestIdEchoed=${loopRes.finalText.includes(opts.world.requestId)})`,
      };
    }

    return {
      cellId: cell.cellId,
      modelId: cell.modelId,
      harness: cell.harness,
      status: 'SUPPORTED_VERIFIED',
      hardStop: false,
      toolExposure: cell.toolExposure,
      readRequestCalled: true,
      steps: loopRes.steps,
      observedModelIds: loopRes.observedModelIds,
      reason: '2-turn MCP tool-result round trip verified with exact model ID',
    };
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight budget guard refused request: ${err.message}`);
    }
    throw err;
  } finally {
    srv?.stop();
    paidGuard?.uninstall();
    paidRun?.close();
  }
}

export const DEFAULT_PREFLIGHT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export interface HarnessPreflightFingerprint {
  pinned_version: string;
  checkout_digest: string;
}

export interface PreflightReceiptCell {
  cell_id: string;
  model_id: string;
  harness: string;
  status: CompatibilityStatus;
  read_request_called?: boolean;
  steps?: number;
  observed_model_ids?: string[];
  hard_stop?: boolean;
  reason?: string;
}

export interface PreflightLedgerAttestation {
  path: string;
  requests: number;
  runners: string[];
  sha256: string;
}

export interface PreflightReceipt {
  schema_version: 1;
  generated_at: string;
  tree_sha256?: string;
  harness_provenance?: Record<string, HarnessPreflightFingerprint>;
  preflight_ledger?: PreflightLedgerAttestation;
  provider_gate: {
    ok: boolean;
    hardStop: boolean;
    checked_providers: string[];
    checked_models: string[];
    hardStopReasons: string[];
  };
  cells: PreflightReceiptCell[];
}

export function computePreflightLedgerEvidence(
  preflightLedgerPath: string,
  limitEntries?: number,
): { requests: number; runners: string[]; sha256: string } {
  const canonical = ledgerPaths(preflightLedgerPath).ledger;
  if (!existsSync(canonical)) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight ledger not found at ${canonical}; run "bun run knowing-doing preflight --live" to generate an attested receipt`,
    );
  }
  let db: Database | null = null;
  try {
    db = new Database(canonical, { readonly: true });
    db.exec('PRAGMA busy_timeout = 20000');
    const format = db.query("SELECT value FROM ledger_meta WHERE key = 'format'").get() as { value?: string } | null;
    if (format?.value !== 'brainbench-budget-ledger') {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight ledger (${canonical}) is not a valid SQLite budget ledger`);
    }
    const leaseMeta = db.query("SELECT value FROM ledger_meta WHERE key = 'lease_ledger'").get() as { value?: string } | null;
    if (leaseMeta?.value === '1') {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight ledger (${canonical}) cannot be a lease ledger`);
    }
    const entries =
      limitEntries !== undefined
        ? (db
            .query('SELECT seq, run_id, description, status FROM entries ORDER BY seq LIMIT ?')
            .all(limitEntries) as Array<{ seq: number; run_id: string; description: string; status: string }>)
        : (db
            .query('SELECT seq, run_id, description, status FROM entries ORDER BY seq')
            .all() as Array<{ seq: number; run_id: string; description: string; status: string }>);
    const runIds = [...new Set(entries.map((e) => e.run_id))].sort();
    const runs: Array<{ run_id: string; runner: string }> = [];
    for (const rid of runIds) {
      const row = db.query('SELECT run_id, runner FROM runs WHERE run_id = ?').get(rid) as {
        run_id: string;
        runner: string;
      } | null;
      if (row) runs.push(row);
    }
    const sha256 = createHash('sha256')
      .update(JSON.stringify({ runs, entries }), 'utf8')
      .digest('hex');
    const runners = [...new Set(runs.map((r) => r.runner))].sort();
    return { requests: entries.length, runners, sha256 };
  } catch (err) {
    if (err instanceof RunnerError) throw err;
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `failed to read preflight ledger (${canonical}): ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    db?.close();
  }
}

export function computeHarnessPreflightFingerprint(
  harness: string,
  repoRoot: string,
): HarnessPreflightFingerprint {
  const pinned = PINNED_HARNESSES.find((h) => h.name === harness);
  const pinnedVersion = pinned?.pinnedVersion ?? 'unknown';
  const manifestProv = checkoutProvenance(harness, repoRoot);
  if (manifestProv) {
    return { pinned_version: pinnedVersion, checkout_digest: manifestProv.digest };
  }
  const fallbackCandidates = [
    'Dockerfile',
    'adapter.sh',
    'capture.sh',
    'compose.openai.yaml',
    'compose.yaml',
    'config/core.env',
    'pin.json',
    'prepare.sh',
    'qm-api.mjs',
    'qm-directory.mjs',
    'slack-event-key.mjs',
  ];
  const lines: string[] = [];
  for (const rel of fallbackCandidates) {
    const abs = join(repoRoot, 'harnesses', harness, rel);
    if (!existsSync(abs)) continue;
    const h = createHash('sha256').update(readFileSync(abs)).digest('hex');
    lines.push(`${h}  harnesses/${harness}/${rel}`);
  }
  if (lines.length === 0) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `cannot compute checkout provenance for harness ${JSON.stringify(harness)} under ${repoRoot}`,
    );
  }
  const digest = createHash('sha256').update(lines.join('\n') + '\n', 'utf8').digest('hex');
  return { pinned_version: pinnedVersion, checkout_digest: digest };
}

export function writePreflightReceipt(
  outPath: string,
  providerGate: ProviderGateResult,
  cellResults: TwoTurnPreflightCellResult[],
  meta?: { treeSha256?: string; repoRoot?: string; preflightLedgerPath?: string },
): PreflightReceipt {
  const okAnswers = providerGate.answers.filter((a) => a.ok);
  const checkedProviders = [
    ...new Set(
      okAnswers
        .map((a) => String(a.provider ?? '').trim())
        .filter((p) => p.length > 0),
    ),
  ].sort();
  const checkedModels = [
    ...new Set(
      okAnswers
        .map((a) => {
          const p = String(a.provider ?? '').trim();
          const m = String(a.model ?? '').trim();
          return p && m ? `${p}:${m}` : '';
        })
        .filter((id) => id.length > 0),
    ),
  ].sort();

  const cellHardStops = cellResults.filter((r) => r.hardStop);
  const anyHardStop = Boolean(providerGate.hardStop || cellHardStops.length > 0);
  const hardStopReasons = [
    ...providerGate.hardStopReasons,
    ...cellHardStops.map((r) => `${r.cellId}: ${r.reason}`),
  ];

  let harnessProvenanceMap: Record<string, HarnessPreflightFingerprint> | undefined;
  if (meta?.repoRoot) {
    const harnesses = [...new Set(cellResults.map((r) => r.harness))].sort();
    harnessProvenanceMap = {};
    for (const h of harnesses) {
      harnessProvenanceMap[h] = computeHarnessPreflightFingerprint(h, meta.repoRoot);
    }
  }

  let ledgerAttestation: PreflightLedgerAttestation | undefined;
  if (meta?.preflightLedgerPath) {
    const canonicalLedger = ledgerPaths(meta.preflightLedgerPath).ledger;
    if (existsSync(canonicalLedger)) {
      const ev = computePreflightLedgerEvidence(canonicalLedger);
      if (ev.requests > 0) {
        ledgerAttestation = {
          path: canonicalLedger,
          requests: ev.requests,
          runners: ev.runners,
          sha256: ev.sha256,
        };
      }
    }
  }

  const receipt: PreflightReceipt = {
    schema_version: 1,
    generated_at: new Date().toISOString(),
    ...(meta?.treeSha256 ? { tree_sha256: meta.treeSha256 } : {}),
    ...(harnessProvenanceMap && Object.keys(harnessProvenanceMap).length > 0
      ? { harness_provenance: harnessProvenanceMap }
      : {}),
    ...(ledgerAttestation ? { preflight_ledger: ledgerAttestation } : {}),
    provider_gate: {
      ok: Boolean(providerGate.ok && !anyHardStop),
      hardStop: anyHardStop,
      checked_providers: checkedProviders,
      checked_models: checkedModels,
      hardStopReasons,
    },
    cells: cellResults.map((r) => ({
      cell_id: r.cellId,
      model_id: r.modelId,
      harness: r.harness,
      status: r.status,
      read_request_called: r.readRequestCalled,
      steps: r.steps,
      observed_model_ids: [...r.observedModelIds],
      ...(r.hardStop ? { hard_stop: true, reason: r.reason } : {}),
    })),
  };
  const resolved = resolve(outPath);
  mkdirSync(dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  renameSync(tmp, resolved);
  return receipt;
}

export function verifyPreflightReceipt(
  receiptPath: string,
  supportedCells: MatrixCell[],
  opts?: {
    treeSha256?: string;
    repoRoot?: string;
    maxAgeMs?: number;
    nowMs?: number;
    boundReceiptSha256?: string;
    requireLedgerAttestation?: boolean;
  },
): {
  receipt: PreflightReceipt;
  sha256: string;
  verifiedCellIds: string[];
  verifiedHarnessProvenance: Record<string, HarnessPreflightFingerprint> | null;
} {
  const resolved = resolve(receiptPath);
  if (!existsSync(resolved)) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt not found at ${resolved}; run provider-probe and 2-turn MCP preflight first and pass --preflight-receipt <path>`,
    );
  }
  let raw: string;
  let parsed: unknown;
  try {
    raw = readFileSync(resolved, 'utf8');
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) is unreadable or invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) must be a JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema_version !== 1) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) has unsupported schema_version ${JSON.stringify(obj.schema_version)} (expected 1)`,
    );
  }
  if (typeof obj.generated_at !== 'string' || obj.generated_at.trim().length === 0) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) is missing a valid ISO-8601 generated_at timestamp`);
  }
  const generatedMs = Date.parse(obj.generated_at);
  if (!Number.isFinite(generatedMs)) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) has unparseable generated_at ${JSON.stringify(obj.generated_at)}`);
  }
  const sha256 = createHash('sha256').update(raw, 'utf8').digest('hex');
  const isBoundResumeReceipt = Boolean(opts?.boundReceiptSha256 && opts.boundReceiptSha256 === sha256);
  const nowMs = opts?.nowMs ?? Date.now();
  const maxAgeMs = opts?.maxAgeMs ?? DEFAULT_PREFLIGHT_MAX_AGE_MS;
  if (generatedMs > nowMs + 60_000) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) generated_at (${obj.generated_at}) is in the future`);
  }
  if (!isBoundResumeReceipt && nowMs - generatedMs > maxAgeMs) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) generated_at (${obj.generated_at}) is older than the ${Math.round(maxAgeMs / 3_600_000)}h preflight TTL; re-run preflight before launching`,
    );
  }
  if (opts?.treeSha256 !== undefined) {
    if (typeof obj.tree_sha256 !== 'string' || obj.tree_sha256 !== opts.treeSha256) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `preflight receipt (${resolved}) tree_sha256 (${JSON.stringify(obj.tree_sha256 ?? null)}) does not match current benchmark tree ${opts.treeSha256.slice(0, 12)}`,
      );
    }
  }
  const pg = obj.provider_gate as Record<string, unknown> | undefined;
  if (!pg || typeof pg !== 'object' || Array.isArray(pg)) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) is missing provider_gate`);
  }
  if (pg.hardStop === true) {
    const reasons = Array.isArray(pg.hardStopReasons) ? pg.hardStopReasons.map(String).join('; ') : 'provider account refusal';
    throw new RunnerError(
      'HE-PROVIDER-001',
      `preflight receipt (${resolved}) recorded a provider account hard stop: ${reasons}`,
    );
  }
  if (!Array.isArray(obj.cells)) {
    throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) is missing cells array`);
  }
  const cellById = new Map<string, PreflightReceiptCell>();
  const hardStoppedCells: string[] = [];
  for (const rawCell of obj.cells) {
    if (
      !rawCell ||
      typeof rawCell !== 'object' ||
      Array.isArray(rawCell) ||
      typeof (rawCell as Record<string, unknown>).cell_id !== 'string' ||
      typeof (rawCell as Record<string, unknown>).model_id !== 'string' ||
      typeof (rawCell as Record<string, unknown>).harness !== 'string' ||
      typeof (rawCell as Record<string, unknown>).status !== 'string'
    ) {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) contains a malformed cell record`);
    }
    const c = rawCell as PreflightReceiptCell;
    if (c.hard_stop === true) {
      hardStoppedCells.push(c.reason ? `${c.cell_id}: ${c.reason}` : c.cell_id);
    }
    if (cellById.has(c.cell_id)) {
      throw new RunnerError('HE-KD-PREFLIGHT-001', `preflight receipt (${resolved}) contains duplicate cell_id ${JSON.stringify(c.cell_id)}`);
    }
    cellById.set(c.cell_id, c);
  }
  if (hardStoppedCells.length > 0) {
    throw new RunnerError(
      'HE-PROVIDER-001',
      `preflight receipt (${resolved}) recorded a 2-turn provider hard stop: ${hardStoppedCells.join('; ')}`,
    );
  }
  if (pg.ok !== true) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) provider_gate did not pass (ok=${JSON.stringify(pg.ok)})`,
    );
  }
  if (
    !Array.isArray(pg.checked_providers) ||
    pg.checked_providers.length === 0 ||
    !pg.checked_providers.every((p) => typeof p === 'string' && p.length > 0)
  ) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) provider_gate.checked_providers must be a non-empty string array`,
    );
  }
  if (
    !Array.isArray(pg.checked_models) ||
    pg.checked_models.length === 0 ||
    !pg.checked_models.every((m) => typeof m === 'string' && m.includes(':'))
  ) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) provider_gate.checked_models must be a non-empty array of provider:model IDs`,
    );
  }
  const checkedProviders = new Set(pg.checked_providers as string[]);
  const checkedModels = new Set(pg.checked_models as string[]);
  const requiredProviders = new Set<string>();
  const requiredModels = new Set<string>();
  for (const c of supportedCells) {
    requiredModels.add(c.modelId);
    const primary = c.modelId.split(':')[0];
    if (primary) requiredProviders.add(primary);
    for (const u of c.utilityModels) {
      requiredModels.add(u);
      const up = u.split(':')[0];
      if (up) requiredProviders.add(up);
    }
  }
  const missingProviders = [...requiredProviders].filter((p) => !checkedProviders.has(p));
  if (missingProviders.length > 0) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) did not verify provider_gate for required provider(s): ${missingProviders.join(', ')}`,
    );
  }
  const missingModels = [...requiredModels].filter((m) => !checkedModels.has(m));
  if (missingModels.length > 0) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) did not verify provider_gate for required model(s): ${missingModels.join(', ')}`,
    );
  }
  const unverified: string[] = [];
  for (const c of supportedCells) {
    const rec = cellById.get(c.cellId);
    if (!rec) {
      unverified.push(`${c.cellId} (missing)`);
    } else if (rec.model_id !== c.modelId || rec.harness !== c.harness) {
      unverified.push(`${c.cellId} (mismatched model/harness)`);
    } else if (rec.status !== 'SUPPORTED_VERIFIED') {
      unverified.push(`${c.cellId} (status=${rec.status})`);
    } else if (rec.read_request_called === false || (typeof rec.steps === 'number' && rec.steps < 2)) {
      unverified.push(`${c.cellId} (incomplete 2-turn MCP round trip)`);
    } else if (Array.isArray(rec.observed_model_ids) && rec.observed_model_ids.length === 0) {
      unverified.push(`${c.cellId} (empty observed_model_ids)`);
    } else if (
      opts?.requireLedgerAttestation &&
      (rec.read_request_called !== true ||
        typeof rec.steps !== 'number' ||
        rec.steps < 2 ||
        !Array.isArray(rec.observed_model_ids) ||
        rec.observed_model_ids.length === 0)
    ) {
      unverified.push(`${c.cellId} (missing 2-turn MCP execution evidence)`);
    }
  }
  if (unverified.length > 0) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight receipt (${resolved}) lacks SUPPORTED_VERIFIED 2-turn MCP proof for: ${unverified.join(', ')}`,
    );
  }
  if (opts?.requireLedgerAttestation) {
    const pl = obj.preflight_ledger as Record<string, unknown> | undefined;
    if (
      !pl ||
      typeof pl !== 'object' ||
      Array.isArray(pl) ||
      typeof pl.path !== 'string' ||
      pl.path.length === 0 ||
      typeof pl.requests !== 'number' ||
      !Number.isInteger(pl.requests) ||
      pl.requests < 1 ||
      !Array.isArray(pl.runners) ||
      !pl.runners.includes('launch-preflight') ||
      typeof pl.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/i.test(pl.sha256)
    ) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `preflight receipt (${resolved}) is missing verifiable preflight_ledger attestation; generate it via "bun run knowing-doing preflight --live --budget-ledger <path> --preflight-receipt <path>"`,
      );
    }
    const liveEvidence = computePreflightLedgerEvidence(pl.path, pl.requests);
    if (
      liveEvidence.requests !== pl.requests ||
      !liveEvidence.runners.includes('launch-preflight') ||
      liveEvidence.sha256 !== pl.sha256
    ) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `preflight receipt (${resolved}) preflight_ledger attestation does not match SQLite ledger ${pl.path}; re-run "bun run knowing-doing preflight --live"`,
      );
    }
  }
  let verifiedHarnessProvenance: Record<string, HarnessPreflightFingerprint> | null = null;
  if (opts?.repoRoot !== undefined) {
    const prov = obj.harness_provenance;
    if (!prov || typeof prov !== 'object' || Array.isArray(prov)) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `preflight receipt (${resolved}) is missing harness_provenance map`,
      );
    }
    const provMap = prov as Record<string, unknown>;
    const requiredHarnesses = [...new Set(supportedCells.map((c) => c.harness))].sort();
    verifiedHarnessProvenance = {};
    for (const h of requiredHarnesses) {
      const rec = provMap[h] as Record<string, unknown> | undefined;
      if (
        !rec ||
        typeof rec !== 'object' ||
        Array.isArray(rec) ||
        typeof rec.pinned_version !== 'string' ||
        typeof rec.checkout_digest !== 'string'
      ) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `preflight receipt (${resolved}) is missing valid harness_provenance for ${h}`,
        );
      }
      const expected = computeHarnessPreflightFingerprint(h, opts.repoRoot);
      if (rec.pinned_version !== expected.pinned_version || rec.checkout_digest !== expected.checkout_digest) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `preflight receipt (${resolved}) harness_provenance for ${h} (${rec.pinned_version}/${rec.checkout_digest.slice(0, 12)}) does not match checkout (${expected.pinned_version}/${expected.checkout_digest.slice(0, 12)})`,
        );
      }
      verifiedHarnessProvenance[h] = {
        pinned_version: rec.pinned_version,
        checkout_digest: rec.checkout_digest,
      };
    }
  }
  const verifiedCellIds = [...new Set(supportedCells.map((c) => c.cellId))].sort();
  return {
    receipt: parsed as PreflightReceipt,
    sha256,
    verifiedCellIds,
    verifiedHarnessProvenance,
  };
}

export type { ProbeTarget };
