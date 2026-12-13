// Value: protects=budget ledger accounting separates settled spend from in-flight worst-case reservations while keeping
// strict sum-inflight admission in reserve(), gates stopReached on settled_usd rather than committed_usd (so Stage-0
// GPT-6.2 Astra at $14.51 settled under a $24.75 cap does not report stopReached while a $7.65 call is open and admits
// the next call once the open call settles), and unifies DEFAULT_MAX_OUTPUT_TOKENS at 32_768 across budget-ledger.ts
// and metering-proxy.ts; fails_when=settled_usd and inflight_reserved_usd collapse into one figure, concurrent calls can
// overrun a lease or program cap, stopReached trips on open reservations below the stop, or the two modules disagree on
// DEFAULT_MAX_OUTPUT_TOKENS; why_new=Stage-0 premature budget kill at $14.51/$24.75 and A2 strict-cap ruling; seam=real
// SQLite ledger and in-memory metering proxy on 127.0.0.1; no_claim=live provider billing.

import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BudgetExceededError,
  BudgetRun,
  DEFAULT_MAX_OUTPUT_TOKENS as LEDGER_DEFAULT_MAX_OUTPUT_TOKENS,
  closeLedgers,
  initLedger,
  ledgerStatus,
  priceRequest,
  stopReached,
  usageCost,
  verifyLedger,
} from '../runner/ledger/budget-ledger.ts';
import {
  DEFAULT_MAX_OUTPUT_TOKENS as PROXY_DEFAULT_MAX_OUTPUT_TOKENS,
  MeteringProxy,
} from '../runner/proxy/metering-proxy.ts';

const tmp = mkdtempSync(join(tmpdir(), 'he-ledger-res-'));
afterAll(() => {
  closeLedgers();
  rmSync(tmp, { recursive: true, force: true });
});

describe('budget-ledger reservation split and strict sum-inflight admission', () => {
  test('invalid settlements leave the hold intact; verification catches corrupt amounts even when totals agree', () => {
    const ledgerPath = join(tmp, 'invalid.sqlite');
    const run = BudgetRun.openLease({ runId: 'unit', leaseUsd: 3, ledgerPath });
    const id = run.reserve(1, 'unit');
    for (const usd of [-2, NaN, Infinity, -Infinity]) {
      expect(() => run.settle(id, { usd })).toThrow(/negative settlement/);
      expect(() => run.reserve(2.01, 'extra')).toThrow(BudgetExceededError);
    }
    run.settle(id, { usd: 1.5 });
    expect(run.summary().overshoot_usd).toBe(0.5);
    expect(verifyLedger(ledgerPath).ok).toBe(true);
    const db = new Database(ledgerPath);
    try {
      for (const amount of ['-2', '1e999']) {
        db.exec(`UPDATE entries SET actual_usd=${amount}; UPDATE runs SET committed_usd=${amount}; UPDATE program SET committed_usd=${amount}`);
        expect(verifyLedger(ledgerPath).problems.join(' ')).toContain('entries: negative or non-finite');
      }
    } finally { db.close(); }
  });

  test('a cache partition cannot bill more cached tokens than input', () => {
    const price = priceRequest('https://api.openai.com/v1/responses', { model: 'gpt-6.2-sol', input: 'test', max_output_tokens: 200 })!;
    const cost = (cached_tokens: number) => usageCost(price, { usage: { input_tokens: 100, output_tokens: 20, input_tokens_details: { cached_tokens } } });
    expect(cost(50)!.usd).toBeGreaterThan(0);
    expect(cost(101)).toBeNull();
    expect(cost(10_000)).toBeNull();
    expect(usageCost(price, { usage: { input_tokens: 100, prompt_tokens: -90, output_tokens: 1 } })).toBeNull();
    expect(usageCost({ ...price, provider: 'gemini' }, { usageMetadata: { promptTokenCount: 100, toolUsePromptTokenCount: -90, candidatesTokenCount: 1 } })).toBeNull();
  });

  test('zero-cost settlements cancel concurrent holds without negative balances or stranded allowances', () => {
    const ledgerPath = join(tmp, 'roundoff.sqlite');
    const run = BudgetRun.openLease({ runId: 'roundoff', leaseUsd: 5, ledgerPath });
    const amounts = [0.809019, 0.541615, 0.008339];
    const ids = amounts.map((usd) => run.reserve(usd, 'hold'));
    for (const id of ids) run.settle(id, { usd: 0 });
    expect(run.leaseState().committed_usd).toBe(0);
    expect(run.leaseState().program_committed_usd).toBe(0);
    expect(verifyLedger(ledgerPath).ok).toBe(true);
    const allowance = run.allowance(2, 'group');
    for (const usd of amounts) allowance.hold(usd, 'hold');
    for (const usd of amounts) allowance.charge(usd, { usd: 0 });
    expect(allowance.close().usd).toBe(0);
    expect(run.reservation(allowance.id).actual_usd).toBe(0);
    expect(verifyLedger(ledgerPath).ok).toBe(true);
    const db = new Database(ledgerPath);
    try {
      db.exec('UPDATE runs SET committed_usd=-1e-16');
      expect(verifyLedger(ledgerPath).ok).toBe(true);
      db.exec('UPDATE runs SET committed_usd=-1e-8');
      expect(verifyLedger(ledgerPath).ok).toBe(false);
    } finally { db.close(); }
  });

  test('rollover fences both old handles but accepts in-flight settlements', () => {
    const opts = { ledgerPath: join(tmp, 'rollover.sqlite'), runId: 'old', leaseUsd: 3 };
    const run = BudgetRun.openLease(opts), worker = BudgetRun.join(opts);
    const id = worker.reserve(0.4, 'prior');
    const next = BudgetRun.openLease({ ...opts, runId: 'new', newRun: true });
    worker.settle(id, { usd: 0.2 });
    for (const handle of [run, worker]) expect(() => handle.reserve(1, 'late')).toThrow(/closed/);
    expect(run.summary().actual_usd).toBeCloseTo(0.2);
    expect(next.reserve(1, 'next')).toBeTruthy();
  });

  test('DEFAULT_MAX_OUTPUT_TOKENS is unified across budget-ledger and metering-proxy at 32_768', () => {
    expect(LEDGER_DEFAULT_MAX_OUTPUT_TOKENS).toBe(32_768);
    expect(PROXY_DEFAULT_MAX_OUTPUT_TOKENS).toBe(LEDGER_DEFAULT_MAX_OUTPUT_TOKENS);
    const priced = priceRequest('https://api.openai.com/v1/responses', { model: 'gpt-6.2-astra', input: 'hello' });
    expect(priced!.maxOutputTokens).toBe(32_768);
  });

  test('Stage-0 Astra ($14.51 settled under $24.75): strict sum-inflight holds hard cap while stopReached stays false until settled reaches cap', () => {
    const ledgerPath = join(tmp, 'stage0-astra.sqlite');
    const run = BudgetRun.openLease({ runId: 'stage0-astra', leaseUsd: 24.75, ledgerPath });

    const prior = run.reserve(20, 'prior settled batch');
    run.settle(prior, { usd: 14.51, input_tokens: 100_000, output_tokens: 10_000 });

    const r1 = run.reserve(7.65, 'openai:gpt-6.2-astra call-1');
    // Strict sum-inflight refuses a concurrent second $7.65 call ($29.81 > $24.75), protecting the hard lease cap.
    expect(() => run.reserve(7.65, 'openai:gpt-6.2-astra call-2')).toThrow(BudgetExceededError);

    const status = ledgerStatus({ ledgerPath, runId: 'stage0-astra' });
    expect(status.run!.settled_usd).toBeCloseTo(14.51, 6);
    expect(status.run!.inflight_reserved_usd).toBeCloseTo(7.65, 6);
    expect(status.run!.max_inflight_reserved_usd).toBeCloseTo(7.65, 6);
    expect(status.run!.committed_usd).toBeCloseTo(22.16, 6);
    expect(stopReached(status.run!, status.run!.budget_usd)).toBe(false);

    expect(status.totals.settled_usd).toBeCloseTo(14.51, 6);
    expect(status.totals.inflight_reserved_usd).toBeCloseTo(7.65, 6);
    expect(status.totals.max_inflight_reserved_usd).toBeCloseTo(7.65, 6);

    const summary = run.summary();
    expect(summary.settled_usd).toBeCloseTo(14.51, 6);
    expect(summary.inflight_reserved_usd).toBeCloseTo(7.65, 6);
    expect(summary.max_inflight_reserved_usd).toBeCloseTo(7.65, 6);

    // Once call-1 settles at $0.60, call-2 is admitted cleanly under the same $24.75 lease.
    run.settle(r1, { usd: 0.60, input_tokens: 40_000, output_tokens: 4_000 });
    const r2 = run.reserve(7.65, 'openai:gpt-6.2-astra call-2');
    run.settle(r2, { usd: 0.60, input_tokens: 40_000, output_tokens: 4_000 });
    const after = ledgerStatus({ ledgerPath, runId: 'stage0-astra' });
    expect(after.run!.settled_usd).toBeCloseTo(15.71, 6);
    expect(after.run!.inflight_reserved_usd).toBeCloseTo(0, 6);
    expect(after.run!.max_inflight_reserved_usd).toBeCloseTo(0, 6);
    expect(after.run!.committed_usd).toBeCloseTo(15.71, 6);
    expect(stopReached(after.run!, after.run!.budget_usd)).toBe(false);

    const r3 = run.reserve(9.04, 'openai:gpt-6.2-astra final');
    run.settle(r3, { usd: 9.04, input_tokens: 50_000, output_tokens: 10_000 });
    const done = ledgerStatus({ ledgerPath, runId: 'stage0-astra' });
    expect(done.run!.settled_usd).toBeCloseTo(24.75, 6);
    expect(stopReached(done.run!, done.run!.budget_usd)).toBe(true);
  });

  test('concurrent open reservations never exceed a lease or shared program cap', () => {
    const leasePath = join(tmp, 'hard-lease.sqlite');
    const lease = BudgetRun.openLease({ runId: 'hard-lease', leaseUsd: 10, ledgerPath: leasePath });
    const a = lease.reserve(9, 'a');
    expect(() => lease.reserve(9, 'b')).toThrow(BudgetExceededError);
    lease.settle(a, { usd: 1, input_tokens: 100, output_tokens: 50 });

    const sharedPath = join(tmp, 'shared-program-cap.sqlite');
    initLedger({ ledgerPath: sharedPath, programCapUsd: 10, reason: 'shared program cap test' });
    const r1 = BudgetRun.open({ runner: 'run-a', budgetUsd: 10, ledgerPath: sharedPath });
    const r2 = BudgetRun.open({ runner: 'run-b', budgetUsd: 10, ledgerPath: sharedPath });
    const o1 = r1.reserve(6, 'run-a open');
    expect(() => r2.reserve(5, 'run-b over shared cap')).toThrow(BudgetExceededError);
    const o2 = r2.reserve(4, 'run-b within shared cap');
    r1.settle(o1, { usd: 1, input_tokens: 100, output_tokens: 50 });
    r2.settle(o2, { usd: 1, input_tokens: 100, output_tokens: 50 });
  });

  test('metering proxy /__proxy/status exposes split reservation fields with cap_basis_usd equal to committed_usd', async () => {
    const ledgerPath = join(tmp, 'proxy-status.sqlite');
    const lease = BudgetRun.openLease({ runId: 'proxy-run', leaseUsd: 24.75, ledgerPath });
    const settledId = lease.reserve(15, 'settled');
    lease.settle(settledId, { usd: 14.51, input_tokens: 10_000, output_tokens: 1_000 });
    const open1 = lease.reserve(5.00, 'open-1');
    const open2 = lease.reserve(4.00, 'open-2');

    const proxy = new MeteringProxy({
      hostname: '127.0.0.1',
      port: 0,
      policy: { lease, allowModels: ['openai:gpt-6.2-astra'], maxOutputTokens: 32_768 },
    });
    proxy.start();
    try {
      const res = await fetch(`http://127.0.0.1:${proxy.port}/__proxy/status`);
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body.settled_usd).toBeCloseTo(14.51, 6);
      expect(body.inflight_reserved_usd).toBeCloseTo(9.00, 6);
      expect(body.max_inflight_reserved_usd).toBeCloseTo(5.00, 6);
      expect(body.committed_usd).toBeCloseTo(23.51, 6);
      expect(body.cap_basis_usd).toBeCloseTo(23.51, 6);
      expect(body.stop_reached).toBe(false);
    } finally {
      proxy.stop();
      lease.settle(open1, { usd: 0.5, input_tokens: 100, output_tokens: 50 });
      lease.settle(open2, { usd: 0.5, input_tokens: 100, output_tokens: 50 });
    }
  });
});
