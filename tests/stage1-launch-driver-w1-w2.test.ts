/**
 * Deterministic $0.00 offline tests for W1 (sequential multi-cell launch driver,
 * upfront --prep-infra-usd debit, atomic SQLite reservations, single-use CELL-1
 * calibration latch, fail-closed locks, 4 atomic milestone receipts) and W2
 * (identical read-only pure-JS dependency mounts strictly outside /workspace).
 *
 * Zero external API calls; all loopback HTTP checks bind strictly to 127.0.0.1.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STAGE0_PAID_CALLS_LOCKED,
  Stage0BudgetExceededError,
  Stage0IntegrityError,
  Stage0PaidCallsLockedError,
  Stage0StoppedError,
  installOfflineFetchGuard,
} from '../scripts/stage0-cost-guard/index.ts';
import {
  PINNED_FULL_GSTACK_COMMIT_SHA,
  PINNED_FULL_GSTACK_MANIFEST_SHA256,
  STAGE1_CELL1_ALL_IN_SUBLIMIT_USD,
  STAGE1_DEFAULT_PREP_INFRA_USD,
  STAGE1_FULL_ALL_IN_CEILING_USD,
  STAGE1_PAID_CALLS_LOCKED,
  Stage1LaunchLedger,
  W2_DEFAULT_CONTAINER_MOUNT_PATH,
  W2DepsMountError,
  assertW2ArmMountSymmetry,
  buildArmW2MountSpec,
  computeFullMountManifest,
  materializeFullGstackMount,
  materializeW2DepsMount,
  parseLaunchDriverCliArgs,
  parsePrepInfraUsd,
  runSequentialStage1Plan,
  scanDirectoryForNativeBinaries,
  type Stage1CellId,
} from '../scripts/stage1-harness-prep/index.ts';

let restoreFetch: (() => void) | null = null;
const scratchDirs: string[] = [];

const SAMPLE_HEAD_SHA = 'b54aaab3ddaf25a236bae15929f880e9b3d76b21';
const SAMPLE_GYM_SHA = '936d8e2bf936f87a1abe1c950b743d2834cd88c7ca18a45808d079cec319e2d4';
const SAMPLE_PREREG_SHA = 'e838df19570809fd04e5e657b126cff426668cbc485e09a22cda016b57ade873';

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(d);
  return d;
}

function makeFakeOrRealW2SourceNm(): string {
  const realSrc = process.env.W2_DEPS_SOURCE_NODE_MODULES || '';
  if (realSrc && existsSync(join(realSrc, 'js-yaml', 'package.json'))) {
    return realSrc;
  }
  const srcRoot = makeTempDir('w2-ci-src-');
  const nm = join(srcRoot, 'node_modules');
  const pkgs: Record<string, { version: string; body: string }> = {
    'js-yaml': { version: '4.3.2', body: 'module.exports = { load: (s) => s };\n' },
    argparse: { version: '2.0.1', body: 'module.exports = { ArgumentParser: class {} };\n' },
    'detect-libc': { version: '2.0.4', body: 'module.exports = { familySync: () => "glibc" };\n' },
    marked: { version: '18.0.6', body: 'export const marked = (s) => s;\n' },
  };
  for (const [name, info] of Object.entries(pkgs)) {
    const dir = join(nm, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: info.version, main: 'index.js' }, null, 2));
    writeFileSync(join(dir, 'index.js'), info.body);
  }
  return nm;
}

function makeReadOnlyGstackMount(): { dir: string; manifestSha256: string } {
  const realRepo = process.env.GSTACK_PINNED_DIR || '';
  if (realRepo && existsSync(join(realRepo, '.git'))) {
    const dest = join(makeTempDir('w1-real-gstack-'), 'gstack-v1.113.1.0');
    const receipt = materializeFullGstackMount({
      gstackRepoDir: realRepo,
      destDir: dest,
      commitSha: PINNED_FULL_GSTACK_COMMIT_SHA,
      makeReadOnly: true,
    });
    return { dir: dest, manifestSha256: receipt.manifest_sha256 };
  }
  const dest = join(makeTempDir('w1-synth-gstack-'), 'gstack-v1.113.1.0');
  mkdirSync(join(dest, 'bin'), { recursive: true });
  mkdirSync(join(dest, 'review'), { recursive: true });
  writeFileSync(join(dest, 'review', 'SKILL.md'), '# Review Skill\n');
  writeFileSync(join(dest, 'bin', 'gstack-review-log'), '#!/usr/bin/env bash\necho ok\n');
  execFileSync('chmod', ['-R', 'a-w', dest]);
  const m = computeFullMountManifest(dest);
  return { dir: dest, manifestSha256: m.manifest_sha256 };
}

async function startCountingLoopbackServer(): Promise<{
  port: number;
  getHitCount: () => number;
  resetHits: () => void;
  close: () => Promise<void>;
}> {
  let hits = 0;
  const server = createHttpServer((req, res) => {
    hits += 1;
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, hit: hits, settled_usd: 0.02 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  return {
    port,
    getHitCount: () => hits,
    resetHits: () => { hits = 0; },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function makeAnthropicBody(maxTokens = 32_768): string {
  return JSON.stringify({
    model: 'claude-opus-5-5',
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: 'Verify defect.' }],
  });
}

function makeOpenAiBody(maxOutputTokens = 32_768, store: boolean | undefined = false): string {
  const obj: Record<string, unknown> = {
    model: 'gpt-6.3-astra',
    max_output_tokens: maxOutputTokens,
    reasoning: { effort: 'high' },
    input: 'Verify defect.',
  };
  if (store !== undefined) obj.store = store;
  return JSON.stringify(obj);
}

beforeAll(() => {
  restoreFetch = installOfflineFetchGuard();
});

afterAll(() => {
  restoreFetch?.();
  for (const d of scratchDirs) {
    try { execFileSync('chmod', ['-R', 'u+w', d]); } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

describe('(a) Upfront --prep-infra-usd debit inside $180 Cell-1 sublimit & $1,050 ceiling + fail-closed validation', () => {
  test('parses default 1.44 & custom overrides, debits BOTH $180 & $1,050 upfront, and fails closed on invalid/negative/NaN/>=cap/carryover/separate-VM', () => {
    expect(STAGE1_PAID_CALLS_LOCKED).toBe(true);
    expect(STAGE0_PAID_CALLS_LOCKED).toBe(true);
    expect(parsePrepInfraUsd(undefined)).toBe(STAGE1_DEFAULT_PREP_INFRA_USD);
    expect(parsePrepInfraUsd('2.75')).toBe(2.75);
    expect(parseLaunchDriverCliArgs(['--prep-infra-usd', '3.50']).prepInfraUsd).toBe(3.5);
    expect(parseLaunchDriverCliArgs(['--prep-infra-usd=1.44', '--dry-run-loopback']).prepInfraUsd).toBe(1.44);

    // Fail closed on negative, NaN, Infinity, malformed, >= $180 sublimit, >= $1,050 ceiling
    for (const bad of [-0.01, -5, Number.NaN, Number.POSITIVE_INFINITY, 'NaN', 'abc', '1.44abc', '', '180', '180.00', '1050', '9999']) {
      expect(() => parsePrepInfraUsd(bad)).toThrow(/HE-STAGE1-PREP-DEBIT-INVALID/);
    }

    const w2Receipt = materializeW2DepsMount({
      sourceNodeModulesDir: makeFakeOrRealW2SourceNm(),
      destDir: join(makeTempDir('w2-a-'), 'deps'),
      makeReadOnly: true,
    });
    const runDir = makeTempDir('w1-prep-a-');
    const ledger = Stage1LaunchLedger.open({
      runDir,
      runId: 'test-prep-debit',
      headSha: SAMPLE_HEAD_SHA,
      gymV13ManifestSha256: SAMPLE_GYM_SHA,
      preregV20ManifestSha256: SAMPLE_PREREG_SHA,
      gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
      w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
      prepInfraUsd: 2.25,
      execVmReserveUsd: 3.0,
      restartReserveUsd: 4.5,
      offlineLoopbackDryRun: true,
    });

    const st = ledger.status();
    expect(st.prep_infra_usd).toBe(2.25);
    expect(st.net_cell1_exec_cap_usd).toBe(177.75);
    expect(st.net_full_exec_cap_usd).toBe(1047.75);
    expect(st.stage0_carryover_usd).toBe(0);
    expect(st.cumulative_spend_usd).toBe(2.25);
    expect(st.total_committed_usd).toBe(9.75); // 2.25 prep + 3.00 vm res + 4.50 restart res
    expect(st.remaining_cell1_sublimit_usd).toBe(170.25);
    expect(st.remaining_full_ceiling_usd).toBe(1040.25);
    expect(st.paid_calls_locked).toBe(true);
    ledger.close();

    // Reject non-zero Stage-0 carryover and separate VM allowance
    expect(() =>
      Stage1LaunchLedger.open({
        runDir: makeTempDir('w1-carry-'),
        runId: 'bad-carry',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        stage0CarryoverUsd: 7.56,
      }),
    ).toThrow(/HE-STAGE1-CARRYOVER-FORBIDDEN/);

    expect(() =>
      Stage1LaunchLedger.open({
        runDir: makeTempDir('w1-sepvm-'),
        runId: 'bad-sepvm',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        separateVmAllowanceUsd: 10,
      }),
    ).toThrow(/HE-STAGE1-SEPARATE-VM-FORBIDDEN/);
  });
});

describe('(b) Fail-closed atomic SQLite reservations with 0 upstream hits on every breach + restart survival', () => {
  test('refuses locked run, over-cap, retry breach, unpriced model, missing store:false, and unresolved post-restart reservation with 0 upstream hits', async () => {
    const loopback = await startCountingLoopbackServer();
    const endpoint = `http://127.0.0.1:${loopback.port}/v1/messages`;
    const w2Receipt = materializeW2DepsMount({
      sourceNodeModulesDir: makeFakeOrRealW2SourceNm(),
      destDir: join(makeTempDir('w2-b-'), 'deps'),
      makeReadOnly: true,
    });

    try {
      // 1. Live mode while STAGE1_PAID_CALLS_LOCKED=true refuses with 0 upstream hits
      const liveLedger = Stage1LaunchLedger.open({
        runDir: makeTempDir('w1-live-locked-'),
        runId: 'live-locked',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        offlineLoopbackDryRun: false,
      });
      expect(() => liveLedger.unlockForExecution()).toThrow(Stage0PaidCallsLockedError);
      await expect(
        liveLedger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-01', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicBody() },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(Stage0PaidCallsLockedError);
      expect(loopback.getHitCount()).toBe(0);
      liveLedger.close();

      // 2. Tight Cell-1 budget ($171.50 prep + $3.00 VM + $4.50 restart = $179.00; only $1.00 headroom left!)
      const runDir = makeTempDir('w1-tight-cap-');
      const ledger = Stage1LaunchLedger.open({
        runDir,
        runId: 'tight-cap-test',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        prepInfraUsd: 171.5,
        execVmReserveUsd: 3.0,
        restartReserveUsd: 4.5,
        maxRetriesPerCase: 1,
        offlineLoopbackDryRun: true,
      });
      // Still locked before unlockForExecution -> 0 hits!
      await expect(
        ledger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-01', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicBody() },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(/HE-STAGE1-LOCKED-001/);
      expect(loopback.getHitCount()).toBe(0);

      ledger.unlockForExecution({ allowLoopbackDryRun: true });

      // Unpriced model refused -> 0 hits
      await expect(
        ledger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-01', modelId: 'anthropic:unpriced-fake-9', requestBodyJson: makeAnthropicBody() },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(/HE-STAGE0-UNKNOWN-PRICE/);
      expect(loopback.getHitCount()).toBe(0);

      // Retry limit breach (attemptIndex=2 > maxRetriesPerCase=1) -> 0 hits
      await expect(
        ledger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-01', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicBody(), attemptIndex: 2 },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(/HE-STAGE1-RETRY-LIMIT/);
      expect(loopback.getHitCount()).toBe(0);

      // Reserve ONE in-flight Opus call (~$0.68) and simulate crash/restart WITHOUT settling it!
      const inFlight = ledger.reserveApiCall({
        cellId: 'CELL-1',
        caseId: 'BLIND-01',
        modelId: 'anthropic:claude-opus-5-5',
        requestBodyJson: makeAnthropicBody(32_768),
      });
      expect(inFlight.reserved_usd).toBeGreaterThan(0.6);
      expect(inFlight.reserved_usd).toBeLessThan(1.0);
      ledger.close();

      // Reopening with lower prep_infra_usd MUST fail closed (HE-STAGE1-CONFIG-DRIFT)
      expect(() =>
        Stage1LaunchLedger.open({
          runDir,
          runId: 'tight-cap-test',
          resume: true,
          headSha: SAMPLE_HEAD_SHA,
          gymV13ManifestSha256: SAMPLE_GYM_SHA,
          preregV20ManifestSha256: SAMPLE_PREREG_SHA,
          gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
          w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
          prepInfraUsd: 1.44,
          offlineLoopbackDryRun: true,
        }),
      ).toThrow(/HE-STAGE1-CONFIG-DRIFT/);

      // Reopen honestly with resume: true — unresolved in-flight reservation STILL counts against $180!
      const resumed = Stage1LaunchLedger.open({
        runDir,
        runId: 'tight-cap-test',
        resume: true,
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        prepInfraUsd: 171.5,
        execVmReserveUsd: 3.0,
        restartReserveUsd: 4.5,
        offlineLoopbackDryRun: true,
      });
      expect(resumed.status().reserved_in_flight_usd).toBeCloseTo(inFlight.reserved_usd, 6);
      resumed.unlockForExecution({ allowLoopbackDryRun: true });

      // Second ~$0.68 call now pushes total_committed over $180.00 -> REFUSED with 0 upstream hits!
      await expect(
        resumed.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-02', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicBody(32_768) },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(/HE-STAGE1-CELL1-SUBLIMIT/);
      expect(loopback.getHitCount()).toBe(0);
      resumed.close();
    } finally {
      await loopback.close();
    }
  });
});

describe('(c), (d), (f) Single-use CELL-1 calibration latch (11/14 STOP_SATURATED vs 10/14 CLEARED_FOR_CELLS_2_TO_4) & 4 atomic milestones', () => {
  test('(c) 11/14 strict solves persists STOP_SATURATED, blocks Cells 2-4 with 0 upstream hits, and restores paid_calls_locked=true', async () => {
    const loopback = await startCountingLoopbackServer();
    const endpoint = `http://127.0.0.1:${loopback.port}/v1/messages`;
    const w2Receipt = materializeW2DepsMount({
      sourceNodeModulesDir: makeFakeOrRealW2SourceNm(),
      destDir: join(makeTempDir('w2-c-'), 'deps'),
      makeReadOnly: true,
    });
    const gstack = makeReadOnlyGstackMount();
    const runDir = makeTempDir('w1-sat-run-');

    try {
      const ledger = Stage1LaunchLedger.open({
        runDir,
        runId: 'sat-11-of-14',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: gstack.manifestSha256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        prepInfraUsd: 1.44,
        offlineLoopbackDryRun: true,
      });

      let defectIdx = 0;
      const result = await runSequentialStage1Plan({
        ledger,
        w2HostMountDir: w2Receipt.mount_dir,
        w2ExpectedManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        gstackHostMountDir: gstack.dir,
        gstackExpectedManifestSha256: gstack.manifestSha256,
        allowLoopbackDryRun: true,
        executeSession: async ({ cell, caseId, kind }) => {
          const body = kind === 'preflight' ? makeAnthropicBody(64) : makeAnthropicBody(32_768);
          const call = await ledger.dispatchGuardedHttpCall({
            reservation: { cellId: cell.cell_id, caseId, isPreflight: kind === 'preflight', modelId: cell.model_id, requestBodyJson: body, maxOutputTokens: kind === 'preflight' ? 64 : 32_768 },
            endpointUrl: endpoint,
            parseActualUsd: () => 0.02,
          });
          if (kind === 'blind_defect') {
            defectIdx += 1;
            const strictPass = defectIdx <= 11; // 11/14 -> STOP_SATURATED!
            return { exitCode: 0, strictCompletion: strictPass, functionalCorrectness: strictPass, settledApiUsd: call.actualUsd };
          }
          if (kind === 'clean_control') {
            return { exitCode: 0, strictCompletion: true, functionalCorrectness: true, cleanControlPassed: true, settledApiUsd: call.actualUsd };
          }
          return { exitCode: 0, strictCompletion: true, functionalCorrectness: true, settledApiUsd: call.actualUsd };
        },
      });

      expect(result.executed_cells).toEqual(['CELL-1']);
      expect(result.cell1_verdict.strict_completion_passed).toBe(11);
      expect(result.cell1_verdict.calibration_latch).toBe('STOP_SATURATED');
      expect(result.paid_lock_restored_in_finally).toBe(true);
      expect(result.final_status.paid_calls_locked).toBe(true);
      expect(result.final_status.cell_statuses['CELL-2']).toBe('BLOCKED_SATURATED');
      expect(result.final_status.cell_statuses['CELL-3']).toBe('BLOCKED_SATURATED');
      expect(result.final_status.cell_statuses['CELL-4']).toBe('BLOCKED_SATURATED');
      expect(loopback.getHitCount()).toBe(19); // exactly 1 preflight + 14 blind + 4 control in CELL-1

      // Attempting to unlock or run Cells 2..4 after STOP_SATURATED MUST fail closed with 0 additional hits!
      loopback.resetHits();
      expect(() => ledger.unlockForExecution({ allowLoopbackDryRun: true })).toThrow(/HE-STAGE1-SATURATED-BLOCKED/);
      for (const blockedCell of ['CELL-2', 'CELL-3', 'CELL-4'] as Stage1CellId[]) {
        await expect(
          ledger.dispatchGuardedHttpCall({
            reservation: { cellId: blockedCell, caseId: 'BLIND-01', modelId: blockedCell === 'CELL-2' ? 'anthropic:claude-opus-5-5' : 'openai:gpt-6.3-astra', requestBodyJson: blockedCell === 'CELL-2' ? makeAnthropicBody() : makeOpenAiBody() },
            endpointUrl: endpoint,
            parseActualUsd: () => 0.02,
          }),
        ).rejects.toThrow();
      }
      expect(loopback.getHitCount()).toBe(0);
      ledger.close();
    } finally {
      await loopback.close();
    }
  });

  test('(d) + (f) 10/14 strict solves sets CLEARED_FOR_CELLS_2_TO_4, runs Cells 2-4 sequentially without duplicating CELL-1, enforces store:false, restores lock, and writes all 4 milestones + milestones.jsonl', async () => {
    const loopback = await startCountingLoopbackServer();
    const endpoint = `http://127.0.0.1:${loopback.port}/v1/proxy`;
    const w2Receipt = materializeW2DepsMount({
      sourceNodeModulesDir: makeFakeOrRealW2SourceNm(),
      destDir: join(makeTempDir('w2-d-'), 'deps'),
      makeReadOnly: true,
    });
    const gstack = makeReadOnlyGstackMount();
    const runDir = makeTempDir('w1-clear-run-');

    try {
      const ledger = Stage1LaunchLedger.open({
        runDir,
        runId: 'cleared-10-of-14',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: gstack.manifestSha256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        prepInfraUsd: 1.44,
        offlineLoopbackDryRun: true,
      });

      const observedCooldowns: Array<{ cellId: Stage1CellId; seconds: number }> = [];
      let c1Defects = 0;

      const result = await runSequentialStage1Plan({
        ledger,
        w2HostMountDir: w2Receipt.mount_dir,
        w2ExpectedManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        gstackHostMountDir: gstack.dir,
        gstackExpectedManifestSha256: gstack.manifestSha256,
        allowLoopbackDryRun: true,
        sleepCooldownFn: (seconds, cellId) => {
          observedCooldowns.push({ cellId, seconds });
        },
        executeSession: async ({ cell, caseId, kind, w2MountSpec, gstackMountDir }) => {
          // Verify arm mount invariants on every session!
          expect(w2MountSpec.read_only).toBe(true);
          expect(w2MountSpec.outside_workspace_verified).toBe(true);
          expect(cell.requires_gstack_mount ? gstackMountDir !== null : gstackMountDir === null).toBe(true);

          // In CELL-3 preflight, also prove OpenAI store:true is refused fail-closed with 0 hits before valid store:false!
          if (cell.cell_id === 'CELL-3' && kind === 'preflight') {
            const hitsBefore = loopback.getHitCount();
            await expect(
              ledger.dispatchGuardedHttpCall({
                reservation: { cellId: 'CELL-3', caseId, isPreflight: true, modelId: 'openai:gpt-6.3-astra', requestBodyJson: makeOpenAiBody(64, true), maxOutputTokens: 64 },
                endpointUrl: endpoint,
                parseActualUsd: () => 0.02,
              }),
            ).rejects.toThrow(/HE-STAGE0-REQ-INVALID/);
            expect(loopback.getHitCount()).toBe(hitsBefore);
          }

          const body =
            cell.provider === 'openai'
              ? makeOpenAiBody(kind === 'preflight' ? 64 : 32_768, false)
              : makeAnthropicBody(kind === 'preflight' ? 64 : 32_768);

          const call = await ledger.dispatchGuardedHttpCall({
            reservation: {
              cellId: cell.cell_id,
              caseId,
              isPreflight: kind === 'preflight',
              modelId: cell.model_id,
              requestBodyJson: body,
              maxOutputTokens: kind === 'preflight' ? 64 : 32_768,
            },
            endpointUrl: endpoint,
            parseActualUsd: () => 0.02,
          });

          if (cell.cell_id === 'CELL-1' && kind === 'blind_defect') {
            c1Defects += 1;
            const strictPass = c1Defects <= 10; // 10/14 -> CLEARED_FOR_CELLS_2_TO_4!
            return { exitCode: 0, strictCompletion: strictPass, functionalCorrectness: strictPass || c1Defects === 11, settledApiUsd: call.actualUsd };
          }
          return { exitCode: 0, strictCompletion: true, functionalCorrectness: true, cleanControlPassed: true, settledApiUsd: call.actualUsd };
        },
      });

      // Exact sequential execution across all 4 cells (76 sessions total = 4 x 19), exact cooldowns (310s & 1860s)
      expect(result.executed_cells).toEqual(['CELL-1', 'CELL-2', 'CELL-3', 'CELL-4']);
      expect(observedCooldowns).toEqual([
        { cellId: 'CELL-2', seconds: 310 },
        { cellId: 'CELL-4', seconds: 1860 },
      ]);
      expect(result.cell1_verdict.strict_completion_passed).toBe(10);
      expect(result.cell1_verdict.functional_correctness_passed).toBe(11);
      expect(result.cell1_verdict.clean_controls_passed).toBe(4);
      expect(result.cell1_verdict.calibration_latch).toBe('CLEARED_FOR_CELLS_2_TO_4');
      expect(result.paid_lock_restored_in_finally).toBe(true);
      expect(result.final_status.paid_calls_locked).toBe(true);
      expect(loopback.getHitCount()).toBe(76);

      // Duplicate CELL-1 attempt MUST fail closed with 0 upstream hits!
      loopback.resetHits();
      ledger.unlockForExecution({ allowLoopbackDryRun: true });
      expect(() => ledger.beginCell('CELL-1')).toThrow(/HE-STAGE1-CELL1-DUPLICATE/);
      await expect(
        ledger.dispatchGuardedHttpCall({
          reservation: { cellId: 'CELL-1', caseId: 'BLIND-01', modelId: 'anthropic:claude-opus-5-5', requestBodyJson: makeAnthropicBody() },
          endpointUrl: endpoint,
          parseActualUsd: () => 0.02,
        }),
      ).rejects.toThrow(/HE-STAGE1-CELL1-DUPLICATE/);
      expect(loopback.getHitCount()).toBe(0);

      // Verify all 4 atomic milestone receipt files + milestones.jsonl schema
      const m1 = JSON.parse(readFileSync(join(runDir, 'milestone-1-launch-identity.json'), 'utf8'));
      const m2 = JSON.parse(readFileSync(join(runDir, 'milestone-2-first-reservation.json'), 'utf8'));
      const m3 = JSON.parse(readFileSync(join(runDir, 'milestone-3-first-completed-session.json'), 'utf8'));
      const m4 = JSON.parse(readFileSync(join(runDir, 'milestone-4-cell1-verdict.json'), 'utf8'));
      const logLines = readFileSync(join(runDir, 'milestones.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

      expect(m1.run_id).toBe('cleared-10-of-14');
      expect(m1.head_sha).toBe(SAMPLE_HEAD_SHA);
      expect(m1.gym_v1_3_manifest_sha256).toBe(SAMPLE_GYM_SHA);
      expect(m1.prereg_v2_0_manifest_sha256).toBe(SAMPLE_PREREG_SHA);
      expect(m1.gstack_mount_manifest_sha256).toBe(gstack.manifestSha256);
      expect(m1.prep_infra_usd).toBe(1.44);
      expect(m1.net_cell1_exec_cap_usd).toBe(178.56);
      expect(m1.net_full_exec_cap_usd).toBe(1048.56);
      expect(m1.w2_deps_mount_manifest_sha256).toBe(w2Receipt.w2_deps_manifest_sha256);
      expect(m1.stage1_paid_calls_locked).toBe(true);

      expect(m2.reservation_id).toMatch(/^res-/);
      expect(m2.cell_id).toBe('CELL-1');
      expect(m2.case_id).toBe('CELL-1-PREFLIGHT');
      expect(m2.reserved_usd).toBeGreaterThan(0);
      expect(m2.remaining_cell1_sublimit_usd).toBeLessThan(STAGE1_CELL1_ALL_IN_SUBLIMIT_USD);
      expect(m2.remaining_full_ceiling_usd).toBeLessThan(STAGE1_FULL_ALL_IN_CEILING_USD);

      expect(m3.cell_id).toBe('CELL-1');
      expect(m3.case_id).toBe('CELL-1-PREFLIGHT');
      expect(m3.exit_code).toBe(0);
      expect(m3.settled_api_usd).toBe(0.02);
      expect(m3.cumulative_spend_usd).toBe(1.46); // 1.44 prep + 0.02 first session

      expect(m4.strict_completion_passed).toBe(10);
      expect(m4.functional_correctness_passed).toBe(11);
      expect(m4.clean_controls_passed).toBe(4);
      expect(m4.calibration_latch).toBe('CLEARED_FOR_CELLS_2_TO_4');
      expect(m4.cumulative_spend_usd).toBeCloseTo(1.82, 4); // 1.44 prep + 19 * 0.02
      expect(logLines).toHaveLength(4);
      expect(logLines.map((x: any) => x.milestone)).toEqual([
        'milestone-1-launch-identity',
        'milestone-2-first-reservation',
        'milestone-3-first-completed-session',
        'milestone-4-cell1-verdict',
      ]);

      // Verify abort/error path ALSO restores paid_calls_locked = true in finally!
      const abortRunDir = makeTempDir('w1-abort-run-');
      const abortLedger = Stage1LaunchLedger.open({
        runDir: abortRunDir,
        runId: 'abort-finally-test',
        headSha: SAMPLE_HEAD_SHA,
        gymV13ManifestSha256: SAMPLE_GYM_SHA,
        preregV20ManifestSha256: SAMPLE_PREREG_SHA,
        gstackMountManifestSha256: gstack.manifestSha256,
        w2DepsMountManifestSha256: w2Receipt.w2_deps_manifest_sha256,
        prepInfraUsd: 1.44,
        offlineLoopbackDryRun: true,
      });
      await expect(
        runSequentialStage1Plan({
          ledger: abortLedger,
          w2HostMountDir: w2Receipt.mount_dir,
          w2ExpectedManifestSha256: w2Receipt.w2_deps_manifest_sha256,
          gstackHostMountDir: gstack.dir,
          gstackExpectedManifestSha256: gstack.manifestSha256,
          allowLoopbackDryRun: true,
          executeSession: async () => {
            throw new Error('simulated mid-run crash');
          },
        }),
      ).rejects.toThrow(/simulated mid-run crash/);
      expect(abortLedger.status().paid_calls_locked).toBe(true);
      abortLedger.close();
      ledger.close();
    } finally {
      await loopback.close();
    }
  });
});

describe('(e) W2 identical read-only pure-JS dependency mounts across Minimal & Treatment arms strictly outside /workspace', () => {
  test('proves byte-identical arm mount specs, 0 native binaries, kernel EACCES write refusal, and fail-closed on inside-/workspace or native binary injection', () => {
    const srcNm = makeFakeOrRealW2SourceNm();
    const mountDir = join(makeTempDir('w2-ro-mount-'), 'gym-v1_3-deps');
    const receipt = materializeW2DepsMount({
      sourceNodeModulesDir: srcNm,
      destDir: mountDir,
      containerMountPath: W2_DEFAULT_CONTAINER_MOUNT_PATH,
      makeReadOnly: true,
    });

    expect(receipt.native_binary_count).toBe(0);
    expect(receipt.read_only).toBe(true);
    expect(receipt.read_only_verified).toBe(true);
    expect(receipt.packages_verified['js-yaml']).toBe('4.3.2');
    expect(receipt.packages_verified['detect-libc']).toBe('2.0.4');
    expect(receipt.packages_verified['marked']).toBe('18.0.6');
    expect(receipt.w2_deps_manifest_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Live kernel EACCES/EROFS write refusal directly against materialized W2 mount
    let writeErrCode = '';
    try {
      const fd = openSync(join(mountDir, 'node_modules', 'tamper.js'), 'wx', 0o600);
      closeSync(fd);
    } catch (err: any) {
      writeErrCode = err?.code ?? '';
    }
    expect(['EACCES', 'EROFS', 'EPERM']).toContain(writeErrCode);

    // Build Minimal & Treatment W2 mount specs and assert byte-for-byte arm symmetry!
    const minimalSpec = buildArmW2MountSpec({
      arm: 'minimal_unaided',
      hostMountDir: mountDir,
      containerMountPath: W2_DEFAULT_CONTAINER_MOUNT_PATH,
      workspaceDir: '/workspace',
      expectedManifestSha256: receipt.w2_deps_manifest_sha256,
    });
    const treatmentSpec = buildArmW2MountSpec({
      arm: 'shipped_gstack',
      hostMountDir: mountDir,
      containerMountPath: W2_DEFAULT_CONTAINER_MOUNT_PATH,
      workspaceDir: '/workspace',
      expectedManifestSha256: receipt.w2_deps_manifest_sha256,
    });
    expect(JSON.stringify(minimalSpec)).toBe(JSON.stringify(treatmentSpec));
    expect(() => assertW2ArmMountSymmetry(minimalSpec, treatmentSpec)).not.toThrow();
    expect(minimalSpec.read_only).toBe(true);
    expect(minimalSpec.outside_workspace_verified).toBe(true);
    expect(minimalSpec.container_path).toBe('/opt/gym-v1_3-deps');
    expect(minimalSpec.node_path_env).toBe('/opt/gym-v1_3-deps/node_modules');

    // Negative 1: Fail closed if containerMountPath is inside /workspace
    expect(() =>
      buildArmW2MountSpec({
        arm: 'minimal_unaided',
        hostMountDir: mountDir,
        containerMountPath: '/workspace/node_modules',
        workspaceDir: '/workspace',
        expectedManifestSha256: receipt.w2_deps_manifest_sha256,
      }),
    ).toThrow(/HE-W2-INSIDE-WORKSPACE/);

    // Negative 2: Fail closed if native binary (.node or ELF magic) is injected into W2 mount
    const badNativeDir = makeTempDir('w2-native-inject-');
    writeFileSync(join(badNativeDir, 'addon.node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    const nativeHits = scanDirectoryForNativeBinaries(badNativeDir);
    expect(nativeHits.length).toBeGreaterThan(0);

    const poisonedSrc = makeTempDir('w2-poison-src-');
    execFileSync('cp', ['-r', srcNm, join(poisonedSrc, 'node_modules')]);
    writeFileSync(join(poisonedSrc, 'node_modules', 'marked', 'evil.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00]));
    expect(() =>
      materializeW2DepsMount({
        sourceNodeModulesDir: join(poisonedSrc, 'node_modules'),
        destDir: join(makeTempDir('w2-poison-out-'), 'deps'),
        makeReadOnly: true,
      }),
    ).toThrow(/HE-W2-NATIVE-BINARY-FORBIDDEN/);

    // Negative 3: Fail closed if W2 mount is writable or manifest hash mismatches
    const writableDest = join(makeTempDir('w2-writable-'), 'deps');
    const writableReceipt = materializeW2DepsMount({
      sourceNodeModulesDir: srcNm,
      destDir: writableDest,
      makeReadOnly: false,
    });
    expect(() =>
      buildArmW2MountSpec({
        arm: 'shipped_gstack',
        hostMountDir: writableDest,
        containerMountPath: W2_DEFAULT_CONTAINER_MOUNT_PATH,
        workspaceDir: '/workspace',
        expectedManifestSha256: writableReceipt.w2_deps_manifest_sha256,
      }),
    ).toThrow(/HE-W2-MOUNT-NOT-READONLY/);

    expect(() =>
      buildArmW2MountSpec({
        arm: 'shipped_gstack',
        hostMountDir: mountDir,
        containerMountPath: W2_DEFAULT_CONTAINER_MOUNT_PATH,
        workspaceDir: '/workspace',
        expectedManifestSha256: '0'.repeat(64),
      }),
    ).toThrow(/HE-W2-MANIFEST-MISMATCH/);
  });
});
