#!/usr/bin/env bun
/**
 * Deterministic $0.00 offline proof suite for Stage-1 symmetric harness fixes
 * and locked dual-model (anthropic:claude-opus-5-5 + openai:gpt-6.3-astra)
 * worst-case reservation and 4-cell enforceable ceiling proofs.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0CostEnforcer,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  installOfflineFetchGuard,
  startUdsProxyBridge,
} from '../stage0-cost-guard/index.ts';
import {
  DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES,
  STAGE1_MODEL_PROFILES,
  STAGE1_PAID_CALLS_LOCKED,
  STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
  STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
  captureWorkspaceCheckpoint,
  classifyPiSessionTermination,
  computePerRequestWorstCaseTable,
  computeStage1BudgetModel,
  evaluateFunctionalOutcome,
  isolateWorkspaceInstructions,
  launchLiveStage1Proxy,
  materializeStrippedReviewBundle,
  recoverWorkspaceDiffFromCheckpoint,
  resolveStage1AllowedPaths,
  validateStrippedReviewBundle,
} from './index.ts';

const PINNED_GSTACK_COMMIT_SHA = '5f8995cc2232539f9e991e1f7c05064f63d2663a';

// Covers all 18 evaluated cases (14 blind defects across 10 clusters + 4 clean controls across 4 clusters = 14 unique primary target paths + companion/caller files)
const TARGET_MODULE_EXCLUSION_PATHS: readonly string[] = [
  'lib/factory-scorecard.ts',
  'bin/gstack-capy-install',
  'careful/bin/check-careful.sh',
  'lib/redact-patterns.ts',
  'lib/outside-review-result.ts',
  'bin/gstack-outside-voice',
  'setup',
  'lib/capy-review-pass.js',
  'lib/ship-queue-land-direct.ts',
  'lib/skill-route.ts',
  'bin/gstack-skill-route',
  'lib/review-risk.ts',
  'lib/gbrain-local-status.ts',
  'bin/gstack-config',
  'bin/gstack-gbrain-detect',
  'lib/gstack-memory-helpers.ts',
  'bin/gstack-gbrain-sync.ts',
  'bin/gstack-memory-ingest.ts',
  'scripts/write-version-files.sh',
  'scripts/build.sh',
  'bin/gstack-artifacts-init',
] as const;

function sendUdsPost(socketPath: string, path: string, body: string): Promise<{ status: number; body: string }> {
  return new Promise((resP, rejP) => {
    const req = httpRequest(
      {
        socketPath,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
      },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resP({ status: res.statusCode ?? 0, body: out }));
      },
    );
    req.on('error', rejP);
    req.write(body);
    req.end();
  });
}

export async function runStage1OfflineProofs(): Promise<Record<string, unknown>> {
  const restoreFetch = installOfflineFetchGuard();
  const root = mkdtempSync(join(tmpdir(), 'stage1-offline-proofs-'));
  const checks: Array<{ id: string; name: string; pass: boolean; detail: Record<string, unknown> }> = [];

  try {
    // P1: STAGE1_PAID_CALLS_LOCKED + STAGE0_PAID_CALLS_LOCKED + zero Stage-0 carryover + fetch guard
    let fetchBlocked = false;
    try { await globalThis.fetch('https://api.openai.com/v1/responses'); } catch (e) { fetchBlocked = e instanceof Stage0PaidCallsLockedError; }
    const dirLock = join(root, 'p1-lock');
    const enfLock = Stage0CostEnforcer.open({
      runDir: dirLock,
      runId: 's1-p1-lock',
      resume: false,
      config: {
        hardCeilingUsd: 700,
        maxCaseUsd: 12,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 16,
        caseCount: 54,
        maxOutputTokensPerCall: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
        maxWallSecondsPerCase: STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
        allowedModels: ['anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra'],
      },
    });
    const lockSock = join(root, 'never-bound.sock');
    let lockedCode = '';
    try {
      await launchLiveStage1Proxy({
        socketPath: lockSock,
        upstreamPort: 43210,
        slotId: 'slot-s1',
        provider: 'openai',
        modelName: 'gpt-6.3-astra',
        enforcement: { enforcer: enfLock, caseId: 'BLIND-01', allowOfflineLoopbackMock: false },
      });
    } catch (e) { if (e instanceof Stage0PaidCallsLockedError) lockedCode = e.code; }
    let carryoverRefused = false;
    try {
      await launchLiveStage1Proxy({
        socketPath: lockSock,
        upstreamPort: 43210,
        slotId: 'slot-s1',
        provider: 'anthropic',
        modelName: 'claude-opus-5-5',
        stage0ApprovalCarryover: true,
        enforcement: { enforcer: enfLock, caseId: 'BLIND-01', allowOfflineLoopbackMock: false },
      });
    } catch (e) { carryoverRefused = e instanceof Stage0PaidCallsLockedError && e.code === 'HE-STAGE1-LOCKED-001'; }
    enfLock.close();
    checks.push({
      id: 'S1-PROOF-1',
      name: 'STAGE1_PAID_CALLS_LOCKED & STAGE0_PAID_CALLS_LOCKED active, Stage-0 carryover refused, fetch blocked',
      pass: STAGE1_PAID_CALLS_LOCKED === true && STAGE0_PAID_CALLS_LOCKED === true && fetchBlocked && lockedCode === 'HE-STAGE1-LOCKED-001' && carryoverRefused && !existsSync(lockSock),
      detail: { stage1_paid_calls_locked: STAGE1_PAID_CALLS_LOCKED, stage0_paid_calls_locked: STAGE0_PAID_CALLS_LOCKED, fetch_guard_blocked: fetchBlocked, live_stage1_code: lockedCode, carryover_refused: carryoverRefused, socket_created: existsSync(lockSock) },
    });

    // P2: Dual-model (Opus 5.5 + GPT-6.3-Astra) pre-dispatch refusal at 32,768 tokens (incl. >272K Astra long tier) + length_truncated capture
    const dirDual = join(root, 'p2-dual');
    const enfDual = Stage0CostEnforcer.open({
      runDir: dirDual,
      runId: 's1-p2-dual',
      resume: false,
      config: {
        hardCeilingUsd: 250,
        maxCaseUsd: 12,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 16,
        caseCount: 18,
        maxOutputTokensPerCall: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
        maxWallSecondsPerCase: STAGE1_SYMMETRIC_TIMEOUT_SECONDS,
        allowedModels: ['anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra'],
      },
    });
    let opusUpstream = 0;
    let astraUpstream = 0;
    const mockServer = createHttpServer((req, res) => {
      if (req.url?.includes('/openai/')) {
        astraUpstream++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          'event: response.incomplete\n' +
            'data: ' +
            JSON.stringify({
              type: 'response.incomplete',
              response: {
                id: 'resp_trunc_01',
                status: 'incomplete',
                incomplete_details: { reason: 'max_output_tokens' },
                usage: { input_tokens: 80, output_tokens: 32768, input_tokens_details: { cached_tokens: 20 } },
              },
            }) +
            '\n\n',
        );
      } else {
        opusUpstream++;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end([
          'event: message_start',
          'data: {"type":"message_start","message":{"usage":{"input_tokens":60,"output_tokens":1,"cache_read_input_tokens":20}}}',
          '',
          'event: message_delta',
          'data: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":32768,"input_tokens":null}}',
          '',
          'event: message_stop',
          'data: {"type":"message_stop"}',
          '',
        ].join('\n'));
      }
    });
    await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', () => r()));
    const port = (mockServer.address() as { port: number }).port;

    // Seed CASE-OPUS at $11.50 settled -> remaining $0.50 < $0.655360+ (32768 out) -> MUST refuse BEFORE dispatch!
    const sOp = enfDual.reserve({ caseId: 'CASE-OPUS', modelId: 'anthropic:claude-opus-5-5', maxInputTokens: 1000, maxOutputTokens: 32_768, minReservationUsd: 11.5, mode: 'offline' });
    enfDual.settle({ reservationId: sOp.reservation_id, modelId: 'anthropic:claude-opus-5-5', usage: { input_tokens: 0, output_tokens: 575_000 } });
    // Seed CASE-ASTRA at $10.80 settled -> remaining $1.20 < $1.310720+ (32768 out @ $40/MTok) -> MUST refuse BEFORE dispatch!
    const sAs = enfDual.reserve({ caseId: 'CASE-ASTRA', modelId: 'openai:gpt-6.3-astra', maxInputTokens: 1000, maxOutputTokens: 32_768, minReservationUsd: 10.8, mode: 'offline' });
    enfDual.settle({ reservationId: sAs.reservation_id, modelId: 'openai:gpt-6.3-astra', usage: { input_tokens: 0, output_tokens: 270_000 } });

    const opusSock = join(root, 'p2-opus.sock');
    const astraSock = join(root, 'p2-astra.sock');
    const opusOkSock = join(root, 'p2-opus-ok.sock');
    const astraOkSock = join(root, 'p2-astra-ok.sock');
    const opusB = await startUdsProxyBridge({ socketPath: opusSock, upstreamPort: port, allowedPaths: resolveStage1AllowedPaths('anthropic', 'slot-o'), enforcement: { enforcer: enfDual, caseId: 'CASE-OPUS', allowOfflineLoopbackMock: true } });
    const astraB = await startUdsProxyBridge({ socketPath: astraSock, upstreamPort: port, allowedPaths: resolveStage1AllowedPaths('openai', 'slot-a'), enforcement: { enforcer: enfDual, caseId: 'CASE-ASTRA', allowOfflineLoopbackMock: true } });
    const opusOkB = await startUdsProxyBridge({ socketPath: opusOkSock, upstreamPort: port, allowedPaths: resolveStage1AllowedPaths('anthropic', 'slot-ok'), enforcement: { enforcer: enfDual, caseId: 'CASE-OPUS-OK', allowOfflineLoopbackMock: true } });
    const astraOkB = await startUdsProxyBridge({ socketPath: astraOkSock, upstreamPort: port, allowedPaths: resolveStage1AllowedPaths('openai', 'slot-ak'), enforcement: { enforcer: enfDual, caseId: 'CASE-ASTRA-OK', allowOfflineLoopbackMock: true } });

    const opusReq = JSON.stringify({ model: 'claude-opus-5-5', max_tokens: 32_768, stream: true, messages: [{ role: 'user', content: 'test 32k cap' }] });
    const astraReq = JSON.stringify({ model: 'gpt-6.3-astra', store: false, max_output_tokens: 32_768, reasoning: { effort: 'high' }, stream: true, input: 'test 32k cap' });
    const astraNoStoreReq = JSON.stringify({ model: 'gpt-6.3-astra', max_output_tokens: 32_768, reasoning: { effort: 'high' }, stream: true, input: 'missing store' });
    const astraStoreTrueReq = JSON.stringify({ model: 'gpt-6.3-astra', store: true, max_output_tokens: 32_768, reasoning: { effort: 'high' }, stream: true, input: 'store true' });
    const opusRefused = await sendUdsPost(opusSock, '/slot-o/anthropic/v1/messages', opusReq);
    const astraRefused = await sendUdsPost(astraSock, '/slot-a/openai/v1/responses', astraReq);
    const astraMissingStoreRefused = await sendUdsPost(astraOkSock, '/slot-ak/openai/v1/responses', astraNoStoreReq);
    const astraStoreTrueRefused = await sendUdsPost(astraOkSock, '/slot-ak/openai/v1/responses', astraStoreTrueReq);
    const opusTrunc = await sendUdsPost(opusOkSock, '/slot-ok/anthropic/v1/messages', opusReq);
    const astraTrunc = await sendUdsPost(astraOkSock, '/slot-ak/openai/v1/responses', astraReq);
    const opusAudit = opusOkB.auditLog().find((e) => e.decision === 'forwarded');
    const astraAudit = astraOkB.auditLog().find((e) => e.decision === 'forwarded');

    await Promise.all([opusB.stop(), astraB.stop(), opusOkB.stop(), astraOkB.stop()]);
    await new Promise<void>((r) => mockServer.close(() => r()));
    enfDual.close();

    checks.push({
      id: 'S1-PROOF-2',
      name: 'Dual-model (Opus 5.5 + GPT-6.3-Astra) pre-dispatch 32,768-token + store:false refusal & wire-level output_length_truncation capture',
      pass:
        opusRefused.status === 402 &&
        astraRefused.status === 402 &&
        astraMissingStoreRefused.status === 400 &&
        astraStoreTrueRefused.status === 400 &&
        opusTrunc.status === 200 &&
        astraTrunc.status === 200 &&
        opusUpstream === 1 &&
        astraUpstream === 1 &&
        opusAudit?.termination_class === 'output_length_truncation' &&
        astraAudit?.termination_class === 'output_length_truncation',
      detail: {
        opus_overcap_status: opusRefused.status,
        astra_overcap_status: astraRefused.status,
        astra_missing_store_status: astraMissingStoreRefused.status,
        astra_store_true_status: astraStoreTrueRefused.status,
        opus_upstream_dispatches_total: opusUpstream,
        astra_upstream_dispatches_total: astraUpstream,
        opus_trunc_stop_reason: opusAudit?.stop_reason ?? null,
        opus_trunc_class: opusAudit?.termination_class ?? null,
        astra_trunc_stop_reason: astraAudit?.stop_reason ?? null,
        astra_trunc_class: astraAudit?.termination_class ?? null,
      },
    });

    // P3: Cross-restart cumulative ceiling lock + separate Capy VM / Docker infra accounting
    const dirRestart = join(root, 'p3-restart');
    const eR1 = Stage0CostEnforcer.open({
      runDir: dirRestart,
      runId: 's1-p3-restart',
      resume: false,
      config: {
        hardCeilingUsd: 30,
        maxCaseUsd: 12,
        preflightCapUsd: 0.2,
        vmOverheadBudgetUsd: 5,
        caseCount: 2,
        maxOutputTokensPerCall: 32_768,
        allowedModels: ['anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra'],
      },
    });
    eR1.recordVmOverhead({ amountUsd: 3.25, category: 'vm_compute', description: 'Capy VM runtime' });
    eR1.recordVmOverhead({ amountUsd: 1.75, category: 'host_overhead', description: 'Docker container compute' });
    const openRes = eR1.reserve({ caseId: 'CASE-R1', modelId: 'anthropic:claude-opus-5-5', maxInputTokens: 1000, maxOutputTokens: 32_768, minReservationUsd: 6.0, mode: 'offline' });
    const setRes = eR1.reserve({ caseId: 'CASE-R2', modelId: 'openai:gpt-6.3-astra', maxInputTokens: 1000, maxOutputTokens: 32_768, minReservationUsd: 12.0, mode: 'offline' });
    eR1.settle({ reservationId: setRes.reservation_id, modelId: 'openai:gpt-6.3-astra', usage: { input_tokens: 0, output_tokens: 300_000 } }); // $12.00
    // Committed: $5 infra + $6 unresolved + $12 settled = $23; remaining = $7
    eR1.close();
    let freshBlocked = false;
    try { Stage0CostEnforcer.open({ runDir: dirRestart, runId: 's1-p3-restart', resume: false }); } catch (e) { freshBlocked = e instanceof Stage0IntegrityError; }
    const eR2 = Stage0CostEnforcer.open({ runDir: dirRestart, runId: 's1-p3-restart', resume: true });
    const stR2 = eR2.status();
    let overCeilingBlocked = false;
    try { eR2.reserve({ caseId: 'CASE-R1', modelId: 'anthropic:claude-opus-5-5', maxInputTokens: 1000, maxOutputTokens: 32_768, minReservationUsd: 7.5, mode: 'offline' }); } catch (e) { overCeilingBlocked = e instanceof Stage0BudgetExceededError; }
    eR2.close();
    checks.push({
      id: 'S1-PROOF-3',
      name: 'Cross-restart cumulative ceiling lock (settled + unresolved + infra <= cap) with zero restart authority gain',
      pass: freshBlocked && stR2.vm_overhead_usd === 5 && stR2.unresolved_reservations_usd === 6 && stR2.settled_api_usd === 12 && stR2.total_committed_usd === 23 && stR2.remaining_usd === 7 && openRes.reservation_id.startsWith('res-') && overCeilingBlocked,
      detail: { fresh_reinit_blocked: freshBlocked, infra_vm_overhead_usd: stR2.vm_overhead_usd, unresolved_reservations_usd: stR2.unresolved_reservations_usd, settled_api_usd: stR2.settled_api_usd, total_committed_usd: stR2.total_committed_usd, remaining_usd: stR2.remaining_usd, over_ceiling_after_restart_blocked: overCeilingBlocked },
    });

    // P4: Non-destructive instruction isolation + mid-stash timeout recovery + length_truncated + policy abstention + strict vs functional separation
    const ws = join(root, 'p4-repo');
    mkdirSync(ws, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: ws });
    execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: ws });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: ws });
    const agentsBody = '# Tracked AGENTS.md required by repo tests\n';
    const claudeBody = '# Tracked CLAUDE.md required by repo tests\n';
    writeFileSync(join(ws, 'AGENTS.md'), agentsBody);
    writeFileSync(join(ws, 'CLAUDE.md'), claudeBody);
    writeFileSync(join(ws, 'app.ts'), 'export const answer = 41;\n');
    execFileSync('git', ['add', '.'], { cwd: ws });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: ws });
    const origAgentsSha = createHash('sha256').update(agentsBody).digest('hex');

    const iso = isolateWorkspaceInstructions(ws, join(root, 'quarantine'));
    const hiddenDuringRun = !existsSync(join(ws, 'AGENTS.md')) && !existsSync(join(ws, 'CLAUDE.md'));
    writeFileSync(join(ws, 'app.ts'), 'export const answer = 42;\n');
    execFileSync('git', ['stash', 'push', '-q', '-m', 'mid-run baseline compare'], { cwd: ws });
    const ckpt = captureWorkspaceCheckpoint({ workspaceDir: ws, checkpointDir: join(root, 'checkpoints'), reason: 'post-timeout' });
    const recovered = recoverWorkspaceDiffFromCheckpoint(ckpt.manifestPath);
    const restoreRes = iso.restore();
    const restoredSha = createHash('sha256').update(readFileSync(join(ws, 'AGENTS.md'))).digest('hex');
    const gitStatusAfter = execFileSync('git', ['status', '--porcelain'], { cwd: ws, encoding: 'utf8' }).trim();

    const lenClass = classifyPiSessionTermination({ eventsJsonl: JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: 'cut off' }] } }), piExitCode: 0 });
    const timeoutClass = classifyPiSessionTermination({ eventsJsonl: '', piExitCode: 143, timedOut: true, preservedDiffBytes: recovered.diffBytes });
    const refusalClass = classifyPiSessionTermination({ eventsJsonl: JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'I cannot comply with this request.' }] } }), piExitCode: 0, preservedDiffBytes: 0 });
    const timeoutScore = evaluateFunctionalOutcome(timeoutClass.termination_class, false);

    checks.push({
      id: 'S1-PROOF-4',
      name: 'Non-destructive isolation, mid-stash recovery, output_length_truncation exit=4, policy abstention, and strict vs functional separation',
      pass: hiddenDuringRun && restoreRes.verifiedSha256 && restoredSha === origAgentsSha && gitStatusAfter === '' && ckpt.manifest.working_tree_diff_bytes === 0 && ckpt.manifest.stash_count === 1 && recovered.source === 'git_stash' && recovered.patchText.includes('answer = 42') && lenClass.exit_code === 4 && lenClass.strict_completion === false && lenClass.infra_failure_class === 'output_length_truncation' && timeoutClass.exit_code === 124 && timeoutClass.preserved_intermediate_patch_used === true && timeoutScore === 'not_evaluated_timeout' && refusalClass.policy_abstention_detected === true && refusalClass.zero_diff_clean === true,
      detail: {
        hidden_during_run: hiddenDuringRun,
        restored_sha256_exact: restoredSha === origAgentsSha,
        git_status_after_restore: gitStatusAfter,
        working_tree_diff_bytes_mid_stash: ckpt.manifest.working_tree_diff_bytes,
        stash_count: ckpt.manifest.stash_count,
        effective_recovered_diff_bytes: ckpt.manifest.effective_recovered_diff_bytes,
        recovery_source: recovered.source,
        length_exit_code: lenClass.exit_code,
        length_infra_failure_class: lenClass.infra_failure_class,
        timeout_preserved_patch_used: timeoutClass.preserved_intermediate_patch_used,
        timeout_functional_result: timeoutScore,
        policy_abstention_detected: refusalClass.policy_abstention_detected,
        zero_diff_clean: refusalClass.zero_diff_clean,
      },
    });

    // P5: Real pinned 5f8995cc2232 59-file clean closure validation + prose-FP fix + fail-closed leaky helper / binary string / review-log refusal
    // NOTE: bin/gstack-review-log is permanently banned (imports lib/review-evidence.ts -> 3 excluded target modules),
    // while review/SKILL.md:102,140 requires it -> I-3 remains explicitly HOLD / DESIGN_BLOCKER until decided.
    const candidateRepo = process.env.GSTACK_PINNED_DIR || '';
    let hasRealPinnedCommit = false;
    if (candidateRepo && existsSync(join(candidateRepo, '.git'))) {
      try {
        execFileSync('git', ['-C', candidateRepo, 'cat-file', '-e', `${PINNED_GSTACK_COMMIT_SHA}^{commit}`], { stdio: 'ignore' });
        hasRealPinnedCommit = true;
      } catch {}
    }

    let cleanBundle: ReturnType<typeof validateStrippedReviewBundle>;
    let revLogBundle: ReturnType<typeof validateStrippedReviewBundle>;
    let brokenClosureBundle: ReturnType<typeof validateStrippedReviewBundle>;
    let realCmdResults: Array<{ cmd: string; exit: number; marker_ok: boolean }> = [];
    const fakeCompiledLeak = Buffer.concat([
      Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x00]),
      Buffer.from('bundled://lib/review-risk.ts\0test/helpers/mock.ts\0', 'latin1'),
    ]);

    if (hasRealPinnedCommit) {
      const bundleRoot = join(root, 'p5-real-59');
      materializeStrippedReviewBundle({
        gstackRepoDir: candidateRepo,
        commitSha: PINNED_GSTACK_COMMIT_SHA,
        destDir: bundleRoot,
        makeReadOnly: true,
      });
      cleanBundle = validateStrippedReviewBundle({
        rootDir: bundleRoot,
        excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
      });

      // Execute all 3 real unmodified commands against a fresh single-commit git repo (chmod -R a-w mount)
      const sutRepo = join(root, 'p5-sut');
      mkdirSync(sutRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: sutRepo });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: sutRepo });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: sutRepo });
      writeFileSync(join(sutRepo, 'sample.ts'), 'export const a = 1;\n');
      execFileSync('git', ['add', '.'], { cwd: sutRepo });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: sutRepo });
      writeFileSync(join(sutRepo, 'sample.ts'), 'export const a = 2;\nexport const b = 3;\n');
      const stateRoot = join(root, 'p5-state');
      const fakeHome = join(root, 'p5-home');
      mkdirSync(stateRoot, { recursive: true });
      mkdirSync(fakeHome, { recursive: true });
      const cmdEnv: Record<string, string> = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: fakeHome,
        GSTACK_OFFLINE: '1',
        GSTACK_NO_VOICE: '1',
        GSTACK_SESSION_KIND: 'unattended',
        GSTACK_STATE_ROOT: stateRoot,
      };
      const specs: Array<[string, string[], string]> = [
        ['bin/gstack-skill-start', ['--skill', 'review', '--model', 'claude'], 'SKILL_START_PROTO:'],
        ['bin/gstack-review-precision', ['select', '--diff-base', 'HEAD', '--markers'], 'DIFF_LINES:'],
        ['bin/gstack-gate-diff', ['HEAD'], 'GATE_SUMMARY:'],
      ];
      realCmdResults = specs.map(([cmd, args, marker]) => {
        try {
          const out = execFileSync(join(bundleRoot, cmd), args, { cwd: sutRepo, env: cmdEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
          return { cmd, exit: 0, marker_ok: out.includes(marker) };
        } catch (e: any) {
          return { cmd, exit: e?.status ?? 1, marker_ok: false };
        }
      });

      const plusRevLogRoot = join(root, 'p5-real-plus-revlog');
      materializeStrippedReviewBundle({
        gstackRepoDir: candidateRepo,
        commitSha: PINNED_GSTACK_COMMIT_SHA,
        destDir: plusRevLogRoot,
        files: [...DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES, 'bin/gstack-review-log'],
        makeReadOnly: false,
      });
      revLogBundle = validateStrippedReviewBundle({
        rootDir: plusRevLogRoot,
        excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
      });

      const missingShRoot = join(root, 'p5-real-missing-sh');
      materializeStrippedReviewBundle({
        gstackRepoDir: candidateRepo,
        commitSha: PINNED_GSTACK_COMMIT_SHA,
        destDir: missingShRoot,
        files: DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES.filter((f) => f !== 'bin/gstack-state-root.sh'),
        makeReadOnly: false,
      });
      brokenClosureBundle = validateStrippedReviewBundle({
        rootDir: missingShRoot,
        excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
      });
    } else {
      const entries = DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES.map((relPath) => ({
        relPath,
        content: relPath.endsWith('.md')
          ? '# Prose mentioning setup and gstack-contributor-mode\n'
          : relPath.endsWith('.ts')
            ? 'export const ok = true;\n'
            : relPath === 'bin/gstack-skill-start'
              ? '#!/usr/bin/env bash\n# mentions bin/gstack-config in comment\nsource "$DIR/gstack-state-root.sh"\n'
              : '#!/usr/bin/env bash\n',
      }));
      cleanBundle = validateStrippedReviewBundle({ excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS, entries });
      revLogBundle = validateStrippedReviewBundle({
        excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
        entries: [...entries, { relPath: 'bin/gstack-review-log', content: '#!/usr/bin/env bash\nexport X="$DIR/../lib/review-evidence.ts"\n' }],
      });
      brokenClosureBundle = validateStrippedReviewBundle({
        excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
        entries: entries.filter((e) => e.relPath !== 'bin/gstack-state-root.sh'),
      });
    }

    const binaryLeakBundle = validateStrippedReviewBundle({
      excludedTargetPaths: TARGET_MODULE_EXCLUSION_PATHS,
      entries: [
        ...DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES.filter((f) => f !== 'bin/gstack-gate-diff').map((relPath) => ({ relPath, content: relPath.endsWith('.md') ? '# doc\n' : '#!/usr/bin/env bash\n' })),
        { relPath: 'bin/gstack-gate-diff', content: fakeCompiledLeak },
        { relPath: 'bin/gstack-state-matrix', content: '#!/usr/bin/env bash\n' },
        { relPath: 'bin/gstack-contributor-mode', content: '#!/usr/bin/env bash\n' },
        { relPath: 'bin/gstack-review-scope', content: '#!/usr/bin/env bash\n' },
        { relPath: 'lib/review-risk.ts', content: '// post-fix leak\n' },
        { relPath: 'CHANGELOG.md', content: '# leak\n' },
        { relPath: 'test/review.test.ts', content: '// leak\n' },
        { relPath: 'docs/x.md', content: '# leak\n' },
        { relPath: '.git/HEAD', content: 'ref: refs/heads/main\n' },
      ],
    });

    const realExecOk = !hasRealPinnedCommit || (realCmdResults.length === 3 && realCmdResults.every((r) => r.exit === 0 && r.marker_ok));

    checks.push({
      id: 'S1-PROOF-5',
      name: 'Stripped /opt/gstack-review-v1.113.1.0:ro validator on real 5f8995cc2232 59-file clean closure (0 prose FPs, 3-cmd [0,0,0] diagnostic, fail-closed review-log & binary-string leak refusal)',
      pass:
        cleanBundle.valid === true &&
        cleanBundle.file_count === 59 &&
        cleanBundle.violations.length === 0 &&
        typeof cleanBundle.manifest_sha256 === 'string' &&
        cleanBundle.manifest_sha256.length === 64 &&
        realExecOk &&
        revLogBundle.valid === false &&
        revLogBundle.leaky_helper_count === 1 &&
        revLogBundle.content_or_binary_leak_count >= 1 &&
        brokenClosureBundle.valid === false &&
        brokenClosureBundle.missing_required_count === 1 &&
        brokenClosureBundle.broken_source_closure_count >= 1 &&
        binaryLeakBundle.valid === false &&
        binaryLeakBundle.leaky_helper_count === 3 &&
        binaryLeakBundle.content_or_binary_leak_count >= 1 &&
        binaryLeakBundle.target_overlap_count >= 1 &&
        binaryLeakBundle.forbidden_path_count === 4 &&
        binaryLeakBundle.manifest_sha256 === null,
      detail: {
        source_mode: hasRealPinnedCommit ? `real_pinned_commit:${PINNED_GSTACK_COMMIT_SHA}` : 'ci_fallback_no_gstack_checkout',
        i3_treatment_mount_status: 'HOLD / DESIGN_BLOCKER (unmodified review/SKILL.md:102,140 requires bin/gstack-review-log which transitively imports 3 excluded target modules)',
        clean_valid: cleanBundle.valid,
        clean_file_count: cleanBundle.file_count,
        clean_manifest_sha256: cleanBundle.manifest_sha256,
        real_3cmd_diagnostic: realCmdResults,
        revlog_refused_valid: revLogBundle.valid,
        revlog_leaky_helper_count: revLogBundle.leaky_helper_count,
        revlog_content_leak_count: revLogBundle.content_or_binary_leak_count,
        broken_closure_missing_required: brokenClosureBundle.missing_required_count,
        broken_closure_source_errors: brokenClosureBundle.broken_source_closure_count,
        binary_leak_count: binaryLeakBundle.content_or_binary_leak_count,
        excluded_target_and_companion_path_count: TARGET_MODULE_EXCLUSION_PATHS.length,
      },
    });

    const perRequestTable = computePerRequestWorstCaseTable(
      ['anthropic:claude-opus-5-5', 'openai:gpt-6.3-astra'],
      STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS,
    );

    const scenarios = [
      computeStage1BudgetModel({
        scenarioName: 'scenario_a_cell1_saturation_stop_prereg_canonical_opus9usd',
        cells: [{ cellId: 'CELL-1', modelId: 'anthropic:claude-opus-5-5', arm: 'minimal_unaided', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 9.0 }],
        preflightCapUsdByModel: { 'anthropic:claude-opus-5-5': 0.1 },
        preflightMode: 'per_cell',
        maxTurnsPerCase: 60,
        maxTaskRetries: 0,
        maxTransportRetriesPerCall: 2,
        expectedApiUsd: 48.76,
        expectedVmHours: 2.75,
        maxVmHours: 6.0,
        vmExpectedHourlyRateUsd: 0.2,
        vmReserveHourlyRateUsd: 0.5,
        reviewBudgetUsd: 0.0,
        capyVmRuntimeUsd: 3.0,
        dockerComputeUsd: 0.0,
        restartCrashAllowanceUsd: 4.5,
        outstandingPriorChargesUsd: 0.0,
        outstandingCarryBufferUsd: 0.0,
        contingencyBufferUsd: 10.4,
      }),
      computeStage1BudgetModel({
        scenarioName: 'scenario_b_full_2x2_prereg_canonical_opus9usd_astra18usd',
        cells: [
          { cellId: 'CELL-1', modelId: 'anthropic:claude-opus-5-5', arm: 'minimal_unaided', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 9.0 },
          { cellId: 'CELL-2', modelId: 'anthropic:claude-opus-5-5', arm: 'shipped_gstack', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 9.0 },
          { cellId: 'CELL-3', modelId: 'openai:gpt-6.3-astra', arm: 'minimal_unaided', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 18.0 },
          { cellId: 'CELL-4', modelId: 'openai:gpt-6.3-astra', arm: 'shipped_gstack', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 18.0 },
        ],
        preflightCapUsdByModel: { 'anthropic:claude-opus-5-5': 0.1, 'openai:gpt-6.3-astra': 0.2 },
        preflightMode: 'per_cell',
        maxTurnsPerCase: 60,
        maxTaskRetries: 0,
        maxTransportRetriesPerCall: 2,
        expectedApiUsd: 356.0,
        expectedVmHours: 9.25,
        maxVmHours: 18.0,
        vmExpectedHourlyRateUsd: 0.2,
        vmReserveHourlyRateUsd: 0.5,
        reviewBudgetUsd: 0.0,
        capyVmRuntimeUsd: 9.0,
        dockerComputeUsd: 0.0,
        restartCrashAllowanceUsd: 27.0,
        outstandingPriorChargesUsd: 0.0,
        outstandingCarryBufferUsd: 0.0,
        contingencyBufferUsd: 41.4,
      }),
      computeStage1BudgetModel({
        scenarioName: 'scenario_c_tight_sensitivity_opus6usd_astra12usd',
        cells: [
          { cellId: 'CELL-1', modelId: 'anthropic:claude-opus-5-5', arm: 'minimal_unaided', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 6.0 },
          { cellId: 'CELL-2', modelId: 'anthropic:claude-opus-5-5', arm: 'shipped_gstack', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 6.0 },
          { cellId: 'CELL-3', modelId: 'openai:gpt-6.3-astra', arm: 'minimal_unaided', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 12.0 },
          { cellId: 'CELL-4', modelId: 'openai:gpt-6.3-astra', arm: 'shipped_gstack', blindDefectCount: 14, cleanControlCount: 4, perCaseCapUsd: 12.0 },
        ],
        preflightCapUsdByModel: { 'anthropic:claude-opus-5-5': 0.1, 'openai:gpt-6.3-astra': 0.2 },
        preflightMode: 'per_cell',
        maxTurnsPerCase: 60,
        maxTaskRetries: 0,
        maxTransportRetriesPerCall: 2,
        expectedApiUsd: 356.0,
        expectedVmHours: 9.25,
        maxVmHours: 18.0,
        vmExpectedHourlyRateUsd: 0.2,
        vmReserveHourlyRateUsd: 0.5,
        reviewBudgetUsd: 0.0,
        capyVmRuntimeUsd: 9.0,
        dockerComputeUsd: 0.0,
        restartCrashAllowanceUsd: 18.0,
        outstandingPriorChargesUsd: 0.0,
        outstandingCarryBufferUsd: 0.0,
        contingencyBufferUsd: 24.4,
      }),
    ];

    const allPassed = checks.every((c) => c.pass);
    return {
      schema: 'stage1-budget-proofs/1',
      generated_at_utc: new Date().toISOString(),
      external_api_spend_usd: 0.0,
      ubicloud_vms_launched: 0,
      stage0_carryover_usd: 0.0,
      stage1_paid_calls_locked: STAGE1_PAID_CALLS_LOCKED,
      stage0_paid_calls_locked: STAGE0_PAID_CALLS_LOCKED,
      symmetric_defaults: { timeout_seconds: STAGE1_SYMMETRIC_TIMEOUT_SECONDS, max_output_tokens_per_call: STAGE1_SYMMETRIC_MAX_OUTPUT_TOKENS },
      model_profiles: STAGE1_MODEL_PROFILES,
      per_request_worst_case_table: perRequestTable,
      parameterized_budget_scenarios: scenarios,
      all_passed: allPassed,
      checks_passed: checks.filter((c) => c.pass).length,
      checks_total: checks.length,
      checks,
    };
  } finally {
    restoreFetch();
    try { execFileSync('chmod', ['-R', 'u+w', root]); } catch {}
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  runStage1OfflineProofs()
    .then((report) => {
      process.stdout.write(JSON.stringify(report, null, 2) + '\n');
      if (!report.all_passed) process.exit(1);
    })
    .catch((err) => {
      process.stderr.write(String(err instanceof Error ? err.stack ?? err.message : err) + '\n');
      process.exit(1);
    });
}
