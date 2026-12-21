/**
 * Dual-model worst-case per-request reservation calculator (anthropic:claude-opus-5-5
 * + openai:gpt-6.3-astra with >272K long-prompt tier), parameterized 4-cell enforceable
 * Stage-1 ceiling model, and fail-closed Stage-1 live proxy launcher.
 */

import { resolve } from 'node:path';
import {
  FORBIDDEN_LIVE_MOCK_ENV_VARS,
  INPUT_TOKEN_FRAMING_MARGIN,
  STAGE0_LIVE_AUTH_TOKEN_ENV,
  STAGE0_PAID_CALLS_LOCKED,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  assertValidEnforcementBinding,
  ceilMicroUsd,
  computeAnthropicRequestUpperBound,
  computeOpenAiResponsesRequestUpperBound,
  getPricingTableIdentity,
  lookupStrictModelPrice,
  roundMicroUsd,
  startUdsProxyBridge,
  type LiveStage0AdapterLaunchEnv,
  type UdsProxyBridge,
} from '../stage0-cost-guard/index.ts';
import {
  STAGE1_MODEL_PROFILES,
  STAGE1_PAID_CALLS_LOCKED,
  STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
  STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
  type PerModelRequestUpperBoundRow,
  type Stage1BudgetModelOutput,
  type Stage1BudgetScenarioInput,
  type Stage1Provider,
} from './types.ts';

const SAMPLE_BODY_SIZES: ReadonlyArray<[string, number]> = [
  ['16KiB', 16_384],
  ['64KiB', 65_536],
  ['256KiB', 262_144],
  ['300KiB_long_tier', 307_200],
];

function makeExactSizedRequestBody(modelId: string, maxOutputTokens: number, targetBytes: number): string {
  const isOpenAi = modelId.startsWith('openai:');
  const modelName = modelId.slice(modelId.indexOf(':') + 1);
  const base = isOpenAi
    ? JSON.stringify({ model: modelName, store: false, max_output_tokens: maxOutputTokens, reasoning: { effort: 'high' }, input: 'X' })
    : JSON.stringify({ model: modelName, max_tokens: maxOutputTokens, messages: [{ role: 'user', content: 'X' }] });
  const pad = Math.max(0, targetBytes - Buffer.byteLength(base, 'utf8'));
  return base.replace('"X"', '"' + 'a'.repeat(1 + pad) + '"');
}

export function computePerRequestWorstCaseTable(
  models: readonly string[] = STAGE1_MODEL_PROFILES.map((m) => m.modelId),
  maxOutputTokens: number = STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
): PerModelRequestUpperBoundRow[] {
  return models.map((modelId) => {
    const pricing = lookupStrictModelPrice(modelId);
    const stdDearestIn = Math.max(pricing.input, pricing.cache_write ?? 0, pricing.cache_read ?? 0);
    const maxOutStdUsd = ceilMicroUsd((maxOutputTokens * pricing.output) / 1_000_000);

    const lp = pricing.long_prompt ?? null;
    const longTier = lp
      ? {
          threshold_tokens: lp.threshold_tokens,
          input: lp.input,
          dearest_input: Math.max(lp.input, lp.cache_write ?? 0, lp.cache_read ?? 0),
          output: lp.output,
          cache_read: lp.cache_read ?? lp.input,
          cache_write: lp.cache_write ?? null,
        }
      : null;
    const maxOutLongUsd = longTier ? ceilMicroUsd((maxOutputTokens * longTier.output) / 1_000_000) : null;

    const sampleBounds: Record<string, number> = {};
    for (const [label, targetBytes] of SAMPLE_BODY_SIZES) {
      const body = makeExactSizedRequestBody(modelId, maxOutputTokens, targetBytes);
      const bound = modelId.startsWith('openai:')
        ? computeOpenAiResponsesRequestUpperBound(body, { allowedModels: [modelId], maxOutputTokensPerCall: maxOutputTokens })
        : computeAnthropicRequestUpperBound(body, { allowedModels: [modelId], maxOutputTokensPerCall: maxOutputTokens });
      sampleBounds[label] = bound.maxPossibleCallUsd;
    }

    return {
      model_id: modelId,
      standard_rates_per_mtok: {
        input: pricing.input,
        dearest_input: stdDearestIn,
        output: pricing.output,
        cache_read: pricing.cache_read ?? pricing.input,
        cache_write: pricing.cache_write ?? null,
      },
      long_prompt_tier: longTier,
      max_output_tokens: maxOutputTokens,
      max_output_only_standard_usd: maxOutStdUsd,
      max_output_only_long_usd: maxOutLongUsd,
      formula_standard: `ceil_micro(((utf8_bytes + ${INPUT_TOKEN_FRAMING_MARGIN}) * $${stdDearestIn.toFixed(2)} + max_output_tokens * $${pricing.output.toFixed(2)}) / 1_000_000)`,
      formula_long: longTier
        ? `ceil_micro(((utf8_bytes + ${INPUT_TOKEN_FRAMING_MARGIN}) * $${longTier.dearest_input.toFixed(2)} + max_output_tokens * $${longTier.output.toFixed(2)}) / 1_000_000) [when bounded_input > ${longTier.threshold_tokens}]`
        : null,
      sample_bounds_usd: sampleBounds,
    };
  });
}

export function computeStage1BudgetModel(input: Stage1BudgetScenarioInput): Stage1BudgetModelOutput {
  const maxOutputTokens = input.maxOutputTokensPerCall ?? STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS;
  const timeoutSeconds = input.timeoutSeconds ?? STAGE1_SYMMETRIC_TIMEOUT_SECONDS;
  const maxTaskRetries = input.maxTaskRetries ?? 0;
  if (!input.cells.length) throw new Error('at least one cell is required');

  const priceId = getPricingTableIdentity();
  const uniqueModels = [...new Set(input.cells.map((c) => c.modelId))];
  const perModelBounds = computePerRequestWorstCaseTable(uniqueModels, maxOutputTokens);

  let blindTotal = 0;
  let controlTotal = 0;
  let evaluatedSessions = 0;
  let evaluatedCasesWorstCase = 0;
  const cellRows: Stage1BudgetModelOutput['cells'] = [];

  for (const c of input.cells) {
    lookupStrictModelPrice(c.modelId);
    const cases = c.blindDefectCount + c.cleanControlCount;
    const cellWorst = roundMicroUsd(cases * c.perCaseCapUsd);
    blindTotal += c.blindDefectCount;
    controlTotal += c.cleanControlCount;
    evaluatedSessions += cases;
    evaluatedCasesWorstCase = roundMicroUsd(evaluatedCasesWorstCase + cellWorst);
    cellRows.push({
      cell_id: c.cellId,
      model_id: c.modelId,
      arm: c.arm,
      cases,
      blind_defects: c.blindDefectCount,
      clean_controls: c.cleanControlCount,
      per_case_cap_usd: c.perCaseCapUsd,
      cell_worst_case_usd: cellWorst,
    });
  }

  const preflightMode = input.preflightMode ?? 'per_cell';
  const maxTurns = input.maxTurnsPerCase ?? 60;
  let preflightsWorst = 0;
  const preflightTargets = preflightMode === 'per_cell' ? input.cells.map((c) => c.modelId) : uniqueModels;
  for (const m of preflightTargets) {
    const pf = input.preflightCapUsdByModel[m];
    if (typeof pf !== 'number' || !Number.isFinite(pf) || pf < 0) {
      throw new Error(`missing preflightCapUsdByModel for ${m}`);
    }
    preflightsWorst = roundMicroUsd(preflightsWorst + pf);
  }

  const worstCaseApiTotal = roundMicroUsd(evaluatedCasesWorstCase + preflightsWorst);
  const taskRetryReserve = roundMicroUsd(evaluatedCasesWorstCase * maxTaskRetries);
  const reviewUsd = roundMicroUsd(input.reviewBudgetUsd);
  const capyVmUsd = roundMicroUsd(input.capyVmRuntimeUsd);
  const dockerUsd = roundMicroUsd(input.dockerComputeUsd);
  const infraTotal = roundMicroUsd(capyVmUsd + dockerUsd);
  const restartCrashUsd = roundMicroUsd(input.restartCrashAllowanceUsd ?? 0);
  const outstandingPriorUsd = roundMicroUsd(input.outstandingPriorChargesUsd ?? 0);
  const carryBuf = roundMicroUsd(input.outstandingCarryBufferUsd);
  const contingency = roundMicroUsd(input.contingencyBufferUsd);
  const hardSum = roundMicroUsd(
    worstCaseApiTotal + taskRetryReserve + reviewUsd + infraTotal + restartCrashUsd + outstandingPriorUsd + carryBuf,
  );
  const enforceableCeiling = roundMicroUsd(hardSum + contingency);

  const vmExpRate = input.vmExpectedHourlyRateUsd ?? 0.2;
  const vmResRate = input.vmReserveHourlyRateUsd ?? 0.5;
  const vmExpHours = input.expectedVmHours ?? 0;
  const vmMaxHours = input.maxVmHours ?? (vmResRate > 0 ? roundMicroUsd(infraTotal / vmResRate) : 0);
  const vmExpUsd = roundMicroUsd(vmExpHours * vmExpRate);
  const expectedApi = input.expectedApiUsd !== undefined ? roundMicroUsd(input.expectedApiUsd) : null;

  return {
    schema: 'stage1-budget-model/1',
    scenario_name: input.scenarioName,
    stage1_paid_calls_locked: STAGE1_PAID_CALLS_LOCKED,
    stage0_paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
    stage0_carryover_usd: 0,
    pricing_table_file: priceId.file,
    pricing_table_sha256: priceId.sha256,
    symmetric_timeout_seconds: timeoutSeconds,
    symmetric_max_output_tokens: maxOutputTokens,
    symmetric_max_turns_per_case: maxTurns,
    counts: {
      cell_count: input.cells.length,
      blind_defects_total: blindTotal,
      clean_controls_total: controlTotal,
      evaluated_sessions: evaluatedSessions,
      preflight_sessions: preflightTargets.length,
      total_sessions: evaluatedSessions + preflightTargets.length,
    },
    vm_tariff: {
      expected_hourly_rate_usd: vmExpRate,
      reserve_hourly_rate_usd: vmResRate,
      expected_vm_hours: vmExpHours,
      max_vm_hours: vmMaxHours,
      expected_vm_usd: vmExpUsd,
      max_vm_cap_usd: infraTotal,
    },
    per_model_request_bounds: perModelBounds,
    cells: cellRows,
    expected_summary_usd: {
      expected_api_usd: expectedApi,
      expected_vm_usd: vmExpUsd,
      expected_all_in_usd: expectedApi !== null ? roundMicroUsd(expectedApi + vmExpUsd) : null,
    },
    components_usd: {
      evaluated_cases_worst_case_usd: evaluatedCasesWorstCase,
      preflights_worst_case_usd: preflightsWorst,
      worst_case_api_total_usd: worstCaseApiTotal,
      task_retry_reserve_usd: taskRetryReserve,
      transport_retries_incremental_usd: 0,
      review_budget_usd: reviewUsd,
      capy_vm_runtime_usd: capyVmUsd,
      docker_compute_usd: dockerUsd,
      infra_total_usd: infraTotal,
      restart_crash_allowance_usd: restartCrashUsd,
      outstanding_prior_charges_usd: outstandingPriorUsd,
      outstanding_carry_buffer_usd: carryBuf,
      enforceable_sum_before_unallocated_buffer_usd: hardSum,
      contingency_buffer_usd: contingency,
      enforceable_ceiling_usd: enforceableCeiling,
    },
    invariant: 'settled + unresolved + preflights + review + infra (Capy VM + Docker) + restart_allowance + outstanding_prior <= enforceable_ceiling_usd',
    invariant_holds: hardSum <= enforceableCeiling + 1e-9,
  };
}

export interface LiveStage1LaunchConfig {
  socketPath: string;
  upstreamPort: number;
  upstreamHost?: '127.0.0.1';
  slotId: string;
  provider: Stage1Provider;
  modelName: string;
  authorizationToken?: string;
  stage0ApprovalCarryover?: boolean;
  enforcement: {
    enforcer: Stage0CostEnforcer;
    caseId: string;
    isPreflight?: boolean;
    allowOfflineLoopbackMock?: false;
    authorizationToken?: string;
    maxBodyBytes?: number;
  };
  adapterEnv?: LiveStage0AdapterLaunchEnv;
}

const VALID_SLOT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function resolveStage1AllowedPaths(provider: Stage1Provider, slotId: string): string[] {
  if (provider === 'anthropic') return [`/${slotId}/anthropic/v1/messages`];
  return [`/${slotId}/openai/v1/responses`];
}

export async function launchLiveStage1Proxy(
  config: LiveStage1LaunchConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UdsProxyBridge> {
  if (!config || typeof config !== 'object') {
    throw new Stage0IntegrityError('HE-STAGE0-ENFORCEMENT-REQUIRED', 'Stage-1 live launch config is required.');
  }
  if (config.stage0ApprovalCarryover === true) {
    throw new Stage0PaidCallsLockedError(
      'Stage-1 live proxy launch refused: Stage-0 approval/budget carryover is strictly forbidden (fresh Stage-1 approval required).',
      'HE-STAGE1-LOCKED-001',
    );
  }
  const bound = assertValidEnforcementBinding(config.enforcement);
  if (bound.status.stopped) {
    throw new Stage0StoppedError(
      bound.status.stop_code ?? 'HE-STAGE0-STOPPED',
      `Stage-1 live launch refused: enforcer is permanently STOPPED (${bound.status.stop_reason ?? 'unknown'}).`,
    );
  }

  const rawCfg = config as unknown as Record<string, unknown>;
  const rawEnf = config.enforcement as unknown as Record<string, unknown>;
  if (
    (rawEnf.allowOfflineLoopbackMock !== undefined && rawEnf.allowOfflineLoopbackMock !== false) ||
    (rawCfg.allowOfflineLoopbackMock !== undefined && rawCfg.allowOfflineLoopbackMock !== false) ||
    rawCfg.mode === 'offline' ||
    rawCfg.mockUpstream === true
  ) {
    throw new Stage0IntegrityError(
      'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
      'Stage-1 live launch refused: offline/mock mode is unconditionally forbidden.',
    );
  }
  for (const key of FORBIDDEN_LIVE_MOCK_ENV_VARS) {
    const val = env[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      throw new Stage0IntegrityError(
        'HE-STAGE0-LIVE-MOCK-FORBIDDEN',
        `Stage-1 live launch refused: forbidden mock env var ${key} is set.`,
      );
    }
  }

  if (!config.slotId || !VALID_SLOT_RE.test(config.slotId)) {
    throw new Stage0IntegrityError('HE-STAGE1-CONFIG-INVALID', `invalid slotId ${String(config.slotId)}`);
  }
  const canonicalModel = `${config.provider}:${config.modelName}`;
  lookupStrictModelPrice(canonicalModel);
  if (!bound.status.allowed_models.includes(canonicalModel)) {
    throw new Stage0IntegrityError(
      'HE-STAGE1-CONFIG-INVALID',
      `model ${canonicalModel} is not in enforcer allowed_models [${bound.status.allowed_models.join(', ')}]`,
    );
  }

  if (config.adapterEnv) {
    const maxOut = Number(config.adapterEnv.HE_MAX_OUTPUT_TOKENS);
    if (!Number.isInteger(maxOut) || maxOut !== STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS || maxOut > bound.status.max_output_tokens_per_call) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-CONFIG-INVALID',
        `HE_MAX_OUTPUT_TOKENS=${String(config.adapterEnv.HE_MAX_OUTPUT_TOKENS)} must equal symmetric ${STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS}`,
      );
    }
    const timeoutS = Number(config.adapterEnv.HE_TIME_BUDGET_S ?? config.adapterEnv.HE_TIMEOUT_SECONDS);
    if (!Number.isInteger(timeoutS) || timeoutS !== STAGE1_SYMMETRIC_TIMEOUT_SECONDS) {
      throw new Stage0IntegrityError(
        'HE-STAGE1-CONFIG-INVALID',
        `HE_TIME_BUDGET_S=${String(timeoutS)} must equal symmetric ${STAGE1_SYMMETRIC_TIMEOUT_SECONDS}s`,
      );
    }
  }

  if (STAGE1_PAID_CALLS_LOCKED || STAGE0_PAID_CALLS_LOCKED) {
    throw new Stage0PaidCallsLockedError(
      'Stage-1 live proxy launch refused: STAGE1_PAID_CALLS_LOCKED=true is active (0 sockets bound, 0 upstream requests dispatched).',
      'HE-STAGE1-LOCKED-001',
    );
  }

  const token = config.enforcement.authorizationToken ?? config.authorizationToken ?? env[STAGE0_LIVE_AUTH_TOKEN_ENV];
  if (typeof token !== 'string' || token.trim().length < 16) {
    throw new Stage0PaidCallsLockedError(
      'Stage-1 live proxy launch refused: missing valid >=16-char authorizationToken.',
      'HE-STAGE1-LOCKED-001',
    );
  }

  return startUdsProxyBridge({
    socketPath: resolve(config.socketPath),
    upstreamHost: '127.0.0.1',
    upstreamPort: config.upstreamPort,
    allowedPaths: resolveStage1AllowedPaths(config.provider, config.slotId),
    allowedMethods: ['POST'],
    enforcement: {
      enforcer: config.enforcement.enforcer,
      caseId: bound.caseId,
      isPreflight: config.enforcement.isPreflight,
      maxBodyBytes: config.enforcement.maxBodyBytes,
      authorizationToken: token.trim(),
      allowOfflineLoopbackMock: false,
    },
  });
}
