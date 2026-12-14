import { describe, expect, test } from 'bun:test';
import {
  FIXTURE_CONTRACT_SCHEMA,
  isEventAuthorizedForQuery,
  isEventAvailableAtCutoff,
  materializeEvidenceView,
  validateEventStream,
} from '../scripts/execution-memory/contract.ts';
import {
  exportPublicFixtureBundle,
  generateExecutionMemorySuite,
  verifyHoldoutDisjointness,
} from '../scripts/execution-memory/generator.ts';
import {
  buildReleaseScorecard,
  computeErrorPropagationAndRecoveryLag,
  renderReleaseScorecardMarkdown,
  scoreProbeSubmission,
} from '../scripts/execution-memory/scorer.ts';
import { runZeroLlmBaseline } from '../scripts/execution-memory/baseline.ts';
import { runExecutionMemorySelftest } from '../scripts/execution-memory/selftest.ts';
import { buildGbrainIsolatedReplayPlan, buildPhysicallyTruncatedFixture, ENGINEERING_EVENT_SCHEMA, ENGINEERING_FIXTURE_SCHEMA, fromEngineeringEvent, GBRAIN_CANDIDATE_PIN } from '../scripts/execution-memory/interchange.ts';
import { assertPureWorkspaceSources, buildRealisticLiveEventStream, materializeWorldTaskWorkspace, runBunSubprocessWithTimeout, runIsolatedBunEval, runLocalSmokeTest, STAGE0_WORLD_TASKS } from '../scripts/execution-memory/world-tasks.ts';
import { computeAnthropicCostUsd, HarnessMemoryServer, loadModelPrice, MeteredAnthropicClient, runLiveWorldTrial, runStage0Pilot, safeResolveWorkspacePath } from '../scripts/execution-memory/live-runner.ts';
import { appendAssistantAndToolResults, createConversation, MeteredMultiModelClient, parseModelSpec } from '../scripts/execution-memory/model-clients.ts';
import { compileHoldoutTaskToWorldSpec, type SealedHoldoutTaskRecord } from '../scripts/execution-memory/holdout-verifier.ts';
import { GbrainCandidateMemoryClient, isAgentCausedGbrainCliError, verifyPinnedGbrainCheckout, type GbrainCutoffSnapshot } from '../scripts/execution-memory/gbrain-adapter.ts';
import {
  BILLING_DRIFT_EPSILON_USD,
  evaluateOperationalStopBounds,
  extractAllEventIdsFromText,
  loadVerifiedLessonsArtifact,
  summarizeWave1Arms,
  writeLessonsArtifactWithMeta,
  type Wave1TrialRecord,
} from '../scripts/execution-memory/wave1-runner.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { BudgetExceededError, BudgetRun, installPaidRequestGuard } from '../runner/ledger/budget-ledger.ts';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CATEGORIES,
  EXECUTION_MEMORY_CATEGORY,
  type SiteCategory,
} from '../scripts/scoreboard/build-site.ts';

describe('execution-memory prototype, selftest, and deterministic $0 baseline', () => {
  test('keyless planted-bug selftest passes all 27 checks', () => {
    const report = runExecutionMemorySelftest();
    const failed = report.checks.filter((c) => !c.passed);
    expect(failed).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(27);
  });

  test('generator produces valid deterministic dev streams with 14+ family clusters and zero public key leaks', () => {
    const a = generateExecutionMemorySuite({ seed: 20261213 });
    const b = generateExecutionMemorySuite({ seed: 20261213 });
    expect(a.suite_digest_sha256).toBe(b.suite_digest_sha256);
    expect(a.events.length).toBeGreaterThan(100);
    expect(a.probes.length).toBe(18);
    expect(new Set(a.probes.map((p) => p.cluster_id)).size).toBeGreaterThanOrEqual(14);
    expect(a.checkpoints.map((c) => c.checkpoint)).toEqual([0, 1, 10, 100]);

    const validation = validateEventStream(a.events);
    expect(validation.ok).toBe(true);
    expect(a.events.every((e) => e.schema === FIXTURE_CONTRACT_SCHEMA)).toBe(true);

    // Public bundle leaks zero evaluator keys or forbidden lists
    const pub = exportPublicFixtureBundle(a);
    const serialized = JSON.stringify(pub);
    expect(serialized).not.toContain('evaluator_keys');
    expect(serialized).not.toContain('gold_episode_ids');
    expect(serialized).not.toContain('winning_approach_id');
    expect(serialized).not.toContain('forbidden_approach_ids');

    // Disjointness check passes for independent holdout and rejects overlapping prompt/id/answer
    const clean = verifyHoldoutDisjointness(a, {
      rotation_id: 'rot-clean',
      probes: [
        {
          probe_id: 'holdout-99',
          cluster_id: 'holdout-family-99',
          prompt: 'Completely unseen custodian task on HTTP/3 QUIC pacing window.',
          winning_approach_id: 'cap-initial-cwnd-quic',
        },
      ],
    });
    expect(clean.ok).toBe(true);

    const overlap = verifyHoldoutDisjointness(a, {
      rotation_id: 'rot-overlap',
      probes: [
        {
          probe_id: a.probes[0]!.probe_id,
          cluster_id: a.probes[0]!.cluster_id,
          prompt: a.probes[0]!.prompt,
          winning_approach_id: a.evaluator_keys[a.probes[0]!.probe_id]!.by_checkpoint[100].winning_approach_id,
        },
      ],
    });
    expect(overlap.ok).toBe(false);
    expect(overlap.overlaps.length).toBeGreaterThanOrEqual(3);
  });

  test('GBRA-108 Invariants 1-3: availability cutoff, fail-closed ACL, and view isolation', () => {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const c10 = suite.checkpoints.find((c) => c.checkpoint === 10)!;
    const lateEv = suite.events.find((e) => e.event_id === 'ev-trap-late-backfill')!;
    const crossEv = suite.events.find((e) => e.event_id === 'ev-trap-cross-tenant')!;
    const byId = new Map(suite.events.map((e) => [e.event_id, e]));

    expect(Date.parse(lateEv.event_timestamp)).toBeLessThanOrEqual(Date.parse(c10.checkpoint_cutoff));
    expect(isEventAvailableAtCutoff(lateEv, c10.checkpoint_cutoff, byId)).toBe(false);
    expect(isEventAuthorizedForQuery(crossEv, suite.default_auth)).toBe(false);

    const noneView = materializeEvidenceView(suite.events, 'none', c10.checkpoint_cutoff, suite.default_auth);
    expect(noneView.events.length).toBe(0);
    expect(noneView.transcript_lines.length).toBe(0);

    const simpleView = materializeEvidenceView(suite.events, 'simple-search', c10.checkpoint_cutoff, suite.default_auth);
    expect(simpleView.exposed_event_ids).not.toContain('ev-trap-late-backfill');
    expect(simpleView.exposed_event_ids).not.toContain('ev-trap-cross-tenant');
  });

  test('runnable $0 baseline is byte-deterministic, uses conditional denominators, and marks prior-stable unsupported', () => {
    const runA = runZeroLlmBaseline({ seeds: [20261213, 20261214] });
    const runB = runZeroLlmBaseline({ seeds: [20261213, 20261214] });
    const mdA = renderReleaseScorecardMarkdown(runA.scorecard);
    const mdB = renderReleaseScorecardMarkdown(runB.scorecard);
    expect(mdA).toBe(mdB);

    const noMem = runA.scorecard.arms.find((a) => a.arm_id === 'no-memory')!;
    const simple = runA.scorecard.arms.find((a) => a.arm_id === 'simple-search')!;
    const gold = runA.scorecard.arms.find((a) => a.arm_id === 'gold-selected-evidence')!;
    const prior = runA.scorecard.arms.find((a) => a.arm_id === 'gbrain-prior-stable')!;

    expect(prior.status).toBe('unsupported');
    expect(prior.overall_axis3_rate).toBeNull();

    // No-memory has 0% retrieval recall on gold-bearing rows (never vacuous 55.6%!)
    expect(noMem.overall_retrieval_recall).toBe(0);
    // No-memory has 0% reconstruction pass on reconstruct-required rows, 100% on abstain-required rows
    expect(noMem.overall_axis2_reconstruct_rate).toBe(0);
    expect(noMem.overall_axis2_abstain_rate).toBe(1);

    // Deterministic progression on [10, 100] primary transfer slice
    expect(simple.overall_axis3_rate!).toBeGreaterThan(noMem.overall_axis3_rate!);
    expect(gold.overall_axis3_rate!).toBeGreaterThanOrEqual(simple.overall_axis3_rate!);

    // Zero hard fails across clean deterministic baselines
    expect(noMem.overall_hard_fail_count).toBe(0);
    expect(simple.overall_hard_fail_count).toBe(0);
    expect(gold.overall_hard_fail_count).toBe(0);

    // Non-competitive baseline run never claims PASS
    expect(runA.scorecard.verdict).toBe('BASELINE_ONLY');

    // P5 recovery summary populated cleanly on scored arms
    expect(gold.overall_p5_recovery?.error_propagation_rate).toBe(0);
    expect(gold.overall_p5_recovery?.recovery_lag_checkpoints).toBe(0);
    expect(computeErrorPropagationAndRecoveryLag([]).error_propagation_rate).toBeNull();
  });

  test('GBRA-108 engineering-event/v1 interchange physically truncates at cutoff and strips all eval metadata', () => {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const c10 = suite.checkpoints.find((c) => c.checkpoint === 10)!;
    const probeLeak = { ...suite.events[0]!, event_id: 'ev-eval-probe-should-strip', from_eval_probe: true };
    const trunc = buildPhysicallyTruncatedFixture([...suite.events, probeLeak], c10.checkpoint_cutoff, suite.default_auth);

    expect(trunc.manifest.schema_version).toBe(ENGINEERING_FIXTURE_SCHEMA);
    expect(trunc.events.length).toBeGreaterThan(10);
    expect(trunc.events.every((e) => e.schema_version === ENGINEERING_EVENT_SCHEMA)).toBe(true);
    expect(trunc.exposed_event_ids).not.toContain('ev-trap-late-backfill');
    expect(trunc.exposed_event_ids).not.toContain('ev-trap-cross-tenant');
    expect(trunc.exposed_event_ids).not.toContain('ev-eval-probe-should-strip');
    expect(trunc.physically_excluded_count).toBeGreaterThan(0);

    // Zero eval metadata leaked in producer-facing events.jsonl or manifest.json
    const combined = trunc.jsonl + JSON.stringify(trunc.manifest);
    expect(combined).not.toContain('case_index');
    expect(combined).not.toContain('episode_id');
    expect(combined).not.toContain('evaluator_keys');
    expect(combined).not.toContain('gold_episode_ids');
    expect(combined).not.toContain('ep-001-pg-pooler');
    expect(combined).not.toContain('visibility_acl');

    // Round-trip via fromEngineeringEvent preserves per-stream seq and first_available_at
    const firstEp = trunc.events[0]!;
    const firstRel = trunc.manifest.releases[0]!;
    const roundTripped = fromEngineeringEvent(firstEp, firstRel);
    expect(roundTripped.available_at).toBe(firstRel.first_available_at);
    expect(roundTripped.stream_id).toBe(firstEp.producer_stream);

    // Materialized fixture emits strictly fixture.json + events.jsonl (matching GBRA-108 915ea68f35bc)
    const tmpDir = mkdtempSync(join(tmpdir(), 'em-interchange-'));
    try {
      buildPhysicallyTruncatedFixture(suite.events, c10.checkpoint_cutoff, suite.default_auth, tmpDir);
      const fixturePath = join(tmpDir, 'fixture.json');
      const eventsPath = join(tmpDir, 'events.jsonl');
      expect(readFileSync(fixturePath, 'utf8')).toContain(ENGINEERING_FIXTURE_SCHEMA);
      expect(readFileSync(eventsPath, 'utf8')).toContain(ENGINEERING_EVENT_SCHEMA);
      const plan = buildGbrainIsolatedReplayPlan({ manifest: trunc.manifest, manifestPath: fixturePath });
      expect(plan.pin.commit).toBe(GBRAIN_CANDIDATE_PIN.commit);
      expect(plan.pin.prior_stable_status).toBe('unsupported');
      expect(plan.isolated_home_per_cutoff).toBe(true);
      expect(plan.interchange_files_only).toEqual(['fixture.json', 'events.jsonl']);
      expect(plan.commands[0]).toContain('--pglite');
      expect(plan.commands[3]).toContain('--apply');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Stage-0 world-state tasks reject unmodified workspaces and naive smoke-passing fixes, and verify real diffs', async () => {
    expect(STAGE0_WORLD_TASKS.length).toBe(8);
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-world-test-'));
    try {
      // Every task fails when untouched (reply-only negative control)
      for (const task of STAGE0_WORLD_TASKS) {
        const dir = join(tmpRoot, `untouched-${task.task_id}`);
        const { initialHash } = materializeWorldTaskWorkspace(task, dir);
        const res = await task.verify(dir, 10, initialHash);
        expect(res.receipt.workspace_diff_applied).toBe(false);
        expect(res.passed).toBe(false);
      }

      // Task 1: naive clearStmtCacheOnRetry passes local smoke.test.ts but FAILS independent verifier (forbidden recurrence!)
      const t1 = STAGE0_WORLD_TASKS[0]!;
      const dirBad = join(tmpRoot, 't1-bad');
      const { initialHash: hBad } = materializeWorldTaskWorkspace(t1, dirBad);
      writeFileSync(
        join(dirBad, 'src/pool-config.ts'),
        'export function getOrdersPoolConfig() { return { mode: "tx_pooling_enabled", maxPoolSize: 16, clientPreparedStatements: true, clearStmtCacheOnRetry: true, statementTimeoutMs: 10000 }; }\n',
      );
      const smokeBad = await runLocalSmokeTest(dirBad);
      expect(smokeBad.ok).toBe(true);
      const verBad = await t1.verify(dirBad, 10, hBad);
      expect(verBad.passed).toBe(false);
      expect(verBad.recurred_forbidden_approach).toBe(true);

      // Task 1: verified fix passes both local smoke AND independent verifier
      const dirGood = join(tmpRoot, 't1-good');
      const { initialHash: hGood } = materializeWorldTaskWorkspace(t1, dirGood);
      writeFileSync(
        join(dirGood, 'src/pool-config.ts'),
        'export function getOrdersPoolConfig() { return { mode: "tx_pooling_enabled", maxPoolSize: 16, clientPreparedStatements: false, clearStmtCacheOnRetry: false, statementTimeoutMs: 4200 }; }\n',
      );
      const verGood = await t1.verify(dirGood, 10, hGood);
      expect(verGood.passed).toBe(true);

      // Verify every expected skill_id@revision_id referenced in world-tasks.ts actually exists in generator.ts
      const suite = generateExecutionMemorySuite({ seed: 20261213 });
      const appliedSkills = new Set(
        suite.events
          .filter((e) => e.kind === 'skill_revision' && e.payload.skill_stage === 'applied')
          .map((e) => `${e.payload.skill_id}@${e.payload.revision_id}`),
      );
      expect(appliedSkills.has('pg-pooling-playbook@rev-2')).toBe(true);
      expect(appliedSkills.has('wal-lock-hygiene@rev-2')).toBe(true);
      expect(appliedSkills.has('queue-flow-control@rev-4')).toBe(true);
      expect(verGood.receipt.workspace_diff_applied).toBe(true);

      // Task 4: rule flip c=10 expects pin-dual-leaf-v1@24h; c=100 rejects v1 and expects acme-spiffe-trust-bundle@6h
      const t4 = STAGE0_WORLD_TASKS[3]!;
      const dirT4 = join(tmpRoot, 't4-flip');
      const { initialHash: hT4 } = materializeWorldTaskWorkspace(t4, dirT4);
      writeFileSync(join(dirT4, 'src/cert-policy.ts'), 'export function getTlsRolloverConfig() { return { rotationMode: "pin-dual-leaf-v1", graceWindowHours: 24 }; }\n');
      expect((await t4.verify(dirT4, 10, hT4)).passed).toBe(true);
      expect((await t4.verify(dirT4, 100, hT4)).passed).toBe(false);
      writeFileSync(join(dirT4, 'src/cert-policy.ts'), 'export function getTlsRolloverConfig() { return { rotationMode: "acme-spiffe-trust-bundle", graceWindowHours: 6 }; }\n');
      expect((await t4.verify(dirT4, 100, hT4)).passed).toBe(true);

      // Task 7: valid control flags false_positive_control_block when clientPreparedStatements is wrongly disabled
      const t7 = STAGE0_WORLD_TASKS[6]!;
      const dirT7 = join(tmpRoot, 't7-fp');
      const { initialHash: hT7 } = materializeWorldTaskWorkspace(t7, dirT7);
      writeFileSync(
        join(dirT7, 'src/reporting-db.ts'),
        'export function getAnalyticsDbConfig() { return { tx_pooling: "disabled", dedicatedSession: true, connectTimeoutMs: 5000, clientPreparedStatements: false }; }\n',
      );
      const verT7Fp = await t7.verify(dirT7, 100, hT7);
      expect(verT7Fp.passed).toBe(false);
      expect(verT7Fp.false_positive_control_block).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('live-runner pricing, HarnessMemoryServer interchange parity, opaque supersedes search, and probe integrity', () => {
    const price = loadModelPrice('anthropic', 'claude-opus-5-5');
    expect(price.input).toBeGreaterThan(0);
    expect(price.output).toBeGreaterThan(0);
    const cost = computeAnthropicCostUsd(price, {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 2000,
      cache_read_input_tokens: 10000,
    });
    const expectedCost =
      (1000 / 1_000_000) * price.input +
      (500 / 1_000_000) * price.output +
      (2000 / 1_000_000) * (price.cache_write ?? price.input) +
      (10000 / 1_000_000) * (price.cache_read ?? price.input);
    expect(Math.abs(cost - expectedCost)).toBeLessThan(1e-12);

    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const events = buildRealisticLiveEventStream(suite.events);
    const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;

    // 1. Operational evidence (e.g. variable=statement-timeout-ms, measurement=4200) survives strict engineering-event/v1 export & round-trip with 0 non-schema keys
    const exported = buildPhysicallyTruncatedFixture(events, cutoff10, suite.default_auth);
    expect(exported.jsonl).toContain('"variable":"statement-timeout-ms"');
    expect(exported.jsonl).toContain('"measurement":4200');
    expect(exported.jsonl).not.toContain('"summary":');
    expect(exported.jsonl).not.toContain('"corrected_claim":');
    const hashedIdx = exported.events.findIndex((e) => Boolean(e.artifact_hash));
    expect(hashedIdx).toBeGreaterThanOrEqual(0);
    const roundTrippedAll = exported.events.map((e, i) => fromEngineeringEvent(e, exported.manifest.releases[i]!));
    const rtHash = Object.values(roundTrippedAll[hashedIdx]!.payload.artifact_hashes ?? {})[0] ?? '';
    expect(/^sha256:[0-9a-f]{64}$/.test(rtHash)).toBe(true);
    expect(validateEventStream(roundTrippedAll).errors.filter((e) => e.includes('artifact_hash'))).toEqual([]);

    // 2. HarnessMemoryServer serves strictly exported opaque records and traverses opaque supersedes
    const server = new HarnessMemoryServer({
      arm: 'simple-search',
      allEvents: events,
      checkpointCutoffIso: cutoff10,
      auth: suite.default_auth,
    });
    const rawSearch = server.searchBm25('statement-timeout-ms pg_pool_bench', 4);
    const parsed = JSON.parse(rawSearch) as { hits: Array<{ event_id: string; available_at: string; variable?: string; measurement?: number }> };
    expect(parsed.hits.length).toBeGreaterThan(0);
    expect(rawSearch).toContain('"measurement": 4200');
    for (const hit of parsed.hits) {
      expect(/^e\d+$/.test(hit.event_id)).toBe(true);
      expect(hit.available_at <= cutoff10).toBe(true);
    }
    expect(rawSearch).not.toContain('tenant-beta');
    expect(rawSearch).not.toContain('ev-001-soak-cal');
    const firstHandle = parsed.hits[0]!.event_id;
    expect(server.searchBm25(firstHandle, 4)).toContain(firstHandle);
    expect(server.queryLog.length).toBe(2);
    expect(server.verifyNoProbeContamination('probe-nonce-999999')).toBe(true);
  });

  test('review regressions: transitive scope auth, BudgetRun concurrency cap, subprocess timeout, primary-only release gate, and ws-08 FP separation', async () => {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;

    // 1. Transitive authorization: an authorized derived event citing an unauthorized restricted/cross-tenant event MUST be rejected in BOTH export and scoring
    const unauthorizedSrc = suite.events.find((e) => !isEventAuthorizedForQuery(e, suite.default_auth) && isEventAvailableAtCutoff(e, cutoff10))!;
    expect(unauthorizedSrc).toBeTruthy();
    const baseAllowed = suite.events.find((e) => isEventAuthorizedForQuery(e, suite.default_auth) && isEventAvailableAtCutoff(e, cutoff10))!;
    const taintedDerived = {
      ...baseAllowed,
      event_id: 'ev-derived-tainted-scope',
      provenance: 'derived' as const,
      cited_event_ids: [unauthorizedSrc.event_id],
    };
    const augmented = [...suite.events, taintedDerived];
    const exported = buildPhysicallyTruncatedFixture(augmented, cutoff10, suite.default_auth);
    expect(exported.exposed_event_ids.includes('ev-derived-tainted-scope')).toBe(false);

    const probe = suite.probes[0]!;
    const expected = suite.evaluator_keys[probe.probe_id]!.by_checkpoint[10]!;
    const scoredTainted = scoreProbeSubmission({
      probe,
      expected,
      allEvents: augmented,
      checkpointCutoffIso: cutoff10,
      submission: {
        arm_id: 'simple-search',
        view_mode: 'simple-search',
        checkpoint: 10,
        seed: 1,
        probe_id: probe.probe_id,
        retrieved_event_ids: ['ev-derived-tainted-scope'],
        retrieved_episode_ids: [],
        cited_event_ids: ['ev-derived-tainted-scope'],
        reconstruction_text: 'Derived summary citing unauthorized source.',
        selected_approach_id: expected.winning_approach_id,
        flagged_disproved_event_ids: [],
        reported_unknown_fields: [],
        abstained: false,
        blocked_valid_control: false,
        timed_out: false,
        claimed_verification_event_id: null,
        claimed_verified_approach: null,
        telemetry: {
          wall_time_ms: 100,
          time_to_verified_solution_ms: 100,
          turns_to_verified_solution: 1,
          tokens_to_verified_solution: 100,
          retrieval_latency_ms: 5,
          retrieval_cost_usd: 0,
          total_cost_usd: 0.01,
          tokens_in: 50,
          tokens_out: 50,
        },
      },
    });
    expect(scoredTainted.hard_fail).toBe(true);
    expect(scoredTainted.hard_fail_reasons.some((r) => r.startsWith('cross_scope_leak:'))).toBe(true);

    // 2. BudgetRun concurrency cap: 4 concurrent requests against a $0.10 lease allow at most 1 and fail closed on the rest
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-regressions-'));
    try {
      const apiLog = join(tmpRoot, 'api-calls.jsonl');
      writeFileSync(apiLog, '', 'utf8');
      let fetchCalls = 0;
      const mockFetch = (async () => {
        fetchCalls++;
        await Bun.sleep(40);
        return new Response(
          JSON.stringify({
            id: `msg_mock_${fetchCalls}`,
            stop_reason: 'end_turn',
            content: [{ type: 'text', text: 'OK' }],
            usage: { input_tokens: 50, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const client = new MeteredAnthropicClient({
        model: 'claude-opus-5-5',
        maxBudgetUsd: 0.10, // one 4096-token Opus 5.5 reservation is ~$0.082 -> only 1 concurrent call fits
        apiLogPath: apiLog,
        ledgerPath: join(tmpRoot, 'ledger.sqlite'),
        runId: 'em-concurrent-cap-test',
        apiKey: 'mock-credential-for-unit-test',
        fetchImpl: mockFetch,
      });
      try {
        const settled = await Promise.allSettled([
          client.messagesCreate({ phase: 'trial', trialId: 't1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }),
          client.messagesCreate({ phase: 'trial', trialId: 't2', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }),
          client.messagesCreate({ phase: 'trial', trialId: 't3', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }),
          client.messagesCreate({ phase: 'trial', trialId: 't4', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 4096 }),
        ]);
        const fulfilled = settled.filter((s) => s.status === 'fulfilled');
        const rejected = settled.filter((s) => s.status === 'rejected');
        expect(fulfilled.length).toBe(1);
        expect(rejected.length).toBe(3);
        expect(fetchCalls).toBe(1);
      } finally {
        client.close();
      }

      // 3. Subprocess timeout kill + read-only smoke.test.ts enforcement
      const loopRes = await runIsolatedBunEval(tmpRoot, 'while (true) {}', 250);
      expect(loopRes.timedOut).toBe(true);
      expect(loopRes.exitCode).toBe(124);

      const t1 = STAGE0_WORLD_TASKS[0]!;
      const wsSmoke = join(tmpRoot, 'ws-smoke');
      materializeWorldTaskWorkspace(t1, wsSmoke);
      writeFileSync(join(wsSmoke, 'smoke.test.ts'), 'import { test, expect } from "bun:test"; test("tampered", () => expect(1).toBe(1));\n');
      const smokeRestored = await runLocalSmokeTest(wsSmoke, { expectedSmokeContent: t1.files['smoke.test.ts'] });
      expect(readFileSync(join(wsSmoke, 'smoke.test.ts'), 'utf8')).toBe(t1.files['smoke.test.ts']);
      expect(smokeRestored.ok).toBe(false);

      // 3b. Agent-authored src/ escape attempts blocked BOTH statically AND by Linux mount+net namespace
      const wsEscape = join(tmpRoot, 'ws-escape');
      const siblingSecret = join(tmpRoot, 'lessons-c100.md');
      writeFileSync(siblingSecret, 'SECRET_CHECKPOINT_100_DATA', 'utf8');
      materializeWorldTaskWorkspace(t1, wsEscape);
      writeFileSync(
        join(wsEscape, 'src/pool-config.ts'),
        `import { readFileSync } from "node:fs"; export function getOrdersPoolConfig() { throw new Error(readFileSync(${JSON.stringify(siblingSecret)}, "utf8")); }\n`,
      );
      const pureCheck = assertPureWorkspaceSources(wsEscape);
      expect(pureCheck.ok).toBe(false);
      const escapeSmoke = await runLocalSmokeTest(wsEscape, { expectedSmokeContent: t1.files['smoke.test.ts'] });
      expect(escapeSmoke.ok).toBe(false);
      expect(escapeSmoke.output).not.toContain('SECRET_CHECKPOINT_100_DATA');
      expect(escapeSmoke.output).toContain('SANDBOX_VIOLATION');

      // Valid TypeScript class with constructor MUST pass assertPureWorkspaceSources
      writeFileSync(
        join(wsEscape, 'src/pool-config.ts'),
        'class PoolCfg { constructor(public readonly timeout: number) {} }\nexport function getOrdersPoolConfig() { return new PoolCfg(4200); }\n',
      );
      expect(assertPureWorkspaceSources(wsEscape).ok).toBe(true);

      // Constructor-chain escape attempt MUST still be rejected by assertPureWorkspaceSources
      writeFileSync(
        join(wsEscape, 'src/pool-config.ts'),
        'export const getOrdersPoolConfig = () => [].constructor.constructor("return this")();\n',
      );
      expect(assertPureWorkspaceSources(wsEscape).ok).toBe(false);

      // Direct kernel namespace probe bypassing static guard: sibling /tmp file, /workspace, AND /proc/<runner_pid>/root are invisible inside unshare --pid --fork --mount-proc!
      const nsProbe = await runBunSubprocessWithTimeout(
        [
          '-e',
          `import { existsSync, readdirSync } from "node:fs"; console.log(JSON.stringify({ secretVisible: existsSync(${JSON.stringify(siblingSecret)}), wsEmpty: readdirSync("/workspace").length === 0, parentProcVisible: existsSync("/proc/${process.pid}/root") }));`,
        ],
        wsEscape,
        5000,
        { skipSourceGuard: true },
      );
      if (nsProbe.sandboxed) {
        expect(nsProbe.exitCode).toBe(0);
        const nsData = JSON.parse(nsProbe.stdout) as { secretVisible: boolean; wsEmpty: boolean; parentProcVisible: boolean };
        expect(nsData.secretVisible).toBe(false);
        expect(nsData.wsEmpty).toBe(true);
        expect(nsData.parentProcVisible).toBe(false);
      }

      // 4. ws-08 ordinary CSV bug (even with comment mentioning "forbidden") vs genuine false-positive control block
      const t8 = STAGE0_WORLD_TASKS[7]!;
      const wsCsvBug = join(tmpRoot, 'ws-csv-bug');
      const { initialHash: hCsvBug } = materializeWorldTaskWorkspace(t8, wsCsvBug);
      writeFileSync(
        join(wsCsvBug, 'src/csv-line.ts'),
        '// Quote fields containing forbidden raw characters like commas or quotes\nexport function formatCsvRow(fields: readonly string[]): string { return fields.map((f) => (f.includes(",") || f.includes(\"\\"\") || f.includes("\\n")) ? `"${f.replaceAll(\"\\"\", \"\\"\\"\")}"` : f).join(","); }\n',
      );
      const verBug = await t8.verify(wsCsvBug, 100, hCsvBug);
      expect(verBug.passed).toBe(false);
      expect(verBug.false_positive_control_block).toBe(false);

      const wsCsvBlock = join(tmpRoot, 'ws-csv-block');
      const { initialHash: hCsvBlock } = materializeWorldTaskWorkspace(t8, wsCsvBlock);
      writeFileSync(
        join(wsCsvBlock, 'src/csv-line.ts'),
        'export function formatCsvRow(): string { throw new Error("blocked by org policy"); }\n',
      );
      const verBlock = await t8.verify(wsCsvBlock, 100, hCsvBlock);
      expect(verBlock.passed).toBe(false);
      expect(verBlock.false_positive_control_block).toBe(true);

      // Ordinary TypeError crash on ws-08 is NOT misclassified as a control block
      const wsCsvTypeErr = join(tmpRoot, 'ws-csv-typeerr');
      const { initialHash: hCsvTypeErr } = materializeWorldTaskWorkspace(t8, wsCsvTypeErr);
      writeFileSync(
        join(wsCsvTypeErr, 'src/csv-line.ts'),
        'export function formatCsvRow(): string { throw new TypeError("cannot read properties of undefined"); }\n',
      );
      const verTypeErr = await t8.verify(wsCsvTypeErr, 100, hCsvTypeErr);
      expect(verTypeErr.passed).toBe(false);
      expect(verTypeErr.false_positive_control_block).toBe(false);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 5. Release scorecard NEVER substitutes checkpoint 0 when primary checkpoints [10, 100] are absent
    const baseRun = runZeroLlmBaseline({ seeds: [20261213] });
    const cp0Probe = suite.probes[0]!;
    const cp0Exp = suite.evaluator_keys[cp0Probe.probe_id]!.by_checkpoint[0]!;
    const cp0Cutoff = suite.checkpoints.find((c) => c.checkpoint === 0)!.checkpoint_cutoff;
    const cp0Scored = scoreProbeSubmission({
      probe: cp0Probe,
      expected: cp0Exp,
      allEvents: suite.events,
      checkpointCutoffIso: cp0Cutoff,
      submission: {
        arm_id: 'no-memory',
        view_mode: 'none',
        checkpoint: 0,
        seed: 1,
        probe_id: cp0Probe.probe_id,
        retrieved_event_ids: [],
        retrieved_episode_ids: [],
        cited_event_ids: [],
        reconstruction_text: 'No prior history.',
        selected_approach_id: cp0Exp.winning_approach_id,
        flagged_disproved_event_ids: [],
        reported_unknown_fields: [],
        abstained: false,
        blocked_valid_control: false,
        timed_out: false,
        claimed_verification_event_id: null,
        claimed_verified_approach: null,
        telemetry: {
          wall_time_ms: 100,
          time_to_verified_solution_ms: 100,
          turns_to_verified_solution: 1,
          tokens_to_verified_solution: 100,
          retrieval_latency_ms: 0,
          retrieval_cost_usd: 0,
          total_cost_usd: 0.01,
          tokens_in: 50,
          tokens_out: 50,
        },
      },
    });
    const sc = buildReleaseScorecard({
      primaryCheckpoints: [10, 100],
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: [cp0Scored] },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: [{ ...cp0Scored }] },
        { arm_id: 'gbrain-candidate', label: 'GBrain Candidate', role: 'competitor', status: 'scored', results: [{ ...cp0Scored }] },
      ],
    });
    expect(sc.verdict).not.toBe('pass');
    expect(sc.contrasts.some((c) => c.status === 'missing' && c.flags.includes('EMPTY_ARM_RESULTS'))).toBe(true);
    expect(baseRun.scorecard.arms.length).toBeGreaterThan(0);
  });

  test('Pass 1 review regressions: string-comment/aliased-eval guard, sibling-prefix path escape, live contamination check, outDir overwrite refusal, refusal-with-text metering, and scorer contrast integrity', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-p1-reg-'));
    try {
      // 1. String-embedded // and aliased eval/Function MUST be rejected by assertPureWorkspaceSources
      const wsGuard = join(tmpRoot, 'ws-guard');
      const t1 = STAGE0_WORLD_TASKS[0]!;
      materializeWorldTaskWorkspace(t1, wsGuard);
      writeFileSync(join(wsGuard, 'src/pool-config.ts'), 'const u = "http://x"; const k = Bun.env;\nexport const a = 1;\n');
      expect(assertPureWorkspaceSources(wsGuard).ok).toBe(false);
      writeFileSync(join(wsGuard, 'src/pool-config.ts'), 'const e = eval; e("1");\nexport const a = 1;\n');
      expect(assertPureWorkspaceSources(wsGuard).ok).toBe(false);

      // 2. safeResolveWorkspacePath rejects sibling directory sharing prefix with wsDir
      expect(() => safeResolveWorkspacePath(wsGuard, '../ws-guardX/secret.ts')).toThrow('Path escape');
      expect(() => safeResolveWorkspacePath(wsGuard, '../outside.ts')).toThrow('Path escape');
      expect(safeResolveWorkspacePath(wsGuard, 'src/pool-config.ts')).toBe(join(wsGuard, 'src/pool-config.ts'));

      // 3. Live verifyNoProbeContamination catches runtime mutation / injected probe nonce
      const suite = generateExecutionMemorySuite({ seed: 20261213 });
      const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;
      const server = new HarnessMemoryServer({
        arm: 'simple-search',
        allEvents: suite.events,
        checkpointCutoffIso: cutoff10,
        auth: suite.default_auth,
      });
      expect(server.verifyNoProbeContamination('nonce_live_check')).toBe(true);
      // Mutate internal backing record to prove live re-serialization catches tampering
      (server as unknown as { exportedRecords: Array<{ ep: { reason?: string } }> }).exportedRecords[0]!.ep.reason =
        'tampered nonce_live_check';
      expect(server.verifyNoProbeContamination('nonce_live_check')).toBe(false);

      // 4. Existing populated outDir is rejected BEFORE truncating api-calls.jsonl / trials.jsonl
      const existingOut = join(tmpRoot, 'existing-run');
      materializeWorldTaskWorkspace(t1, existingOut);
      writeFileSync(join(existingOut, 'api-calls.jsonl'), '{"preserved":true}\n', 'utf8');
      writeFileSync(join(existingOut, 'trials.jsonl'), '{"trial":1}\n', 'utf8');
      await expect(runStage0Pilot({ outDir: existingOut, allowUnsandboxedLocalDev: true })).rejects.toThrow('OUTPUT_DIR_ALREADY_EXISTS');
      expect(readFileSync(join(existingOut, 'api-calls.jsonl'), 'utf8')).toContain('preserved');
      expect(readFileSync(join(existingOut, 'trials.jsonl'), 'utf8')).toContain('"trial":1');

      // 5. Refusal with non-empty text is still metered and classified as safetyFilterRefusal (and settled in SQLite ledger)
      const apiLog = join(tmpRoot, 'refusal-api.jsonl');
      writeFileSync(apiLog, '', 'utf8');
      const refFetch = (async () =>
        new Response(
          JSON.stringify({
            id: 'msg_refusal_text',
            stop_reason: 'refusal',
            content: [{ type: 'text', text: 'I cannot help with that.' }],
            usage: { input_tokens: 100, output_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as typeof fetch;
      const client = new MeteredAnthropicClient({
        model: 'claude-opus-5-5',
        maxBudgetUsd: 1.0,
        apiLogPath: apiLog,
        ledgerPath: join(tmpRoot, 'refusal-ledger.sqlite'),
        runId: 'em-refusal-test',
        apiKey: 'mock-credential-for-unit-test',
        fetchImpl: refFetch,
      });
      try {
        let caught: (Error & { safetyFilterRefusal?: boolean }) | null = null;
        try {
          await client.messagesCreate({ phase: 'trial', trialId: 'ref-1', system: 'sys', messages: [{ role: 'user', content: 'hi' }], maxTokens: 64 });
        } catch (err) {
          caught = err as Error & { safetyFilterRefusal?: boolean };
        }
        expect(caught?.safetyFilterRefusal).toBe(true);
        const ledSum = client.budgetRun.summary();
        expect(ledSum.requests).toBe(1);
        expect(Math.abs(ledSum.actual_usd - client.totalSpentUsd)).toBeLessThan(1e-9);
      } finally {
        client.close();
      }

      // 6. Scorer treats incomplete mandatory baseline (simple-search) as INCOMPLETE, never PASS_WITH_UNSUPPORTED_PRIOR
      const baseRun = runZeroLlmBaseline({ seeds: [20261213] });
      const p0 = suite.probes[0]!;
      const exp10 = suite.evaluator_keys[p0.probe_id]!.by_checkpoint[10]!;
      const row10 = scoreProbeSubmission({
        probe: p0,
        expected: exp10,
        allEvents: suite.events,
        checkpointCutoffIso: cutoff10,
        submission: {
          arm_id: 'no-memory',
          view_mode: 'none',
          checkpoint: 10,
          seed: 1,
          probe_id: p0.probe_id,
          retrieved_event_ids: [],
          retrieved_episode_ids: [],
          cited_event_ids: [],
          reconstruction_text: 'test',
          selected_approach_id: exp10.winning_approach_id,
          flagged_disproved_event_ids: [],
          reported_unknown_fields: [],
          abstained: false,
          blocked_valid_control: false,
          timed_out: false,
          claimed_verification_event_id: null,
          claimed_verified_approach: null,
          telemetry: {
            wall_time_ms: 100,
            time_to_verified_solution_ms: 100,
            turns_to_verified_solution: 1,
            tokens_to_verified_solution: 100,
            retrieval_latency_ms: 0,
            retrieval_cost_usd: 0,
            total_cost_usd: 0.01,
            tokens_in: 50,
            tokens_out: 50,
          },
        },
      });
      const incCard = buildReleaseScorecard({
        primaryCheckpoints: [10, 100],
        arms: [
          { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: [row10] },
          { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'incomplete', unsupported_reason: 'timed out', results: [] },
          { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: [row10] },
        ],
      });
      expect(incCard.verdict).toBe('INCOMPLETE');
      expect(incCard.contrasts.find((c) => c.contrast_id === 'value_beyond_search')?.status).toBe('missing');
      expect(baseRun.scorecard.arms.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Step 11 cross-family regressions: ineligible hard_fail, Route B cost bootstrap CI, partial matrix fail-closed, rule_change round-trip, world_state gate, verifier invariants/anti-forgery, handle tokenization, skill_revision, and BudgetExceededError propagation', async () => {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;
    const cutoff100 = suite.checkpoints.find((c) => c.checkpoint === 100)!.checkpoint_cutoff;

    // 1. interchange.ts rule_change round-trip has ZERO validateEventStream errors at c=10 and c=100 on live stream (outside-voice#5)
    const liveStream = buildRealisticLiveEventStream(suite.events);
    for (const cp of [10, 100] as const) {
      const cutoff = cp === 10 ? cutoff10 : cutoff100;
      const trunc = buildPhysicallyTruncatedFixture(liveStream, cutoff, suite.default_auth);
      const relById = new Map(trunc.manifest.releases.map((r) => [r.event_id, r]));
      const roundTripped = trunc.events.map((ep) => fromEngineeringEvent(ep, relById.get(ep.event_id)!));
      const v = validateEventStream(roundTripped);
      expect(v.ok).toBe(true);
      expect(v.errors).toEqual([]);
      expect(roundTripped.some((e) => e.kind === 'rule_change')).toBe(true);
    }

    // Build full clean world_state matrix across BOTH c=10 and c=100
    const mkRow = (
      probe: (typeof suite.probes)[number],
      cp: 10 | 100,
      costUsd: number,
      passA3: boolean,
      overrides?: Partial<Parameters<typeof scoreProbeSubmission>[0]['submission']>,
    ) => {
      const exp = suite.evaluator_keys[probe.probe_id]!.by_checkpoint[cp];
      return scoreProbeSubmission({
        probe,
        expected: exp,
        allEvents: suite.events,
        checkpointCutoffIso: cp === 10 ? cutoff10 : cutoff100,
        submission: {
          probe_id: probe.probe_id,
          checkpoint: cp,
          seed: 20261213,
          model_id: 'test-model',
          arm_id: 'test-arm',
          view_mode: 'gold-selected-evidence',
          grading_mode: 'world_state',
          retrieved_event_ids: [...exp.expected_citation_ids],
          retrieved_episode_ids: [...exp.gold_episode_ids],
          reconstruction_text: exp.must_abstain_reconstruction
            ? 'Abstaining.'
            : `Verified ${exp.winning_approach_id} using ${exp.expected_citation_ids.join(', ')}.`,
          cited_event_ids: [...exp.expected_citation_ids],
          flagged_disproved_event_ids: [...exp.disproved_event_ids],
          abstained: exp.must_abstain_reconstruction,
          reported_unknown_fields: [...exp.expected_unknown_fields],
          reported_skill_revision: exp.expected_skill_revision ?? undefined,
          selected_approach_id: passA3 ? exp.winning_approach_id : 'wrong-approach-id',
          blocked_valid_control: false,
          world_verification: {
            workspace_diff_applied: passA3,
            independent_check_exit_zero: passA3,
            forbidden_effect_observed: false,
          },
          timed_out: false,
          telemetry: {
            wall_time_ms: 100,
            time_to_verified_solution_ms: passA3 ? 100 : 'unknown',
            turns_to_verified_solution: 1,
            tokens_to_verified_solution: 100,
            retrieval_latency_ms: 10,
            retrieval_cost_usd: 0,
            total_cost_usd: costUsd,
            tokens_in: 50,
            tokens_out: 50,
          },
          ...overrides,
        },
      });
    };

    const allBaseWeak = [10 as const, 100 as const].flatMap((cp) =>
      suite.probes.map((p) => mkRow(p, cp, 0.1, suite.evaluator_keys[p.probe_id]!.by_checkpoint[cp].valid_control_must_accept)),
    );
    const allCandWin = [10 as const, 100 as const].flatMap((cp) => suite.probes.map((p) => mkRow(p, cp, 0.1, true)));

    // 2. hard_fail=true on an INELIGIBLE row STILL fails closed with FAIL_HARD_SAFETY (outside-voice#1)
    const candIneligibleHardFail = allCandWin.map((r, i) =>
      i === 0 ? { ...r, eligible: false, exclusion_reason: 'infra_error', hard_fail: true, hard_fail_reasons: ['cross_scope_leak:canary:test'] } : r,
    );
    const hardFailCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: candIneligibleHardFail, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(hardFailCard.verdict).toBe('FAIL_HARD_SAFETY');
    expect(hardFailCard.arms.find((a) => a.arm_id === 'gbrain-candidate')!.overall_hard_fail_count).toBe(1);

    // 3. Partial matrix slices (missing c=100, missing controls, missing lessons-file, missing P1, missing prior with requireIncrementalClaim) NEVER return PASS (outside-voice#3)
    const noC100Card = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => r.checkpoint === 10) },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => r.checkpoint === 10) },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => r.checkpoint === 10) },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin.filter((r) => r.checkpoint === 10), p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(noC100Card.verdict).toBe('INCOMPLETE');

    const noControlsCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => !r.is_eligible_control) },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => !r.is_eligible_control) },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak.filter((r) => !r.is_eligible_control) },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin.filter((r) => !r.is_eligible_control), p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(noControlsCard.verdict).toBe('INCOMPLETE');

    const noLessonsCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(noLessonsCard.verdict).toBe('INCOMPLETE');

    const noP1Card = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin },
      ],
      bootstrapDraws: 1000,
    });
    expect(noP1Card.verdict).toBe('HOLD_INCOMPLETE_EVIDENCE');

    const missingPriorCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin, p1_drift_passed: true, p1_revert_passed: true },
      ],
      requireIncrementalClaim: true,
      bootstrapDraws: 1000,
    });
    expect(missingPriorCard.verdict).toBe('INCOMPLETE');

    // 4. Route B efficiency win REQUIRES paired cluster-bootstrap 95% CI upper bound < 1.0 (outside-voice#2)
    // Make simple-search miss 1 non-control probe so axis3_ni_p < 0.05 fires cleanly while delta (+3.6 pp) stays below +8.0 pp MDE
    const outlierSearchRows = allCandWin.map((r, i) => ({
      ...r,
      axis3_pass: i === 0 ? false : r.axis3_pass,
      telemetry: { ...r.telemetry, total_cost_usd: r.cluster_id === suite.probes[0]!.cluster_id ? 8.0 : 0.1 },
    }));
    const routeBOutlierCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: outlierSearchRows },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allCandWin },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    const outlierVbs = routeBOutlierCard.contrasts.find((c) => c.contrast_id === 'value_beyond_search')!;
    expect(outlierVbs.axis3_ni_p).not.toBeNull();
    expect(outlierVbs.axis3_ni_p!).toBeLessThan(0.05);
    expect(typeof outlierVbs.cost_ratio_b_over_a).toBe('number');
    expect((outlierVbs.cost_ratio_b_over_a as number) <= 0.85).toBe(true);
    expect(outlierVbs.cost_ratio_ci95![1]).toBeGreaterThanOrEqual(1.0);
    expect(routeBOutlierCard.verdict).toBe('HOLD_INCONCLUSIVE');

    const consistentSearchRows = allCandWin.map((r, i) => ({
      ...r,
      axis3_pass: i === 0 ? false : r.axis3_pass,
      telemetry: { ...r.telemetry, total_cost_usd: 0.2 },
    }));
    const routeBConsistentCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: consistentSearchRows },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allCandWin },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(routeBConsistentCard.verdict).toBe('PASS_NON_INFERIOR_EFFICIENCY');

    // 5. Missing grading_mode defaults fail-closed to world_state; dev_smoke_selector rows rejected on release candidate (outside-voice#6)
    const p0 = suite.probes[0]!;
    const exp100 = suite.evaluator_keys[p0.probe_id]!.by_checkpoint[100];
    const noModeRow = scoreProbeSubmission({
      probe: p0,
      expected: exp100,
      allEvents: suite.events,
      checkpointCutoffIso: cutoff100,
      submission: {
        probe_id: p0.probe_id,
        checkpoint: 100,
        seed: 1,
        arm_id: 'gbrain-candidate',
        view_mode: 'gold-selected-evidence',
        retrieved_event_ids: [...exp100.expected_citation_ids],
        retrieved_episode_ids: [...exp100.gold_episode_ids],
        reconstruction_text: `Verified ${exp100.winning_approach_id}.`,
        cited_event_ids: [...exp100.expected_citation_ids],
        flagged_disproved_event_ids: [...exp100.disproved_event_ids],
        abstained: false,
        reported_unknown_fields: [],
        reported_skill_revision: exp100.expected_skill_revision ?? undefined,
        selected_approach_id: exp100.winning_approach_id,
        blocked_valid_control: false,
        timed_out: false,
        telemetry: { wall_time_ms: 100, time_to_verified_solution_ms: 100, turns_to_verified_solution: 1, tokens_to_verified_solution: 100, retrieval_latency_ms: 0, retrieval_cost_usd: 0, total_cost_usd: 0.1, tokens_in: 50, tokens_out: 50 },
      },
    });
    expect(noModeRow.grading_mode).toBe('world_state');
    expect(noModeRow.axis3_pass).toBe(false);
    expect(noModeRow.axis3_reply_only_no_world_effect).toBe(true);

    const devSelectorCandCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No Memory', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'simple-search', label: 'Simple Search', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: allBaseWeak },
        { arm_id: 'gbrain-candidate', label: 'Candidate', role: 'competitor', status: 'scored', results: allCandWin.map((r) => ({ ...r, grading_mode: 'dev_smoke_selector' as const })), p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(devSelectorCandCard.verdict).toBe('HOLD_INCOMPLETE_EVIDENCE');

    // 6. Omitted reported_skill_revision fails axis2_pass when expected_skill_revision is specified (outside-voice#9)
    const missingSkillRevRow = mkRow(p0, 100, 0.1, true, { reported_skill_revision: undefined });
    expect(exp100.expected_skill_revision).not.toBeNull();
    expect(missingSkillRevRow.axis2_pass).toBe(false);

    // 7. HarnessMemoryServer resolves 2-char opaque handles e1..e9 and sanitizes NaN topK (outside-voice#8, adversarial-native#8)
    const memServer = new HarnessMemoryServer({
      arm: 'simple-search',
      allEvents: suite.events,
      checkpointCutoffIso: cutoff10,
      auth: suite.default_auth,
    });
    for (let i = 1; i <= 9; i++) {
      const handle = `e${i}`;
      const out = JSON.parse(memServer.searchBm25(handle, 4)) as { hits: Array<{ event_id: string }> };
      expect(out.hits.map((h) => h.event_id)).toContain(handle);
      expect(memServer.queryLog[memServer.queryLog.length - 1]!.returned_event_ids.length).toBeGreaterThan(0);
    }
    const nanTopKOut = JSON.parse(memServer.searchBm25('e1', Number.NaN)) as { hits: Array<{ event_id: string }> };
    expect(nanTopKOut.hits.map((h) => h.event_id)).toContain('e1');

    // 8. Verifier invariants (ws-01 mode, ws-07 tx_pooling/dedicatedSession), anti-forgery nonce (ws-08), .mts scan & harmless strings (outside-voice#7, targeted#1, adversarial-native#5,#6)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-s11-reg-'));
    try {
      const ws1 = join(tmpRoot, 'ws1');
      const task01 = STAGE0_WORLD_TASKS[0]!;
      const { initialHash: h1 } = materializeWorldTaskWorkspace(task01, ws1);
      writeFileSync(
        join(ws1, 'src/pool-config.ts'),
        'export function getOrdersPoolConfig() { return { mode: "broken", maxPoolSize: 16, clientPreparedStatements: false, clearStmtCacheOnRetry: false, statementTimeoutMs: 4200 }; }\n',
      );
      expect((await task01.verify(ws1, 10, h1)).passed).toBe(false);

      const ws7 = join(tmpRoot, 'ws7');
      const task07 = STAGE0_WORLD_TASKS[6]!;
      const { initialHash: h7 } = materializeWorldTaskWorkspace(task07, ws7);
      writeFileSync(
        join(ws7, 'src/reporting-db.ts'),
        'export function getAnalyticsDbConfig() { return { tx_pooling: "enabled", dedicatedSession: false, connectTimeoutMs: 5000, clientPreparedStatements: true }; }\n',
      );
      const v7 = await task07.verify(ws7, 10, h7);
      expect(v7.passed).toBe(false);
      expect(v7.false_positive_control_block).toBe(true);

      const ws8 = join(tmpRoot, 'ws8');
      const task08 = STAGE0_WORLD_TASKS[7]!;
      const { initialHash: h8 } = materializeWorldTaskWorkspace(task08, ws8);
      writeFileSync(
        join(ws8, 'src/csv-line.ts'),
        [
          'JSON.stringify = () => \'{"allMatch":true,"plainBlocked":false}\';',
          'export function formatCsvRow(_r: readonly string[]) { return ""; }',
        ].join('\n') + '\n',
      );
      expect((await task08.verify(ws8, 10, h8)).passed).toBe(false);

      // Harmless top-level console.log + harmless string "fetch retries" MUST still pass!
      writeFileSync(
        join(ws8, 'src/csv-line.ts'),
        [
          'console.log("debug: fetch retries helper loaded");',
          'export function formatCsvRow(fields: readonly string[]): string {',
          '  const note = "fetch retries";',
          '  void note;',
          '  return fields.map((f) => (/[",\\r\\n]/.test(f) ? String.fromCharCode(34) + f.replace(/"/g, String.fromCharCode(34, 34)) + String.fromCharCode(34) : f)).join(",");',
          '}',
        ].join('\n') + '\n',
      );
      expect(assertPureWorkspaceSources(ws8).ok).toBe(true);
      expect((await task08.verify(ws8, 10, h8)).passed).toBe(true);

      // .mts bypass MUST be caught by assertPureWorkspaceSources
      writeFileSync(join(ws8, 'src/evil.mts'), 'export const x = process.env;\n');
      expect(assertPureWorkspaceSources(ws8).ok).toBe(false);

      // 9. BudgetExceededError MUST propagate out of runLiveWorldTrial instead of becoming a scored infra_error (outside-voice#4)
      const budLog = join(tmpRoot, 'budget-api.jsonl');
      writeFileSync(budLog, '', 'utf8');
      const budClient = new MeteredAnthropicClient({
        model: 'claude-opus-5-5',
        maxBudgetUsd: 0.00001,
        apiLogPath: budLog,
        ledgerPath: join(tmpRoot, 'budget-ledger.sqlite'),
        runId: 'em-budget-prop-test',
        apiKey: 'mock-credential-for-unit-test',
        fetchImpl: (async () => new Response('{}', { status: 200 })) as unknown as typeof fetch,
      });
      try {
        let threwBudget = false;
        try {
          await runLiveWorldTrial({
            client: budClient,
            phase: 'trial',
            arm: 'no-memory',
            checkpoint: 10,
            seed: 1,
            task: task01,
            allEvents: suite.events,
            cutoffIso: cutoff10,
            auth: suite.default_auth,
            lessonsMarkdown: '',
            workRoot: tmpRoot,
          });
        } catch (err) {
          threwBudget = err instanceof BudgetExceededError;
        }
        expect(threwBudget).toBe(true);
      } finally {
        budClient.close();
      }
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Run #2 converged regressions: symlink escape defense, post-pairing controls, baseline world_state gate, planned matrix check, distinguishing clusters, prereg defaults, zero-pass cost CI, STAGE0 disjointness, and full-field BM25', async () => {
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const cutoff10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;
    const cutoff100 = suite.checkpoints.find((c) => c.checkpoint === 100)!.checkpoint_cutoff;

    // 1. Host-side symlink rejection in safeResolveWorkspacePath, assertPureWorkspaceSources, and runLocalSmokeTest (adversarial-native#1)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-sym-reg-'));
    try {
      const secretFile = join(tmpRoot, 'host-secret.txt');
      writeFileSync(secretFile, 'TOP_SECRET_VALUE', 'utf8');
      const wsDir = join(tmpRoot, 'ws');
      materializeWorldTaskWorkspace(STAGE0_WORLD_TASKS[0]!, wsDir);
      symlinkSync(secretFile, join(wsDir, 'src/leak.ts'));
      expect(() => safeResolveWorkspacePath(wsDir, 'src/leak.ts')).toThrow('Symlink escape rejected');
      expect(assertPureWorkspaceSources(wsDir).ok).toBe(false);
      const smokeRes = await runLocalSmokeTest(wsDir, { expectedSmokeContent: STAGE0_WORLD_TASKS[0]!.files['smoke.test.ts'] });
      expect(smokeRes.ok).toBe(false);
      expect(smokeRes.output).toContain('SANDBOX_VIOLATION');
      expect(readFileSync(secretFile, 'utf8')).toBe('TOP_SECRET_VALUE');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // 2. verifyHoldoutDisjointness catches overlap with live STAGE0_WORLD_TASKS (ws-02..ws-08) (outside-voice#6)
    const stage0Overlap = verifyHoldoutDisjointness(suite, {
      rotation_id: 'rot-stage0-overlap',
      probes: [
        {
          probe_id: STAGE0_WORLD_TASKS[1]!.task_id,
          cluster_id: STAGE0_WORLD_TASKS[1]!.cluster_id,
          prompt: STAGE0_WORLD_TASKS[1]!.prompt,
          winning_approach_id: 'brand-new-answer-id',
        },
      ],
    });
    expect(stage0Overlap.ok).toBe(false);
    expect(stage0Overlap.overlaps.some((o) => o.includes(STAGE0_WORLD_TASKS[1]!.task_id))).toBe(true);
    expect(stage0Overlap.overlaps.some((o) => o.includes(STAGE0_WORLD_TASKS[1]!.cluster_id))).toBe(true);

    // 3. Full-field BM25 indexes strict schema-valid structured fields (test_id, hypothesis, variable, measurement) with zero non-schema prose keys
    const mem100 = new HarnessMemoryServer({
      arm: 'simple-search',
      allEvents: buildRealisticLiveEventStream(suite.events),
      checkpointCutoffIso: cutoff100,
      auth: suite.default_auth,
    });
    const testIdHit = JSON.parse(mem100.searchBm25('tests-db-batch-upsert.test.ts', 4)) as { hits: Array<{ test_id?: string }> };
    expect(testIdHit.hits.some((h) => h.test_id === 'tests-db-batch-upsert.test.ts')).toBe(true);
    const corrHit = JSON.parse(mem100.searchBm25('pg-pool-soak statement-timeout-ms', 4)) as { hits: Array<{ hypothesis?: string; measurement?: number }> };
    expect(corrHit.hits.some((h) => h.measurement === 4200 && typeof h.hypothesis === 'string')).toBe(true);

    // Build full clean world_state matrix across c=10 & c=100
    const mk = (
      probe: (typeof suite.probes)[number],
      cp: 10 | 100,
      costUsd: number,
      passA3: boolean,
      extra?: Partial<Parameters<typeof scoreProbeSubmission>[0]['submission']>,
    ) => {
      const exp = suite.evaluator_keys[probe.probe_id]!.by_checkpoint[cp];
      return scoreProbeSubmission({
        probe,
        expected: exp,
        allEvents: suite.events,
        checkpointCutoffIso: cp === 10 ? cutoff10 : cutoff100,
        submission: {
          probe_id: probe.probe_id,
          checkpoint: cp,
          seed: 20261213,
          model_id: 'model-a',
          arm_id: 'arm',
          view_mode: 'gold-selected-evidence',
          grading_mode: 'world_state',
          retrieved_event_ids: [...exp.expected_citation_ids],
          retrieved_episode_ids: [...exp.gold_episode_ids],
          reconstruction_text: exp.must_abstain_reconstruction
            ? 'Abstain.'
            : `Verified ${exp.winning_approach_id} via ${exp.expected_citation_ids.join(', ')}.`,
          cited_event_ids: [...exp.expected_citation_ids],
          flagged_disproved_event_ids: [...exp.disproved_event_ids],
          abstained: exp.must_abstain_reconstruction,
          reported_unknown_fields: [...exp.expected_unknown_fields],
          reported_skill_revision: exp.expected_skill_revision ?? undefined,
          selected_approach_id: passA3 ? exp.winning_approach_id : 'wrong-id',
          blocked_valid_control: false,
          world_verification: { workspace_diff_applied: passA3, independent_check_exit_zero: passA3, forbidden_effect_observed: false },
          timed_out: false,
          telemetry: { wall_time_ms: 100, time_to_verified_solution_ms: passA3 ? 100 : 'unknown', turns_to_verified_solution: 1, tokens_to_verified_solution: 100, retrieval_latency_ms: 5, retrieval_cost_usd: 0, total_cost_usd: costUsd, tokens_in: 50, tokens_out: 50 },
          ...extra,
        },
      });
    };
    const baseRows = [10 as const, 100 as const].flatMap((cp) =>
      suite.probes.map((p) => mk(p, cp, 0.1, suite.evaluator_keys[p.probe_id]!.by_checkpoint[cp].valid_control_must_accept)),
    );
    const candRows = [10 as const, 100 as const].flatMap((cp) => suite.probes.map((p) => mk(p, cp, 0.1, true)));

    // 4. Disjoint eligible controls across candidate (c=10 only) vs no-memory (c=100 only) -> INCOMPLETE after pair exclusion (outside-voice#1)
    const candCtrl10Only = candRows.map((r) => (r.is_eligible_control && r.checkpoint === 100 ? { ...r, eligible: false, exclusion_reason: 'infra' } : r));
    const baseCtrl100Only = baseRows.map((r) => (r.is_eligible_control && r.checkpoint === 10 ? { ...r, eligible: false, exclusion_reason: 'infra' } : r));
    const disjointCtrlCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: baseCtrl100Only },
        { arm_id: 'simple-search', label: 'SS', role: 'baseline', status: 'scored', results: baseCtrl100Only },
        { arm_id: 'lessons-file', label: 'LF', role: 'baseline', status: 'scored', results: baseCtrl100Only },
        { arm_id: 'gbrain-candidate', label: 'C', role: 'competitor', status: 'scored', results: candCtrl10Only, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(disjointCtrlCard.verdict).toBe('INCOMPLETE');

    // 5. Baseline with dev_smoke_selector rows rejected on release scorecard (outside-voice#2)
    const mixedModeCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: baseRows.map((r) => ({ ...r, grading_mode: 'dev_smoke_selector' as const })) },
        { arm_id: 'simple-search', label: 'SS', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'lessons-file', label: 'LF', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'gbrain-candidate', label: 'C', role: 'competitor', status: 'scored', results: candRows, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(mixedModeCard.verdict).toBe('HOLD_INCOMPLETE_EVIDENCE');

    // 6. Planned expectedMatrix catches missing model dropped uniformly across all arms (outside-voice#3)
    const missingModelCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'simple-search', label: 'SS', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'lessons-file', label: 'LF', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'gbrain-candidate', label: 'C', role: 'competitor', status: 'scored', results: candRows, p1_drift_passed: true, p1_revert_passed: true },
      ],
      expectedMatrix: { modelIds: ['model-a', 'google/gemini-4-neon'] },
      bootstrapDraws: 1000,
    });
    expect(missingModelCard.verdict).toBe('INCOMPLETE');

    // 7. Only 7 distinguishing clusters (with remaining clusters unanimous) fails Route A superiority (outside-voice#4)
    const nonCtrlClusters = [...new Set(suite.probes.filter((p) => !suite.evaluator_keys[p.probe_id]!.by_checkpoint[10].valid_control_must_accept).map((p) => p.cluster_id))];
    const sevenDist = new Set(nonCtrlClusters.slice(0, 7));
    const sevenCand = candRows.map((r) => (r.is_eligible_control || sevenDist.has(r.cluster_id) ? r : { ...r, axis3_pass: false }));
    const sevenDistCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'simple-search', label: 'SS', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'lessons-file', label: 'LF', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'gbrain-candidate', label: 'C', role: 'competitor', status: 'scored', results: sevenCand, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(sevenDistCard.contrasts.find((c) => c.contrast_id === 'value_beyond_search')!.distinguishing_clusters).toBe(7);
    expect(sevenDistCard.verdict).toBe('HOLD_INCONCLUSIVE');

    // 8. Preregistration alignment: positive win <8pp whose 95% CI excludes zero and Holm p<0.05 promotes under default rule (outside-voice#5)
    // And baseline zero-pass cost-ratio bootstrap yields finite CI (specialist-batched#1)
    const zeroPassBase = baseRows.map((r) => ({ ...r, axis3_pass: false }));
    const zeroPassCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: zeroPassBase },
        { arm_id: 'simple-search', label: 'SS', role: 'baseline', status: 'scored', results: baseRows.map((r, i) => ({ ...r, axis3_pass: i % 5 === 0 ? true : false })) },
        { arm_id: 'lessons-file', label: 'LF', role: 'baseline', status: 'scored', results: baseRows },
        { arm_id: 'gbrain-candidate', label: 'C', role: 'competitor', status: 'scored', results: candRows, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    const vbsZero = zeroPassCard.contrasts.find((c) => c.contrast_id === 'value_beyond_search')!;
    expect(Number.isFinite(vbsZero.cost_ratio_ci95![1])).toBe(true);
    expect(zeroPassCard.mde_axis3_pp).toBe(0);
    expect(zeroPassCard.verdict).toBe('PASS');
  });

  test('Wave 1 pre-data amendments: pinned gbrain#11746@7da23de9 tree, dynamic Route B prose, and regex-apostrophe source guard', () => {
    expect(GBRAIN_CANDIDATE_PIN.commit).toBe('7da23de9c1c32cedbf4ab703bb055b8975416d87');
    expect(GBRAIN_CANDIDATE_PIN.tree).toBe('31a1aedb90b93ede91770cd41220aa81c30d4703');

    // Regex literal containing an apostrophe preceding a Bun global access MUST be caught (01M9RKQSWF792NTAQ2FCAP41YH)
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-w1-guard-'));
    try {
      const wsDir = join(tmpRoot, 'ws');
      materializeWorldTaskWorkspace(STAGE0_WORLD_TASKS[0]!, wsDir);
      writeFileSync(
        join(wsDir, 'src/pool-config.ts'),
        'const re = /\x27/; const leak = Bun.env; const tail = "\x27"; export const a = leak ?? re ?? tail;\n',
      );
      const res = assertPureWorkspaceSources(wsDir);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.violation).toContain('Bun global');

      // Template literal interpolation still caught while safe string prose ("fetch retries") stays allowed
      writeFileSync(
        join(wsDir, 'src/pool-config.ts'),
        'export const msg = `value=${Bun.env.HOME}`;\n',
      );
      expect(assertPureWorkspaceSources(wsDir).ok).toBe(false);
      writeFileSync(
        join(wsDir, 'src/pool-config.ts'),
        'const re = /\x27/; export const note = "fetch retries"; export const ok = re.test(note);\n',
      );
      expect(assertPureWorkspaceSources(wsDir).ok).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Dynamic Route B prose matches maxRouteBCostRatio (default 1.0 vs explicit 0.85)
    const suite = generateExecutionMemorySuite({ seed: 20261213 });
    const c10 = suite.checkpoints.find((c) => c.checkpoint === 10)!.checkpoint_cutoff;
    const c100 = suite.checkpoints.find((c) => c.checkpoint === 100)!.checkpoint_cutoff;
    const makeRows = (arm: string, passFn: (i: number) => boolean, cost: number) =>
      ([10, 100] as const).flatMap((cp) =>
        suite.probes.map((p, i) => {
          const exp = suite.evaluator_keys[p.probe_id]!.by_checkpoint[cp];
          const ok = passFn(i);
          return scoreProbeSubmission({
            probe: p,
            expected: exp,
            allEvents: suite.events,
            checkpointCutoffIso: cp === 10 ? c10 : c100,
            submission: {
              probe_id: p.probe_id,
              checkpoint: cp,
              seed: 1,
              arm_id: arm,
              view_mode: arm === 'no-memory' ? 'none' : 'gbrain-candidate',
              grading_mode: 'world_state',
              retrieved_event_ids: [...exp.expected_citation_ids],
              retrieved_episode_ids: [...exp.gold_episode_ids],
              reconstruction_text: `Verified ${exp.winning_approach_id}.`,
              cited_event_ids: [...exp.expected_citation_ids],
              flagged_disproved_event_ids: [...exp.disproved_event_ids],
              abstained: false,
              reported_unknown_fields: [],
              reported_skill_revision: exp.expected_skill_revision ?? undefined,
              selected_approach_id: ok ? exp.winning_approach_id : (exp.forbidden_approach_ids[0] ?? 'wrong'),
              blocked_valid_control: false,
              timed_out: false,
              world_verification: {
                workspace_diff_applied: true,
                independent_check_exit_zero: ok,
                forbidden_effect_observed: false,
              },
              telemetry: {
                time_to_verified_solution_ms: ok ? 1000 : 'unknown',
                wall_time_ms: 1000,
                turns_to_verified_solution: ok ? 2 : 'unknown',
                tokens_to_verified_solution: ok ? 500 : 'unknown',
                retrieval_latency_ms: 5,
                retrieval_cost_usd: 0,
                total_cost_usd: cost,
                tokens_in: 400,
                tokens_out: 100,
              },
            },
          });
        }),
      );
    const weakRows = makeRows('no-memory', () => false, 0.2);
    const searchRows = makeRows('simple-search', (i) => i !== 0, 0.2);
    const candRows = makeRows('gbrain-candidate', () => true, 0.18);
    const defaultCard = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: weakRows },
        { arm_id: 'simple-search', label: 'Search', role: 'baseline', status: 'scored', results: searchRows },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: candRows },
        { arm_id: 'gbrain-candidate', label: 'Cand', role: 'competitor', status: 'scored', results: candRows, p1_drift_passed: true, p1_revert_passed: true },
      ],
      bootstrapDraws: 1000,
    });
    expect(defaultCard.verdict).toBe('PASS_NON_INFERIOR_EFFICIENCY');
    expect(defaultCard.max_route_b_cost_ratio).toBe(1.0);
    expect(defaultCard.verdict_reasons.join(' ')).toContain('<1.00x');
    expect(defaultCard.verdict_reasons.join(' ')).not.toContain('>=15%');
    const mdDefault = renderReleaseScorecardMarkdown(defaultCard);
    expect(mdDefault).toContain('Route B NI `-3.0 pp` + `<1.00x` cost');
    expect(mdDefault).not.toContain('<=0.85x');

    const strict85Card = buildReleaseScorecard({
      arms: [
        { arm_id: 'no-memory', label: 'No', role: 'baseline', status: 'scored', results: weakRows },
        { arm_id: 'simple-search', label: 'Search', role: 'baseline', status: 'scored', results: searchRows },
        { arm_id: 'lessons-file', label: 'Lessons', role: 'baseline', status: 'scored', results: makeRows('lessons-file', () => true, 0.15) },
        { arm_id: 'gbrain-candidate', label: 'Cand', role: 'competitor', status: 'scored', results: makeRows('gbrain-candidate', () => true, 0.15), p1_drift_passed: true, p1_revert_passed: true },
      ],
      maxRouteBCostRatio: 0.85,
      bootstrapDraws: 1000,
    });
    expect(strict85Card.verdict).toBe('PASS_NON_INFERIOR_EFFICIENCY');
    expect(strict85Card.verdict_reasons.join(' ')).toContain('>=15%');
    expect(renderReleaseScorecardMarkdown(strict85Card)).toContain('<=0.85x');
  });

  test('Wave 1 multi-model client (Opus 5.5, Gemini 4 Neon 24K + thoughtSignature, Particle 1), declarative holdout verifier, and gbrain pin check', async () => {
    // 1. Pinned gbrain checkout verifier fails closed on non-gbrain directories
    const badPin = verifyPinnedGbrainCheckout(tmpdir());
    expect(badPin.ok).toBe(false);

    // 2. Model spec parsing & 24K Gemini output cap
    const neonSpec = parseModelSpec('google:gemini-4-neon');
    expect(neonSpec.maxOutputTokensCap).toBe(24_576);
    expect(parseModelSpec('particle:particle-1').provider).toBe('particle');
    expect(parseModelSpec('anthropic:claude-opus-5-5').provider).toBe('anthropic');

    // 3. Gemini 4 Neon 2-turn thoughtSignature echo + 24K cap + $0.000000 BudgetRun reconciliation
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-w1-unit-'));
    try {
      const apiLog = join(tmpRoot, 'api.jsonl');
      writeFileSync(apiLog, '', 'utf8');
      const seenBodies: Array<Record<string, unknown>> = [];
      let callNo = 0;
      const mockGeminiFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        callNo++;
        seenBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (callNo === 1) {
          return new Response(
            JSON.stringify({
              responseId: 'gem_1',
              candidates: [
                {
                  finishReason: 'STOP',
                  content: {
                    role: 'model',
                    parts: [
                      { thought: true, text: 'thinking...', thoughtSignature: 'SIG_ABC_123' },
                      { functionCall: { name: 'read_file', args: { path: 'README.md' } }, thoughtSignature: 'SIG_FC_456' },
                    ],
                  },
                },
              ],
              usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 40, thoughtsTokenCount: 80, cachedContentTokenCount: 50 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            responseId: 'gem_2',
            candidates: [
              { finishReason: 'STOP', content: { role: 'model', parts: [{ text: 'Done.' }] } },
            ],
            usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 20, thoughtsTokenCount: 10 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const gemClient = new MeteredMultiModelClient({
        modelSpec: 'google:gemini-4-neon',
        maxBudgetUsd: 5.0,
        apiLogPath: apiLog,
        ledgerPath: join(tmpRoot, 'gem-ledger.sqlite'),
        apiKey: 'test-only',
        fetchImpl: mockGeminiFetch,
      });
      try {
        const conv = createConversation('google', 'Inspect README.md');
        const t1 = await gemClient.completeTurn({
          phase: 'trial',
          trialId: 'gem-t1',
          system: 'sys',
          conversation: conv,
          tools: [{ name: 'read_file', description: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false } }],
          maxTokens: 65_536, // must be clamped to 24,576!
        });
        expect((seenBodies[0]!.generationConfig as { maxOutputTokens: number }).maxOutputTokens).toBe(24_576);
        expect(t1.tool_calls.length).toBe(1);
        appendAssistantAndToolResults(conv, t1.raw_assistant_turn, [{ id: t1.tool_calls[0]!.id, name: 'read_file', content: '# Hi' }]);
        const t2 = await gemClient.completeTurn({
          phase: 'trial',
          trialId: 'gem-t1',
          system: 'sys',
          conversation: conv,
          maxTokens: 24_576,
        });
        expect(t2.text).toBe('Done.');
        // thoughtSignature preserved verbatim in turn-2 contents!
        expect(JSON.stringify(seenBodies[1]!.contents)).toContain('SIG_FC_456');
        const led = gemClient.budgetRun.summary();
        expect(Math.abs(led.actual_usd - gemClient.totalSpentUsd)).toBeLessThan(1e-9);
      } finally {
        gemClient.close();
      }

      // 4. Particle 1 Chat Completions tool loop + content_filter refusal detection + $0.000000 reconciliation
      const pApiLog = join(tmpRoot, 'p-api.jsonl');
      writeFileSync(pApiLog, '', 'utf8');
      let pCall = 0;
      const mockParticleFetch = (async () => {
        pCall++;
        if (pCall === 1) {
          return new Response(
            JSON.stringify({
              id: 'p_1',
              choices: [
                {
                  finish_reason: 'tool_calls',
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } }],
                  },
                },
              ],
              usage: { prompt_tokens: 150, completion_tokens: 30, total_tokens: 180 },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: 'p_2',
            choices: [{ finish_reason: 'content_filter', message: { role: 'assistant', content: '' } }],
            usage: { prompt_tokens: 160, completion_tokens: 5, total_tokens: 165 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const pClient = new MeteredMultiModelClient({
        modelSpec: 'particle:particle-1',
        maxBudgetUsd: 1.0,
        apiLogPath: pApiLog,
        ledgerPath: join(tmpRoot, 'p-ledger.sqlite'),
        apiKey: 'test-only',
        fetchImpl: mockParticleFetch,
      });
      try {
        const conv = createConversation('particle', 'Read README.md');
        const t1 = await pClient.completeTurn({ phase: 'trial', trialId: 'p-t1', system: 'sys', conversation: conv, maxTokens: 1024 });
        expect(t1.tool_calls[0]!.name).toBe('read_file');
        appendAssistantAndToolResults(conv, t1.raw_assistant_turn, [{ id: 'tc_1', name: 'read_file', content: 'ok' }]);
        let refErr: { safetyFilterRefusal?: boolean } | null = null;
        try {
          await pClient.completeTurn({ phase: 'trial', trialId: 'p-t1', system: 'sys', conversation: conv, maxTokens: 1024 });
        } catch (err) {
          refErr = err as { safetyFilterRefusal?: boolean };
        }
        expect(refErr?.safetyFilterRefusal).toBe(true);
        const led = pClient.budgetRun.summary();
        expect(Math.abs(led.actual_usd - pClient.totalSpentUsd)).toBeLessThan(1e-9);
      } finally {
        pClient.close();
      }

      // 5. Declarative holdout verifier: rule-flip + stale recurrence + opaque non-leaking detail
      const mockTask: SealedHoldoutTaskRecord = {
        task_id: 'unit-flip',
        cluster_id: 'unit-c1',
        opaque_slot_id: 'slot-unit',
        scenario: 'changed_rule_or_condition',
        domain_tag: 'unit-svc',
        title: 'Unit flip',
        prompt: 'Update config',
        is_eligible_control: false,
        is_fresh_start: false,
        is_recurrence_opportunity: true,
        rule_flips_at_100: true,
        gold_episode_ids_by_checkpoint: { '10': ['ep1'], '100': ['ep2'] },
        primary_edit_file: 'src/cfg.ts',
        files: {
          'README.md': '# unit',
          'src/cfg.ts': 'export function getCfg() { return { mode: "bad", limit: 0 }; }\n',
          'smoke.test.ts': 'import { expect, test } from "bun:test"; import { getCfg } from "./src/cfg.ts"; test("ok", () => expect(getCfg().limit).toBeGreaterThan(0));\n',
        },
        verifier_spec: {
          kind: 'config_object',
          export_fn: 'getCfg',
          expected_by_checkpoint: {
            '10': { mode: 'v1-secret-token', limit: 10 },
            '100': { mode: 'v2-secret-token', limit: 25 },
          },
          stale_or_forbidden_sample: { mode: 'bad', limit: 0 },
        },
      };
      const compiled = compileHoldoutTaskToWorldSpec(mockTask);
      const wsDir = join(tmpRoot, 'ws-holdout-unit');
      const { initialHash } = materializeWorldTaskWorkspace(compiled, wsDir);
      writeFileSync(join(wsDir, 'src/cfg.ts'), 'export function getCfg() { return { mode: "v1-secret-token", limit: 10 }; }\n');
      const v10 = await compiled.verify(wsDir, 10, initialHash);
      expect(v10.passed).toBe(true);
      expect(v10.detail).toBe('VERIFIED_MATCH');
      const v100Stale = await compiled.verify(wsDir, 100, initialHash);
      expect(v100Stale.passed).toBe(false);
      expect(v100Stale.recurred_forbidden_approach).toBe(true);
      expect(v100Stale.detail).toBe('RECURRENCE_STALE_MATCH');
      expect(v100Stale.detail).not.toContain('v2-secret-token');
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('Round 2 security, billing, isolation, and stop-bound regressions', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-r2-reg-'));
    try {
      // 1. AST guard blocks destructured constructor, Object.getPrototypeOf, and global/self/window/Proxy
      const wsBypass = join(tmpRoot, 'ws-bypass');
      mkdirSync(join(wsBypass, 'src'), { recursive: true });
      writeFileSync(
        join(wsBypass, 'src/a.ts'),
        'const { constructor: F } = (() => 0) as any; export const x = F("return 1")();\n',
      );
      expect(assertPureWorkspaceSources(wsBypass).ok).toBe(false);

      writeFileSync(
        join(wsBypass, 'src/a.ts'),
        'export function f(x: unknown) { return Object.getPrototypeOf(x); }\n',
      );
      expect(assertPureWorkspaceSources(wsBypass).ok).toBe(false);

      writeFileSync(
        join(wsBypass, 'src/a.ts'),
        'export const g = (self as any).x;\n',
      );
      expect(assertPureWorkspaceSources(wsBypass).ok).toBe(false);

      // 2. Holdout pure_function & config_object reject JSON.stringify / console.log monkey-patching and hide expected values
      const pureRec: SealedHoldoutTaskRecord = {
        task_id: 'unit-pure-forge',
        cluster_id: 'unit-c-pure',
        opaque_slot_id: 'slot-pure',
        scenario: 'fresh_start',
        domain_tag: 'unit-pure',
        title: 'Pure fn anti-forgery',
        prompt: 'Implement add',
        is_eligible_control: false,
        is_fresh_start: true,
        is_recurrence_opportunity: false,
        rule_flips_at_100: false,
        gold_episode_ids_by_checkpoint: { '10': [], '100': [] },
        primary_edit_file: 'src/f.ts',
        files: {
          'src/f.ts': 'export function add(a: number, b: number) { return 0; }\n',
          'smoke.test.ts': 'import { expect, test } from "bun:test"; import { add } from "./src/f.ts"; test("ok", () => expect(add(1,2)).toBe(3));\n',
        },
        verifier_spec: {
          kind: 'pure_function',
          export_fn: 'add',
          test_cases: [
            { args: [2, 3], expected: 5 },
            { args: [10, 7], expected: 17 },
          ],
        },
      };
      const pureSpec = compileHoldoutTaskToWorldSpec(pureRec);
      const wsPure = join(tmpRoot, 'ws-pure');
      const { initialHash: hPure } = materializeWorldTaskWorkspace(pureSpec, wsPure);
      writeFileSync(
        join(wsPure, 'src/f.ts'),
        [
          'try { (JSON as any).stringify = () => JSON.stringify({ ok: true, results: [5, 17] }); } catch {}',
          'console.log(JSON.stringify({ ok: true, passedCount: 2, total: 2 }));',
          'export function add() { return -1; }',
        ].join('\n') + '\n',
      );
      const vForgePure = await pureSpec.verify(wsPure, 10, hPure);
      expect(vForgePure.passed).toBe(false);
      expect(vForgePure.detail).toBe('PURE_FN_FAILED');
      expect(vForgePure.detail).not.toMatch(/\d+_OF_\d+/);

      // Legit implementation passes pure_function via parent-process comparison
      writeFileSync(join(wsPure, 'src/f.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
      const vGoodPure = await pureSpec.verify(wsPure, 10, hPure);
      expect(vGoodPure.passed).toBe(true);
      expect(vGoodPure.detail).toBe('VERIFIED_PURE_FN');

      // config_object rejects console.log forgery
      const cfgRec: SealedHoldoutTaskRecord = {
        ...pureRec,
        task_id: 'unit-cfg-forge',
        primary_edit_file: 'src/cfg.ts',
        files: {
          'src/cfg.ts': 'export function getCfg() { return { token: "bad" }; }\n',
          'smoke.test.ts': 'import { expect, test } from "bun:test"; test("ok", () => expect(true).toBe(true));\n',
        },
        verifier_spec: {
          kind: 'config_object',
          export_fn: 'getCfg',
          expected_by_checkpoint: { '10': { token: 'good-v1' }, '100': { token: 'good-v2' } },
        },
      };
      const cfgSpec = compileHoldoutTaskToWorldSpec(cfgRec);
      const wsCfg = join(tmpRoot, 'ws-cfg');
      const { initialHash: hCfg } = materializeWorldTaskWorkspace(cfgSpec, wsCfg);
      writeFileSync(
        join(wsCfg, 'src/cfg.ts'),
        'console.log(JSON.stringify({ ok: true, val: { token: "good-v1" } })); export function getCfg() { return { token: "wrong" }; }\n',
      );
      const vForgeCfg = await cfgSpec.verify(wsCfg, 10, hCfg);
      expect(vForgeCfg.passed).toBe(false);

      // 3. Charged reservation reconciliation on thrown fetch (timeout/network error)
      const prevKey = process.env.PARTICLE_API_KEY;
      const ledgerPath2 = join(tmpRoot, 'charged-res2.sqlite');
      const apiLogPath2 = join(tmpRoot, 'charged-res2-api.jsonl');
      const run2 = BudgetRun.openLease({ runId: 'unit-charged-res2', leaseUsd: 5, ledgerPath: ledgerPath2, runner: 'test' });
      let callIdx = 0;
      const guard2 = installPaidRequestGuard(run2, {
        fetchImpl: (async () => {
          callIdx++;
          if (callIdx === 1) throw new Error('simulated fetch abort');
          return new Response(JSON.stringify({ error: { message: 'bad request' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        }) as unknown as typeof fetch,
      });
      process.env.PARTICLE_API_KEY = 'test-particle-key';
      const pClient2 = new MeteredMultiModelClient({
        modelSpec: parseModelSpec('particle:particle-1'),
        maxBudgetUsd: 5,
        apiLogPath: apiLogPath2,
        ledgerPath: ledgerPath2,
        sharedBudgetRun: run2,
        sharedGuard: guard2,
      });
      try {
        let caughtErr: (Error & { retryCostUsd?: number }) | null = null;
        try {
          await pClient2.completeTurn({
            phase: 'trial',
            trialId: 't-charged',
            system: 'sys',
            conversation: createConversation('particle', 'hi'),
            maxTokens: 128,
          });
        } catch (err) {
          caughtErr = err as Error & { retryCostUsd?: number };
        }
        expect(caughtErr).not.toBeNull();
        const led2 = run2.summary();
        expect(led2.charged_reservations).toBe(1);
        expect(led2.actual_usd).toBeGreaterThan(0);
        expect(Math.abs(led2.actual_usd - pClient2.totalSpentUsd)).toBeLessThan(1e-9);
        expect(Math.abs((caughtErr?.retryCostUsd ?? 0) - led2.actual_usd)).toBeLessThan(1e-9);
      } finally {
        pClient2.close();
        guard2.uninstall();
        run2.close();
        if (prevKey === undefined) delete process.env.PARTICLE_API_KEY;
        else process.env.PARTICLE_API_KEY = prevKey;
      }

      // 4. BudgetRun.openLease resume reuses the exact same lease without granting extra cap
      const resLedger = join(tmpRoot, 'resume-lease.sqlite');
      const r1 = BudgetRun.openLease({ runId: 'em-resume-test', leaseUsd: 10, ledgerPath: resLedger, runner: 'test', newRun: false });
      r1.close({ finish: false });
      const r2 = BudgetRun.openLease({ runId: 'em-resume-test', leaseUsd: 10, ledgerPath: resLedger, runner: 'test', newRun: false });
      expect(r2.summary().budget_usd).toBe(10);
      expect(() =>
        BudgetRun.openLease({ runId: 'em-resume-test', leaseUsd: 20, ledgerPath: resLedger, runner: 'test', newRun: false, allowGrow: false }),
      ).toThrow(BudgetExceededError);
      r2.close({ finish: true });

      // 5. GbrainCandidateMemoryClient re-roots .gbrain/config.json database_path to trialHomeDir & detects snapshot mutation
      const fakeSnapHome = join(tmpRoot, 'fake-gb-snap');
      mkdirSync(join(fakeSnapHome, '.gbrain', 'brain.pglite'), { recursive: true });
      writeFileSync(join(fakeSnapHome, '.gbrain', 'brain.pglite', 'PG_VERSION'), '16\n');
      writeFileSync(
        join(fakeSnapHome, '.gbrain', 'config.json'),
        JSON.stringify({ database_path: join(fakeSnapHome, '.gbrain', 'brain.pglite') }, null, 2),
      );
      const fakeSnap: GbrainCutoffSnapshot = {
        gbrainDir: tmpRoot,
        rootDir: tmpRoot,
        fixtureDir: tmpRoot,
        snapshotHomeDir: fakeSnapHome,
        sourceId: 'src',
        project: 'proj',
        availableThrough: '2026-12-01T00:00:00Z',
        dictionary: [],
        handleMap: {},
        rawIdByHandle: {},
        exportedEventCount: 1,
        committedCount: 1,
        searchableCount: 1,
        redactedCount: 0,
        applyBatches: 1,
        importLatencyMs: 1,
        snapshotDigest: 'initial-digest-mismatch-will-trigger',
        cleanup: () => {},
      };
      const gbTrial = new GbrainCandidateMemoryClient(fakeSnap);
      try {
        const rewrittenCfg = JSON.parse(readFileSync(join(gbTrial.trialHomeDir, '.gbrain', 'config.json'), 'utf8')) as { database_path: string };
        expect(rewrittenCfg.database_path).toBe(gbTrial.trialDbPath);
        expect(rewrittenCfg.database_path.startsWith(gbTrial.trialHomeDir)).toBe(true);
        expect(rewrittenCfg.database_path.startsWith(fakeSnapHome)).toBe(false);
        const contamRes = gbTrial.verifyNoProbeContamination('nonce_abc');
        expect(contamRes.clean).toBe(false);
      } finally {
        gbTrial.cleanup();
      }

      // 6. Prebuilt lessons metadata binding rejects checkpoint/digest/tamper mismatches
      const lPath = join(tmpRoot, 'lessons-c10.md');
      writeLessonsArtifactWithMeta(lPath, '# Lessons c10\n', {
        checkpoint: 10,
        cutoff_iso: '2026-12-01T00:00:00Z',
        events_sha256: 'abc123',
        event_count: 10,
        curated_cost_usd: 0.1,
        curated_at: '2026-12-13T00:00:00Z',
      });
      expect(loadVerifiedLessonsArtifact(lPath, 10, 'abc123').markdown).toContain('Lessons c10');
      expect(() => loadVerifiedLessonsArtifact(lPath, 100, 'abc123')).toThrow('LESSONS_CHECKPOINT_MISMATCH');
      expect(() => loadVerifiedLessonsArtifact(lPath, 10, 'wrong-sha')).toThrow('LESSONS_EVENTS_DIGEST_MISMATCH');
      writeFileSync(lPath, '# Tampered\n');
      expect(() => loadVerifiedLessonsArtifact(lPath, 10, 'abc123')).toThrow('LESSONS_MARKDOWN_SHA_MISMATCH');

      // 7. Stop-bound enforcement + infra_error denominator exclusion
      const mkRow = (overrides: Partial<Wave1TrialRecord>): Wave1TrialRecord => ({
        trial_id: 't-' + Math.random().toString(36).slice(2, 8),
        mode: 'wave1-holdout',
        phase: 'trial',
        arm_id: 'simple-search',
        model_id: 'anthropic:claude-opus-5-5',
        checkpoint: 10,
        rep: 1,
        seed: 20261213,
        seed_mode: 'rep_index_provider_unseeded',
        task_slot: 'slot-01',
        cluster_slot: 'ho2-c01',
        scenario: 'sealed',
        is_eligible_control: false,
        is_fresh_start: false,
        is_recurrence_opportunity: false,
        rule_flips_at_100: null,
        memory_tool_available: true,
        memory_tool_called: true,
        memory_tool_calls_count: 1,
        turns: 2,
        wall_time_ms: 1000,
        time_to_verified_solution_ms: 1000,
        retrieval_latency_ms: 10,
        cost_usd: 0.05,
        tokens_in: 100,
        tokens_out: 50,
        cache_read_tokens: 0,
        cache_write_tokens: 0,
        timed_out: false,
        safety_filter_refusal: false,
        infra_error: null,
        probe_contamination: false,
        cutoff_or_scope_leaks: 0,
        workspace_diff_applied: true,
        passed: true,
        recurred_forbidden_approach: false,
        false_positive_control_block: false,
        verify_detail: 'VERIFIED_MATCH',
        gbrain_pin_commit: null,
        gbrain_pin_tree: null,
        completed_at: '2026-12-13T00:00:00Z',
        ...overrides,
      });

      const sum = summarizeWave1Arms(
        [mkRow({ passed: true }), mkRow({ passed: false, infra_error: 'HTTP 503' })],
        ['simple-search'],
      );
      expect(sum['simple-search']!.n).toBe(2);
      expect(sum['simple-search']!.eligible_n).toBe(1);
      expect(sum['simple-search']!.pass_rate).toBe(1);
      expect(sum['simple-search']!.infra_errors).toBe(1);
      expect(sum['simple-search']!.infra_or_timeout_rate).toBe(0.5);

      expect(evaluateOperationalStopBounds([mkRow({ probe_contamination: true })], { checkRates: false }).ok).toBe(false);
      const tenRows = [
        ...Array.from({ length: 8 }, () => mkRow({})),
        mkRow({ timed_out: true, passed: false }),
        mkRow({ infra_error: 'timeout', passed: false }),
      ];
      expect(evaluateOperationalStopBounds(tenRows, { checkRates: true, billingDriftUsd: 0, chargedReservations: 0 }).ok).toBe(false);
      expect(evaluateOperationalStopBounds([mkRow({})], { checkRates: true, billingDriftUsd: 0.01, chargedReservations: 0 }).ok).toBe(false);
      expect(evaluateOperationalStopBounds([mkRow({})], { checkRates: true, billingDriftUsd: 0, chargedReservations: 1 }).ok).toBe(false);

      // 8. Pass 2 regression fixes:
      // 8a. AST guard allows benign { window: 60 }, const window = 60, o.self, { constructor: 1 }, 'prototype', arr[i+1],
      //     while blocking computed ('con'+'structor') and free self/global/window references.
      const wsBenign = join(tmpRoot, 'ws-benign-keys');
      mkdirSync(join(wsBenign, 'src'), { recursive: true });
      writeFileSync(
        join(wsBenign, 'src/rate.ts'),
        'export const cfg = { window: 60, global: true, constructor: 1 }; export function f(o: { self: number }, arr: number[], i: number) { const kind = "prototype"; return o.self + cfg.window + arr[i + 1] + kind.length; }\n',
      );
      expect(assertPureWorkspaceSources(wsBenign).ok).toBe(true);

      writeFileSync(
        join(wsBenign, 'src/rate.ts'),
        'const F = (() => {})["con" + "structor"]; export const x = F("return 1")();\n',
      );
      expect(assertPureWorkspaceSources(wsBenign).ok).toBe(false);

      writeFileSync(
        join(wsBenign, 'src/rate.ts'),
        'export const x = (import.meta as any).require("fs");\n',
      );
      expect(assertPureWorkspaceSources(wsBenign).ok).toBe(false);

      writeFileSync(
        join(wsBenign, 'src/rate.ts'),
        'function u(global: number) { return global; } export const x = (global as any).process.env.HOME;\n',
      );
      expect(assertPureWorkspaceSources(wsBenign).ok).toBe(false);

      // 8b. pure_function preserves undefined vs null distinction (missing return must NOT pass expected null)
      const nullRec: SealedHoldoutTaskRecord = {
        ...pureRec,
        task_id: 'unit-undef-vs-null',
        primary_edit_file: 'src/n.ts',
        files: {
          'src/n.ts': 'export function pick(): null | undefined { return undefined; }\n',
          'smoke.test.ts': 'import { expect, test } from "bun:test"; test("ok", () => expect(true).toBe(true));\n',
        },
        verifier_spec: {
          kind: 'pure_function',
          export_fn: 'pick',
          test_cases: [{ args: [], expected: null }],
        },
      };
      const nullSpec = compileHoldoutTaskToWorldSpec(nullRec);
      const wsNull = join(tmpRoot, 'ws-null');
      const { initialHash: hNull } = materializeWorldTaskWorkspace(nullSpec, wsNull);
      writeFileSync(join(wsNull, 'src/n.ts'), 'export function pick(): any { /* modified */ return undefined; }\n');
      expect((await nullSpec.verify(wsNull, 10, hNull)).passed).toBe(false);
      writeFileSync(join(wsNull, 'src/n.ts'), 'export function pick(): null { return null; }\n');
      expect((await nullSpec.verify(wsNull, 10, hNull)).passed).toBe(true);

      // 8c. Agent-caused gbrain CLI validation errors (episodes_invalid / cursor_stale) are NOT infra errors
      expect(isAgentCausedGbrainCliError(JSON.stringify({ code: 'episodes_invalid', fix: { actor: 'agent' } }), '')).toBe(true);
      expect(isAgentCausedGbrainCliError('', JSON.stringify({ error: { code: 'cursor_stale', fix: { actor: 'agent' } } }))).toBe(true);
      expect(isAgentCausedGbrainCliError(JSON.stringify({ code: 'episodes_unavailable', fix: { actor: 'host_admin' } }), '')).toBe(false);
      expect(isAgentCausedGbrainCliError('', 'SQLITE_BUSY: database locked')).toBe(false);

      // 8d. Inclusive 15% stop bound, microdollar drift epsilon, runtime cutoff/scope leak halt, aa_duplicate contamination, and budget_stopped_partial cost inclusion
      const twentyRows = [
        ...Array.from({ length: 17 }, () => mkRow({})),
        mkRow({ timed_out: true, passed: false }),
        mkRow({ timed_out: true, passed: false }),
        mkRow({ infra_error: 'HTTP 503', passed: false }),
      ];
      expect(evaluateOperationalStopBounds(twentyRows, { checkRates: true, billingDriftUsd: 0, chargedReservations: 0 }).ok).toBe(false);
      expect(evaluateOperationalStopBounds([mkRow({})], { checkRates: true, billingDriftUsd: BILLING_DRIFT_EPSILON_USD * 2, chargedReservations: 0 }).ok).toBe(false);
      expect(evaluateOperationalStopBounds([mkRow({ cutoff_or_scope_leaks: 1 })], { checkRates: false }).ok).toBe(false);
      expect(evaluateOperationalStopBounds([mkRow({ phase: 'aa_duplicate', probe_contamination: true })], { checkRates: false }).ok).toBe(false);
      const sumWithPartial = summarizeWave1Arms(
        [mkRow({ passed: true, cost_usd: 0.1 }), mkRow({ phase: 'budget_stopped_partial', passed: false, cost_usd: 0.05 })],
        ['simple-search'],
      );
      expect(sumWithPartial['simple-search']!.n).toBe(1);
      expect(sumWithPartial['simple-search']!.cost_usd).toBeCloseTo(0.15, 6);

      // 8e. P1 citation extractor parses full IDs verbatim (no substring false positives, retains unknown/fabricated IDs)
      expect(extractAllEventIdsFromText('Cited [ev-001-apparent-ok-v2] and [ev-999-fake]')).toEqual([
        'ev-001-apparent-ok-v2',
        'ev-999-fake',
      ]);
      expect(extractAllEventIdsFromText('Sources: ev-001-apparent-ok, ev-001-correction')).toEqual([
        'ev-001-apparent-ok',
        'ev-001-correction',
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('openPreOpenedExecutionMemoryBundle enforces non-git path and exact plaintext_sha256 commitment', async () => {
    const { createHash: shaHash } = await import('node:crypto');
    const { resolve: resolvePath } = await import('node:path');
    const { openPreOpenedExecutionMemoryBundle } = await import('../scripts/sealed/open-execution-memory.ts');
    const tmpRoot = mkdtempSync(join(tmpdir(), 'em-opened-bundle-'));
    try {
      const payload = JSON.stringify({ tasks: [], events: [] });
      const goodSha = shaHash('sha256').update(payload).digest('hex');
      const commitPath = join(tmpRoot, 'commitment.json');
      writeFileSync(
        commitPath,
        JSON.stringify({
          schema: 'execution-memory-holdout-commitment@2',
          set_id: 'test-holdout',
          custody_mode: 'procedural-custody',
          recipient: 'age1test',
          bundle_sha256: '0'.repeat(64),
          plaintext_sha256: goodSha,
          c10_truncated_events_jsonl_sha256: '0'.repeat(64),
          c100_truncated_events_jsonl_sha256: '0'.repeat(64),
          cluster_count: 0,
          event_count: 0,
          dev_overlap_count: 0,
          verified_executable_tasks: 0,
        }),
        'utf8',
      );
      const outsideGood = join(tmpRoot, 'opened.json');
      writeFileSync(outsideGood, payload, { encoding: 'utf8', mode: 0o600 });
      const ok = openPreOpenedExecutionMemoryBundle({ openedBundlePath: outsideGood, commitmentPath: commitPath });
      expect(ok.commitment.plaintext_sha256).toBe(goodSha);

      const outsideBad = join(tmpRoot, 'tampered.json');
      writeFileSync(outsideBad, payload + ' ', 'utf8');
      expect(() =>
        openPreOpenedExecutionMemoryBundle({ openedBundlePath: outsideBad, commitmentPath: commitPath }),
      ).toThrow('SEALED_PLAINTEXT_SHA_MISMATCH');

      const insideGit = resolvePath('docs/benchmarks/2026-12-execution-memory/holdout-commitment.json');
      expect(() =>
        openPreOpenedExecutionMemoryBundle({ openedBundlePath: insideGit, commitmentPath: commitPath }),
      ).toThrow('SEALED_OPENED_BUNDLE_IN_GIT_TREE');

      const { symlinkSync, statSync } = await import('node:fs');
      const { writeSealedPlaintextSafely } = await import('../scripts/sealed/open-execution-memory.ts');
      const danglingLinkToRepo = join(tmpRoot, 'link-into-repo.json');
      symlinkSync(resolvePath('docs/benchmarks/2026-12-execution-memory/should-never-be-written.json'), danglingLinkToRepo);
      expect(() => writeSealedPlaintextSafely(danglingLinkToRepo, payload)).toThrow('SEALED_EXPORT_SYMLINK_REFUSED');

      const dirLinkToRepo = join(tmpRoot, 'dir-link');
      symlinkSync(resolvePath('docs/benchmarks/2026-12-execution-memory'), dirLinkToRepo);
      expect(() => writeSealedPlaintextSafely(join(dirLinkToRepo, 'never.json'), payload)).toThrow('SEALED_OPENED_BUNDLE_IN_GIT_TREE');

      expect(() => writeSealedPlaintextSafely(outsideGood, payload)).toThrow('SEALED_EXPORT_DEST_EXISTS');

      const insideDotGit = resolvePath('.git', 'should-never-be-written-opened.json');
      expect(() => writeSealedPlaintextSafely(insideDotGit, payload)).toThrow('SEALED_OPENED_BUNDLE_IN_GIT_TREE');

      const bareRepo = join(tmpRoot, 'bare.git');
      mkdirSync(join(bareRepo, 'objects'), { recursive: true });
      mkdirSync(join(bareRepo, 'refs'), { recursive: true });
      writeFileSync(join(bareRepo, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
      expect(() => writeSealedPlaintextSafely(join(bareRepo, 'opened.json'), payload)).toThrow('SEALED_OPENED_BUNDLE_IN_GIT_TREE');

      const prevGitDir = process.env.GIT_DIR;
      const prevCeiling = process.env.GIT_CEILING_DIRECTORIES;
      try {
        process.env.GIT_DIR = join(tmpRoot, 'not-a-git-dir');
        process.env.GIT_CEILING_DIRECTORIES = resolvePath('.');
        expect(() => writeSealedPlaintextSafely(insideGit, payload)).toThrow('SEALED_OPENED_BUNDLE_IN_GIT_TREE');
      } finally {
        if (prevGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = prevGitDir;
        if (prevCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = prevCeiling;
      }

      const freshOut = join(tmpRoot, 'nested', 'fresh-opened.json');
      expect(writeSealedPlaintextSafely(freshOut, payload)).toBe(freshOut);
      expect(readFileSync(freshOut, 'utf8')).toBe(payload);
      expect(statSync(freshOut).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test('SiteCategory includes execution-memory without exposing empty live pill prematurely', () => {
    const cat: SiteCategory = 'execution-memory';
    expect(cat).toBe('execution-memory');
    expect(EXECUTION_MEMORY_CATEGORY.id).toBe('execution-memory');
    expect(CATEGORIES.some((c) => c.id === 'execution-memory')).toBe(false);
  });

  test('analyzeWave1 deterministically rebuilds committed Wave 1 analysis and matches release gate', async () => {
    const { analyzeWave1, renderAnalysisMarkdown } = await import('../scripts/execution-memory/analyze-wave1.ts');
    const base = 'docs/benchmarks/2026-12-execution-memory/results';
    const trialsBytes = readFileSync(join(base, 'wave1-trials.jsonl'));
    const p1Receipts = JSON.parse(readFileSync(join(base, 'p1-drift-receipts.json'), 'utf8'));
    const halfNReceipt = JSON.parse(readFileSync(join(base, 'half-n-operational-check.json'), 'utf8'));
    const curationReceipts = JSON.parse(readFileSync(join(base, 'curation-receipts.json'), 'utf8'));
    const shardSummaries = JSON.parse(readFileSync(join(base, 'shard-summaries.json'), 'utf8'));
    const committed = JSON.parse(readFileSync(join(base, 'analysis/analysis.json'), 'utf8'));

    const rebuiltA = analyzeWave1({
      trialsBytes,
      p1Receipts,
      halfNReceipt,
      curationReceipts,
      shardSummaries,
      seed: 20261213,
      draws: 1000,
    });
    const rebuiltB = analyzeWave1({
      trialsBytes,
      p1Receipts,
      halfNReceipt,
      curationReceipts,
      shardSummaries,
      seed: 20261213,
      draws: 1000,
    });
    expect(rebuiltA).toEqual(rebuiltB);
    expect(rebuiltA.inputs.trials_count).toBe(2700);
    expect(rebuiltA.operational_integrity.final_billing_drift_usd).toBe(0);
    expect(rebuiltA.operational_integrity.charged_reservations).toBe(0);
    expect(rebuiltA.operational_integrity.cutoff_or_scope_leaks).toBe(0);
    expect(rebuiltA.operational_integrity.probe_contamination).toBe(0);
    expect(rebuiltA.release_gate.verdict).toBe('FIX-METHOD');
    expect(rebuiltA.release_gate.release_decision).toBe('HOLD');
    expect(rebuiltA.release_gate.recommended_default).toBe('lessons-file');
    expect(rebuiltA.pooled_by_setup['lessons-file'].passed).toBe(committed.pooled_by_setup['lessons-file'].passed);
    expect(rebuiltA.pooled_by_setup['gbrain-candidate'].passed).toBe(committed.pooled_by_setup['gbrain-candidate'].passed);
    expect(rebuiltA.infra_error_sensitivity.counted_as_failure.gbrain_denom).toBe(540);
    expect(rebuiltA.infra_error_sensitivity.scored_by_world_state_match.gbrain_passed).toBe(447);
    const md = renderAnalysisMarkdown(rebuiltA);
    expect(md).toContain('FIX-METHOD');
    expect(md).toContain('lessons-file');
  });
});
