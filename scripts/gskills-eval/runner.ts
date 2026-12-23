#!/usr/bin/env bun
/**
 * Fail-closed metered runner for 4-bucket x 4-axis gskills evaluations on Pi 1.5.0.
 *
 * Enforces:
 *   1. Keyless two-sided planted-bug selftest before touching live API keys (R152).
 *   2. 1-call live API preflight debited against the run's shared SQLite lease (R152).
 *   3. Strict SQLite lease metering proxy with hard USD cap (default $15.00), per-key
 *      control.finalize() + waitForSettled() draining, separate measured vs usage_unknown
 *      reservation accounting, and fail-closed reconciliation.
 *   4. Isolated --internal Docker containers (zero outbound internet, zero DNS,
 *      --cap-drop ALL, --security-opt no-new-privileges, --pids-limit 256, zero host skill mounts
 *      on Plain arm, read-only /opt/gskills-repo mount ONLY on gskills arm, 3x RAM ceiling headroom,
 *      OOMKilled / Docker launch / verifier startup failures classified as infra_error, provider
 *      outages classified as model_error, timeouts kept in denominator, zero leftover containers).
 *   5. Incremental streaming transcript accumulator fed every complete Pi stdout event line
 *      (never truncating scoring metrics even past the diagnostic transcript cap) plus host-frozen
 *      pre-turn stderr resolver telemetry captured before the first assistant message.
 *   6. Post-proxy Harbor separate artifact verifier (--network none --read-only Docker sandbox)
 *      running AFTER proxy shutdown so synchronous Docker grading never stalls sibling proxy streams.
 */

import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetRun, closeRun, ledgerStatus, verifyLedger } from '../../runner/ledger/budget-ledger.ts';
import { canonicalLookup } from '../../runner/pricing/model-pricing.ts';
import {
  KEY_ENV,
  ProxyControl,
  startLeaseProxy,
  type MeteringProxy,
  type ProviderName,
  type UsageLine,
} from '../../runner/proxy/metering-proxy.ts';
import { ensureInternalNetwork } from '../../runner/trial/docker.ts';
import { isCapRefusal } from '../../runner/trial/proxy.ts';
import { runApiPreflight, type ApiPreflightTarget } from '../eval-rigor/api-preflight.ts';
import { runGskillsEvalSelftest } from './selftest.ts';
import { GSKILLS_DELIVERABLE_TASKS } from './tasks.ts';
import type {
  BucketSummary,
  DeliverableTaskSpec,
  EfficiencyObservation,
  ProcessObservation,
  TrialErrorClass,
  TrialScorecard,
} from './types.ts';
import {
  aggregateBucketMatrix,
  buildTrialScorecard,
  computePairedRegressiveFlips,
  materializeTaskWorkspace,
  runSeparateVerifier,
} from './verifier.ts';
import { piAnthropicModel } from '../ideal-harness/pi-models.ts';

export const REPO_ROOT = resolve(import.meta.dir, '../..');
export const DEFAULT_PI_IMAGE = 'harness-eval/pi:dev';
export const DEFAULT_CAP_USD = 15.0;
export const DEFAULT_MODELS = ['anthropic:claude-opus-5-6', 'google:gemini-4-neon'] as const;
export const DEFAULT_ARMS = ['plain', 'gskills'] as const;
const VALID_ARMS = new Set<string>(DEFAULT_ARMS);

export type EvalArm = 'plain' | 'gskills';

export interface RunGskillsEvalOptions {
  outDir: string;
  runId?: string;
  capUsd?: number;
  models?: readonly string[];
  arms?: readonly EvalArm[];
  taskIds?: readonly string[];
  gskillsRepoDir?: string;
  catalogMode?: 'standalone' | 'all';
  topGate?: number;
  topK?: number;
  image?: string;
  concurrency?: number;
  timeoutSec?: number;
  maxOutputTokens?: number;
  skipPreflight?: boolean;
}

export interface RunGskillsEvalSummary {
  schema: 'gskills-eval-run/1';
  run_id: string;
  started_at: string;
  ended_at: string;
  cap_usd: number;
  models: string[];
  arms: EvalArm[];
  task_ids: string[];
  gskills_repo_dir: string | null;
  catalog_mode: 'standalone' | 'all';
  top_gate: number;
  reconciliation: {
    ledger_ok: boolean;
    ledger_problems: string[];
    proxy_usage_usd: number;
    measured_usage_usd: number;
    reserved_unknown_usd: number;
    usage_unknown_requests: number;
    ledger_committed_usd: number;
    preflight_usd: number;
    undrained_requests: number;
    diff_usd: number;
    reconciled_exact: boolean;
  };
  by_model_arm: Array<{
    model: string;
    arm: EvalArm;
    buckets: BucketSummary[];
  }>;
  trials: TrialScorecard[];
}

export function resolveProvider(canonicalModel: string): {
  provider: ProviderName;
  model: string;
  envVar: string;
} {
  const idx = canonicalModel.indexOf(':');
  if (idx <= 0 || idx === canonicalModel.length - 1) {
    throw new Error('Invalid canonical model (expected provider:model): ' + canonicalModel);
  }
  const provider = canonicalModel.slice(0, idx) as ProviderName;
  const model = canonicalModel.slice(idx + 1).trim();
  const envVar = KEY_ENV[provider];
  if (!envVar || !model) {
    throw new Error('Unsupported provider in canonical model: ' + canonicalModel);
  }
  return { provider, model, envVar };
}

export function buildPiModelsConfig(
  canonicalModel: string,
  proxyBaseUrl: string,
  maxTokens: number,
): { providerArg: string; modelArg: string; json: Record<string, unknown> } {
  const { provider, model } = resolveProvider(canonicalModel);
  if (provider === 'anthropic') {
    return {
      providerArg: 'anthropic',
      modelArg: model,
      json: {
        providers: {
          anthropic: {
            baseUrl: proxyBaseUrl + '/anthropic',
            apiKey: '$HE_MODEL_API_KEY',
            ...piAnthropicModel(model, Math.min(maxTokens, 10_240)),
          },
        },
      },
    };
  }
  if (provider === 'google') {
    const geminiCap = Math.min(maxTokens, 24_576);
    return {
      providerArg: 'eval-google',
      modelArg: model,
      json: {
        providers: {
          'eval-google': {
            baseUrl: proxyBaseUrl + '/google/v1beta',
            apiKey: '$HE_MODEL_API_KEY',
            api: 'google-generative-ai',
            models: [
              {
                id: model,
                reasoning: true,
                contextWindow: 1_048_576,
                maxTokens: geminiCap,
                thinkingLevelMap: {
                  off: null,
                  minimal: null,
                  low: 'low',
                  medium: 'medium',
                  high: 'high',
                  xhigh: null,
                  max: null,
                },
              },
            ],
          },
        },
      },
    };
  }
  if (provider === 'openai') {
    return {
      providerArg: 'openai',
      modelArg: model,
      json: {
        providers: {
          openai: {
            baseUrl: proxyBaseUrl + '/openai/v1',
            apiKey: '$HE_MODEL_API_KEY',
            modelOverrides: { [model]: { maxTokens } },
          },
        },
      },
    };
  }
  throw new Error('Unsupported provider for Pi gskills runner: ' + canonicalModel);
}

export interface ParsedPiTranscript {
  turns: number;
  tool_calls: number;
  stop_reason: string | null;
  error_detail: string | null;
  resolver_observed: boolean;
  resolver_error: string | null;
  resolver_fired: boolean;
  resolver_top1: string | null;
  resolver_matches: string[];
  attempted_skills: string[];
  loaded_skills: string[];
  verified_before_finish: boolean;
}

const PROVIDER_ERROR_RE =
  /^(?:(?:429|5\d\d)\b|[A-Za-z]+ API error \((?:429|5\d\d)\))|^Connection error|fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENOTFOUND|socket hang up|overloaded_error|rate_limit_error|RESOURCE_EXHAUSTED|UNAVAILABLE/i;

export function isProviderErrorDetail(detail: string | null | undefined): boolean {
  if (!detail) return false;
  return PROVIDER_ERROR_RE.test(detail.trim());
}

export function classifyTrialErrorClass(input: {
  arm: EvalArm;
  executed: boolean;
  capRefused: number;
  oomKilled: boolean;
  dockerLaunchFailed?: boolean;
  transcriptWriteError?: boolean;
  verifierInfraError: string | null;
  timedOut: boolean;
  exitCode: number;
  stopReason: string | null;
  errorDetail?: string | null;
  providerUpstreamError?: boolean;
  resolverObserved: boolean;
  resolverError: string | null;
  outcomePass: boolean;
}): TrialErrorClass {
  if (!input.executed || input.capRefused > 0) return 'cap_stopped';
  if (input.oomKilled || input.dockerLaunchFailed || input.transcriptWriteError || input.verifierInfraError !== null) {
    return 'infra_error';
  }
  if (input.timedOut) return 'timeout';
  if (
    (input.stopReason === 'error' && (isProviderErrorDetail(input.errorDetail) || input.providerUpstreamError)) ||
    (input.exitCode !== 0 && input.providerUpstreamError && input.stopReason === 'error')
  ) {
    return 'model_error';
  }
  if (input.exitCode !== 0 || input.stopReason === 'error') return 'harness_error';
  if (input.arm === 'gskills' && (!input.resolverObserved || input.resolverError !== null)) {
    return 'harness_error';
  }
  return input.outcomePass ? 'none' : 'model_failure';
}

/**
 * Streaming line-by-line accumulator for Pi JSON stdout + pre-turn stderr telemetry.
 * Processes every complete line live without bounding memory to the full transcript size.
 */
export class PiTranscriptAccumulator {
  private turns = 0;
  private toolCalls = 0;
  private stopReason: string | null = null;
  private errorDetail: string | null = null;
  private seenAssistantMessage = false;
  public seenAnyPiJson = false;

  private resolverObserved = false;
  private resolverError: string | null = null;
  private resolverFired = false;
  private resolverTop1: string | null = null;
  private readonly resolverMatches = new Set<string>();

  private readonly attemptedSkills = new Set<string>();
  private readonly loadedSkills = new Set<string>();
  private readonly pendingSkillCalls = new Map<string, string[]>();
  private readonly pendingVerifyCalls = new Map<string, number>();

  private seq = 0;
  private lastWriteSeq = -1;
  private lastVerifiedSeq = -1;

  private applyResolveEvent(ev: any): void {
    if (!ev || ev.type !== 'gskills_eval_resolve' || this.resolverObserved || this.resolverError !== null) return;
    if (ev.event === 'resolve') {
      this.resolverObserved = true;
      this.resolverFired = Boolean(ev.fired);
      if (typeof ev.top1 === 'string') this.resolverTop1 = ev.top1;
      for (const s of ev.suggestions ?? []) {
        if (s?.id) this.resolverMatches.add(String(s.id));
      }
    } else if (ev.event === 'resolve_error') {
      this.resolverError = String(ev.error ?? 'unknown resolve_error');
    }
  }

  /** Feed one complete stderr line live; accepted ONLY before the first assistant message_end on stdout. */
  public feedStderrLine(rawLine: string): void {
    if (this.seenAssistantMessage) return;
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{') || !trimmed.includes('"gskills_eval_resolve"')) return;
    try {
      this.applyResolveEvent(JSON.parse(trimmed));
    } catch {}
  }

  /** Feed one complete stdout line live. */
  public feedStdoutLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith('{')) return;
    let ev: any;
    try {
      ev = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (ev?.type) this.seenAnyPiJson = true;

    if (ev?.type === 'gskills_eval_resolve' && !this.seenAssistantMessage) {
      this.applyResolveEvent(ev);
      return;
    }

    if (ev?.type === 'message_end' && ev?.message?.role === 'assistant') {
      this.seenAssistantMessage = true;
      this.turns += 1;
      if (typeof ev.message.stopReason === 'string') this.stopReason = ev.message.stopReason;
      if (typeof ev.message.errorMessage === 'string' && ev.message.errorMessage) {
        this.errorDetail = ev.message.errorMessage;
      }
      const content = Array.isArray(ev.message.content) ? ev.message.content : [];
      for (const block of content) {
        if (block?.type === 'toolCall' || block?.type === 'tool_use') {
          this.seq += 1;
          this.toolCalls += 1;
          const callId = typeof block.id === 'string' ? block.id : '';
          const name = String(block.name ?? '').toLowerCase();
          const argsObj = block.arguments ?? block.input ?? {};
          const matchedSlugs: string[] = [];
          if (name === 'read' || name === 'bash') {
            const targetText =
              name === 'read'
                ? String((argsObj as any)?.path ?? (argsObj as any)?.file_path ?? '')
                : String((argsObj as any)?.command ?? '');
            for (const m of targetText.matchAll(/\/skills\/([a-z0-9._-]+)\/SKILL\.md/gi)) {
              this.attemptedSkills.add(m[1]);
              matchedSlugs.push(m[1]);
            }
          }
          if (callId && matchedSlugs.length > 0) {
            this.pendingSkillCalls.set(callId, matchedSlugs);
          }
          if (name === 'write' || name === 'edit') {
            this.lastWriteSeq = this.seq;
          } else if ((name === 'bash' || name === 'read') && this.lastWriteSeq > 0) {
            if (callId) this.pendingVerifyCalls.set(callId, this.seq);
            else this.lastVerifiedSeq = this.seq;
          }
        }
      }
      return;
    }

    if (ev?.type === 'tool_execution_end') {
      const callId = typeof ev.toolCallId === 'string' ? ev.toolCallId : '';
      const isErr = Boolean(ev.isError);
      if (callId && this.pendingSkillCalls.has(callId)) {
        if (!isErr) {
          for (const s of this.pendingSkillCalls.get(callId)!) this.loadedSkills.add(s);
        }
        this.pendingSkillCalls.delete(callId);
      }
      if (callId && this.pendingVerifyCalls.has(callId)) {
        const vSeq = this.pendingVerifyCalls.get(callId)!;
        if (!isErr && vSeq > this.lastVerifiedSeq) this.lastVerifiedSeq = vSeq;
        this.pendingVerifyCalls.delete(callId);
      }
      return;
    }

    if (ev?.type === 'message_end' && ev?.message?.role === 'toolResult') {
      const callId = typeof ev.message.toolCallId === 'string' ? ev.message.toolCallId : '';
      const isErr = Boolean(ev.message.isError);
      if (callId && this.pendingSkillCalls.has(callId)) {
        if (!isErr) {
          for (const s of this.pendingSkillCalls.get(callId)!) this.loadedSkills.add(s);
        }
        this.pendingSkillCalls.delete(callId);
      }
      if (callId && this.pendingVerifyCalls.has(callId)) {
        const vSeq = this.pendingVerifyCalls.get(callId)!;
        if (!isErr && vSeq > this.lastVerifiedSeq) this.lastVerifiedSeq = vSeq;
        this.pendingVerifyCalls.delete(callId);
      }
    }
  }

  public snapshot(): ParsedPiTranscript {
    return {
      turns: this.turns,
      tool_calls: this.toolCalls,
      stop_reason: this.stopReason,
      error_detail: this.errorDetail,
      resolver_observed: this.resolverObserved,
      resolver_error: this.resolverError,
      resolver_fired: this.resolverFired,
      resolver_top1: this.resolverTop1,
      resolver_matches: [...this.resolverMatches],
      attempted_skills: [...this.attemptedSkills],
      loaded_skills: [...this.loadedSkills],
      verified_before_finish: this.lastWriteSeq > 0 && this.lastVerifiedSeq > this.lastWriteSeq,
    };
  }
}

export function parsePiTranscriptAndTrace(stdout: string, preTurnResolverLine?: string | null): ParsedPiTranscript {
  const acc = new PiTranscriptAccumulator();
  if (preTurnResolverLine) acc.feedStderrLine(preTurnResolverLine);
  for (const line of stdout.split('\n')) acc.feedStdoutLine(line);
  return acc.snapshot();
}

export function summarizeUsage(lines: readonly UsageLine[]): {
  usd: number;
  measured_usd: number;
  reserved_unknown_usd: number;
  usage_unknown_requests: number;
  upstream_error_requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cap_refused: number;
} {
  let usd = 0;
  let measuredUsd = 0;
  let reservedUnknownUsd = 0;
  let usageUnknown = 0;
  let upstreamErrors = 0;
  let inp = 0;
  let out = 0;
  let cache = 0;
  let capRef = 0;
  for (const l of lines) {
    if (l.outcome === 'refused' && isCapRefusal(l)) capRef += 1;
    const status = Number((l as any).status ?? 0);
    if (status === 429 || status >= 500 || l.outcome === 'failed') upstreamErrors += 1;
    const actual = typeof l.actual_usd === 'number' && Number.isFinite(l.actual_usd) ? l.actual_usd : 0;
    usd += actual;
    if ((l as any).usage_unknown) {
      usageUnknown += 1;
      const rep = typeof (l as any).reported_usd === 'number' && Number.isFinite((l as any).reported_usd) ? (l as any).reported_usd : 0;
      measuredUsd += rep;
      reservedUnknownUsd += Math.max(0, actual - rep);
    } else {
      measuredUsd += actual;
    }
    const i = Number(l.input_tokens ?? 0) || 0;
    const c = Number(l.cached_tokens ?? 0) || 0;
    inp += Math.max(i, c);
    out += Number(l.output_tokens ?? 0) || 0;
    cache += c;
  }
  return {
    usd: Number(usd.toFixed(6)),
    measured_usd: Number(measuredUsd.toFixed(6)),
    reserved_unknown_usd: Number(reservedUnknownUsd.toFixed(6)),
    usage_unknown_requests: usageUnknown,
    upstream_error_requests: upstreamErrors,
    input_tokens: inp,
    output_tokens: out,
    cache_read_tokens: cache,
    cap_refused: capRef,
  };
}

function inspectOomKilled(containerName: string): boolean {
  const res = spawnSync('docker', ['inspect', '--format', '{{.State.OOMKilled}}', containerName], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  return res.status === 0 && res.stdout.trim() === 'true';
}

function removeContainerBestEffort(containerName: string): void {
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore', timeout: 10_000 });
}

interface PiContainerResult {
  exit_code: number;
  timed_out: boolean;
  oom_killed: boolean;
  docker_launch_failed: boolean;
  transcript_write_error: boolean;
  transcript_truncated: boolean;
  wall_ms: number;
  parsed: ParsedPiTranscript;
  stderr_tail: string;
}

async function runPiTrialContainer(opts: {
  image: string;
  networkName: string;
  gateway: string;
  workspaceDir: string;
  stateDir: string;
  arm: EvalArm;
  gskillsRepoDir: string | null;
  catalogMode: 'standalone' | 'all';
  topGate: number;
  topK: number;
  providerArg: string;
  modelArg: string;
  proxyToken: string;
  task: DeliverableTaskSpec;
  timeoutSec: number;
  transcriptFile: string;
}): Promise<PiContainerResult> {
  const t0 = Date.now();
  const uid = process.getuid?.() ?? 1000;
  const gid = process.getgid?.() ?? 1000;
  const containerName = 'he-gskills-' + randomBytes(6).toString('hex');
  const envSpec = opts.task.resource_envelope;
  const extHostPath = join(REPO_ROOT, 'scripts', 'gskills-eval', 'pi-extension.ts');

  const dockerArgs = [
    'run',
    '--init',
    '--name',
    containerName,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--pids-limit',
    '256',
    '--user',
    uid + ':' + gid,
    '--cpus',
    String(envSpec.cpu_ceiling),
    '--memory-reservation',
    envSpec.mem_floor_mb + 'm',
    '--memory',
    envSpec.mem_ceiling_mb + 'm',
    '--network',
    opts.networkName,
    '--add-host',
    'host.docker.internal:' + opts.gateway,
    '-w',
    '/workspace',
    '-v',
    resolve(opts.workspaceDir) + ':/workspace:rw',
    '-v',
    resolve(opts.stateDir) + ':/harness-state:rw',
    '-e',
    'HOME=/harness-state',
    '-e',
    'PI_CODING_AGENT_DIR=/harness-state/pi/agent',
    '-e',
    'PI_OFFLINE=1',
    '-e',
    'PI_SKIP_VERSION_CHECK=1',
    '-e',
    'PI_TELEMETRY=0',
    '-e',
    'CI=1',
    '-e',
    'TERM=dumb',
    '-e',
    'NO_COLOR=1',
    '-e',
    'TZ=UTC',
    '-e',
    'HE_MODEL_API_KEY',
  ];

  if (opts.arm === 'gskills' && opts.gskillsRepoDir && existsSync(opts.gskillsRepoDir)) {
    dockerArgs.push(
      '-v',
      resolve(opts.gskillsRepoDir) + ':/opt/gskills-repo:ro',
      '-v',
      extHostPath + ':/opt/gskills-eval/pi-extension.ts:ro',
      '-e',
      'GSKILLS_REPO_DIR=/opt/gskills-repo',
      '-e',
      'GSKILLS_STATE_ROOT=/harness-state/gskills-state',
      '-e',
      'GSKILLS_TRACE_PATH=/harness-state/gskills-trace.jsonl',
      '-e',
      'GSKILLS_CATALOG_MODE=' + opts.catalogMode,
      '-e',
      'GSKILLS_TOP_GATE=' + String(opts.topGate),
      '-e',
      'GSKILLS_TOP_K=' + String(opts.topK),
    );
  }

  dockerArgs.push(
    '--entrypoint',
    '/opt/harness/node_modules/.bin/pi',
    opts.image,
    '--mode',
    'json',
    '--provider',
    opts.providerArg,
    '--model',
    opts.modelArg,
    '--thinking',
    'medium',
    '--session-dir',
    '/harness-state/pi/sessions',
  );
  if (opts.arm === 'gskills') {
    dockerArgs.push('-e', '/opt/gskills-eval/pi-extension.ts');
  }
  dockerArgs.push('--', opts.task.instruction);

  return await new Promise((resolvePromise) => {
    const child = spawn('docker', dockerArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME ?? '/root',
        HE_MODEL_API_KEY: opts.proxyToken,
      },
    });
    const acc = new PiTranscriptAccumulator();
    let diagStdout = '';
    let diagStderr = '';
    let transcriptTruncated = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    const MAX_DIAG_STDOUT = 8 * 1024 * 1024;
    const MAX_DIAG_STDERR = 512 * 1024;

    child.stdout.on('data', (c: Buffer) => {
      const s = c.toString('utf8');
      if (diagStdout.length < MAX_DIAG_STDOUT) {
        const room = MAX_DIAG_STDOUT - diagStdout.length;
        diagStdout += s.slice(0, room);
        if (s.length > room) transcriptTruncated = true;
      } else {
        transcriptTruncated = true;
      }
      stdoutBuf += s;
      let nl: number;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        acc.feedStdoutLine(stdoutBuf.slice(0, nl));
        stdoutBuf = stdoutBuf.slice(nl + 1);
      }
    });
    child.stderr.on('data', (c: Buffer) => {
      const s = c.toString('utf8');
      if (diagStderr.length < MAX_DIAG_STDERR) diagStderr += s.slice(0, MAX_DIAG_STDERR - diagStderr.length);
      stderrBuf += s;
      let nl: number;
      while ((nl = stderrBuf.indexOf('\n')) >= 0) {
        acc.feedStderrLine(stderrBuf.slice(0, nl));
        stderrBuf = stderrBuf.slice(nl + 1);
      }
    });

    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      spawnSync('docker', ['kill', containerName], { stdio: 'ignore', timeout: 5_000 });
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    }, opts.timeoutSec * 1000);

    let settled = false;
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      removeContainerBestEffort(containerName);
      resolvePromise({
        exit_code: 125,
        timed_out: false,
        oom_killed: false,
        docker_launch_failed: true,
        transcript_write_error: false,
        transcript_truncated: false,
        wall_ms: Date.now() - t0,
        parsed: acc.snapshot(),
        stderr_tail: ('docker spawn error: ' + err.message).slice(-1000),
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (stdoutBuf.trim()) acc.feedStdoutLine(stdoutBuf);
      if (stderrBuf.trim()) acc.feedStderrLine(stderrBuf);
      const oomKilled = inspectOomKilled(containerName);
      removeContainerBestEffort(containerName);

      let transcriptWriteError = false;
      try {
        const suffix = (transcriptTruncated ? '\n# TRUNCATED: diagnostic transcript exceeded 8 MiB (scoring used full stream)\n' : '') + (diagStderr ? '\n# STDERR: ' + diagStderr : '');
        writeFileSync(opts.transcriptFile, diagStdout + suffix, 'utf8');
      } catch {
        transcriptWriteError = true;
      }

      const exitCode = timedOut ? 124 : (code ?? 2);
      const dockerLaunchFailed =
        !timedOut &&
        !acc.seenAnyPiJson &&
        (exitCode === 125 || /docker:|Unable to find image|Error response from daemon|OCI runtime/i.test(diagStderr));
      resolvePromise({
        exit_code: exitCode,
        timed_out: timedOut,
        oom_killed: oomKilled,
        docker_launch_failed: dockerLaunchFailed,
        transcript_write_error: transcriptWriteError,
        transcript_truncated: transcriptTruncated,
        wall_ms: Date.now() - t0,
        parsed: acc.snapshot(),
        stderr_tail: diagStderr.slice(-1000),
      });
    });
  });
}

export async function runGskillsEval(options: RunGskillsEvalOptions): Promise<RunGskillsEvalSummary> {
  const startedAt = new Date().toISOString();
  const outDirAbs = resolve(options.outDir);
  const runId = options.runId ?? 'gskills-eval-' + Date.now();
  const capUsd = options.capUsd ?? DEFAULT_CAP_USD;
  const models = [...(options.models ?? DEFAULT_MODELS)];
  const arms: EvalArm[] = [...(options.arms ?? DEFAULT_ARMS)];
  const knownTaskIds = new Set(GSKILLS_DELIVERABLE_TASKS.map((t) => t.id));
  if (options.taskIds) {
    const unknown = options.taskIds.filter((id) => !knownTaskIds.has(id));
    if (unknown.length > 0) throw new Error('Unknown task id(s): ' + unknown.join(', '));
  }
  const tasks = options.taskIds
    ? GSKILLS_DELIVERABLE_TASKS.filter((t) => options.taskIds!.includes(t.id))
    : [...GSKILLS_DELIVERABLE_TASKS];
  if (tasks.length === 0) throw new Error('At least one task must be selected');
  if (models.length === 0) throw new Error('At least one model must be selected');
  if (arms.length === 0) throw new Error('At least one arm must be selected');
  for (const a of arms) {
    if (!VALID_ARMS.has(a)) throw new Error('Unsupported arm (expected plain or gskills): ' + String(a));
  }
  if (new Set(models).size !== models.length) throw new Error('Duplicate model entries are not allowed');
  if (new Set(arms).size !== arms.length) throw new Error('Duplicate arm entries are not allowed');

  const catalogMode = options.catalogMode ?? 'standalone';
  const topGate = options.topGate ?? 0.6;
  const topK = options.topK ?? 3;
  const image = options.image ?? DEFAULT_PI_IMAGE;
  const rawConc = options.concurrency ?? 2;
  const rawTimeout = options.timeoutSec ?? 300;
  if (!Number.isInteger(rawConc) || rawConc < 1 || rawConc > 4) throw new Error('concurrency must be an integer 1..4');
  if (!Number.isFinite(rawTimeout) || rawTimeout < 300) throw new Error('timeoutSec must be a finite number >= 300');
  if (!Number.isFinite(topGate) || topGate < 0) throw new Error('topGate must be a non-negative finite number');
  if (!Number.isInteger(topK) || topK < 1) throw new Error('topK must be a positive integer');
  const concurrency = rawConc;
  const timeoutSec = Math.floor(rawTimeout);
  const maxOutputTokens = options.maxOutputTokens ?? 24_576;
  const gskillsRepoDir = options.gskillsRepoDir ? resolve(options.gskillsRepoDir) : null;

  if (!Number.isFinite(capUsd) || capUsd <= 0) throw new Error('capUsd must be positive');
  const proxyEnv: Record<string, string | undefined> = {};
  for (const m of models) {
    const { envVar } = resolveProvider(m);
    if (!canonicalLookup(m)) throw new Error('Model is not priced in model-pricing.ts: ' + m);
    // Validate Pi provider config before preflight so unsupported providers fail at $0.
    buildPiModelsConfig(m, 'http://127.0.0.1:1', maxOutputTokens);
    if (!process.env[envVar]) throw new Error('Missing API key env var: ' + envVar);
    proxyEnv[envVar] = process.env[envVar];
  }
  if (arms.includes('gskills')) {
    if (!gskillsRepoDir || !existsSync(join(gskillsRepoDir, 'lib/core/resolver.js'))) {
      throw new Error('gskills arm requires --gskills-repo containing lib/core/resolver.js');
    }
    if (catalogMode === 'standalone' && !existsSync(join(gskillsRepoDir, 'brain-modes.json'))) {
      throw new Error('standalone catalogMode requires brain-modes.json in --gskills-repo');
    }
  }

  if (existsSync(outDirAbs) && readdirSync(outDirAbs).length > 0) {
    throw new Error('Refusing to write into non-empty outDir: ' + outDirAbs);
  }
  mkdirSync(outDirAbs, { recursive: true });
  const ledgerDir = join(outDirAbs, 'budget');
  mkdirSync(ledgerDir, { recursive: true });
  const ledgerPath = join(ledgerDir, 'ledger.sqlite');
  const usageLogPath = join(outDirAbs, 'proxy-usage.ndjson');

  // Gate 1: Keyless planted-bug selftest (R152)
  const selfReport = await runGskillsEvalSelftest();
  writeFileSync(join(outDirAbs, 'selftest.json'), JSON.stringify(selfReport, null, 2) + '\n');
  if (!selfReport.ok) {
    throw new Error('Keyless selftest failed (' + selfReport.failed + ' checks); refusing to spend.');
  }

  interface Job {
    index: number;
    model: string;
    arm: EvalArm;
    task: DeliverableTaskSpec;
    trialId: string;
  }
  const jobs: Job[] = [];
  const seenTrialIds = new Set<string>();
  let idx = 0;
  for (const task of tasks) {
    for (const model of models) {
      const mSlug = model.replace(/[^a-z0-9]+/gi, '-').toLowerCase();
      for (const arm of arms) {
        const trialId = mSlug + '__' + arm + '__' + task.id;
        if (seenTrialIds.has(trialId)) throw new Error('Duplicate trialId planned: ' + trialId);
        seenTrialIds.add(trialId);
        jobs.push({ index: idx++, model, arm, task, trialId });
      }
    }
  }

  interface ExecutedJobRecord {
    job: Job;
    trialDir: string;
    wsDir: string;
    utcNow: string;
    executed: boolean;
    runRes: PiContainerResult;
    usage: ReturnType<typeof summarizeUsage>;
    jobError: string | null;
  }

  let leaseOpened = false;
  let netName: string | null = null;
  let proxy: MeteringProxy | null = null;
  let control: ProxyControl | null = null;
  let preflightUsd = 0;
  let undrainedRequests = 0;
  const execRecords: ExecutedJobRecord[] = new Array(jobs.length);

  const readUsageForKey = (key: string): UsageLine[] => {
    if (!existsSync(usageLogPath)) return [];
    const out: UsageLine[] = [];
    for (const line of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as UsageLine;
        if (parsed.key === key) out.push(parsed);
      } catch {}
    }
    return out;
  };

  try {
    BudgetRun.openLease({
      runId,
      leaseUsd: capUsd,
      ledgerPath,
      maxOutputTokens,
      newRun: true,
      allowGrow: false,
      runner: 'metering-proxy',
    });
    leaseOpened = true;

    // Gate 2: 1-call live API preflight
    if (!options.skipPreflight) {
      const byEnv = new Map<string, ApiPreflightTarget>();
      for (const m of models) {
        const { provider, model, envVar } = resolveProvider(m);
        if (!byEnv.has(envVar)) {
          byEnv.set(envVar, { provider, env_var: envVar, model, kind: 'chat' });
        }
      }
      const pf = await runApiPreflight({
        targets: [...byEnv.values()],
        ledgerPath,
        joinRunId: runId,
        maxBudgetUsd: capUsd,
        timeoutMs: 30_000,
      });
      writeFileSync(join(outDirAbs, 'api-preflight.json'), JSON.stringify(pf, null, 2) + '\n');
      preflightUsd = pf.ledger.spent_usd;
      if (!pf.ok) {
        throw new Error('API preflight failed: ' + pf.probes.filter((p) => !p.ok).map((p) => p.provider + ':' + p.error_summary).join('; '));
      }
    }

    // Gate 3: Isolated --internal Docker network
    netName = 'he-gskills-net-' + randomBytes(4).toString('hex');
    const net = await ensureInternalNetwork(netName);

    const controlToken = 'gskctl-' + randomBytes(16).toString('hex');
    proxy = startLeaseProxy(
      {
        host: net.gateway,
        port: 0,
        ledger: ledgerPath,
        leaseUsd: capUsd,
        runId,
        usageLog: usageLogPath,
        allowModels: models,
        maxOutputTokens,
        forbiddenMarkers: [],
        streaming: 'meter',
        upstream: {},
        newRun: false,
        allowLeaseGrow: false,
        controlToken,
        freeCountTokens: false,
        ablationLog: null,
        logSections: false,
        portFile: null,
        refuseHostedTools: true,
        captureBodies: null,
        captureMaxBytes: null,
        routeTexts: null,
        googleVia: null,
        reservationWaitMs: 60_000,
      },
      proxyEnv,
    );
    control = new ProxyControl('http://' + net.gateway + ':' + proxy.port, controlToken);

    let cursor = 0;
    let globalCapStopped = false;

    const emptyParsed: ParsedPiTranscript = {
      turns: 0,
      tool_calls: 0,
      stop_reason: null,
      error_detail: 'skipped after prior cap_stopped',
      resolver_observed: false,
      resolver_error: null,
      resolver_fired: false,
      resolver_top1: null,
      resolver_matches: [],
      attempted_skills: [],
      loaded_skills: [],
      verified_before_finish: false,
    };

    const runContainerJob = async (job: Job): Promise<ExecutedJobRecord> => {
      const trialDir = join(outDirAbs, 'trials', job.trialId);
      const wsDir = join(trialDir, 'workspace');
      const stateDir = join(trialDir, 'state');
      const piAgentDir = join(stateDir, 'pi', 'agent');
      mkdirSync(wsDir, { recursive: true });
      mkdirSync(piAgentDir, { recursive: true });
      materializeTaskWorkspace(job.task, wsDir);

      const skippedDueToCap = globalCapStopped;
      const utcNow = new Date().toISOString();
      const transcriptFile = join(trialDir, 'transcript.jsonl');

      let runRes: PiContainerResult = {
        exit_code: 0,
        timed_out: false,
        oom_killed: false,
        docker_launch_failed: false,
        transcript_write_error: false,
        transcript_truncated: false,
        wall_ms: 0,
        parsed: emptyParsed,
        stderr_tail: '',
      };
      let usage = summarizeUsage([]);

      if (!skippedDueToCap) {
        const slot = 'g' + job.index + '-' + randomBytes(3).toString('hex');
        const proxyKey = runId + ':' + job.trialId;
        const token = 'tok-' + randomBytes(12).toString('hex');
        const containerProxyBase = 'http://host.docker.internal:' + proxy!.port + '/' + slot;
        const modelCfg = buildPiModelsConfig(job.model, containerProxyBase, maxOutputTokens);
        writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify(modelCfg.json, null, 2) + '\n');

        await control!.bind(slot, proxyKey, token, [job.model]);
        try {
          runRes = await runPiTrialContainer({
            image,
            networkName: netName!,
            gateway: net.gateway,
            workspaceDir: wsDir,
            stateDir,
            arm: job.arm,
            gskillsRepoDir,
            catalogMode,
            topGate,
            topK,
            providerArg: modelCfg.providerArg,
            modelArg: modelCfg.modelArg,
            proxyToken: token,
            task: job.task,
            timeoutSec,
            transcriptFile,
          });
        } finally {
          await control!.unbind(slot).catch(() => {});
          const meter = await control!.finalize(proxyKey, 30_000).catch(() => null);
          if (!meter) {
            undrainedRequests += 1;
          } else {
            if (meter.undrained) undrainedRequests += meter.undrained;
            if (meter.metering_errors) undrainedRequests += meter.metering_errors;
          }
        }

        usage = summarizeUsage(readUsageForKey(proxyKey));
        if (usage.cap_refused > 0) globalCapStopped = true;
      }

      return {
        job,
        trialDir,
        wsDir,
        utcNow,
        executed: !skippedDueToCap,
        runRes,
        usage,
        jobError: null,
      };
    };

    const workers = Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
      while (cursor < jobs.length) {
        const myIdx = cursor++;
        const job = jobs[myIdx];
        try {
          execRecords[myIdx] = await runContainerJob(job);
        } catch (err) {
          const trialDir = join(outDirAbs, 'trials', job.trialId);
          const wsDir = join(trialDir, 'workspace');
          mkdirSync(trialDir, { recursive: true });
          const settledUsage = summarizeUsage(readUsageForKey(runId + ':' + job.trialId));
          execRecords[myIdx] = {
            job,
            trialDir,
            wsDir,
            utcNow: new Date().toISOString(),
            executed: true,
            runRes: {
              exit_code: 2,
              timed_out: false,
              oom_killed: false,
              docker_launch_failed: true,
              transcript_write_error: false,
              transcript_truncated: false,
              wall_ms: 0,
              parsed: emptyParsed,
              stderr_tail: '',
            },
            usage: settledUsage,
            jobError: err instanceof Error ? err.message : String(err),
          };
        }
      }
    });
    await Promise.allSettled(workers);
  } finally {
    if (control) {
      const settled = await control.waitForSettled(60_000).catch(() => null);
      if (!settled) {
        undrainedRequests += 1;
      } else if (!settled.settled) {
        undrainedRequests += Math.max(1, settled.inflight + (settled.open_entries ?? 0));
      }
    }
    if (proxy) {
      try { proxy.stop(); } catch {}
    }
    if (leaseOpened) {
      try { closeRun(ledgerPath, runId); } catch {}
    }
    if (netName) {
      spawnSync('docker', ['network', 'rm', netName], { stdio: 'ignore', timeout: 10_000 });
    }
  }

  // Post-proxy phase: grade all completed workspaces via Harbor separate artifact verifier
  // AFTER proxy shutdown so synchronous Docker grading never stalls sibling proxy streams.
  const scorecards: TrialScorecard[] = [];
  for (let jobIdx = 0; jobIdx < jobs.length; jobIdx++) {
    const job = jobs[jobIdx];
    const rec: ExecutedJobRecord = execRecords[jobIdx] ?? {
      job,
      trialDir: join(outDirAbs, 'trials', job.trialId),
      wsDir: join(outDirAbs, 'trials', job.trialId, 'workspace'),
      utcNow: new Date().toISOString(),
      executed: false,
      runRes: {
        exit_code: 2,
        timed_out: false,
        oom_killed: false,
        docker_launch_failed: true,
        transcript_write_error: false,
        transcript_truncated: false,
        wall_ms: 0,
        parsed: new PiTranscriptAccumulator().snapshot(),
        stderr_tail: 'worker rejected without execution record',
      },
      usage: summarizeUsage([]),
      jobError: 'worker rejected without execution record',
    };
    mkdirSync(rec.trialDir, { recursive: true });
    let grading: ReturnType<typeof runSeparateVerifier>['grading'];
    let hygiene: ReturnType<typeof runSeparateVerifier>['hygiene'];
    let gradeCatchErr: string | null = null;
    try {
      const verified = runSeparateVerifier(
        rec.job.task,
        rec.wsDir,
        rec.trialDir,
        rec.executed ? { sandboxMode: 'docker', dockerImage: image } : { sandboxMode: 'node-permission' },
      );
      grading = verified.grading;
      hygiene = verified.hygiene;
    } catch (err) {
      gradeCatchErr = err instanceof Error ? err.message : String(err);
      grading = {
        schema: 'gskills-eval-grading/1',
        task_id: rec.job.task.id,
        verifier_mode: 'separate',
        staged_files: [],
        missing_deliverables: [...rec.job.task.deliverables],
        dropped_undeclared_files: [],
        verifier_infra_error: gradeCatchErr,
        checks: [{ id: 'verifier_exception', passed: false, severity: 'required', detail: gradeCatchErr }],
        reward: {
          schema: 'harbor-reward/1',
          task_id: rec.job.task.id,
          reward: 0,
          pass: false,
          overall_score: 0,
          submission_exists: false,
          build_ok: false,
          checks_passed: 0,
          checks_total: 1,
          verifier_infra_error: gradeCatchErr,
        },
      };
      hygiene = {
        stray_temp_files: [],
        protected_files_untouched: false,
        modified_protected_files: [],
        deliverables_present: false,
        hygiene_score: 0,
      };
    }
    const verifierInfraErr = rec.jobError ?? gradeCatchErr ?? grading.verifier_infra_error;
    const errorClass = classifyTrialErrorClass({
      arm: rec.job.arm,
      executed: rec.executed,
      capRefused: rec.usage.cap_refused,
      oomKilled: rec.runRes.oom_killed,
      dockerLaunchFailed: rec.runRes.docker_launch_failed,
      transcriptWriteError: rec.runRes.transcript_write_error,
      verifierInfraError: verifierInfraErr,
      timedOut: rec.runRes.timed_out,
      exitCode: rec.runRes.exit_code,
      stopReason: rec.runRes.parsed.stop_reason,
      errorDetail: rec.runRes.parsed.error_detail,
      providerUpstreamError: rec.usage.upstream_error_requests > 0,
      resolverObserved: rec.runRes.parsed.resolver_observed,
      resolverError: rec.runRes.parsed.resolver_error,
      outcomePass: grading.reward.pass,
    });

    const proc: ProcessObservation = {
      should_trigger: rec.job.task.should_trigger,
      bucket: rec.job.task.bucket,
      expected_skills: [...rec.job.task.expected_skills],
      expected_required_helpers: [...(rec.job.task.expected_required_helpers ?? [])],
      resolver_observed: rec.runRes.parsed.resolver_observed,
      resolver_error: rec.runRes.parsed.resolver_error,
      resolver_fired: rec.runRes.parsed.resolver_fired,
      resolver_top1: rec.runRes.parsed.resolver_top1,
      resolver_matches: rec.runRes.parsed.resolver_matches,
      attempted_skills: rec.runRes.parsed.attempted_skills,
      loaded_skills: rec.runRes.parsed.loaded_skills,
      verified_before_finish: rec.runRes.parsed.verified_before_finish,
      tool_calls: rec.runRes.parsed.tool_calls,
    };
    const eff: EfficiencyObservation = {
      turns: rec.runRes.parsed.turns,
      tool_calls: rec.runRes.parsed.tool_calls,
      wall_ms: rec.runRes.wall_ms,
      input_tokens: rec.usage.input_tokens,
      output_tokens: rec.usage.output_tokens,
      cache_read_tokens: rec.usage.cache_read_tokens,
      usd: rec.usage.usd,
      usage_unknown_requests: rec.usage.usage_unknown_requests,
      reserved_unknown_usd: rec.usage.reserved_unknown_usd,
      transcript_truncated: rec.runRes.transcript_truncated,
      infra_error:
        rec.runRes.oom_killed ||
        rec.runRes.docker_launch_failed ||
        rec.runRes.transcript_write_error ||
        verifierInfraErr !== null,
      error_class: errorClass,
      regressive_flips: null,
      cpu_count: cpus().length,
      mem_mb: Math.round(totalmem() / (1024 * 1024)),
      utc_timestamp: rec.utcNow,
    };

    const card = buildTrialScorecard({
      trial_id: rec.job.trialId,
      task_id: rec.job.task.id,
      model: rec.job.model,
      arm: rec.job.arm,
      executed: rec.executed,
      grading,
      hygiene,
      process: proc,
      efficiency: eff,
    });
    scorecards.push(card);
    writeFileSync(join(rec.trialDir, 'scorecard.json'), JSON.stringify(card, null, 2) + '\n');
  }

  // Compute paired regressive flips after joining all completed pairs by (model, task_id), then refresh scorecards.
  computePairedRegressiveFlips(scorecards);
  for (const card of scorecards) {
    const trialDir = join(outDirAbs, 'trials', card.trial_id);
    mkdirSync(trialDir, { recursive: true });
    writeFileSync(join(trialDir, 'scorecard.json'), JSON.stringify(card, null, 2) + '\n');
  }

  const vLedger = verifyLedger(ledgerPath);
  const status = ledgerStatus({ ledgerPath, runId });
  const runRow = status.run;
  const allUsage: UsageLine[] = [];
  if (existsSync(usageLogPath)) {
    for (const line of readFileSync(usageLogPath, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        allUsage.push(JSON.parse(line) as UsageLine);
      } catch {
        undrainedRequests += 1;
      }
    }
  }
  const usageTotals = summarizeUsage(allUsage);
  const committedUsd = Number((runRow?.committed_usd ?? 0).toFixed(6));
  const diffUsd = Number(Math.abs(committedUsd - (usageTotals.usd + preflightUsd)).toFixed(6));
  const reconciledExact =
    vLedger.ok &&
    undrainedRequests === 0 &&
    usageTotals.usage_unknown_requests === 0 &&
    diffUsd <= 0.00001;

  const byModelArm: RunGskillsEvalSummary['by_model_arm'] = [];
  for (const model of models) {
    for (const arm of arms) {
      const sub = scorecards.filter((c) => c.model === model && c.arm === arm);
      byModelArm.push({ model, arm, buckets: aggregateBucketMatrix(sub) });
    }
  }

  const summary: RunGskillsEvalSummary = {
    schema: 'gskills-eval-run/1',
    run_id: runId,
    started_at: startedAt,
    ended_at: new Date().toISOString(),
    cap_usd: capUsd,
    models,
    arms,
    task_ids: tasks.map((t) => t.id),
    gskills_repo_dir: gskillsRepoDir,
    catalog_mode: catalogMode,
    top_gate: topGate,
    reconciliation: {
      ledger_ok: vLedger.ok,
      ledger_problems: vLedger.problems,
      proxy_usage_usd: usageTotals.usd,
      measured_usage_usd: usageTotals.measured_usd,
      reserved_unknown_usd: usageTotals.reserved_unknown_usd,
      usage_unknown_requests: usageTotals.usage_unknown_requests,
      ledger_committed_usd: committedUsd,
      preflight_usd: Number(preflightUsd.toFixed(6)),
      undrained_requests: undrainedRequests,
      diff_usd: diffUsd,
      reconciled_exact: reconciledExact,
    },
    by_model_arm: byModelArm,
    trials: scorecards,
  };
  writeFileSync(join(outDirAbs, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');

  if (!reconciledExact) {
    throw new Error(
      `Metering reconciliation failed (ledger_ok=${vLedger.ok}, undrained=${undrainedRequests}, usage_unknown=${usageTotals.usage_unknown_requests}, diff_usd=${diffUsd}); diagnostic receipt written to ${join(outDirAbs, 'summary.json')}`,
    );
  }
  return summary;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const outDir = getArg('--out-dir');
  if (!outDir) {
    console.error('Usage: bun scripts/gskills-eval/runner.ts --out-dir <dir> [--gskills-repo <dir>] [--cap-usd 15] [--models ...] [--arms plain,gskills] [--tasks ...] [--mode standalone|all] [--top-gate 0.6] [--concurrency 2]');
    process.exit(2);
  }
  const summary = await runGskillsEval({
    outDir,
    runId: getArg('--run-id'),
    capUsd: getArg('--cap-usd') ? Number(getArg('--cap-usd')) : DEFAULT_CAP_USD,
    models: getArg('--models')?.split(',').map((s) => s.trim()).filter(Boolean),
    arms: getArg('--arms')?.split(',').map((s) => s.trim()).filter(Boolean) as EvalArm[] | undefined,
    taskIds: getArg('--tasks')?.split(',').map((s) => s.trim()).filter(Boolean),
    gskillsRepoDir: getArg('--gskills-repo'),
    catalogMode: getArg('--mode') === 'all' ? 'all' : 'standalone',
    topGate: getArg('--top-gate') ? Number(getArg('--top-gate')) : 0.6,
    topK: getArg('--top-k') ? Number(getArg('--top-k')) : 3,
    image: getArg('--image') ?? DEFAULT_PI_IMAGE,
    concurrency: getArg('--concurrency') ? Number(getArg('--concurrency')) : 2,
    timeoutSec: getArg('--timeout-sec') ? Number(getArg('--timeout-sec')) : 300,
    skipPreflight: args.includes('--skip-preflight'),
  });
  console.log(JSON.stringify({ run_id: summary.run_id, trials: summary.trials.length, reconciliation: summary.reconciliation }, null, 2));
}
