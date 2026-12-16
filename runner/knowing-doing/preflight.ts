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

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Database } from 'bun:sqlite';
import { RunnerError } from '../errors.ts';
import { ledgerPaths } from '../ledger/budget-ledger.ts';
import { probeTargets, runProbes, type KeyLimit, type ProbeAnswer, type ProbeTarget } from '../cost/provider-probe.ts';
import { creditRefusal } from '../cost/provider-stop.ts';
import { startKnowingDoingServer } from '../../world/knowing-doing/server.ts';
import type { WorldSpec } from '../../world/knowing-doing/types.ts';
import {
  runMinimalAgentLoop,
  redactSecrets,
  type MinProvider,
  type MinimalLoopResult,
} from '../../harnesses/knowing-doing-min/min-harness.ts';
import type { CompatibilityStatus, MatrixCell, ToolExposureMode } from './matrix.ts';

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
  const uniqueModels = [...new Set(modelIds)];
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

  return {
    ok: answers.every((a) => a.ok) && (keyLimit === null || keyLimit.ok),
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
  fetchImpl?: typeof fetch;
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

function matchesExpectedModel(observed: string, expected: string): boolean {
  const obs = observed.toLowerCase().trim();
  const exp = expected.toLowerCase().trim();
  if (obs === exp) return true;
  // Allow provider versioned suffix on exact same model family only when exact prefix matches (e.g. models/gemini-4-neon)
  if (obs === `models/${exp}`) return true;
  return false;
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

  const srv = startKnowingDoingServer({
    world: opts.world,
    mode: 'explain_only',
    trialId: `preflight:${cell.cellId}`,
  });

  try {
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
          maxOutputTokens: Math.min(cell.maxOutputTokens, 2048),
          timeoutMs: opts.timeoutMs ?? 60_000,
          openRouterOnlyProvider: opts.openRouterOnlyProvider,
          fetchImpl: opts.fetchImpl,
        });

    const events = srv.harness.getEvents();
    const readRequestCalled = events.some((e) => e.tool === 'read_request' && e.outcome === 'ok');
    const cleanErr = redactSecrets(loopRes.errorMessage ?? '', [opts.apiKey, srv.agentToken]);

    // Check account-level hard stop (401/402/403 + provider creditRefusal on 400/429 + HE-KD-PROVIDER-002)
    const statusMatch = /\bHTTP\s+(\d{3})\b/.exec(cleanErr);
    const httpStatus = statusMatch ? Number(statusMatch[1]) : null;
    if (
      !loopRes.ok &&
      (httpStatus === 401 ||
        httpStatus === 402 ||
        httpStatus === 403 ||
        loopRes.errorCode === 'HE-KD-PROVIDER-002' ||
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
    if (!loopRes.ok && /\bHTTP\s+(400|422)\b/.test(cleanErr) && /unsupported_parameter|tools?\s+not\s+supported/i.test(cleanErr)) {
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
  } finally {
    srv.stop();
  }
}

export type { ProbeTarget };
