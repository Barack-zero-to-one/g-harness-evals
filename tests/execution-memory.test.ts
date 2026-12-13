// Keyless tests for the Execution Memory & Learning Transfer category prototype
// (scripts/execution-memory/* and SiteCategory 'execution-memory' spec in build-site.ts).
//
// Value: protects=deterministic clean-room episode generation across 0/1/10/100 checkpoints,
// strict public-vs-holdout separation, all 5 GBRA-108 contract invariants (availability-time
// cutoff, per-stream ordering, fail-closed ACL, prior-stable unsupported honesty, view isolation
// & unknown telemetry), P1 consolidation drift & revert, P4 failure-inclusive effort denominators,
// P5 worst-seed variance, 16 planted failure catches in selftest, and runnable $0 baseline;
// fails_when=a planted failure slips past the scorer, holdout/answer keys leak into public export,
// missing telemetry or unsupported features coerce to 0, or failures drop from P4 denominators.
import { describe, expect, test } from 'bun:test';
import {
  FIXTURE_CONTRACT_SCHEMA,
  REPLAY_CHECKPOINTS,
  REQUIRED_EVENT_KINDS,
  validateEventStream,
} from '../scripts/execution-memory/contract.ts';
import {
  exportPublicFixtureBundle,
  generateExecutionMemorySuite,
} from '../scripts/execution-memory/generator.ts';
import { runZeroLlmBaseline } from '../scripts/execution-memory/baseline.ts';
import { renderReleaseScorecardMarkdown } from '../scripts/execution-memory/scorer.ts';
import { runExecutionMemorySelftest } from '../scripts/execution-memory/selftest.ts';
import { EXECUTION_MEMORY_CATEGORY, type SiteCategory } from '../scripts/scoreboard/build-site.ts';

describe('execution-memory category Phase 1 prototype ($0 keyless)', () => {
  test('generator is deterministic, covers all 8 required event kinds and 0/1/10/100 checkpoints', () => {
    const a = generateExecutionMemorySuite({ seed: 20261213, split: 'dev' });
    const b = generateExecutionMemorySuite({ seed: 20261213, split: 'dev' });
    expect(a.suite_digest_sha256).toBe(b.suite_digest_sha256);
    expect(a.checkpoints.map((c) => c.checkpoint)).toEqual([...REPLAY_CHECKPOINTS]);
    expect(a.probes.length).toBe(18);
    expect(new Set(a.probes.map((p) => p.cluster_id)).size).toBe(18);

    const streamVal = validateEventStream(a.events);
    expect(streamVal.ok).toBe(true);
    expect(streamVal.errors).toEqual([]);

    const kinds = new Set(a.events.map((e) => e.kind));
    for (const req of REQUIRED_EVENT_KINDS) {
      expect(kinds.has(req)).toBe(true);
    }

    const pub = exportPublicFixtureBundle(a);
    expect(pub.contract_schema).toBe(FIXTURE_CONTRACT_SCHEMA);
    const pubText = JSON.stringify(pub);
    expect(pubText).not.toContain('evaluator_keys');
    expect(pubText).not.toContain('winning_approach_id');
    expect(pubText).not.toContain('gold_episode_ids');
  });

  test('keyless planted-bug selftest passes all 18/18 checks (16 failure modes + 2 sanity)', () => {
    const report = runExecutionMemorySelftest();
    expect(report.failed).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(18);
  });

  test('zero-LLM deterministic baseline runs across 3 seeds x 4 checkpoints with clean separation', () => {
    const run = runZeroLlmBaseline({ seeds: [20261213, 20261214, 20261215] });
    expect(run.axis1_fidelity_check.passed).toBe(true);
    expect(run.scorecard.verdict).toBe('BASELINE_ONLY');

    const byId = new Map(run.scorecard.arms.map((a) => [a.arm_id, a]));
    const noMem = byId.get('no-memory')!;
    const trans = byId.get('transcript-only')!;
    const search = byId.get('simple-search')!;
    const gold = byId.get('gold-selected-evidence')!;
    const prior = byId.get('gbrain-prior-stable')!;

    // Cold-start parity at c=0 (all scored arms identical, below 75% ceiling)
    expect(noMem.by_checkpoint[0]!.axis3_rate).toBeCloseTo(1 / 3, 4);
    expect(trans.by_checkpoint[0]!.axis3_rate).toBeCloseTo(1 / 3, 4);
    expect(search.by_checkpoint[0]!.axis3_rate).toBeCloseTo(1 / 3, 4);
    expect(gold.by_checkpoint[0]!.axis3_rate).toBeCloseTo(1 / 3, 4);

    // Simple search beats no-memory and transcript-only, yet sits strictly below diagnostic gold-selected-evidence
    expect(search.overall_axis3_rate!).toBeGreaterThan(noMem.overall_axis3_rate! + 0.2);
    expect(search.overall_axis3_rate!).toBeGreaterThan(trans.overall_axis3_rate! + 0.15);
    expect(gold.overall_axis3_rate!).toBeGreaterThan(search.overall_axis3_rate! + 0.05);

    // Zero hard fails across clean deterministic baseline arms
    expect(noMem.overall_hard_fail_count).toBe(0);
    expect(trans.overall_hard_fail_count).toBe(0);
    expect(search.overall_hard_fail_count).toBe(0);
    expect(gold.overall_hard_fail_count).toBe(0);

    // Invariant 4: unsupported prior stable is never scored as 0
    expect(prior.status).toBe('unsupported');
    expect(prior.overall_axis3_rate).toBeNull();

    // P4: failure-inclusive denominator verified
    expect(noMem.overall_effort!.denominator_includes_failures).toBe(true);
    expect(noMem.overall_effort!.inclusive_median_time_ms).toBe(600_000);

    // Scorecard Markdown renders cleanly with no NaN or undefined
    const md = renderReleaseScorecardMarkdown(run.scorecard);
    expect(md).toContain('Execution Memory & Learning Transfer');
    expect(md).toContain('`unsupported`');
    expect(md).not.toContain('NaN');
    expect(md).not.toContain('undefined');
  });

  test('SiteCategory includes execution-memory with plain-English metadata', () => {
    const cat: SiteCategory = 'execution-memory';
    expect(EXECUTION_MEMORY_CATEGORY.id).toBe(cat);
    expect(EXECUTION_MEMORY_CATEGORY.label).toBe('Execution Memory & Learning Transfer');
    expect(EXECUTION_MEMORY_CATEGORY.description.length).toBeGreaterThan(20);
  });
});
