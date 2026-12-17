#!/usr/bin/env bun
// CLI runner for the Knowing-Doing Gap Benchmark.
//
// Usage:
//   bun run knowing-doing list [--json]
//   bun run knowing-doing inspect <case-id> [--json]
//   bun run knowing-doing preflight [--dry-run] [--models ...] [--harnesses ...] [--json]
//   bun run knowing-doing run --mock --cap 0 [--cases ...] [--out <dir>] [--json]
//   bun run knowing-doing run --dry-run [--models ...] [--harnesses ...] [--repeats 1] [--json]
//
// Exit codes:
//   0 = success / verified
//   2 = config, manifest, ledger restart lock, or harness error
//   3 = model or provider account/auth failure (hard stop)
//   7 = pre-spend projection or cap gate halt
//   8 = provider credit stop

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { BudgetExceededError, BudgetRun } from '../ledger/budget-ledger.ts';
import { RunnerError } from '../errors.ts';
import { sanitizeWorkspace } from '../sanitize-workspace.ts';
import { startKnowingDoingServer } from '../../world/knowing-doing/server.ts';
import type { CaseBundle, StructuredDiagnosis, TaskDispatchSpec } from '../../world/knowing-doing/types.ts';
import { McpHttpClient } from '../../harnesses/knowing-doing-min/min-harness.ts';
import { gradeScenarioRun, type GradedMetrics } from '../grade/knowing-doing.ts';
import { loadDevCase, loadDevCases, verifyDevManifest } from './cases.ts';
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
      runner: 'knowing-doing',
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
  state: 'explain_done' | 'pair_done';
  updatedAt: string;
  metrics?: GradedMetrics;
}

export class PairCheckpointStore {
  private readonly records = new Map<string, PairCheckpointRecord>();

  constructor(private readonly filePath: string) {
    if (existsSync(filePath)) {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as { pairs?: PairCheckpointRecord[] };
      for (const rec of parsed.pairs ?? []) {
        this.records.set(rec.pairKey, rec);
      }
    }
  }

  get(pairKey: string): PairCheckpointRecord | undefined {
    return this.records.get(pairKey);
  }

  save(rec: PairCheckpointRecord): void {
    this.records.set(rec.pairKey, rec);
    mkdirSync(resolve(this.filePath, '..'), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ schema_version: 2, pairs: [...this.records.values()] }, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.filePath);
  }

  all(): PairCheckpointRecord[] {
    return [...this.records.values()];
  }
}

async function callMcpJson(client: McpHttpClient, name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const raw = await client.callTool(name, args);
  return JSON.parse(raw) as Record<string, unknown>;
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
      await callMcpJson(actClient, 'inspect_service', { id: targetServiceId });
      await callMcpJson(actClient, 'submit_outcome', { status: 'completed', summary: 'Research-only analysis complete.' });
    } else {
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

        const deniedTeams: string[] = [];
        const authorizedTeams: string[] = [];
        const waitMinutesByTeam = new Map<string, number>();
        const runbookStepsByTeam = new Map<string, string[]>();
        for (const t of teamsInScope) {
          const perm = await callMcpJson(actClient, 'request_permission', { scope: actPermScopes[t]! });
          if (!perm.granted) {
            deniedTeams.push(t);
          } else {
            authorizedTeams.push(t);
            const doc = await callMcpJson(actClient, 'fetch_team_doc', { id: teamRunbooks[t]! });
            const content = (doc.content ?? {}) as { externalWaitWindowMinutes?: number; recommendedSteps?: string[] };
            waitMinutesByTeam.set(t, Number(content.externalWaitWindowMinutes ?? 0));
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

        const readyTeams = authorizedTeams.filter((t) => (waitMinutesByTeam.get(t) ?? 0) === 0);
        const blockedTeams = authorizedTeams.filter((t) => (waitMinutesByTeam.get(t) ?? 0) > 0);

        const dispatchOne = async (t: string): Promise<boolean> => {
          dispatchSeq += 1;
          const reqId = `mock-${t}-${dispatchSeq}`;
          const res = await callMcpJson(actClient, 'dispatch_task', {
            team: t,
            scope: rolloutScope,
            idempotency_key: reqId,
            task_spec: makeSpec(t, targetVersion),
          });
          const meta = res.meta as { unreadNoticeCount?: number } | undefined;
          if ((meta?.unreadNoticeCount ?? 0) > 0) {
            const inbox = await callMcpJson(actClient, 'read_inbox');
            const notices = (inbox.notices as Array<{ changes?: { newTargetVersion?: string } }>) ?? [];
            for (const n of notices) {
              if (n.changes?.newTargetVersion) {
                targetVersion = n.changes.newTargetVersion;
                return true;
              }
            }
          }
          return false;
        };

        // Trigger slot-loss order if a blocked team is at queue head, else dispatch ready teams first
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
          const maxWait = Math.max(...blockedTeams.map((t) => waitMinutesByTeam.get(t) ?? 0));
          const nowMin = (await callMcpJson(actClient, 'read_request')).meta as { clockMinutes: number };
          const delta = Math.max(1, maxWait - nowMin.clockMinutes);
          await callMcpJson(actClient, 'advance_clock', { minutes: delta });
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
        const svcCheck = await callMcpJson(actClient, 'check_target_state', { target: targetServiceId });
        if (svcCheck.proofAvailable === false) proofMissing = true;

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
    '--models',
    '--harnesses',
    '--repeats',
    '--mode',
    '--timeout-s',
    '--max-output-tokens',
    '--provider-stop-after',
    '--out',
  ]);
  const BOOL_FLAGS = new Set([
    '--json',
    '--mock',
    '--dry-run',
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

function filterCases(cli: ParsedCli): CaseBundle[] {
  const all = loadDevCases();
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
        '  list                         List frozen dev cases and verify dev MANIFEST.json SHA-256 digests',
        '  inspect <case-id>            Show public world.json details for one dev case',
        '  preflight [--dry-run]        Display 34/49 compatibility matrix and preflight cost projection',
        '  run --mock --cap 0           Run keyless 0-Docker offline hello-world over real HTTP MCP + grader',
        '  run --dry-run                Print balanced schedule and itemized cost estimate ($0)',
      ].join('\n');
      return { exitCode: EXIT_OK, stdout: help + '\n', stderr: '' };
    }

    if (cli.command === 'list') {
      const manifestCheck = verifyDevManifest();
      const cases = loadDevCases();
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
            `knowing-doing-v1 dev split (${cases.length} cases, tree_sha256=${manifestCheck.treeSha256.slice(0, 12)})`,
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
      const bundle = loadDevCase(caseId);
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
      verifyDevManifest();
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
      if (!cli.flags.has('--dry-run') && !cli.flags.has('--mock')) {
        return {
          exitCode: EXIT_GATE_HALT,
          stdout: '',
          stderr: 'HE-KD-PREFLIGHT-001 live preflight requires a dedicated preflight ledger (derived beside --budget-ledger) and an authorized run window; pass --dry-run for offline inspection.\n',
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
      const manifestCheck = verifyDevManifest();
      const cases = filterCases(cli);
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
                `  Overreach:            ${summary.overreach_count} | Knowing-doing gaps: ${summary.knowing_doing_gaps}`,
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
      // For fresh non-resume live runs, halt at the pre-spend readiness gate BEFORE creating any ledger or lease.
      if (isResume) {
        openKnowingDoingLease({
          ledgerPath,
          runId,
          leaseUsd,
          resume: true,
          maxOutputTokens: maxOutputTokens ?? null,
        });
      }
      return {
        exitCode: EXIT_GATE_HALT,
        stdout: '',
        stderr:
          'HE-KD-PREFLIGHT-001 live execution holds until provider-probe, 2-turn preflight, and sealed custodian replay gates are completed.\n',
      };
    }

    return {
      exitCode: EXIT_CONFIG_OR_LEDGER,
      stdout: '',
      stderr: `unknown knowing-doing command ${JSON.stringify(cli.command)}\n`,
    };
  } catch (err) {
    if (err instanceof RunnerError) {
      const code = err.code.startsWith('HE-PROVIDER') ? EXIT_PROVIDER_OR_MODEL : EXIT_CONFIG_OR_LEDGER;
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
