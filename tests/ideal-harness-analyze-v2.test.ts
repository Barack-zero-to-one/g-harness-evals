import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyHeadroom, runAnalysis } from '../scripts/ideal-harness/analyze-v2.ts';

const ROOT = join(import.meta.dir, '..');
const RUN_DIR = join(ROOT, 'docs/benchmarks/2026-12-ideal-harness-v2');

describe('ideal-harness analyze-v2', () => {
  test('reproduces committed analysis.json and analysis.md byte-for-byte with verified invariants', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ideal-v2-analyze-'));
    try {
      const result = runAnalysis({
        resultsDir: join(RUN_DIR, 'results/merged'),
        telemetryPath: join(RUN_DIR, 'results/merged/telemetry.jsonl'),
        refusalsPath: join(RUN_DIR, 'results/refusals.json'),
        lookupFailsPath: join(RUN_DIR, 'results/lookup-fails.json'),
        outDir,
      });

      expect(result.invariants.total_trials).toBe(288);
      expect(result.invariants.plain_launch_check_ok).toBe(72);
      expect(result.invariants.plain_exposure_files).toBe(0);
      expect(result.invariants.active_extension_loaded).toBe(216);
      expect(result.invariants.total_effort_mismatch_requests).toBe(0);
      expect(result.invariants.neon_anthropic_requests).toBe(62);
      expect(result.invariants.neon_observer_schema_matches).toBe(62);
      expect(result.invariants.neon_stop_gate_checks).toBe(62);
      expect(result.invariants.neon_non_observer_anthropic_requests).toBe(0);

      const committedJson = readFileSync(join(RUN_DIR, 'results/analysis/analysis.json'), 'utf8');
      const rebuiltJson = readFileSync(join(outDir, 'analysis.json'), 'utf8');
      expect(rebuiltJson).toBe(committedJson);

      const committedMd = readFileSync(join(RUN_DIR, 'results/analysis/analysis.md'), 'utf8');
      const rebuiltMd = readFileSync(join(outDir, 'analysis.md'), 'utf8');
      expect(rebuiltMd).toBe(committedMd);

      const parsed = JSON.parse(rebuiltJson);
      expect(parsed.headroom.opus).toMatchObject({
        tasks: 18,
        all_pass: 8,
        all_fail: 2,
        uniform_mixed: 1,
        discriminating: 7,
        plain_both_pass: 10,
        uniform_mixed_tasks: ['train-fasttext'],
      });
      expect(parsed.headroom.opus.discriminating_tasks).not.toContain('train-fasttext');
      expect(parsed.headroom.neon).toMatchObject({
        tasks: 18,
        all_pass: 7,
        all_fail: 3,
        uniform_mixed: 0,
        discriminating: 8,
        plain_both_pass: 10,
        uniform_mixed_tasks: [],
      });
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  test('classifyHeadroom excludes uniform-mixed tasks from discriminating', () => {
    const cells = ['m-plain', 'm-stop-gate', 'm-mem-review', 'm-ideal-full'] as const;
    const matrix = [
      { task: 't-all-pass', 'm-plain': { solves: 2, trials: 2 }, 'm-stop-gate': { solves: 2, trials: 2 }, 'm-mem-review': { solves: 2, trials: 2 }, 'm-ideal-full': { solves: 2, trials: 2 } },
      { task: 't-all-fail', 'm-plain': { solves: 0, trials: 2 }, 'm-stop-gate': { solves: 0, trials: 2 }, 'm-mem-review': { solves: 0, trials: 2 }, 'm-ideal-full': { solves: 0, trials: 2 } },
      { task: 't-uniform-half', 'm-plain': { solves: 1, trials: 2 }, 'm-stop-gate': { solves: 1, trials: 2 }, 'm-mem-review': { solves: 1, trials: 2 }, 'm-ideal-full': { solves: 1, trials: 2 } },
      { task: 't-diff', 'm-plain': { solves: 0, trials: 2 }, 'm-stop-gate': { solves: 2, trials: 2 }, 'm-mem-review': { solves: 1, trials: 2 }, 'm-ideal-full': { solves: 2, trials: 2 } },
    ];
    const h = classifyHeadroom(matrix, cells, 'm-plain');
    expect(h).toEqual({
      tasks: 4,
      all_pass: 1,
      all_fail: 1,
      uniform_mixed: 1,
      discriminating: 1,
      plain_both_pass: 1,
      all_pass_tasks: ['t-all-pass'],
      all_fail_tasks: ['t-all-fail'],
      uniform_mixed_tasks: ['t-uniform-half'],
      discriminating_tasks: ['t-diff'],
    });
  });
});
