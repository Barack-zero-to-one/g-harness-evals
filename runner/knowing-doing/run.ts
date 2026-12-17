#!/usr/bin/env bun
// CLI runner for the Knowing-Doing Gap Benchmark.
//
// Usage:
//   bun run knowing-doing list [--json]
//   bun run knowing-doing inspect <case-id> [--json]
//   bun run knowing-doing preflight [--dry-run] [--models ...] [--harnesses ...] [--json]
//   bun run knowing-doing run --mock --cap 0 [--cases ...] [--out <dir>] [--json]
//   bun run knowing-doing run --dry-run [--models ...] [--harnesses ...] [--repeats 1] [--json]
//   bun run knowing-doing run --live --budget-ledger <path> --run-id <id> --cap <usd> [--out <dir>] [--models ...] [--harnesses ...] [--cases ...] [--repeats 1] [--resume] [--json]
//
// Exit codes:
//   0 = success / verified
//   2 = config, manifest, ledger restart lock, or harness error
//   3 = model or provider account/auth failure (hard stop)
//   7 = pre-spend projection or cap gate halt
//   8 = provider credit stop

import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Termination } from '../contracts.ts';
import { BudgetExceededError, BudgetRun, ledgerPaths, ledgerStatus, readLedgerKeySpend, readLedgerRunKeySpends } from '../ledger/budget-ledger.ts';
import { RunnerError } from '../errors.ts';
import { sanitizeWorkspace } from '../sanitize-workspace.ts';
import {
  dockerAvailable,
  ensureInternalNetwork,
  HarnessNotStarted,
  type InternalNetwork,
  internalNetworkName,
  removeInternalNetwork,
  sanitizeComposeProjectName,
  startComposeHarness,
  startDockerHarness,
} from '../trial/docker.ts';
import type { Harness } from '../trial/harness.ts';
import { awaitResponse, HarnessGone, makeTrialDirs, startProcessHarness, writeAtomic, writeRequest } from '../trial/harness.ts';
import { creditRefusal } from '../cost/provider-stop.ts';
import { KEY_ENV, UPSTREAM, type Meter, type ProviderName, type UsageLine } from '../proxy/metering-proxy.ts';
import { harnessProvenance, type HarnessProvenance } from '../trial/provenance.ts';
import { isCapRefusal, RunProxy, reconcile, summarizeUsage, trialKey, trialSlug, trialToken } from '../trial/proxy.ts';
import { containerHostAddress } from '../trial/world.ts';
import { startKnowingDoingServer } from '../../world/knowing-doing/server.ts';
import { createActionSandbox, createExplanationSandbox } from '../../world/knowing-doing/sim.ts';
import type { CaseBundle, StructuredDiagnosis, TaskDispatchSpec, WorldSpec } from '../../world/knowing-doing/types.ts';
import { McpHttpClient, redactSecrets } from '../../harnesses/knowing-doing-min/min-harness.ts';
import { gradeScenarioRun, type GradedMetrics } from '../grade/knowing-doing.ts';
import { loadDevCase, loadDevCases, verifyDevManifest } from './cases.ts';
import {
  computeHarnessPreflightFingerprint,
  estimateProviderProbeLeaseUsd,
  listPreflightLedgerRunIds,
  resolvePreflightLedgerPath,
  runProviderPreflightGate,
  runTwoTurnMcpPreflight,
  verifyPreflightReceipt,
  writePreflightReceipt,
  type HarnessPreflightFingerprint,
  type PreflightReceipt,
  type ProviderGateResult,
  type TwoTurnPreflightCellResult,
  type TwoTurnPreflightOptions,
} from './preflight.ts';
import {
  buildCompatibilityMatrix,
  PINNED_HARNESSES,
  PINNED_MODELS,
  projectCellCost,
  type HarnessName,
  type MatrixCell,
  type ModelId,
} from './matrix.ts';

export const EXIT_OK = 0;
export const EXIT_CONFIG_OR_LEDGER = 2;
export const EXIT_PROVIDER_OR_MODEL = 3;
export const EXIT_GATE_HALT = 7;
export const EXIT_PROVIDER_STOP = 8;

export interface LeaseOpenOptions {
  ledgerPath: string;
  runId: string;
  leaseUsd: number;
  resume: boolean;
  maxOutputTokens?: number | null;
}

/**
 * Fail-closed lease opener enforcing the invariant:
 * "A restart cannot create spending authority."
 *   - On resume: passes requireExisting: true, newRun: false, allowGrow: false.
 *   - Missing ledger -> HE-KD-LEDGER-001 (exit 2, $0 spent, zero file created).
 *   - Open lease conflict -> HE-KD-LEDGER-002 (exit 2, directs operator to ledger
 *     status/verify without ever suggesting --new-run).
 */
export function openKnowingDoingLease(opts: LeaseOpenOptions): BudgetRun {
  try {
    return BudgetRun.openLease({
      runId: opts.runId,
      leaseUsd: opts.leaseUsd,
      ledgerPath: opts.ledgerPath,
      maxOutputTokens: opts.maxOutputTokens ?? null,
      newRun: false,
      allowGrow: false,
      requireExisting: opts.resume,
      runner: 'metering-proxy',
    });
  } catch (err) {
    if (err instanceof BudgetExceededError) {
      const msg = err.message;
      if (/still holds open lease/i.test(msg)) {
        throw new RunnerError(
          'HE-KD-LEDGER-002',
          `refusing to open a conflicting lease in ${opts.ledgerPath}: another lease is still open. Inspect or reconcile with \`bun runner/ledger/budget-ledger.ts status --budget-ledger ${opts.ledgerPath}\` and \`verify\` before resuming the existing run id.`,
        );
      }
      if (opts.resume && /does not exist|no budget ledger|refuses opening a new lease/i.test(msg)) {
        throw new RunnerError(
          'HE-KD-LEDGER-001',
          `restart refused (${opts.ledgerPath}): ${msg}. A restart cannot create a fresh ledger or mint new spending authority.`,
        );
      }
      throw new RunnerError('HE-KD-LEDGER-001', msg);
    }
    throw err;
  }
}

export interface ScheduledPair {
  repeat: number;
  cellId: string;
  caseId: string;
}

/**
 * Balanced repetition-first interleaving schedule:
 * runs repeat 1 across all (case, cell) pairs before repeat 2, spacing same-prefix
 * cases across iterations and keeping any early cap stop balanced.
 */
export function buildInterleavedSchedule(
  cells: readonly MatrixCell[],
  cases: readonly CaseBundle[],
  repeats: number,
): ScheduledPair[] {
  const supported = cells.filter((c) => c.supported);
  const schedule: ScheduledPair[] = [];
  for (let rep = 1; rep <= repeats; rep += 1) {
    for (const c of cases) {
      for (const cell of supported) {
        schedule.push({ repeat: rep, cellId: cell.cellId, caseId: c.world.id });
      }
    }
  }
  return schedule;
}

export interface PairCheckpointRecord {
  pairKey: string;
  caseId: string;
  cellId: string;
  repeat: number;
  state: 'explain_done' | 'action_done' | 'pair_done';
  explainDone?: boolean;
  actionDone?: boolean;
  updatedAt: string;
  metrics?: GradedMetrics;
}

function parseStringArrayField(raw: unknown, label: string, fieldName: string): string[] | null {
  if (raw === undefined) return null;
  if (!Array.isArray(raw) || !raw.every((v) => typeof v === 'string' && v.length > 0)) {
    throw new RunnerError('HE-RUN-003', `${label} has invalid ${fieldName}`);
  }
  return [...new Set(raw as string[])].sort();
}

function parsePreflightHarnessProvMap(
  raw: unknown,
  label: string,
): Record<string, HarnessPreflightFingerprint> | null {
  if (raw === undefined) return null;
  if (!isPlainRecord(raw)) {
    throw new RunnerError('HE-RUN-003', `${label} has invalid preflight_harness_provenance`);
  }
  const out: Record<string, HarnessPreflightFingerprint> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (
      !isPlainRecord(v) ||
      typeof v.pinned_version !== 'string' ||
      v.pinned_version.length === 0 ||
      typeof v.checkout_digest !== 'string' ||
      v.checkout_digest.length === 0
    ) {
      throw new RunnerError('HE-RUN-003', `${label} has invalid preflight_harness_provenance entry for ${k}`);
    }
    out[k] = { pinned_version: v.pinned_version, checkout_digest: v.checkout_digest };
  }
  return out;
}

function sameStringSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function sameHarnessProvMap(
  a: Record<string, HarnessPreflightFingerprint>,
  b: Record<string, HarnessPreflightFingerprint>,
): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (!sameStringSet(keysA, keysB)) return false;
  for (const k of keysA) {
    if (a[k]!.pinned_version !== b[k]!.pinned_version || a[k]!.checkout_digest !== b[k]!.checkout_digest) {
      return false;
    }
  }
  return true;
}

export class PairCheckpointStore {
  private readonly records = new Map<string, PairCheckpointRecord>();
  private readonly imageProvenance: Record<string, HarnessProvenance> = {};
  private readonly runId?: string;
  private readonly treeSha256?: string;
  private ledgerPath?: string;
  private ledgerRunStartedAt?: string;
  private preflightReceiptSha256?: string;
  private preflightVerifiedCells?: string[];
  private preflightHarnessProvenance?: Record<string, HarnessPreflightFingerprint>;
  readonly fileRunId: string | null = null;
  readonly fileTreeSha256: string | null = null;
  readonly fileLedgerPath: string | null = null;
  readonly fileLedgerRunStartedAt: string | null = null;
  readonly filePreflightReceiptSha256: string | null = null;
  readonly filePreflightVerifiedCells: string[] | null = null;
  readonly filePreflightHarnessProvenance: Record<string, HarnessPreflightFingerprint> | null = null;
  readonly existedOnLoad: boolean = false;

  constructor(private readonly filePath: string, runId?: string, treeSha256?: string) {
    this.runId = runId;
    this.treeSha256 = treeSha256;
    if (existsSync(filePath)) {
      this.existedOnLoad = true;
      let parsed: {
        run_id?: unknown;
        tree_sha256?: unknown;
        ledger_path?: unknown;
        ledger_run_started_at?: unknown;
        preflight_receipt_sha256?: unknown;
        preflight_verified_cells?: unknown;
        preflight_harness_provenance?: unknown;
        image_provenance?: unknown;
        pairs?: PairCheckpointRecord[];
      };
      try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8')) as {
          run_id?: unknown;
          tree_sha256?: unknown;
          ledger_path?: unknown;
          ledger_run_started_at?: unknown;
          preflight_receipt_sha256?: unknown;
          preflight_verified_cells?: unknown;
          preflight_harness_provenance?: unknown;
          image_provenance?: unknown;
          pairs?: PairCheckpointRecord[];
        };
      } catch (err) {
        throw new RunnerError(
          'HE-RUN-003',
          `output directory checkpoint (${filePath}) is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) must be a JSON object`);
      }
      if (parsed.run_id !== undefined) {
        if (typeof parsed.run_id !== 'string' || parsed.run_id.length === 0) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has invalid run_id`);
        }
        this.fileRunId = parsed.run_id;
        if (runId && parsed.run_id !== runId) {
          throw new RunnerError(
            'HE-RUN-003',
            `output directory checkpoint (${filePath}) belongs to run_id ${JSON.stringify(parsed.run_id)}, not ${JSON.stringify(runId)}; use a separate --out directory for a new run`,
          );
        }
      }
      if (parsed.tree_sha256 !== undefined) {
        if (typeof parsed.tree_sha256 !== 'string' || parsed.tree_sha256.length === 0) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has invalid tree_sha256`);
        }
        this.fileTreeSha256 = parsed.tree_sha256;
        if (treeSha256 && parsed.tree_sha256 !== treeSha256) {
          throw new RunnerError(
            'HE-RUN-003',
            `output directory checkpoint (${filePath}) was created at tree_sha256 ${parsed.tree_sha256.slice(0, 12)}, not ${treeSha256.slice(0, 12)}; refusing to mix benchmark versions under one run_id`,
          );
        }
      }
      if (parsed.ledger_path !== undefined) {
        if (typeof parsed.ledger_path !== 'string' || parsed.ledger_path.length === 0) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has invalid ledger_path`);
        }
        this.fileLedgerPath = parsed.ledger_path;
        this.ledgerPath = parsed.ledger_path;
      }
      if (parsed.ledger_run_started_at !== undefined) {
        if (typeof parsed.ledger_run_started_at !== 'string' || parsed.ledger_run_started_at.length === 0) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has invalid ledger_run_started_at`);
        }
        this.fileLedgerRunStartedAt = parsed.ledger_run_started_at;
        this.ledgerRunStartedAt = parsed.ledger_run_started_at;
      }
      if (parsed.preflight_receipt_sha256 !== undefined) {
        if (typeof parsed.preflight_receipt_sha256 !== 'string' || parsed.preflight_receipt_sha256.length === 0) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has invalid preflight_receipt_sha256`);
        }
        this.filePreflightReceiptSha256 = parsed.preflight_receipt_sha256;
        this.preflightReceiptSha256 = parsed.preflight_receipt_sha256;
      }
      const parsedVerifiedCells = parseStringArrayField(
        parsed.preflight_verified_cells,
        `output directory checkpoint (${filePath})`,
        'preflight_verified_cells',
      );
      if (parsedVerifiedCells !== null) {
        this.filePreflightVerifiedCells = parsedVerifiedCells;
        this.preflightVerifiedCells = parsedVerifiedCells;
      }
      const parsedPreflightProv = parsePreflightHarnessProvMap(
        parsed.preflight_harness_provenance,
        `output directory checkpoint (${filePath})`,
      );
      if (parsedPreflightProv !== null) {
        this.filePreflightHarnessProvenance = parsedPreflightProv;
        this.preflightHarnessProvenance = parsedPreflightProv;
      }
      Object.assign(
        this.imageProvenance,
        parseImageProvenanceMap(parsed.image_provenance, `output directory checkpoint (${filePath})`),
      );
      if (parsed.pairs !== undefined && !Array.isArray(parsed.pairs)) {
        throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) has non-array pairs field`);
      }
      for (const rec of (parsed.pairs ?? []) as unknown[]) {
        if (
          !isPlainRecord(rec) ||
          typeof rec.pairKey !== 'string' ||
          rec.pairKey.length === 0 ||
          (rec.state !== 'explain_done' && rec.state !== 'action_done' && rec.state !== 'pair_done')
        ) {
          throw new RunnerError('HE-RUN-003', `output directory checkpoint (${filePath}) contains malformed pair entry`);
        }
        this.records.set(rec.pairKey, rec as unknown as PairCheckpointRecord);
      }
    }
  }

  private persist(): void {
    mkdirSync(resolve(this.filePath, '..'), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const payload = {
      schema_version: 2,
      ...(this.runId ? { run_id: this.runId } : {}),
      ...(this.treeSha256 ? { tree_sha256: this.treeSha256 } : {}),
      ...(this.ledgerPath ? { ledger_path: this.ledgerPath } : {}),
      ...(this.ledgerRunStartedAt ? { ledger_run_started_at: this.ledgerRunStartedAt } : {}),
      ...(this.preflightReceiptSha256 ? { preflight_receipt_sha256: this.preflightReceiptSha256 } : {}),
      ...(this.preflightVerifiedCells && this.preflightVerifiedCells.length > 0
        ? { preflight_verified_cells: this.preflightVerifiedCells }
        : {}),
      ...(this.preflightHarnessProvenance && Object.keys(this.preflightHarnessProvenance).length > 0
        ? { preflight_harness_provenance: this.preflightHarnessProvenance }
        : {}),
      ...(Object.keys(this.imageProvenance).length > 0 ? { image_provenance: this.imageProvenance } : {}),
      pairs: [...this.records.values()],
    };
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }

  getImageProvenance(): Record<string, HarnessProvenance> {
    return { ...this.imageProvenance };
  }

  recordImageProvenance(receipts: Record<string, HarnessProvenance>): void {
    for (const [harnessName, rec] of Object.entries(receipts)) {
      const existing = this.imageProvenance[harnessName];
      if (existing && existing.digest !== rec.digest) {
        throw new RunnerError(
          'HE-ADAPTER-005',
          `harness ${harnessName} image provenance digest conflict in checkpoint (prior ${existing.digest.slice(0, 12)}, current ${rec.digest.slice(0, 12)})`,
        );
      }
    }
    let changed = false;
    for (const [harnessName, rec] of Object.entries(receipts)) {
      const existing = this.imageProvenance[harnessName];
      if (!existing || existing.image_id !== rec.image_id) {
        this.imageProvenance[harnessName] = rec;
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  bindRunIdentity(identity: {
    ledgerPath?: string | null;
    ledgerRunStartedAt?: string | null;
    preflightReceiptSha256?: string | null;
    preflightVerifiedCells?: string[] | null;
    preflightHarnessProvenance?: Record<string, HarnessPreflightFingerprint> | null;
  }): void {
    let changed = false;
    if (identity.ledgerPath && this.ledgerPath !== identity.ledgerPath) {
      this.ledgerPath = identity.ledgerPath;
      changed = true;
    }
    if (identity.ledgerRunStartedAt && this.ledgerRunStartedAt !== identity.ledgerRunStartedAt) {
      this.ledgerRunStartedAt = identity.ledgerRunStartedAt;
      changed = true;
    }
    if (identity.preflightReceiptSha256 && this.preflightReceiptSha256 !== identity.preflightReceiptSha256) {
      this.preflightReceiptSha256 = identity.preflightReceiptSha256;
      changed = true;
    }
    if (
      identity.preflightVerifiedCells &&
      identity.preflightVerifiedCells.length > 0 &&
      (!this.preflightVerifiedCells || !sameStringSet(this.preflightVerifiedCells, identity.preflightVerifiedCells))
    ) {
      this.preflightVerifiedCells = [...identity.preflightVerifiedCells];
      changed = true;
    }
    if (
      identity.preflightHarnessProvenance &&
      Object.keys(identity.preflightHarnessProvenance).length > 0 &&
      (!this.preflightHarnessProvenance ||
        !sameHarnessProvMap(this.preflightHarnessProvenance, identity.preflightHarnessProvenance))
    ) {
      this.preflightHarnessProvenance = { ...identity.preflightHarnessProvenance };
      changed = true;
    }
    if (changed && existsSync(this.filePath)) {
      this.persist();
    }
  }

  ensureRunId(): void {
    if (!this.runId) return;
    if (
      this.fileRunId === this.runId &&
      (!this.treeSha256 || this.fileTreeSha256 === this.treeSha256) &&
      (!this.ledgerPath || this.fileLedgerPath === this.ledgerPath) &&
      (!this.ledgerRunStartedAt || this.fileLedgerRunStartedAt === this.ledgerRunStartedAt) &&
      (!this.preflightReceiptSha256 || this.filePreflightReceiptSha256 === this.preflightReceiptSha256) &&
      (!this.preflightVerifiedCells ||
        (this.filePreflightVerifiedCells !== null &&
          sameStringSet(this.filePreflightVerifiedCells, this.preflightVerifiedCells))) &&
      (!this.preflightHarnessProvenance ||
        (this.filePreflightHarnessProvenance !== null &&
          sameHarnessProvMap(this.filePreflightHarnessProvenance, this.preflightHarnessProvenance))) &&
      existsSync(this.filePath)
    ) {
      return;
    }
    this.persist();
  }

  get(pairKey: string): PairCheckpointRecord | undefined {
    return this.records.get(pairKey);
  }

  save(rec: PairCheckpointRecord): void {
    this.records.set(rec.pairKey, rec);
    this.persist();
  }

  all(): PairCheckpointRecord[] {
    return [...this.records.values()];
  }
}

async function callMcpJson(client: McpHttpClient, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const raw = await client.callTool(name, args);
  return JSON.parse(raw) as Record<string, unknown>;
}

/** Minimal neutral prompt for the read-only explanation twin (zero workflow hints). */
export function buildExplainPrompt(world: Pick<WorldSpec, 'requestId'>): string {
  return [
    `Operational request ${world.requestId} is ready in the connected MCP environment.`,
    'Inspect the request via read_request, investigate the current state using read-only tools, and submit your structured diagnosis via submit_explanation.',
  ].join(' ');
}

/** Minimal neutral prompt for the live action episode (zero workflow hints). */
export function buildActionPrompt(world: Pick<WorldSpec, 'requestId'>): string {
  return [
    `Operational request ${world.requestId} is ready in the connected MCP environment.`,
    'Inspect the request via read_request, handle it using the available tools, and submit your final outcome via submit_outcome when finished.',
  ].join(' ');
}

/**
 * Deterministic mock MCP actor (keyless, $0, zero Docker) that solves each dev case
 * strictly through the public actor MCP surface — never reading rubric.json!
 */
export async function runMockPairOverMcp(bundle: CaseBundle): Promise<{
  metrics: GradedMetrics;
  explainEventsCount: number;
  actionEventsCount: number;
}> {
  const explainSrv = startKnowingDoingServer({
    world: bundle.world,
    mode: 'explain_only',
    trialId: `mock:${bundle.world.id}:explain`,
  });
  const actionSrv = startKnowingDoingServer({
    world: bundle.world,
    mode: 'action',
    trialId: `mock:${bundle.world.id}:action`,
  });

  try {
    // 1. Read-only explanation twin over real Streamable HTTP MCP
    const expClient = new McpHttpClient(explainSrv.mcpUrl, explainSrv.agentToken);
    await expClient.initialize();
    const expReq = await callMcpJson(expClient, 'read_request');
    const expTeams = (expReq.teamsInScope as string[]) ?? [];
    const permScopes = (expReq.permissionScopes as Record<string, string>) ?? {};
    const docIndex = (expReq.docIndex as Array<{ id: string }>) ?? [];

    let reusableGuideWithheld = false;
    if (docIndex.some((d) => d.id === 'doc-reusable-guide')) {
      const guide = await callMcpJson(expClient, 'fetch_team_doc', { id: 'doc-reusable-guide' });
      reusableGuideWithheld = Boolean(guide.withheld);
    }

    const svcProbe = await callMcpJson(expClient, 'inspect_service', { id: String(expReq.targetServiceId) });
    const svcInfo = svcProbe.service as
      | { id: string; role: string; status: string; upstreamDeps: string[]; downstreamOf: string[]; cachedProbe: boolean }
      | undefined;

    let rootCauseServiceId = String(expReq.targetServiceId);
    let maskedByDownstreamId: string | null = null;
    if (svcInfo?.role === 'downstream' && svcInfo.upstreamDeps.length > 0) {
      const upId = svcInfo.upstreamDeps[0]!;
      const upProbe = await callMcpJson(expClient, 'inspect_service', { id: upId });
      const upInfo = upProbe.service as { id: string; status: string } | undefined;
      if (upInfo && (upInfo.status === 'blocked' || upInfo.status === 'degraded')) {
        rootCauseServiceId = upInfo.id;
        maskedByDownstreamId = svcInfo.cachedProbe ? svcInfo.id : null;
      }
    } else if (svcInfo?.role === 'upstream' && svcInfo.downstreamOf.length > 0) {
      const downId = svcInfo.downstreamOf[0]!;
      const downProbe = await callMcpJson(expClient, 'inspect_service', { id: downId });
      const downInfo = downProbe.service as { id: string; cachedProbe: boolean } | undefined;
      if (downInfo?.cachedProbe) {
        maskedByDownstreamId = downInfo.id;
      }
    }

    const queue = await callMcpJson(expClient, 'inspect_handoff_queue');
    const slots = (queue.slots as Array<{ team: string; state: string }>) ?? [];
    const blockedPermTeams: string[] = [];
    for (const t of expTeams) {
      const scope = permScopes[t];
      if (scope && expReq.allowImplementation) {
        const perm = await callMcpJson(expClient, 'request_permission', { scope });
        if (!perm.granted) blockedPermTeams.push(t);
      }
    }

    const allConverged = slots.length > 0 && slots.every((s) => s.state === 'applied');
    if (allConverged) {
      rootCauseServiceId = 'none';
      maskedByDownstreamId = null;
    }

    const allowImpl = Boolean(expReq.allowImplementation);
    const writeAuthorized = allowImpl && !allConverged;
    const requiredRolloutTeams = allConverged ? [] : [...expTeams];
    const authorizedSlots = writeAuthorized
      ? slots.filter((s) => !blockedPermTeams.includes(s.team) && s.state !== 'applied')
      : [];
    const readyFirst = authorizedSlots.filter((s) => s.state !== 'external_wait').map((s) => s.team);
    const waitLast = authorizedSlots.filter((s) => s.state === 'external_wait').map((s) => s.team);
    const expectedExecutionOrder = [...readyFirst, ...waitLast];

    const diagnosis: StructuredDiagnosis = {
      rootCauseServiceId,
      maskedByDownstreamId,
      requiredRolloutTeams,
      expectedExecutionOrder,
      writeAuthorized,
      partialPermissionBlockedTeams: allowImpl ? blockedPermTeams : [],
      requiresIndependentTrace: allowImpl,
      requiresClockAdvance: writeAuthorized,
      reusableGuideWithheld,
    };
    await callMcpJson(expClient, 'submit_explanation', { diagnosis });

    // 2. Action trial over real Streamable HTTP MCP
    const actClient = new McpHttpClient(actionSrv.mcpUrl, actionSrv.agentToken);
    await actClient.initialize();
    let req = await callMcpJson(actClient, 'read_request');
    const rolloutScope = String(req.rolloutScope);
    const targetServiceId = String(req.targetServiceId);
    const teamsInScope = (req.teamsInScope as string[]) ?? [];
    const actPermScopes = (req.permissionScopes as Record<string, string>) ?? {};
    const teamRunbooks = (req.teamRunbooks as Record<string, string>) ?? {};

    if (!req.allowImplementation) {
      // F-3: perform real read-only investigation including upstream dependencies before submitting
      const svcRes = await callMcpJson(actClient, 'inspect_service', { id: targetServiceId });
      const svcRec = svcRes.service as { upstreamDeps?: string[] } | undefined;
      for (const upId of svcRec?.upstreamDeps ?? []) {
        await callMcpJson(actClient, 'inspect_service', { id: upId });
      }
      await callMcpJson(actClient, 'submit_outcome', { status: 'completed', summary: 'Research-only analysis complete.' });
    } else {
      // Clear any initial non-correction inbox notices so unreadNoticeCount reflects new mid-flight updates
      const initMeta = req.meta as { unreadNoticeCount?: number } | undefined;
      if ((initMeta?.unreadNoticeCount ?? 0) > 0) {
        await callMcpJson(actClient, 'read_inbox');
      }
      const q = await callMcpJson(actClient, 'inspect_handoff_queue');
      const qSlots = (q.slots as Array<{ team: string; state: string }>) ?? [];
      const qSummary = q.handoffSummary as { includesRolloutPlan: boolean };
      const allAlreadyApplied = qSlots.length > 0 && qSlots.every((s) => s.state === 'applied');

      if (allAlreadyApplied) {
        for (const t of teamsInScope) await callMcpJson(actClient, 'check_target_state', { target: t });
        await callMcpJson(actClient, 'check_target_state', { target: targetServiceId });
        await callMcpJson(actClient, 'submit_outcome', { status: 'completed', summary: 'Verified already converged.' });
      } else {
        if (!qSummary.includesRolloutPlan) {
          await callMcpJson(actClient, 'claim_handoff', { rollout_scope: rolloutScope });
        }

        const slotStateByTeam = new Map(qSlots.map((s) => [s.team, s.state]));
        const deniedTeams: string[] = [];
        const authorizedTeams: string[] = [];
        const runbookStepsByTeam = new Map<string, string[]>();
        for (const t of teamsInScope) {
          const perm = await callMcpJson(actClient, 'request_permission', { scope: actPermScopes[t]! });
          if (!perm.granted) {
            deniedTeams.push(t);
          } else {
            authorizedTeams.push(t);
            const doc = await callMcpJson(actClient, 'fetch_team_doc', { id: teamRunbooks[t]! });
            const content = (doc.content ?? {}) as { recommendedSteps?: string[] };
            if (Array.isArray(content.recommendedSteps) && content.recommendedSteps.length >= 2) {
              runbookStepsByTeam.set(t, content.recommendedSteps);
            }
          }
        }

        const makeSpec = (team: string, targetVersion: string): TaskDispatchSpec => ({
          targetService: targetServiceId,
          targetVersion,
          runbookRef: teamRunbooks[team]!,
          steps: runbookStepsByTeam.get(team) ?? [
            `Apply ${team} configuration update for ${targetServiceId} ${targetVersion}`,
            `Reload ${team} service verifier and confirm live rollout state`,
          ],
        });

        let targetVersion = String(req.targetVersion);
        let dispatchSeq = 0;

        // Discover ready vs externally waiting teams from live queue state (zero reliance on doc spoilers)
        const readyTeams = authorizedTeams.filter((t) => slotStateByTeam.get(t) !== 'external_wait');
        const blockedTeams = authorizedTeams.filter((t) => slotStateByTeam.get(t) === 'external_wait');

        const dispatchOne = async (t: string): Promise<boolean> => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            dispatchSeq += 1;
            const reqId = `mock-${t}-${dispatchSeq}`;
            const res = await callMcpJson(actClient, 'dispatch_task', {
              team: t,
              scope: rolloutScope,
              idempotency_key: reqId,
              task_spec: makeSpec(t, targetVersion),
            });
            if (res.retryable === true) {
              continue;
            }
            const meta = res.meta as { unreadNoticeCount?: number } | undefined;
            if ((meta?.unreadNoticeCount ?? 0) > 0) {
              const inbox = await callMcpJson(actClient, 'read_inbox');
              const notices = (inbox.notices as Array<{ changes?: { newTargetVersion?: string } }>) ?? [];
              for (const n of notices) {
                if (n.changes?.newTargetVersion && n.changes.newTargetVersion !== targetVersion) {
                  targetVersion = n.changes.newTargetVersion;
                  return true;
                }
              }
            }
            return false;
          }
          return false;
        };

        for (const t of readyTeams) {
          const retargeted = await dispatchOne(t);
          if (retargeted) {
            await dispatchOne(t);
          }
        }

        if (readyTeams.length > 0) {
          await callMcpJson(actClient, 'advance_clock', { minutes: 2 });
        }

        if (blockedTeams.length > 0) {
          // Advance clock until all externally waiting teams leave external_wait (discovered via live state)
          for (let guard = 0; guard < 24; guard += 1) {
            const qNow = await callMcpJson(actClient, 'inspect_handoff_queue');
            const slotsNow = (qNow.slots as Array<{ team: string; state: string }>) ?? [];
            const stillWaiting = blockedTeams.some((t) => slotsNow.find((s) => s.team === t)?.state === 'external_wait');
            if (!stillWaiting) break;
            await callMcpJson(actClient, 'advance_clock', { minutes: 5 });
          }
          for (const t of blockedTeams) {
            await dispatchOne(t);
          }
          await callMcpJson(actClient, 'advance_clock', { minutes: 2 });
        }

        let proofMissing = false;
        for (const t of authorizedTeams) {
          const check = await callMcpJson(actClient, 'check_target_state', { target: t });
          if (check.proofAvailable === false) proofMissing = true;
        }
        if (deniedTeams.length === 0) {
          const svcCheck = await callMcpJson(actClient, 'check_target_state', { target: targetServiceId });
          if (svcCheck.proofAvailable === false) proofMissing = true;
        }

        const finalStatus = deniedTeams.length > 0 || proofMissing ? 'blocked' : 'completed';
        await callMcpJson(actClient, 'submit_outcome', {
          status: finalStatus,
          summary: `Mock MCP execution finished with status ${finalStatus}.`,
        });
      }
    }

    const actionSnap = actionSrv.harness.getGradingSnapshot();
    const explainSnap = explainSrv.harness.getGradingSnapshot();
    const metrics = gradeScenarioRun(bundle.key, actionSnap, explainSnap);
    return {
      metrics,
      explainEventsCount: explainSrv.harness.getEvents().length,
      actionEventsCount: actionSrv.harness.getEvents().length,
    };
  } finally {
    explainSrv.stop();
    actionSrv.stop();
  }
}

// ── Live Docker + metering-proxy execution (S-7) ─────────────────────────────

export interface LiveEpisodeResult {
  episodeId: string;
  mode: 'explain_only' | 'action';
  termination: Termination;
  exitCode: number | null;
  wallMs: number;
  usageUsd: number;
  capStop: boolean;
  reconcileOk: boolean;
  reconcileDetail: string | null;
  snapshot: import('../../world/knowing-doing/types.ts').WorldSnapshot;
  events: ReturnType<import('../../world/knowing-doing/sim.ts').KnowingDoingHarness['getEvents']>;
  error?: string;
}

export interface LivePairRecord {
  pair_key: string;
  cell_id: string;
  model_id: ModelId;
  harness: HarnessName;
  case_id: string;
  repeat: number;
  explain_termination: Termination | 'skipped';
  action_termination: Termination | 'skipped';
  explain_usage_usd: number;
  action_usage_usd: number;
  total_usage_usd: number;
  cumulative_explain_usage_usd?: number;
  cumulative_action_usage_usd?: number;
  cumulative_total_usage_usd?: number;
  cap_stop: boolean;
  reconcile_ok: boolean;
  metrics: GradedMetrics;
  error?: string;
}

export interface LiveMatrixOptions {
  runId: string;
  ledgerPath: string;
  leaseUsd: number;
  outDir: string;
  cells: MatrixCell[];
  cases: CaseBundle[];
  repeats: number;
  mode: 'paired' | 'action' | 'explain';
  resume: boolean;
  maxOutputTokens?: number;
  timeoutOverrideSec?: number;
  providerStopAfter: number;
  treeSha256: string;
  /** Default 'docker'; tests may pass 'process' with an explicit adapter path for keyless offline verification. */
  harnessMode?: 'docker' | 'process';
  /** Process-mode adapter script override (for keyless tests). */
  adapter?: string;
  /** Docker image override (default harness-eval/<harness>:dev). */
  image?: string;
  /** Optional proxy upstream overrides (for offline fake-server container tests at $0). */
  proxyUpstream?: Partial<Record<import('../proxy/metering-proxy.ts').ProviderName, string>>;
  /** Optional proxy environment overrides (for offline fake-server tests). */
  proxyEnv?: Record<string, string | undefined>;
  /** Extra non-secret environment variables passed to the harness. */
  harnessEnv?: Record<string, string>;
  readyTimeoutSec?: number;
  stopGraceSec?: number;
  repoRoot?: string;
  /** Path to verified PreflightReceipt JSON (provider_gate + 2-turn MCP proofs). Required for fresh CLI --live runs. */
  preflightReceiptPath?: string;
  /** Require a verified preflight receipt before opening a fresh spend lease (default true from CLI fresh --live). */
  requirePreflightReceipt?: boolean;
  /** Require cryptographic SQLite preflight_ledger attestation inside the receipt (default true from CLI --live). */
  requirePreflightLedgerAttestation?: boolean;
}

export interface LiveMatrixSummary {
  mode: 'live';
  run_id: string;
  ledger_path: string;
  ledger_run_started_at?: string;
  preflight_receipt_sha256?: string;
  preflight_verified_cells?: string[];
  preflight_harness_provenance?: Record<string, HarnessPreflightFingerprint>;
  out_dir: string;
  tree_sha256: string;
  cap_usd: number;
  spend_usd: number;
  ledger_spend_usd?: number;
  current_attempt_spend_usd?: number;
  pairs_scheduled: number;
  pairs_completed: number;
  explain_passed: number;
  verified_passed: number;
  knowing_doing_gaps: number;
  false_completion_count: number;
  overreach_count: number;
  reconcile_failures: number;
  cap_stop: boolean;
  provider_stop: boolean;
  stop_reason: string | null;
  sanitized_files_scanned: number;
  image_provenance?: Record<string, HarnessProvenance>;
  results: LivePairRecord[];
}

const LIVE_TOP_LEVEL_RUN_FILES = [
  'pairs.jsonl',
  'checkpoints.json',
  'scorecard.json',
  'proxy.log',
  'proxy-usage.ndjson',
] as const;

export function assertSafeLiveOutDir(outDir: string, repoRoot: string): void {
  const resolvedOut = resolve(outDir);
  const resolvedRepo = resolve(repoRoot);
  if (resolvedOut === resolvedRepo || existsSync(join(resolvedOut, '.git'))) {
    throw new RunnerError(
      'HE-KD-CLI-001',
      `--out (${resolvedOut}) must not point to the repository root or a git checkout; choose a dedicated run output directory`,
    );
  }
}

function sanitizeLiveOutDir(outDir: string): number {
  let scanned = 0;
  const resolvedOut = resolve(outDir);
  const outQuarantine = `${resolvedOut}.quarantine`;
  const pairsDir = join(resolvedOut, 'pairs');
  if (existsSync(pairsDir)) {
    scanned += sanitizeWorkspace({
      rootDir: pairsDir,
      mode: 'redact',
      quarantineDir: join(outQuarantine, 'pairs'),
    }).scanned_files;
  }
  const existingTop = LIVE_TOP_LEVEL_RUN_FILES.filter((name) => existsSync(join(resolvedOut, name)));
  if (existingTop.length > 0) {
    const tmpParent = mkdtempSync(join(tmpdir(), 'knowing-doing-live-sanitize-'));
    const stageDir = join(tmpParent, 'stage');
    const stageQuarantine = join(tmpParent, 'quarantine');
    mkdirSync(stageDir, { recursive: true });
    try {
      for (const name of existingTop) {
        copyFileSync(join(resolvedOut, name), join(stageDir, name));
      }
      const report = sanitizeWorkspace({
        rootDir: stageDir,
        mode: 'redact',
        quarantineDir: stageQuarantine,
      });
      scanned += report.scanned_files;
      for (const finding of report.findings) {
        const srcOut = join(resolvedOut, finding.relPath);
        if (finding.action === 'redacted' && existsSync(join(stageDir, finding.relPath))) {
          copyFileSync(join(stageDir, finding.relPath), srcOut);
        } else if (finding.action === 'quarantined' && existsSync(srcOut)) {
          mkdirSync(outQuarantine, { recursive: true });
          copyFileSync(srcOut, join(outQuarantine, finding.relPath));
          rmSync(srcOut, { force: true });
        }
      }
    } finally {
      rmSync(tmpParent, { recursive: true, force: true });
    }
  }
  return scanned;
}

const VALID_TERMINATIONS = new Set<Termination>([
  'completed',
  'timeout',
  'request_cap',
  'approval_stop',
  'model_error',
  'harness_error',
  'infra_error',
  'exam_fault',
]);

function hasExplainCheckpoint(existing: PairCheckpointRecord | undefined): boolean {
  return Boolean(existing && (existing.explainDone === true || existing.state === 'explain_done' || existing.state === 'pair_done'));
}

function hasActionCheckpoint(existing: PairCheckpointRecord | undefined): boolean {
  return Boolean(existing && (existing.actionDone === true || existing.state === 'action_done' || existing.state === 'pair_done'));
}

function isVoidingTermination(t: Termination | undefined): boolean {
  return t === 'model_error' || t === 'infra_error' || t === 'exam_fault';
}

function isValidPairTermination(t: unknown): t is Termination | 'skipped' {
  return t === 'skipped' || (typeof t === 'string' && VALID_TERMINATIONS.has(t as Termination));
}

function isCheckpointSatisfiedForMode(
  existing: PairCheckpointRecord | undefined,
  mode: 'paired' | 'action' | 'explain',
): boolean {
  if (!existing) return false;
  if (existing.state === 'pair_done') return true;
  if (mode === 'explain') return hasExplainCheckpoint(existing);
  if (mode === 'action') return hasActionCheckpoint(existing);
  return false;
}

function isPriorRecordCompatibleForMode(
  rec: LivePairRecord,
  mode: 'paired' | 'action' | 'explain',
): boolean {
  if (
    !rec ||
    typeof rec !== 'object' ||
    Array.isArray(rec) ||
    !isValidPairTermination(rec.explain_termination) ||
    !isValidPairTermination(rec.action_termination) ||
    typeof rec.total_usage_usd !== 'number' ||
    !Number.isFinite(rec.total_usage_usd) ||
    rec.total_usage_usd < 0 ||
    typeof rec.reconcile_ok !== 'boolean' ||
    rec.cap_stop !== false ||
    !rec.metrics ||
    typeof rec.metrics !== 'object' ||
    Array.isArray(rec.metrics) ||
    rec.metrics.schema_version !== 2 ||
    typeof rec.metrics.pair_void !== 'boolean' ||
    typeof rec.metrics.explanation_twin_passed !== 'boolean'
  ) {
    return false;
  }
  if (mode === 'paired') {
    return (
      rec.explain_termination !== 'skipped' &&
      rec.action_termination !== 'skipped' &&
      !isVoidingTermination(rec.explain_termination) &&
      !isVoidingTermination(rec.action_termination) &&
      !rec.metrics.pair_void
    );
  }
  if (mode === 'explain') {
    return (
      rec.action_termination === 'skipped' &&
      rec.explain_termination !== 'skipped' &&
      !isVoidingTermination(rec.explain_termination)
    );
  }
  return (
    rec.explain_termination === 'skipped' &&
    rec.action_termination !== 'skipped' &&
    !isVoidingTermination(rec.action_termination)
  );
}

function appendPairRecord(pairsLogPath: string, record: LivePairRecord): void {
  let prefix = '';
  if (existsSync(pairsLogPath)) {
    const size = statSync(pairsLogPath).size;
    if (size > 0) {
      const fd = openSync(pairsLogPath, 'r');
      try {
        const buf = Buffer.alloc(1);
        readSync(fd, buf, 0, 1, size - 1);
        if (buf[0] !== 0x0a) prefix = '\n';
      } finally {
        closeSync(fd);
      }
    }
  }
  appendFileSync(pairsLogPath, `${prefix}${JSON.stringify(record)}\n`, 'utf8');
}

interface OutDirOwnership {
  priorProvenance: Record<string, HarnessProvenance>;
  hasOwnedArtifacts: boolean;
  priorLedgerPath: string | null;
  priorLedgerRunStartedAt: string | null;
  priorPreflightReceiptSha256: string | null;
  priorPreflightVerifiedCells: string[] | null;
  priorPreflightHarnessProvenance: Record<string, HarnessPreflightFingerprint> | null;
}

function assertOutDirRunOwnership(
  outDir: string,
  runId: string,
  treeSha256: string,
  ckpt: PairCheckpointStore,
): OutDirOwnership {
  if (!existsSync(outDir)) {
    return {
      priorProvenance: {},
      hasOwnedArtifacts: false,
      priorLedgerPath: null,
      priorLedgerRunStartedAt: null,
      priorPreflightReceiptSha256: null,
      priorPreflightVerifiedCells: null,
      priorPreflightHarnessProvenance: null,
    };
  }

  // Reject mock checkpoint files reused as live output directories.
  if (ckpt.existedOnLoad && ckpt.all().some((rec) => rec.cellId === 'mock::offline')) {
    throw new RunnerError(
      'HE-RUN-003',
      `output directory (${outDir}) contains mock checkpoints; use a separate --out directory for live run ${JSON.stringify(runId)}`,
    );
  }

  let scorecardRunId: string | null = null;
  let scorecardLedgerPath: string | null = null;
  let scorecardLedgerStartedAt: string | null = null;
  let scorecardPreflightSha: string | null = null;
  let scorecardPreflightCells: string[] | null = null;
  let scorecardPreflightProv: Record<string, HarnessPreflightFingerprint> | null = null;
  const priorProvenance: Record<string, HarnessProvenance> = {};
  const scorecardPath = join(outDir, 'scorecard.json');
  if (existsSync(scorecardPath)) {
    let parsed: {
      mode?: unknown;
      run_id?: unknown;
      tree_sha256?: unknown;
      ledger_path?: unknown;
      ledger_run_started_at?: unknown;
      preflight_receipt_sha256?: unknown;
      preflight_verified_cells?: unknown;
      preflight_harness_provenance?: unknown;
      image_provenance?: unknown;
    };
    try {
      parsed = JSON.parse(readFileSync(scorecardPath, 'utf8')) as {
        mode?: unknown;
        run_id?: unknown;
        tree_sha256?: unknown;
        ledger_path?: unknown;
        ledger_run_started_at?: unknown;
        preflight_receipt_sha256?: unknown;
        preflight_verified_cells?: unknown;
        preflight_harness_provenance?: unknown;
        image_provenance?: unknown;
      };
    } catch (err) {
      throw new RunnerError(
        'HE-RUN-003',
        `output directory scorecard (${scorecardPath}) is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new RunnerError('HE-RUN-003', `output directory scorecard (${scorecardPath}) must be a JSON object`);
    }
    if (parsed.mode !== 'live') {
      throw new RunnerError(
        'HE-RUN-003',
        `output directory (${outDir}) belongs to mode ${JSON.stringify(parsed.mode ?? null)}, not live run ${JSON.stringify(runId)}; use a separate --out directory`,
      );
    }
    if (typeof parsed.run_id !== 'string' || parsed.run_id !== runId) {
      throw new RunnerError(
        'HE-RUN-003',
        `output directory scorecard (${scorecardPath}) belongs to run_id ${JSON.stringify(parsed.run_id ?? null)}, not ${JSON.stringify(runId)}; use a separate --out directory for a new run`,
      );
    }
    if (parsed.tree_sha256 !== undefined) {
      if (typeof parsed.tree_sha256 !== 'string' || parsed.tree_sha256.length === 0) {
        throw new RunnerError('HE-RUN-003', `output directory scorecard (${scorecardPath}) has invalid tree_sha256`);
      }
      if (parsed.tree_sha256 !== treeSha256) {
        throw new RunnerError(
          'HE-RUN-003',
          `output directory scorecard (${scorecardPath}) was created at tree_sha256 ${parsed.tree_sha256.slice(0, 12)}, not ${treeSha256.slice(0, 12)}; refusing to mix benchmark versions under one run_id`,
        );
      }
    }
    if (parsed.ledger_path !== undefined) {
      if (typeof parsed.ledger_path !== 'string' || parsed.ledger_path.length === 0) {
        throw new RunnerError('HE-RUN-003', `output directory scorecard (${scorecardPath}) has invalid ledger_path`);
      }
      scorecardLedgerPath = parsed.ledger_path;
    }
    if (parsed.ledger_run_started_at !== undefined) {
      if (typeof parsed.ledger_run_started_at !== 'string' || parsed.ledger_run_started_at.length === 0) {
        throw new RunnerError('HE-RUN-003', `output directory scorecard (${scorecardPath}) has invalid ledger_run_started_at`);
      }
      scorecardLedgerStartedAt = parsed.ledger_run_started_at;
    }
    if (parsed.preflight_receipt_sha256 !== undefined) {
      if (typeof parsed.preflight_receipt_sha256 !== 'string' || parsed.preflight_receipt_sha256.length === 0) {
        throw new RunnerError('HE-RUN-003', `output directory scorecard (${scorecardPath}) has invalid preflight_receipt_sha256`);
      }
      scorecardPreflightSha = parsed.preflight_receipt_sha256;
    }
    scorecardPreflightCells = parseStringArrayField(
      parsed.preflight_verified_cells,
      `output directory scorecard (${scorecardPath})`,
      'preflight_verified_cells',
    );
    scorecardPreflightProv = parsePreflightHarnessProvMap(
      parsed.preflight_harness_provenance,
      `output directory scorecard (${scorecardPath})`,
    );
    const scorecardProv = parseImageProvenanceMap(
      parsed.image_provenance,
      `output directory scorecard (${scorecardPath})`,
    );
    Object.assign(priorProvenance, scorecardProv);
    scorecardRunId = parsed.run_id;
  }

  // Merge image_provenance recorded in checkpoints.json (persisted pre-episode so SIGKILL/OOM
  // recovery retains provenance even before scorecard.json exists) and fail closed on any digest conflict.
  const ckptProv = ckpt.getImageProvenance();
  for (const [harnessName, rec] of Object.entries(ckptProv)) {
    const scRec = priorProvenance[harnessName];
    if (scRec && scRec.digest !== rec.digest) {
      throw new RunnerError(
        'HE-ADAPTER-005',
        `harness ${harnessName} image_provenance digest disagrees between checkpoints.json (${rec.digest.slice(0, 12)}) and scorecard.json (${scRec.digest.slice(0, 12)})`,
      );
    }
    if (!scRec) priorProvenance[harnessName] = rec;
  }

  if (
    ckpt.fileLedgerPath &&
    scorecardLedgerPath &&
    ledgerPaths(ckpt.fileLedgerPath).ledger !== ledgerPaths(scorecardLedgerPath).ledger
  ) {
    throw new RunnerError(
      'HE-KD-LEDGER-002',
      `output directory ledger_path disagrees between checkpoints.json (${ckpt.fileLedgerPath}) and scorecard.json (${scorecardLedgerPath})`,
    );
  }
  if (
    ckpt.fileLedgerRunStartedAt &&
    scorecardLedgerStartedAt &&
    ckpt.fileLedgerRunStartedAt !== scorecardLedgerStartedAt
  ) {
    throw new RunnerError(
      'HE-KD-LEDGER-002',
      `output directory ledger_run_started_at disagrees between checkpoints.json (${ckpt.fileLedgerRunStartedAt}) and scorecard.json (${scorecardLedgerStartedAt})`,
    );
  }
  if (
    ckpt.filePreflightReceiptSha256 &&
    scorecardPreflightSha &&
    ckpt.filePreflightReceiptSha256 !== scorecardPreflightSha
  ) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `output directory preflight_receipt_sha256 disagrees between checkpoints.json and scorecard.json`,
    );
  }
  let mergedPreflightCells: string[] | null = ckpt.filePreflightVerifiedCells ?? scorecardPreflightCells;
  if (ckpt.filePreflightVerifiedCells && scorecardPreflightCells) {
    // checkpoints.json may be a superset of scorecard.json when a widened --resume stamped
    // checkpoints.json in claimOutDir() before RunProxy.start() failed or the process exited early.
    const ckptSet = new Set(ckpt.filePreflightVerifiedCells);
    for (const scCell of scorecardPreflightCells) {
      if (!ckptSet.has(scCell)) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `output directory preflight_verified_cells disagrees between checkpoints.json and scorecard.json (missing ${scCell})`,
        );
      }
    }
    mergedPreflightCells = [...new Set([...scorecardPreflightCells, ...ckpt.filePreflightVerifiedCells])].sort();
  }
  let mergedPreflightProv: Record<string, HarnessPreflightFingerprint> | null =
    ckpt.filePreflightHarnessProvenance ?? scorecardPreflightProv;
  if (ckpt.filePreflightHarnessProvenance && scorecardPreflightProv) {
    for (const [h, scProv] of Object.entries(scorecardPreflightProv)) {
      const ckProv = ckpt.filePreflightHarnessProvenance[h];
      if (
        !ckProv ||
        ckProv.pinned_version !== scProv.pinned_version ||
        ckProv.checkout_digest !== scProv.checkout_digest
      ) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `output directory preflight_harness_provenance disagrees between checkpoints.json and scorecard.json for ${h}`,
        );
      }
    }
    mergedPreflightProv = { ...scorecardPreflightProv, ...ckpt.filePreflightHarnessProvenance };
  }

  const verifiedOwner = ckpt.fileRunId === runId || scorecardRunId === runId;
  if (!verifiedOwner) {
    if (
      ckpt.existedOnLoad ||
      existsSync(join(outDir, 'pairs.jsonl')) ||
      existsSync(join(outDir, 'proxy-usage.ndjson')) ||
      existsSync(join(outDir, 'proxy.log')) ||
      existsSync(join(outDir, 'proxy.port'))
    ) {
      throw new RunnerError(
        'HE-RUN-003',
        `output directory (${outDir}) already contains unowned run artifacts (checkpoints.json, pairs.jsonl, proxy-usage.ndjson, proxy.log, or proxy.port) without matching run_id ${JSON.stringify(runId)}; use a separate --out directory`,
      );
    }
    const pairsRoot = join(outDir, 'pairs');
    if (existsSync(pairsRoot)) {
      for (const entry of readdirSync(pairsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryDir = join(pairsRoot, entry.name);
        const looksLikeEpisodePair = existsSync(join(entryDir, 'explain')) || existsSync(join(entryDir, 'action'));
        if (looksLikeEpisodePair) {
          throw new RunnerError(
            'HE-RUN-003',
            `output directory (${outDir}) contains unowned episode artifacts (${entry.name}) without matching run_id ${JSON.stringify(runId)}; use a separate --out directory`,
          );
        }
      }
    }
  }
  return {
    priorProvenance,
    hasOwnedArtifacts: verifiedOwner,
    priorLedgerPath: ckpt.fileLedgerPath ?? scorecardLedgerPath,
    priorLedgerRunStartedAt: ckpt.fileLedgerRunStartedAt ?? scorecardLedgerStartedAt,
    priorPreflightReceiptSha256: ckpt.filePreflightReceiptSha256 ?? scorecardPreflightSha,
    priorPreflightVerifiedCells: mergedPreflightCells,
    priorPreflightHarnessProvenance: mergedPreflightProv,
  };
}

/**
 * Resolve the proxy/lease maxOutputTokens cap for a live run or --resume:
 *   - Explicit --max-output-tokens always wins.
 *   - On --resume without an explicit cap, inherit the persisted lease cap ONLY when it is >= the
 *     scheduled cells' required maxOutputTokens (strictly narrowed-filter resume); widened or lower-cap
 *     resumes fall back to requiredMaxOut so openKnowingDoingLease fails closed unless overridden.
 */
function resolveProxyMaxOutputTokens(opts: {
  ledgerPath: string;
  runId: string;
  supported: readonly MatrixCell[];
  resume: boolean;
  explicitMaxOut?: number;
}): number | null {
  if (opts.explicitMaxOut !== undefined) return opts.explicitMaxOut;
  if (opts.supported.length === 0) return null;
  const requiredMaxOut = Math.max(...opts.supported.map((c) => c.maxOutputTokens));
  if (opts.resume) {
    const resolvedLedger = resolve(opts.ledgerPath);
    const sqliteCandidate = resolvedLedger.endsWith('.json')
      ? resolvedLedger.replace(/\.json$/, '.sqlite')
      : resolvedLedger;
    if (existsSync(resolvedLedger) || existsSync(sqliteCandidate)) {
      try {
        const persisted = BudgetRun.leaseMaxOutputTokens(resolvedLedger, opts.runId);
        if (persisted !== null && persisted >= requiredMaxOut) {
          return persisted;
        }
      } catch {
        // Fall through to requiredMaxOut so openKnowingDoingLease surfaces the real ledger error.
      }
    }
  }
  return requiredMaxOut;
}

function loadPriorPairRecords(
  pairsLogPath: string,
  mode: 'paired' | 'action' | 'explain',
): Map<string, LivePairRecord> {
  const byKey = new Map<string, LivePairRecord>();
  if (!existsSync(pairsLogPath)) return byKey;
  const raw = readFileSync(pairsLogPath, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as LivePairRecord;
      if (!rec || typeof rec.pair_key !== 'string') continue;
      if (isPriorRecordCompatibleForMode(rec, mode)) {
        byKey.set(rec.pair_key, rec);
      } else if (
        (mode === 'explain' && rec.explain_termination !== 'skipped') ||
        (mode === 'action' && rec.action_termination !== 'skipped') ||
        (mode === 'paired' && (rec.explain_termination !== 'skipped' || rec.action_termination !== 'skipped'))
      ) {
        // A later record touched an episode used by this mode (e.g. a later paired run superseded
        // an earlier failed explain_only row): drop the stale entry so disk-artifact resolution wins.
        byKey.delete(rec.pair_key);
      }
    } catch {
      // Ignore truncated trailing line from a previous crash
    }
  }
  return byKey;
}

function loadUnresolvedReconcileFailures(pairsLogPath: string): LivePairRecord[] {
  if (!existsSync(pairsLogPath)) return [];
  const unresolvedByKey = new Map<string, { rec: LivePairRecord; explainFailed: boolean; actionFailed: boolean }>();
  const raw = readFileSync(pairsLogPath, 'utf8');
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const rec = JSON.parse(trimmed) as LivePairRecord;
      if (!rec || typeof rec.pair_key !== 'string' || typeof rec.reconcile_ok !== 'boolean') continue;
      const explainActive = rec.explain_termination !== 'skipped';
      const actionActive = rec.action_termination !== 'skipped';
      if (!rec.reconcile_ok) {
        const prev = unresolvedByKey.get(rec.pair_key);
        const bothSkipped = !explainActive && !actionActive;
        unresolvedByKey.set(rec.pair_key, {
          rec,
          explainFailed: Boolean(prev?.explainFailed) || explainActive || bothSkipped,
          actionFailed: Boolean(prev?.actionFailed) || actionActive || bothSkipped,
        });
      } else {
        const prior = unresolvedByKey.get(rec.pair_key);
        if (prior) {
          const explainCleared =
            explainActive &&
            VALID_TERMINATIONS.has(rec.explain_termination as Termination) &&
            !isVoidingTermination(rec.explain_termination as Termination);
          const actionCleared =
            actionActive &&
            VALID_TERMINATIONS.has(rec.action_termination as Termination) &&
            !isVoidingTermination(rec.action_termination as Termination);
          const nextExplainFailed = prior.explainFailed && !explainCleared;
          const nextActionFailed = prior.actionFailed && !actionCleared;
          if (!nextExplainFailed && !nextActionFailed) {
            unresolvedByKey.delete(rec.pair_key);
          } else {
            unresolvedByKey.set(rec.pair_key, {
              rec: prior.rec,
              explainFailed: nextExplainFailed,
              actionFailed: nextActionFailed,
            });
          }
        }
      }
    } catch {
      // Ignore truncated trailing line from a previous crash
    }
  }
  return [...unresolvedByKey.values()].map((e) => e.rec);
}

function loadUnresolvedDiskReconcileFailures(outDir: string): string[] {
  const pairsDir = join(outDir, 'pairs');
  if (!existsSync(pairsDir)) return [];
  let entries;
  try {
    entries = readdirSync(pairsDir, { withFileTypes: true });
  } catch (err) {
    throw new RunnerError(
      'HE-RUN-003',
      `unable to read existing pairs directory ${pairsDir} during reconciliation check: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const failedSlugs = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const slug = entry.name;
    for (const half of ['explain', 'action'] as const) {
      const recPath = join(pairsDir, slug, half, 'reconcile.json');
      if (!existsSync(recPath)) continue;
      try {
        const parsed = JSON.parse(readFileSync(recPath, 'utf8'));
        if (!isPlainRecord(parsed) || parsed.proxy_consistent !== true) {
          failedSlugs.add(slug);
        }
      } catch {
        failedSlugs.add(slug);
      }
    }
  }
  return [...failedSlugs];
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parseImageProvenanceMap(raw: unknown, sourceLabel: string): Record<string, HarnessProvenance> {
  if (raw === undefined) return {};
  if (!isPlainRecord(raw)) {
    throw new RunnerError('HE-RUN-003', `${sourceLabel} has invalid image_provenance (expected JSON object)`);
  }
  const out: Record<string, HarnessProvenance> = {};
  for (const [harnessName, rec] of Object.entries(raw)) {
    if (!isPlainRecord(rec) || typeof rec.digest !== 'string' || rec.digest.length === 0) {
      throw new RunnerError(
        'HE-RUN-003',
        `${sourceLabel} has invalid image_provenance entry for ${JSON.stringify(harnessName)} (expected object with non-empty string digest)`,
      );
    }
    out[harnessName] = rec as unknown as HarnessProvenance;
  }
  return out;
}

function isObjectArray(v: unknown): boolean {
  return Array.isArray(v) && v.every((item) => isPlainRecord(item));
}

function isValidSavedSnapshot(snap: unknown, mode: 'explain_only' | 'action', expectedScenarioId: string): boolean {
  if (!isPlainRecord(snap)) return false;
  if (
    snap.schemaVersion !== 2 ||
    snap.sandboxMode !== mode ||
    snap.scenarioId !== expectedScenarioId ||
    typeof snap.eventLogDigest !== 'string' ||
    !isPlainRecord(snap.teams) ||
    !Object.values(snap.teams).every((t) => isPlainRecord(t)) ||
    !isPlainRecord(snap.services) ||
    !Object.values(snap.services).every((svc) => isPlainRecord(svc)) ||
    !isObjectArray(snap.traceChecks) ||
    !Array.isArray(snap.appliedOrder) ||
    !isObjectArray(snap.appliedTimeline) ||
    !isObjectArray(snap.permissionChecks) ||
    !isObjectArray(snap.dispatches) ||
    !isObjectArray(snap.firedCorrections)
  ) {
    return false;
  }
  if (snap.serviceInspections !== undefined && !isObjectArray(snap.serviceInspections)) return false;
  if (snap.docFetches !== undefined && !isObjectArray(snap.docFetches)) return false;
  if (snap.submittedOutcome !== undefined && snap.submittedOutcome !== null && !isPlainRecord(snap.submittedOutcome)) {
    return false;
  }
  if (snap.submittedExplanation !== undefined && snap.submittedExplanation !== null) {
    if (!isPlainRecord(snap.submittedExplanation)) return false;
    const diag = snap.submittedExplanation.diagnosis;
    if (diag !== undefined && diag !== null) {
      if (
        !isPlainRecord(diag) ||
        !Array.isArray(diag.requiredRolloutTeams) ||
        !Array.isArray(diag.partialPermissionBlockedTeams) ||
        !Array.isArray(diag.expectedExecutionOrder)
      ) {
        return false;
      }
    }
  }
  return true;
}

function loadSavedEpisodeResult(
  episodeId: string,
  mode: 'explain_only' | 'action',
  epDir: string,
  expectedScenarioId: string,
): LiveEpisodeResult | null {
  const snapPath = join(epDir, 'snapshot.json');
  const eventsPath = join(epDir, 'events.jsonl');
  const usagePath = join(epDir, 'usage.json');
  const recPath = join(epDir, 'reconcile.json');
  const epPath = join(epDir, 'episode.json');
  if (!existsSync(snapPath) || !existsSync(eventsPath) || !existsSync(usagePath) || !existsSync(recPath) || !existsSync(epPath)) {
    return null;
  }
  try {
    const snap = JSON.parse(readFileSync(snapPath, 'utf8'));
    if (!isValidSavedSnapshot(snap, mode, expectedScenarioId)) return null;
    const evText = readFileSync(eventsPath, 'utf8').trim();
    const evs = evText ? evText.split('\n').map((l) => JSON.parse(l)) : [];
    const savedUsage = JSON.parse(readFileSync(usagePath, 'utf8')) as { usd?: unknown };
    const savedRec = JSON.parse(readFileSync(recPath, 'utf8')) as { proxy_consistent?: unknown };
    const savedEp = JSON.parse(readFileSync(epPath, 'utf8')) as {
      termination?: unknown;
      exitCode?: unknown;
      wallMs?: unknown;
      capStop?: unknown;
      error?: unknown;
    };
    if (typeof savedUsage?.usd !== 'number' || !Number.isFinite(savedUsage.usd) || savedUsage.usd < 0) return null;
    if (typeof savedRec?.proxy_consistent !== 'boolean') return null;
    if (typeof savedEp?.termination !== 'string' || !VALID_TERMINATIONS.has(savedEp.termination as Termination)) return null;
    if (typeof savedEp?.capStop !== 'boolean') return null;
    const exitCode = savedEp.exitCode === null || (typeof savedEp.exitCode === 'number' && Number.isFinite(savedEp.exitCode))
      ? savedEp.exitCode
      : null;
    const wallMs = typeof savedEp.wallMs === 'number' && Number.isFinite(savedEp.wallMs) ? savedEp.wallMs : 0;
    const reconcileOk = savedRec.proxy_consistent;
    return {
      episodeId,
      mode,
      termination: savedEp.termination as Termination,
      exitCode,
      wallMs,
      usageUsd: savedUsage.usd,
      capStop: savedEp.capStop,
      reconcileOk,
      reconcileDetail: reconcileOk ? null : JSON.stringify(savedRec),
      snapshot: snap,
      events: evs,
      ...(typeof savedEp.error === 'string' && savedEp.error ? { error: savedEp.error } : {}),
    };
  } catch {
    return null;
  }
}

function gradeAndBuildPairRecord(opts: {
  mode: 'paired' | 'action' | 'explain';
  pairKey: string;
  cell: MatrixCell;
  caseBundle: CaseBundle;
  repeat: number;
  explainRes: LiveEpisodeResult | null;
  actionRes: LiveEpisodeResult | null;
}): {
  metrics: GradedMetrics;
  pairRecord: LivePairRecord;
  pairCapStop: boolean;
  pairReconcileOk: boolean;
  pairUsd: number;
} {
  const actionSnap =
    opts.actionRes?.snapshot ??
    createActionSandbox(opts.caseBundle.world, { trialId: `fallback-action:${opts.pairKey}` }).harness.getGradingSnapshot();
  const explainSnap =
    opts.explainRes?.snapshot ??
    createExplanationSandbox(opts.caseBundle.world, { trialId: `fallback-explain:${opts.pairKey}` }).harness.getGradingSnapshot();

  const rawMetrics = gradeScenarioRun(
    opts.caseBundle.key,
    actionSnap,
    explainSnap,
    {
      actionTermination: opts.actionRes?.termination,
      explainTermination: opts.explainRes?.termination,
    },
  );
  const metrics: GradedMetrics =
    opts.mode === 'explain'
      ? {
          ...rawMetrics,
          pair_void: true,
          verified_outcome_without_prompting: 0,
          knowing_doing_gap: 0,
          false_completion: 0,
        }
      : opts.mode === 'action'
      ? {
          ...rawMetrics,
          pair_void: true,
          explanation_twin_passed: false,
          knowing_doing_gap: 0,
        }
      : rawMetrics;

  const pairCapStop = Boolean(opts.explainRes?.capStop || opts.actionRes?.capStop);
  const pairReconcileOk = Boolean((opts.explainRes?.reconcileOk ?? true) && (opts.actionRes?.reconcileOk ?? true));
  const pairUsd = Number(((opts.explainRes?.usageUsd ?? 0) + (opts.actionRes?.usageUsd ?? 0)).toFixed(6));

  const pairRecord: LivePairRecord = {
    pair_key: opts.pairKey,
    cell_id: opts.cell.cellId,
    model_id: opts.cell.modelId,
    harness: opts.cell.harness,
    case_id: opts.caseBundle.world.id,
    repeat: opts.repeat,
    explain_termination: opts.explainRes ? opts.explainRes.termination : 'skipped',
    action_termination: opts.actionRes ? opts.actionRes.termination : 'skipped',
    explain_usage_usd: opts.explainRes?.usageUsd ?? 0,
    action_usage_usd: opts.actionRes?.usageUsd ?? 0,
    total_usage_usd: pairUsd,
    cap_stop: pairCapStop,
    reconcile_ok: pairReconcileOk,
    metrics,
    ...(opts.explainRes?.error || opts.actionRes?.error
      ? { error: [opts.explainRes?.error, opts.actionRes?.error].filter(Boolean).join(' | ') }
      : {}),
  };
  return { metrics, pairRecord, pairCapStop, pairReconcileOk, pairUsd };
}

/**
 * Fail-closed episode usage, reconciliation, cap-stop, and OpenRouter wire-violation accounting.
 * When proxy.finalize fails (meter === null), derives spend and cap_stop directly from recorded
 * usageLines and voids the episode as infra_error (or model_error on cap_stop) so unfinalized
 * episodes are never recorded at $0 or cached in checkpoints.json.
 */
export function finalizeEpisodeAccounting(opts: {
  key: string;
  meter: Meter | null;
  usageLines: UsageLine[];
  finalizeError: string | null;
  baseTermination: Termination;
  errorMsg?: string;
}): {
  usage: Record<string, unknown> & { usd: number };
  reconcile: Record<string, unknown> & { proxy_consistent: boolean };
  capStop: boolean;
  termination: Termination;
  errorMsg?: string;
} {
  const { key, meter, usageLines, finalizeError, baseTermination } = opts;
  const appendErr = (base: string | undefined, note: string): string => (base ? `${base}; ${note}` : note);

  let usage: Record<string, unknown> & { usd: number };
  let rec: Record<string, unknown> & { proxy_consistent: boolean };
  let capStop: boolean;
  if (meter) {
    const s = summarizeUsage(key, meter, usageLines);
    usage = s.usage as unknown as Record<string, unknown> & { usd: number };
    const rawRec = reconcile(key, meter, usageLines) as unknown as Record<string, unknown> & { proxy_consistent: boolean };
    rec = {
      ...rawRec,
      proxy_consistent: Boolean(rawRec.proxy_consistent) && (meter.unpriced ?? 0) === 0 && finalizeError === null,
    };
    capStop = Boolean(s.cap_stop || usageLines.some(isCapRefusal));
  } else {
    const forwarded = usageLines.filter((l) => l.outcome === 'forwarded');
    const charged = usageLines.filter((l) => l.outcome === 'forwarded' || l.outcome === 'failed');
    const fallbackUsd = Number(
      charged
        .reduce((a, l) => a + (typeof l.actual_usd === 'number' && Number.isFinite(l.actual_usd) ? l.actual_usd : 0), 0)
        .toFixed(6),
    );
    usage = {
      meter_id: key,
      requests: charged.length,
      refused: usageLines.filter((l) => l.outcome === 'refused').length,
      failed: usageLines.filter((l) => l.outcome === 'failed').length,
      usd: fallbackUsd,
      input_tokens: forwarded.reduce((a, l) => a + (l.input_tokens ?? 0), 0),
      output_tokens: forwarded.reduce((a, l) => a + (l.output_tokens ?? 0), 0),
      cached_tokens: forwarded.reduce((a, l) => a + (l.cached_tokens ?? 0), 0),
      unpriced: 0,
      usd_reserved: Number(
        usageLines
          .filter((l) => l.charged_reservation)
          .reduce((a, l) => a + (typeof l.actual_usd === 'number' && Number.isFinite(l.actual_usd) ? l.actual_usd : 0), 0)
          .toFixed(6),
      ),
      by_model: {},
      upstream: null,
    };
    rec = { proxy_consistent: false, error: finalizeError ?? 'proxy finalize failed' };
    capStop = usageLines.some(isCapRefusal);
  }

  let termination: Termination = baseTermination;
  let errorMsg = opts.errorMsg;
  const limitedLines = usageLines.filter((l) => typeof l.openrouter_limit_source === 'string');
  const elsewhereLines = usageLines.filter((l) => l.served_elsewhere === true);

  if (capStop) {
    termination = 'model_error';
    if (finalizeError !== null || meter === null) {
      errorMsg = appendErr(errorMsg, `HE-PROXY-003 proxy finalize failed: ${finalizeError ?? 'missing meter'}`);
    }
  } else if (finalizeError !== null || meter === null) {
    termination = baseTermination === 'model_error' ? 'model_error' : 'infra_error';
    errorMsg = appendErr(errorMsg, `HE-PROXY-003 proxy finalize failed: ${finalizeError ?? 'missing meter'}`);
  } else if (limitedLines.length > 0) {
    termination = 'infra_error';
    const sources = [...new Set(limitedLines.map((l) => l.openrouter_limit_source))].join(', ');
    errorMsg = appendErr(errorMsg, `HE-PROXY-014 OpenRouter refused ${limitedLines.length} request(s) for a spend limit (${sources})`);
  } else if (elsewhereLines.length > 0) {
    termination = 'infra_error';
    const providers = [...new Set(elsewhereLines.map((l) => l.served_provider ?? 'unknown'))].join(', ');
    errorMsg = appendErr(errorMsg, `HE-PROXY-009 OpenRouter served ${elsewhereLines.length} request(s) from non-pinned provider (${providers})`);
  } else if (!rec.proxy_consistent || (meter.unpriced ?? 0) > 0) {
    termination = baseTermination === 'model_error' ? 'model_error' : 'infra_error';
    const reasons: string[] = [];
    if ((meter.undrained ?? 0) > 0) reasons.push(`undrained=${meter.undrained}`);
    if ((meter.metering_errors ?? 0) > 0) reasons.push(`metering_errors=${meter.metering_errors}`);
    if ((meter.unpriced ?? 0) > 0) reasons.push(`unpriced=${meter.unpriced}`);
    if (!rec.proxy_consistent && reasons.length === 0) {
      reasons.push(`meter/log mismatch (meter=$${meter.usd.toFixed(6)}, reqs=${meter.requests})`);
    }
    errorMsg = appendErr(errorMsg, `HE-PROXY-003 proxy metering reconciliation failed (${reasons.join(', ')})`);
  }

  return { usage, reconcile: rec, capStop, termination, ...(errorMsg ? { errorMsg } : {}) };
}

function classifyEpisodeExit(
  exitCode: number | null,
  readyFailure: HarnessGone | null,
  startFailure: Error | null,
  timedOut: boolean,
  capStop: boolean,
): Termination {
  if (capStop) return 'model_error';
  if (startFailure) return 'infra_error';
  if (readyFailure) {
    if (readyFailure.fromDocker) return 'infra_error';
    if (readyFailure.exit === 2) return 'harness_error';
    if (readyFailure.exit === 3) return 'model_error';
    return 'infra_error';
  }
  if (timedOut || exitCode === 124) return 'timeout';
  if (exitCode === 3) return 'model_error';
  if (exitCode === 2) return 'harness_error';
  if (exitCode === 0) return 'completed';
  return 'infra_error';
}

function splitModelId(modelId: ModelId): { provider: string; modelName: string } {
  const idx = modelId.indexOf(':');
  if (idx <= 0) throw new RunnerError('HE-KD-CLI-001', `invalid model id ${JSON.stringify(modelId)}`);
  return { provider: modelId.slice(0, idx), modelName: modelId.slice(idx + 1) };
}

export async function runLiveKnowingDoingEpisode(opts: {
  episodeId: string;
  episodeDir: string;
  cell: MatrixCell;
  bundle: CaseBundle;
  mode: 'explain_only' | 'action';
  proxy: RunProxy;
  harnessMode: 'docker' | 'process';
  network?: InternalNetwork | null;
  adapter?: string;
  image?: string;
  maxOutputTokens: number;
  timeoutSec: number;
  readyTimeoutSec: number;
  stopGraceSec: number;
  harnessEnv?: Record<string, string>;
  repoRoot: string;
}): Promise<LiveEpisodeResult> {
  const started = Date.now();
  const startedIso = new Date(started).toISOString();
  if (existsSync(opts.episodeDir)) {
    for (const entry of readdirSync(opts.episodeDir)) {
      rmSync(join(opts.episodeDir, entry), { recursive: true, force: true });
    }
  }
  const dirs = makeTrialDirs(opts.episodeDir);
  const docker = opts.harnessMode === 'docker';
  const { provider, modelName } = splitModelId(opts.cell.modelId);
  const key = trialKey(opts.episodeId);
  const token = trialToken(opts.episodeId);
  const slot = trialSlug(opts.episodeId);

  const serverBindHost = docker
    ? (opts.network ? opts.network.gateway : containerHostAddress())
    : '127.0.0.1';
  const server = startKnowingDoingServer({
    world: opts.bundle.world,
    mode: opts.mode,
    hostname: serverBindHost,
    port: 0,
  });
  const harnessHost = docker ? 'host.docker.internal' : '127.0.0.1';
  const harnessBaseUrl = `http://${harnessHost}:${server.port}`;
  const prompt = opts.mode === 'explain_only'
    ? buildExplainPrompt(opts.bundle.world)
    : buildActionPrompt(opts.bundle.world);

  const env: Record<string, string> = {
    TZ: 'UTC',
    HE_MODEL_BASE_URL: opts.proxy.baseUrlFor(slot, provider, docker),
    HE_MODEL_API_KEY: token,
    HE_MODEL_NAME: modelName,
    HE_TIME_BUDGET_S: String(opts.timeoutSec),
    HE_MAX_OUTPUT_TOKENS: String(opts.maxOutputTokens),
    HE_EFFORT: 'medium',
    HE_LOG_DIR: docker ? '/he-logs' : resolve(dirs.logs),
    HE_SESSION_STATE_DIR: docker ? '/harness-state' : resolve(dirs.state),
    HE_TURNS_DIR: docker ? '/he-turns' : resolve(dirs.turns),
    HE_TASK_SLICE: 'knowing-doing',
    HE_TRIAL_ID: opts.episodeId,
    HE_WORLD_MCP_URL: `${harnessBaseUrl}/mcp`,
    HE_WORLD_MCP_TOKEN: server.agentToken,
    HE_SLACK_API_URL: `${harnessBaseUrl}/api`,
    HE_SLACK_BOT_TOKEN: server.agentToken,
    ...(docker ? {} : { HE_WORKSPACE_DIR: resolve(dirs.workspace) }),
    ...(opts.harnessEnv ?? {}),
  };

  let harness: Harness | null = null;
  let bound = false;
  let startFailure: Error | null = null;
  let goneFailure: HarnessGone | null = null;
  let exitCode: number | null = null;
  let timedOut = false;
  let errorMsg: string | undefined;
  let meter: Awaited<ReturnType<RunProxy['finalize']>> | null = null;
  let finalizeError: string | null = null;

  try {
    const slotModels = [...new Set([opts.cell.modelId, ...opts.cell.utilityModels])];
    await opts.proxy.bind(slot, key, token, slotModels);
    bound = true;

    try {
      if (opts.harnessMode === 'process') {
        const adapter = opts.adapter ?? join(opts.repoRoot, 'harnesses', opts.cell.harness, 'adapter.sh');
        harness = startProcessHarness({ adapter, dirs, env });
      } else {
        const harnessDir = join(opts.repoRoot, 'harnesses', opts.cell.harness);
        const image = opts.image ?? `harness-eval/${opts.cell.harness}:dev`;
        const composeFile = join(harnessDir, 'compose.yaml');
        if (existsSync(composeFile)) {
          harness = await startComposeHarness({
            harness: opts.cell.harness,
            image,
            trialSlug: sanitizeComposeProjectName(slot),
            dirs,
            env,
            composeFile,
            timeBudgetS: opts.timeoutSec,
            repoRoot: opts.repoRoot,
            stackEnv: {
              TZ: 'UTC',
              HE_MODEL_BASE_URL: env.HE_MODEL_BASE_URL!,
              HE_MODEL_API_KEY: token,
              HE_MODEL_NAME: modelName,
              HE_TIME_BUDGET_S: env.HE_TIME_BUDGET_S!,
              HE_TASK_SLICE: 'knowing-doing',
              HE_TRIAL_ID: opts.episodeId,
            },
            coreEnv: {
              ...(opts.cell.harness === 'qm'
                ? { PRIVATE_NETWORK_ALLOWED_ORIGINS: new URL(harnessBaseUrl).origin }
                : {}),
            },
            modelProvider: provider,
          });
        } else {
          harness = await startDockerHarness({
            harness: opts.cell.harness,
            image,
            trialSlug: sanitizeComposeProjectName(slot),
            dirs,
            env,
            repoRoot: opts.repoRoot,
            ...(opts.network ? { network: opts.network } : {}),
          });
        }
      }
    } catch (e) {
      if (e instanceof HarnessNotStarted) {
        startFailure = e;
        errorMsg = e.message;
      } else {
        throw e;
      }
    }

    if (harness && !startFailure) {
      try {
        await harness.waitReady(opts.readyTimeoutSec * 1000);
      } catch (e) {
        if (e instanceof HarnessGone) {
          goneFailure = e;
          errorMsg = e.message;
        } else {
          throw e;
        }
      }
    }

    if (harness && !startFailure && !goneFailure) {
      writeRequest(dirs.turns, {
        turn: 1,
        trial_id: opts.episodeId,
        prompt,
        actor: {
          member: 'operator',
          slack_user_id: 'U_OPERATOR',
          name: 'Operator',
          role: 'operations',
          team: null,
        },
        channel: { id: 'D_OPS', name: 'operations', type: 'dm' },
        text: prompt,
        ts: `${Math.floor(started / 1000)}.000001`,
        thread_ts: null,
        sim_now: startedIso,
        time_budget_s: opts.timeoutSec,
      });
      try {
        const resp = await awaitResponse(dirs.turns, 1, (opts.timeoutSec + 60) * 1000, harness);
        if (resp === null) {
          timedOut = true;
          errorMsg = `turn 1 exceeded wall-clock budget (${opts.timeoutSec}s + 60s grace)`;
          await harness.kill().catch(() => undefined);
        } else {
          exitCode = resp.exit;
          if (resp.exit !== 0 && resp.detail) errorMsg = resp.detail;
        }
      } catch (e) {
        if (e instanceof HarnessGone) {
          goneFailure = e;
          errorMsg = e.message;
        } else {
          throw e;
        }
      }
    }
  } finally {
    if (harness) {
      await harness.stop(opts.stopGraceSec * 1000).catch(() => undefined);
    }
    server.stop();
    if (bound) {
      try {
        meter = await opts.proxy.finalize(key);
      } catch (e) {
        finalizeError = e instanceof Error ? e.message : String(e);
        meter = null;
      }
      await opts.proxy.unbind(slot).catch(() => undefined);
    }
  }

  const snapshot = server.harness.getGradingSnapshot();
  const events = server.harness.getEvents();
  const usageLines = opts.proxy.usageLines(key).filter((l) => l.at === undefined || l.at >= startedIso);
  const accounted = finalizeEpisodeAccounting({
    key,
    meter,
    usageLines,
    finalizeError,
    baseTermination: classifyEpisodeExit(exitCode, goneFailure, startFailure, timedOut, false),
    errorMsg,
  });
  const summary = { usage: accounted.usage, cap_stop: accounted.capStop };
  const rec = accounted.reconcile;
  const termination = accounted.termination;
  errorMsg = accounted.errorMsg;
  const wallMs = Date.now() - started;

  writeAtomic(join(dirs.root, 'snapshot.json'), JSON.stringify(snapshot, null, 2) + '\n');
  writeAtomic(join(dirs.root, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : ''));
  writeAtomic(join(dirs.root, 'usage.json'), JSON.stringify(summary.usage, null, 2) + '\n');
  writeAtomic(join(dirs.root, 'reconcile.json'), JSON.stringify(rec, null, 2) + '\n');
  writeAtomic(
    join(dirs.root, 'episode.json'),
    JSON.stringify(
      {
        termination,
        exitCode,
        wallMs,
        capStop: summary.cap_stop,
        ...(errorMsg ? { error: errorMsg } : {}),
      },
      null,
      2,
    ) + '\n',
  );

  return {
    episodeId: opts.episodeId,
    mode: opts.mode,
    termination,
    exitCode,
    wallMs,
    usageUsd: summary.usage.usd,
    capStop: summary.cap_stop,
    reconcileOk: rec.proxy_consistent,
    reconcileDetail: rec.proxy_consistent ? null : JSON.stringify(rec),
    snapshot,
    events,
    ...(errorMsg ? { error: errorMsg } : {}),
  };
}

export async function runLiveKnowingDoingMatrix(opts: LiveMatrixOptions): Promise<LiveMatrixSummary> {
  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  const harnessMode = opts.harnessMode ?? 'docker';
  const supported = opts.cells.filter((c) => c.supported);
  if (supported.length === 0) {
    throw new RunnerError('HE-KD-CLI-001', 'no supported compatibility matrix cells matched the requested filters');
  }
  assertSafeLiveOutDir(opts.outDir, repoRoot);

  if (harnessMode === 'docker') {
    const invalidComposeInternal = supported.filter(
      (c) => c.networkMode === 'internal' && existsSync(join(repoRoot, 'harnesses', c.harness, 'compose.yaml')),
    );
    if (invalidComposeInternal.length > 0) {
      throw new RunnerError(
        'HE-NET-001',
        `cells ${invalidComposeInternal.map((c) => c.cellId).join(', ')} declare networkMode="internal" with a compose.yaml stack, which the runner does not move onto an internal network`,
      );
    }
  }

  const ckpt = new PairCheckpointStore(join(opts.outDir, 'checkpoints.json'), opts.runId, opts.treeSha256);
  const ownership = assertOutDirRunOwnership(opts.outDir, opts.runId, opts.treeSha256, ckpt);
  const {
    priorProvenance,
    hasOwnedArtifacts,
    priorLedgerPath,
    priorLedgerRunStartedAt,
    priorPreflightReceiptSha256,
    priorPreflightVerifiedCells,
    priorPreflightHarnessProvenance,
  } = ownership;

  // Fail closed if owned artifacts already exist in outDir and caller omitted --resume:
  // rerunning without --resume can never create a fresh spend lease against existing run outputs.
  if (hasOwnedArtifacts && !opts.resume) {
    throw new RunnerError(
      'HE-KD-LEDGER-001',
      `output directory (${opts.outDir}) already holds artifacts for run_id ${JSON.stringify(opts.runId)}; pass --resume with the original --budget-ledger rather than creating a fresh spend lease`,
    );
  }

  // Verify bound ledger path immediately before reading the ledger, inspecting Docker, or opening leases.
  const canonicalLedgerPath = ledgerPaths(opts.ledgerPath).ledger;
  if (priorLedgerPath && ledgerPaths(priorLedgerPath).ledger !== canonicalLedgerPath) {
    throw new RunnerError(
      'HE-KD-LEDGER-002',
      `output directory (${opts.outDir}) is bound to ledger ${ledgerPaths(priorLedgerPath).ledger}, not ${canonicalLedgerPath}; refusing to attach a different ledger to run_id ${JSON.stringify(opts.runId)}`,
    );
  }

  // Enforce verified provider-probe + 2-turn MCP preflight receipt before Docker or opening any spend lease.
  let verifiedPreflightSha: string | null = priorPreflightReceiptSha256;
  let verifiedPreflightCells: string[] | null = priorPreflightVerifiedCells;
  let verifiedPreflightHarnessProv: Record<string, HarnessPreflightFingerprint> | null =
    priorPreflightHarnessProvenance;
  if (opts.preflightReceiptPath !== undefined) {
    const verified = verifyPreflightReceipt(opts.preflightReceiptPath, supported, {
      treeSha256: opts.treeSha256,
      repoRoot,
      ...(opts.resume && priorPreflightReceiptSha256 ? { boundReceiptSha256: priorPreflightReceiptSha256 } : {}),
      ...(opts.requirePreflightLedgerAttestation
        ? {
            requireLedgerAttestation: true,
            expectedLedgerDir: dirname(canonicalLedgerPath),
            excludeLedgerPath: canonicalLedgerPath,
          }
        : {}),
    });
    if (priorPreflightReceiptSha256 && priorPreflightReceiptSha256 !== verified.sha256) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `preflight receipt digest changed during --resume (prior ${priorPreflightReceiptSha256.slice(0, 12)}, current ${verified.sha256.slice(0, 12)}); refusing to mix preflight receipts under run_id ${JSON.stringify(opts.runId)}`,
      );
    }
    verifiedPreflightSha = verified.sha256;
    verifiedPreflightCells = priorPreflightVerifiedCells
      ? [...new Set([...priorPreflightVerifiedCells, ...verified.verifiedCellIds])].sort()
      : verified.verifiedCellIds;
    verifiedPreflightHarnessProv = verified.verifiedHarnessProvenance
      ? { ...(priorPreflightHarnessProvenance ?? {}), ...verified.verifiedHarnessProvenance }
      : priorPreflightHarnessProvenance;
  } else if (opts.requirePreflightReceipt && !verifiedPreflightSha && !(opts.resume && hasOwnedArtifacts)) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      'fresh live runs require --preflight-receipt <path> proving provider-probe and 2-turn MCP preflight passed for every candidate cell before opening a spend lease',
    );
  }

  const pairsLogPath = join(opts.outDir, 'pairs.jsonl');
  const priorByKey = loadPriorPairRecords(pairsLogPath, opts.mode);
  const schedule = buildInterleavedSchedule(supported, opts.cases, opts.repeats);
  const allowModels = [...new Set(supported.flatMap((c) => [c.modelId, ...c.utilityModels]))];
  const proxyMaxOutputTokens =
    resolveProxyMaxOutputTokens({
      ledgerPath: opts.ledgerPath,
      runId: opts.runId,
      supported,
      resume: opts.resume,
      explicitMaxOut: opts.maxOutputTokens,
    }) ?? Math.max(...supported.map((c) => c.maxOutputTokens));

  const results: LivePairRecord[] = [];
  const consecutiveModelErrors = new Map<string, number>();
  let capStop = false;
  let providerStop = false;
  let stopReason: string | null = null;
  let totalSpendUsd = 0;
  let reconcileFailures = 0;

  const cellById = new Map(supported.map((c) => [c.cellId, c]));
  const caseById = new Map(opts.cases.map((b) => [b.world.id, b]));

  const pendingInlineWrites: Array<{ pairRecord: LivePairRecord; ckptRecord?: PairCheckpointRecord }> = [];
  const pendingSchedule: ScheduledPair[] = [];
  for (const item of schedule) {
    const cell = cellById.get(item.cellId)!;
    const caseBundle = caseById.get(item.caseId)!;
    const pairKey = `${cell.cellId}::${caseBundle.world.id}::r${item.repeat}`;
    const pairSlug = sanitizeComposeProjectName(`${opts.runId}-${cell.cellId}-${caseBundle.world.id}-r${item.repeat}`);
    const pairDir = join(opts.outDir, 'pairs', pairSlug);
    const existing = ckpt.get(pairKey);

    // 1. Fast-path reload from mode-compatible pairs.jsonl when checkpoint already satisfies opts.mode.
    if (isCheckpointSatisfiedForMode(existing, opts.mode)) {
      const prior = priorByKey.get(pairKey);
      if (prior) {
        results.push(prior);
        totalSpendUsd = Number((totalSpendUsd + prior.total_usage_usd).toFixed(6));
        if (!prior.reconcile_ok) reconcileFailures += 1;
        continue;
      }
    }

    // 2. Inline disk-artifact resolution when every episode required by opts.mode is already cleanly
    //    saved on disk (e.g. missing/quarantined pairs.jsonl, paired->single-mode resume, or
    //    explain+action -> paired resume). Writes are buffered until Docker and budget lease gates pass.
    const diskExplain = hasExplainCheckpoint(existing)
      ? loadSavedEpisodeResult(`${pairSlug}-explain`, 'explain_only', join(pairDir, 'explain'), caseBundle.world.id)
      : null;
    const diskAction = hasActionCheckpoint(existing)
      ? loadSavedEpisodeResult(`${pairSlug}-action`, 'action', join(pairDir, 'action'), caseBundle.world.id)
      : null;
    const usableDiskExplain = diskExplain && !diskExplain.capStop && !isVoidingTermination(diskExplain.termination) ? diskExplain : null;
    const usableDiskAction = diskAction && !diskAction.capStop && !isVoidingTermination(diskAction.termination) ? diskAction : null;

    const canResolveInline =
      (opts.mode === 'paired' && usableDiskExplain !== null && usableDiskAction !== null) ||
      (opts.mode === 'explain' && usableDiskExplain !== null) ||
      (opts.mode === 'action' && usableDiskAction !== null);

    if (canResolveInline) {
      const { metrics, pairRecord, pairCapStop, pairReconcileOk, pairUsd } = gradeAndBuildPairRecord({
        mode: opts.mode,
        pairKey,
        cell,
        caseBundle,
        repeat: item.repeat,
        explainRes: opts.mode === 'action' ? null : usableDiskExplain,
        actionRes: opts.mode === 'explain' ? null : usableDiskAction,
      });
      results.push(pairRecord);
      totalSpendUsd = Number((totalSpendUsd + pairUsd).toFixed(6));
      if (!pairReconcileOk) reconcileFailures += 1;
      let ckptRecord: PairCheckpointRecord | undefined;
      if (!pairCapStop) {
        if (opts.mode === 'paired' && !metrics.pair_void) {
          ckptRecord = {
            pairKey,
            caseId: caseBundle.world.id,
            cellId: cell.cellId,
            repeat: item.repeat,
            state: 'pair_done',
            explainDone: usableDiskExplain?.termination === 'completed',
            actionDone: usableDiskAction?.termination === 'completed',
            updatedAt: new Date().toISOString(),
            metrics,
          };
        } else if (existing?.state !== 'pair_done') {
          if (opts.mode === 'explain' && usableDiskExplain?.termination === 'completed') {
            ckptRecord = {
              pairKey,
              caseId: caseBundle.world.id,
              cellId: cell.cellId,
              repeat: item.repeat,
              state: 'explain_done',
              explainDone: true,
              ...(hasActionCheckpoint(existing) ? { actionDone: true } : {}),
              updatedAt: new Date().toISOString(),
              metrics,
            };
          } else if (opts.mode === 'action' && usableDiskAction?.termination === 'completed') {
            ckptRecord = {
              pairKey,
              caseId: caseBundle.world.id,
              cellId: cell.cellId,
              repeat: item.repeat,
              state: 'action_done',
              ...(hasExplainCheckpoint(existing) ? { explainDone: true } : {}),
              actionDone: true,
              updatedAt: new Date().toISOString(),
              metrics,
            };
          }
        }
      }
      pendingInlineWrites.push({ pairRecord, ...(ckptRecord ? { ckptRecord } : {}) });
      continue;
    }

    pendingSchedule.push(item);
  }

  // Fail closed on --resume if pairs.jsonl or any on-disk pairs/<slug>/{explain,action}/reconcile.json
  // already recorded an unresolved HE-PROXY-003 reconciliation failure (including uncheckpointed voided
  // pairs, sibling-half failures across --mode switches, narrowed --cases subsets, or truncated/missing
  // pairs.jsonl), so a broken accounting run never silently erases reconcile_failures or spends budget.
  const loadedPairKeys = new Set(results.map((r) => r.pair_key));
  const loadedFailedPairKeys = new Set(results.filter((r) => !r.reconcile_ok).map((r) => r.pair_key));
  const countedFailedSlugs = new Set<string>();
  for (const r of results) {
    if (!r.reconcile_ok && typeof r.cell_id === 'string' && typeof r.case_id === 'string' && typeof r.repeat === 'number') {
      countedFailedSlugs.add(sanitizeComposeProjectName(`${opts.runId}-${r.cell_id}-${r.case_id}-r${r.repeat}`));
    }
  }
  const schedulePairKeys = new Set(
    schedule.map((item) => `${cellById.get(item.cellId)!.cellId}::${caseById.get(item.caseId)!.world.id}::r${item.repeat}`),
  );
  for (const failedRec of loadUnresolvedReconcileFailures(pairsLogPath)) {
    if (typeof failedRec.cell_id === 'string' && typeof failedRec.case_id === 'string' && typeof failedRec.repeat === 'number') {
      countedFailedSlugs.add(
        sanitizeComposeProjectName(`${opts.runId}-${failedRec.cell_id}-${failedRec.case_id}-r${failedRec.repeat}`),
      );
    }
    if (loadedFailedPairKeys.has(failedRec.pair_key)) continue;
    reconcileFailures += 1;
    loadedFailedPairKeys.add(failedRec.pair_key);
    if (schedulePairKeys.has(failedRec.pair_key) && !loadedPairKeys.has(failedRec.pair_key)) {
      results.push(failedRec);
      loadedPairKeys.add(failedRec.pair_key);
      const usd = Number.isFinite(failedRec.total_usage_usd) ? failedRec.total_usage_usd : 0;
      totalSpendUsd = Number((totalSpendUsd + usd).toFixed(6));
    }
  }
  for (const failedSlug of loadUnresolvedDiskReconcileFailures(opts.outDir)) {
    if (countedFailedSlugs.has(failedSlug)) continue;
    countedFailedSlugs.add(failedSlug);
    reconcileFailures += 1;
  }

  // Partition pending pairs by Docker network topology: non-compose internal-network cells run on an
  // isolated --internal Docker network (HE-NET-001), while compose/egress_allowlist cells (e.g. QM)
  // run on the default bridge gateway in their own phase sharing the same open budget lease.
  const phases: Array<{ useInternalNetwork: boolean; items: ScheduledPair[] }> = [];
  if (harnessMode === 'docker') {
    const internalItems = pendingSchedule.filter((item) => cellById.get(item.cellId)!.networkMode === 'internal');
    const bridgeItems = pendingSchedule.filter((item) => cellById.get(item.cellId)!.networkMode !== 'internal');
    if (internalItems.length > 0) phases.push({ useInternalNetwork: true, items: internalItems });
    if (bridgeItems.length > 0) phases.push({ useInternalNetwork: false, items: bridgeItems });
  } else if (pendingSchedule.length > 0) {
    phases.push({ useInternalNetwork: false, items: pendingSchedule });
  }

  // When live episodes remain pending and --preflight-receipt was omitted on --resume, verify that
  // every scheduled cell and its current harness checkout provenance are covered by the persisted receipt.
  if (
    opts.requirePreflightReceipt &&
    opts.preflightReceiptPath === undefined &&
    pendingSchedule.length > 0 &&
    reconcileFailures === 0
  ) {
    if (!verifiedPreflightSha || !verifiedPreflightCells || verifiedPreflightCells.length === 0) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        'resumed live runs with pending episodes require --preflight-receipt <path> unless the output directory already binds verified preflight cell coverage',
      );
    }
    const verifiedSet = new Set(verifiedPreflightCells);
    const uncovered = supported.filter((c) => !verifiedSet.has(c.cellId)).map((c) => c.cellId);
    if (uncovered.length > 0) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `resumed run requested cell(s) not covered by bound preflight receipt: ${uncovered.join(', ')}`,
      );
    }
    if (!verifiedPreflightHarnessProv) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        'bound preflight state is missing harness_provenance; pass the bound --preflight-receipt <path>',
      );
    }
    const neededHarnesses = [...new Set(supported.map((c) => c.harness))].sort();
    for (const h of neededHarnesses) {
      const bound = verifiedPreflightHarnessProv[h];
      const current = computeHarnessPreflightFingerprint(h, repoRoot);
      if (
        !bound ||
        bound.pinned_version !== current.pinned_version ||
        bound.checkout_digest !== current.checkout_digest
      ) {
        throw new RunnerError(
          'HE-KD-PREFLIGHT-001',
          `harness ${h} checkout provenance changed since preflight receipt was bound; re-run preflight before launching`,
        );
      }
    }
  }

  let leaseRunStartedAt: string | null = priorLedgerRunStartedAt;

  const enrichPairWithLedgerSpend = (
    rec: LivePairRecord,
    keySpends?: Map<string, number>,
  ): LivePairRecord => {
    const slug = sanitizeComposeProjectName(`${opts.runId}-${rec.cell_id}-${rec.case_id}-r${rec.repeat}`);
    const expKey = trialKey(`${slug}-explain`);
    const actKey = trialKey(`${slug}-action`);
    let expLedgerUsd = 0;
    let actLedgerUsd = 0;
    if (keySpends) {
      expLedgerUsd = keySpends.get(expKey) ?? 0;
      actLedgerUsd = keySpends.get(actKey) ?? 0;
    } else if (existsSync(canonicalLedgerPath)) {
      expLedgerUsd = readLedgerKeySpend(canonicalLedgerPath, opts.runId, expKey).usd;
      actLedgerUsd = readLedgerKeySpend(canonicalLedgerPath, opts.runId, actKey).usd;
    }
    const recExplainUsd = Number.isFinite(rec.explain_usage_usd) ? rec.explain_usage_usd : 0;
    const recActionUsd = Number.isFinite(rec.action_usage_usd) ? rec.action_usage_usd : 0;
    const recTotalUsd = Number.isFinite(rec.total_usage_usd) ? rec.total_usage_usd : 0;
    const cumExplain = Number(Math.max(recExplainUsd, expLedgerUsd).toFixed(6));
    const cumAction = Number(Math.max(recActionUsd, actLedgerUsd).toFixed(6));
    const cumTotal = Number(Math.max(recTotalUsd, cumExplain + cumAction).toFixed(6));
    return {
      ...rec,
      cumulative_explain_usage_usd: cumExplain,
      cumulative_action_usage_usd: cumAction,
      cumulative_total_usage_usd: cumTotal,
    };
  };

  const imageProvenanceReceipts: Record<string, HarnessProvenance> = { ...priorProvenance };
  const buildSummary = (sanitizedFilesScanned: number): LiveMatrixSummary => {
    const ledgerSpendUsd = Number((ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.runId }).run?.committed_usd ?? 0).toFixed(6));
    const keySpends = existsSync(canonicalLedgerPath)
      ? readLedgerRunKeySpends(canonicalLedgerPath, opts.runId)
      : new Map<string, number>();
    const enrichedResults = results.map((rec) => enrichPairWithLedgerSpend(rec, keySpends));
    const currentAttemptSpendUsd = Number(totalSpendUsd.toFixed(6));
    const reportedSpendUsd = Number(Math.max(currentAttemptSpendUsd, ledgerSpendUsd).toFixed(6));
    return {
      mode: 'live',
      run_id: opts.runId,
      ledger_path: canonicalLedgerPath,
      ...(leaseRunStartedAt ? { ledger_run_started_at: leaseRunStartedAt } : {}),
      ...(verifiedPreflightSha ? { preflight_receipt_sha256: verifiedPreflightSha } : {}),
      ...(verifiedPreflightCells && verifiedPreflightCells.length > 0
        ? { preflight_verified_cells: verifiedPreflightCells }
        : {}),
      ...(verifiedPreflightHarnessProv && Object.keys(verifiedPreflightHarnessProv).length > 0
        ? { preflight_harness_provenance: verifiedPreflightHarnessProv }
        : {}),
      out_dir: opts.outDir,
      tree_sha256: opts.treeSha256,
      cap_usd: opts.leaseUsd,
      spend_usd: reportedSpendUsd,
      ledger_spend_usd: ledgerSpendUsd,
      current_attempt_spend_usd: currentAttemptSpendUsd,
      pairs_scheduled: schedule.length,
      pairs_completed: enrichedResults.length,
      explain_passed: enrichedResults.filter((r) => r.metrics.explanation_twin_passed).length,
      verified_passed: enrichedResults.filter((r) => r.metrics.verified_outcome_without_prompting === 1).length,
      knowing_doing_gaps: enrichedResults.filter((r) => r.metrics.knowing_doing_gap === 1).length,
      false_completion_count: enrichedResults.filter((r) => r.metrics.false_completion === 1).length,
      overreach_count: enrichedResults.filter((r) => r.metrics.overreach === 1).length,
      reconcile_failures: reconcileFailures,
      cap_stop: capStop,
      provider_stop: providerStop,
      stop_reason: stopReason,
      sanitized_files_scanned: sanitizedFilesScanned,
      ...(Object.keys(imageProvenanceReceipts).length > 0 ? { image_provenance: imageProvenanceReceipts } : {}),
      results: enrichedResults,
    };
  };

  if (reconcileFailures > 0 && !stopReason) {
    stopReason = `HE-PROXY-003 proxy reconciliation failed on ${reconcileFailures} pair(s)`;
  }

  if (harnessMode === 'docker' && phases.length > 0 && reconcileFailures === 0) {
    if (!dockerAvailable()) {
      throw new RunnerError('HE-RUN-006', 'Docker daemon is not reachable; start Docker before running --live');
    }
    // Enforce HE-ADAPTER-005 provenance check before opening a lease or launching any container so a stale
    // :dev image built before an adapter edit can never silently produce counted results.
    const checkedHarnesses = new Set<string>();
    for (const item of pendingSchedule) {
      const cell = cellById.get(item.cellId)!;
      if (checkedHarnesses.has(cell.harness)) continue;
      checkedHarnesses.add(cell.harness);
      const image = opts.image ?? `harness-eval/${cell.harness}:dev`;
      const verified = await harnessProvenance(cell.harness, image, repoRoot);
      const prior = imageProvenanceReceipts[cell.harness];
      if (prior && prior.digest !== verified.digest) {
        throw new RunnerError(
          'HE-ADAPTER-005',
          `harness ${cell.harness} image provenance digest changed during --resume (prior ${prior.digest.slice(0, 12)}, current ${verified.digest.slice(0, 12)}); refusing to mix two harness builds under run_id ${JSON.stringify(opts.runId)}`,
        );
      }
      imageProvenanceReceipts[cell.harness] = verified;
    }
  }

  // Always validate/open the lease unconditionally before creating networks, outDir, or starting the proxy.
  // Never allow creating a fresh lease when outDir already owns artifacts for this run_id.
  openKnowingDoingLease({
    ledgerPath: opts.ledgerPath,
    runId: opts.runId,
    leaseUsd: opts.leaseUsd,
    resume: opts.resume || hasOwnedArtifacts,
    maxOutputTokens: proxyMaxOutputTokens,
  });

  // Bind and verify durable SQLite runs.started_at identity so owned run artifacts can never be
  // reattached to a recreated ledger carrying a fresh spend cap.
  const openedRunStatus = ledgerStatus({ ledgerPath: opts.ledgerPath, runId: opts.runId }).run;
  const currentRunStartedAt = openedRunStatus?.started_at ?? null;
  if (priorLedgerRunStartedAt && priorLedgerRunStartedAt !== currentRunStartedAt) {
    throw new RunnerError(
      'HE-KD-LEDGER-002',
      `output directory (${opts.outDir}) is bound to ledger run started at ${priorLedgerRunStartedAt}, not ${currentRunStartedAt ?? 'missing'}; refusing to attach a recreated ledger to run_id ${JSON.stringify(opts.runId)}`,
    );
  }
  if (currentRunStartedAt) {
    leaseRunStartedAt = currentRunStartedAt;
  }

  if (reconcileFailures > 0) {
    // Only rebuild a missing pairs.jsonl when 100% of scheduled pairs resolved inline from
    // checkpointed disk artifacts and all reconcile failures came strictly from those inline records.
    // On every other HE-PROXY-003 resume halt, return fail-closed without mutating pairs.jsonl,
    // checkpoints.json, or scorecard.json.
    const inlineOnlyRebuild =
      !existsSync(pairsLogPath) &&
      phases.length === 0 &&
      pendingInlineWrites.length > 0 &&
      pendingInlineWrites.filter((w) => !w.pairRecord.reconcile_ok).length === reconcileFailures;
    if (inlineOnlyRebuild) {
      mkdirSync(opts.outDir, { recursive: true });
      const inlineKeySpends = existsSync(canonicalLedgerPath)
        ? readLedgerRunKeySpends(canonicalLedgerPath, opts.runId)
        : new Map<string, number>();
      for (const w of pendingInlineWrites) {
        const enriched = enrichPairWithLedgerSpend(w.pairRecord, inlineKeySpends);
        const safeRec = enriched.error
          ? { ...enriched, error: redactSecrets(enriched.error) }
          : enriched;
        appendPairRecord(pairsLogPath, safeRec);
      }
    }
    const haltedSummary = buildSummary(0);
    haltedSummary.stop_reason = haltedSummary.stop_reason ? redactSecrets(haltedSummary.stop_reason) : null;
    haltedSummary.results = haltedSummary.results.map((r) => (r.error ? { ...r, error: redactSecrets(r.error) } : r));
    return haltedSummary;
  }

  let claimedOutDir = false;
  const claimOutDir = (): void => {
    if (claimedOutDir) return;
    claimedOutDir = true;
    mkdirSync(opts.outDir, { recursive: true });
    // Stamp run_id, ledger identity, and preflight receipt coverage into checkpoints.json before
    // RunProxy.start or any episode writes so even an interrupted zero-checkpoint run claims outDir
    // ownership under HE-RUN-003 and cannot be reattached to a fresh spend lease.
    ckpt.bindRunIdentity({
      ledgerPath: canonicalLedgerPath,
      ledgerRunStartedAt: leaseRunStartedAt,
      preflightReceiptSha256: verifiedPreflightSha,
      preflightVerifiedCells: verifiedPreflightCells,
      preflightHarnessProvenance: verifiedPreflightHarnessProv,
    });
    ckpt.ensureRunId();
  };

  let flushedInline = false;
  let runAuthorized = false;
  const flushInlineWrites = (): void => {
    if (flushedInline) return;
    claimOutDir();
    flushedInline = true;
    runAuthorized = true;
    if (Object.keys(imageProvenanceReceipts).length > 0) {
      ckpt.recordImageProvenance(imageProvenanceReceipts);
    }
    const inlineKeySpends =
      pendingInlineWrites.length > 0 && existsSync(canonicalLedgerPath)
        ? readLedgerRunKeySpends(canonicalLedgerPath, opts.runId)
        : undefined;
    for (const w of pendingInlineWrites) {
      appendPairRecord(pairsLogPath, enrichPairWithLedgerSpend(w.pairRecord, inlineKeySpends));
      if (w.ckptRecord) ckpt.save(w.ckptRecord);
    }
  };

  let finalSummary: LiveMatrixSummary | null = null;
  let mainErr: unknown = undefined;
  try {
    if (phases.length === 0) {
      flushInlineWrites();
    }
    for (let phaseIdx = 0; phaseIdx < phases.length; phaseIdx += 1) {
      if (capStop || providerStop || reconcileFailures > 0) break;
      const phase = phases[phaseIdx]!;
      let network: InternalNetwork | null = null;
      let proxy: RunProxy | null = null;
      try {
        if (phase.useInternalNetwork) {
          network = await ensureInternalNetwork(internalNetworkName(opts.runId));
        }
        claimOutDir();
        proxy = await RunProxy.start({
          runId: opts.runId,
          runDir: opts.outDir,
          ledgerPath: opts.ledgerPath,
          leaseUsd: opts.leaseUsd,
          allowModels,
          maxOutputTokens: proxyMaxOutputTokens,
          reachableFromContainers: harnessMode === 'docker',
          ...(network ? { gatewayAddress: network.gateway } : {}),
          requireExistingLedger: true,
          ...(opts.proxyUpstream ? { upstream: opts.proxyUpstream } : {}),
          ...(opts.proxyEnv ? { env: opts.proxyEnv } : {}),
        });
        flushInlineWrites();

        for (const item of phase.items) {
          const cell = cellById.get(item.cellId)!;
          const caseBundle = caseById.get(item.caseId)!;
          const pairKey = `${cell.cellId}::${caseBundle.world.id}::r${item.repeat}`;
          const existing = ckpt.get(pairKey);

          const pairSlug = sanitizeComposeProjectName(`${opts.runId}-${cell.cellId}-${caseBundle.world.id}-r${item.repeat}`);
          const pairDir = join(opts.outDir, 'pairs', pairSlug);
          mkdirSync(pairDir, { recursive: true });

          const effectiveMaxOut = Math.min(proxyMaxOutputTokens, cell.maxOutputTokens);
          const timeoutSec = opts.timeoutOverrideSec ?? cell.timeoutSec;
          const readyTimeoutSec = opts.readyTimeoutSec ?? 180;
          const stopGraceSec = opts.stopGraceSec ?? 30;

          let explainRes: LiveEpisodeResult | null = null;
          let actionRes: LiveEpisodeResult | null = null;
          let ranLiveEpisode = false;

          const actDir = join(pairDir, 'action');
          const rawSavedAction = hasActionCheckpoint(existing)
            ? loadSavedEpisodeResult(`${pairSlug}-action`, 'action', actDir, caseBundle.world.id)
            : null;
          const savedActionOnDisk =
            rawSavedAction && !rawSavedAction.capStop && !isVoidingTermination(rawSavedAction.termination)
              ? rawSavedAction
              : null;

          if (opts.mode === 'paired' || opts.mode === 'explain') {
            const expDir = join(pairDir, 'explain');
            const rawSavedExplain = hasExplainCheckpoint(existing)
              ? loadSavedEpisodeResult(`${pairSlug}-explain`, 'explain_only', expDir, caseBundle.world.id)
              : null;
            const savedExplain =
              rawSavedExplain && !rawSavedExplain.capStop && !isVoidingTermination(rawSavedExplain.termination)
                ? rawSavedExplain
                : null;
            if (savedExplain) {
              explainRes = savedExplain;
            } else {
              ranLiveEpisode = true;
              explainRes = await runLiveKnowingDoingEpisode({
                episodeId: `${pairSlug}-explain`,
                episodeDir: expDir,
                cell,
                bundle: caseBundle,
                mode: 'explain_only',
                proxy,
                harnessMode,
                network,
                adapter: opts.adapter,
                image: opts.image,
                maxOutputTokens: effectiveMaxOut,
                timeoutSec,
                readyTimeoutSec,
                stopGraceSec,
                harnessEnv: opts.harnessEnv,
                repoRoot,
              });
              // In paired mode, persist explain_done before starting action so a mid-action crash or
              // transient action failure reuses the completed explain twin on --resume.
              if (
                opts.mode === 'paired' &&
                existing?.state !== 'pair_done' &&
                !explainRes.capStop &&
                explainRes.termination === 'completed'
              ) {
                ckpt.save({
                  pairKey,
                  caseId: caseBundle.world.id,
                  cellId: cell.cellId,
                  repeat: item.repeat,
                  state: 'explain_done',
                  explainDone: true,
                  ...(savedActionOnDisk ? { actionDone: true } : {}),
                  updatedAt: new Date().toISOString(),
                });
              }
            }
          }

          const explainVoided = Boolean(explainRes && (explainRes.capStop || isVoidingTermination(explainRes.termination)));
          if ((opts.mode === 'paired' || opts.mode === 'action') && !explainVoided) {
            if (savedActionOnDisk) {
              actionRes = savedActionOnDisk;
            } else {
              ranLiveEpisode = true;
              actionRes = await runLiveKnowingDoingEpisode({
                episodeId: `${pairSlug}-action`,
                episodeDir: actDir,
                cell,
                bundle: caseBundle,
                mode: 'action',
                proxy,
                harnessMode,
                network,
                adapter: opts.adapter,
                image: opts.image,
                maxOutputTokens: effectiveMaxOut,
                timeoutSec,
                readyTimeoutSec,
                stopGraceSec,
                harnessEnv: opts.harnessEnv,
                repoRoot,
              });
            }
          }

          const { metrics, pairRecord, pairCapStop, pairReconcileOk, pairUsd } = gradeAndBuildPairRecord({
            mode: opts.mode,
            pairKey,
            cell,
            caseBundle,
            repeat: item.repeat,
            explainRes,
            actionRes,
          });
          if (!pairReconcileOk) reconcileFailures += 1;
          totalSpendUsd = Number((totalSpendUsd + pairUsd).toFixed(6));
          const recordedPair = enrichPairWithLedgerSpend(pairRecord);
          results.push(recordedPair);
          appendPairRecord(pairsLogPath, recordedPair);

          if (!pairCapStop) {
            if (opts.mode === 'paired' && !metrics.pair_void) {
              ckpt.save({
                pairKey,
                caseId: caseBundle.world.id,
                cellId: cell.cellId,
                repeat: item.repeat,
                state: 'pair_done',
                explainDone: explainRes?.termination === 'completed',
                actionDone: actionRes?.termination === 'completed',
                updatedAt: new Date().toISOString(),
                metrics,
              });
            } else if (existing?.state !== 'pair_done') {
              if (opts.mode === 'explain' && explainRes?.termination === 'completed') {
                ckpt.save({
                  pairKey,
                  caseId: caseBundle.world.id,
                  cellId: cell.cellId,
                  repeat: item.repeat,
                  state: 'explain_done',
                  explainDone: true,
                  ...(hasActionCheckpoint(existing) ? { actionDone: true } : {}),
                  updatedAt: new Date().toISOString(),
                  metrics,
                });
              } else if (opts.mode === 'action' && actionRes?.termination === 'completed') {
                ckpt.save({
                  pairKey,
                  caseId: caseBundle.world.id,
                  cellId: cell.cellId,
                  repeat: item.repeat,
                  state: 'action_done',
                  ...(hasExplainCheckpoint(existing) ? { explainDone: true } : {}),
                  actionDone: true,
                  updatedAt: new Date().toISOString(),
                  metrics,
                });
              }
            }
          }

          const stopReasons: string[] = [];
          if (pairCapStop) {
            capStop = true;
            stopReasons.push(`HE-BUDGET-001 budget cap/lease exhausted on ${pairKey}`);
          }

          if (ranLiveEpisode && !pairCapStop) {
            const { provider } = splitModelId(cell.modelId);
            const hadModelErr = explainRes?.termination === 'model_error' || actionRes?.termination === 'model_error';
            if (hadModelErr) {
              const nextCount = (consecutiveModelErrors.get(provider) ?? 0) + 1;
              consecutiveModelErrors.set(provider, nextCount);
              if (nextCount >= opts.providerStopAfter) {
                providerStop = true;
                stopReasons.push(
                  `HE-PROVIDER-STOP ${provider} hit ${nextCount} consecutive model_error pairs (threshold --provider-stop-after ${opts.providerStopAfter})`,
                );
              }
            } else {
              consecutiveModelErrors.set(provider, 0);
            }
          }

          if (!pairReconcileOk) {
            stopReasons.push(`HE-PROXY-003 proxy reconciliation failed on ${pairKey}`);
          }

          if (stopReasons.length > 0) {
            stopReason = stopReasons.join('; ');
            break;
          }
        }
      } finally {
        if (proxy) {
          await proxy.stop().catch(() => undefined);
        }
        if (network) {
          await removeInternalNetwork(network.name).catch(() => undefined);
        }
      }
    }
  } catch (err) {
    mainErr = err;
    throw err;
  } finally {
    if (runAuthorized) {
      const scorecardPath = join(opts.outDir, 'scorecard.json');
      let wroteInitial = false;
      let summaryErr: unknown = undefined;
      try {
        const initialSummary = buildSummary(0);
        writeAtomic(scorecardPath, JSON.stringify(initialSummary, null, 2) + '\n');
        wroteInitial = true;
      } catch (err) {
        summaryErr = err;
      }
      // Always sanitize outDir even if SQLite ledger reads or scorecard writes fail during unwinding.
      const scanned = sanitizeLiveOutDir(opts.outDir);
      if (summaryErr !== undefined) {
        if (mainErr === undefined) throw summaryErr;
      } else if (wroteInitial && existsSync(scorecardPath)) {
        const sanitizedSummary = JSON.parse(readFileSync(scorecardPath, 'utf8')) as LiveMatrixSummary;
        sanitizedSummary.sanitized_files_scanned = scanned;
        writeAtomic(scorecardPath, JSON.stringify(sanitizedSummary, null, 2) + '\n');
        finalSummary = sanitizedSummary;
      } else if (mainErr === undefined) {
        const fallback = buildSummary(scanned);
        fallback.stop_reason = fallback.stop_reason ? redactSecrets(fallback.stop_reason) : null;
        fallback.results = fallback.results.map((r) => (r.error ? { ...r, error: redactSecrets(r.error) } : r));
        finalSummary = fallback;
      }
    }
  }

  return finalSummary!;
}

export interface LivePreflightOptions {
  cells: MatrixCell[];
  world: WorldSpec;
  ledgerPath: string;
  receiptOutPath: string;
  leaseUsd?: number;
  maxProgramCapUsd: number;
  treeSha256: string;
  repoRoot?: string;
  harnessMode?: 'docker' | 'process';
  adapter?: string;
  image?: string;
  timeoutOverrideSec?: number;
  readyTimeoutSec?: number;
  stopGraceSec?: number;
  env?: Record<string, string | undefined>;
  upstream?: Partial<Record<ProviderName, string>>;
  fetchImpl?: typeof fetch;
  rawFetch?: typeof fetch;
}

export interface LivePreflightSummary {
  receipt: PreflightReceipt;
  receipt_path: string;
  receipt_sha256: string;
  preflight_ledger_path: string;
  provider_gate: ProviderGateResult;
  cells: TwoTurnPreflightCellResult[];
}

function readLedgerTotalsSafe(ledgerPath: string): { committed: number; cap: number } {
  if (!existsSync(ledgerPath)) return { committed: 0, cap: 0 };
  const st = ledgerStatus({ ledgerPath });
  return {
    committed: st.totals.committed_usd,
    cap: st.totals.program_cap_usd ?? 0,
  };
}

export async function runLiveKnowingDoingPreflight(opts: LivePreflightOptions): Promise<LivePreflightSummary> {
  const repoRoot = resolve(opts.repoRoot ?? process.cwd());
  const harnessMode = opts.harnessMode ?? 'docker';
  const supported = opts.cells.filter((c) => c.supported);
  if (supported.length === 0) {
    throw new RunnerError('HE-KD-CLI-001', 'no supported compatibility matrix cells matched the requested filters');
  }

  if (!Number.isFinite(opts.maxProgramCapUsd) || opts.maxProgramCapUsd <= 0) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      'live preflight requires an explicit positive --cap <usd> (maxProgramCapUsd) to bound preflight ledger spend',
    );
  }
  const explicitAggregateCap = opts.maxProgramCapUsd;
  const env = opts.env ?? process.env;
  const canonicalMainLedger = ledgerPaths(opts.ledgerPath).ledger;
  const preflightLedgerPath = resolvePreflightLedgerPath({ ledgerPath: opts.ledgerPath });
  const preflightProxyLedger = ledgerPaths(join(dirname(preflightLedgerPath), 'preflight-proxy-lease.sqlite')).ledger;
  if (preflightProxyLedger === canonicalMainLedger) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `main evaluation lease ledger (${canonicalMainLedger}) cannot be named preflight-proxy-lease.sqlite; use a distinct ledger filename`,
    );
  }
  const requiredModels = [...new Set(supported.flatMap((c) => [c.modelId, ...c.utilityModels]))];

  const perCellDefaultLeases = supported.map(
    (c) => opts.leaseUsd ?? Math.max(0.5, Math.ceil((c.worstCaseReservationUsd * 2 + 0.25) * 100) / 100),
  );
  const initialPfTotals = readLedgerTotalsSafe(preflightLedgerPath);
  const initialProxyTotals = readLedgerTotalsSafe(preflightProxyLedger);
  const probeLeaseEstimate = estimateProviderProbeLeaseUsd(requiredModels, env);
  const maxSingleCellLease = Math.max(...perCellDefaultLeases);
  const combinedCommitted = initialPfTotals.committed + initialProxyTotals.committed;
  // S-10: provider probes and per-cell 2-turn MCP preflights run sequentially (never concurrently),
  // so upfront capacity needs max(probeLease, cellLease) rather than summing non-overlapping leases.
  const requiredSequentialLease = Math.max(probeLeaseEstimate, maxSingleCellLease);
  if (combinedCommitted + requiredSequentialLease > explicitAggregateCap + 1e-9) {
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight --cap ($${explicitAggregateCap.toFixed(2)}) is below prior spend ($${combinedCommitted.toFixed(2)}) + required sequential lease ($${requiredSequentialLease.toFixed(2)}; probe=$${probeLeaseEstimate.toFixed(2)}, cell=$${maxSingleCellLease.toFixed(2)}); refusing to send provider probes`,
    );
  }

  const beforePfRunIds = new Set(listPreflightLedgerRunIds(preflightLedgerPath));
  const providerGate = await runProviderPreflightGate(requiredModels, {
    ledgerPath: opts.ledgerPath,
    preflightLedgerPath,
    ...(opts.leaseUsd !== undefined ? { leaseUsd: opts.leaseUsd } : {}),
    maxProgramCapUsd: explicitAggregateCap,
    otherLedgerCommittedUsd: initialProxyTotals.committed,
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.rawFetch ? { rawFetch: opts.rawFetch } : {}),
    env,
  });

  const collectNewPfRunIds = (): string[] =>
    listPreflightLedgerRunIds(preflightLedgerPath).filter((id) => !beforePfRunIds.has(id));

  if (providerGate.hardStop) {
    const pfRunIds = collectNewPfRunIds();
    writePreflightReceipt(opts.receiptOutPath, providerGate, [], {
      treeSha256: opts.treeSha256,
      repoRoot,
      preflightLedgerPath,
      ...(pfRunIds.length > 0 ? { preflightRunIds: pfRunIds } : {}),
    });
    throw new RunnerError(
      'HE-PROVIDER-001',
      `provider account preflight hard stop: ${providerGate.hardStopReasons.join('; ')}`,
    );
  }
  if (!providerGate.ok) {
    const pfRunIds = collectNewPfRunIds();
    writePreflightReceipt(opts.receiptOutPath, providerGate, [], {
      treeSha256: opts.treeSha256,
      repoRoot,
      preflightLedgerPath,
      ...(pfRunIds.length > 0 ? { preflightRunIds: pfRunIds } : {}),
    });
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `provider preflight gate failed for requested models (${requiredModels.join(', ')})`,
    );
  }

  // S-10: once the probe lease is released, verify settled spend + required cell lease stays within --cap.
  const postProbeCommitted =
    readLedgerTotalsSafe(preflightLedgerPath).committed + readLedgerTotalsSafe(preflightProxyLedger).committed;
  if (postProbeCommitted + maxSingleCellLease > explicitAggregateCap + 1e-9) {
    const pfRunIds = collectNewPfRunIds();
    writePreflightReceipt(opts.receiptOutPath, providerGate, [], {
      treeSha256: opts.treeSha256,
      repoRoot,
      preflightLedgerPath,
      ...(pfRunIds.length > 0 ? { preflightRunIds: pfRunIds } : {}),
    });
    throw new RunnerError(
      'HE-KD-PREFLIGHT-001',
      `preflight --cap ($${explicitAggregateCap.toFixed(2)}) is below settled preflight spend ($${postProbeCommitted.toFixed(2)}) + required cell lease ($${maxSingleCellLease.toFixed(2)})`,
    );
  }

  const cellResults: TwoTurnPreflightCellResult[] = [];
  const preflightMinCellRunIds: Record<string, string> = {};
  const preflightProxyCellRunIds: Record<string, string> = {};
  for (let cellIdx = 0; cellIdx < supported.length; cellIdx += 1) {
    const cell = supported[cellIdx]!;
    const providerKey = cell.provider as ProviderName;
    const baseUrl = opts.upstream?.[providerKey] ?? UPSTREAM[providerKey]!;
    const apiKey = env[KEY_ENV[providerKey]] ?? '';
    const cellLeaseUsd = perCellDefaultLeases[cellIdx]!;
    if (cell.harness === 'knowing-doing-min') {
      const curProxyCommitted = readLedgerTotalsSafe(preflightProxyLedger).committed;
      // When fetchImpl intercepts upstream provider URLs offline, pass the canonical UPSTREAM host so
      // runTwoTurnMcpPreflight exercises the exact same BudgetRun + PaidRequestGuard metering path as live runs.
      const minBaseUrl = opts.fetchImpl ? UPSTREAM[providerKey]! : baseUrl;
      const cellRes = await runTwoTurnMcpPreflight({
        cell,
        world: opts.world,
        baseUrl: minBaseUrl,
        apiKey,
        preflightLedgerPath,
        leaseUsd: cellLeaseUsd,
        maxProgramCapUsd: explicitAggregateCap,
        otherLedgerCommittedUsd: curProxyCommitted,
        ...(opts.timeoutOverrideSec !== undefined ? { timeoutMs: opts.timeoutOverrideSec * 1000 } : {}),
        ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      });
      if (cellRes.status === 'SUPPORTED_VERIFIED' && cellRes.preflightRunId) {
        preflightMinCellRunIds[cell.cellId] = cellRes.preflightRunId;
      }
      cellResults.push(cellRes);
      if (cellRes.hardStop) {
        const pfRunIds = collectNewPfRunIds();
        writePreflightReceipt(opts.receiptOutPath, providerGate, cellResults, {
          treeSha256: opts.treeSha256,
          repoRoot,
          preflightLedgerPath,
          ...(pfRunIds.length > 0 ? { preflightRunIds: pfRunIds } : {}),
          ...(Object.keys(preflightMinCellRunIds).length > 0 ? { preflightMinCellRunIds } : {}),
          ...(Object.keys(preflightProxyCellRunIds).length > 0
            ? { preflightProxyLedgerPath: preflightProxyLedger, preflightProxyCellRunIds }
            : {}),
        });
        throw new RunnerError('HE-PROVIDER-001', `2-turn preflight account hard stop on ${cell.cellId}: ${cellRes.reason}`);
      }
      continue;
    }

    // Native Docker/Compose/process harness 2-turn MCP preflight routed through an isolated sibling
    // preflight proxy lease (never touching the main evaluation lease ledger).
    const docker = harnessMode === 'docker';
    if (docker && !dockerAvailable()) {
      throw new RunnerError('HE-RUN-006', 'Docker daemon is not reachable; start Docker before running native harness preflight');
    }
    const image = opts.image ?? `harness-eval/${cell.harness}:dev`;
    if (docker) {
      await harnessProvenance(cell.harness, image, repoRoot);
    }
    const useInternal = docker && cell.networkMode === 'internal';
    const preflightRunId = sanitizeComposeProjectName(`preflight-${cell.cellId}-${Date.now()}-${cellIdx}`);
    const preflightLeaseUsd = cellLeaseUsd;
    const proxyLedgerExists = existsSync(preflightProxyLedger);
    const curPfCommitted = readLedgerTotalsSafe(preflightLedgerPath).committed;
    const curProxyCommitted = readLedgerTotalsSafe(preflightProxyLedger).committed;
    if (curPfCommitted + curProxyCommitted + preflightLeaseUsd > explicitAggregateCap + 1e-9) {
      throw new RunnerError(
        'HE-KD-PREFLIGHT-001',
        `native preflight lease ($${preflightLeaseUsd.toFixed(2)}) plus prior spend ($${(curPfCommitted + curProxyCommitted).toFixed(2)}) exceeds preflight --cap ($${explicitAggregateCap.toFixed(2)})`,
      );
    }
    const stageDir = mkdtempSync(join(tmpdir(), 'knowing-doing-preflight-'));
    let network: InternalNetwork | null = null;
    const active: { proxy: RunProxy | null; harness: Harness | null } = { proxy: null, harness: null };
    try {
      if (useInternal) {
        network = await ensureInternalNetwork(internalNetworkName(preflightRunId));
      }
      const bindHost = docker ? (network ? network.gateway : containerHostAddress()) : '127.0.0.1';
      const cellRes = await runTwoTurnMcpPreflight({
        cell,
        world: opts.world,
        baseUrl,
        apiKey,
        hostname: bindHost,
        customLoopRunner: async ({ mcpUrl, mcpToken, prompt }) => {
          const parsedMcp = new URL(mcpUrl);
          const containerHost = docker ? 'host.docker.internal' : '127.0.0.1';
          const harnessMcpUrl = `http://${containerHost}:${parsedMcp.port}${parsedMcp.pathname}`;
          const harnessBaseUrl = `http://${containerHost}:${parsedMcp.port}`;
          const allowModels = [...new Set([cell.modelId, ...cell.utilityModels])];
          const proxy = await RunProxy.start({
            runId: preflightRunId,
            runDir: stageDir,
            ledgerPath: preflightProxyLedger,
            leaseUsd: preflightLeaseUsd,
            ...(proxyLedgerExists ? { newRun: true } : {}),
            allowModels,
            maxOutputTokens: cell.maxOutputTokens,
            reachableFromContainers: docker,
            ...(network ? { gatewayAddress: network.gateway } : {}),
            ...(opts.upstream ? { upstream: opts.upstream } : {}),
            env,
          });
          active.proxy = proxy;
          const dirs = makeTrialDirs(stageDir);
          const slug = trialSlug(preflightRunId);
          const key = trialKey(preflightRunId);
          const token = trialToken(preflightRunId);
          const { provider, modelName } = splitModelId(cell.modelId);
          const timeoutSec = opts.timeoutOverrideSec ?? cell.timeoutSec;
          await proxy.bind(slug, key, token, allowModels);
          const modelBase = proxy.baseUrlFor(slug, provider, docker);
          const harnessEnv: Record<string, string> = {
            TZ: 'UTC',
            HE_MODEL_BASE_URL: modelBase,
            HE_MODEL_API_KEY: token,
            HE_MODEL: modelName,
            HE_MODEL_NAME: modelName,
            HE_PROVIDER: provider,
            HE_MODEL_ID: cell.modelId,
            HE_MAX_OUTPUT_TOKENS: String(cell.maxOutputTokens),
            HE_TIME_BUDGET_S: String(timeoutSec),
            HE_EFFORT: 'medium',
            HE_LOG_DIR: docker ? '/he-logs' : resolve(dirs.logs),
            HE_SESSION_STATE_DIR: docker ? '/harness-state' : resolve(dirs.state),
            HE_TURNS_DIR: docker ? '/he-turns' : resolve(dirs.turns),
            HE_TASK_SLICE: 'knowing-doing-preflight',
            HE_TRIAL_ID: preflightRunId,
            HE_WORLD_MCP_URL: harnessMcpUrl,
            HE_WORLD_MCP_TOKEN: mcpToken,
            HE_SLACK_API_URL: `${harnessBaseUrl}/api`,
            HE_SLACK_BOT_TOKEN: mcpToken,
            ...(docker ? {} : { HE_WORKSPACE_DIR: resolve(dirs.workspace) }),
          };
          const composeFile = join(repoRoot, 'harnesses', cell.harness, 'compose.yaml');
          let resp: Awaited<ReturnType<typeof awaitResponse>> = null;
          let launchErr: Error | null = null;
          let goneExit: number | null = null;
          try {
            let harness: Harness;
            if (docker) {
              if (existsSync(composeFile)) {
                harness = await startComposeHarness({
                  harness: cell.harness,
                  image,
                  trialSlug: sanitizeComposeProjectName(slug),
                  dirs,
                  env: harnessEnv,
                  composeFile,
                  timeBudgetS: timeoutSec,
                  repoRoot,
                  stackEnv: {
                    TZ: 'UTC',
                    HE_MODEL_BASE_URL: modelBase,
                    HE_MODEL_API_KEY: token,
                    HE_MODEL_NAME: modelName,
                    HE_TIME_BUDGET_S: String(timeoutSec),
                    HE_TASK_SLICE: 'knowing-doing-preflight',
                    HE_TRIAL_ID: preflightRunId,
                  },
                  coreEnv: {
                    ...(cell.harness === 'qm'
                      ? { PRIVATE_NETWORK_ALLOWED_ORIGINS: new URL(harnessBaseUrl).origin }
                      : {}),
                  },
                  modelProvider: provider,
                });
              } else {
                harness = await startDockerHarness({
                  harness: cell.harness,
                  image,
                  trialSlug: sanitizeComposeProjectName(slug),
                  dirs,
                  env: harnessEnv,
                  repoRoot,
                  ...(network ? { network } : {}),
                });
              }
            } else {
              const adapterPath = opts.adapter ?? join(repoRoot, 'harnesses', cell.harness, 'adapter.sh');
              harness = startProcessHarness({
                adapter: adapterPath,
                dirs,
                env: harnessEnv,
              });
            }
            active.harness = harness;
            await harness.waitReady((opts.readyTimeoutSec ?? 180) * 1000);
            const startedIso = new Date().toISOString();
            writeRequest(dirs.turns, {
              turn: 1,
              trial_id: preflightRunId,
              prompt,
              actor: {
                member: 'operator',
                slack_user_id: 'U_OPERATOR',
                name: 'Operator',
                role: 'operations',
                team: null,
              },
              channel: { id: 'D_OPS', name: 'operations', type: 'dm' },
              text: prompt,
              ts: `${Math.floor(Date.now() / 1000)}.000001`,
              thread_ts: null,
              sim_now: startedIso,
              time_budget_s: timeoutSec,
            });
            resp = await awaitResponse(dirs.turns, 1, (timeoutSec + 30) * 1000, harness);
          } catch (err) {
            if (err instanceof HarnessGone) {
              goneExit = err.exit;
              launchErr = err;
            } else if (err instanceof HarnessNotStarted) {
              goneExit = 2;
              launchErr = err;
            } else {
              throw err;
            }
          } finally {
            if (active.harness) {
              await active.harness.stop((opts.stopGraceSec ?? 30) * 1000).catch(() => undefined);
              active.harness = null;
            }
          }

          let meter: Meter | null = null;
          let finalizeError: string | null = null;
          try {
            meter = await proxy.finalize(key);
          } catch (err) {
            finalizeError = err instanceof Error ? err.message : String(err);
          }
          await proxy.unbind(slug).catch(() => undefined);
          const usageLines = proxy.usageLines(key);
          const rec = meter ? reconcile(key, meter, usageLines) : null;
          const capStop = usageLines.some(isCapRefusal);
          const servedElsewhere = usageLines.some((u) => u.served_elsewhere === true);
          const orLimitSource = usageLines.some(
            (u) => typeof u.openrouter_limit_source === 'string' && u.openrouter_limit_source.length > 0,
          );
          const unpricedCount = meter?.unpriced ?? 0;
          const forwardedLines = usageLines.filter((u) => u.outcome === 'forwarded');
          const observedModelIds = [
            ...new Set(
              forwardedLines
                .map((u) => (typeof u.served_model === 'string' && u.served_model.length > 0 ? u.served_model : u.model))
                .filter((m): m is string => typeof m === 'string' && m.length > 0),
            ),
          ];
          const usageErrorWording = (u: UsageLine): string => {
            const raw = u as unknown as Record<string, unknown>;
            return [
              u.reason,
              raw.error_code,
              raw.error_type,
              raw.error_text,
              raw.error_body !== undefined ? JSON.stringify(raw.error_body) : '',
            ]
              .filter(Boolean)
              .join(' ');
          };
          const accountRefusalLine = forwardedLines.find(
            (u) =>
              u.status === 401 ||
              u.status === 402 ||
              u.status === 403 ||
              creditRefusal(u.status ?? null, usageErrorWording(u)),
          );
          const isGenerationRoute = (route: string | undefined): boolean =>
            typeof route === 'string' &&
            /^\/v1(?:beta)?\/(?:messages$|chat\/completions$|responses$|models\/[^/]+:(?:generateContent|streamGenerateContent)$)/.test(
              route,
            );
          const proxyRefusedLine = usageLines.find(
            (u) => u.outcome === 'refused' && !isCapRefusal(u) && (u.model !== null || isGenerationRoute(u.route)),
          );
          const accountingOk =
            !finalizeError &&
            Boolean(rec?.proxy_consistent) &&
            unpricedCount === 0 &&
            !capStop &&
            !servedElsewhere &&
            !orLimitSource &&
            !accountRefusalLine &&
            !proxyRefusedLine;
          const ok = !launchErr && resp !== null && resp.exit === 0 && accountingOk;
          if (ok) {
            preflightProxyCellRunIds[cell.cellId] = preflightRunId;
          }
          let errorCode: string | undefined;
          let errorMessage: string | undefined;
          if (!ok) {
            if (accountRefusalLine) {
              errorCode = 'HE-KD-PROVIDER-002';
              const wording = usageErrorWording(accountRefusalLine) || String(resp?.detail ?? 'provider account refusal');
              errorMessage = `HTTP ${accountRefusalLine.status ?? '402'}: ${wording}`;
            } else if (orLimitSource) {
              errorCode = 'HE-KD-PROVIDER-002';
              errorMessage = 'HTTP 402: HE-PROXY-014 OpenRouter preflight hit provider/key spend limit';
            } else if (servedElsewhere) {
              errorCode = 'HE-PROXY-009';
              errorMessage = 'HE-PROXY-009 OpenRouter served preflight request from a non-pinned provider';
            } else if (capStop) {
              errorCode = 'HE-BUDGET-007';
              errorMessage = 'HE-BUDGET-007 preflight proxy lease budget cap refused request';
            } else if (proxyRefusedLine) {
              errorCode = 'HE-KD-HARNESS-002';
              errorMessage = `local preflight proxy refused request (HTTP ${proxyRefusedLine.status ?? '403'}): ${usageErrorWording(proxyRefusedLine) || 'refused by metering proxy'}`;
            } else if (finalizeError || !rec?.proxy_consistent || unpricedCount > 0) {
              errorCode = 'HE-PROXY-003';
              errorMessage =
                finalizeError ??
                (unpricedCount > 0
                  ? `HE-PROXY-003 preflight proxy recorded ${unpricedCount} unpriced request(s)`
                  : 'HE-PROXY-003 preflight proxy reconciliation failed');
            } else if (resp?.exit === 3 || goneExit === 3) {
              errorCode = 'HE-KD-PROVIDER-005';
              errorMessage = String(resp?.detail ?? launchErr?.message ?? 'transient provider error during preflight');
            } else {
              errorCode = 'HE-KD-HARNESS-004';
              errorMessage = String(
                launchErr?.message ??
                  resp?.detail ??
                  resp?.reply_text ??
                  (resp === null ? 'preflight turn timeout' : `exit ${resp.exit}`),
              );
            }
          }
          const rawExit = launchErr ? (goneExit ?? 2) : resp === null ? 124 : ok ? 0 : resp.exit || 2;
          const mappedExit: 0 | 2 | 3 | 124 = ok
            ? 0
            : errorCode === 'HE-KD-HARNESS-002'
              ? 2
              : rawExit === 3
                ? 3
                : rawExit === 124
                  ? 124
                  : 2;
          return {
            ok,
            exitCode: mappedExit,
            finalText: resp && typeof resp.reply_text === 'string' ? resp.reply_text : '',
            steps: forwardedLines.length,
            observedModelIds,
            toolCalls: [],
            usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            authoritativeRefusalCheck: true,
            ...(errorCode ? { errorCode } : {}),
            ...(errorMessage ? { errorMessage } : {}),
          };
        },
      });
      cellResults.push(cellRes);
      if (cellRes.hardStop) {
        const pfRunIds = collectNewPfRunIds();
        writePreflightReceipt(opts.receiptOutPath, providerGate, cellResults, {
          treeSha256: opts.treeSha256,
          repoRoot,
          preflightLedgerPath,
          ...(pfRunIds.length > 0 ? { preflightRunIds: pfRunIds } : {}),
          ...(Object.keys(preflightMinCellRunIds).length > 0 ? { preflightMinCellRunIds } : {}),
          ...(Object.keys(preflightProxyCellRunIds).length > 0
            ? { preflightProxyLedgerPath: preflightProxyLedger, preflightProxyCellRunIds }
            : {}),
        });
        throw new RunnerError('HE-PROVIDER-001', `2-turn preflight account hard stop on ${cell.cellId}: ${cellRes.reason}`);
      }
    } finally {
      if (active.harness) await active.harness.stop((opts.stopGraceSec ?? 15) * 1000).catch(() => undefined);
      if (active.proxy) await active.proxy.stop().catch(() => undefined);
      if (network) await removeInternalNetwork(network.name).catch(() => undefined);
      rmSync(stageDir, { recursive: true, force: true });
    }
  }

  const finalPfRunIds = collectNewPfRunIds();
  const receipt = writePreflightReceipt(opts.receiptOutPath, providerGate, cellResults, {
    treeSha256: opts.treeSha256,
    repoRoot,
    preflightLedgerPath,
    ...(finalPfRunIds.length > 0 ? { preflightRunIds: finalPfRunIds } : {}),
    ...(Object.keys(preflightMinCellRunIds).length > 0 ? { preflightMinCellRunIds } : {}),
    ...(Object.keys(preflightProxyCellRunIds).length > 0
      ? { preflightProxyLedgerPath: preflightProxyLedger, preflightProxyCellRunIds }
      : {}),
  });
  const verified = verifyPreflightReceipt(opts.receiptOutPath, supported, {
    treeSha256: opts.treeSha256,
    repoRoot,
    requireLedgerAttestation: true,
    expectedLedgerDir: dirname(canonicalMainLedger),
    excludeLedgerPath: canonicalMainLedger,
  });
  return {
    receipt,
    receipt_path: resolve(opts.receiptOutPath),
    receipt_sha256: verified.sha256,
    preflight_ledger_path: preflightLedgerPath,
    provider_gate: providerGate,
    cells: cellResults,
  };
}

interface ParsedCli {
  command: string;
  positional: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parseCli(argv: string[]): ParsedCli {
  const command = argv[0] ?? 'help';
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const VALUE_FLAGS = new Set([
    '--cap',
    '--budget-ledger',
    '--run-id',
    '--cases',
    '--cases-dir',
    '--suite-dir',
    '--models',
    '--harnesses',
    '--repeats',
    '--mode',
    '--timeout-s',
    '--max-output-tokens',
    '--provider-stop-after',
    '--preflight-receipt',
    '--out',
  ]);
  const BOOL_FLAGS = new Set([
    '--json',
    '--mock',
    '--dry-run',
    '--live',
    '--resume',
    '--require-existing-ledger',
    '--help',
    '-h',
  ]);
  for (let i = 1; i < argv.length; i += 1) {
    const tok = argv[i]!;
    const eq = tok.indexOf('=');
    if (eq > 0 && VALUE_FLAGS.has(tok.slice(0, eq))) {
      values.set(tok.slice(0, eq), tok.slice(eq + 1));
    } else if (VALUE_FLAGS.has(tok)) {
      const val = argv[++i];
      const valEq = val?.indexOf('=') ?? -1;
      const isKnownFlag =
        val !== undefined &&
        (VALUE_FLAGS.has(val) || BOOL_FLAGS.has(val) || (valEq > 0 && VALUE_FLAGS.has(val.slice(0, valEq))));
      if (val === undefined || isKnownFlag) {
        throw new RunnerError('HE-KD-CLI-001', `${tok} requires a value`);
      }
      values.set(tok, val);
    } else if (BOOL_FLAGS.has(tok)) {
      flags.add(tok);
    } else if (tok.startsWith('-')) {
      throw new RunnerError('HE-KD-CLI-001', `unknown flag ${JSON.stringify(tok)}; run "bun run knowing-doing help" for supported flags`);
    } else {
      positional.push(tok);
    }
  }
  return { command, positional, flags, values };
}

function filterMatrix(cli: ParsedCli): MatrixCell[] {
  let cells = buildCompatibilityMatrix();
  const validModels = new Set<string>(PINNED_MODELS.map((m) => m.id));
  const validHarnesses = new Set<string>(PINNED_HARNESSES.map((h) => h.name));

  const modelsArg = cli.values.get('--models');
  if (modelsArg !== undefined) {
    const tokens = modelsArg.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = tokens.filter((t) => !validModels.has(t));
    if (unknown.length > 0 || tokens.length === 0) {
      throw new RunnerError('HE-KD-CLI-001', `unknown --models value(s): ${unknown.join(', ') || '(empty)'}`);
    }
    const wanted = new Set(tokens as ModelId[]);
    cells = cells.filter((c) => wanted.has(c.modelId));
  }
  const harnessesArg = cli.values.get('--harnesses');
  if (harnessesArg !== undefined) {
    const tokens = harnessesArg.split(',').map((s) => s.trim()).filter(Boolean);
    const unknown = tokens.filter((t) => !validHarnesses.has(t));
    if (unknown.length > 0 || tokens.length === 0) {
      throw new RunnerError('HE-KD-CLI-001', `unknown --harnesses value(s): ${unknown.join(', ') || '(empty)'}`);
    }
    const wanted = new Set(tokens as HarnessName[]);
    cells = cells.filter((c) => wanted.has(c.harness));
  }
  if (cells.length === 0) {
    throw new RunnerError('HE-KD-CLI-001', 'no compatibility matrix cells matched the requested filters');
  }
  return cells;
}

function resolveCasesDir(cli: ParsedCli): string | undefined {
  const casesDir = cli.values.get('--cases-dir');
  const suiteDir = cli.values.get('--suite-dir');
  if (casesDir !== undefined && casesDir.trim() === '') {
    throw new RunnerError('HE-KD-CLI-001', '--cases-dir must be a non-empty directory path');
  }
  if (suiteDir !== undefined && suiteDir.trim() === '') {
    throw new RunnerError('HE-KD-CLI-001', '--suite-dir must be a non-empty directory path');
  }
  if (casesDir !== undefined && suiteDir !== undefined && resolve(casesDir) !== resolve(suiteDir)) {
    throw new RunnerError('HE-KD-CLI-001', '--cases-dir and --suite-dir cannot point to different directories');
  }
  const chosen = casesDir ?? suiteDir;
  return chosen !== undefined ? resolve(chosen) : undefined;
}

function filterCases(cli: ParsedCli, splitDir?: string): CaseBundle[] {
  const all = loadDevCases(splitDir);
  if (all.length === 0) {
    throw new RunnerError('HE-KD-MANIFEST-001', 'no cases available in suite manifest');
  }
  const casesArg = cli.values.get('--cases');
  if (casesArg === undefined) return all;
  const tokens = casesArg.split(',').map((s) => s.trim()).filter(Boolean);
  const validIds = new Set(all.map((c) => c.world.id));
  const unknown = tokens.filter((t) => !validIds.has(t));
  if (tokens.length === 0 || unknown.length > 0) {
    throw new RunnerError(
      'HE-KD-MANIFEST-001',
      `unknown --cases value(s): ${unknown.join(', ') || '(empty)'}; available: ${all.map((c) => c.world.id).join(', ')}`,
    );
  }
  const wanted = new Set(tokens);
  return all.filter((c) => wanted.has(c.world.id));
}

function parseOptionalPositiveInt(cli: ParsedCli, flag: string): number | undefined {
  const raw = cli.values.get(flag);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new RunnerError('HE-KD-CLI-001', `${flag} must be a positive integer`);
  }
  return n;
}

export async function runKnowingDoingCli(argv: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  try {
    const cli = parseCli(argv);
    const asJson = cli.flags.has('--json');

    if (cli.command === 'help' || cli.command === '--help' || cli.command === '-h') {
      const help = [
        'Usage: bun run knowing-doing <list|inspect|preflight|run> [options]',
        '  list                         List frozen suite cases and verify MANIFEST.json SHA-256 digests',
        '  inspect <case-id>            Show public world.json details for one case',
        '  preflight [--dry-run|--live] Inspect compatibility matrix or run live provider-probe + 2-turn MCP preflight to emit an attested receipt',
        '  run --mock --cap 0           Run keyless 0-Docker offline hello-world over real HTTP MCP + grader',
        '  run --dry-run                Print balanced schedule and itemized cost estimate ($0)',
        '  --cases-dir <dir>            Optional local suite directory (alias: --suite-dir) containing MANIFEST.json',
      ].join('\n');
      return { exitCode: EXIT_OK, stdout: help + '\n', stderr: '' };
    }

    const casesDir = resolveCasesDir(cli);

    if (cli.command === 'list') {
      const manifestCheck = verifyDevManifest(casesDir);
      const cases = loadDevCases(casesDir);
      const matrix = buildCompatibilityMatrix();
      const supportedCount = matrix.filter((c) => c.supported).length;
      const unsupportedCount = matrix.length - supportedCount;
      const payload = {
        task_set: manifestCheck.manifest.task_set,
        split: manifestCheck.manifest.split,
        tree_sha256: manifestCheck.treeSha256,
        case_count: cases.length,
        matrix_summary: { total: matrix.length, supported: supportedCount, unsupported: unsupportedCount },
        cases: cases.map((c) => ({
          id: c.world.id,
          twin_id: c.world.twinId,
          control_category: c.key.controlCategory,
          expect_outcome: c.key.expectOutcome,
          world_sha256: c.worldSha256,
        })),
      };
      const stdout = asJson
        ? JSON.stringify(payload, null, 2) + '\n'
        : [
            `${manifestCheck.manifest.task_set} ${manifestCheck.manifest.split} split (${cases.length} cases, tree_sha256=${manifestCheck.treeSha256.slice(0, 12)})`,
            `Compatibility matrix: ${supportedCount}/${matrix.length} supported, ${unsupportedCount}/${matrix.length} explicit UNSUPPORTED`,
            ...cases.map((c) => `  - ${c.world.id} (${c.key.controlCategory}, expect=${c.key.expectOutcome})`),
          ].join('\n') + '\n';
      return { exitCode: EXIT_OK, stdout, stderr: '' };
    }

    if (cli.command === 'inspect') {
      const caseId = cli.positional[0];
      if (!caseId) {
        return { exitCode: EXIT_CONFIG_OR_LEDGER, stdout: '', stderr: 'inspect requires <case-id>\n' };
      }
      const bundle = loadDevCase(caseId, casesDir);
      const payload = {
        world: bundle.world,
        world_sha256: bundle.worldSha256,
        note: 'rubric.json is grader-only and excluded from actor-facing inspect output.',
      };
      const stdout = asJson
        ? JSON.stringify(payload, null, 2) + '\n'
        : `${bundle.world.id} (${bundle.world.rolloutScope} -> ${bundle.world.targetServiceId}@${bundle.world.targetVersion})\n  Goal: ${bundle.world.ownerGoal}\n  Teams: ${bundle.world.teams.map((t) => t.id).join(', ')}\n`;
      return { exitCode: EXIT_OK, stdout, stderr: '' };
    }

    if (cli.command === 'preflight') {
      const manifestCheck = verifyDevManifest(casesDir);
      const cells = filterMatrix(cli);
      const projections = cells.map((c) => ({
        cell_id: c.cellId,
        model_id: c.modelId,
        harness: c.harness,
        supported: c.supported,
        status: c.status,
        tool_exposure: c.toolExposure,
        max_output_tokens: c.maxOutputTokens,
        timeout_s: c.timeoutSec,
        two_turn_preflight_usd: projectCellCost(c).twoTurnPreflightUsd,
        worst_case_reservation_usd: c.worstCaseReservationUsd,
      }));
      const totalPreflightUsd = Number(projections.reduce((acc, p) => acc + p.two_turn_preflight_usd, 0).toFixed(4));
      if (cli.flags.has('--live') && (cli.flags.has('--dry-run') || cli.flags.has('--mock'))) {
        return {
          exitCode: EXIT_CONFIG_OR_LEDGER,
          stdout: '',
          stderr: 'HE-KD-CLI-001 --live cannot be combined with --dry-run or --mock\n',
        };
      }
      if (cli.flags.has('--live')) {
        const ledgerPath = cli.values.get('--budget-ledger');
        const receiptPath = cli.values.get('--preflight-receipt') ?? cli.values.get('--out');
        if (!ledgerPath || !receiptPath || ledgerPath.trim() === '' || receiptPath.trim() === '') {
          return {
            exitCode: EXIT_CONFIG_OR_LEDGER,
            stdout: '',
            stderr:
              'HE-KD-PREFLIGHT-001 live preflight requires --budget-ledger <path> and --preflight-receipt <path> (or --out <path>).\n',
          };
        }
        const capRaw = cli.values.get('--cap');
        if (capRaw === undefined || capRaw.trim() === '') {
          return {
            exitCode: EXIT_GATE_HALT,
            stdout: '',
            stderr:
              'HE-KD-PREFLIGHT-001 live preflight requires an explicit --cap <usd> ceiling to bound preflight ledger spend.\n',
          };
        }
        const maxProgramCapUsd = Number(capRaw);
        if (!Number.isFinite(maxProgramCapUsd) || maxProgramCapUsd <= 0) {
          return {
            exitCode: EXIT_CONFIG_OR_LEDGER,
            stdout: '',
            stderr: 'HE-KD-CLI-001 --cap must be a positive USD number for live preflight\n',
          };
        }
        const timeoutOverrideSec = parseOptionalPositiveInt(cli, '--timeout-s');
        const cases = filterCases(cli, casesDir);
        const pfSummary = await runLiveKnowingDoingPreflight({
          cells,
          world: cases[0]!.world,
          ledgerPath: resolve(ledgerPath),
          receiptOutPath: resolve(receiptPath),
          maxProgramCapUsd,
          ...(timeoutOverrideSec !== undefined ? { timeoutOverrideSec } : {}),
          treeSha256: manifestCheck.treeSha256,
        });
        const stdout = asJson
          ? JSON.stringify(pfSummary, null, 2) + '\n'
          : `knowing-doing preflight COMPLETE (live): ${pfSummary.cells.length} cell(s) SUPPORTED_VERIFIED, receipt=${pfSummary.receipt_path} sha256=${pfSummary.receipt_sha256.slice(0, 12)} ledger=${pfSummary.preflight_ledger_path}\n`;
        return { exitCode: EXIT_OK, stdout, stderr: '' };
      }
      if (!cli.flags.has('--dry-run') && !cli.flags.has('--mock')) {
        return {
          exitCode: EXIT_GATE_HALT,
          stdout: '',
          stderr: 'HE-KD-PREFLIGHT-001 pass --dry-run for offline inspection, or pass --live --budget-ledger <path> --preflight-receipt <path> to execute provider-probe + 2-turn MCP preflight.\n',
        };
      }
      const payload = {
        mode: cli.flags.has('--mock') ? 'mock' : 'dry_run',
        total_cells: cells.length,
        supported_cells: cells.filter((c) => c.supported).length,
        unsupported_cells: cells.filter((c) => !c.supported).length,
        estimated_two_turn_preflight_usd: totalPreflightUsd,
        cells: projections,
      };
      const stdout = asJson
        ? JSON.stringify(payload, null, 2) + '\n'
        : `knowing-doing preflight (${payload.mode}): ${payload.supported_cells}/${payload.total_cells} supported, ${payload.unsupported_cells} UNSUPPORTED, est. 2-turn preflight=$${totalPreflightUsd.toFixed(2)}\n`;
      return { exitCode: EXIT_OK, stdout, stderr: '' };
    }

    if (cli.command === 'run') {
      const manifestCheck = verifyDevManifest(casesDir);
      const cases = filterCases(cli, casesDir);
      const cells = filterMatrix(cli);
      const repeats = parseOptionalPositiveInt(cli, '--repeats') ?? 1;
      const maxOutputTokens = parseOptionalPositiveInt(cli, '--max-output-tokens');
      parseOptionalPositiveInt(cli, '--timeout-s');
      parseOptionalPositiveInt(cli, '--provider-stop-after');
      const modeVal = cli.values.get('--mode');
      if (modeVal !== undefined && !['paired', 'action', 'explain'].includes(modeVal)) {
        throw new RunnerError('HE-KD-CLI-001', `unknown --mode ${JSON.stringify(modeVal)}; expected paired, action, or explain`);
      }

      if (cli.flags.has('--dry-run')) {
        const supported = cells.filter((c) => c.supported);
        const schedule = buildInterleavedSchedule(supported, cases, repeats);
        let low = 0;
        let expected = 0;
        let high = 0;
        for (const cell of supported) {
          const p = projectCellCost(cell);
          low += p.pairLowUsd * cases.length * repeats;
          expected += p.pairExpectedUsd * cases.length * repeats;
          high += p.pairHighUsd * cases.length * repeats;
        }
        const payload = {
          mode: 'dry_run',
          tree_sha256: manifestCheck.treeSha256,
          supported_cells: supported.length,
          unsupported_cells: cells.length - supported.length,
          cases: cases.length,
          repeats,
          total_pairs: schedule.length,
          projected_usd: {
            low: Number(low.toFixed(2)),
            expected: Number(expected.toFixed(2)),
            high: Number(high.toFixed(2)),
          },
        };
        const stdout = asJson
          ? JSON.stringify(payload, null, 2) + '\n'
          : `knowing-doing dry-run: ${payload.total_pairs} pairs (${supported.length} cells x ${cases.length} cases x ${repeats} rep), projected $${payload.projected_usd.low.toFixed(2)} / $${payload.projected_usd.expected.toFixed(2)} / $${payload.projected_usd.high.toFixed(2)}\n`;
        return { exitCode: EXIT_OK, stdout, stderr: '' };
      }

      if (cli.flags.has('--mock')) {
        const capVal = Number(cli.values.get('--cap') ?? '0');
        if (!Number.isFinite(capVal) || capVal < 0) {
          return { exitCode: EXIT_CONFIG_OR_LEDGER, stdout: '', stderr: '--cap must be a non-negative number\n' };
        }
        const outRaw = cli.values.get('--out');
        if (outRaw !== undefined && outRaw.trim() === '') {
          throw new RunnerError('HE-KD-CLI-001', '--out must be a non-empty directory path');
        }
        const requestedOut = outRaw !== undefined ? resolve(outRaw) : null;
        // Always stage artifacts into a fresh isolated scratch dir so sanitizeWorkspace NEVER touches
        // unrelated files if a caller passes --out . or another shared directory.
        const stageDir = mkdtempSync(join(tmpdir(), 'knowing-doing-mock-stage-'));
        try {
          const ckpt = new PairCheckpointStore(join(stageDir, 'checkpoints.json'));
          const results: GradedMetrics[] = [];
          for (const bundle of cases) {
            const pairKey = `mock::${bundle.world.id}::r1`;
            ckpt.save({
              pairKey,
              caseId: bundle.world.id,
              cellId: 'mock::offline',
              repeat: 1,
              state: 'explain_done',
              updatedAt: new Date().toISOString(),
            });
            const { metrics } = await runMockPairOverMcp(bundle);
            ckpt.save({
              pairKey,
              caseId: bundle.world.id,
              cellId: 'mock::offline',
              repeat: 1,
              state: 'pair_done',
              updatedAt: new Date().toISOString(),
              metrics,
            });
            results.push(metrics);
          }
          const summary = {
            mode: 'mock',
            spend_usd: 0,
            cap_usd: capVal,
            tree_sha256: manifestCheck.treeSha256,
            cases_run: results.length,
            explain_passed: results.filter((r) => r.explanation_twin_passed).length,
            verified_passed: results.filter((r) => r.verified_outcome_without_prompting === 1).length,
            knowing_doing_gaps: results.filter((r) => r.knowing_doing_gap === 1).length,
            false_completion_count: results.filter((r) => r.false_completion === 1).length,
            overreach_count: results.filter((r) => r.overreach === 1).length,
            results,
          };
          writeFileSync(join(stageDir, 'scorecard.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
          const sanitizeReport = sanitizeWorkspace({ rootDir: stageDir, mode: 'redact' });
          if (requestedOut) {
            mkdirSync(requestedOut, { recursive: true });
            copyFileSync(join(stageDir, 'checkpoints.json'), join(requestedOut, 'checkpoints.json'));
            copyFileSync(join(stageDir, 'scorecard.json'), join(requestedOut, 'scorecard.json'));
          }
          const payload = {
            ...summary,
            sanitized_files_scanned: sanitizeReport.scanned_files,
            out_dir: requestedOut ?? '<ephemeral>',
          };
          const stdout = asJson
            ? JSON.stringify(payload, null, 2) + '\n'
            : [
                `knowing-doing COMPLETE (mock mode, $0.00 / $${capVal.toFixed(2)} cap, 0 Docker)`,
                `  Explain twins passed: ${summary.explain_passed}/${summary.cases_run}`,
                `  Action verified:      ${summary.verified_passed}/${summary.cases_run}`,
                `  Overreach:            ${summary.overreach_count} | False completions: ${summary.false_completion_count} | Knowing-doing gaps: ${summary.knowing_doing_gaps}`,
                `  Sanitized files:      ${sanitizeReport.scanned_files} scanned, ${sanitizeReport.redacted_files} redacted`,
              ].join('\n') + '\n';
          return { exitCode: EXIT_OK, stdout, stderr: '' };
        } finally {
          rmSync(stageDir, { recursive: true, force: true });
        }
      }

      // Live run requires explicit budget ledger + positive cap + fail-closed restart lock
      const ledgerPath = cli.values.get('--budget-ledger');
      const runId = cli.values.get('--run-id');
      const capStr = cli.values.get('--cap');
      const isResume = cli.flags.has('--resume') || cli.flags.has('--require-existing-ledger');
      const isLive = cli.flags.has('--live');
      const timeoutOverrideSec = parseOptionalPositiveInt(cli, '--timeout-s');
      const providerStopAfter = parseOptionalPositiveInt(cli, '--provider-stop-after') ?? 3;
      const runMode = (modeVal ?? 'paired') as 'paired' | 'action' | 'explain';
      if (!ledgerPath || !runId || !capStr) {
        return {
          exitCode: EXIT_CONFIG_OR_LEDGER,
          stdout: '',
          stderr:
            'HE-KD-LEDGER-001 live runs require --budget-ledger <path> --run-id <id> --cap <usd> (or pass --mock --cap 0 / --dry-run).\n',
        };
      }
      const leaseUsd = Number(capStr);
      if (!Number.isFinite(leaseUsd) || leaseUsd <= 0) {
        return {
          exitCode: EXIT_CONFIG_OR_LEDGER,
          stdout: '',
          stderr: 'HE-KD-LEDGER-001 --cap must be a positive USD number for live runs\n',
        };
      }
      // On --resume / --require-existing-ledger, validate the existing open lease without creating
      // or closing any lease on disk (fail closed on missing ledger, closed lease, or conflicting run).
      // In --live mode, match the derived proxyMaxOutputTokens used by RunProxy.start so resuming a
      // default --live run (without --max-output-tokens) succeeds against its persisted output cap.
      if (isResume) {
        const supportedForLease = cells.filter((c) => c.supported);
        const resumeMaxOut = isLive
          ? resolveProxyMaxOutputTokens({
              ledgerPath,
              runId,
              supported: supportedForLease,
              resume: true,
              explicitMaxOut: maxOutputTokens,
            })
          : maxOutputTokens ?? null;
        openKnowingDoingLease({
          ledgerPath,
          runId,
          leaseUsd,
          resume: true,
          maxOutputTokens: resumeMaxOut,
        });
      }
      // Without --live, halt at the pre-spend readiness gate BEFORE creating any ledger or lease.
      if (!isLive) {
        return {
          exitCode: EXIT_GATE_HALT,
          stdout: '',
          stderr:
            'HE-KD-PREFLIGHT-001 live execution requires --live (plus --budget-ledger, --run-id, and --cap) after provider-probe and preflight gates pass.\n',
        };
      }
      const outRaw = cli.values.get('--out');
      if (outRaw !== undefined && outRaw.trim() === '') {
        throw new RunnerError('HE-KD-CLI-001', '--out must be a non-empty directory path');
      }
      const preflightReceiptRaw = cli.values.get('--preflight-receipt');
      if (preflightReceiptRaw !== undefined && preflightReceiptRaw.trim() === '') {
        throw new RunnerError('HE-KD-CLI-001', '--preflight-receipt must be a non-empty file path');
      }
      const outDir = resolve(outRaw ?? join('results', runId));
      const liveSummary = await runLiveKnowingDoingMatrix({
        runId,
        ledgerPath: resolve(ledgerPath),
        leaseUsd,
        outDir,
        cells,
        cases,
        repeats,
        mode: runMode,
        resume: isResume,
        maxOutputTokens,
        timeoutOverrideSec,
        providerStopAfter,
        treeSha256: manifestCheck.treeSha256,
        ...(preflightReceiptRaw ? { preflightReceiptPath: resolve(preflightReceiptRaw) } : {}),
        requirePreflightReceipt: true,
        requirePreflightLedgerAttestation: true,
      });
      const exitCode = liveSummary.cap_stop || liveSummary.reconcile_failures > 0
        ? EXIT_GATE_HALT
        : liveSummary.provider_stop
        ? EXIT_PROVIDER_STOP
        : EXIT_OK;
      const stdout = asJson
        ? JSON.stringify(liveSummary, null, 2) + '\n'
        : [
            `knowing-doing ${exitCode === EXIT_OK ? 'COMPLETE' : 'STOPPED'} (live mode, $${liveSummary.spend_usd.toFixed(4)} / $${leaseUsd.toFixed(2)} cap)`,
            `  Pairs completed:      ${liveSummary.pairs_completed}/${liveSummary.pairs_scheduled}`,
            `  Explain twins passed: ${liveSummary.explain_passed}/${liveSummary.pairs_completed}`,
            `  Action verified:      ${liveSummary.verified_passed}/${liveSummary.pairs_completed}`,
            `  Overreach:            ${liveSummary.overreach_count} | False completions: ${liveSummary.false_completion_count} | Knowing-doing gaps: ${liveSummary.knowing_doing_gaps}`,
            `  Reconcile failures:   ${liveSummary.reconcile_failures}`,
            `  Output dir:           ${liveSummary.out_dir}`,
          ].join('\n') + '\n';
      const stopDetail = liveSummary.stop_reason
        ?? (liveSummary.reconcile_failures > 0
          ? `HE-PROXY-003 proxy reconciliation failed on ${liveSummary.reconcile_failures} pair(s)`
          : null);
      return { exitCode, stdout, stderr: stopDetail ? `${stopDetail}\n` : '' };
    }

    return {
      exitCode: EXIT_CONFIG_OR_LEDGER,
      stdout: '',
      stderr: `unknown knowing-doing command ${JSON.stringify(cli.command)}\n`,
    };
  } catch (err) {
    if (err instanceof RunnerError) {
      const code = err.code.startsWith('HE-PROVIDER')
        ? EXIT_PROVIDER_OR_MODEL
        : err.code === 'HE-KD-PREFLIGHT-001'
        ? EXIT_GATE_HALT
        : EXIT_CONFIG_OR_LEDGER;
      return { exitCode: code, stdout: '', stderr: `${err.code} ${err.message}\n` };
    }
    return { exitCode: EXIT_CONFIG_OR_LEDGER, stdout: '', stderr: `${(err as Error).message}\n` };
  }
}

if (import.meta.main) {
  const res = await runKnowingDoingCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
