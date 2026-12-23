// 7-Model x 7-Harness Compatibility Matrix (34 supported / 15 explicit UNSUPPORTED)
// and itemized pre-run cost calculator backed by runner/pricing/model-pricing.ts
// and runner/infra.ts (zero duplicated pricing tables, zero silent model substitutes).

import {
  GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC,
  GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
  GEMINI_4_RUNAWAY_CEILING,
  computeContainerResources,
  type ContainerResourceSpec,
} from '../infra.ts';
import { canonicalLookup, priceOnDate, priceTableIdentity } from '../pricing/model-pricing.ts';

export type ModelId =
  | 'openai:gpt-6.3-astra'
  | 'anthropic:claude-opus-5-6'
  | 'anthropic:claude-fable-5-2'
  | 'google:gemini-4-neon'
  | 'google:gemini-4-carbon'
  | 'xai:grok-4.7'
  | 'openrouter:meta/muse-spark-1.3';

export type HarnessName =
  | 'knowing-doing-min'
  | 'claude-code'
  | 'codex'
  | 'pi'
  | 'openclaw'
  | 'hermes'
  | 'qm';

export type CompatibilityStatus =
  | 'SUPPORTED_VERIFIED'
  | 'UNSUPPORTED'
  | 'HARNESS_BUG'
  | 'UNAVAILABLE';

export type ToolExposureMode = 'direct' | 'deferred_tool_search';
export type NetworkIsolationMode = 'internal' | 'egress_allowlist';

export interface PinnedModelSpec {
  id: ModelId;
  provider: 'openai' | 'anthropic' | 'google' | 'xai' | 'openrouter';
  model: string;
  label: string;
  openRouterOnlyProvider?: string;
  xaiReasoningCeilingTokens?: number;
}

export interface PinnedHarnessSpec {
  name: HarnessName;
  pinnedVersion: string;
  isMinimalBaseline: boolean;
  supportedProviders: ReadonlyArray<PinnedModelSpec['provider']>;
  toolExposure: ToolExposureMode;
  networkMode: NetworkIsolationMode;
  nativeMaxOutputTokens: number;
  utilityModelsByProvider?: Partial<Record<PinnedModelSpec['provider'], readonly string[]>>;
  auxiliaryHousekeepingMultiplier: number;
}

export interface MatrixCell {
  cellId: string;
  modelId: ModelId;
  provider: PinnedModelSpec['provider'];
  model: string;
  harness: HarnessName;
  pinnedHarnessVersion: string;
  supported: boolean;
  unsupportedReason: string | null;
  status: CompatibilityStatus | 'CANDIDATE';
  toolExposure: ToolExposureMode;
  networkMode: NetworkIsolationMode;
  maxOutputTokens: number;
  timeoutSec: number;
  utilityModels: readonly string[];
  openRouterOnlyProvider?: string;
  openRouterAllowFallbacks: boolean;
  worstCaseReservationUsd: number;
  containerResources: ContainerResourceSpec;
}

export interface CellCostProjection {
  cellId: string;
  modelId: ModelId;
  harness: HarnessName;
  pairLowUsd: number;
  pairExpectedUsd: number;
  pairHighUsd: number;
  twoTurnPreflightUsd: number;
  worstCaseReservationUsd: number;
}

export const XAI_REASONING_CEILING_TOKENS = 500_000;

export const PINNED_MODELS: readonly PinnedModelSpec[] = [
  { id: 'openai:gpt-6.3-astra', provider: 'openai', model: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
  { id: 'anthropic:claude-opus-5-6', provider: 'anthropic', model: 'claude-opus-5-6', label: 'Opus 5.6' },
  { id: 'anthropic:claude-fable-5-2', provider: 'anthropic', model: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'google:gemini-4-neon', provider: 'google', model: 'gemini-4-neon', label: 'Gemini 4 Neon' },
  { id: 'google:gemini-4-carbon', provider: 'google', model: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
  {
    id: 'xai:grok-4.7',
    provider: 'xai',
    model: 'grok-4.7',
    label: 'Grok 4.7',
    xaiReasoningCeilingTokens: XAI_REASONING_CEILING_TOKENS,
  },
  {
    id: 'openrouter:meta/muse-spark-1.3',
    provider: 'openrouter',
    model: 'meta/muse-spark-1.3',
    label: 'Muse Spark 1.3',
    openRouterOnlyProvider: 'meta',
  },
];

export const PINNED_HARNESSES: readonly PinnedHarnessSpec[] = [
  {
    name: 'knowing-doing-min',
    pinnedVersion: '1.0.0',
    isMinimalBaseline: true,
    supportedProviders: ['openai', 'anthropic', 'google', 'xai', 'openrouter'],
    toolExposure: 'direct',
    networkMode: 'internal',
    nativeMaxOutputTokens: GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'claude-code',
    pinnedVersion: '2.1.312',
    isMinimalBaseline: false,
    supportedProviders: ['anthropic'],
    toolExposure: 'direct',
    networkMode: 'internal',
    nativeMaxOutputTokens: 128_000,
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'codex',
    pinnedVersion: '0.165.0',
    isMinimalBaseline: false,
    supportedProviders: ['openai'],
    toolExposure: 'direct',
    networkMode: 'internal',
    nativeMaxOutputTokens: 128_000,
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'pi',
    pinnedVersion: '1.5.0',
    isMinimalBaseline: false,
    supportedProviders: ['openai', 'anthropic', 'google', 'xai', 'openrouter'],
    toolExposure: 'direct',
    networkMode: 'internal',
    nativeMaxOutputTokens: 128_000,
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'openclaw',
    pinnedVersion: '2026.10.6',
    isMinimalBaseline: false,
    supportedProviders: ['openai', 'anthropic', 'google', 'xai', 'openrouter'],
    toolExposure: 'deferred_tool_search',
    networkMode: 'internal',
    nativeMaxOutputTokens: 128_000,
    utilityModelsByProvider: {
      anthropic: ['anthropic:claude-haiku-5-5'],
    },
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'hermes',
    pinnedVersion: 'v2026.9.24',
    isMinimalBaseline: false,
    supportedProviders: ['openai', 'anthropic', 'google', 'xai', 'openrouter'],
    toolExposure: 'deferred_tool_search',
    networkMode: 'internal',
    nativeMaxOutputTokens: 128_000,
    auxiliaryHousekeepingMultiplier: 1.0,
  },
  {
    name: 'qm',
    pinnedVersion: 'main@85740a70',
    isMinimalBaseline: false,
    supportedProviders: ['openai', 'anthropic'],
    toolExposure: 'direct',
    networkMode: 'egress_allowlist',
    nativeMaxOutputTokens: 128_000,
    utilityModelsByProvider: {
      anthropic: ['anthropic:claude-haiku-5-5', 'anthropic:claude-sonnet-5-5'],
      openai: ['openai:gpt-5.6-luna'],
    },
    auxiliaryHousekeepingMultiplier: 1.08,
  },
];

const MODEL_MAP = new Map<ModelId, PinnedModelSpec>(PINNED_MODELS.map((m) => [m.id, m]));
const HARNESS_MAP = new Map<HarnessName, PinnedHarnessSpec>(PINNED_HARNESSES.map((h) => [h.name, h]));

export function getPinnedModel(id: string): PinnedModelSpec | undefined {
  return MODEL_MAP.get(id as ModelId);
}

export function getPinnedHarness(name: string): PinnedHarnessSpec | undefined {
  return HARNESS_MAP.get(name as HarnessName);
}

export function resolveCellMaxOutputTokens(model: PinnedModelSpec, harness: PinnedHarnessSpec): number {
  if (harness.isMinimalBaseline) {
    return GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS;
  }
  if (model.provider === 'google') {
    // Hermes native Gemini adapter (agent/gemini_native_adapter.py) enforces GEMINI_DEFAULT_MAX_OUTPUT_TOKENS = 65535
    // whenever thinking is enabled, and OpenClaw 2026.10.6 google-generative-ai omits generationConfig.maxOutputTokens
    // on outbound Gemini requests so the metering proxy injects GEMINI_4_RUNAWAY_CEILING (65536).
    return harness.name === 'hermes' || harness.name === 'openclaw'
      ? GEMINI_4_RUNAWAY_CEILING
      : GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS;
  }
  return harness.nativeMaxOutputTokens;
}

export function computeWorstCaseReservationUsd(
  model: PinnedModelSpec,
  maxOutputTokens: number,
  at = new Date('2026-12-16T00:00:00Z'),
): number {
  const row = canonicalLookup(model.id);
  if (!row) {
    throw new Error(`Missing price row for ${model.id} in ${priceTableIdentity().file}`);
  }
  const rate = priceOnDate(row, at);
  const billedOutputTokens =
    model.provider === 'xai'
      ? maxOutputTokens + (model.xaiReasoningCeilingTokens ?? XAI_REASONING_CEILING_TOKENS)
      : maxOutputTokens;
  return Number(((billedOutputTokens / 1_000_000) * rate.output).toFixed(4));
}

export function buildCompatibilityMatrix(at = new Date('2026-12-16T00:00:00Z')): MatrixCell[] {
  const resources = computeContainerResources();
  const cells: MatrixCell[] = [];
  for (const model of PINNED_MODELS) {
    for (const harness of PINNED_HARNESSES) {
      const supported = harness.supportedProviders.includes(model.provider);
      const maxOutputTokens = resolveCellMaxOutputTokens(model, harness);
      const utilityModels = harness.utilityModelsByProvider?.[model.provider] ?? [];
      const unsupportedReason = supported
        ? null
        : `${harness.name} supports [${harness.supportedProviders.join(', ')}] only; ${model.id} is explicitly UNSUPPORTED (zero silent substitutes).`;
      cells.push({
        cellId: `${harness.name}::${model.id}`,
        modelId: model.id,
        provider: model.provider,
        model: model.model,
        harness: harness.name,
        pinnedHarnessVersion: harness.pinnedVersion,
        supported,
        unsupportedReason,
        status: supported ? 'CANDIDATE' : 'UNSUPPORTED',
        toolExposure: harness.toolExposure,
        networkMode: harness.networkMode,
        maxOutputTokens,
        timeoutSec: GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC,
        utilityModels,
        ...(model.openRouterOnlyProvider ? { openRouterOnlyProvider: model.openRouterOnlyProvider } : {}),
        openRouterAllowFallbacks: false,
        worstCaseReservationUsd: supported ? computeWorstCaseReservationUsd(model, maxOutputTokens, at) : 0,
        containerResources: resources,
      });
    }
  }
  return cells;
}

interface PairTokenAssumptions {
  writeTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
}

const MINIMAL_PAIR_TOKENS: Record<'low' | 'expected' | 'high', PairTokenAssumptions> = {
  low: { writeTokens: 15_000, cacheReadTokens: 60_000, outputTokens: 4_000 },
  expected: { writeTokens: 25_000, cacheReadTokens: 140_000, outputTokens: 9_000 },
  high: { writeTokens: 60_000, cacheReadTokens: 250_000, outputTokens: 22_000 },
};

const NATIVE_PAIR_TOKENS: Record<'low' | 'expected' | 'high', PairTokenAssumptions> = {
  low: { writeTokens: 25_000, cacheReadTokens: 120_000, outputTokens: 6_000 },
  expected: { writeTokens: 45_000, cacheReadTokens: 280_000, outputTokens: 14_000 },
  high: { writeTokens: 110_000, cacheReadTokens: 520_000, outputTokens: 32_000 },
};

export function projectCellCost(
  cell: MatrixCell,
  at = new Date('2026-12-16T00:00:00Z'),
): CellCostProjection {
  if (!cell.supported) {
    return {
      cellId: cell.cellId,
      modelId: cell.modelId,
      harness: cell.harness,
      pairLowUsd: 0,
      pairExpectedUsd: 0,
      pairHighUsd: 0,
      twoTurnPreflightUsd: 0,
      worstCaseReservationUsd: 0,
    };
  }
  const row = canonicalLookup(cell.modelId);
  if (!row) {
    throw new Error(`Missing price row for ${cell.modelId}`);
  }
  const rate = priceOnDate(row, at);
  const harnessSpec = HARNESS_MAP.get(cell.harness)!;
  const assumptions = harnessSpec.isMinimalBaseline ? MINIMAL_PAIR_TOKENS : NATIVE_PAIR_TOKENS;
  const writeRate = rate.cache_write ?? rate.input;
  const cacheReadRate = rate.cache_read ?? rate.input;
  const mult = harnessSpec.auxiliaryHousekeepingMultiplier;

  const costFor = (t: PairTokenAssumptions): number => {
    const raw =
      (t.writeTokens / 1_000_000) * writeRate +
      (t.cacheReadTokens / 1_000_000) * cacheReadRate +
      (t.outputTokens / 1_000_000) * rate.output;
    return Number((raw * mult).toFixed(4));
  };

  // 2-turn tool-result preflight (~5K input + ~1.2K output tokens)
  const twoTurnPreflightUsd = Number(
    (((5_000 / 1_000_000) * rate.input + (1_200 / 1_000_000) * rate.output) * mult).toFixed(4),
  );

  return {
    cellId: cell.cellId,
    modelId: cell.modelId,
    harness: cell.harness,
    pairLowUsd: costFor(assumptions.low),
    pairExpectedUsd: costFor(assumptions.expected),
    pairHighUsd: costFor(assumptions.high),
    twoTurnPreflightUsd,
    worstCaseReservationUsd: cell.worstCaseReservationUsd,
  };
}


