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
  computeErrorPropagationAndRecoveryLag,
  renderReleaseScorecardMarkdown,
} from '../scripts/execution-memory/scorer.ts';
import { runZeroLlmBaseline } from '../scripts/execution-memory/baseline.ts';
import { runExecutionMemorySelftest } from '../scripts/execution-memory/selftest.ts';
import { buildGbrainIsolatedReplayPlan, buildPhysicallyTruncatedFixture, ENGINEERING_EVENT_SCHEMA, ENGINEERING_FIXTURE_SCHEMA, fromEngineeringEvent, GBRAIN_CANDIDATE_PIN } from '../scripts/execution-memory/interchange.ts';
import { materializeWorldTaskWorkspace, runLocalSmokeTest, STAGE0_WORLD_TASKS } from '../scripts/execution-memory/world-tasks.ts';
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

  test('SiteCategory includes execution-memory without exposing empty live pill prematurely', () => {
    const cat: SiteCategory = 'execution-memory';
    expect(cat).toBe('execution-memory');
    expect(EXECUTION_MEMORY_CATEGORY.id).toBe('execution-memory');
    expect(CATEGORIES.some((c) => c.id === 'execution-memory')).toBe(false);
  });
});
