// Keyless tests for the fail-closed spend-authority restart invariant:
//   "A restart cannot create spending authority."
// Covers BudgetRun.openLease({ requireExisting: true }), metering-proxy.ts --require-existing-ledger,
// and runner/knowing-doing/run.ts openKnowingDoingLease (HE-KD-LEDGER-001 / HE-KD-LEDGER-002).

import { afterAll, describe, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { BudgetExceededError, BudgetRun, closeLedgers, initLedger, ledgerStatus } from '../runner/ledger/budget-ledger.ts';
import { parseProxyArgs, startLeaseProxy } from '../runner/proxy/metering-proxy.ts';
import { computeManifestTreeSha256, DEFAULT_DEV_SPLIT_DIR, type DevManifest } from '../runner/knowing-doing/cases.ts';
import { openKnowingDoingLease, runKnowingDoingCli } from '../runner/knowing-doing/run.ts';
import { resolvePreflightLedgerPath, runProviderPreflightGate } from '../runner/knowing-doing/preflight.ts';

const tmp = mkdtempSync(join(tmpdir(), 'kd-ledger-restart-'));
afterAll(() => {
  closeLedgers();
  rmSync(tmp, { recursive: true, force: true });
});

describe('Fail-closed BudgetRun.openLease restart lock (requireExisting)', () => {
  test('requireExisting: true refuses missing SQLite ledger without creating a file ($0 spent)', () => {
    const missingPath = join(tmp, 'missing-restart.sqlite');
    expect(existsSync(missingPath)).toBe(false);
    expect(() =>
      BudgetRun.openLease({
        runId: 'kd-stage0-1',
        leaseUsd: 25,
        ledgerPath: missingPath,
        requireExisting: true,
      }),
    ).toThrow(BudgetExceededError);
    expect(existsSync(missingPath)).toBe(false);
  });

  test('requireExisting: true refuses --new-run and refuses opening a brand-new runId (program_cap_usd strictly invariant)', () => {
    const ledgerPath = join(tmp, 'existing-cap.sqlite');
    BudgetRun.openLease({
      runId: 'kd-run-a',
      leaseUsd: 25,
      ledgerPath,
    });
    const before = ledgerStatus({ ledgerPath, runId: 'kd-run-a' });
    expect(before.totals.program_cap_usd).toBe(25);

    // Combining requireExisting + newRun is refused
    expect(() =>
      BudgetRun.openLease({
        runId: 'kd-run-b',
        leaseUsd: 25,
        ledgerPath,
        newRun: true,
        requireExisting: true,
      }),
    ).toThrow(/cannot be combined with --new-run/i);

    // Opening a different runId with requireExisting is refused
    expect(() =>
      BudgetRun.openLease({
        runId: 'kd-run-b',
        leaseUsd: 25,
        ledgerPath,
        requireExisting: true,
      }),
    ).toThrow(/refuses opening a new lease on restart/i);

    // Program cap stayed strictly 25 (zero cap inflation)
    const after = ledgerStatus({ ledgerPath, runId: 'kd-run-a' });
    expect(after.totals.program_cap_usd).toBe(25);

    // Resuming the SAME open runId with same leaseUsd succeeds cleanly
    const resumed = BudgetRun.openLease({
      runId: 'kd-run-a',
      leaseUsd: 25,
      ledgerPath,
      requireExisting: true,
    });
    expect(resumed.runId).toBe('kd-run-a');
    expect(ledgerStatus({ ledgerPath, runId: 'kd-run-a' }).totals.program_cap_usd).toBe(25);
  });

  test('metering-proxy --require-existing-ledger flag parses cleanly and fails closed on missing ledger', () => {
    const missing = join(tmp, 'proxy-missing.sqlite');
    const args = parseProxyArgs([
      '--listen',
      '127.0.0.1:0',
      '--budget-ledger',
      missing,
      '--run-id',
      'kd-proxy-1',
      '--lease-usd',
      '25',
      '--require-existing-ledger',
    ]);
    expect(args.requireExistingLedger).toBe(true);
    expect(() => startLeaseProxy(args, {})).toThrow(BudgetExceededError);
    expect(existsSync(missing)).toBe(false);
  });

  test('openKnowingDoingLease maps missing resume to HE-KD-LEDGER-001 and open conflict to HE-KD-LEDGER-002 without suggesting --new-run', () => {
    const missing = join(tmp, 'kd-missing.sqlite');
    try {
      openKnowingDoingLease({ ledgerPath: missing, runId: 'kd-1', leaseUsd: 25, resume: true });
      throw new Error('expected throw');
    } catch (err) {
      expect((err as Error).message).toContain('HE-KD-LEDGER-001');
      expect(existsSync(missing)).toBe(false);
    }

    const active = join(tmp, 'kd-active.sqlite');
    openKnowingDoingLease({ ledgerPath: active, runId: 'kd-1', leaseUsd: 25, resume: false });
    try {
      openKnowingDoingLease({ ledgerPath: active, runId: 'kd-2', leaseUsd: 25, resume: false });
      throw new Error('expected throw');
    } catch (err) {
      const msg = (err as Error).message;
      expect(msg).toContain('HE-KD-LEDGER-002');
      expect(msg).not.toContain('--new-run');
    }
  });

  test('CLI enforces --require-existing-ledger on missing ledger and rejects unknown flags/models/harnesses', async () => {
    const missing = join(tmp, 'cli-missing.sqlite');
    const rReq = await runKnowingDoingCli([
      'run',
      '--budget-ledger',
      missing,
      '--run-id',
      'kd-1',
      '--cap',
      '25',
      '--require-existing-ledger',
    ]);
    expect(rReq.exitCode).toBe(2);
    expect(rReq.stderr).toContain('HE-KD-LEDGER-001');
    expect(existsSync(missing)).toBe(false);

    const rTypo = await runKnowingDoingCli([
      'run',
      '--budget-ledger',
      missing,
      '--run-id',
      'kd-1',
      '--cap',
      '25',
      '--resmue',
    ]);
    expect(rTypo.exitCode).toBe(2);
    expect(rTypo.stderr).toContain('HE-KD-CLI-001');
    expect(existsSync(missing)).toBe(false);

    const rBadModel = await runKnowingDoingCli(['run', '--dry-run', '--models', 'nonexistent:model']);
    expect(rBadModel.exitCode).toBe(2);
    expect(rBadModel.stderr).toContain('HE-KD-CLI-001');

    const rBadHarness = await runKnowingDoingCli(['run', '--dry-run', '--harnesses', 'nonexistent-harness']);
    expect(rBadHarness.exitCode).toBe(2);
    expect(rBadHarness.stderr).toContain('HE-KD-CLI-001');
  });

  test('runProviderPreflightGate isolates probe metering into sibling preflight-ledger.sqlite and never poisons or raises cap on lease ledger', async () => {
    const dir = mkdtempSync(join(tmp, 'preflight-iso-'));
    const leasePath = join(dir, 'run-lease.sqlite');
    const fakeOkFetch = (async () =>
      new Response(JSON.stringify({ id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

    // 1. Running preflight BEFORE openKnowingDoingLease does not poison run-lease.sqlite
    const gateBefore = await runProviderPreflightGate(['anthropic:claude-opus-5-5'], {
      ledgerPath: leasePath,
      leaseUsd: 10,
      env: { ANTHROPIC_API_KEY: 'fake-anth-key' },
      fetchImpl: fakeOkFetch,
    });
    expect(gateBefore.ok).toBe(true);
    expect(existsSync(leasePath)).toBe(false);
    expect(existsSync(join(dir, 'preflight-ledger.sqlite'))).toBe(true);

    // openKnowingDoingLease succeeds cleanly on run-lease.sqlite at $10.00 cap
    const lease = openKnowingDoingLease({ ledgerPath: leasePath, runId: 'kd-iso-1', leaseUsd: 10, resume: false });
    expect(lease.programCapUsd).toBe(10);
    // Reserve near-cap ($9.99 of $10.00) so any stray probe write to run-lease.sqlite would have to raise program_cap_usd
    lease.reserve(9.99, 'near-cap prior');

    // 2. Running preflight AFTER lease is open leaves run-lease.sqlite completely untouched
    const gateAfter = await runProviderPreflightGate(['anthropic:claude-opus-5-5'], {
      ledgerPath: leasePath,
      leaseUsd: 10,
      env: { ANTHROPIC_API_KEY: 'fake-anth-key' },
      fetchImpl: fakeOkFetch,
    });
    expect(gateAfter.ok).toBe(true);
    const st = ledgerStatus({ ledgerPath: leasePath });
    expect(st.totals.program_cap_usd).toBe(10);
    expect(st.runs).toBe(1);
    expect(st.totals.requests).toBe(1);
    const preSt = ledgerStatus({ ledgerPath: join(dir, 'preflight-ledger.sqlite') });
    expect(preSt.runs).toBe(2);

    // 3. Fail-closed refusals: missing paths, .sqlite/.json lease aliases, filename collision, non-preflight budget ledger, locked ledger
    const leaseJson = join(dir, 'run-lease.json');
    expect(() => resolvePreflightLedgerPath({})).toThrow(/HE-KD-PREFLIGHT-001/);
    expect(() => resolvePreflightLedgerPath({ preflightLedgerPath: leasePath })).toThrow(/HE-KD-PREFLIGHT-001/);
    expect(() => resolvePreflightLedgerPath({ preflightLedgerPath: leaseJson })).toThrow(/HE-KD-PREFLIGHT-001/);
    expect(() => resolvePreflightLedgerPath({ ledgerPath: leasePath, preflightLedgerPath: leaseJson })).toThrow(/HE-KD-PREFLIGHT-001/);
    expect(() => resolvePreflightLedgerPath({ ledgerPath: join(dir, 'preflight-ledger.sqlite') })).toThrow(/HE-KD-PREFLIGHT-001/);
    expect(() => resolvePreflightLedgerPath({ ledgerPath: join(dir, 'preflight-ledger.json') })).toThrow(/HE-KD-PREFLIGHT-001/);

    const progLedger = join(dir, 'program-budget.sqlite');
    initLedger({ ledgerPath: progLedger, programCapUsd: 0.01, reason: 'owner program cap' });
    expect(() => resolvePreflightLedgerPath({ preflightLedgerPath: progLedger })).toThrow(/HE-KD-PREFLIGHT-001/);

    const locker = new Database(leasePath);
    try {
      locker.exec('BEGIN EXCLUSIVE');
      expect(() => resolvePreflightLedgerPath({ preflightLedgerPath: leasePath })).toThrow(/HE-KD-PREFLIGHT-001/);
    } finally {
      locker.exec('ROLLBACK');
      locker.close();
    }
  });

  test('Step 11 hardening: --mock --out isolates sanitizeWorkspace, live run never leaks leases before gate halt, and CLI validates flags', async () => {
    const outDir = mkdtempSync(join(tmp, 'mock-out-isolated-'));
    const nestedDir = join(outDir, '.nested');
    mkdirSync(nestedDir, { recursive: true });
    // Sentinel unrelated files must never be rewritten or quarantined by --mock --out
    const sentinel = join(nestedDir, 'unrelated.txt');
    const sentinelBody = 'keep-me-intact ' + ['sk-', 'proj-', 'Z'.repeat(24)].join('') + '\n';
    writeFileSync(sentinel, sentinelBody, 'utf8');

    const mockRes = await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--cases', 'dev-case-01-knowing-doing-rollout', '--out', outDir, '--json']);
    expect(mockRes.exitCode).toBe(0);
    expect(existsSync(join(outDir, 'checkpoints.json'))).toBe(true);
    expect(existsSync(join(outDir, 'scorecard.json'))).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe(sentinelBody);

    // Fresh live run halts BEFORE creating or leaking any lease file on disk
    const freshLedger = join(tmp, 'fresh-live-should-not-exist.sqlite');
    const freshLive = await runKnowingDoingCli([
      'run',
      '--budget-ledger',
      freshLedger,
      '--run-id',
      'kd-halt-no-leak',
      '--cap',
      '10',
      '--max-output-tokens',
      '24576',
    ]);
    expect(freshLive.exitCode).toBe(7);
    expect(existsSync(freshLedger)).toBe(false);

    // Resumed live run validates an existing open lease (including maxOutputTokens) without closing or creating leases
    const existingLedger = join(tmp, 'resume-halt-open.sqlite');
    const initial = openKnowingDoingLease({
      ledgerPath: existingLedger,
      runId: 'kd-res-1',
      leaseUsd: 10,
      resume: false,
      maxOutputTokens: 24576,
    });
    const resLive = await runKnowingDoingCli([
      'run',
      '--resume',
      '--budget-ledger',
      existingLedger,
      '--run-id',
      'kd-res-1',
      '--cap',
      '10',
      '--max-output-tokens',
      '24576',
    ]);
    expect(resLive.exitCode).toBe(7);
    // Mismatched --max-output-tokens on resume fails closed with exit 2
    const mismatchTok = await runKnowingDoingCli([
      'run',
      '--resume',
      '--budget-ledger',
      existingLedger,
      '--run-id',
      'kd-res-1',
      '--cap',
      '10',
      '--max-output-tokens',
      '16384',
    ]);
    expect(mismatchTok.exitCode).toBe(2);
    expect(mismatchTok.stderr).toContain('HE-KD-LEDGER-001');
    // Closing the operator lease permanently prevents reopening
    initial.close();
    const closedRes = await runKnowingDoingCli([
      'run',
      '--resume',
      '--budget-ledger',
      existingLedger,
      '--run-id',
      'kd-res-1',
      '--cap',
      '10',
      '--max-output-tokens',
      '24576',
    ]);
    expect(closedRes.exitCode).toBe(2);

    // Unknown --cases token and invalid --max-output-tokens fail closed with exit 2
    const badCase = await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--cases', 'dev-case-01-knowing-doing-rollout,typo-case']);
    expect(badCase.exitCode).toBe(2);
    expect(badCase.stderr).toContain('HE-KD-MANIFEST-001');

    const badTokens = await runKnowingDoingCli(['run', '--dry-run', '--max-output-tokens', 'not-a-number']);
    expect(badTokens.exitCode).toBe(2);
    expect(badTokens.stderr).toContain('HE-KD-CLI-001');

    // Empty --models=, --harnesses=, --out=, invalid --mode, and non-positive live --cap all fail closed with exit 2
    expect((await runKnowingDoingCli(['run', '--dry-run', '--models='])).exitCode).toBe(2);
    expect((await runKnowingDoingCli(['run', '--dry-run', '--harnesses='])).exitCode).toBe(2);
    expect((await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--out='])).exitCode).toBe(2);
    // Missing value before safety flag must fail closed instead of consuming --require-existing-ledger
    const swallowedFlag = await runKnowingDoingCli([
      'run',
      '--out',
      '--require-existing-ledger',
      '--budget-ledger',
      freshLedger,
      '--run-id',
      'kd-1',
      '--cap',
      '25',
    ]);
    expect(swallowedFlag.exitCode).toBe(2);
    expect(swallowedFlag.stderr).toContain('HE-KD-CLI-001');
    expect((await runKnowingDoingCli(['run', '--dry-run', '--mode', 'bogus'])).exitCode).toBe(2);
    expect(
      (await runKnowingDoingCli(['run', '--budget-ledger', freshLedger, '--run-id', 'kd-cap0', '--cap', '0'])).exitCode,
    ).toBe(2);
  });

  test('CLI supports --cases-dir / --suite-dir for local runtime suite directories without repo mutation', async () => {
    const extDir = mkdtempSync(join(tmp, 'kd-ext-suite-'));
    cpSync(DEFAULT_DEV_SPLIT_DIR, extDir, { recursive: true });
    const manifestPath = join(extDir, 'MANIFEST.json');
    const orig = JSON.parse(readFileSync(manifestPath, 'utf8')) as DevManifest;
    const kept = orig.cases.slice(0, 2);
    const keptFiles: Record<string, string> = {};
    for (const id of kept) {
      keptFiles[`${id}/world.json`] = orig.files[`${id}/world.json`]!;
      keptFiles[`${id}/rubric.json`] = orig.files[`${id}/rubric.json`]!;
    }
    const customTree = computeManifestTreeSha256(keptFiles);
    writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          ...orig,
          split: 'sealed',
          cases: kept,
          files: keptFiles,
          tree_sha256: customTree,
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const listed = await runKnowingDoingCli(['list', '--cases-dir', extDir, '--json']);
    expect(listed.exitCode).toBe(0);
    const listJson = JSON.parse(listed.stdout) as { split: string; case_count: number; tree_sha256: string };
    expect(listJson.split).toBe('sealed');
    expect(listJson.case_count).toBe(2);
    expect(listJson.tree_sha256).toBe(customTree);

    const inspected = await runKnowingDoingCli(['inspect', kept[0]!, '--suite-dir', extDir, '--json']);
    expect(inspected.exitCode).toBe(0);
    expect(JSON.parse(inspected.stdout).world.id).toBe(kept[0]);

    const mocked = await runKnowingDoingCli(['run', '--mock', '--cap', '0', '--cases-dir', extDir, '--json']);
    expect(mocked.exitCode).toBe(0);
    const mockJson = JSON.parse(mocked.stdout) as { cases_run: number; verified_passed: number; tree_sha256: string };
    expect(mockJson.cases_run).toBe(2);
    expect(mockJson.verified_passed).toBe(2);
    expect(mockJson.tree_sha256).toBe(customTree);

    // Conflicting --cases-dir and --suite-dir or empty path fail closed
    const conflict = await runKnowingDoingCli(['list', '--cases-dir', extDir, '--suite-dir', DEFAULT_DEV_SPLIT_DIR]);
    expect(conflict.exitCode).toBe(2);
    expect(conflict.stderr).toContain('HE-KD-CLI-001');

    const missingDir = await runKnowingDoingCli(['list', '--cases-dir', join(tmp, 'does-not-exist')]);
    expect(missingDir.exitCode).toBe(2);
    expect(missingDir.stderr).toContain('HE-KD-MANIFEST-001');

    // Malformed custom manifest (empty split or duplicate caseId) fails closed with HE-KD-MANIFEST-001
    const badMetaDir = mkdtempSync(join(tmp, 'kd-bad-meta-'));
    cpSync(extDir, badMetaDir, { recursive: true });
    writeFileSync(
      join(badMetaDir, 'MANIFEST.json'),
      JSON.stringify({ ...orig, split: '  ', cases: kept, files: keptFiles, tree_sha256: customTree }, null, 2) + '\n',
      'utf8',
    );
    const badMetaRes = await runKnowingDoingCli(['list', '--cases-dir', badMetaDir]);
    expect(badMetaRes.exitCode).toBe(2);
    expect(badMetaRes.stderr).toContain('HE-KD-MANIFEST-001');

    const dupCaseDir = mkdtempSync(join(tmp, 'kd-dup-case-'));
    cpSync(extDir, dupCaseDir, { recursive: true });
    writeFileSync(
      join(dupCaseDir, 'MANIFEST.json'),
      JSON.stringify({ ...orig, split: 'sealed', cases: [kept[0]!, kept[0]!], files: keptFiles, tree_sha256: customTree }, null, 2) + '\n',
      'utf8',
    );
    const dupCaseRes = await runKnowingDoingCli(['list', '--cases-dir', dupCaseDir]);
    expect(dupCaseRes.exitCode).toBe(2);
    expect(dupCaseRes.stderr).toContain('HE-KD-MANIFEST-001');
  });
});
