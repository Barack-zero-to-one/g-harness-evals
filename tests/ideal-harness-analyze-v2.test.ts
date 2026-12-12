import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAnalysis } from '../scripts/ideal-harness/analyze-v2.ts';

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
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
