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
import { computeAnthropicCostUsd, HarnessMemoryServer, loadModelPrice, MeteredAnthropicClient, runStage0Pilot, safeResolveWorkspacePath } from '../scripts/execution-memory/live-runner.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  CATEGORIES,
  EXECUTION_MEMORY_CATEGORY,
  type SiteCategory,
} from '../scripts/scoreboard/build-site.ts';

describe('execution-memory prototype, selftest, and deterministic $0 baseline', () => {
  test('keyless planted-bug selftest passes all 26 checks', () => {
    const report = runExecutionMemorySelftest();
    const failed = report.checks.filter((c) => !c.passed);
    expect(failed).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(26);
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

    // 1. Operational evidence (e.g. statementTimeoutMs=4200) survives engineering-event/v1 export & round-trip
    const exported = buildPhysicallyTruncatedFixture(events, cutoff10, suite.default_auth);
    expect(exported.jsonl).toContain('statementTimeoutMs=4200');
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
    const rawSearch = server.searchBm25('statementTimeoutMs pg_pool_bench', 4);
    const parsed = JSON.parse(rawSearch) as { hits: Array<{ event_id: string; available_at: string; summary: string }> };
    expect(parsed.hits.length).toBeGreaterThan(0);
    expect(rawSearch).toContain('statementTimeoutMs=4200');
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
      (server as unknown as { exportedRecords: Array<{ ep: { summary?: string } }> }).exportedRecords[0]!.ep.summary =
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

  test('SiteCategory includes execution-memory without exposing empty live pill prematurely', () => {
    const cat: SiteCategory = 'execution-memory';
    expect(cat).toBe('execution-memory');
    expect(EXECUTION_MEMORY_CATEGORY.id).toBe('execution-memory');
    expect(CATEGORIES.some((c) => c.id === 'execution-memory')).toBe(false);
  });
});
