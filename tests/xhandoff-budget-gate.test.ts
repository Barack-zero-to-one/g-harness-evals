import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetRun, closeLedgers, ledgerStatus } from '../runner/ledger/budget-ledger.ts';
import { buildCompatibilityMatrix } from '../runner/knowing-doing/matrix.ts';
import {
  HARD_CUMULATIVE_CAP_USD,
  STAGE_CAPS_USD,
  computeCurrentGate0Pins,
  computeGate0ReceiptBodySha256,
  inspectCumulativeBudgetState,
  openXhandoffBudgetGate,
  resolveResumeRunId,
  resolveSiblingPreflightLedgerPath,
  runBudgetGateNegativeFixtures,
  startMeteredXhandoffProxy,
  verifyGate0Receipt,
  type Gate0Receipt,
} from '../runner/xhandoff/budget-gate.ts';
import {
  buildGate1Slice,
  buildGate2Matrix,
  validatePinnedPrimaryHarnesses,
} from '../runner/xhandoff/cells.ts';

function makeValidGate0Body(): Omit<Gate0Receipt, 'body_sha256'> {
  const pins = computeCurrentGate0Pins();
  return {
    schema_version: 'xhandoff-gate0-receipt/v1',
    generated_at: new Date().toISOString(),
    harness_evals_sha: pins.harness_evals_sha,
    adapter_sha256s: pins.adapter_sha256s,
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
}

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

  test('Gate 0 receipt verifier rejects tampered digest, omitted/partial counts, or commit/adapter drift', () => {
    const body = makeValidGate0Body();
    const validPath = join(tmp, 'valid-gate0.json');
    const valid: Gate0Receipt = { ...body, body_sha256: computeGate0ReceiptBodySha256(body) };
    writeFileSync(validPath, JSON.stringify(valid, null, 2) + '\n', 'utf8');
    expect(verifyGate0Receipt(validPath).overall_pass).toBe(true);

    const tamperedPath = join(tmp, 'tampered-gate0.json');
    writeFileSync(tamperedPath, JSON.stringify({ ...valid, nc_passed_count: 1 }, null, 2) + '\n', 'utf8');
    expect(() => verifyGate0Receipt(tamperedPath)).toThrow(/HE-XHANDOFF-GATE0-001/);

    // Partial 7/9 NCs must fail even with matching body_sha256
    const partialBody = { ...body, nc_passed_count: 7, nc_total_count: 9 };
    const partialPath = join(tmp, 'partial-gate0.json');
    writeFileSync(partialPath, JSON.stringify({ ...partialBody, body_sha256: computeGate0ReceiptBodySha256(partialBody) }), 'utf8');
    expect(() => verifyGate0Receipt(partialPath)).toThrow(/HE-XHANDOFF-GATE0-001/);

    // Omitted count fields must fail (undefined < 9 must never pass)
    const omittedBody = { ...body } as Record<string, unknown>;
    delete omittedBody.nc_passed_count;
    const omittedPath = join(tmp, 'omitted-gate0.json');
    writeFileSync(
      omittedPath,
      JSON.stringify({ ...omittedBody, body_sha256: computeGate0ReceiptBodySha256(omittedBody as Omit<Gate0Receipt, 'body_sha256'>) }),
      'utf8',
    );
    expect(() => verifyGate0Receipt(omittedPath)).toThrow(/HE-XHANDOFF-GATE0-001/);

    // Mismatched git commit pin must fail
    const staleShaBody = { ...body, harness_evals_sha: '0000000000000000000000000000000000000000' };
    const staleShaPath = join(tmp, 'stale-sha-gate0.json');
    writeFileSync(staleShaPath, JSON.stringify({ ...staleShaBody, body_sha256: computeGate0ReceiptBodySha256(staleShaBody) }), 'utf8');
    expect(() => verifyGate0Receipt(staleShaPath)).toThrow(/HE-XHANDOFF-GATE0-001/);

    // Mismatched adapter hash must fail
    const staleAdBody = { ...body, adapter_sha256s: { ...body.adapter_sha256s, codex: 'deadbeef' } };
    const staleAdPath = join(tmp, 'stale-ad-gate0.json');
    writeFileSync(staleAdPath, JSON.stringify({ ...staleAdBody, body_sha256: computeGate0ReceiptBodySha256(staleAdBody) }), 'utf8');
    expect(() => verifyGate0Receipt(staleAdPath)).toThrow(/HE-XHANDOFF-GATE0-001/);
  });

  test('all 6 $0 budget-gate negative fixtures fail closed with $0.00 external API spend (including live MeteringProxy HTTP 402)', async () => {
    const body = makeValidGate0Body();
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

  test('regression #1, #2, #3: preflight spend reduces proxy cap, --resume reuses existing run_id, and Gate 2 transitions cleanly after Gate 1 within $50.00', () => {
    const body = makeValidGate0Body();
    const receiptPath = join(tmp, 'gate0-reg123.json');
    writeFileSync(
      receiptPath,
      JSON.stringify({ ...body, body_sha256: computeGate0ReceiptBodySha256(body) }, null, 2) + '\n',
      'utf8',
    );

    // Regression #1: $5 committed in sibling preflight ledger -> Gate 2 caps main lease at $45.00 (NEVER $50.00 -> $55 combined!)
    const l1 = join(tmp, 'dir-reg1', 'reg1-preflight.sqlite');
    const pf1 = resolveSiblingPreflightLedgerPath(l1);
    const pfRun = BudgetRun.openLease({ runId: 'pf-1', leaseUsd: 5.0, ledgerPath: pf1, runner: 'metering-proxy' });
    const pfRes = pfRun.reserve(5.0, 'preflight-cost');
    pfRun.settle(pfRes, { usd: 5.0, input_tokens: 1000, output_tokens: 100 });

    const g2WithPf = openXhandoffBudgetGate({
      slice: 'gate2-16cell',
      ledgerPath: l1,
      runId: 'xh-g2-pf',
      stageCapUsd: 50.0,
      worstCaseReservationUsd: 5.12,
      resume: false,
      gate0ReceiptPath: receiptPath,
    });
    expect(g2WithPf.stageCapUsd).toBe(45.0);
    expect(g2WithPf.lease.programCapUsd).toBe(45.0);
    // Combined main ($45) + preflight ($5) == $50.00; reserving $45.01 on the lease fails closed!
    expect(() => g2WithPf.lease.reserve(45.01, 'over-combined')).toThrow();

    // Verify startMeteredXhandoffProxy enforces the same reduced cap atomically
    const k1 = 'stub';
    const proxy = startMeteredXhandoffProxy({
      ledgerPath: l1,
      runId: 'xh-g2-pf',
      stageCapUsd: 50.0,
      resume: true,
      gate0ReceiptPath: receiptPath,
      allowModels: ['anthropic:claude-opus-5-5'],
      env: { ANTHROPIC_API_KEY: k1 },
    });
    proxy.stop();

    // Regression #2 & #3: Gate 1 opens $10 lease -> --resume reuses original run_id -> Gate 2 transitions cleanly to $40 incremental ($50 total)!
    const l2 = join(tmp, 'dir-reg23', 'reg23-g1-to-g2.sqlite');
    const g1 = openXhandoffBudgetGate({
      slice: 'gate1-4cell',
      ledgerPath: l2,
      runId: 'xh-gate1-orig',
      stageCapUsd: 10.0,
      worstCaseReservationUsd: 2.832,
      resume: false,
      gate0ReceiptPath: receiptPath,
    });
    expect(g1.lease.programCapUsd).toBe(10.0);

    // Resume infers original runId without minting a fresh timestamped ID
    const inferredRunId = resolveResumeRunId(l2);
    expect(inferredRunId).toBe('xh-gate1-orig');
    const g1Resumed = openXhandoffBudgetGate({
      slice: 'gate1-4cell',
      ledgerPath: l2,
      runId: inferredRunId,
      stageCapUsd: 10.0,
      worstCaseReservationUsd: 2.832,
      resume: true,
      gate0ReceiptPath: receiptPath,
    });
    expect(g1Resumed.lease.programCapUsd).toBe(10.0);

    // Gate 2 follows Gate 1 on the SAME cumulative ledger: closes Gate 1 lease, allocates $40 -> program_cap_usd === $50.00!
    const g2AfterG1 = openXhandoffBudgetGate({
      slice: 'gate2-16cell',
      ledgerPath: l2,
      runId: 'xh-gate2-next',
      stageCapUsd: 50.0,
      worstCaseReservationUsd: 5.12,
      resume: false,
      gate0ReceiptPath: receiptPath,
    });
    expect(g2AfterG1.stageCapUsd).toBe(40.0);
    expect(g2AfterG1.lease.programCapUsd).toBe(50.0);

    // Resuming the $40 Gate 2 lease under gate1-4cell ($10 cap) must fail closed with HE-XHANDOFF-BUDGET-002!
    expect(() =>
      openXhandoffBudgetGate({
        slice: 'gate1-4cell',
        ledgerPath: l2,
        runId: 'xh-gate2-next',
        stageCapUsd: 10.0,
        worstCaseReservationUsd: 5.664,
        resume: true,
        gate0ReceiptPath: receiptPath,
      }),
    ).toThrow(/HE-XHANDOFF-BUDGET-002/);

    // startMeteredXhandoffProxy transitions cleanly from Gate 1 to Gate 2 via --new-run without exceeding $50.00!
    const l3 = join(tmp, 'dir-reg-proxy', 'reg-proxy-g1-to-g2.sqlite');
    openXhandoffBudgetGate({
      slice: 'gate1-4cell',
      ledgerPath: l3,
      runId: 'g1-proxy',
      stageCapUsd: 10.0,
      worstCaseReservationUsd: 5.664,
      resume: false,
      gate0ReceiptPath: receiptPath,
    });
    const k = 'stub';
    const proxy2 = startMeteredXhandoffProxy({
      ledgerPath: l3,
      runId: 'g2-proxy',
      stageCapUsd: 50.0,
      resume: false,
      gate0ReceiptPath: receiptPath,
      allowModels: ['anthropic:claude-opus-5-5'],
      env: { ANTHROPIC_API_KEY: k },
    });
    try {
      expect(ledgerStatus({ ledgerPath: l3 }).totals.program_cap_usd).toBeLessThanOrEqual(50.0);
    } finally {
      proxy2.stop();
    }

    // Every XHANDOFF cell worst_case_reservation_usd covers at least origin + resume unhalved single-call ceilings
    const compat = buildCompatibilityMatrix();
    for (const c of [...buildGate1Slice(), ...buildGate2Matrix()]) {
      const o = compat.find((x) => x.harness === c.origin_harness && x.modelId === c.origin_model)!.worstCaseReservationUsd;
      const r = compat.find((x) => x.harness === c.resume_harness && x.modelId === c.resume_model)!.worstCaseReservationUsd;
      expect(c.worst_case_reservation_usd).toBeGreaterThanOrEqual(Number((o + r).toFixed(4)));
    }
    const s2 = buildGate1Slice().find((c) => c.cell_id === 'S2')!;
    expect(s2.worst_case_reservation_usd).toBeGreaterThanOrEqual(5.12);

    // Pass-2 targeted & red-team regressions:
    // (1) startMeteredXhandoffProxy requires gate0ReceiptPath and rejects NaN / >$50 stageCapUsd
    const lProxyVal = join(tmp, 'dir-proxy-val', 'proxy-val.sqlite');
    const kp = 'stub';
    expect(() =>
      startMeteredXhandoffProxy({
        ledgerPath: lProxyVal,
        runId: 'fresh-no-g0',
        stageCapUsd: 10,
        resume: false,
        gate0ReceiptPath: undefined as unknown as string,
        allowModels: ['anthropic:claude-opus-5-5'],
        env: { ANTHROPIC_API_KEY: kp },
      }),
    ).toThrow(/HE-XHANDOFF-GATE0-001/);
    expect(() =>
      startMeteredXhandoffProxy({
        ledgerPath: lProxyVal,
        runId: 'fresh-nan',
        stageCapUsd: Number.NaN,
        resume: false,
        gate0ReceiptPath: receiptPath,
        allowModels: ['anthropic:claude-opus-5-5'],
        env: { ANTHROPIC_API_KEY: kp },
      }),
    ).toThrow(/HE-XHANDOFF-BUDGET-002/);
    expect(() =>
      startMeteredXhandoffProxy({
        ledgerPath: lProxyVal,
        runId: 'fresh-over-50',
        stageCapUsd: 50.01,
        resume: false,
        gate0ReceiptPath: receiptPath,
        allowModels: ['anthropic:claude-opus-5-5'],
        env: { ANTHROPIC_API_KEY: kp },
      }),
    ).toThrow(/HE-XHANDOFF-BUDGET-002/);

    // (2) verifyGate0Receipt fails closed in non-git / missing-adapter repoRoot (never accepts 'unknown' === 'unknown')
    const noGitRoot = join(tmp, 'no-git-root');
    mkdirSync(noGitRoot, { recursive: true });
    const unknownPins = computeCurrentGate0Pins(noGitRoot);
    expect(unknownPins.harness_evals_sha).toBe('unknown');
    expect(Object.keys(unknownPins.adapter_sha256s)).toHaveLength(0);
    const fakeUnknownBody: Omit<Gate0Receipt, 'body_sha256'> = {
      ...body,
      harness_evals_sha: 'unknown',
      adapter_sha256s: {},
    };
    const fakeUnknownPath = join(tmp, 'fake-unknown-gate0.json');
    writeFileSync(
      fakeUnknownPath,
      JSON.stringify({ ...fakeUnknownBody, body_sha256: computeGate0ReceiptBodySha256(fakeUnknownBody) }),
      'utf8',
    );
    expect(() => verifyGate0Receipt(fakeUnknownPath, noGitRoot)).toThrow(/HE-XHANDOFF-GATE0-001/);

    // (3) Legacy schema-1 JSON ledgers (main and preflight) account for sum(runs.budget_usd) BEFORE openLease
    {
      const legDir = join(tmp, 'dir-legacy-pf');
      mkdirSync(legDir, { recursive: true });
      const legMain = join(legDir, 'xhandoff.sqlite');
      const legPfJson = join(legDir, 'preflight-ledger.json');
      writeFileSync(
        legPfJson,
        JSON.stringify({
          schema_version: 1,
          runs: [{ run_id: 'pf-legacy', runner: 'metering-proxy', budget_usd: 20, estimate_usd: null, started_at: new Date().toISOString(), finished_at: null }],
          entries: [],
        }),
        'utf8',
      );
      const auditLegPf = inspectCumulativeBudgetState(legMain);
      expect(auditLegPf.preflightCommittedUsd).toBe(20);
      const openedWithLegPf = openXhandoffBudgetGate({
        slice: 'gate2-16cell',
        ledgerPath: legMain,
        runId: 'after-legacy-pf',
        stageCapUsd: 50,
        worstCaseReservationUsd: 5.12,
        resume: false,
        gate0ReceiptPath: receiptPath,
      });
      // Must clamp to $30.00 so combined main ($30) + legacy open preflight ($20) <= $50.00!
      expect(openedWithLegPf.lease.programCapUsd).toBe(30);
    }
    {
      const legMainDir = join(tmp, 'dir-legacy-main');
      mkdirSync(legMainDir, { recursive: true });
      const legMainSqlite = join(legMainDir, 'xhandoff.sqlite');
      const legMainJson = join(legMainDir, 'xhandoff.json');
      writeFileSync(
        legMainJson,
        JSON.stringify({
          schema_version: 1,
          runs: [{ run_id: 'r-old', runner: 'metering-proxy', budget_usd: 48, estimate_usd: null, started_at: new Date().toISOString(), finished_at: new Date().toISOString() }],
          entries: [],
        }),
        'utf8',
      );
      const auditLegMain = inspectCumulativeBudgetState(legMainSqlite);
      expect(auditLegMain.recordedProgramCapUsd).toBe(48);
      // Remaining cap is $2.00 < worstCaseReservationUsd $5.12 -> MUST fail BEFORE migrating or creating xhandoff.sqlite!
      expect(() =>
        openXhandoffBudgetGate({
          slice: 'gate2-16cell',
          ledgerPath: legMainSqlite,
          runId: 'r-new',
          stageCapUsd: 50,
          worstCaseReservationUsd: 5.12,
          resume: false,
          gate0ReceiptPath: receiptPath,
        }),
      ).toThrow(/HE-XHANDOFF-BUDGET-002/);
      expect(existsSync(legMainSqlite)).toBe(false);
    }

    // (4) Symmetric remaining-budget check on existing runId when resume=false
    {
      const lSym = join(tmp, 'dir-sym', 'sym.sqlite');
      const gSym = openXhandoffBudgetGate({
        slice: 'gate1-4cell',
        ledgerPath: lSym,
        runId: 'sym-run',
        stageCapUsd: 10,
        worstCaseReservationUsd: 2.0,
        resume: false,
        gate0ReceiptPath: receiptPath,
      });
      const rSym = gSym.lease.reserve(8.0, 'spend-8');
      gSym.lease.settle(rSym, { usd: 8.0, input_tokens: 1000, output_tokens: 100 });
      expect(() =>
        openXhandoffBudgetGate({
          slice: 'gate1-4cell',
          ledgerPath: lSym,
          runId: 'sym-run',
          stageCapUsd: 10,
          worstCaseReservationUsd: 2.5,
          resume: false,
          gate0ReceiptPath: receiptPath,
        }),
      ).toThrow(/HE-XHANDOFF-BUDGET-002/);
    }

    // (5) Resume on missing nested directory does NOT create empty directories
    {
      const missingDir = join(tmp, 'never-created-dir');
      const missingLedger = join(missingDir, 'nope.sqlite');
      expect(() =>
        openXhandoffBudgetGate({
          slice: 'gate1-4cell',
          ledgerPath: missingLedger,
          runId: 'missing',
          stageCapUsd: 10,
          worstCaseReservationUsd: 2.0,
          resume: true,
          gate0ReceiptPath: receiptPath,
        }),
      ).toThrow(/HE-XHANDOFF-BUDGET-001/);
      expect(existsSync(missingDir)).toBe(false);
    }

    closeLedgers();
  });
});
