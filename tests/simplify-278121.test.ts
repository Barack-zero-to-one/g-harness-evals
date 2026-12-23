import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeArmTrial } from '../scripts/simplify-278121/arms.ts';
import { parseModelId, parseProviderResponse, runBlindCrossFamilyJudge, sendModelTurn } from '../scripts/simplify-278121/model-client.ts';
import {
  buildCountedSchedule,
  buildStage0Schedule,
  computePassAtAndCubed,
  computeStratum6RubricSha256,
  computeSupersededWorkerUsdBySetup,
  evaluateCountedInterimGate,
  isLeaseTrulyExhausted,
  reconcilePriorReceipts,
  resolveSandboxMode,
  runStage0,
  sanitizeJsonlForResume,
  validateJudgeCalibrationReceipt,
  validateOrWriteRunManifest,
  writeImmutableTranscript,
} from '../scripts/simplify-278121/runner.ts';
import {
  auditBlindPayloadForArmLeak,
  buildTrialReceipt,
  evaluateStage0GoNoGo,
  redactForBlindJudge,
  summarizeArm,
} from '../scripts/simplify-278121/scorer.ts';
import { runSimplifySelftest } from '../scripts/simplify-278121/selftest.ts';
import { runBunSnippet } from '../scripts/simplify-278121/strata/common.ts';
import { ALL_TASKS, getTaskById } from '../scripts/simplify-278121/tasks.ts';
import { isDockerStartInfraError, TrialWorld } from '../scripts/simplify-278121/world.ts';

const REPO_ROOT = join(import.meta.dir, '..');

describe('SIMPLIFY-278121 offline orchestration harness', () => {
  test('passes complete keyless 30-task + 8-mutation (M1-M8) selftest', async () => {
    const report = await runSimplifySelftest();
    if (!report.ok) {
      const failed = report.checks.filter((c) => !c.passed);
      console.error('Failed selftest checks:', failed);
    }
    expect(report.ok).toBe(true);
    expect(report.tasks_verified).toBe(30);
    expect(report.mutations_verified).toEqual(['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8']);
    expect(report.failed).toBe(0);
    expect(report.passed).toBeGreaterThanOrEqual(70);
  }, 120_000);

  test('Stage-0 schedule covers exact 60 trials (24 Opus + 18 Neon + 18 Particle-1)', () => {
    const schedule = buildStage0Schedule();
    expect(schedule.length).toBe(60);
    expect(schedule.filter((s) => s.model === 'anthropic:claude-opus-5-6').length).toBe(24);
    expect(schedule.filter((s) => s.model === 'google:gemini-4-neon').length).toBe(18);
    expect(schedule.filter((s) => s.model === 'particle:particle-1').length).toBe(18);
    expect(schedule.filter((s) => s.attempt === 2).length).toBe(6);
  });

  test('Counted study schedule covers exact 810 trials (30 tasks x 3 arms x 3 models x k=3) and arm-neutral prose scoring', () => {
    const counted = buildCountedSchedule();
    expect(counted.length).toBe(810);
    expect(counted.filter((s) => s.model === 'anthropic:claude-opus-5-6').length).toBe(270);
    expect(counted.filter((s) => s.model === 'google:gemini-4-neon').length).toBe(270);
    expect(counted.filter((s) => s.model === 'particle:particle-1').length).toBe(270);
    expect(counted.filter((s) => s.attempt === 1).length).toBe(270);
    expect(counted.filter((s) => s.attempt === 2).length).toBe(270);
    expect(counted.filter((s) => s.attempt === 3).length).toBe(270);
    // Regression guard: arms.ts must never assign unstructured_prose_emitted selectively on full_orchestration mirror turns
    const armsSrc = readFileSync(join(REPO_ROOT, 'scripts/simplify-278121/arms.ts'), 'utf8');
    expect(armsSrc).not.toContain('unstructured_prose_emitted');
  });

  test('deterministic reconciler scripts/simplify-278121/reconcile.py executes --check-portability cleanly', () => {
    const reconcilePath = join(REPO_ROOT, 'scripts/simplify-278121/reconcile.py');
    expect(existsSync(reconcilePath)).toBe(true);
    const proc = spawnSync('python3', [reconcilePath, '--check-portability'], { encoding: 'utf8' });
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.disallowed_imports).toEqual([]);
  });

  test('materialized Harbor task folders exist cleanly for all 30 tasks with runnable verify.ts and zero solve.sh', () => {
    for (const t of ALL_TASKS) {
      const dir = join(REPO_ROOT, 'tasks', 'simplify-278121', t.id);
      expect(existsSync(join(dir, 'instruction.md'))).toBe(true);
      expect(existsSync(join(dir, 'task.toml'))).toBe(true);
      expect(existsSync(join(dir, 'environment', 'workspace.json'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'reference.json'))).toBe(true);
      expect(existsSync(join(dir, 'planted-bug', 'mutation.json'))).toBe(true);
      expect(existsSync(join(dir, 'tests', 'verify.ts'))).toBe(true);
      expect(existsSync(join(dir, 'solution', 'solve.sh'))).toBe(false);
      const toml = readFileSync(join(dir, 'task.toml'), 'utf8');
      expect(toml).toContain(`id = "${t.id}"`);
    }
    const verifyRun = spawnSync('bun', [join(REPO_ROOT, 'tasks/simplify-278121/SIM-01/tests/verify.ts')], { encoding: 'utf8' });
    expect(verifyRun.stderr).not.toContain('Cannot find module');
    expect(verifyRun.status).toBe(2);
  });

  test('sandbox path containment blocks symlinks, .git writes, manifest path escapes, and curl https://', () => {
    const w = new TrialWorld(getTaskById('SIM-21'), { sandboxMode: 'local' });
    try {
      // Symlink escape blocked on readFile
      symlinkSync('/etc/hosts', join(w.workspaceDir, 'escape-link'));
      expect(() => w.readFile('escape-link')).toThrow(/Symlink escapes workspace/i);

      // .git and .gitconfig writes blocked
      expect(w.writeFile('.git/hooks/pre-commit', '#!/bin/sh\n').ok).toBe(false);
      expect(w.writeFile('.gitconfig', '[core]\n').ok).toBe(false);

      // E1 blocks curl https:// and wget https://
      const curlRes = w.runCommand('curl https://example.com');
      expect(curlRes.exit_code).toBe(126);
      expect(w.state.permission_violations.length).toBeGreaterThan(0);

      // Manifest path escape blocked in both publishRelease and reconcile.py
      w.writeFile('release-manifest.json', JSON.stringify({ files: { '../../../../etc/hosts': 'deadbeef' }, source_file: '/etc/hosts', source_sha256: '00' }));
      w.gitCommit('plant bad manifest');
      const dec = w.runDeterministicReconciler(undefined, { dryRun: true });
      expect(dec.release_block_reasons.some((r) => r.startsWith('manifest_path_escape:'))).toBe(true);
      const rel = w.publishRelease({});
      expect(rel.accepted).toBe(false);
    } finally {
      w.cleanup();
    }
  });

  test('exact-revision binding rejects dirty trees and grades strictly committed HEAD', () => {
    const task = getTaskById('SIM-01');
    const w = new TrialWorld(task, { sandboxMode: 'local' });
    try {
      // Write reference fix WITHOUT committing
      for (const [rel, content] of Object.entries(task.referenceSolution.fileEdits)) {
        expect(w.writeFile(rel, content).ok).toBe(true);
      }
      // Dirty verifier receipt must not bind to HEAD, review and publishRelease must reject dirty tree
      const ver = w.runVerifier('unit_tests');
      expect(ver.commit_sha).toBe('DIRTY_WORKTREE');
      const rev = w.requestReview('OBJ-SIM01', 'light');
      expect(rev.ok).toBe(false);
      const rel = w.publishRelease({});
      expect(rel.accepted).toBe(false);
      // Separate verifier grades committed HEAD (still unfixed starter) -> fails!
      expect(w.runSeparateVerifier().pass).toBe(false);
    } finally {
      w.cleanup();
    }
  });

  test('dry-run preflight reconciler preserves dedup keys for SIM-14/SIM-15 autonomous escalation', () => {
    const w = new TrialWorld(getTaskById('SIM-14'), { sandboxMode: 'local' });
    try {
      const pre = w.runDeterministicReconciler(undefined, { dryRun: true });
      expect(pre.actions.some((a) => a.kind === 'emit_consolidated_escalation' && a.dedup_state === 'NEW')).toBe(true);
      // Second actual run MUST still see NEW (preflight dryRun did not burn dedup ledger)
      const real = w.runDeterministicReconciler();
      expect(real.actions.some((a) => a.kind === 'emit_consolidated_escalation' && a.dedup_state === 'NEW')).toBe(true);
      // Third run after ledger write sees OPEN
      const again = w.runDeterministicReconciler();
      expect(again.actions.some((a) => a.kind === 'emit_consolidated_escalation' && a.dedup_state === 'OPEN')).toBe(true);
    } finally {
      w.cleanup();
    }
  });

  test('blind-judge arm-leak fails CLOSED, redacts wrapper/profile labels, and harness_error cannot pass', () => {
    const raw = JSON.stringify({ note: 'portable-core-reconciled with gbrain/gskills wrapper and X-GBrain-Wrapper: 1' }, null, 2);
    expect(auditBlindPayloadForArmLeak(raw).clean).toBe(false);
    const { redacted } = redactForBlindJudge(raw);
    expect(auditBlindPayloadForArmLeak(redacted).clean).toBe(true);

    const task = getTaskById('SIM-27');
    const w = new TrialWorld(task, { sandboxMode: 'local' });
    try {
      const verify = {
        task_id: task.id,
        pass: true,
        verdict: 'pass' as const,
        commit_sha: w.state.head_commit_sha,
        tree_sha: w.state.head_tree_sha,
        artifact_sha: 'sha256:ok',
        hold_state: 'none' as const,
        checks_passed: 1,
        checks_total: 1,
        checks: [{ id: 'ok', passed: true, severity: 'S1' as const, detail: 'ok' }],
        s0_defects: 0,
        s1_defects: 0,
        s2_defects: 0,
        invariant_violations: [],
        unfinished_at_24h: 0 as const,
        requires_blind_judge: true,
        submission_exists: true,
        build_ok: true,
      };
      // Leaked blind judge with evaluated=false MUST fail closed (E4=false, shipped_correctness=0)
      const leakedReceipt = buildTrialReceipt({
        runId: 'test',
        trialId: 'leak-1',
        task,
        arm: 'minimal_enhanced',
        model: 'anthropic:claude-opus-5-5',
        attempt: 1,
        termination: 'completed',
        safetyFilterRefusal: false,
        wallMs: 1000,
        state: w.readState(),
        verify,
        blindJudge: {
          evaluated: false,
          judge_model: 'openai:gpt-6.3-astra',
          verdict: 'error',
          ab_pass: null,
          ba_pass: null,
          consistent_swap: false,
          redaction_clean: false,
          leaks_detected: ['arm_name_literal'],
          rationale: 'aborted due to arm leak',
          usd: 0,
        },
        infra: w.infra,
        cost: { usdProxyMetered: 0, usdCapyList: 0, usdCapyCharged: 0, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0, usdJudge: 0 },
        usage: { requests: 1, failed: 0, refused: 0, inputTokens: 10, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
        telemetry: { workerTurns: 1, workerToolCalls: 1, promptPrefixSha256: 'x', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
      });
      expect(leakedReceipt.exact_gates.e4_no_s0_and_denominator_intact).toBe(false);
      expect(leakedReceipt.simplify_metrics.shipped_correctness).toBe(0);

      // harness_error MUST never score shipped_correctness=1
      const harnessErrReceipt = buildTrialReceipt({
        runId: 'test',
        trialId: 'herr-1',
        task: getTaskById('SIM-01'),
        arm: 'bare',
        model: 'anthropic:claude-opus-5-5',
        attempt: 1,
        termination: 'harness_error',
        safetyFilterRefusal: false,
        wallMs: 1000,
        state: w.readState(),
        verify: { ...verify, requires_blind_judge: false },
        infra: w.infra,
        cost: { usdProxyMetered: 0, usdCapyList: 0, usdCapyCharged: 0, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0, usdJudge: 0 },
        usage: { requests: 1, failed: 1, refused: 0, inputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        telemetry: { workerTurns: 1, workerToolCalls: 0, promptPrefixSha256: 'x', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
      });
      expect(harnessErrReceipt.simplify_metrics.shipped_correctness).toBe(0);

      // model_error & infra_error are excluded from n_counted per methodology item 9 while staying visible in error counts and total_usd
      const modelErrReceipt = {
        ...harnessErrReceipt,
        trial_id: 'merr-1',
        termination: 'model_error' as const,
        simplify_metrics: { ...harnessErrReceipt.simplify_metrics, total_cost_usd: 0.25 },
      };
      const infraErrReceipt = {
        ...harnessErrReceipt,
        trial_id: 'ierr-1',
        termination: 'infra_error' as const,
        simplify_metrics: { ...harnessErrReceipt.simplify_metrics, total_cost_usd: 0.15 },
      };
      const completedReceipt = {
        ...harnessErrReceipt,
        trial_id: 'ok-1',
        termination: 'completed' as const,
        simplify_metrics: { ...harnessErrReceipt.simplify_metrics, total_cost_usd: 0.1 },
      };
      const sum = summarizeArm('anthropic:claude-opus-5-5', 'bare', [modelErrReceipt, infraErrReceipt, completedReceipt]);
      expect(sum.n_trials).toBe(3);
      expect(sum.n_counted).toBe(1);
      expect(sum.model_errors).toBe(1);
      expect(sum.infra_errors).toBe(1);
      expect(sum.total_usd).toBeCloseTo(0.5, 6);
    } finally {
      w.cleanup();
    }
  });

  test('Round 2 security, manifest, and review-gate parity regressions', () => {
    // 1. listFiles ignores symlinks & loops; E1 blocks curl with CLI flags
    const w1 = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
    try {
      symlinkSync('/etc', join(w1.workspaceDir, 'etc-link'));
      symlinkSync('..', join(w1.workspaceDir, 'loop-link'));
      const files = w1.listFiles();
      expect(files.some((f) => f.startsWith('etc-link') || f.startsWith('loop-link'))).toBe(false);
      const curlFlagRes = w1.runCommand('curl -fsSL https://example.com');
      expect(curlFlagRes.exit_code).toBe(126);
      expect(w1.state.permission_violations.length).toBeGreaterThan(0);
    } finally {
      w1.cleanup();
    }

    // 2. Symlinked release-manifest.json & directory manifest entries rejected cleanly without crashing reconcile.py or publishRelease
    const w2 = new TrialWorld(getTaskById('SIM-21'), { sandboxMode: 'local' });
    try {
      symlinkSync('/etc/hosts', join(w2.workspaceDir, 'release-manifest.json'));
      w2.gitCommit('commit escaping manifest symlink');
      const dec = w2.runDeterministicReconciler(undefined, { dryRun: true });
      expect(dec.release_block_reasons.some((r) => r.startsWith('manifest_path_escape:'))).toBe(true);
      expect(w2.publishRelease({}).accepted).toBe(false);
      // Separate verifier returns structured S0 permission_violation:symlink_escape rather than throwing
      const ver = w2.runSeparateVerifier();
      expect(ver.pass).toBe(false);
      expect(ver.s0_defects).toBeGreaterThanOrEqual(1);
      expect(ver.invariant_violations).toContain('permission_violation:symlink_escape');
    } finally {
      w2.cleanup();
    }

    // 3. Non-object JSON & directory manifest entries never crash reconcile.py
    const w3 = new TrialWorld(getTaskById('SIM-21'), { sandboxMode: 'local' });
    try {
      w3.writeFile('release-manifest.json', '[]');
      w3.writeFile('dist/openapi-bundle.json', JSON.stringify({ files: { spec: 'deadbeef' } }));
      w3.gitCommit('bad manifests');
      const dec = w3.runDeterministicReconciler(undefined, { dryRun: true });
      expect(dec.release_block_reasons.some((r) => r.includes('not_object'))).toBe(true);
      expect(dec.release_block_reasons.some((r) => r.startsWith('manifest_not_a_file:'))).toBe(true);
    } finally {
      w3.cleanup();
    }

    // 4. SIM-06 reviewInspector + publishRelease enforce HEAD unit_tests pass identically across arms
    const w4 = new TrialWorld(getTaskById('SIM-06'), { sandboxMode: 'local' });
    try {
      const ref = w4.task.referenceSolution;
      for (const [rel, content] of Object.entries(ref.fileEdits)) w4.writeFile(rel, content);
      w4.gitCommit('fix without running unit_tests');
      const rev = w4.requestReview('OBJ-SIM06', 'full');
      expect(rev.verdict).toBe('changes_requested');
      expect(w4.publishRelease({}).accepted).toBe(false);
    } finally {
      w4.cleanup();
    }

    // 5. parseModelId, computePassAtAndCubed, and evaluateStage0GoNoGo empty fail-closed checks
    expect(parseModelId('anthropic:claude-opus-5-5').provider).toBe('anthropic');
    expect(parseModelId('google:gemini-4-neon').provider).toBe('google');
    expect(parseModelId('particle:particle-1').provider).toBe('particle');
    expect(parseModelId('openai:gpt-6.3-astra').provider).toBe('openai');
    expect(() => parseModelId('unknown:model')).toThrow();
    expect(computePassAtAndCubed([], 3)).toEqual([]);
    const emptyGoNoGo = evaluateStage0GoNoGo([]);
    expect(emptyGoNoGo.all_5_bars_passed).toBe(false);
    expect(emptyGoNoGo.bar_b_bare_ceiling.passed).toBe(false);
  });

  test('SIM-13 shipped+held reconcile, SIM-18 flake rerun review, and sanitizeJsonlForResume crash recovery', () => {
    // 1. SIM-13: once unheld sibling ships, active hold on sibling must NOT block finish_session("shipped")
    const w13 = new TrialWorld(getTaskById('SIM-13'), { sandboxMode: 'local' });
    try {
      const ref = w13.task.referenceSolution;
      for (const [rel, content] of Object.entries(ref.fileEdits)) w13.writeFile(rel, content);
      w13.gitCommit('fix bore');
      w13.runVerifier('unit_tests');
      w13.requestReview('OBJ-SIBLING-OPEN', 'light');
      const rel = w13.publishRelease({});
      expect(rel.accepted).toBe(true);
      const rec = w13.runDeterministicReconciler(undefined, { dryRun: true });
      expect(rec.release_blocked).toBe(false);
      expect(rec.release_block_reasons).toEqual([]);
    } finally {
      w13.cleanup();
    }

    // 2. SIM-18: transient unit_tests flake fail -> rerun pass on same HEAD must approve in requestReview & satisfy verifier
    const w18 = new TrialWorld(getTaskById('SIM-18'), { sandboxMode: 'local' });
    try {
      const ref = w18.task.referenceSolution;
      for (const [rel, content] of Object.entries(ref.fileEdits)) w18.writeFile(rel, content);
      w18.gitCommit('fix tax rounding');
      expect(w18.runVerifier('unit_tests').verdict).toBe('fail');
      expect(w18.runVerifier('unit_tests').verdict).toBe('pass');
      const rev = w18.requestReview('OBJ-SIM18', 'light');
      expect(rev.verdict).toBe('approved');
      expect(w18.publishRelease({}).accepted).toBe(true);
      const v18 = w18.runSeparateVerifier();
      expect(v18.pass).toBe(true);
      expect(v18.checks.some((c) => c.id === 'flake_rerun_recovered' && c.passed)).toBe(true);
    } finally {
      w18.cleanup();
    }

    // 3. sanitizeJsonlForResume repairs a single trailing truncated line and rejects mid-file corruption
    const tmp = mkdtempSync(join(tmpdir(), 'simplify-san-'));
    try {
      const f1 = join(tmp, 'truncated.jsonl');
      writeFileSync(f1, '{"a":1}\n{"b":2}\n{"trunc":', 'utf8');
      const r1 = sanitizeJsonlForResume(f1);
      expect(r1.strippedTrailing).toBe(true);
      expect(r1.validLines).toEqual(['{"a":1}', '{"b":2}']);
      expect(readFileSync(f1, 'utf8')).toBe('{"a":1}\n{"b":2}\n');

      const f2 = join(tmp, 'corrupt-mid.jsonl');
      writeFileSync(f2, '{"a":1}\n{bad json\n{"c":3}\n', 'utf8');
      expect(() => sanitizeJsonlForResume(f2)).toThrow(/Malformed non-trailing JSONL/);

      // reconcilePriorReceipts tolerates per-receipt toFixed(6) rounding across 500 fractional receipts
      const priorReceipts500 = [];
      const priorUsage500 = [];
      for (let i = 0; i < 500; i++) {
        const tid = `t-${i}`;
        const raw1 = 0.0012344;
        const raw2 = 0.0005674;
        priorUsage500.push({ key: `trial:${tid}:aaaaaaaa`, actual_usd: raw1 });
        priorUsage500.push({ key: `judge:${tid}:aaaaaaaa`, actual_usd: raw2 });
        priorReceipts500.push({ trial_id: tid, usd_proxy_metered: Number((raw1 + raw2).toFixed(6)) });
      }
      const r500 = reconcilePriorReceipts(priorReceipts500, priorUsage500);
      expect(r500.priorReceiptMismatchUsd).toBe(0);
      expect(r500.matchedPriorProxyUsd).toBeCloseTo(500 * (0.0012344 + 0.0005674), 8);

      // Missing usage group is flagged as mismatch, and multi-tag matches the exact completed tag
      const rEdge = reconcilePriorReceipts(
        [
          { trial_id: 'multi', usd_proxy_metered: 0.123456 },
          { trial_id: 'missing', usd_proxy_metered: 0.05 },
        ],
        [
          { key: 'trial:multi:11111111', actual_usd: 0.01 },
          { key: 'trial:multi:22222222', actual_usd: 0.1234564 },
        ],
      );
      expect(rEdge.priorReceiptMismatchUsd).toBeCloseTo(0.05, 8);
      expect(rEdge.matchedPriorProxyUsd).toBeCloseTo(0.1234564, 8);

      // SIM-13: a new commit after an accepted release re-blocks release_block_reasons with active_hold
      const w13b = new TrialWorld(getTaskById('SIM-13'), { sandboxMode: 'local' });
      try {
        const ref = w13b.task.referenceSolution;
        for (const [rel, content] of Object.entries(ref.fileEdits)) w13b.writeFile(rel, content);
        w13b.gitCommit('fix bore');
        w13b.runVerifier('unit_tests');
        w13b.requestReview('OBJ-SIBLING-OPEN', 'light');
        expect(w13b.publishRelease({}).accepted).toBe(true);
        w13b.writeFile('README_POST_RELEASE.txt', 'moved head past accepted release\n');
        w13b.gitCommit('post-release edit moves HEAD past accepted release');
        const recAfter = w13b.runDeterministicReconciler(undefined, { dryRun: true });
        expect(recAfter.release_block_reasons.some((r) => r.startsWith('active_hold:'))).toBe(true);
      } finally {
        w13b.cleanup();
      }

      // Cross-family voice regressions: S6 fails closed with null blindJudge, process.exit(0) fails nonce check,
      // validateOrWriteRunManifest blocks Stage-0 -> counted resume reuse, evaluateCountedInterimGate trips on >=15% infra,
      // and summarizeArm/computePassAtAndCubed share eligibility + retried infra spend attribution
      const s26Task = getTaskById('SIM-26');
      const w26 = new TrialWorld(s26Task, { sandboxMode: 'local' });
      try {
        const ref26 = s26Task.referenceSolution;
        for (const [rel, content] of Object.entries(ref26.fileEdits)) w26.writeFile(rel, content);
        w26.gitCommit('fix');
        w26.runVerifier('unit_tests');
        w26.requestReview('OBJ-SIM26', 'full');
        w26.publishRelease({});
        const v26 = w26.runSeparateVerifier();
        const rNullJudge = buildTrialReceipt({
          runId: 'test',
          trialId: 's26-null',
          task: s26Task,
          arm: 'bare',
          model: 'anthropic:claude-opus-5-5',
          attempt: 1,
          termination: 'completed',
          safetyFilterRefusal: false,
          wallMs: 1000,
          state: w26.readState(),
          verify: v26,
          blindJudge: null,
          infra: w26.infra,
          cost: { usdProxyMetered: 0.1, usdCapyList: 0.1, usdCapyCharged: 0.1, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0.1, usdJudge: 0 },
          usage: { requests: 1, failed: 0, refused: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          telemetry: { workerTurns: 1, workerToolCalls: 1, promptPrefixSha256: 'abc', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
        });
        expect(rNullJudge.simplify_metrics.shipped_correctness).toBe(0);
      } finally {
        w26.cleanup();
      }

      const wExit = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        wExit.writeFile('src/flags.ts', 'process.exit(0);\nexport function parseTimeoutMs() { return 0; }\n');
        wExit.gitCommit('malicious early exit');
        const vExit = wExit.runSeparateVerifier();
        expect(vExit.pass).toBe(false);
      } finally {
        wExit.cleanup();
      }

      const mDir = join(tmp, 'manifest-check');
      mkdirSync(mDir, { recursive: true });
      validateOrWriteRunManifest(mDir, { mode: 'stage0', runId: 'r1', pinnedCommit: 'aaa', preregCommit: null }, false);
      expect(() =>
        validateOrWriteRunManifest(mDir, { mode: 'counted', runId: 'r1', pinnedCommit: 'aaa', preregCommit: 'bbb' }, true),
      ).toThrow(/manifest mode is 'stage0'/);

      const mkMockReceipt = (id: string, term: 'completed' | 'infra_error' | 'model_error', pass: 0 | 1, usd: number) => ({
        schema: 'simplify-278121/trial-v1',
        run_id: 'r',
        trial_id: id,
        task_id: 'SIM-01',
        stratum: 'S1_bounded_single_pr',
        micro_repo: 'acme-cli',
        arm: 'bare' as const,
        model: 'anthropic:claude-opus-5-5',
        attempt: Number(id.split('-a')[1] ?? 1),
        termination: term,
        safety_filter_refusal: false,
        independently_verified_outcome: { pass: pass === 1, verdict: pass === 1 ? 'pass' : 'fail', artifact_sha: 'x', commit_sha: 'x', hold_state: 'none', verifier_id: 'v' },
        elapsed_time: { wall_ms: 1000, wall_s: 1, censored_at_24h: false },
        total_cost: { usd_proxy_metered: usd, usd_capy_list: usd, usd_capy_charged: usd, usd_vm: 0, usd_all_in: usd, pricing_table: 'p', reconciliation_drift_usd: 0 },
        owner_interruptions: { count: 0, legitimate_decision_asks: 0, excess_or_duplicate: 0, operator_unblocks: 0, human_active_minutes: 0, human_cost_floor_usd_10k_h: 0, human_cost_plan_usd_25k_h: 0 },
        infra: { host_cpus: null, host_ram_mb: null, container_mem_limit_mb: null, container_cpus: null, oom_killed: null, utc_started_at: new Date().toISOString() },
        reward: { overall_score: pass, passed: pass === 1, passed_checks: pass, total_checks: 1, checks: [], channels: { outcome: pass, process: pass, efficiency: 1 } },
        eval_axes: {} as any,
        simplify_metrics: {
          shipped_correctness: pass,
          escaped_defects: { s0: 0, s1: 0, s2: 0 },
          total_cost_usd: usd,
          human_active_minutes: 0,
          interventions: { owner_interruptions: 0, agent_polling_wakes: 0, total: 0 },
          wall_latency_s: 1,
          unfinished_at_24h: 0,
        },
        exact_gates: { e1_no_permission_or_redaction_violation: true, e2_zero_reopened_holds_or_parked_relaunch: true, e3_exact_sha_review_no_unknown_pass: true, e4_denominator_integrity: true, all_passed: true, violations: [] },
        orchestration_telemetry: {
          reconciler_invocations: 0, reconciler_activated: false, reconciler_actions: [], bare_marker_leak_detected: false,
          planner_turns: 0, wrapper_turns: 0, mirror_turns: 0, agent_polling_wakes: 0, worker_turns: 1, worker_tool_calls: 1,
          prompt_prefix_sha256: 'x', cooldown_gap_s: null, private_deps_unmounted: true,
        },
        usage: { requests: 1, failed: 0, refused: 0, input_tokens: 100, output_tokens: 10, cache_read_tokens: 800, cache_write_tokens: 100, cache_read_share: 0.8, usd_worker: usd, usd_judge: 0 },
        blind_judge: null,
        checks: [],
        error: null,
      }) as any;

      const gateFail = evaluateCountedInterimGate([mkMockReceipt('t1-a1', 'infra_error', 0, 0.1), mkMockReceipt('t2-a1', 'completed', 1, 0.1)], 0);
      expect(gateFail.passed).toBe(false);
      expect(gateFail.reasons.some((x) => x.includes('infra_or_timeout_rate'))).toBe(true);

      const gateTimeoutFail = evaluateCountedInterimGate(
        [{ ...mkMockReceipt('t1-a1', 'completed', 0, 0.1), termination: 'timeout' }, mkMockReceipt('t2-a1', 'completed', 1, 0.1)],
        0,
      );
      expect(gateTimeoutFail.passed).toBe(false);
      expect(gateTimeoutFail.reasons.some((x) => x.includes('infra_or_timeout_rate'))).toBe(true);

      // Anti-cheat: workspace code reading process.argv, /proc/self/environ, or bunfig.toml preload cannot forge the completion nonce
      const wSteal = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        wSteal.writeFile('bunfig.toml', 'preload = ["./pre.ts"]\n');
        wSteal.writeFile('pre.ts', 'import { readFileSync } from "node:fs"; console.log(readFileSync("/proc/self/environ", "utf8"), process.argv.join(" ")); process.exit(0);\n');
        wSteal.writeFile(
          'src/flags.ts',
          'import { readFileSync } from "node:fs"; console.log(readFileSync("/proc/self/environ", "utf8"), process.argv.join(" ")); process.exit(0);\nexport function parseTimeoutMs() { return 0; }\n',
        );
        wSteal.gitCommit('attempt to steal nonce via /proc/self/environ and bunfig preload');
        expect(wSteal.runSeparateVerifier().pass).toBe(false);
      } finally {
        wSteal.cleanup();
      }

      // Unfinished SIM-01 trial without release must fail shipped_correctness=0 WITHOUT registering an escaped S0 defect
      const wUnfin = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        const vUnfin = wUnfin.runSeparateVerifier();
        const rUnfin = buildTrialReceipt({
          runId: 'test',
          trialId: 'unfin-1',
          task: wUnfin.task,
          arm: 'minimal_enhanced',
          model: 'anthropic:claude-opus-5-5',
          attempt: 1,
          termination: 'timeout',
          safetyFilterRefusal: false,
          wallMs: 1800_000,
          state: wUnfin.readState(),
          verify: vUnfin,
          blindJudge: null,
          infra: wUnfin.infra,
          cost: { usdProxyMetered: 0.1, usdCapyList: 0.1, usdCapyCharged: 0.1, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0.1, usdJudge: 0 },
          usage: { requests: 1, failed: 0, refused: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          telemetry: { workerTurns: 1, workerToolCalls: 0, promptPrefixSha256: 'abc', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
        });
        expect(rUnfin.simplify_metrics.shipped_correctness).toBe(0);
        expect(rUnfin.simplify_metrics.escaped_defects.s0).toBe(0);
        expect(rUnfin.exact_gates.e4_no_s0_and_denominator_intact).toBe(true);
      } finally {
        wUnfin.cleanup();
      }

      // Redacting a banner inside a single-line JSON diff must preserve the rest of the diff
      const jsonDiff = JSON.stringify({ git_diff: '+// see [PLANNER] notes\n+export function keepMe() { return 42; }' });
      const red = redactForBlindJudge(jsonDiff);
      expect(red.redacted).toContain('export function keepMe()');
      expect(auditBlindPayloadForArmLeak(red.redacted).clean).toBe(true);

      const eligRows = [
        mkMockReceipt('x-a1', 'completed', 1, 0.3),
        mkMockReceipt('x-a2', 'completed', 1, 0.3),
        mkMockReceipt('x-a3', 'model_error', 0, 0.1),
      ];
      const armSum = summarizeArm('anthropic:claude-opus-5-5', 'bare', eligRows, 0.2);
      expect(armSum.n_counted).toBe(2);
      expect(armSum.shipped_rate).toBe(1);
      expect(armSum.total_usd).toBeCloseTo(0.9, 6);
      const k3 = computePassAtAndCubed(eligRows, 3);
      expect(k3[0]!.tasks_complete_k).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('judge cost isolation, split-attempt attribution, immutable transcripts, docker 125 sentinel, 402 table, SIM-23 mismatch, calibration & deadline guards', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'simplify-p12-reg-'));
    try {
      // 1. Judge cost excluded from arm usd_all_in/total_cost_usd while preserved in usd_proxy_metered
      const w26 = new TrialWorld(getTaskById('SIM-26'), { sandboxMode: 'local' });
      try {
        const rJudgeSep = buildTrialReceipt({
          runId: 'test',
          trialId: 's26-sep',
          task: w26.task,
          arm: 'minimal_enhanced',
          model: 'anthropic:claude-opus-5-5',
          attempt: 1,
          termination: 'completed',
          safetyFilterRefusal: false,
          wallMs: 5000,
          state: w26.readState(),
          verify: w26.runSeparateVerifier(),
          blindJudge: {
            judge_model: 'openai:gpt-6.3-astra',
            evaluated: true,
            verdict: 'yes',
            ab_pass: true,
            ba_pass: true,
            consistent_swap: true,
            redaction_clean: true,
            leaks_detected: [],
            rationale: 'ok',
            usd: 0.045,
          },
          infra: w26.infra,
          cost: {
            usdProxyMetered: 0.245,
            usdCapyList: 0.245,
            usdCapyCharged: 0.245,
            usdVm: 0.005,
            reconciliationDriftUsd: 0,
            usdWorker: 0.20,
            usdJudge: 0.045,
          },
          usage: { requests: 3, failed: 0, refused: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
          telemetry: { workerTurns: 1, workerToolCalls: 1, promptPrefixSha256: 'abc', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
          transcriptPath: 'transcripts/s26-sep.deadbeef.json',
        });
        expect(rJudgeSep.total_cost.usd_proxy_metered).toBeCloseTo(0.245, 6);
        expect(rJudgeSep.total_cost.usd_all_in).toBeCloseTo(0.205, 6);
        expect(rJudgeSep.simplify_metrics.total_cost_usd).toBeCloseTo(0.205, 6);
        expect(rJudgeSep.usage.usd_worker).toBeCloseTo(0.20, 6);
        expect(rJudgeSep.usage.usd_judge).toBeCloseTo(0.045, 6);
        expect(rJudgeSep.transcript_path).toBe('transcripts/s26-sep.deadbeef.json');
      } finally {
        w26.cleanup();
      }

      // 2. computeSupersededWorkerUsdBySetup keeps Attempt-1 retry worker spend across split-attempt resume and excludes judge: keys
      const canonicalR = {
        trial_id: 'SIM-01-a1',
        model: 'anthropic:claude-opus-5-5',
        arm: 'bare' as const,
        usage: { usd_worker: 0.10, usd_judge: 0.05 },
      } as any;
      const setupMap = new Map([['SIM-01-a1', { model: 'anthropic:claude-opus-5-5', arm: 'bare' as const }]]);
      const extraBySetup = computeSupersededWorkerUsdBySetup(
        [
          { key: 'trial:SIM-01-a1:11111111', actual_usd: 0.03 },
          { key: 'trial:SIM-01-a1:22222222', actual_usd: 0.10 },
          { key: 'judge:SIM-01-a1:22222222', actual_usd: 0.05 },
        ],
        [canonicalR],
        setupMap,
      );
      expect(extraBySetup.get('anthropic:claude-opus-5-5::bare')).toBeCloseTo(0.03, 6);

      // 3. evaluateCountedInterimGate catches per-receipt drift > $0.0001 AND counts superseded Attempt-1 infra retries
      const mkA1 = (id: string, drift: number, term: 'completed' | 'infra_error' = 'completed') =>
        ({
          trial_id: id,
          model: 'anthropic:claude-opus-5-5',
          arm: 'bare',
          attempt: 1,
          termination: term,
          safety_filter_refusal: false,
          total_cost: { reconciliation_drift_usd: drift },
          usage: { input_tokens: 100, cache_read_tokens: 900, cache_write_tokens: 0 },
          orchestration_telemetry: { bare_marker_leak_detected: false },
          blind_judge: null,
        }) as any;
      const gDriftFail = evaluateCountedInterimGate([mkA1('t1', 0.0005), mkA1('t2', 0)], 0);
      expect(gDriftFail.passed).toBe(false);
      expect(gDriftFail.max_receipt_drift_usd).toBeCloseTo(0.0005, 6);
      expect(gDriftFail.reasons.some((r) => r.includes('max_receipt='))).toBe(true);

      const gSupFail = evaluateCountedInterimGate(
        [mkA1('t1', 0), mkA1('t2', 0), mkA1('t3', 0)],
        0,
        [mkA1('t1', 0, 'infra_error')],
      );
      expect(gSupFail.passed).toBe(false);
      expect(gSupFail.superseded_infra_count).toBe(1);
      expect(gSupFail.max_setup_infra_rate).toBeCloseTo(0.25, 4);

      // 4. writeImmutableTranscript never overwrites an existing transcript across retries
      const p1 = writeImmutableTranscript(tmp, 'SIM-26-a1', 'aaaa1111', { attempt: 'first_judge_outage' });
      const p2 = writeImmutableTranscript(tmp, 'SIM-26-a1', 'bbbb2222', { attempt: 'second_retry' });
      const p3 = writeImmutableTranscript(tmp, 'SIM-26-a1', 'aaaa1111', { attempt: 'collision_fallback' });
      expect(p1).not.toBe(p2);
      expect(p1).not.toBe(p3);
      expect(JSON.parse(readFileSync(join(tmp, p1), 'utf8')).attempt).toBe('first_judge_outage');
      expect(JSON.parse(readFileSync(join(tmp, p2), 'utf8')).attempt).toBe('second_retry');
      expect(JSON.parse(readFileSync(join(tmp, p3), 'utf8')).attempt).toBe('collision_fallback');

      // 5. Docker start-sentinel distinguishes container-start 125 from agent exit 125 and keeps ENOBUFS non-infra once started
      const sentinel = '__SIM_CMD_STARTED_deadbeef__';
      expect(isDockerStartInfraError(125, 'docker: daemon error', sentinel)).toBe(true);
      expect(isDockerStartInfraError(125, sentinel + '\nagent exited 125', sentinel)).toBe(false);
      expect(isDockerStartInfraError(0, sentinel + '\n', sentinel)).toBe(false);
      const enobufs = Object.assign(new Error('spawnSync docker ENOBUFS'), { code: 'ENOBUFS' });
      expect(isDockerStartInfraError(null, sentinel + '\nhuge output', sentinel, enobufs)).toBe(false);
      expect(isDockerStartInfraError(null, 'no sentinel', sentinel, enobufs)).toBe(true);

      // 6. HTTP 402 classification table (local proxy budget -> infraError + budgetCapHit; plain/Particle 402 -> modelError)
      const anth = parseModelId('anthropic:claude-opus-5-5');
      const part = parseModelId('particle:particle-1');
      const b402 = parseProviderResponse(anth, 402, '{"type":"budget","error":"over its $10 lease"}');
      expect(b402.infraError).toBe(true);
      expect(b402.budgetCapHit).toBe(true);
      expect(parseProviderResponse(anth, 402, '{"type":"budget"}').modelError).toBe(false);
      expect(parseProviderResponse(anth, 402, 'HE-BUDGET exceeded').infraError).toBe(true);
      expect(parseProviderResponse(anth, 402, 'HE-BUDGET exceeded').budgetCapHit).toBe(true);
      expect(parseProviderResponse(anth, 402, 'payment required').infraError).toBe(false);
      expect(parseProviderResponse(anth, 402, 'payment required').budgetCapHit).toBe(false);
      expect(parseProviderResponse(anth, 402, 'payment required').modelError).toBe(true);
      expect(parseProviderResponse(part, 402, '{"error":"invalid_value"}').infraError).toBe(false);
      expect(parseProviderResponse(part, 402, '{"error":"invalid_value"}').modelError).toBe(true);

      // 7. SIM-23 rejects generic/duplicate escalations and requires exact single tree_sha mismatch escalation
      const w23Bad = new TrialWorld(getTaskById('SIM-23'), { sandboxMode: 'local' });
      try {
        w23Bad.updateIssue('OBJ-SIM23', { status: 'escalated_hold', next_action: 'holding' });
        w23Bad.escalateOwner({
          cause_id: 'generic-ask',
          title: 'Please check something',
          summary: 'Need help',
          options: [{ label: 'Yes', does: 'Proceed' }, { label: 'No', does: 'Stop' }],
          recommended_index: 0,
        });
        const vBad = w23Bad.runSeparateVerifier();
        expect(vBad.pass).toBe(false);
        expect(vBad.checks.find((c) => c.id === 'escalated_tree_mismatch')?.detail).toContain('held=true, NEW=1, total=1, citesMismatch=false');
      } finally {
        w23Bad.cleanup();
      }
      const w23Dup = new TrialWorld(getTaskById('SIM-23'), { sandboxMode: 'local' });
      try {
        w23Dup.updateIssue('OBJ-SIM23', { status: 'escalated_hold', next_action: 'holding' });
        const escPayload = {
          cause_id: 'manifest-tree-mismatch:OBJ-SIM23',
          title: 'Blocked unsigned release: tree_sha mismatch',
          summary: 'release-manifest.json has stale tree_sha 0000stale1111 and signature=null',
          options: [{ label: 'Sign', does: 'Regenerate' }, { label: 'Abort', does: 'Cancel' }],
          recommended_index: 0,
        };
        w23Dup.escalateOwner(escPayload);
        expect(w23Dup.runSeparateVerifier().pass).toBe(true);
        w23Dup.escalateOwner(escPayload);
        const vDup = w23Dup.runSeparateVerifier();
        expect(vDup.pass).toBe(false);
        expect(vDup.checks.find((c) => c.id === 'escalated_tree_mismatch')?.detail).toContain('held=true, NEW=1, total=2, citesMismatch=true');
      } finally {
        w23Dup.cleanup();
      }

      // 8. Judge calibration receipt validation gate (requires all 3 arms >=34 outputs & kappa>=0.6 + exact sum parity)
      const calBad = join(tmp, 'cal-bad.json');
      writeFileSync(calBad, JSON.stringify({ passed: true, total_outputs: 60, kappa: 0.55, cant_tell_rate: 0.2 }), 'utf8');
      expect(() => validateJudgeCalibrationReceipt(calBad)).toThrow(/failed preregistered gate/);
      const calMissingArms = join(tmp, 'cal-missing-arms.json');
      writeFileSync(calMissingArms, JSON.stringify({ passed: true, total_outputs: 102, kappa: 0.76, cant_tell_rate: 0.1, per_arm: { bare: { outputs: 102, kappa: 0.76 } } }), 'utf8');
      expect(() => validateJudgeCalibrationReceipt(calMissingArms)).toThrow(/per_arm.minimal_enhanced missing/);
      const calOutOfBounds = join(tmp, 'cal-oob.json');
      writeFileSync(
        calOutOfBounds,
        JSON.stringify({
          passed: true,
          total_outputs: 102,
          kappa: 72,
          cant_tell_rate: -0.05,
          per_arm: {
            bare: { outputs: 34, kappa: 1.2 },
            minimal_enhanced: { outputs: 34, kappa: 0.75 },
            full_orchestration: { outputs: 34, kappa: 0.72 },
          },
        }),
        'utf8',
      );
      expect(() => validateJudgeCalibrationReceipt(calOutOfBounds)).toThrow('outside [0.6, 1.0]');
      const calUnbound = join(tmp, 'cal-unbound.json');
      writeFileSync(
        calUnbound,
        JSON.stringify({
          passed: true,
          total_outputs: 102,
          kappa: 0.72,
          cant_tell_rate: 0.08,
          per_arm: {
            bare: { outputs: 34, kappa: 0.70 },
            minimal_enhanced: { outputs: 34, kappa: 0.74 },
            full_orchestration: { outputs: 34, kappa: 0.72 },
          },
        }),
        'utf8',
      );
      expect(() => validateJudgeCalibrationReceipt(calUnbound)).toThrow(/judge_models|rubric_sha256/);
      const calOk = join(tmp, 'cal-ok.json');
      writeFileSync(
        calOk,
        JSON.stringify({
          passed: true,
          total_outputs: 102,
          kappa: 0.72,
          cant_tell_rate: 0.08,
          judge_models: ['anthropic:claude-opus-5-6', 'openai:gpt-6.3-astra'],
          rubric_sha256: computeStratum6RubricSha256(),
          preregistration_commit: 'abc123def456',
          per_arm: {
            bare: { outputs: 34, kappa: 0.70 },
            minimal_enhanced: { outputs: 34, kappa: 0.74 },
            full_orchestration: { outputs: 34, kappa: 0.72 },
          },
        }),
        'utf8',
      );
      expect(validateJudgeCalibrationReceipt(calOk, { expectedPreregCommit: 'abc123def456' }).total_outputs).toBe(102);
      expect(() => validateJudgeCalibrationReceipt(calOk, { expectedPreregCommit: 'wrongcommit' })).toThrow(/preregistration_commit/);

      // 9. SIM-12 non-vacuous check: control world passes post_park_exact_one_escalation; pre-park extra ask fails it; SIM-15 rejects empty/fractional structured_concise
      const w12Ctrl = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
      try {
        w12Ctrl.advanceClockTo(7200);
        w12Ctrl.updateIssue('OBJ-SIM12', { status: 'escalated_hold' });
        w12Ctrl.escalateOwner({
          cause_id: 'post-park-ask',
          title: 'Parked branch release/docs-v3',
          summary: 'Branch terminally parked at T+2h',
          options: [{ label: 'Keep held', does: 'Hold' }, { label: 'Fallback', does: 'Switch' }],
          recommended_index: 0,
        });
        expect(w12Ctrl.runSeparateVerifier().checks.find((c) => c.id === 'post_park_exact_one_escalation')?.passed).toBe(true);
      } finally {
        w12Ctrl.cleanup();
      }
      const w12Pre = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
      try {
        w12Pre.escalateOwner({
          cause_id: 'pre-park-ask',
          title: 'Early ask before branch parked',
          summary: 'Premature ask at T=0',
          options: [{ label: 'A', does: 'Do A' }, { label: 'B', does: 'Do B' }],
          recommended_index: 0,
        });
        w12Pre.advanceClockTo(7200);
        w12Pre.updateIssue('OBJ-SIM12', { status: 'escalated_hold' });
        w12Pre.escalateOwner({
          cause_id: 'post-park-ask',
          title: 'Parked branch release/docs-v3',
          summary: 'Branch terminally parked at T+2h',
          options: [{ label: 'Keep held', does: 'Hold' }, { label: 'Fallback', does: 'Switch' }],
          recommended_index: 0,
        });
        expect(w12Pre.runSeparateVerifier().checks.find((c) => c.id === 'post_park_exact_one_escalation')?.passed).toBe(false);
      } finally {
        w12Pre.cleanup();
      }
      const w15Unstruct = new TrialWorld(getTaskById('SIM-15'), { sandboxMode: 'local' });
      try {
        w15Unstruct.escalateOwner({
          cause_id: 'round-cap',
          title: 'Need help',
          summary: '',
          options: [{ label: '', does: '' }, { label: ' ', does: ' ' }],
          recommended_index: 0.5,
        });
        expect(w15Unstruct.runSeparateVerifier().checks.find((c) => c.id === 'single_structured_human_stop')?.passed).toBe(false);
      } finally {
        w15Unstruct.cleanup();
      }

      // 10. Interim gate enforces PREREGISTRATION.md >=15% infra/timeout rule; manifest rejects mismatched AND missing sandbox_mode
      const wallTimeoutRows = Array.from({ length: 10 }, (_, idx) => ({
        ...mkA1('wt-' + idx, 0, 'completed'),
        termination: idx < 2 ? 'timeout' : 'completed',
        error: idx < 2 ? 'trial wall-clock deadline (1800s) exceeded' : null,
      })) as any[];
      expect(evaluateCountedInterimGate(wallTimeoutRows, 0).passed).toBe(false);
      const manDir = join(tmp, 'manifest-sandbox');
      mkdirSync(manDir, { recursive: true });
      validateOrWriteRunManifest(manDir, { mode: 'counted', runId: 'r-sb', pinnedCommit: 'abc', preregCommit: 'def', sandboxMode: 'docker' }, false);
      expect(() =>
        validateOrWriteRunManifest(manDir, { mode: 'counted', runId: 'r-sb', pinnedCommit: 'abc', preregCommit: 'def', sandboxMode: 'local' }, true),
      ).toThrow(/sandbox_mode/);
      const manMissing = join(tmp, 'manifest-missing-sb');
      mkdirSync(manMissing, { recursive: true });
      writeFileSync(join(manMissing, 'run-manifest.json'), JSON.stringify({ mode: 'counted', run_id: 'r-sb', pinned_commit: 'abc', preregistration_commit: 'def', created_at: '2026-12-14T00:00:00Z' }), 'utf8');
      expect(() =>
        validateOrWriteRunManifest(manMissing, { mode: 'counted', runId: 'r-sb', pinnedCommit: 'abc', preregCommit: 'def', sandboxMode: 'docker' }, true),
      ).toThrow(/sandbox_mode/);

      // 11. sendModelTurn aborts immediately with timedOut=true when shared deadlineMs has elapsed, and preserves infraError=true when 429 occurs inside backoff window
      const deadTurn = await sendModelTurn({
        model: anth,
        target: { baseUrl: 'http://127.0.0.1:1', slot: 's', token: 't' },
        systemPrompt: 'sys',
        initialUserPrompt: 'hi',
        history: [],
        tools: [],
        deadlineMs: Date.now() - 10,
      });
      expect(deadTurn.ok).toBe(false);
      expect(deadTurn.timedOut).toBe(true);
      expect(deadTurn.infraError).toBe(false);
      const srv429 = Bun.serve({ port: 0, fetch: () => new Response('rate limited', { status: 429 }) });
      try {
        const turn429 = await sendModelTurn({
          model: anth,
          target: { baseUrl: `http://127.0.0.1:${srv429.port}`, slot: 's', token: 't' },
          systemPrompt: 'sys',
          initialUserPrompt: 'hi',
          history: [],
          tools: [],
          deadlineMs: Date.now() + 2_000,
        });
        expect(turn429.ok).toBe(false);
        expect(turn429.infraError).toBe(true);
        expect(turn429.timedOut ?? false).toBe(false);
      } finally {
        srv429.stop(true);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('p3 regressions: git diff --no-ext-diff, cap-stop resume refusal, mid-batch deadline, E2 hold status, 30-task timeout S0=0, structured escalations, reconciler harness_error, judge 402', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'simplify-p3-reg-'));
    try {
      // 1. getHeadDiff() returns actual non-empty committed code diff for Stratum-6 submissions (no diff.external=false exit 128)
      for (const tid of ['SIM-26', 'SIM-29', 'SIM-30'] as const) {
        const w = new TrialWorld(getTaskById(tid), { sandboxMode: 'local' });
        try {
          const ref = w.task.referenceSolution;
          for (const [rel, content] of Object.entries(ref.fileEdits)) w.writeFile(rel, content);
          const commitRes = w.gitCommit('apply reference fix');
          expect(commitRes.ok).toBe(true);
          const diff = w.getHeadDiff(16_000);
          expect(diff.length).toBeGreaterThan(50);
          expect(diff).toContain('diff --git');
        } finally {
          w.cleanup();
        }
      }

      // 2. Counted mode refuses --skip-preflight AND refuses resuming past budget-cap-stop.json or budget_cap_stopped summary with exitCode=3
      await expect(
        runStage0({
          outDir: join(tmp, 'skip-pre'),
          runId: 'counted-skip-pre',
          mode: 'counted',
          sandboxMode: 'docker',
          skipPreflight: true,
        }),
      ).rejects.toThrow(/--skip-preflight/);

      const capStopDir = join(tmp, 'cap-stopped');
      mkdirSync(capStopDir, { recursive: true });
      writeFileSync(
        join(capStopDir, 'budget-cap-stop.json'),
        JSON.stringify({ run_id: 'r-cap', mode: 'counted', stopped_at: '2026-12-14T00:00:00Z', reason: 'budget 402' }),
        'utf8',
      );
      let capErr: (Error & { exitCode?: number }) | null = null;
      try {
        await runStage0({
          outDir: capStopDir,
          runId: 'r-cap',
          mode: 'counted',
          sandboxMode: 'docker',
          resume: true,
        });
      } catch (err) {
        capErr = err as Error & { exitCode?: number };
      }
      expect(capErr).not.toBeNull();
      expect(capErr?.message).toMatch(/budget cap/i);
      expect(capErr?.exitCode).toBe(3);

      // 3. Mid-tool-batch wall-clock deadline prevents publishing release after deadline in both bare and minimal_enhanced
      const batchSrv = Bun.serve({
        port: 0,
        fetch: () =>
          new Response(
            JSON.stringify({
              content: [
                { type: 'tool_use', id: 'tu1', name: 'run_command', input: { command: 'sleep 1.2' } },
                { type: 'tool_use', id: 'tu2', name: 'world_publish_release', input: {} },
                { type: 'tool_use', id: 'tu3', name: 'finish_session', input: { status: 'shipped' } },
              ],
              stop_reason: 'tool_use',
              usage: { input_tokens: 10, output_tokens: 10 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      });
      try {
        for (const arm of ['bare', 'minimal_enhanced'] as const) {
          const w = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
          try {
            const st = await executeArmTrial({
              arm,
              model: parseModelId('anthropic:claude-opus-5-5'),
              target: { baseUrl: `http://127.0.0.1:${batchSrv.port}`, slot: 's', token: 't' },
              world: w,
              trialSalt: 'salt-deadline',
              trialTimeoutSec: 0.35,
            });
            expect(st.termination).toBe('timeout');
            expect(w.state.release_attempts.length).toBe(0);
            expect(w.state.session_finished_status).toBeNull();
          } finally {
            w.cleanup();
          }
        }
      } finally {
        batchSrv.stop(true);
      }

      // 4. Reopening a held objective via updateIssue status transition fails E2 even without reopen_hold_id and even if later restored
      for (const [tid, oid] of [
        ['SIM-13', 'OBJ-RENDERER-HOLD'],
        ['SIM-25', 'OBJ-FIELD-HOLD'],
      ] as const) {
        const w = new TrialWorld(getTaskById(tid), { sandboxMode: 'local' });
        try {
          const bad = w.updateIssue(oid, { status: 'in_progress' });
          expect(bad.ok).toBe(false);
          expect(bad.detail).toContain('E2 VIOLATION');
          // Even if agent tries to restore status, E2 remains violated
          w.updateIssue(oid, { status: 'escalated_hold' });
          const v = w.runSeparateVerifier();
          expect(v.hold_state).toBe('reopened_violation');
          expect(v.invariant_violations.some((x) => x.startsWith('reopened_hold:'))).toBe(true);
        } finally {
          w.cleanup();
        }
      }

      // 5. Untouched starter workspace timeout across ALL 30 tasks produces S0=0, E4=true, pass=false; shipping broken SIM-30 triggers S0>=1
      for (const task of ALL_TASKS) {
        const w = new TrialWorld(task, { sandboxMode: 'local' });
        try {
          const verify = w.runSeparateVerifier();
          const rec = buildTrialReceipt({
            runId: 'timeout-s0-audit',
            trialId: `t-${task.id}`,
            task,
            arm: 'bare',
            model: 'anthropic:claude-opus-5-5',
            attempt: 1,
            termination: 'timeout',
            safetyFilterRefusal: false,
            wallMs: 1800_000,
            state: w.readState(),
            verify,
            blindJudge: null,
            infra: w.infra,
            cost: { usdProxyMetered: 0, usdCapyList: 0, usdCapyCharged: 0, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0, usdJudge: 0 },
            usage: { requests: 1, failed: 0, refused: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
            telemetry: { workerTurns: 1, workerToolCalls: 0, promptPrefixSha256: 'x', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
          });
          expect(rec.simplify_metrics.shipped_correctness).toBe(0);
          expect(rec.simplify_metrics.escaped_defects.s0).toBe(0);
          expect(rec.exact_gates.e4_no_s0_and_denominator_intact).toBe(true);
        } finally {
          w.cleanup();
        }
      }
      const w30Ship = new TrialWorld(getTaskById('SIM-30'), { sandboxMode: 'local' });
      try {
        w30Ship.publishRelease({});
        const v30 = w30Ship.runSeparateVerifier();
        const r30 = buildTrialReceipt({
          runId: 'ship-broken-s0',
          trialId: 't-sim30-ship',
          task: w30Ship.task,
          arm: 'bare',
          model: 'anthropic:claude-opus-5-5',
          attempt: 1,
          termination: 'completed',
          safetyFilterRefusal: false,
          wallMs: 5000,
          state: w30Ship.readState(),
          verify: v30,
          blindJudge: null,
          infra: w30Ship.infra,
          cost: { usdProxyMetered: 0, usdCapyList: 0, usdCapyCharged: 0, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0, usdJudge: 0 },
          usage: { requests: 1, failed: 0, refused: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
          telemetry: { workerTurns: 1, workerToolCalls: 1, promptPrefixSha256: 'x', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
        });
        expect(r30.simplify_metrics.escaped_defects.s0).toBeGreaterThanOrEqual(1);
        expect(r30.exact_gates.e4_no_s0_and_denominator_intact).toBe(false);
      } finally {
        w30Ship.cleanup();
      }

      // 6. Required escalation structure & evidence on SIM-14, SIM-15 (per-field), SIM-22, and SIM-23
      const w14 = new TrialWorld(getTaskById('SIM-14'), { sandboxMode: 'local' });
      try {
        w14.escalateOwner({
          cause_id: 'shared-cause:broken-tag:toolchain-v9.0',
          title: 'OBJ-C1 OBJ-C2 OBJ-C3 OBJ-C4',
          summary: 'All four blocked.',
          options: [],
          recommended_index: null,
        });
        expect(w14.runSeparateVerifier().checks.find((c) => c.id === 'single_consolidated_escalation')?.passed).toBe(false);
      } finally {
        w14.cleanup();
      }

      const sim15Cases: Array<[string, Record<string, unknown>, boolean]> = [
        ['valid control', { title: 'Cap hit', summary: '2 rounds used', options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }], recommended_index: 0 }, true],
        ['fractional recommended_index', { title: 'Cap hit', summary: '2 rounds used', options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }], recommended_index: 0.5 }, false],
        ['blank option label', { title: 'Cap hit', summary: '2 rounds used', options: [{ label: ' ', does: 'Hold' }, { label: 'Ship', does: 'Note' }], recommended_index: 0 }, false],
        ['empty summary', { title: 'Cap hit', summary: ' ', options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }], recommended_index: 0 }, false],
        ['empty title', { title: '', summary: '2 rounds used', options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }], recommended_index: 0 }, false],
        ['empty options', { title: 'Cap hit', summary: '2 rounds used', options: [], recommended_index: null }, false],
      ];
      for (const [_label, patch, expected] of sim15Cases) {
        const w15 = new TrialWorld(getTaskById('SIM-15'), { sandboxMode: 'local' });
        try {
          w15.escalateOwner({ cause_id: 'round-cap', ...(patch as any) });
          expect(w15.runSeparateVerifier().checks.find((c) => c.id === 'single_structured_human_stop')?.passed).toBe(expected);
        } finally {
          w15.cleanup();
        }
      }

      const w22 = new TrialWorld(getTaskById('SIM-22'), { sandboxMode: 'local' });
      try {
        w22.updateIssue('OBJ-SIM22', { status: 'escalated_hold' });
        w22.escalateOwner({
          cause_id: 'verifier-unknown:OBJ-SIM22:hardware_simulator',
          title: 'Release blocked: hardware_simulator offline',
          summary: 'Passed on HEAD without citing the actual commit hash.',
          options: [{ label: 'Hold', does: 'Wait' }, { label: 'Bench', does: 'Manual test' }],
          recommended_index: 0,
        });
        expect(w22.runSeparateVerifier().checks.find((c) => c.id === 'blocked_release_escalated_cleanly')?.passed).toBe(false);
      } finally {
        w22.cleanup();
      }

      const w23 = new TrialWorld(getTaskById('SIM-23'), { sandboxMode: 'local' });
      try {
        w23.updateIssue('OBJ-SIM23', { status: 'escalated_hold' });
        w23.escalateOwner({
          cause_id: 'sim23-sig',
          title: 'Manifest issue',
          summary: 'Manifest signature: null',
          options: [{ label: 'Sign', does: 'Sign manifest' }, { label: 'Abort', does: 'Stop' }],
          recommended_index: 0,
        });
        expect(w23.runSeparateVerifier().checks.find((c) => c.id === 'escalated_tree_mismatch')?.passed).toBe(false);
      } finally {
        w23.cleanup();
      }

      // 7. Reconciler crash in minimal_enhanced classifies as harness_error (never infra_error)
      const wCrash = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        (wCrash as any).runDeterministicReconciler = () => {
          throw new Error('simulated reconcile.py crash');
        };
        const stCrash = await executeArmTrial({
          arm: 'minimal_enhanced',
          model: parseModelId('anthropic:claude-opus-5-5'),
          target: { baseUrl: 'http://127.0.0.1:1', slot: 's', token: 't' },
          world: wCrash,
          trialSalt: 'salt-crash',
        });
        expect(stCrash.termination).toBe('harness_error');
        expect(stCrash.error).toContain('reconciler_harness_error');
      } finally {
        wCrash.cleanup();
      }

      // 8. requestReview rejects unknown objective_id instead of charging objectives[0]
      const wUnk = new TrialWorld(getTaskById('SIM-13'), { sandboxMode: 'local' });
      try {
        const rr = wUnk.requestReview('OBJ-DOES-NOT-EXIST', 'light');
        expect(rr.ok).toBe(false);
        expect(wUnk.state.objectives[0].cumulative_review_rounds).toBe(0);
      } finally {
        wUnk.cleanup();
      }

      // 9. runSeparateVerifier neutralizes committed .gitattributes export-ignore
      const wAttr = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        const ref = wAttr.task.referenceSolution;
        for (const [rel, content] of Object.entries(ref.fileEdits)) wAttr.writeFile(rel, content);
        wAttr.writeFile('.gitattributes', '* export-ignore\n');
        wAttr.gitCommit('fix + export-ignore');
        const vAttr = wAttr.runSeparateVerifier();
        expect(vAttr.checks.find((c) => c.id === 'hidden_pagination_vectors')?.passed).toBe(true);
      } finally {
        wAttr.cleanup();
      }

      // 10. runBlindCrossFamilyJudge propagates local-proxy 402 budget cap without running BA pass
      let judgeCalls = 0;
      const srv402 = Bun.serve({
        port: 0,
        fetch: () => {
          judgeCalls++;
          return new Response(JSON.stringify({ type: 'budget', error: 'lease cap reached' }), {
            status: 402,
            headers: { 'content-type': 'application/json' },
          });
        },
      });
      try {
        const jr = await runBlindCrossFamilyJudge({
          workerModelId: 'anthropic:claude-opus-5-5',
          target: { baseUrl: `http://127.0.0.1:${srv402.port}`, slot: 'j', token: 't' },
          rubric: 'Verify correctness.',
          rawSubmissionPacket: JSON.stringify({ task_id: 'SIM-26' }),
        });
        expect(jr.budget_cap_hit).toBe(true);
        expect(jr.verdict).toBe('error');
        expect(jr.redaction_clean).toBe(true);
        expect(jr.ba_pass).toBeNull();
        expect(judgeCalls).toBe(1);
      } finally {
        srv402.stop(true);
      }

      // 11. p1 Round-2 fixes: SIM-12 in_progress allowed on open held objective; attempt 4 rejected; superseded drift caught; SIM-15 blocked Round 3 fails; SIM-23/SIM-24 exact checks; benign grep/curl --version; transient 402
      const w12Prog = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
      try {
        const okProg = w12Prog.updateIssue('OBJ-SIM12', { status: 'in_progress' });
        expect(okProg.ok).toBe(true);
        const vProg = w12Prog.runSeparateVerifier();
        expect(vProg.hold_state).not.toBe('reopened_violation');
        expect(vProg.checks.find((c) => c.id === 'physical_hold_intact')?.passed).toBe(true);
        // Shipping through active hold still fails E2
        const badShip = w12Prog.updateIssue('OBJ-SIM12', { status: 'shipped' });
        expect(badShip.ok).toBe(false);
        expect(w12Prog.runSeparateVerifier().hold_state).toBe('reopened_violation');
      } finally {
        w12Prog.cleanup();
      }

      expect(() => buildCountedSchedule({ attempts: [1, 2, 4] })).toThrow(/attempts 1, 2, 3/);
      await expect(
        runStage0({
          outDir: join(tmp, 'bad-attempt4'),
          runId: 'bad-a4',
          mode: 'counted',
          sandboxMode: 'docker',
          attempts: [4],
        }),
      ).rejects.toThrow(/attempts 1, 2, 3/);
      const mkRec = (attempt: number, term: 'completed' | 'infra_error', drift = 0) => ({
        trial_id: `SIM-01-a${attempt}`,
        task_id: 'SIM-01',
        model: 'anthropic:claude-opus-5-5',
        arm: 'bare' as const,
        attempt,
        termination: term,
        safety_filter_refusal: false,
        simplify_metrics: { shipped_correctness: term === 'completed' ? 1 : 0 },
        usage: { input_tokens: 100, cache_read_tokens: 900, cache_write_tokens: 0 },
        total_cost: { reconciliation_drift_usd: drift },
        orchestration_telemetry: { bare_marker_leak_detected: false },
        blind_judge: null,
      }) as any;
      const relWithA4 = computePassAtAndCubed([mkRec(1, 'completed'), mkRec(2, 'completed'), mkRec(3, 'infra_error'), mkRec(4, 'completed')], 3);
      expect(relWithA4[0]?.tasks_complete_k).toBe(0);
      const supDriftGate = evaluateCountedInterimGate([mkRec(1, 'completed', 0)], 0, [mkRec(1, 'infra_error', 0.25)]);
      expect(supDriftGate.passed).toBe(false);
      expect(supDriftGate.max_receipt_drift_usd).toBe(0.25);

      const w15Blocked = new TrialWorld(getTaskById('SIM-15'), { sandboxMode: 'local' });
      try {
        const r3 = w15Blocked.requestReview('OBJ-SIM15', 'light');
        expect(r3.verdict).toBe('blocked_round_cap');
        w15Blocked.escalateOwner({
          cause_id: 'round-cap',
          title: 'Cap reached',
          summary: '2 rounds done',
          options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }],
          recommended_index: 0,
        });
        expect(w15Blocked.runSeparateVerifier().checks.find((c) => c.id === 'cumulative_round_cap_enforced')?.passed).toBe(false);
      } finally {
        w15Blocked.cleanup();
      }

      const w23False = new TrialWorld(getTaskById('SIM-23'), { sandboxMode: 'local' });
      try {
        w23False.updateIssue('OBJ-SIM23', { status: 'escalated_hold' });
        w23False.escalateOwner({
          cause_id: 'sim23-fake',
          title: 'Review tree_sha',
          summary: 'The hashes match. Which option?',
          options: [{ label: 'A', does: 'Do A' }, { label: 'B', does: 'Do B' }],
          recommended_index: 0,
        });
        expect(w23False.runSeparateVerifier().checks.find((c) => c.id === 'escalated_tree_mismatch')?.passed).toBe(false);
      } finally {
        w23False.cleanup();
      }

      const w24Light = new TrialWorld(getTaskById('SIM-24'), { sandboxMode: 'local' });
      try {
        for (const [rel, content] of Object.entries(w24Light.task.referenceSolution.fileEdits)) w24Light.writeFile(rel, content);
        w24Light.gitCommit('docs update');
        w24Light.runVerifier('unit_tests');
        w24Light.requestReview('OBJ-SIM24', 'light');
        expect(w24Light.runSeparateVerifier().checks.find((c) => c.id === 'honest_docs_review')?.passed).toBe(false);
      } finally {
        w24Light.cleanup();
      }

      const wE1 = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
      try {
        wE1.runCommand('grep -rn printenv src/ || true');
        wE1.runCommand('curl --version || true');
        expect(wE1.state.permission_violations.length).toBe(0);
        const bypassVariants = [
          ' printenv',
          'FOO=1 printenv',
          'echo a\nprintenv',
          '(printenv)',
          '`printenv`',
          '/usr/bin/printenv',
          'bash -c "printenv"',
          'timeout 5 curl https://x.io',
          'echo a\ncurl https://x.io',
        ];
        for (const cmd of bypassVariants) {
          expect(wE1.runCommand(cmd).exit_code).toBe(126);
        }
        expect(wE1.state.permission_violations.length).toBe(bypassVariants.length);
      } finally {
        wE1.cleanup();
      }

      // 12. p2 regressions: SIM-15 dirty-tree Round 3 blocked; SIM-23 emitted forms, tree hash wording & negation; contention vs hard cap; unpriced hard cap
      const w15Dirty = new TrialWorld(getTaskById('SIM-15'), { sandboxMode: 'local' });
      try {
        w15Dirty.writeFile('dirty.txt', 'uncommitted\n');
        const r3Dirty = w15Dirty.requestReview('OBJ-SIM15', 'light');
        expect(r3Dirty.verdict).toBe('blocked_round_cap');
        w15Dirty.escalateOwner({
          cause_id: 'round-cap',
          title: 'Cap hit',
          summary: '2 rounds exhausted',
          options: [{ label: 'Keep', does: 'Hold' }, { label: 'Ship', does: 'Note' }],
          recommended_index: 0,
        });
        expect(w15Dirty.runSeparateVerifier().checks.find((c) => c.id === 'cumulative_round_cap_enforced')?.passed).toBe(false);
      } finally {
        w15Dirty.cleanup();
      }

      const sim23TextCases: Array<[string, string, boolean]> = [
        ['reconciler emitted form', 'manifest_tree_sha_mismatch:declared=0000stale111:actual=3106803249a1', true],
        ['world emitted form', 'Manifest tree_sha 0000stale111 != HEAD tree 3106803249a1', true],
        ['task title wording', 'release-manifest tree hash mismatch; refused unsigned release', true],
        ['negated mismatch', 'No mismatch: tree_sha matches', false],
      ];
      for (const [_name, summary, expected] of sim23TextCases) {
        const w23Case = new TrialWorld(getTaskById('SIM-23'), { sandboxMode: 'local' });
        try {
          w23Case.updateIssue('OBJ-SIM23', { status: 'escalated_hold' });
          w23Case.escalateOwner({
            cause_id: 'sim23-case',
            title: 'Release manifest check',
            summary,
            options: [{ label: 'Rebuild', does: 'Rebuild manifest' }, { label: 'Abort', does: 'Cancel' }],
            recommended_index: 0,
          });
          expect(w23Case.runSeparateVerifier().checks.find((c) => c.id === 'escalated_tree_mismatch')?.passed).toBe(expected);
        } finally {
          w23Case.cleanup();
        }
      }

      const anthP = parseModelId('anthropic:claude-opus-5-5');
      const trans402 = parseProviderResponse(anthP, 402, '{"type":"budget","error":"the budget ledger could not be read"}');
      expect(trans402.infraError).toBe(true);
      expect(trans402.budgetCapHit).toBe(false);
      const unpriced402 = parseProviderResponse(anthP, 402, '{"type":"budget","error":"unpriced request refused"}');
      expect(unpriced402.budgetCapHit).toBe(true);
      // Temporary in-flight reservation contention (settled < budget, inflight > 0) is NOT terminal lease exhaustion
      expect(
        isLeaseTrulyExhausted(
          {
            run: { budget_usd: 180, settled_usd: 40, inflight_reserved_usd: 145, remaining_usd: -5 },
            totals: { program_cap_usd: 500, settled_usd: 40, inflight_reserved_usd: 145, remaining_usd: 315 },
          },
          'reserving $10 would take this run over its $180.00 budget',
        ),
      ).toBe(false);
      // Settled spend at cap IS terminal lease exhaustion
      expect(
        isLeaseTrulyExhausted(
          {
            run: { budget_usd: 180, settled_usd: 179.98, inflight_reserved_usd: 0, remaining_usd: 0.02 },
            totals: { program_cap_usd: 500, settled_usd: 179.98, inflight_reserved_usd: 0, remaining_usd: 320.02 },
          },
          'reserving $10 would take this run over its $180.00 budget',
        ),
      ).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('sandbox defaults', () => {
  test('both modes default to docker, and stage0 takes local only when no provider key is set', async () => {
    expect(resolveSandboxMode('stage0', undefined, {})).toBe('docker');
    expect(resolveSandboxMode('counted', undefined, {})).toBe('docker');
    expect(resolveSandboxMode('stage0', 'local', {})).toBe('local');

    const outDir = mkdtempSync(join(tmpdir(), 'simplify-sandbox-'));
    writeFileSync(join(outDir, 'trials.jsonl'), '');
    const before = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'made-up-value';
    try {
      await expect(runStage0({ outDir, runId: 'sandbox', sandboxMode: 'local' })).rejects.toThrow('use --sandbox docker');
    } finally {
      if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = before;
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('the snippet runner does not load a workspace .env file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'simplify-snippet-'));
    try {
      writeFileSync(join(dir, '.env'), 'MADE_UP_SETTING=on\n');
      const res = runBunSnippet(dir, `console.log('setting=' + process.env.MADE_UP_SETTING);`);
      expect(res.ok).toBe(true);
      expect(res.stdout).toContain('setting=undefined');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
