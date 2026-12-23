#!/usr/bin/env bun
/**
 * 1-call live provider API key/quota preflight (R152).
 *
 * Determines the required provider API keys from configured models, embeddings, and judges,
 * sends ONE minimal live request per required provider key, and fails closed immediately on:
 *   - missing or empty environment variable
 *   - HTTP 401, 402 (depleted prepayment credits), 403, 429, 5xx, or other non-2xx error
 *   - network / timeout / transport error
 *   - empty HTTP 200 replies (zero text, zero candidates, empty content, empty embedding)
 *
 * Key safety (R60): NEVER logs, prints, serializes, or echoes any character or substring
 * of any API key. Request credentials travel only in HTTP headers (never URL query strings),
 * and provider error messages are aggressively redacted against all configured secrets.
 *
 * Deterministic $0 testing: supports dependency injection (fetchImpl / baseUrls) and
 * loopback-only --base-url overrides (http://127.0.0.1:<port>, localhost, [::1]) while
 * remaining non-bypassable in live runs.
 *
 * CLI:
 *   bun scripts/eval-rigor/api-preflight.ts [--models provider:model,...] [--providers google,anthropic,...]
 *       [--manifest <manifest.json>] [--prereg <prereg.json>] [--cells a,b] [--shard <name>]
 *       [--gemini-cli-route native|openrouter-fallback]
 *       [--base-url provider=http://127.0.0.1:<port>] [--timeout-ms 30000] [--json] [--out <file.json>]
 *
 * Exit codes:
 *   0  all required provider probes passed (or zero live providers required)
 *   1  one or more provider probes failed
 *   2  invalid CLI arguments, malformed manifest/prereg, or non-loopback --base-url
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import {
  BudgetExceededError,
  BudgetRun,
  closeLedgers,
  initLedger,
  installPaidRequestGuard,
  ledgerPaths,
  ledgerStatus,
  priceRequest,
  reservationUsd,
} from '../../runner/ledger/budget-ledger.ts';
import { canonicalLookup, priceOnDate } from '../../runner/pricing/model-pricing.ts';
import {
  GEMINI_HOUSEKEEPING_MODELS,
  KEY_ENV,
  OPENROUTER_MESSAGES_MODELS,
  OPENROUTER_MODELS,
  UPSTREAM,
  type OpenRouterPin,
  type ProviderName,
} from '../../runner/proxy/metering-proxy.ts';

const OPENROUTER_PINS: Record<string, OpenRouterPin> = {
  ...OPENROUTER_MODELS,
  ...GEMINI_HOUSEKEEPING_MODELS,
  ...OPENROUTER_MESSAGES_MODELS,
};

export const EVAL_API_PREFLIGHT_SCHEMA = 'eval-api-preflight/1' as const;
export const DEFAULT_API_PREFLIGHT_TIMEOUT_MS = 30_000;
export const API_PREFLIGHT_MOCK_URLS_ENV = 'HE_API_PREFLIGHT_MOCK_URLS' as const;
export const MOCK_PREFLIGHT_CREDENTIAL = 'mock-loopback-preflight-token' as const;

export const API_PREFLIGHT_PROVIDERS = [
  'google',
  'anthropic',
  'openai',
  'openrouter',
  'xai',
  'particle',
  'voyage',
] as const;
export type ApiPreflightProvider = (typeof API_PREFLIGHT_PROVIDERS)[number];

export const PROVIDER_ENV_VARS: Record<ApiPreflightProvider, string> = {
  google: KEY_ENV.google,
  anthropic: KEY_ENV.anthropic,
  openai: KEY_ENV.openai,
  openrouter: KEY_ENV.openrouter,
  xai: KEY_ENV.xai,
  particle: KEY_ENV.particle,
  voyage: KEY_ENV.voyage,
};

export const DEFAULT_PROBE_MODELS: Record<ApiPreflightProvider, string> = {
  google: 'gemini-4-neon',
  anthropic: 'claude-opus-5-6',
  openai: 'gpt-6.3-astra',
  openrouter: 'google/gemini-4-carbon',
  xai: 'grok-4.7',
  particle: 'particle-1',
  voyage: 'voyage-3-lite',
};

export const ApiPreflightCodeSchema = z.enum([
  'OK',
  'API-PREFLIGHT-MISSING-KEY',
  'API-PREFLIGHT-ENDPOINT-PIN',
  'API-PREFLIGHT-ENDPOINT-MISMATCH',
  'API-PREFLIGHT-UNMETERED',
  'API-PREFLIGHT-BUDGET-EXCEEDED',
  'API-PREFLIGHT-AUTH-401',
  'API-PREFLIGHT-QUOTA-402',
  'API-PREFLIGHT-FORBIDDEN-403',
  'API-PREFLIGHT-RATE-OR-QUOTA-429',
  'API-PREFLIGHT-SERVER-5XX',
  'API-PREFLIGHT-HTTP-ERROR',
  'API-PREFLIGHT-TRANSPORT-ERROR',
  'API-PREFLIGHT-EMPTY-200',
]);
export type ApiPreflightCode = z.infer<typeof ApiPreflightCodeSchema>;

export const ApiPreflightProviderSchema = z.enum(API_PREFLIGHT_PROVIDERS);

export const ApiPreflightProbeResultSchema = z.object({
  provider: ApiPreflightProviderSchema,
  env_var: z.string().min(1),
  model: z.string().min(1),
  kind: z.enum(['chat', 'embedding']),
  base_url_override: z.boolean(),
  ok: z.boolean(),
  status: z.number().int().nullable(),
  code: ApiPreflightCodeSchema,
  duration_ms: z.number().nonnegative(),
  error_summary: z.string().nullable(),
});
export type ApiPreflightProbeResult = z.infer<typeof ApiPreflightProbeResultSchema>;

export const ApiPreflightReportSchema = z.object({
  schema: z.literal(EVAL_API_PREFLIGHT_SCHEMA),
  verdict: z.enum(['pass', 'fail']),
  ok: z.boolean(),
  checked_at: z.string(),
  mocked: z.boolean(),
  skipped_reason: z.string().nullable(),
  ledger: z.object({
    path: z.string().nullable(),
    lease_usd: z.number().nonnegative(),
    committed_usd: z.number().nonnegative(),
    measured_usd: z.number().nonnegative(),
    usage_unknown_usd: z.number().nonnegative(),
    spent_usd: z.number().nonnegative(),
  }),
  summary: z.object({
    total: z.number().int().nonnegative(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  probes: z.array(ApiPreflightProbeResultSchema),
});
export type ApiPreflightReport = z.infer<typeof ApiPreflightReportSchema>;

export interface ApiPreflightTarget {
  provider: ApiPreflightProvider;
  env_var: string;
  model: string;
  kind: 'chat' | 'embedding';
}

export interface ResolveTargetsInput {
  models?: readonly string[];
  providers?: readonly string[];
  manifest?: unknown;
  prereg?: unknown;
  cells?: readonly string[];
  shard?: string | null;
  geminiRoute?: 'native' | 'openrouter-fallback';
}

export interface RunApiPreflightOptions {
  targets: readonly ApiPreflightTarget[];
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  baseUrls?: Partial<Record<ApiPreflightProvider, string>>;
  ledgerPath?: string;
  /** When set, join this already-open run in ledgerPath so probes debit its lease and program cap directly. */
  joinRunId?: string;
  /** Optional upper bound on probe reservation and brand-new ledger cap (e.g. a shard's authorized lease). */
  maxBudgetUsd?: number;
  /** Extra headroom above single-pass reservation when creating a brand-new probe ledger (never raises an existing cap). */
  initialHeadroomUsd?: number;
  now?: Date;
  timeoutMs?: number;
  /** Charge a probe the provider refused without a token count its reservation instead of $0. */
  chargeRefusals?: boolean;
}

const PROBE_PROMPT = 'Reply with OK.';

function isProvider(value: string): value is ApiPreflightProvider {
  return (API_PREFLIGHT_PROVIDERS as readonly string[]).includes(value);
}

function isEmbeddingModel(provider: ApiPreflightProvider, model: string): boolean {
  if (provider === 'voyage') return true;
  return /(?:^|\/)text-embedding-|embedding/i.test(model);
}

function inferBareModelId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes(':')) return trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.includes('/')) return `openrouter:${trimmed}`;
  if (lower.startsWith('claude-')) return `anthropic:${trimmed}`;
  if (lower.startsWith('gemini-')) return `google:${trimmed}`;
  if (lower.startsWith('grok-')) return `xai:${trimmed}`;
  if (lower.startsWith('particle-')) return `particle:${trimmed}`;
  if (lower.startsWith('voyage-')) return `voyage:${trimmed}`;
  if (/^(?:gpt-|o[1-9]|codex|text-embedding-)/.test(lower)) return `openai:${trimmed}`;
  return trimmed;
}

function collectModelStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed && trimmed !== 'none' && trimmed !== 'off') out.push(inferBareModelId(trimmed));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectModelStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.model === 'string') collectModelStrings(obj.model, out);
    if (obj.models !== undefined) collectModelStrings(obj.models, out);
    if (obj.panel !== undefined) collectModelStrings(obj.panel, out);
    if (obj.judges !== undefined) collectModelStrings(obj.judges, out);
  }
}

function extractModelsFromDoc(
  doc: unknown,
  opts: { cells?: readonly string[]; shard?: string | null },
): string[] {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('manifest/prereg document must be a JSON object');
  }
  const obj = doc as Record<string, unknown>;
  const out: string[] = [];

  // Top-level utility, judge, and embedding fields if present
  collectModelStrings(obj.utility_models, out);
  collectModelStrings(obj.judge_model, out);
  collectModelStrings(obj.judge, out);
  collectModelStrings(obj.judges, out);
  collectModelStrings(obj.embeddings, out);
  if (obj.gbrain && typeof obj.gbrain === 'object' && !Array.isArray(obj.gbrain)) {
    const g = obj.gbrain as Record<string, unknown>;
    collectModelStrings(g.embeddings, out);
    collectModelStrings(g.extraction_model, out);
    collectModelStrings(g.llm_models, out);
  }

  // Determine cell filter from --cells and/or --shard
  let cellFilter: Set<string> | null = opts.cells?.length ? new Set(opts.cells) : null;
  if (opts.shard) {
    if (!Array.isArray(obj.shards)) {
      throw new Error(`--shard ${JSON.stringify(opts.shard)} requested, but document defines no shards array`);
    }
    const shardObj = (obj.shards as Array<Record<string, unknown>>).find((s) => s && s.name === opts.shard);
    if (!shardObj) {
      throw new Error(`--shard ${JSON.stringify(opts.shard)} not found in document shards`);
    }
    const rawCells = shardObj.cells ?? shardObj.week_runs;
    const shardCellList = Array.isArray(rawCells)
      ? rawCells.map((x) => {
          const s = String(x).trim();
          // frontier-harbor-week/1 shards list week_runs as "<cell>/<window>/r<n>"
          return shardObj.week_runs && s.includes('/') ? s.slice(0, s.indexOf('/')) : s;
        }).filter(Boolean)
      : typeof rawCells === 'string'
        ? rawCells.split(',').map((s) => s.trim()).filter(Boolean)
        : [];
    if (shardCellList.length > 0) {
      if (cellFilter) {
        const intersected = shardCellList.filter((id) => cellFilter!.has(id));
        if (intersected.length === 0) {
          throw new Error(`selected --shard ${opts.shard} and --cells (${[...cellFilter].join(', ')}) share 0 cells`);
        }
        cellFilter = new Set(intersected);
      } else {
        cellFilter = new Set(shardCellList);
      }
    }
  }

  const hasCellsArray = Array.isArray(obj.cells);
  const hasModelsArray = Array.isArray(obj.models);
  const hasModelsMap = !hasModelsArray && obj.models !== null && typeof obj.models === 'object';

  if (hasCellsArray) {
    let matchedCells = 0;
    for (const rawCell of obj.cells as unknown[]) {
      if (!rawCell || typeof rawCell !== 'object') continue;
      const cell = rawCell as Record<string, unknown>;
      const cellId = typeof cell.id === 'string' ? cell.id : '';
      if (cellFilter && (!cellId || !cellFilter.has(cellId))) continue;
      matchedCells++;
      if (cell.harness === 'scripted' || cell.harness_mode === 'scripted') continue;
      if (cell.harness === 'cursor') continue;

      const primaryModels: string[] = [];
      collectModelStrings(cell.model, primaryModels);
      if (primaryModels.length === 0) {
        throw new Error(`selected live cell ${cellId || '(unnamed)'} is missing a resolvable primary model; refusing to skip API preflight`);
      }
      out.push(...primaryModels);
      collectModelStrings(cell.utility_models, out);
      collectModelStrings(cell.judge_model, out);
      collectModelStrings(cell.judge, out);
      collectModelStrings(cell.judges, out);

      const gbrain = cell.gbrain;
      if (gbrain && typeof gbrain === 'object' && !Array.isArray(gbrain)) {
        const g = gbrain as Record<string, unknown>;
        collectModelStrings(g.embeddings, out);
        if (g.llm === 'proxy') {
          collectModelStrings(g.extraction_model, out);
          collectModelStrings(g.llm_models, out);
        }
      }
    }
    if (cellFilter && cellFilter.size > 0 && matchedCells === 0) {
      throw new Error(`selected cells (${[...cellFilter].join(', ')}) matched 0 cells in document`);
    }
  } else if (hasModelsArray) {
    // Support gstack-laneb/1 and similar schemas declaring top-level models: [{ id }] + shard cell names "<modelId>.<arm>".
    const selectedPrefixes = cellFilter
      ? new Set([...cellFilter].map((c) => (c.includes('.') ? c.slice(0, c.indexOf('.')) : c)))
      : null;
    let matchedModels = 0;
    for (const rawModel of obj.models as unknown[]) {
      const id = typeof rawModel === 'string'
        ? rawModel.trim()
        : rawModel && typeof rawModel === 'object' && typeof (rawModel as Record<string, unknown>).id === 'string'
          ? ((rawModel as Record<string, unknown>).id as string).trim()
          : '';
      if (!id) continue;
      if (selectedPrefixes && !selectedPrefixes.has(id)) continue;
      matchedModels++;
      out.push(inferBareModelId(id));
    }
    if (selectedPrefixes && selectedPrefixes.size > 0 && matchedModels === 0) {
      throw new Error(`selected cells (${[...cellFilter!].join(', ')}) matched 0 models in document`);
    }
  } else if (hasModelsMap) {
    const selectedPrefixes = cellFilter
      ? new Set([...cellFilter].map((c) => (c.includes('.') ? c.slice(0, c.indexOf('.')) : c)))
      : null;
    let matchedModels = 0;
    for (const [alias, rawVal] of Object.entries(obj.models as Record<string, unknown>)) {
      if (selectedPrefixes && !selectedPrefixes.has(alias)) continue;
      if (typeof rawVal === 'string' && rawVal.trim()) {
        matchedModels++;
        out.push(inferBareModelId(rawVal.trim()));
      }
    }
    if (selectedPrefixes && selectedPrefixes.size > 0 && matchedModels === 0) {
      throw new Error(`selected cells (${[...cellFilter!].join(', ')}) matched 0 models in document`);
    }
  } else if (out.length === 0) {
    throw new Error(
      `unrecognized preregistration/manifest schema (${typeof obj.schema === 'string' ? obj.schema : 'no schema'}): expected cells or models array`,
    );
  }

  return out;
}

/**
 * Resolves configured models/providers/manifests/preregs into ONE minimal probe target
 * per required provider API key. Prefers a chat/completion model over an embedding model
 * when a run configures both under the same provider key.
 */
export function resolveApiPreflightTargets(input: ResolveTargetsInput): ApiPreflightTarget[] {
  const rawModels: string[] = [];
  if (input.models) {
    for (const m of input.models) {
      const trimmed = m.trim();
      if (trimmed && trimmed !== 'none' && trimmed !== 'off') rawModels.push(trimmed);
    }
  }
  if (input.manifest) {
    rawModels.push(...extractModelsFromDoc(input.manifest, { cells: input.cells, shard: input.shard }));
  }
  if (input.prereg) {
    rawModels.push(...extractModelsFromDoc(input.prereg, { cells: input.cells, shard: input.shard }));
  }

  const byEnvVar = new Map<string, ApiPreflightTarget>();
  const register = (provider: ApiPreflightProvider, model: string) => {
    const envVar = PROVIDER_ENV_VARS[provider];
    const kind: 'chat' | 'embedding' = isEmbeddingModel(provider, model) ? 'embedding' : 'chat';
    const existing = byEnvVar.get(envVar);
    if (!existing) {
      byEnvVar.set(envVar, { provider, env_var: envVar, model, kind });
      return;
    }
    // Prefer a chat completion probe over an embedding probe on the same provider key
    if (existing.kind === 'embedding' && kind === 'chat') {
      byEnvVar.set(envVar, { provider, env_var: envVar, model, kind });
    }
  };

  for (let spec of rawModels) {
    const colon = spec.indexOf(':');
    if (colon < 1 || colon === spec.length - 1) {
      throw new Error(`invalid model id ${JSON.stringify(spec)}: expected provider:model`);
    }
    let providerRaw = spec.slice(0, colon).trim().toLowerCase();
    let model = spec.slice(colon + 1).trim();
    if (providerRaw === 'gemini') providerRaw = 'google';
    if (input.geminiRoute === 'openrouter-fallback' && providerRaw === 'google') {
      providerRaw = 'openrouter';
      model = model.startsWith('google/') ? model : `google/${model}`;
    }
    if (!isProvider(providerRaw)) {
      throw new Error(`unsupported provider ${JSON.stringify(providerRaw)} in model ${JSON.stringify(spec)} (supported: ${API_PREFLIGHT_PROVIDERS.join(', ')})`);
    }
    register(providerRaw, model);
  }

  if (input.providers) {
    for (const raw of input.providers) {
      let norm = raw.trim().toLowerCase();
      if (!norm) continue;
      if (norm === 'gemini') norm = 'google';
      if (!isProvider(norm)) {
        throw new Error(`unsupported provider ${JSON.stringify(raw)} (supported: ${API_PREFLIGHT_PROVIDERS.join(', ')})`);
      }
      register(norm, DEFAULT_PROBE_MODELS[norm]);
    }
  }

  return [...byEnvVar.values()];
}

// ---- Loopback-only mock URL parsing (deterministic $0 testing, non-bypassable in live runs) ------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function assertLoopbackUrl(rawUrl: string, label = 'base URL'): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`invalid ${label}: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`refused ${label}: only http/https loopback URLs are allowed`);
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`refused ${label}: host ${JSON.stringify(parsed.hostname)} is not loopback (127.0.0.1, localhost, or ::1)`);
  }
  return rawUrl.replace(/\/+$/, '');
}

/**
 * Parses repeatable "provider=http://127.0.0.1:<port>" specs (or comma-separated env value).
 * Refuses any non-loopback URL fail-closed so live runs cannot redirect probes externally.
 */
export function parseLoopbackBaseUrls(specs: readonly string[]): Partial<Record<ApiPreflightProvider, string>> {
  const out: Partial<Record<ApiPreflightProvider, string>> = {};
  for (const rawEntry of specs) {
    for (const item of rawEntry.split(',').map((s) => s.trim()).filter(Boolean)) {
      const eq = item.indexOf('=');
      if (eq < 1 || eq === item.length - 1) {
        throw new Error(`invalid base URL spec ${JSON.stringify(item)}: expected provider=http://127.0.0.1:<port>`);
      }
      let provider = item.slice(0, eq).trim().toLowerCase();
      if (provider === 'gemini') provider = 'google';
      if (!isProvider(provider)) {
        throw new Error(`unsupported provider ${JSON.stringify(provider)} in base URL spec`);
      }
      const url = assertLoopbackUrl(item.slice(eq + 1).trim(), `base URL for ${provider}`);
      out[provider] = url;
    }
  }
  return out;
}

export function baseUrlsFromEnv(env: Record<string, string | undefined> = process.env): Partial<Record<ApiPreflightProvider, string>> {
  const raw = env[API_PREFLIGHT_MOCK_URLS_ENV]?.trim();
  if (!raw) return {};
  return parseLoopbackBaseUrls([raw]);
}

// ---- R60 zero-leak secret redaction --------------------------------------------------------------------------------

const SECRET_ENV_NAME_RE = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH)$/i;

function collectSecretValues(
  env: Record<string, string | undefined>,
  extraSecrets: readonly string[] = [],
): string[] {
  const set = new Set<string>();
  const add = (v: string | undefined) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (t.length >= 3) set.add(t);
  };
  for (const envName of Object.values(KEY_ENV)) add(env[envName]);
  for (const [k, v] of Object.entries(env)) {
    if (SECRET_ENV_NAME_RE.test(k)) add(v);
  }
  for (const s of extraSecrets) add(s);
  return [...set].sort((a, b) => b.length - a.length);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsAnySecretChunk(text: string, secrets: readonly string[]): boolean {
  const lower = text.toLowerCase();
  for (const secret of secrets) {
    const sLow = secret.toLowerCase();
    if (sLow.length <= 5) {
      if (lower.includes(sLow)) return true;
      continue;
    }
    if (lower.includes(sLow)) return true;
    // Check prefix, suffix, and every 6-char window of the secret
    for (let i = 0; i <= sLow.length - 6; i++) {
      if (lower.includes(sLow.slice(i, i + 6))) return true;
    }
  }
  return false;
}

/**
 * Redacts every secret value, URL-encoded secret, key-shaped token, auth header fragment,
 * masked echo (e.g. sk-...abcd), and >=6-character secret substring from provider text.
 */
export function redactProviderText(
  raw: string,
  env: Record<string, string | undefined> = {},
  extraSecrets: readonly string[] = [],
): string {
  const secrets = collectSecretValues(env, extraSecrets);
  let text = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  // 1. Exact and URL-encoded secret values + prefixes/suffixes (>= 4 chars when long enough)
  for (const secret of secrets) {
    const encoded = encodeURIComponent(secret);
    for (const candidate of encoded !== secret ? [secret, encoded] : [secret]) {
      text = text.replace(new RegExp(escapeRegExp(candidate), 'gi'), '[REDACTED]');
    }
    if (secret.length >= 6) {
      // Redact any >=6-char window present in text
      for (let len = Math.min(secret.length, 32); len >= 6; len--) {
        // Fast check on prefixes and suffixes
        const pre = secret.slice(0, len);
        const suf = secret.slice(-len);
        if (text.toLowerCase().includes(pre.toLowerCase())) {
          text = text.replace(new RegExp(escapeRegExp(pre), 'gi'), '[REDACTED]');
        }
        if (text.toLowerCase().includes(suf.toLowerCase())) {
          text = text.replace(new RegExp(escapeRegExp(suf), 'gi'), '[REDACTED]');
        }
      }
      // Sweep remaining internal 6-char chunks
      for (let i = 1; i <= secret.length - 6; i++) {
        const chunk = secret.slice(i, i + 6);
        if (text.toLowerCase().includes(chunk.toLowerCase())) {
          text = text.replace(new RegExp(escapeRegExp(chunk), 'gi'), '[REDACTED]');
        }
      }
    }
  }

  // 2. Common credential/key patterns and masked echoes (e.g. "sk-...1234", "Bearer ...", "x-api-key: ...")
  text = text
    .replace(/\bBearer\s+[A-Za-z0-9_.*:+/-]{3,}/gi, 'Bearer [REDACTED]')
    .replace(/\bBasic\s+[A-Za-z0-9_.*:+/=-]{3,}/gi, 'Basic [REDACTED]')
    .replace(/\b(?:x-api-key|x-goog-api-key|api[_-]?key|authorization)\s*[:=]\s*\S+/gi, '[REDACTED]')
    .replace(/[?&](?:key|api_key|token)=[^&\s]+/gi, '?key=[REDACTED]')
    .replace(/\b(?:sk|pk|xai|gsk|rk|or)-[A-Za-z0-9_.*-]{3,}/gi, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_.*-]{3,}/g, '[REDACTED]')
    .replace(/[A-Za-z0-9_-]{2,}(?:\.{3,}|\*{2,})[A-Za-z0-9_-]{2,}/g, '[REDACTED]');

  // 3. Final belt-and-suspenders guarantee: if any >=6-char secret substring survives, suppress full message
  if (containsAnySecretChunk(text, secrets)) {
    return '[redacted provider error]';
  }

  if (text.length > 180) {
    text = text.slice(0, 177) + '...';
  }
  return text;
}

const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_.-]{1,64}$/;
const KEY_SHAPED_TOKEN = /(?:^|[^A-Za-z0-9])(?:(?:sk|pk|xai|gsk|rk|or)-[A-Za-z0-9_.*-]{3,}|AIza[A-Za-z0-9_.*-]{3,})/i;

function isSafeErrorToken(value: unknown, secrets: readonly string[]): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!SAFE_ERROR_TOKEN.test(v)) return false;
  if (KEY_SHAPED_TOKEN.test(v)) return false;
  if (containsAnySecretChunk(v, secrets)) return false;
  const vLow = v.toLowerCase();
  for (const s of secrets) {
    const sLow = s.toLowerCase();
    if (vLow.includes(sLow) || (vLow.length >= 4 && sLow.includes(vLow))) return false;
  }
  return true;
}

/**
 * R60 zero-leak error summary: emits ONLY short safe provider identifiers (error.type, error.code,
 * error.status) that carry zero secret substrings (>=4 chars), never raw provider message prose.
 */
function extractRedactedErrorSummary(
  rawBody: string,
  env: Record<string, string | undefined>,
  probedKey: string,
): string | null {
  if (!rawBody.trim()) return null;
  const secrets = collectSecretValues(env, probedKey ? [probedKey] : []);
  const parts: string[] = [];
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    const root = Array.isArray(parsed) ? parsed[0] : parsed;
    if (root && typeof root === 'object') {
      const r = root as Record<string, unknown>;
      const errObj = r.error && typeof r.error === 'object' ? (r.error as Record<string, unknown>) : r;
      if (isSafeErrorToken(errObj.type, secrets)) parts.push(`type=${errObj.type.trim()}`);
      if (typeof errObj.code === 'number') parts.push(`code=${errObj.code}`);
      else if (isSafeErrorToken(errObj.code, secrets)) parts.push(`code=${errObj.code.trim()}`);
      if (isSafeErrorToken(errObj.status, secrets)) parts.push(`status=${errObj.status.trim()}`);
    }
  } catch {
    return null;
  }
  return parts.length > 0 ? parts.join(' ') : null;
}

// ---- Request builder & non-empty 200 verification ------------------------------------------------------------------

export interface BuiltProbeRequest {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  openrouterPin?: OpenRouterPin;
}

function isOpenAiReasoningModel(model: string): boolean {
  return /^(?:o[1-9]|gpt-[56]|codex)/i.test(model);
}

export function buildProviderProbeRequest(
  target: ApiPreflightTarget,
  key: string,
  baseUrlOverride?: string,
  at = new Date(),
): BuiltProbeRequest {
  const baseUrl = (baseUrlOverride ?? UPSTREAM[target.provider as ProviderName]).replace(/\/+$/, '');
  const json = { 'content-type': 'application/json' };
  const bearer = { ...json, authorization: `Bearer ${key}` };
  const chat = [{ role: 'user', content: PROBE_PROMPT }];

  if (target.kind === 'embedding') {
    if (target.provider === 'google') {
      return {
        url: `${baseUrl}/v1beta/models/${encodeURIComponent(target.model)}:embedContent`,
        headers: { ...json, 'x-goog-api-key': key },
        body: {
          model: target.model.startsWith('models/') ? target.model : `models/${target.model}`,
          content: { parts: [{ text: 'OK' }] },
        },
      };
    }
    if (target.provider === 'voyage') {
      return {
        url: `${baseUrl}/v1/embeddings`,
        headers: bearer,
        body: { model: target.model, input: ['OK'] },
      };
    }
    return {
      url: `${baseUrl}/v1/embeddings`,
      headers: bearer,
      body: { model: target.model, input: 'OK' },
    };
  }

  switch (target.provider) {
    case 'google':
      return {
        url: `${baseUrl}/v1beta/models/${encodeURIComponent(target.model)}:generateContent`,
        headers: { ...json, 'x-goog-api-key': key },
        body: {
          contents: [{ role: 'user', parts: [{ text: PROBE_PROMPT }] }],
          generationConfig: { maxOutputTokens: 256, thinkingConfig: { thinkingBudget: 128 } },
        },
      };
    case 'anthropic':
      return {
        url: `${baseUrl}/v1/messages`,
        headers: { ...json, 'x-api-key': key, 'anthropic-version': '2023-06-01' },
        body: { model: target.model, max_tokens: 256, messages: chat },
      };
    case 'openai':
      return {
        url: `${baseUrl}/v1/responses`,
        headers: bearer,
        body: {
          model: target.model,
          input: PROBE_PROMPT,
          max_output_tokens: 128,
          ...(isOpenAiReasoningModel(target.model) ? { reasoning: { effort: 'low' } } : {}),
          store: false,
        },
      };
    case 'openrouter': {
      const useMessages = Object.hasOwn(OPENROUTER_MESSAGES_MODELS, target.model);
      const pin = OPENROUTER_PINS[target.model];
      const row = canonicalLookup(`openrouter:${target.model}`);
      if (!pin || !row) {
        throw new Error(
          `openrouter:${target.model} has no pinned endpoint or price row in the metering proxy, so benchmark calls would be refused too`,
        );
      }
      const price = priceOnDate(row, at);
      return {
        url: `${baseUrl}/v1/${useMessages ? 'messages' : 'chat/completions'}`,
        headers: bearer,
        body: {
          model: target.model,
          max_tokens: 256,
          messages: chat,
          provider: {
            only: [pin.only],
            allow_fallbacks: false,
            max_price: { prompt: price.input, completion: price.output },
          },
          ...(pin.service_tier ? { service_tier: pin.service_tier } : {}),
        },
        openrouterPin: pin,
      };
    }
    case 'xai':
      return {
        url: `${baseUrl}/v1/chat/completions`,
        headers: bearer,
        body: { model: target.model, max_completion_tokens: 256, messages: chat },
      };
    case 'particle':
      return {
        url: `${baseUrl}/v1/chat/completions`,
        headers: bearer,
        body: { model: target.model, max_tokens: 16, messages: chat },
      };
    case 'voyage':
      return {
        url: `${baseUrl}/v1/embeddings`,
        headers: bearer,
        body: { model: target.model, input: ['OK'] },
      };
  }
}

/**
 * Validates that an OpenRouter 2xx reply was served by the pinned backend and service tier,
 * matching the metering proxy's served_elsewhere contract (HE-PROXY-009).
 */
export function openrouterEndpointProblem(parsedBody: unknown, pin: OpenRouterPin): string | null {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return null;
  const top = parsedBody as Record<string, unknown>;
  const nested = top.response ?? top.message;
  const r = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : top;
  const servedProvider = typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : undefined;
  const servedTier = typeof r.service_tier === 'string' && r.service_tier.trim() ? r.service_tier.trim() : undefined;
  const hasUsage = !!r.usage && typeof r.usage === 'object';
  const offTier = !!pin.service_tier && servedTier !== undefined && servedTier !== 'default' && servedTier !== 'standard';
  const wrongProvider = servedProvider !== pin.served && (servedProvider !== undefined || hasUsage);
  if (!wrongProvider && !offTier) return null;
  const got = [
    servedProvider ? `provider=${servedProvider}` : 'provider=unnamed',
    servedTier ? `service_tier=${servedTier}` : null,
  ].filter(Boolean).join(', ');
  const want = [
    `provider=${pin.served}`,
    pin.service_tier ? `service_tier=${pin.service_tier}` : null,
  ].filter(Boolean).join(', ');
  return `OpenRouter answered from ${got}, not pinned ${want}`;
}

function extractChatContentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === 'string' && part.trim()) texts.push(part.trim());
      else if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>;
        if (typeof p.text === 'string' && p.text.trim()) texts.push(p.text.trim());
      }
    }
    return texts.join(' ').trim();
  }
  return '';
}

function hasAnthropicText(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.content)) return false;
  return body.content.some((block) => {
    if (!block || typeof block !== 'object') return false;
    const b = block as Record<string, unknown>;
    return b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0;
  });
}

function hasChatCompletionsText(body: Record<string, unknown>): boolean {
  if (!Array.isArray(body.choices)) return false;
  return body.choices.some((choice) => {
    if (!choice || typeof choice !== 'object') return false;
    const c = choice as Record<string, unknown>;
    const msg = c.message && typeof c.message === 'object' ? (c.message as Record<string, unknown>) : null;
    if (msg && extractChatContentText(msg.content).length > 0) return true;
    if (typeof c.text === 'string' && c.text.trim().length > 0) return true;
    return false;
  });
}

function hasOpenAiResponsesText(body: Record<string, unknown>): boolean {
  if (typeof body.output_text === 'string' && body.output_text.trim().length > 0) return true;
  if (Array.isArray(body.output)) {
    for (const item of body.output) {
      if (!item || typeof item !== 'object') continue;
      const it = item as Record<string, unknown>;
      if (typeof it.text === 'string' && it.text.trim().length > 0) return true;
      if (Array.isArray(it.content)) {
        for (const part of it.content) {
          if (!part || typeof part !== 'object') continue;
          const p = part as Record<string, unknown>;
          if ((p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string' && p.text.trim().length > 0) {
            return true;
          }
        }
      }
    }
  }
  return hasChatCompletionsText(body);
}

/**
 * Strictly validates that a 2xx provider response contains a non-empty completion text
 * (or non-empty embedding vector for embedding probes) and no embedded error payload.
 */
export function hasNonEmptyProviderReply(
  provider: ApiPreflightProvider,
  kind: 'chat' | 'embedding',
  parsedBody: unknown,
): boolean {
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) return false;
  const body = parsedBody as Record<string, unknown>;
  if (body.error) return false;

  if (kind === 'embedding') {
    if (provider === 'google') {
      const embObj = body.embedding && typeof body.embedding === 'object' ? (body.embedding as Record<string, unknown>) : null;
      const values = embObj?.values;
      return Array.isArray(values) && values.length > 0 && typeof values[0] === 'number';
    }
    if (!Array.isArray(body.data) || body.data.length === 0) return false;
    const first = body.data[0];
    if (!first || typeof first !== 'object') return false;
    const emb = (first as Record<string, unknown>).embedding;
    return Array.isArray(emb) && emb.length > 0 && typeof emb[0] === 'number';
  }

  const usage = body.usage && typeof body.usage === 'object' ? (body.usage as Record<string, unknown>) : null;
  const usageMeta = body.usageMetadata && typeof body.usageMetadata === 'object' ? (body.usageMetadata as Record<string, unknown>) : null;
  const incompleteReason =
    body.incomplete_details && typeof body.incomplete_details === 'object'
      ? (body.incomplete_details as Record<string, unknown>).reason
      : undefined;
  const incompleteWithTokens =
    body.status === 'incomplete'
    && Number(usage?.output_tokens ?? 0) > 0
    && (incompleteReason === undefined || incompleteReason === 'max_output_tokens');
  const chatLengthWithUsage =
    Array.isArray(body.choices)
    && body.choices.some((c) => c && typeof c === 'object' && (c as Record<string, unknown>).finish_reason === 'length')
    && Number(usage?.completion_tokens ?? 0) > 0;
  const googleMaxTokensWithUsage =
    Array.isArray(body.candidates)
    && body.candidates.some((c) => c && typeof c === 'object' && (c as Record<string, unknown>).finishReason === 'MAX_TOKENS')
    && (Number(usageMeta?.candidatesTokenCount ?? 0) > 0 || Number(usageMeta?.thoughtsTokenCount ?? 0) > 0);

  switch (provider) {
    case 'google': {
      if (!Array.isArray(body.candidates) || body.candidates.length === 0) return false;
      if (googleMaxTokensWithUsage) return true;
      return body.candidates.some((cand) => {
        if (!cand || typeof cand !== 'object') return false;
        const content = (cand as Record<string, unknown>).content;
        if (!content || typeof content !== 'object') return false;
        const parts = (content as Record<string, unknown>).parts;
        if (!Array.isArray(parts)) return false;
        return parts.some((p) => {
          if (!p || typeof p !== 'object') return false;
          const part = p as Record<string, unknown>;
          // Ignore thought-only parts with no actual non-thought reply text
          if (part.thought === true) return false;
          return typeof part.text === 'string' && part.text.trim().length > 0;
        });
      });
    }
    case 'anthropic':
      return hasAnthropicText(body);
    case 'openai':
      return hasOpenAiResponsesText(body) || incompleteWithTokens || chatLengthWithUsage;
    case 'openrouter':
      return hasChatCompletionsText(body) || hasAnthropicText(body) || chatLengthWithUsage;
    case 'xai':
    case 'particle':
      return hasChatCompletionsText(body) || hasOpenAiResponsesText(body) || chatLengthWithUsage || incompleteWithTokens;
    case 'voyage':
      return false;
  }
}

function classifyHttpFailure(status: number): ApiPreflightCode {
  if (status === 401) return 'API-PREFLIGHT-AUTH-401';
  if (status === 402) return 'API-PREFLIGHT-QUOTA-402';
  if (status === 403) return 'API-PREFLIGHT-FORBIDDEN-403';
  if (status === 429) return 'API-PREFLIGHT-RATE-OR-QUOTA-429';
  if (status >= 500) return 'API-PREFLIGHT-SERVER-5XX';
  return 'API-PREFLIGHT-HTTP-ERROR';
}

/**
 * Estimates the exact worst-case ledger reservation (USD) for all live/unmocked targets in one preflight pass.
 * Used by callers that check an authorizing run/program ledger before dispatching any probe.
 */
export function estimateApiPreflightReservationUsd(
  targets: readonly ApiPreflightTarget[],
  options: { baseUrls?: Partial<Record<ApiPreflightProvider, string>>; now?: Date } = {},
): number {
  const baseUrls = options.baseUrls ?? {};
  const now = options.now ?? new Date();
  let total = 0;
  for (const target of targets) {
    if (baseUrls[target.provider]) continue;
    try {
      const req = buildProviderProbeRequest(target, 'estimate-placeholder', undefined, now);
      const priced = priceRequest(req.url, req.body, { now });
      if (priced) total += reservationUsd(priced);
    } catch {
      // Unpriced or unpinned targets fail closed inside runApiPreflight without sending a network call.
    }
  }
  return total;
}

/**
 * Executes ONE minimal live probe per required provider key and fails closed immediately
 * on missing env var, 401/402/403/429/5xx/4xx, transport error, or empty HTTP 200 reply.
 */
export async function runApiPreflight(options: RunApiPreflightOptions): Promise<ApiPreflightReport> {
  const env = options.env ?? process.env;
  const rawFetch = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_API_PREFLIGHT_TIMEOUT_MS;
  const baseUrls = options.baseUrls ?? {};
  const now = options.now ?? new Date();

  // Validate EVERY programmatic baseUrl override fail-closed as loopback BEFORE touching any credential or fetch.
  for (const [prov, overrideUrl] of Object.entries(baseUrls)) {
    if (overrideUrl !== undefined) {
      assertLoopbackUrl(overrideUrl, `baseUrls.${prov}`);
    }
  }

  type PlannedProbe = {
    index: number;
    target: ApiPreflightTarget;
    key: string;
    req: BuiltProbeRequest;
    metered: boolean;
    baseUrlOverride: boolean;
  };

  const results: Array<ApiPreflightProbeResult | null> = Array.from({ length: options.targets.length }, () => null);
  const planned: PlannedProbe[] = [];
  let leaseUsd = 0;

  for (let i = 0; i < options.targets.length; i++) {
    const target = options.targets[i]!;
    const isMockOverride = Boolean(baseUrls[target.provider]);
    const rawKey = env[target.env_var];
    const key = typeof rawKey === 'string' ? rawKey.trim() : '';
    if (!key) {
      results[i] = {
        provider: target.provider,
        env_var: target.env_var,
        model: target.model,
        kind: target.kind,
        base_url_override: isMockOverride,
        ok: false,
        status: null,
        code: 'API-PREFLIGHT-MISSING-KEY',
        duration_ms: 0,
        error_summary: `missing required environment variable ${target.env_var}`,
      };
      continue;
    }

    let req: BuiltProbeRequest;
    try {
      const requestKey = isMockOverride ? MOCK_PREFLIGHT_CREDENTIAL : key;
      req = buildProviderProbeRequest(target, requestKey, baseUrls[target.provider], now);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results[i] = {
        provider: target.provider,
        env_var: target.env_var,
        model: target.model,
        kind: target.kind,
        base_url_override: isMockOverride,
        ok: false,
        status: null,
        code: 'API-PREFLIGHT-ENDPOINT-PIN',
        duration_ms: 0,
        error_summary: redactProviderText(msg, env, [key]) || 'unpinned OpenRouter model',
      };
      continue;
    }

    if (!isMockOverride) {
      try {
        const priced = priceRequest(req.url, req.body, { now });
        if (!priced) {
          results[i] = {
            provider: target.provider,
            env_var: target.env_var,
            model: target.model,
            kind: target.kind,
            base_url_override: false,
            ok: false,
            status: null,
            code: 'API-PREFLIGHT-UNMETERED',
            duration_ms: 0,
            error_summary: `ledger does not meter ${new URL(req.url).hostname}; refusing unmetered paid request`,
          };
          continue;
        }
        leaseUsd += reservationUsd(priced);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        results[i] = {
          provider: target.provider,
          env_var: target.env_var,
          model: target.model,
          kind: target.kind,
          base_url_override: false,
          ok: false,
          status: null,
          code: 'API-PREFLIGHT-UNMETERED',
          duration_ms: 0,
          error_summary: redactProviderText(msg, env, [key]) || 'cannot price paid probe in ledger',
        };
        continue;
      }
    }

    planned.push({ index: i, target, key, req, metered: !isMockOverride, baseUrlOverride: isMockOverride });
  }

  // Every paid request against real provider endpoints is reserved and settled through BudgetRun + installPaidRequestGuard
  // inside a durable SQLite ledger, NEVER raising an existing ledger's authorized program_cap_usd.
  const hasMeteredProbes = planned.some((p) => p.metered);
  let effectiveLease = 0;
  let committedUsd = 0;
  let measuredUsd = 0;
  let usageUnknownUsd = 0;
  let durableLedgerPath: string | null = null;
  let budgetRun: BudgetRun | null = null;
  let joinedBefore: { actual_usd: number; measured_usd: number; usage_unknown_usd: number } | null = null;
  let guard: { uninstall(): void } | null = null;
  let budgetBlockedReason: string | null = null;

  if (hasMeteredProbes) {
    const rawMaxBudget = options.maxBudgetUsd;
    if (rawMaxBudget !== undefined && (!Number.isFinite(rawMaxBudget) || rawMaxBudget <= 0)) {
      budgetBlockedReason = `invalid maxBudgetUsd (${String(rawMaxBudget)}); refusing paid API preflight`;
    } else if (rawMaxBudget !== undefined && leaseUsd > rawMaxBudget + 1e-9) {
      budgetBlockedReason = `probe reservation $${leaseUsd.toFixed(4)} exceeds authorized budget $${rawMaxBudget.toFixed(4)}; refusing paid API preflight`;
    }

    const defaultLease = Number((Math.ceil(leaseUsd * 100) / 100 + 0.02).toFixed(2));
    effectiveLease = rawMaxBudget !== undefined
      ? Number(Math.max(leaseUsd, Math.min(defaultLease, rawMaxBudget)).toFixed(6))
      : defaultLease;

    const rawLedgerTarget = options.ledgerPath
      ? resolve(options.ledgerPath)
      : resolve('results', '.api-preflight', 'preflight-api-ledger.sqlite');
    mkdirSync(dirname(rawLedgerTarget), { recursive: true });
    const chosenLedgerPath = ledgerPaths(rawLedgerTarget).ledger;
    durableLedgerPath = chosenLedgerPath;

    if (!budgetBlockedReason && options.joinRunId) {
      if (!existsSync(chosenLedgerPath)) {
        budgetBlockedReason = `authorizing ledger ${chosenLedgerPath} does not exist for run ${options.joinRunId}; refusing paid API preflight`;
      } else {
        const status = ledgerStatus({ ledgerPath: chosenLedgerPath, runId: options.joinRunId });
        const progRemaining = status.totals.program_cap_usd === null ? Infinity : (status.totals.remaining_usd ?? 0);
        const runRemaining = status.run ? status.run.remaining_usd : 0;
        if (!status.run || status.run.finished_at !== null) {
          budgetBlockedReason = `run ${options.joinRunId} is not open in ${chosenLedgerPath}; refusing paid API preflight`;
        } else if (progRemaining + 1e-9 < leaseUsd) {
          budgetBlockedReason = `ledger ${chosenLedgerPath} has $${Math.max(0, progRemaining).toFixed(4)} remaining under program cap $${(status.totals.program_cap_usd ?? 0).toFixed(2)}, below probe reservation $${leaseUsd.toFixed(4)}; refusing without raising cap`;
        } else if (runRemaining + 1e-9 < leaseUsd) {
          budgetBlockedReason = `run lease ${options.joinRunId} in ${chosenLedgerPath} has $${Math.max(0, runRemaining).toFixed(4)} remaining, below probe reservation $${leaseUsd.toFixed(4)}; refusing paid API preflight`;
        } else {
          effectiveLease = Number(leaseUsd.toFixed(6));
          budgetRun = BudgetRun.join({
            runId: options.joinRunId,
            ledgerPath: chosenLedgerPath,
          });
          const before = budgetRun.summary();
          joinedBefore = {
            actual_usd: before.actual_usd,
            measured_usd: before.measured_usd,
            usage_unknown_usd: before.usage_unknown_usd,
          };
          guard = installPaidRequestGuard(budgetRun, { chargeRefusals: options.chargeRefusals, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
        }
      }
    } else if (!budgetBlockedReason) {
      let createdHere = false;
      if (!existsSync(chosenLedgerPath)) {
        const headroom = options.initialHeadroomUsd !== undefined && Number.isFinite(options.initialHeadroomUsd) && options.initialHeadroomUsd >= 0
          ? options.initialHeadroomUsd
          : 0.5;
        const uncappedInit = Number((effectiveLease + headroom).toFixed(2));
        const initCap = rawMaxBudget !== undefined
          ? Number(Math.max(effectiveLease, Math.min(uncappedInit, rawMaxBudget)).toFixed(6))
          : uncappedInit;
        try {
          initLedger({ ledgerPath: chosenLedgerPath, programCapUsd: initCap, reason: 'api-preflight 1-call provider probes' });
          createdHere = true;
        } catch (err) {
          // Concurrent first-time creator won the race; fall through to the existing-ledger check below.
          if (!existsSync(chosenLedgerPath)) throw err;
        }
      }
      if (!createdHere) {
        const status = ledgerStatus({ ledgerPath: chosenLedgerPath });
        const committed = status.totals.committed_usd;
        const cap = status.totals.program_cap_usd ?? 0;
        const remaining = cap - committed;
        if (remaining + 1e-9 < effectiveLease) {
          const neededCap = Number((committed + effectiveLease + 0.5).toFixed(2));
          budgetBlockedReason = `ledger ${chosenLedgerPath} has $${Math.max(0, remaining).toFixed(4)} remaining under program cap $${cap.toFixed(2)}, below probe reservation $${effectiveLease.toFixed(2)}; refusing without raising cap (fix: only after the user approves the new cap, run bun runner/ledger/budget-ledger.ts set-cap --budget-ledger ${chosenLedgerPath} --program-cap-usd ${neededCap.toFixed(2)} --reason "raise preflight probe cap")`;
        }
      }

      if (!budgetBlockedReason) {
        budgetRun = BudgetRun.open({
          runner: 'api-preflight',
          budgetUsd: effectiveLease,
          ledgerPath: chosenLedgerPath,
        });
        guard = installPaidRequestGuard(budgetRun, { chargeRefusals: options.chargeRefusals, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) });
      }
    }
  }

  try {
    for (const { index, target, key, req, metered, baseUrlOverride } of planned) {
      if (metered && budgetBlockedReason) {
        results[index] = {
          provider: target.provider,
          env_var: target.env_var,
          model: target.model,
          kind: target.kind,
          base_url_override: false,
          ok: false,
          status: null,
          code: 'API-PREFLIGHT-BUDGET-EXCEEDED',
          duration_ms: 0,
          error_summary: budgetBlockedReason,
        };
        continue;
      }

      const t0 = performance.now();
      let status: number | null = null;
      let bodyText = '';

      try {
        const send = metered ? globalThis.fetch : rawFetch;
        const res = await send(req.url, {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(req.body),
          redirect: 'error',
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.status;
        bodyText = await res.text();
      } catch (err) {
        const isBudget = err instanceof BudgetExceededError;
        const msg = err instanceof Error ? err.message : String(err);
        const redacted = redactProviderText(msg, env, [key]) || (isBudget ? 'ledger budget refusal' : 'transport error');
        results[index] = {
          provider: target.provider,
          env_var: target.env_var,
          model: target.model,
          kind: target.kind,
          base_url_override: baseUrlOverride,
          ok: false,
          status: null,
          code: isBudget ? 'API-PREFLIGHT-BUDGET-EXCEEDED' : 'API-PREFLIGHT-TRANSPORT-ERROR',
          duration_ms: Math.max(0, Math.round(performance.now() - t0)),
          error_summary: redacted,
        };
        continue;
      }

      const durationMs = Math.max(0, Math.round(performance.now() - t0));

      if (status < 200 || status >= 300) {
        const code = classifyHttpFailure(status);
        const summary = extractRedactedErrorSummary(bodyText, env, key);
        const fallback = status === 402
          ? 'HTTP 402 payment required / depleted credits'
          : `HTTP ${status}`;
        results[index] = {
          provider: target.provider,
          env_var: target.env_var,
          model: target.model,
          kind: target.kind,
          base_url_override: baseUrlOverride,
          ok: false,
          status,
          code,
          duration_ms: durationMs,
          error_summary: summary ?? fallback,
        };
        continue;
      }

      let parsed: unknown = null;
      try {
        parsed = bodyText.trim() ? JSON.parse(bodyText) : null;
      } catch {
        parsed = null;
      }

      if (!hasNonEmptyProviderReply(target.provider, target.kind, parsed)) {
        const errDetail = extractRedactedErrorSummary(bodyText, env, key);
        results[index] = {
          provider: target.provider,
          env_var: target.env_var,
          model: target.model,
          kind: target.kind,
          base_url_override: baseUrlOverride,
          ok: false,
          status,
          code: 'API-PREFLIGHT-EMPTY-200',
          duration_ms: durationMs,
          error_summary: errDetail
            ? `empty or invalid HTTP ${status} reply (${errDetail})`
            : `empty HTTP ${status} reply (zero non-empty text/candidates/content)`,
        };
        continue;
      }

      if (target.provider === 'openrouter' && req.openrouterPin) {
        const pinProblem = openrouterEndpointProblem(parsed, req.openrouterPin);
        if (pinProblem) {
          results[index] = {
            provider: target.provider,
            env_var: target.env_var,
            model: target.model,
            kind: target.kind,
            base_url_override: baseUrlOverride,
            ok: false,
            status,
            code: 'API-PREFLIGHT-ENDPOINT-MISMATCH',
            duration_ms: durationMs,
            error_summary: redactProviderText(pinProblem, env, [key]),
          };
          continue;
        }
      }

      results[index] = {
        provider: target.provider,
        env_var: target.env_var,
        model: target.model,
        kind: target.kind,
        base_url_override: baseUrlOverride,
        ok: true,
        status,
        code: 'OK',
        duration_ms: durationMs,
        error_summary: null,
      };
    }
  } finally {
    guard?.uninstall();
    if (budgetRun) {
      const closed = budgetRun.close();
      if (joinedBefore) {
        committedUsd = Math.max(0, Number((closed.actual_usd - joinedBefore.actual_usd).toFixed(6)));
        measuredUsd = Math.max(0, Number((closed.measured_usd - joinedBefore.measured_usd).toFixed(6)));
        usageUnknownUsd = Math.max(0, Number((closed.usage_unknown_usd - joinedBefore.usage_unknown_usd).toFixed(6)));
      } else {
        committedUsd = closed.actual_usd;
        measuredUsd = closed.measured_usd;
        usageUnknownUsd = closed.usage_unknown_usd;
      }
    }
  }

  const probes = results.filter((p): p is ApiPreflightProbeResult => p !== null);
  const passed = probes.filter((p) => p.ok).length;
  const failed = probes.length - passed;
  const mocked = probes.some((p) => p.base_url_override);
  return ApiPreflightReportSchema.parse({
    schema: EVAL_API_PREFLIGHT_SCHEMA,
    verdict: failed === 0 ? 'pass' : 'fail',
    ok: failed === 0,
    checked_at: new Date().toISOString(),
    mocked,
    skipped_reason: null,
    ledger: {
      path: durableLedgerPath,
      lease_usd: effectiveLease,
      committed_usd: committedUsd,
      measured_usd: measuredUsd,
      usage_unknown_usd: usageUnknownUsd,
      spent_usd: measuredUsd,
    },
    summary: {
      total: probes.length,
      passed,
      failed,
    },
    probes,
  });
}

export function formatApiPreflightSummary(report: ApiPreflightReport): string {
  const header = `api-preflight: ${report.verdict.toUpperCase()} (${report.summary.passed}/${report.summary.total} provider keys passed)`;
  const lines = [header];
  for (const p of report.probes) {
    const tag = p.ok ? 'PASS' : 'FAIL';
    const statusStr = p.status === null ? 'no-http' : `HTTP ${p.status}`;
    const errPart = p.error_summary ? ` — ${p.error_summary}` : '';
    lines.push(`  [${tag}] ${p.provider} (${p.env_var}, model=${p.model}): ${statusStr} ${p.code} (${p.duration_ms}ms)${errPart}`);
  }
  return lines.join('\n');
}

// ---- CLI -----------------------------------------------------------------------------------------------------------

function usage(): string {
  return [
    'Usage:',
    '  bun scripts/eval-rigor/api-preflight.ts [--models provider:model,...] [--providers google,anthropic,openai]',
    '      [--manifest <manifest.json>] [--prereg <prereg.json>] [--cells a,b] [--shard <name>]',
    '      [--gemini-cli-route native|openrouter-fallback] [--base-url provider=http://127.0.0.1:<port>]',
    '      [--ledger <preflight-api-ledger.sqlite>] [--join-run-id <runId>] [--max-budget-usd <usd>] [--timeout-ms 30000] [--charge-refusals] [--json] [--out <path>]',
  ].join('\n');
}

function parseCliArgs(argv: string[]) {
  const singles = new Map<string, string>();
  const models: string[] = [];
  const providers: string[] = [];
  const baseUrlSpecs: string[] = [];
  const flags = new Set<string>();
  const valueFlags = new Set([
    '--models',
    '--providers',
    '--manifest',
    '--prereg',
    '--cells',
    '--shard',
    '--gemini-cli-route',
    '--base-url',
    '--ledger',
    '--join-run-id',
    '--max-budget-usd',
    '--timeout-ms',
    '--out',
  ]);
  const boolFlags = new Set(['--json', '--forbid-base-url-override', '--charge-refusals', '--help', '-h']);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (boolFlags.has(a)) {
      flags.add(a);
    } else if (valueFlags.has(a)) {
      const next = argv[i + 1];
      if (next === undefined || next === '' || (next.startsWith('--') && (valueFlags.has(next) || boolFlags.has(next)))) {
        throw new Error(`missing value for ${a}`);
      }
      if (a === '--models') models.push(...next.split(/[\s,]+/).filter(Boolean));
      else if (a === '--providers') providers.push(...next.split(/[\s,]+/).filter(Boolean));
      else if (a === '--base-url') baseUrlSpecs.push(next);
      else singles.set(a, next);
      i++;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  return { singles, models, providers, baseUrlSpecs, flags };
}

function readJsonArg(path: string, flagName: string): unknown {
  if (!existsSync(path)) {
    throw new Error(`${flagName} file does not exist: ${path}`);
  }
  return JSON.parse(readFileSync(path, 'utf8'));
}

if (import.meta.main) {
  (async () => {
    const { singles, models, providers, baseUrlSpecs, flags } = parseCliArgs(process.argv.slice(2));
    if (flags.has('--help') || flags.has('-h')) {
      console.log(usage());
      process.exitCode = 0;
      return;
    }

    const timeoutRaw = singles.get('--timeout-ms');
    const timeoutMs = timeoutRaw !== undefined ? Number(timeoutRaw) : DEFAULT_API_PREFLIGHT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new Error(`invalid --timeout-ms: ${timeoutRaw}`);
    }

    const maxBudgetRaw = singles.get('--max-budget-usd');
    const maxBudgetUsd = maxBudgetRaw !== undefined ? Number(maxBudgetRaw) : undefined;
    if (maxBudgetUsd !== undefined && (!Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0)) {
      throw new Error(`invalid --max-budget-usd: ${maxBudgetRaw}`);
    }

    const routeRaw = singles.get('--gemini-cli-route');
    if (routeRaw !== undefined && routeRaw !== 'native' && routeRaw !== 'openrouter-fallback') {
      throw new Error(`invalid --gemini-cli-route: ${routeRaw} (expected native or openrouter-fallback)`);
    }

    const manifestPath = singles.get('--manifest');
    const preregPath = singles.get('--prereg');
    const cellsRaw = singles.get('--cells');
    const cells = cellsRaw ? cellsRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const shard = singles.get('--shard') ?? null;

    if (!manifestPath && !preregPath && models.length === 0 && providers.length === 0) {
      throw new Error('specify at least one of --models, --providers, --manifest, or --prereg');
    }

    const targets = resolveApiPreflightTargets({
      models,
      providers,
      manifest: manifestPath ? readJsonArg(manifestPath, '--manifest') : undefined,
      prereg: preregPath ? readJsonArg(preregPath, '--prereg') : undefined,
      cells,
      shard,
      geminiRoute: routeRaw as 'native' | 'openrouter-fallback' | undefined,
    });

    const forbidOverrides = flags.has('--forbid-base-url-override');
    if (forbidOverrides && (baseUrlSpecs.length > 0 || (process.env[API_PREFLIGHT_MOCK_URLS_ENV] ?? '').trim().length > 0)) {
      throw new Error(`--forbid-base-url-override is active: refusing --base-url or ${API_PREFLIGHT_MOCK_URLS_ENV} on a live launch`);
    }

    const baseUrls = {
      ...baseUrlsFromEnv(process.env),
      ...parseLoopbackBaseUrls(baseUrlSpecs),
    };

    const outPath = singles.get('--out');
    const joinRunId = singles.get('--join-run-id');
    const ledgerPath = singles.get('--ledger') ?? (outPath ? join(dirname(resolve(outPath)), 'preflight-api-ledger.sqlite') : undefined);

    if (outPath) {
      const canonical = (p: string): string => {
        const abs = resolve(p);
        try { return realpathSync(abs); } catch {
          try { return join(realpathSync(dirname(abs)), basename(abs)); } catch { return abs; }
        }
      };
      const outCanon = canonical(outPath);
      const lp = ledgerPath ? ledgerPaths(resolve(ledgerPath)) : null;
      const protectedInputs: Array<[string, string | undefined]> = [
        ['--manifest', manifestPath],
        ['--prereg', preregPath],
        ['--ledger', ledgerPath ? resolve(ledgerPath) : undefined],
        ['--ledger (.sqlite)', lp?.ledger],
        ['--ledger (.json legacy)', lp?.legacy],
        ['--ledger (-wal)', lp ? `${lp.ledger}-wal` : undefined],
        ['--ledger (-shm)', lp ? `${lp.ledger}-shm` : undefined],
      ];
      for (const [label, inputPath] of protectedInputs) {
        if (inputPath && canonical(inputPath) === outCanon) {
          throw new Error(`--out ${outPath} aliases ${label} (${inputPath}); refusing to overwrite input or ledger`);
        }
      }
    }

    const report = await runApiPreflight({
      targets,
      env: process.env,
      baseUrls,
      ledgerPath,
      joinRunId,
      maxBudgetUsd,
      timeoutMs,
      chargeRefusals: flags.has('--charge-refusals'),
    });
    if (outPath) {
      const absOut = resolve(outPath);
      mkdirSync(dirname(absOut), { recursive: true });
      const tmpOut = join(dirname(absOut), `.${basename(absOut)}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
      try {
        writeFileSync(tmpOut, JSON.stringify(report, null, 2) + '\n');
        renameSync(tmpOut, absOut);
      } catch (err) {
        try { rmSync(tmpOut, { force: true }); } catch { /* ignore cleanup error */ }
        throw err;
      }
    }

    if (flags.has('--json')) {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      console.log(formatApiPreflightSummary(report));
    }
    process.exitCode = report.ok ? 0 : 1;
  })().catch((err) => {
    console.error(`api-preflight: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }).finally(() => {
    closeLedgers();
  });
}
