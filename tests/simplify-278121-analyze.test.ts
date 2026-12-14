import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeCountedStudy, holmAdjust } from '../scripts/simplify-278121-analyze.ts';
import type { SimplifyTrialReceipt } from '../scripts/simplify-278121/types.ts';

const ROOT = join(import.meta.dir, '..');
const RESULTS_DIR = join(ROOT, 'docs/benchmarks/2026-12-simplify-278121/results');

describe('simplify-278121-analyze', () => {
  test('holmAdjust applies step-down Holm correction monotonically and caps at 1', () => {
    expect(holmAdjust([0.0026, 0.0, 0.0185])).toEqual([0.0052, 0.0, 0.0185]);
    expect(holmAdjust([0.5, 0.4, 0.6])).toEqual([1, 1, 1]);
  });

  test('rebuilds committed analysis.json deterministically from committed trials.jsonl and calibration-receipt.json', () => {
    const trialsPath = join(RESULTS_DIR, 'trials.jsonl');
    const calPath = join(RESULTS_DIR, 'calibration-receipt.json');
    const committedPath = join(RESULTS_DIR, 'analysis.json');
    expect(existsSync(trialsPath)).toBe(true);
    expect(existsSync(calPath)).toBe(true);
    expect(existsSync(committedPath)).toBe(true);

    const trials = readFileSync(trialsPath, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as SimplifyTrialReceipt);
    const rebuilt = analyzeCountedStudy(trials, calPath);
    const committed = JSON.parse(readFileSync(committedPath, 'utf8')) as Record<string, unknown>;
    const { inputs: _inputs, ...committedBody } = committed;

    expect(rebuilt.operational.total_trials).toBe(810);
    expect(rebuilt.operational.infra_errors).toBe(0);
    expect(rebuilt.operational.calibration_receipt_valid).toBe(true);
    expect(rebuilt.decision.verdict).toBe('KEEP');
    expect(rebuilt as unknown as Record<string, unknown>).toEqual(committedBody);
  });
});
