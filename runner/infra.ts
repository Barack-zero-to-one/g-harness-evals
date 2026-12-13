/**
 * Shared infrastructure-noise control (Anthropic Feb 2026) and reasoning-model
 * latency/output-ceiling guards for all eval runners (runner/, frontier-harbor/,
 * ideal-harness/, quick-eval/).
 *
 * Key invariants:
 *   1. Separate guaranteed container memory floor (--memory-reservation) from a
 *      generous ~3x spike ceiling (--memory), clamped safely below host RAM, so
 *      strict 1x caps never trigger spurious OOM swings.
 *   2. Inspect container exit via docker inspect --format "{{.State.OOMKilled}}"
 *      before removing the container, and classify OOMKilled=true explicitly as
 *      infra_error (never model_failure or harness_error).
 *   3. Stamp a compact additive infra record on every emitted trial row.
 *   4. Enforce sane Gemini 4 Neon/Carbon reasoning defaults: timeout >= 300s
 *      (420s preferred for Neon) and explicit 24,576 maxOutputTokens ceiling
 *      (avoiding both 16K silent empty-200 truncation and uncapped 65K runaway
 *      thinking loops).
 */

import { cpus as osCpus, totalmem as osTotalmem } from 'node:os';

/** Additive infrastructure envelope stamped on every emitted trial row. */
export interface TrialInfra {
  host_cpus: number | null;
  host_ram_mb: number | null;
  /** Observed container memory limit in MB from docker inspect (null when unobserved/unbounded). */
  container_mem_limit_mb: number | null;
  /** Observed container CPU cap from docker inspect (null when unobserved/unbounded). */
  container_cpus: number | null;
  /** Observed OOMKilled flag from docker inspect (null when container inspection did not run or failed). */
  oom_killed: boolean | null;
  utc_started_at: string;
  /** Observed container memory floor (MemoryReservation) in MB from docker inspect (null when unobserved). */
  container_mem_reservation_mb?: number | null;
  /** Requested container memory ceiling in MB (recorded separately from observed docker inspect limits). */
  requested_mem_limit_mb?: number | null;
  /** Requested container memory reservation floor in MB (recorded separately from observed limits). */
  requested_mem_reservation_mb?: number | null;
  /** Requested container CPU limit (recorded separately from observed limits). */
  requested_cpus?: number | null;
  /** Non-empty diagnostic if container inspection failed or inspected zero containers. */
  inspect_error?: string | null;
}

export interface ContainerResourceInput {
  /** Guaranteed memory floor in MB (default 2048). */
  floorMemMb?: number;
  /** Spike headroom multiplier above floor (default 3x). */
  spikeMultiplier?: number;
  /** Optional explicit ceiling override in MB (clamped to host guard). */
  ceilingMemMb?: number;
  /** Maximum fraction of host RAM a single container ceiling may claim (default 0.85). */
  hostRamGuardRatio?: number;
  /** Requested container vCPUs (default min(4, host_cpus)). */
  cpus?: number;
  /** Optional host overrides for deterministic testing. */
  hostCpus?: number;
  hostRamMb?: number;
}

export interface ContainerResourceSpec {
  host_cpus: number;
  host_ram_mb: number;
  mem_reservation_mb: number;
  mem_limit_mb: number;
  cpus: number;
}

export interface ContainerInspectInfra {
  oom_killed: boolean;
  container_mem_limit_mb: number | null;
  container_mem_reservation_mb: number | null;
  container_cpus: number | null;
}

export type ExecResult = { status: number | null; stdout: string; stderr: string };
export type AsyncExecFn = (args: string[], timeoutMs?: number) => Promise<ExecResult>;

export const DEFAULT_SPIKE_MULTIPLIER = 3;
export const DEFAULT_HOST_RAM_GUARD_RATIO = 0.85;
export const DEFAULT_RUNNER_FLOOR_MEM_MB = 2048;
export const DEFAULT_WEEK_FLOOR_MEM_MB = 4096;

/** Gemini 4 Neon/Carbon reasoning-model safety bounds. */
export const GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS = 24_576;
export const GEMINI_4_SILENT_TRUNCATION_FLOOR = 16_384;
export const GEMINI_4_RUNAWAY_CEILING = 65_536;
export const REASONING_MIN_TIMEOUT_SEC = 300;
export const GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC = 420;

const GEMINI_4_REASONING_RE = /(?:^|[:/])gemini-4-(?:neon|carbon|hydrogen)(?:$|[^a-z0-9])/i;
const GEMINI_4_NEON_RE = /(?:^|[:/])gemini-4-neon(?:$|[^a-z0-9])/i;

/** Probe the host CPU count and total RAM in MiB. */
export function probeHostResources(overrides?: { hostCpus?: number; hostRamMb?: number }): {
  host_cpus: number;
  host_ram_mb: number;
} {
  const detectedCpus = Math.max(1, osCpus().length || 1);
  const detectedRamMb = Math.max(512, Math.round(osTotalmem() / (1024 * 1024)));
  const host_cpus =
    typeof overrides?.hostCpus === 'number' && Number.isFinite(overrides.hostCpus) && overrides.hostCpus >= 1
      ? Math.floor(overrides.hostCpus)
      : detectedCpus;
  const host_ram_mb =
    typeof overrides?.hostRamMb === 'number' && Number.isFinite(overrides.hostRamMb) && overrides.hostRamMb >= 512
      ? Math.floor(overrides.hostRamMb)
      : detectedRamMb;
  return { host_cpus, host_ram_mb };
}

/**
 * Compute floor-vs-ceiling container resource limits: separates guaranteed RAM floor
 * from a generous ~3x spike ceiling clamped to a host-safe guard ratio (default 85% of host RAM).
 */
export function computeContainerResources(input: ContainerResourceInput = {}): ContainerResourceSpec {
  const { host_cpus, host_ram_mb } = probeHostResources({
    hostCpus: input.hostCpus,
    hostRamMb: input.hostRamMb,
  });
  const guardRatio =
    typeof input.hostRamGuardRatio === 'number' && input.hostRamGuardRatio > 0 && input.hostRamGuardRatio <= 1
      ? input.hostRamGuardRatio
      : DEFAULT_HOST_RAM_GUARD_RATIO;
  const hostGuardMb = Math.max(512, Math.floor(host_ram_mb * guardRatio));
  const floorRaw =
    typeof input.floorMemMb === 'number' && Number.isFinite(input.floorMemMb) && input.floorMemMb > 0
      ? Math.floor(input.floorMemMb)
      : DEFAULT_RUNNER_FLOOR_MEM_MB;
  const multiplier =
    typeof input.spikeMultiplier === 'number' && Number.isFinite(input.spikeMultiplier) && input.spikeMultiplier >= 1
      ? input.spikeMultiplier
      : DEFAULT_SPIKE_MULTIPLIER;
  const ceilingRaw =
    typeof input.ceilingMemMb === 'number' && Number.isFinite(input.ceilingMemMb) && input.ceilingMemMb > 0
      ? Math.floor(input.ceilingMemMb)
      : Math.round(floorRaw * multiplier);

  const mem_limit_mb = Math.max(512, Math.min(ceilingRaw, hostGuardMb));
  const mem_reservation_mb = Math.max(256, Math.min(floorRaw, mem_limit_mb));
  const requestedCpus =
    typeof input.cpus === 'number' && Number.isFinite(input.cpus) && input.cpus > 0
      ? input.cpus
      : Math.min(4, host_cpus);
  const cpus = Number(Math.max(1, Math.min(requestedCpus, host_cpus)).toFixed(2));

  return {
    host_cpus,
    host_ram_mb,
    mem_reservation_mb,
    mem_limit_mb,
    cpus,
  };
}

/** Format Docker CLI resource flags separating guaranteed floor from spike ceiling. */
export function containerResourceDockerArgs(spec: Pick<ContainerResourceSpec, 'mem_reservation_mb' | 'mem_limit_mb' | 'cpus'>): string[] {
  return [
    '--memory-reservation',
    spec.mem_reservation_mb + 'm',
    '--memory',
    spec.mem_limit_mb + 'm',
    '--cpus',
    String(spec.cpus),
  ];
}

export function observedOom(receipts: Array<{ oom_killed?: unknown; containers_inspected?: unknown; inspect_error?: unknown } | null | undefined>): boolean | null {
  if (receipts.some((r) => r?.oom_killed === true)) return true;
  if (!receipts.length || receipts.some((r) => !r || r.oom_killed !== false ||
    (typeof r.inspect_error === 'string' && r.inspect_error.trim()) ||
    (typeof r.containers_inspected === 'number' && r.containers_inspected <= 0))) return null;
  return false;
}

/** Parse stdout from docker inspect --format "{{.State.OOMKilled}}". */
export function parseOomKilledOutput(stdout: string): boolean {
  return stdout.trim().toLowerCase() === 'true';
}

/**
 * Parse stdout from
 * docker inspect --format "{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}".
 */
export function parseContainerInfraInspect(stdout: string): ContainerInspectInfra {
  const parts = stdout.trim().split(/\s+/);
  const oom_killed = (parts[0] ?? '').toLowerCase() === 'true';
  const memBytes = Number(parts[1] ?? 0);
  const resBytes = Number(parts[2] ?? 0);
  const nanoCpus = Number(parts[3] ?? 0);
  return {
    oom_killed,
    container_mem_limit_mb: Number.isFinite(memBytes) && memBytes > 0 ? Math.round(memBytes / (1024 * 1024)) : null,
    container_mem_reservation_mb: Number.isFinite(resBytes) && resBytes > 0 ? Math.round(resBytes / (1024 * 1024)) : null,
    container_cpus: Number.isFinite(nanoCpus) && nanoCpus > 0 ? Number((nanoCpus / 1e9).toFixed(2)) : null,
  };
}

async function defaultAsyncExec(args: string[], timeoutMs = 15_000): Promise<ExecResult> {
  const proc = Bun.spawn(args, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
  try {
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { status, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** Inspect whether a container was killed by the Linux OOM killer before removing it. */
export async function inspectContainerOom(
  containerName: string,
  execFn: AsyncExecFn = defaultAsyncExec,
): Promise<boolean> {
  if (!containerName.trim()) return false;
  try {
    const res = await execFn(['docker', 'inspect', '--format', '{{.State.OOMKilled}}', containerName], 15_000);
    if (res.status !== 0) return false;
    return parseOomKilledOutput(res.stdout);
  } catch {
    return false;
  }
}

/** Inspect OOM status and applied container memory/CPU limits before removing a container. */
export async function inspectContainerInfra(
  containerName: string,
  execFn: AsyncExecFn = defaultAsyncExec,
): Promise<ContainerInspectInfra | null> {
  if (!containerName.trim()) return null;
  try {
    const res = await execFn(
      [
        'docker',
        'inspect',
        '--format',
        '{{.State.OOMKilled}} {{.HostConfig.Memory}} {{.HostConfig.MemoryReservation}} {{.HostConfig.NanoCpus}}',
        containerName,
      ],
      15_000,
    );
    if (res.status !== 0) return null;
    return parseContainerInfraInspect(res.stdout);
  } catch {
    return null;
  }
}

/** Build the compact additive infra record stamped on every trial row. */
export function buildTrialInfra(opts: {
  startedAt?: string;
  resources?: Partial<Pick<ContainerResourceSpec, 'mem_limit_mb' | 'mem_reservation_mb' | 'cpus'>> | null;
  containerMemLimitMb?: number | null;
  containerMemReservationMb?: number | null;
  containerCpus?: number | null;
  requestedMemLimitMb?: number | null;
  requestedMemReservationMb?: number | null;
  requestedCpus?: number | null;
  inspectError?: string | null;
  oomKilled?: boolean | null;
  hostCpus?: number | null;
  hostRamMb?: number | null;
  /** When true (offline reconversion), never fall back to probing the current converter machine's CPU/RAM. */
  skipHostProbe?: boolean;
} = {}): TrialInfra {
  const validCpus = typeof opts.hostCpus === 'number' && Number.isFinite(opts.hostCpus) && opts.hostCpus >= 1 ? Math.floor(opts.hostCpus) : null;
  const validRam = typeof opts.hostRamMb === 'number' && Number.isFinite(opts.hostRamMb) && opts.hostRamMb >= 512 ? Math.floor(opts.hostRamMb) : null;
  const host = opts.skipHostProbe
    ? { host_cpus: validCpus, host_ram_mb: validRam }
    : probeHostResources({ hostCpus: validCpus ?? undefined, hostRamMb: validRam ?? undefined });
  const container_mem_limit_mb =
    opts.containerMemLimitMb !== undefined
      ? opts.containerMemLimitMb
      : (opts.resources?.mem_limit_mb ?? null);
  const container_mem_reservation_mb =
    opts.containerMemReservationMb !== undefined
      ? opts.containerMemReservationMb
      : (opts.resources?.mem_reservation_mb ?? null);
  const container_cpus =
    opts.containerCpus !== undefined
      ? opts.containerCpus
      : (opts.resources?.cpus ?? null);
  const oom_killed = opts.oomKilled === null ? null : Boolean(opts.oomKilled);
  return {
    host_cpus: host.host_cpus,
    host_ram_mb: host.host_ram_mb,
    container_mem_limit_mb,
    container_cpus,
    oom_killed,
    utc_started_at: opts.startedAt ?? new Date().toISOString(),
    ...(container_mem_reservation_mb !== null ? { container_mem_reservation_mb } : {}),
    ...(opts.requestedMemLimitMb !== undefined ? { requested_mem_limit_mb: opts.requestedMemLimitMb } : {}),
    ...(opts.requestedMemReservationMb !== undefined ? { requested_mem_reservation_mb: opts.requestedMemReservationMb } : {}),
    ...(opts.requestedCpus !== undefined ? { requested_cpus: opts.requestedCpus } : {}),
    ...(opts.inspectError ? { inspect_error: opts.inspectError } : {}),
  };
}

/** True when canonicalModel names a Gemini 4 reasoning model (Neon, Carbon, Hydrogen). */
export function isGemini4ReasoningModel(canonicalModel: string): boolean {
  return GEMINI_4_REASONING_RE.test(canonicalModel.trim());
}

/** True when canonicalModel names Gemini 4 Neon. */
export function isGemini4Neon(canonicalModel: string): boolean {
  return GEMINI_4_NEON_RE.test(canonicalModel.trim());
}

/** Recommended timeout and output-token ceiling for Gemini 4 reasoning models, or null for others. */
export function recommendedReasoningLimits(canonicalModel: string): {
  timeoutSec: number;
  timeoutMs: number;
  maxOutputTokens: number;
} | null {
  if (!isGemini4ReasoningModel(canonicalModel)) return null;
  const timeoutSec = isGemini4Neon(canonicalModel)
    ? GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC
    : REASONING_MIN_TIMEOUT_SEC;
  return {
    timeoutSec,
    timeoutMs: timeoutSec * 1000,
    maxOutputTokens: GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
  };
}

/** Resolve default timeout in seconds for a model (or list of models). */
export function resolveReasoningTimeoutSec(
  models: string | readonly string[],
  fallbackSec = REASONING_MIN_TIMEOUT_SEC,
): number {
  const list = typeof models === 'string' ? [models] : models;
  let best = fallbackSec;
  for (const m of list) {
    const rec = recommendedReasoningLimits(m);
    if (rec && rec.timeoutSec > best) best = rec.timeoutSec;
  }
  return best;
}

/** Resolve default maxOutputTokens for a model, using 24,576 for Gemini 4 Neon/Carbon. */
export function resolveReasoningMaxOutputTokens(canonicalModel: string, fallbackTokens: number): number {
  const rec = recommendedReasoningLimits(canonicalModel);
  return rec ? rec.maxOutputTokens : fallbackTokens;
}

/**
 * Audit a Gemini 4 Neon/Carbon runner configuration against known latency and thinking-loop
 * failure modes:
 *   - timeoutSec < 300s (and < 420s advisory for Neon)
 *   - maxOutputTokens <= 16,384 (silent empty HTTP 200 truncation risk)
 *   - maxOutputTokens >= 65,536 (uncapped runaway thinking loop risk)
 */
export function auditReasoningLimits(
  canonicalModel: string,
  opts: { timeoutSec?: number; maxOutputTokens?: number },
): { ok: boolean; warnings: string[] } {
  if (!isGemini4ReasoningModel(canonicalModel)) return { ok: true, warnings: [] };
  const warnings: string[] = [];
  const neon = isGemini4Neon(canonicalModel);
  if (typeof opts.timeoutSec === 'number' && Number.isFinite(opts.timeoutSec)) {
    if (opts.timeoutSec < REASONING_MIN_TIMEOUT_SEC) {
      warnings.push(
        canonicalModel +
          ' timeout ' +
          opts.timeoutSec +
          's is below minimum ' +
          REASONING_MIN_TIMEOUT_SEC +
          's for reasoning models',
      );
    } else if (neon && opts.timeoutSec < GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC) {
      warnings.push(
        canonicalModel +
          ' timeout ' +
          opts.timeoutSec +
          's is below preferred ' +
          GEMINI_4_NEON_RECOMMENDED_TIMEOUT_SEC +
          's for Gemini 4 Neon',
      );
    }
  }
  if (typeof opts.maxOutputTokens === 'number' && Number.isFinite(opts.maxOutputTokens)) {
    if (opts.maxOutputTokens <= GEMINI_4_SILENT_TRUNCATION_FLOOR) {
      warnings.push(
        canonicalModel +
          ' maxOutputTokens ' +
          opts.maxOutputTokens +
          ' <= ' +
          GEMINI_4_SILENT_TRUNCATION_FLOOR +
          ' risks silent empty-200 truncation; prefer ' +
          GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
      );
    } else if (opts.maxOutputTokens >= GEMINI_4_RUNAWAY_CEILING) {
      warnings.push(
        canonicalModel +
          ' maxOutputTokens ' +
          opts.maxOutputTokens +
          ' >= ' +
          GEMINI_4_RUNAWAY_CEILING +
          ' risks runaway thinking loops; prefer ' +
          GEMINI_4_RECOMMENDED_MAX_OUTPUT_TOKENS,
      );
    }
  }
  return { ok: warnings.length === 0, warnings };
}
