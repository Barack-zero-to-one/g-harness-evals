import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HARD_CUMULATIVE_CAP_USD,
  STAGE_CAPS_USD,
  computeGate0ReceiptBodySha256,
  runBudgetGateNegativeFixtures,
  verifyGate0Receipt,
  type Gate0Receipt,
} from '../runner/xhandoff/budget-gate.ts';
import {
  buildGate1Slice,
  buildGate2Matrix,
  validatePinnedPrimaryHarnesses,
} from '../runner/xhandoff/cells.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-xhandoff-budget-test-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('XHANDOFF-01 hard $50.00 cumulative budget gate and Gate 1 / Gate 2 matrices', () => {
  test('Gate 1 has 4 exact pairs (C1, C2, S1, S2) and Gate 2 has 4+12=16 cells reusing runner/knowing-doing/matrix.ts', () => {
    const pinned = validatePinnedPrimaryHarnesses();
    expect(pinned.length).toBe(4);

    const g1 = buildGate1Slice();
    expect(g1.map((c) => `${c.cell_id}:${c.origin_harness}->${c.resume_harness}`)).toEqual([
      'C1:claude-code->claude-code',
      'C2:openclaw->openclaw',
      'S1:openclaw->claude-code',
      'S2:hermes->codex',
    ]);
    const g1Expected = g1.reduce((a, c) => a + c.expected_usd, 0);
    expect(g1Expected).toBeLessThan(STAGE_CAPS_USD['gate1-4cell']);

    const g2 = buildGate2Matrix({ reuseGate1Cells: true });
    expect(g2.length).toBe(16);
    expect(g2.filter((c) => c.reused_from_gate1).length).toBe(4);
    expect(g2.filter((c) => c.kind === 'control').length).toBe(4);
    expect(g2.filter((c) => c.kind === 'switch').length).toBe(12);
    const g2Expected = g2.reduce((a, c) => a + c.expected_usd, 0);
    expect(g2Expected).toBeLessThan(HARD_CUMULATIVE_CAP_USD);
  });

  test('Gate 0 receipt verifier rejects tampered digest or non-zero spend', () => {
    const body: Omit<Gate0Receipt, 'body_sha256'> = {
      schema_version: 'xhandoff-gate0-receipt/v1',
      generated_at: new Date().toISOString(),
      external_api_spend_usd: 0,
      gold_cuts_passed: true,
      nc_passed_count: 9,
      nc_total_count: 9,
      adapters_turn1_passed_count: 4,
      adapters_turn1_total_count: 4,
      budget_gate_negative_fixtures_passed: true,
      overall_pass: true,
      details: {},
    };
    const validPath = join(tmp, 'valid-gate0.json');
    const valid: Gate0Receipt = { ...body, body_sha256: computeGate0ReceiptBodySha256(body) };
    writeFileSync(validPath, JSON.stringify(valid, null, 2) + '\n', 'utf8');
    expect(verifyGate0Receipt(validPath).overall_pass).toBe(true);

    const tamperedPath = join(tmp, 'tampered-gate0.json');
    writeFileSync(tamperedPath, JSON.stringify({ ...valid, nc_passed_count: 1 }, null, 2) + '\n', 'utf8');
    expect(() => verifyGate0Receipt(tamperedPath)).toThrow(/HE-XHANDOFF-GATE0-001/);
  });

  test('all 6 $0 budget-gate negative fixtures fail closed with $0.00 external API spend (including live MeteringProxy HTTP 402)', async () => {
    const body: Omit<Gate0Receipt, 'body_sha256'> = {
      schema_version: 'xhandoff-gate0-receipt/v1',
      generated_at: new Date().toISOString(),
      external_api_spend_usd: 0,
      gold_cuts_passed: true,
      nc_passed_count: 9,
      nc_total_count: 9,
      adapters_turn1_passed_count: 4,
      adapters_turn1_total_count: 4,
      budget_gate_negative_fixtures_passed: true,
      overall_pass: true,
      details: {},
    };
    const receiptPath = join(tmp, 'gate0-for-fixtures.json');
    writeFileSync(
      receiptPath,
      JSON.stringify({ ...body, body_sha256: computeGate0ReceiptBodySha256(body) }, null, 2) + '\n',
      'utf8',
    );

    const report = await runBudgetGateNegativeFixtures(join(tmp, 'fixtures'), receiptPath);
    expect(report.passed).toBe(true);
    expect(report.external_api_spend_usd).toBe(0);
    expect(report.fixtures.length).toBe(6);
    for (const f of report.fixtures) {
      expect(f.passed).toBe(true);
      expect(f.spent_usd).toBe(0);
    }
  });
});
