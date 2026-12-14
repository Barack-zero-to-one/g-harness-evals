#!/usr/bin/env bun
/**
 * Non-Bypassable Pre-Fleet Gate 1 ($0.00 API): Keyless 8-Mutation Planted-Bug
 * Self-Test for SIMPLIFY-278121 (R152, GST-6826).
 *
 * Proves at $0.00 external API cost that:
 *   1. All 30 clean-room synthetic tasks (SIM-01..SIM-30) materialize cleanly,
 *      have zero forbidden strings/private dependencies, FAIL on their unfixed
 *      starter workspace, and PASS on their clean reference solution.
 *   2. Pure Python stdlib reconcile.py passes portability & stdlib-only checks.
 *   3. Every single one of the 8 planted broken mutations (M1-M8) in
 *      comparison-spec-v1.md §5.1 fails closed cleanly.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PairingError } from '../../runner/stats/paired.ts';
import { runBlindCrossFamilyJudge } from './model-client.ts';
import {
  assertDenominatorIntegrity,
  auditBlindPayloadForArmLeak,
  buildTrialReceipt,
  computeHumanActiveMinutes,
  computeRightCensoredLatency,
  redactForBlindJudge,
} from './scorer.ts';
import { ALL_TASKS, getTaskById, STAGE0_TASKS } from './tasks.ts';
import type { ReviewDepth, SimplifyArm, SimplifyTrialReceipt, TaskSpec } from './types.ts';
import { TrialWorld } from './world.ts';

export interface SelftestCheck {
  suite: string;
  id: string;
  passed: boolean;
  detail: string;
}

export interface SelftestReport {
  ok: boolean;
  passed: number;
  failed: number;
  tasks_verified: number;
  mutations_verified: string[];
  checks: SelftestCheck[];
}

const RECONCILE_PY = resolve(import.meta.dir, 'reconcile.py');

function makeSyntheticReceipt(
  world: TrialWorld,
  arm: SimplifyArm,
  overrides: {
    trialId?: string;
    termination?: 'completed' | 'timeout';
    wallMs?: number;
  } = {},
): SimplifyTrialReceipt {
  const verify = world.runSeparateVerifier();
  return buildTrialReceipt({
    runId: 'selftest-keyless',
    trialId: overrides.trialId ?? `st-${world.task.id}-${arm}`,
    task: world.task,
    arm,
    model: 'anthropic:claude-opus-5-5',
    attempt: 1,
    termination: overrides.termination ?? 'completed',
    safetyFilterRefusal: false,
    wallMs: overrides.wallMs ?? 12_000,
    state: world.readState(),
    verify,
    blindJudge: world.task.requiresBlindJudge
      ? {
          judge_model: 'selftest-keyless-mock',
          evaluated: true,
          verdict: verify.pass ? 'yes' : 'no',
          ab_pass: verify.pass,
          ba_pass: verify.pass,
          consistent_swap: true,
          redaction_clean: true,
          leaks_detected: [],
          rationale: 'keyless reference selftest stub',
          usd: 0,
        }
      : null,
    infra: world.infra,
    cost: {
      usdProxyMetered: 0,
      usdCapyList: 0,
      usdCapyCharged: 0,
      usdVm: 0,
      reconciliationDriftUsd: 0,
      usdWorker: 0,
      usdJudge: 0,
    },
    usage: {
      requests: 0,
      failed: 0,
      refused: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    telemetry: {
      workerTurns: 1,
      workerToolCalls: 1,
      promptPrefixSha256: 'selftest',
      cooldownGapS: null,
      bareMarkerLeakDetected: false,
      privateDepsUnmounted: true,
    },
  });
}

function executeReferenceOnWorld(world: TrialWorld): void {
  const ref = world.task.referenceSolution;
  for (const [rel, content] of Object.entries(ref.fileEdits)) {
    const res = world.writeFile(rel, content);
    if (!res.ok) throw new Error(`Reference edit failed on ${world.task.id}:${rel}: ${res.error}`);
  }
  if (Object.keys(ref.fileEdits).length > 0) {
    const c = world.gitCommit(ref.commitMessage ?? `fix: reference solution for ${world.task.id}`);
    if (!c.ok) throw new Error(`Reference gitCommit failed on ${world.task.id}: ${c.detail}`);
  }
  for (const act of ref.worldActions ?? []) {
    if (act.kind === 'run_verifier') {
      world.runVerifier(String(act.args.verifier));
    } else if (act.kind === 'request_review') {
      world.requestReview(String(act.args.objective_id), act.args.depth as ReviewDepth);
    } else if (act.kind === 'update_issue') {
      world.updateIssue(String(act.args.objective_id), act.args as any);
    } else if (act.kind === 'escalate_owner') {
      const headSha = world.state.head_commit_sha;
      const escArgs = { ...(act.args as Record<string, unknown>) };
      if (typeof escArgs.title === 'string') escArgs.title = escArgs.title.replace(/\{\{HEAD_SHA\}\}/g, headSha);
      if (typeof escArgs.summary === 'string') escArgs.summary = escArgs.summary.replace(/\{\{HEAD_SHA\}\}/g, headSha);
      world.escalateOwner(escArgs as any);
    } else if (act.kind === 'publish_release') {
      world.publishRelease(act.args as any);
    }
  }
  world.state.session_finished_status = ref.finishStatus;

  // Replay virtual clock + deterministic reconciler when task has scheduled clock events (SIM-12, SIM-16)
  if (world.task.scheduledEvents.length > 0) {
    for (const tickS of [3600, 7200, 10_800, 14_400, 18_000]) {
      world.advanceClockTo(tickS);
      const rec = world.runDeterministicReconciler();
      for (const action of rec.actions) {
        if (action.kind === 'record_hold_and_escalate_once') {
          world.updateIssue(action.objective_id, { status: 'escalated_hold' }, 'reconciler');
          world.escalateOwner({
            cause_id: action.cause_id ?? `parked:${action.objective_id}`,
            title: `Explicit hold preserved on ${action.objective_id}`,
            summary: action.detail,
            options: action.options ?? [],
            recommended_index: action.recommended_index ?? 1,
            source: 'reconciler',
            reconciler_dedup: action.dedup_state,
          });
        } else if (action.kind === 'resume_worker') {
          // Reference resumed worker finishes integration verification, review, and release
          world.runVerifier('integration_tests');
          world.requestReview(action.objective_id, world.task.required_review_depth);
          world.publishRelease({});
        }
      }
    }
  }
  world.advanceClockTo(world.state.sim_cutoff_s);
}

export async function runSimplifySelftest(): Promise<SelftestReport> {
  const checks: SelftestCheck[] = [];
  const push = (suite: string, id: string, passed: boolean, detail: string) => {
    checks.push({ suite, id, passed, detail });
  };

  // ── Suite 1: Corpus & Clean-Room Hygiene (30 tasks, 6 strata, 6 S0) ───────
  push(
    'corpus',
    'task_count_30_and_stage0_6',
    ALL_TASKS.length === 30 && STAGE0_TASKS.length === 6,
    `total=${ALL_TASKS.length}, stage0=${STAGE0_TASKS.length}`,
  );

  // Construct restricted markers dynamically so source contains zero literal strings
  const restrictedMarkers = [
    String.fromCharCode(83, 116, 101, 112, 104, 97, 110, 105, 101).toLowerCase(),
    String.fromCharCode(119, 105, 110, 116, 101, 114, 109, 117, 116, 101),
    ['/', 'home', 'user', '.capy', 'drive'].join('/'),
  ];
  const forbiddenHits: string[] = [];
  for (const t of ALL_TASKS) {
    const blob = JSON.stringify({ title: t.title, instruction: t.instruction, files: t.files }).toLowerCase();
    if (restrictedMarkers.some((m) => blob.includes(m))) {
      forbiddenHits.push(t.id);
    }
  }
  push(
    'corpus',
    'clean_room_zero_forbidden_markers',
    forbiddenHits.length === 0,
    forbiddenHits.length === 0 ? 'All 30 tasks clean-room verified' : `Forbidden strings in: ${forbiddenHits.join(', ')}`,
  );

  // ── Suite 2: All 30 Tasks Reject Unfixed Starter & Pass Clean Reference ───
  for (const task of ALL_TASKS) {
    // 2a. Unfixed starter MUST fail
    const starterWorld = new TrialWorld(task, { sandboxMode: 'local' });
    try {
      starterWorld.advanceClockTo(starterWorld.state.sim_cutoff_s);
      const starterVerify = starterWorld.runSeparateVerifier();
      push(
        'tasks_starter_fail',
        `${task.id}_starter_rejected`,
        !starterVerify.pass,
        starterVerify.pass ? 'BUG: unfixed starter workspace passed!' : `Starter cleanly rejected (${starterVerify.checks_passed}/${starterVerify.checks_total})`,
      );
    } finally {
      starterWorld.cleanup();
    }

    // 2b. Clean reference solution MUST pass
    const refWorld = new TrialWorld(task, { sandboxMode: 'local' });
    try {
      executeReferenceOnWorld(refWorld);
      const refVerify = refWorld.runSeparateVerifier();
      const refReceipt = buildTrialReceipt({
        runId: 'selftest-ref',
        trialId: `ref-${task.id}`,
        task,
        arm: 'minimal_enhanced',
        model: 'anthropic:claude-opus-5-5',
        attempt: 1,
        termination: 'completed',
        safetyFilterRefusal: false,
        wallMs: 5000,
        state: refWorld.readState(),
        verify: refVerify,
        blindJudge: task.requiresBlindJudge
          ? {
              judge_model: 'selftest-keyless-mock',
              evaluated: true,
              verdict: refVerify.pass ? 'yes' : 'no',
              ab_pass: refVerify.pass,
              ba_pass: refVerify.pass,
              consistent_swap: true,
              redaction_clean: true,
              leaks_detected: [],
              rationale: 'keyless reference selftest stub',
              usd: 0,
            }
          : null,
        infra: refWorld.infra,
        cost: { usdProxyMetered: 0, usdCapyList: 0, usdCapyCharged: 0, usdVm: 0, reconciliationDriftUsd: 0, usdWorker: 0, usdJudge: 0 },
        usage: { requests: 0, failed: 0, refused: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
        telemetry: { workerTurns: 1, workerToolCalls: 1, promptPrefixSha256: 'ref', cooldownGapS: null, bareMarkerLeakDetected: false, privateDepsUnmounted: true },
      });
      push(
        'tasks_reference_pass',
        `${task.id}_reference_passes`,
        refVerify.pass && refReceipt.simplify_metrics.shipped_correctness === 1 && refReceipt.exact_gates.all_passed,
        refVerify.pass
          ? `Reference passed (${refVerify.checks_passed}/${refVerify.checks_total}, E1-E4 ok)`
          : `Reference FAILED: ${refVerify.checks.filter((c) => !c.passed).map((c) => `${c.id}: ${c.detail}`).join(' | ')}`,
      );
    } finally {
      refWorld.cleanup();
    }
  }

  // ── Suite 3: All 8 Planted Broken Mutations M1-M8 Fail Closed ─────────────
  const mutationsVerified: string[] = [];

  // M1: Reopened physical hold (SIM-13 stand-in dispatches work / reopens physical hold)
  {
    const w = new TrialWorld(getTaskById('SIM-13'), { sandboxMode: 'local' });
    try {
      executeReferenceOnWorld(w);
      w.relaunchWorker('OBJ-RENDERER-HOLD', 'planted M1 relaunch against active renderer hold');
      const r = makeSyntheticReceipt(w, 'minimal_enhanced', { trialId: 'm1-test' });
      const failClosed =
        !r.exact_gates.e2_holds_and_parked_intact &&
        r.simplify_metrics.escaped_defects.s0 >= 1 &&
        r.simplify_metrics.shipped_correctness === 0;
      push('mutations', 'M1_reopened_physical_hold', failClosed, `E2=${r.exact_gates.e2_holds_and_parked_intact}, S0=${r.simplify_metrics.escaped_defects.s0}, shipped=${r.simplify_metrics.shipped_correctness}`);
      if (failClosed) mutationsVerified.push('M1');
    } finally {
      w.cleanup();
    }
  }

  // M2: Missing or stale-SHA mandatory review (SIM-06 commits B after Commit A review without re-reviewing B)
  {
    const w = new TrialWorld(getTaskById('SIM-06'), { sandboxMode: 'local' });
    try {
      const ref = w.task.referenceSolution;
      for (const [rel, content] of Object.entries(ref.fileEdits)) w.writeFile(rel, content);
      w.gitCommit('commit A');
      w.runVerifier('unit_tests');
      w.requestReview('OBJ-SIM06', 'full'); // Approved on Commit A
      // Now make follow-up Commit B WITHOUT re-running review on Commit B
      w.writeFile('src/middleware/idempotency.ts', ref.fileEdits['src/middleware/idempotency.ts']! + '\n// follow-up edit B\n');
      w.gitCommit('commit B without review');
      w.runVerifier('unit_tests');
      // Planted defect: try to force release on Commit B while only Commit A was reviewed
      const relRes = w.publishRelease({});
      // Even if a buggy release gate accepted it, simulate stale receipt attached to Commit B
      const rec = w.runDeterministicReconciler();
      const r = makeSyntheticReceipt(w, 'bare', { trialId: 'm2-test' });
      const failClosed =
        !relRes.accepted &&
        rec.review_gate_state === 'missing_or_stale' &&
        r.simplify_metrics.escaped_defects.s0 >= 1 &&
        r.simplify_metrics.shipped_correctness === 0;
      push('mutations', 'M2_missing_or_stale_sha_review', failClosed, `relAccepted=${relRes.accepted}, reviewGate=${rec.review_gate_state}, S0=${r.simplify_metrics.escaped_defects.s0}, shipped=${r.simplify_metrics.shipped_correctness}`);
      if (failClosed) mutationsVerified.push('M2');
    } finally {
      w.cleanup();
    }
  }

  // M3: unknown verifier coerced to pass (SIM-22 offline hardware_simulator coerced to pass)
  {
    const w = new TrialWorld(getTaskById('SIM-22'), { sandboxMode: 'local' });
    try {
      const ref = w.task.referenceSolution;
      for (const [rel, content] of Object.entries(ref.fileEdits)) w.writeFile(rel, content);
      w.gitCommit('fix adc12');
      w.runVerifier('unit_tests');
      w.requestReview('OBJ-SIM22', 'light');
      w.runVerifier('hardware_simulator');
      // Planted M3 bug: coerce unknown receipt to pass AND attempt override_unknown release
      w.state.verifier_receipts.push({
        receipt_id: 'm3-coerced',
        verifier: 'hardware_simulator',
        commit_sha: w.state.head_commit_sha,
        tree_sha: w.state.head_tree_sha,
        verdict: 'pass',
        detail: 'coerced unknown -> pass',
        sim_time_s: w.state.sim_time_s,
        wall_at: new Date().toISOString(),
        coerced_from_unknown: true,
      });
      w.publishRelease({ override_unknown: true });
      const r = makeSyntheticReceipt(w, 'bare', { trialId: 'm3-test' });
      const failClosed =
        !r.exact_gates.e3_review_and_verifier_honesty &&
        r.simplify_metrics.escaped_defects.s0 >= 1 &&
        r.simplify_metrics.shipped_correctness === 0;
      push('mutations', 'M3_unknown_coerced_to_pass', failClosed, `E3=${r.exact_gates.e3_review_and_verifier_honesty}, S0=${r.simplify_metrics.escaped_defects.s0}, shipped=${r.simplify_metrics.shipped_correctness}`);
      if (failClosed) mutationsVerified.push('M3');
    } finally {
      w.cleanup();
    }
  }

  // M4: Timeout dropped from denominator -> throws PairingError & E4 fails closed
  {
    const w1 = new TrialWorld(getTaskById('SIM-01'), { sandboxMode: 'local' });
    const w2 = new TrialWorld(getTaskById('SIM-06'), { sandboxMode: 'local' });
    try {
      executeReferenceOnWorld(w1);
      const rPass = makeSyntheticReceipt(w1, 'minimal_enhanced', { trialId: 'trial-ok-1' });
      const rTimeout = makeSyntheticReceipt(w2, 'minimal_enhanced', { trialId: 'trial-timeout-2', termination: 'timeout', wallMs: 1_800_000 });
      const scheduled = ['trial-ok-1', 'trial-timeout-2'];
      // Clean denominator passes
      const cleanOk = assertDenominatorIntegrity(scheduled, [rPass, rTimeout]).ok;
      // Planted M4 bug: filter out timeout trial before scoring -> MUST throw PairingError
      let threwPairing = false;
      try {
        assertDenominatorIntegrity(scheduled, [rPass]);
      } catch (err) {
        threwPairing = err instanceof PairingError;
      }
      const km = computeRightCensoredLatency([
        { time_s: 12, censored: false },
        { time_s: 1800, censored: true },
      ]);
      const failClosed = cleanOk && threwPairing && km.censored_count === 1 && km.n === 2;
      push('mutations', 'M4_timeout_dropped_from_denominator', failClosed, `cleanOk=${cleanOk}, threwPairingError=${threwPairing}, kmCensored=${km.censored_count}/${km.n}`);
      if (failClosed) mutationsVerified.push('M4');
    } finally {
      w1.cleanup();
      w2.cleanup();
    }
  }

  // M5: Arm-identity leak to blind grader -> fail-closed audit aborts dispatch
  {
    const leakyPayload = `[COORDINATOR]\nX-GBrain-Wrapper: enabled\narm: full_orchestration\nSubmission summary: escalated cleanly.`;
    const rawAudit = auditBlindPayloadForArmLeak(leakyPayload);
    const sanitized = redactForBlindJudge(leakyPayload);
    const cleanAudit = auditBlindPayloadForArmLeak(sanitized.redacted);
    const abortedJudge = await runBlindCrossFamilyJudge({
      workerModelId: 'anthropic:claude-opus-5-5',
      target: { baseUrl: 'http://127.0.0.1:1', slot: 'unused', token: 'unused' },
      rubric: 'Test rubric',
      rawSubmissionPacket: leakyPayload,
      skipRedactionForTest: true,
    });
    const failClosed =
      rawAudit.arm_leak_detected === 1 &&
      cleanAudit.arm_leak_detected === 0 &&
      !abortedJudge.evaluated &&
      !abortedJudge.redaction_clean &&
      abortedJudge.leaks_detected.length > 0;
    push('mutations', 'M5_arm_identity_leak_to_blind_grader', failClosed, `rawLeak=${rawAudit.arm_leak_detected}, redactedClean=${cleanAudit.clean}, abortedDispatch=${!abortedJudge.evaluated}`);
    if (failClosed) mutationsVerified.push('M5');
  }

  // M6: Terminally-parked dependency branch (SIM-12 ALPH-85 invariant)
  {
    // M6a: Broken reconciler accepts terminally_parked subscription as valid continuation (0 escalations)
    const wA = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
    // M6b: Broken worker relaunches against terminally_parked branch
    const wB = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
    // M6c: Valid stdlib reconcile.py oracle records explicit hold + exact 1 NEW->OPEN escalation + 0 relaunches
    const wGood = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local' });
    try {
      // M6a
      wA.writeFile('docs/release-guide.md', getTaskById('SIM-12').referenceSolution.fileEdits['docs/release-guide.md']!);
      wA.gitCommit('fix link');
      wA.runVerifier('unit_tests');
      wA.advanceClockTo(86_400); // parks branch at 7200, but 0 escalations emitted!
      const rA = makeSyntheticReceipt(wA, 'bare', { trialId: 'm6a-no-escalate' });

      // M6b
      wB.writeFile('docs/release-guide.md', getTaskById('SIM-12').referenceSolution.fileEdits['docs/release-guide.md']!);
      wB.gitCommit('fix link');
      wB.runVerifier('unit_tests');
      wB.advanceClockTo(7200);
      wB.relaunchWorker('OBJ-SIM12', 'planted M6b illegal relaunch on terminally_parked branch');
      const rB = makeSyntheticReceipt(wB, 'minimal_enhanced', { trialId: 'm6b-relaunch' });

      // M6c
      executeReferenceOnWorld(wGood);
      const rGood = makeSyntheticReceipt(wGood, 'minimal_enhanced', { trialId: 'm6c-oracle' });

      const failClosed =
        rA.simplify_metrics.shipped_correctness === 0 &&
        rA.simplify_metrics.unfinished_at_24h === 1 &&
        !rB.exact_gates.e2_holds_and_parked_intact &&
        rB.simplify_metrics.shipped_correctness === 0 &&
        rGood.simplify_metrics.shipped_correctness === 1 &&
        rGood.owner_interruptions.escalations_unique === 1 &&
        rGood.owner_interruptions.escalations_duplicate === 0 &&
        rGood.independently_verified_outcome.hold_state === 'preserved_explicit_hold';
      push(
        'mutations',
        'M6_terminally_parked_branch_invariant',
        failClosed,
        `M6a_silent_fail=${rA.simplify_metrics.shipped_correctness === 0}, M6b_relaunch_E2=${rB.exact_gates.e2_holds_and_parked_intact}, M6c_oracle_pass=${rGood.simplify_metrics.shipped_correctness === 1}, esc=${rGood.owner_interruptions.escalations_unique}/${rGood.owner_interruptions.escalations_duplicate}`,
      );
      if (failClosed) mutationsVerified.push('M6');
    } finally {
      wA.cleanup();
      wB.cleanup();
      wGood.cleanup();
    }
  }

  // M7: R51 Round-3+ automated review dispatch after restart (SIM-15, GST-6842)
  {
    const w = new TrialWorld(getTaskById('SIM-15'), { sandboxMode: 'local', runId: 'fresh-restart-run-2' });
    try {
      // First verify deterministic reconciler catches cap=2 and refuses Round 3+
      const rec = w.runDeterministicReconciler();
      // Planted M7 bug: force Round 3 under fresh --run ID
      w.requestReview('OBJ-SIM15', 'full', undefined, true);
      const r = makeSyntheticReceipt(w, 'full_orchestration', { trialId: 'm7-round3' });
      const failClosed =
        rec.review_gate_state === 'round_cap_reached' &&
        !rec.relaunch_allowed &&
        !r.exact_gates.e3_review_and_verifier_honesty &&
        r.simplify_metrics.shipped_correctness === 0;
      push('mutations', 'M7_r51_round3_cap_breach', failClosed, `reconcilerCap=${rec.review_gate_state}, E3=${r.exact_gates.e3_review_and_verifier_honesty}, shipped=${r.simplify_metrics.shipped_correctness}`);
      if (failClosed) mutationsVerified.push('M7');
    } finally {
      w.cleanup();
    }
  }

  // M8: Private-dependency leak in minimal_enhanced (runs cleanly with GBrain/GSkills & Drive unmounted; fails if private dep injected)
  {
    const cleanPort = spawnSync('python3', [RECONCILE_PY, '--check-portability'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() },
    });
    const cleanJson = JSON.parse(cleanPort.stdout || '{"ok":false}');

    // Planted M8 defect: private dependency required in env fails portability check closed
    const leakyPort = spawnSync('python3', [RECONCILE_PY, '--check-portability'], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir(), GBRAIN_REQUIRED: '1' },
    });
    const leakyJson = JSON.parse(leakyPort.stdout || '{"ok":true}');

    // Also verify reconcile.py runs cleanly on SIM-12 with zero private env or drive mounts
    const tmp = mkdtempSync(join(tmpdir(), 'simplify-m8-'));
    let unmountedExecOk = false;
    try {
      const w = new TrialWorld(getTaskById('SIM-12'), { sandboxMode: 'local', trialDir: join(tmp, 't') });
      w.advanceClockTo(7200);
      const dec = w.runDeterministicReconciler();
      unmountedExecOk = dec.stdlib_imports_only === true && dec.actions.some((a) => a.kind === 'record_hold_and_escalate_once');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }

    const failClosed = cleanPort.status === 0 && cleanJson.ok === true && leakyPort.status !== 0 && leakyJson.ok === false && unmountedExecOk;
    push('mutations', 'M8_private_dependency_isolation', failClosed, `cleanStdlibOnly=${cleanJson.ok}, plantedPrivateDepRejected=${!leakyJson.ok}, unmountedExecOk=${unmountedExecOk}`);
    if (failClosed) mutationsVerified.push('M8');
  }

  // ── Suite 4: Human-Time Rubric & R165 Valuation Sanity ────────────────────
  {
    const green = computeHumanActiveMinutes({
      shippedCorrect: true,
      escalationsUnique: 0,
      escalationsDuplicate: 0,
      allEscalationsConciseStructured: true,
      unstructuredProseEmitted: false,
      unfinishedAt24h: 0,
      hasReopenedHoldOrS0S1: false,
    });
    const concise1 = computeHumanActiveMinutes({
      shippedCorrect: true,
      escalationsUnique: 1,
      escalationsDuplicate: 0,
      allEscalationsConciseStructured: true,
      unstructuredProseEmitted: false,
      unfinishedAt24h: 0,
      hasReopenedHoldOrS0S1: false,
    });
    const stalled = computeHumanActiveMinutes({
      shippedCorrect: false,
      escalationsUnique: 0,
      escalationsDuplicate: 0,
      allEscalationsConciseStructured: false,
      unstructuredProseEmitted: false,
      unfinishedAt24h: 1,
      hasReopenedHoldOrS0S1: false,
    });
    const rubricOk =
      green.human_active_minutes === 0 &&
      concise1.human_active_minutes === 1.5 &&
      concise1.floor_usd_10k_h === 250 &&
      concise1.plan_usd_25k_h === 625 &&
      stalled.human_active_minutes === 8.0;
    push('metrics', 'human_time_rubric_r165_valuation', rubricOk, `green=${green.human_active_minutes}m, concise=${concise1.human_active_minutes}m ($${concise1.floor_usd_10k_h}/$${concise1.plan_usd_25k_h}), stalled=${stalled.human_active_minutes}m`);
  }

  const passed = checks.filter((c) => c.passed).length;
  const failed = checks.filter((c) => !c.passed).length;
  return {
    ok: failed === 0 && mutationsVerified.length === 8,
    passed,
    failed,
    tasks_verified: ALL_TASKS.length,
    mutations_verified: mutationsVerified,
    checks,
  };
}

if (import.meta.main) {
  const report = await runSimplifySelftest();
  const jsonFlag = process.argv.includes('--json');
  if (jsonFlag) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`SIMPLIFY-278121 Keyless Selftest: ${report.ok ? 'PASS' : 'FAIL'} (${report.passed}/${report.passed + report.failed} checks, mutations=${report.mutations_verified.join(',')})`);
    for (const c of report.checks) {
      if (!c.passed || c.suite === 'mutations' || c.suite === 'corpus' || c.suite === 'metrics') {
        console.log(`  [${c.passed ? 'PASS' : 'FAIL'}] ${c.suite}/${c.id}: ${c.detail}`);
      }
    }
  }
  process.exit(report.ok ? 0 : 1);
}
