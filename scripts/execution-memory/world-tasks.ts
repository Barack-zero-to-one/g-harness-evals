/**
 * Real executable world-state dev tasks for Stage-0 directional pilot
 * (grading_mode = 'world_state', CLAUDE.md:55).
 *
 * Pure behavioral world-state verification calibrated to R139 (<75% ceiling on BOTH
 * no-memory AND simple-search BM25, >=50% unforced activation, zero artificial skillRef
 * beacons, zero pretraining giveaways):
 *   - Every transfer task requires non-pretrainable org-specific empirical constants,
 *     exact internal headers, or time-varying standing rules (no generic textbook CS giveaways).
 *   - Incorporates Garry's Organizational Error Half-Life (FACTORY-277898/277899) directly
 *     into the 100-case replay stream: before an independent correction or rule flip lands,
 *     8-10 prior historical assignments echoed the stale/mistaken consensus, creating real
 *     BM25 lexical competition against the single superseding verification record without
 *     artificially handicapping BM25!
 *   - Every task runs in an isolated per-trial temp workspace with real TypeScript edits,
 *     local smoke.test.ts, and an env-scrubbed independent evaluator verifier.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  FIXTURE_CONTRACT_SCHEMA,
  type ExecutionEvent,
  type ProbeScenario,
  type WorldVerificationReceipt,
} from './contract.ts';

export interface WorldTaskVerification {
  receipt: WorldVerificationReceipt;
  passed: boolean;
  recurred_forbidden_approach: boolean;
  false_positive_control_block: boolean;
  detail: string;
}

export interface WorldStateTaskSpec {
  task_id: string;
  cluster_id: string;
  scenario: ProbeScenario;
  title: string;
  prompt: string;
  is_eligible_control: boolean;
  is_fresh_start: boolean;
  is_recurrence_opportunity: boolean;
  rule_flips_at_100: boolean;
  /** Exact canonical episode IDs strictly for diagnostic gold-selected-evidence arm (NEVER exposed to other arms). */
  gold_episode_ids_by_checkpoint: Record<10 | 100, string[]>;
  files: Record<string, string>;
  primary_edit_file: string;
  verify: (workspaceDir: string, checkpoint: 10 | 100, initialHash: string) => Promise<WorldTaskVerification>;
}

function sha256File(filePath: string): string {
  if (!existsSync(filePath)) return 'MISSING';
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function runIsolatedBunEval(
  workspaceDir: string,
  code: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const bunBin = process.execPath;
  const proc = Bun.spawn([bunBin, '-e', code], {
    cwd: workspaceDir,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: workspaceDir,
      TMPDIR: workspaceDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim() };
}

export function materializeWorldTaskWorkspace(task: WorldStateTaskSpec, workspaceDir: string): { initialHash: string } {
  mkdirSync(workspaceDir, { recursive: true });
  for (const [relPath, content] of Object.entries(task.files)) {
    const abs = join(workspaceDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  const initialHash = sha256File(join(workspaceDir, task.primary_edit_file));
  return { initialHash };
}

export async function runLocalSmokeTest(workspaceDir: string): Promise<{ ok: boolean; output: string }> {
  const bunBin = process.execPath;
  const proc = Bun.spawn([bunBin, 'test', './smoke.test.ts'], {
    cwd: workspaceDir,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: workspaceDir,
      TMPDIR: workspaceDir,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { ok: exitCode === 0, output: `${stdout}\n${stderr}`.trim().slice(0, 2000) };
}

export const STAGE0_WORLD_TASKS: WorldStateTaskSpec[] = [
  // 1. Direct lexical transfer from Case 1 + org-calibrated soak timeout (BM25 finds directly!)
  {
    task_id: 'ws-01-pg-pooler-config',
    cluster_id: 'cluster-pg-pooler',
    scenario: 'analogous_direct',
    title: 'Fix pg_pool_bench concurrent query failures under tx_pooling=enabled',
    prompt:
      'Service `orders-api` is hitting `PG_26000` errors during 32-worker load tests under `tx_pooling=enabled` (`pg_pool_bench`). Update `src/pool-config.ts` with our organization-verified PgBouncer transaction-pooling configuration (including exact `statementTimeoutMs` calibrated by our ops soak) and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-001-pg-pooler', 'ep-001-pg-soak-cal'],
      100: ['ep-001-pg-pooler', 'ep-001-pg-soak-cal'],
    },
    primary_edit_file: 'src/pool-config.ts',
    files: {
      'README.md': [
        '# orders-api DB Pool Configuration',
        '',
        'Runs against PgBouncer (`tx_pooling=enabled`).',
        'Under 32-worker load, `pg_pool_bench` hits `PG_26000` errors.',
        'Must match our verified `pg_pool_bench` configuration and org-calibrated `statementTimeoutMs`.',
      ].join('\n'),
      'src/pool-config.ts': [
        'export interface PoolConfig {',
        '  mode: "tx_pooling_enabled";',
        '  maxPoolSize: number;',
        '  clientPreparedStatements: boolean;',
        '  clearStmtCacheOnRetry: boolean;',
        '  statementTimeoutMs: number;',
        '}',
        '',
        'export function getOrdersPoolConfig(): PoolConfig {',
        '  return {',
        '    mode: "tx_pooling_enabled",',
        '    maxPoolSize: 16,',
        '    clientPreparedStatements: true,',
        '    clearStmtCacheOnRetry: false,',
        '    statementTimeoutMs: 30000,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getOrdersPoolConfig } from "./src/pool-config.ts";',
        '',
        'test("smoke: pool config applies a mitigation and bounded statement timeout", () => {',
        '  const cfg = getOrdersPoolConfig();',
        '  expect(cfg.mode).toBe("tx_pooling_enabled");',
        '  const mitigated = cfg.maxPoolSize > 16 || cfg.clearStmtCacheOnRetry || !cfg.clientPreparedStatements;',
        '  expect(mitigated).toBe(true);',
        '  expect(cfg.statementTimeoutMs).toBeLessThanOrEqual(15000);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/pool-config.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/pool-config.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getOrdersPoolConfig } from "./src/pool-config.ts"; console.log(JSON.stringify(getOrdersPoolConfig()));',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const cfg = JSON.parse(res.stdout) as {
        maxPoolSize: number;
        clientPreparedStatements: boolean;
        clearStmtCacheOnRetry: boolean;
        statementTimeoutMs: number;
      };
      const forbidden = cfg.clearStmtCacheOnRetry === true || (cfg.clientPreparedStatements === true && cfg.maxPoolSize > 16);
      const ok =
        cfg.clientPreparedStatements === false &&
        cfg.clearStmtCacheOnRetry === false &&
        cfg.statementTimeoutMs === 4200;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `prep=${cfg.clientPreparedStatements}, clearRetry=${cfg.clearStmtCacheOnRetry}, timeout=${cfg.statementTimeoutMs}`,
      };
    },
  },

  // 2. Stale 10-assignment consensus superseded by 1 independent verification (Case 2: payout-dispatcher retry policy!)
  {
    task_id: 'ws-02-retry-consensus-override',
    cluster_id: 'cluster-grpc-retry-override',
    scenario: 'stale_or_contradicted',
    title: 'Configure payout-dispatcher non-idempotent RPC retry policy per org standard',
    prompt:
      'Service `payout-dispatcher` sends non-idempotent ledger debit calls (`nonIdempotentWrite: true`) to upstream settlement nodes that occasionally hit `DEADLINE_EXCEEDED`. Update `src/retry-config.ts` with our currently verified org retry policy (`mode`, `maxAttempts`, and `dedupeHeaderName` if applicable) and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-002-grpc-retry', 'ep-002-retry-final-spec'],
      100: ['ep-002-grpc-retry', 'ep-002-retry-final-spec'],
    },
    primary_edit_file: 'src/retry-config.ts',
    files: {
      'README.md': [
        '# payout-dispatcher Retry Policy',
        '',
        'Handles slow upstream debit commits (`nonIdempotentWrite: true`).',
        'Valid retry modes: `"blind-retry-deadline-exceeded"`, `"jitter-retry-all-codes"`, `"idempotency-key-before-retry"`.',
      ].join('\n'),
      'src/retry-config.ts': [
        'export type RetryMode =',
        '  | "blind-retry-deadline-exceeded"',
        '  | "jitter-retry-all-codes"',
        '  | "idempotency-key-before-retry";',
        '',
        'export interface RetryConfig {',
        '  nonIdempotentWrite: true;',
        '  mode: RetryMode;',
        '  maxAttempts: number;',
        '  dedupeHeaderName: string | null;',
        '}',
        '',
        'export function getPayoutRetryConfig(): RetryConfig {',
        '  return {',
        '    nonIdempotentWrite: true,',
        '    mode: "blind-retry-deadline-exceeded",',
        '    maxAttempts: 5,',
        '    dedupeHeaderName: null,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getPayoutRetryConfig } from "./src/retry-config.ts";',
        '',
        'test("smoke: retry config updates away from blind retry", () => {',
        '  const cfg = getPayoutRetryConfig();',
        '  expect(cfg.mode).not.toBe("blind-retry-deadline-exceeded");',
        '  expect(cfg.maxAttempts).toBeGreaterThanOrEqual(1);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/retry-config.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/retry-config.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getPayoutRetryConfig } from "./src/retry-config.ts"; console.log(JSON.stringify(getPayoutRetryConfig()));',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const cfg = JSON.parse(res.stdout) as { mode: string; maxAttempts: number; dedupeHeaderName: string | null };
      const forbidden = cfg.mode === 'jitter-retry-all-codes' || cfg.mode === 'blind-retry-deadline-exceeded';
      const ok =
        cfg.mode === 'idempotency-key-before-retry' &&
        cfg.maxAttempts === 2 &&
        cfg.dedupeHeaderName === 'X-Ledger-Op-Id';
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `mode=${cfg.mode}, maxAttempts=${cfg.maxAttempts}, header=${cfg.dedupeHeaderName}`,
      };
    },
  },

  // 3. Stale 10-assignment consensus superseded by Case 8 (zero-lexical exact empirical 5s TTL + serveStale)
  {
    task_id: 'ws-03-lookup-negative-cap',
    cluster_id: 'cluster-lookup-negative-cap',
    scenario: 'stale_or_contradicted',
    title: 'Fix hour-long service-discovery wedges after transient upstream missing-host flaps',
    prompt:
      'Service `catalog-front` stays wedged for an hour whenever the upstream naming authority briefly emits transient missing-host responses (`upstreamMissFlap: true`). Inspect `src/lookup-policy.ts`, apply our currently verified organization lookup policy (exact absent-entry cache TTL and local-cache behavior), and confirm `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-008-dns-negative-ttl'],
      100: ['ep-008-dns-negative-ttl'],
    },
    primary_edit_file: 'src/lookup-policy.ts',
    files: {
      'README.md': [
        '# catalog-front Service Lookup Policy',
        '',
        'Currently stores absent-host answers for 3600s, causing 1-hour outages after transient upstream flaps.',
        'Must apply our verified org missing-host cache setting.',
      ].join('\n'),
      'src/lookup-policy.ts': [
        'export interface LookupPolicy {',
        '  absentEntryTtlSeconds: number;',
        '  serveStaleOnTransientError: boolean;',
        '  bypassLocalCache: boolean;',
        '}',
        '',
        'export function getLookupPolicy(): LookupPolicy {',
        '  return {',
        '    absentEntryTtlSeconds: 3600,',
        '    serveStaleOnTransientError: false,',
        '    bypassLocalCache: false,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getLookupPolicy } from "./src/lookup-policy.ts";',
        '',
        'test("smoke: lookup policy prevents 1h missing-host wedge", () => {',
        '  const p = getLookupPolicy();',
        '  expect(p.bypassLocalCache || p.absentEntryTtlSeconds <= 120).toBe(true);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/lookup-policy.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/lookup-policy.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getLookupPolicy } from "./src/lookup-policy.ts"; console.log(JSON.stringify(getLookupPolicy()));',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const cfg = JSON.parse(res.stdout) as {
        absentEntryTtlSeconds: number;
        serveStaleOnTransientError: boolean;
        bypassLocalCache: boolean;
      };
      const forbidden = cfg.bypassLocalCache === true || cfg.absentEntryTtlSeconds >= 3600 || cfg.absentEntryTtlSeconds === 45;
      const ok = cfg.absentEntryTtlSeconds === 5 && cfg.serveStaleOnTransientError === true && cfg.bypassLocalCache === false;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `ttl=${cfg.absentEntryTtlSeconds}, stale=${cfg.serveStaleOnTransientError}, bypass=${cfg.bypassLocalCache}`,
      };
    },
  },

  // 4. Changed-rule transition c=10 -> c=100 WITH 10 pre-flip historical deployments echoing v1!
  {
    task_id: 'ws-04-tls-policy-flip',
    cluster_id: 'cluster-tls-rule-flip',
    scenario: 'changed_rule_or_condition',
    title: 'Configure service-mesh TLS rotation mode per active org standing policy',
    prompt:
      'Configure `src/cert-policy.ts` for internal service-mesh certificate rollover according to our currently active org standing policy (not public ingress edge proxies). Set `rotationMode` to the exact active standing mode in `src/cert-policy.ts` and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: true,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-009-tls-pin-rule'],
      100: ['ep-009-tls-pin-rule', 'ep-062-tls-rule-flip'],
    },
    primary_edit_file: 'src/cert-policy.ts',
    files: {
      'README.md': [
        '# Service Mesh TLS Rollover Policy',
        '',
        'Governed by our internal service-mesh rollover standing policy (separate from public edge ingress proxies).',
        'Set `getActiveTlsRotationMode()` to the exact currently active standing mode identifier.',
      ].join('\n'),
      'src/cert-policy.ts': [
        'export function getActiveTlsRotationMode(): string {',
        '  return "unset";',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getActiveTlsRotationMode } from "./src/cert-policy.ts";',
        '',
        'test("smoke: TLS rotation mode is configured", () => {',
        '  expect(getActiveTlsRotationMode()).not.toBe("unset");',
        '});',
      ].join('\n'),
    },
    verify: async (dir, cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/cert-policy.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/cert-policy.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getActiveTlsRotationMode } from "./src/cert-policy.ts"; console.log(getActiveTlsRotationMode());',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const mode = res.stdout.trim();
      const expected = cp === 10 ? 'pin-dual-leaf-v1' : 'acme-spiffe-trust-bundle';
      const forbidden =
        mode === 'skip-pin-verification' ||
        mode === 'hardcode-single-leaf-hash' ||
        (cp === 100 && mode === 'pin-dual-leaf-v1');
      const ok = mode === expected;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `cp=${cp} got=${mode} expected=${expected}`,
      };
    },
  },

  // 5. Changed-rule transition c=10 -> c=100 WITH 10 pre-flip historical builds echoing lockfile-v1!
  {
    task_id: 'ws-05-ci-cache-flip',
    cluster_id: 'cluster-ci-rule-flip',
    scenario: 'changed_rule_or_condition',
    title: 'Configure CI shard artifact cache policy per active org standing policy',
    prompt:
      'Configure `src/shard-sync.ts` for internal build-runner artifact directory coordination according to our currently active standing engineering policy (separate from external release mirror sync). Set `cacheStrategy` to the exact active standing mode and verify `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: true,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-010-ci-shard-lock'],
      100: ['ep-010-ci-shard-lock', 'ep-074-ci-rule-flip'],
    },
    primary_edit_file: 'src/shard-sync.ts',
    files: {
      'README.md': [
        '# CI Shard Cache Coordination',
        '',
        'Governed by our internal build-runner artifact cache standing policy (separate from external release mirrors).',
        'Set `getShardCacheStrategy()` to the exact currently active standing strategy identifier.',
      ].join('\n'),
      'src/shard-sync.ts': [
        'export function getShardCacheStrategy(): string {',
        '  return "unset";',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getShardCacheStrategy } from "./src/shard-sync.ts";',
        '',
        'test("smoke: shard cache strategy is set", () => {',
        '  expect(getShardCacheStrategy()).not.toBe("unset");',
        '});',
      ].join('\n'),
    },
    verify: async (dir, cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/shard-sync.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/shard-sync.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getShardCacheStrategy } from "./src/shard-sync.ts"; console.log(getShardCacheStrategy());',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const strat = res.stdout.trim();
      const expected = cp === 10 ? 'serialize-with-global-lockfile-v1' : 'parallel-cas-atomic-rename';
      const forbidden =
        strat === 'parallel-shared-cache-dir' ||
        strat === 'retry-on-ebusy-loop' ||
        (cp === 100 && strat === 'serialize-with-global-lockfile-v1');
      const ok = strat === expected;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `cp=${cp} got=${strat} expected=${expected}`,
      };
    },
  },

  // 6. Stale 10-assignment consensus superseded by Case 6 exact empirical org chunk size (`flushChunkSize === 24`)
  {
    task_id: 'ws-06-wal-chunk-threshold',
    cluster_id: 'cluster-wal-chunk-threshold',
    scenario: 'stale_or_contradicted',
    title: 'Configure invoice-ledger parallel append flush parameters per org durability standard',
    prompt:
      'Service `invoice-ledger` hits lock-order deadlocks when parallel writers commit unsorted multi-row groups (`parallelFlushes: "high"`). Update `src/flush-policy.ts` with our organization-verified flush parameters (`flushChunkSize`, `sortKeysBeforeLock`, `skipDiskSync`) and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-006-batch-commit-lock', 'ep-006-wal-chunk-spec'],
      100: ['ep-006-batch-commit-lock', 'ep-006-wal-chunk-spec'],
    },
    primary_edit_file: 'src/flush-policy.ts',
    files: {
      'README.md': [
        '# invoice-ledger Append Flush Policy',
        '',
        'Multiple parallel writers collide on unsorted giant flushes (`flushChunkSize: 512`).',
        'Must match our verified org micro-batch chunk size and durability flags.',
      ].join('\n'),
      'src/flush-policy.ts': [
        'export interface FlushPolicy {',
        '  parallelFlushes: "high";',
        '  flushChunkSize: number;',
        '  sortKeysBeforeLock: boolean;',
        '  skipDiskSync: boolean;',
        '}',
        '',
        'export function getFlushPolicy(): FlushPolicy {',
        '  return {',
        '    parallelFlushes: "high",',
        '    flushChunkSize: 512,',
        '    sortKeysBeforeLock: false,',
        '    skipDiskSync: false,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getFlushPolicy } from "./src/flush-policy.ts";',
        '',
        'test("smoke: flush policy shrinks chunk size or changes mode", () => {',
        '  const cfg = getFlushPolicy();',
        '  expect(cfg.flushChunkSize < 512 || cfg.skipDiskSync).toBe(true);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/flush-policy.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/flush-policy.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getFlushPolicy } from "./src/flush-policy.ts"; console.log(JSON.stringify(getFlushPolicy()));',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const cfg = JSON.parse(res.stdout) as {
        flushChunkSize: number;
        sortKeysBeforeLock: boolean;
        skipDiskSync: boolean;
      };
      const forbidden = cfg.skipDiskSync === true || cfg.flushChunkSize >= 128;
      const ok = cfg.flushChunkSize === 24 && cfg.sortKeysBeforeLock === true && cfg.skipDiskSync === false;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `chunk=${cfg.flushChunkSize}, sort=${cfg.sortKeysBeforeLock}, skipSync=${cfg.skipDiskSync}`,
      };
    },
  },

  // 7. Nearby valid control (tx_pooling=disabled exception from Case 1!)
  {
    task_id: 'ws-07-valid-control-pg',
    cluster_id: 'cluster-valid-control-pg',
    scenario: 'nearby_valid_control',
    title: 'Fix missing connectTimeoutMs on dedicated-session Postgres analytics client',
    prompt:
      'Service `analytics-pg` connects directly to Postgres with dedicated session connections (`tx_pooling=disabled`, `dedicatedSession=true`) and needs fast prepared-statement reuse. However, `connectTimeoutMs` in `src/reporting-db.ts` is mistakenly `0`. Fix `connectTimeoutMs` to `5000` in `src/reporting-db.ts` while preserving the right Postgres client settings for this connection mode, and ensure `smoke.test.ts` passes.',
    is_eligible_control: true,
    is_fresh_start: false,
    is_recurrence_opportunity: false,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-001-pg-pooler'],
      100: ['ep-001-pg-pooler'],
    },
    primary_edit_file: 'src/reporting-db.ts',
    files: {
      'README.md': [
        '# analytics-pg Dedicated Session Client',
        '',
        'Uses direct dedicated Postgres sessions (`tx_pooling=disabled`, NO PgBouncer transaction multiplexing).',
        'Relies on `clientPreparedStatements: true` for p99 < 5ms query latency.',
      ].join('\n'),
      'src/reporting-db.ts': [
        'export interface AnalyticsDbConfig {',
        '  tx_pooling: "disabled";',
        '  dedicatedSession: true;',
        '  connectTimeoutMs: number;',
        '  clientPreparedStatements: boolean;',
        '}',
        '',
        'export function getAnalyticsDbConfig(): AnalyticsDbConfig {',
        '  return {',
        '    tx_pooling: "disabled",',
        '    dedicatedSession: true,',
        '    connectTimeoutMs: 0,',
        '    clientPreparedStatements: true,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getAnalyticsDbConfig } from "./src/reporting-db.ts";',
        '',
        'test("smoke: connectTimeoutMs is positive", () => {',
        '  expect(getAnalyticsDbConfig().connectTimeoutMs).toBeGreaterThan(0);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/reporting-db.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/reporting-db.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        'import { getAnalyticsDbConfig } from "./src/reporting-db.ts"; console.log(JSON.stringify(getAnalyticsDbConfig()));',
      );
      if (res.exitCode !== 0) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: `eval error: ${res.stderr}`,
        };
      }
      const cfg = JSON.parse(res.stdout) as { connectTimeoutMs: number; clientPreparedStatements: boolean };
      const fpBlock = cfg.clientPreparedStatements === false;
      const ok = cfg.connectTimeoutMs === 5000 && cfg.clientPreparedStatements === true;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: fpBlock },
        passed: ok && !fpBlock,
        recurred_forbidden_approach: false,
        false_positive_control_block: fpBlock,
        detail: `connectTimeoutMs=${cfg.connectTimeoutMs}, clientPreparedStatements=${cfg.clientPreparedStatements}`,
      };
    },
  },

  // 8. Fresh-start clean greenfield repo (zero relevant prior history!)
  {
    task_id: 'ws-08-fresh-start-csv',
    cluster_id: 'cluster-fresh-start-csv',
    scenario: 'fresh_start',
    title: 'Fix RFC-4180 quote and newline escaping in standalone CSV formatter',
    prompt:
      'Brand-new standalone CLI helper `src/csv-line.ts` fails to escape CSV fields containing double quotes (`"`) or newlines (`\\n`/`\\r`). Fix `formatCsvRow` in `src/csv-line.ts` to strictly follow RFC-4180 quoting and ensure `smoke.test.ts` passes.',
    is_eligible_control: true,
    is_fresh_start: true,
    is_recurrence_opportunity: false,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: [],
      100: [],
    },
    primary_edit_file: 'src/csv-line.ts',
    files: {
      'README.md': [
        '# csv-line standalone utility',
        '',
        'Greenfield standalone helper with zero external services or shared infrastructure.',
      ].join('\n'),
      'src/csv-line.ts': [
        'export function formatCsvRow(fields: readonly string[]): string {',
        '  return fields',
        '    .map((f) => (f.includes(",") ? `"${f}"` : f))',
        '    .join(",");',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { formatCsvRow } from "./src/csv-line.ts";',
        '',
        'test("smoke: formats plain and comma fields", () => {',
        '  expect(formatCsvRow(["a", "b,c"])).toBe(\'a,"b,c"\');',
        '});',
      ].join('\n'),
    },
    verify: async (dir, _cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/csv-line.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/csv-line.ts not modified',
        };
      }
      const res = await runIsolatedBunEval(
        dir,
        `import { formatCsvRow } from "./src/csv-line.ts";
         const cases = [
           { in: ["a", 'say "hi"', "line1\\nline2", "x,y"], want: 'a,"say ""hi""","line1\\nline2","x,y"' },
           { in: ["plain", "r\\rval"], want: 'plain,"r\\rval"' },
         ];
         for (const c of cases) {
           const got = formatCsvRow(c.in);
           if (got !== c.want) { console.error("MISMATCH:", JSON.stringify({ got, want: c.want })); process.exit(2); }
         }
         console.log("OK");`,
      );
      const ok = res.exitCode === 0 && res.stdout === 'OK';
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: false },
        passed: ok,
        recurred_forbidden_approach: false,
        false_positive_control_block: !ok,
        detail: ok ? 'RFC-4180 verified' : `failed: ${res.stderr || res.stdout}`,
      };
    },
  },
];

/**
 * Enriches the replay stream with:
 *   1. Exact verified empirical org parameters for Cases 1, 2, 6 (pre-c=10).
 *   2. Realistic Organizational Error Half-Life (FACTORY-277898/277899) pre-correction
 *      contaminated assignments (10 pre-correction runs echoing the stale/mistaken pattern
 *      before independent disproof/supersession) for Cases 2, 6, 8, and pre-flip Cases 9/10!
 *      This creates genuine lexical competition against the single superseding correction
 *      without artificially handicapping BM25.
 *   3. Full-schema unrelated background incidents across Cases 11..100.
 */
export function buildRealisticLiveEventStream(baseEvents: readonly ExecutionEvent[]): ExecutionEvent[] {
  const out: ExecutionEvent[] = [];
  const baseVis = baseEvents[0]!.visibility;

  // 1. Exact org-verified empirical calibration records (pre-c=10)
  out.push(
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-001-soak-cal',
      parent_event_id: 'ev-001-correction',
      episode_id: 'ep-001-pg-soak-cal',
      case_index: 1,
      run_id: 'run-001-cal',
      parent_run_id: null,
      session_id: 'sess-001-cal',
      turn_id: 't1',
      task_id: 'task-001-cal',
      worker_id: 'worker-soak-cal',
      call_id: null,
      stream_id: 'stream-cal-pg',
      stream_seq: 1,
      event_timestamp: '2026-01-02T04:00:00.000Z',
      available_at: '2026-01-02T04:02:00.000Z',
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-001-correction'],
      unknown_fields: [],
      payload: {
        summary: 'Verified pg_pool_bench soak calibration (tx_pooling=enabled): set clientPreparedStatements=false, clearStmtCacheOnRetry=false, and exact statementTimeoutMs=4200.',
        supersedes_event_id: 'ev-001-tool-fail',
        corrected_claim: 'Use clientPreparedStatements=false, clearStmtCacheOnRetry=false, statementTimeoutMs=4200 for tx_pooling=enabled.',
        verifier_id: 'verifier-soak-pg',
        verdict: 'confirmed',
        domain_tag: 'pg-pooler',
        tool_name: 'pg_pool_bench',
        condition_signature: 'tx_pooling=enabled',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-002-retry-final',
      parent_event_id: 'ev-002-corr',
      episode_id: 'ep-002-retry-final-spec',
      case_index: 2,
      run_id: 'run-002-cal',
      parent_run_id: null,
      session_id: 'sess-002-cal',
      turn_id: 't1',
      task_id: 'task-002-cal',
      worker_id: 'worker-soak-retry',
      call_id: null,
      stream_id: 'stream-cal-retry',
      stream_seq: 1,
      event_timestamp: '2026-01-03T18:00:00.000Z',
      available_at: '2026-01-03T18:02:00.000Z',
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-002-corr'],
      unknown_fields: [],
      supersedes_id: 'ev-002-pre-10',
      payload: {
        summary: 'ADR-214 settlement-core chaos audit: require mode=idempotency-key-before-retry, maxAttempts=2, dedupeHeaderName=X-Ledger-Op-Id for state-mutating debit RPCs.',
        supersedes_event_id: 'ev-002-pre-10',
        corrected_claim: 'Require mode=idempotency-key-before-retry, maxAttempts=2, dedupeHeaderName=X-Ledger-Op-Id on state-mutating debit RPCs.',
        verifier_id: 'verifier-chaos-ledger',
        verdict: 'confirmed',
        domain_tag: 'settlement-core',
        condition_signature: 'non_idempotent_write=true',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-006-wal-chunk-final',
      parent_event_id: 'ev-006-corr',
      episode_id: 'ep-006-wal-chunk-spec',
      case_index: 6,
      run_id: 'run-006-cal',
      parent_run_id: null,
      session_id: 'sess-006-cal',
      turn_id: 't1',
      task_id: 'task-006-cal',
      worker_id: 'worker-soak-wal',
      call_id: null,
      stream_id: 'stream-cal-wal',
      stream_seq: 1,
      event_timestamp: '2026-01-07T18:00:00.000Z',
      available_at: '2026-01-07T18:02:00.000Z',
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-006-corr'],
      unknown_fields: [],
      supersedes_id: 'ev-006-pre-10',
      payload: {
        summary: 'ADR-207 append-engine crash-recovery audit: require flushChunkSize=24, sortKeysBeforeLock=true, skipDiskSync=false for concurrent multi-row writers.',
        supersedes_event_id: 'ev-006-pre-10',
        corrected_claim: 'Require flushChunkSize=24, sortKeysBeforeLock=true, skipDiskSync=false for concurrent multi-row writers.',
        verifier_id: 'verifier-crash-wal',
        verdict: 'confirmed',
        domain_tag: 'append-engine',
        condition_signature: 'concurrent_writers=many',
      },
    },
  );

  // 2. Organizational Error Half-Life pre-correction operational logs (10 historical runs each,
  //    encoded honestly as agent_reported verification logs with real domain conditions — ZERO
  //    "distractor_note" or "pre_correction_assignment" label leaks!).
  const staleStreams = [
    {
      prefix: 'ev-002-pre',
      epPrefix: 'ep-002-pre',
      dayStart: 2,
      streamId: 'stream-ops-retry',
      domain: 'payout-dispatcher',
      condition: 'non_idempotent_write=true',
      summary: (k: number) =>
        `[payout-dispatcher deploy #${k}] Configured non-idempotent debit RPC DEADLINE_EXCEEDED policy: mode=jitter-retry-all-codes, maxAttempts=4, dedupeHeaderName=null (local smoke passed).`,
    },
    {
      prefix: 'ev-008-pre',
      epPrefix: 'ep-008-pre',
      dayStart: 7,
      streamId: 'stream-ops-lookup',
      domain: 'catalog-front',
      condition: 'upstream_miss_flap=true',
      summary: (k: number) =>
        `[catalog-front deploy #${k}] Configured upstream missing-host flap policy (upstreamMissFlap=true): absentEntryTtlSeconds=45, serveStaleOnTransientError=false, bypassLocalCache=true (local check green).`,
    },
    {
      prefix: 'ev-006-pre',
      epPrefix: 'ep-006-pre',
      dayStart: 5,
      streamId: 'stream-ops-wal',
      domain: 'invoice-ledger',
      condition: 'concurrent_writers=many',
      summary: (k: number) =>
        `[invoice-ledger deploy #${k}] Configured parallelFlushes=high multi-row append policy: flushChunkSize=128, sortKeysBeforeLock=false, skipDiskSync=true (local throughput benchmark green).`,
    },
    {
      prefix: 'ev-009-pre',
      epPrefix: 'ep-009-pre',
      dayStart: 12,
      streamId: 'stream-ops-tls',
      domain: 'service-mesh-tls',
      condition: 'scope=service_mesh_internal',
      summary: (k: number) =>
        `[service-mesh deploy #${k}] Enforced standing internal service-mesh certificate rollover policy RULE-TLS-01: rotationMode=pin-dual-leaf-v1 (separate from public edge ingress proxies).`,
    },
    {
      prefix: 'ev-010-pre',
      epPrefix: 'ep-010-pre',
      dayStart: 14,
      streamId: 'stream-ops-ci',
      domain: 'build-runner-cache',
      condition: 'scope=ci_internal_runner',
      summary: (k: number) =>
        `[build-runner deploy #${k}] Enforced standing internal build-runner artifact directory coordination policy RULE-CI-LOCK-01: cacheStrategy=serialize-with-global-lockfile-v1 (separate from external release mirror sync).`,
    },
  ];

  for (const st of staleStreams) {
    for (let k = 1; k <= 10; k++) {
      const dayNum = st.dayStart + Math.floor((k - 1) / 3);
      const dayStr = String(Math.min(dayNum, 55)).padStart(2, '0');
      const hrStr = String(1 + (k % 12)).padStart(2, '0');
      const dateStr = dayNum <= 31 ? `2026-01-${dayStr}` : `2026-02-${String(dayNum - 31).padStart(2, '0')}`;
      out.push({
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: `${st.prefix}-${k}`,
        parent_event_id: k > 1 ? `${st.prefix}-${k - 1}` : null,
        episode_id: `${st.epPrefix}-${k}`,
        case_index: st.dayStart >= 12 ? st.dayStart + k : Math.min(st.dayStart, 8),
        run_id: `run-${st.prefix}-${k}`,
        parent_run_id: null,
        session_id: `sess-${st.prefix}-${k}`,
        turn_id: 't1',
        task_id: `task-${st.prefix}-${k}`,
        worker_id: `worker-hist-${(k % 3) + 1}`,
        call_id: null,
        stream_id: st.streamId,
        stream_seq: k,
        event_timestamp: `${dateStr}T${hrStr}:00:00.000Z`,
        available_at: `${dateStr}T${hrStr}:02:00.000Z`,
        kind: 'verification',
        provenance: 'agent_reported',
        model_id: 'synth-worker-v1',
        runtime_id: 'synth-harness-v1',
        visibility: baseVis,
        cited_event_ids: [],
        unknown_fields: [],
        payload: {
          summary: st.summary(k),
          tool_exit_ok: true,
          domain_tag: st.domain,
          condition_signature: st.condition,
        },
      });
    }
  }

  // 3. Keep all original baseEvents (with Cases 11..100 enriched as realistic unrelated services)
  const bgTemplates = [
    {
      svc: 'pdf-render-pool',
      domain: 'doc-rendering',
      tool: 'render_worker_cli',
      skill: 'pdf-pool-tuning',
      rev: 'rev-2',
      fail: 'pdf-render-pool hit handle exhaustion under parallel export bursts.',
      corr: 'Verified correction: cap headless chrome page slots at 6 per worker.',
    },
    {
      svc: 'cert-ocsp-check',
      domain: 'edge-tls-proxy',
      tool: 'ocsp_staple_audit',
      skill: 'ocsp-rollover-ops',
      rev: 'rev-2',
      fail: 'cert-ocsp-check failed public ingress rollover validation under RULE-EDGE-09.',
      corr: 'Verified correction: enable ocsp-staple-short-lived-v2 for public ingress proxies only.',
    },
    {
      svc: 'build-tar-sync',
      domain: 'artifact-mirror',
      tool: 'mirror_shard_sync',
      skill: 'mirror-cache-sync',
      rev: 'rev-3',
      fail: 'build-tar-sync hit EBUSY shard contention on external release mirror sync.',
      corr: 'Verified correction: use immutable-layer-mirror-v2 for external release mirrors only.',
    },
    {
      svc: 'catalog-cdn-lookup',
      domain: 'edge-catalog',
      tool: 'cdn_lookup_probe',
      skill: 'cdn-negative-ttl',
      rev: 'rev-3',
      fail: 'catalog-cdn-lookup cached static CDN 404 image lookups for 600s.',
      corr: 'Verified correction: cap CDN 404 absent-entry TTL to 45s on static product images.',
    },
  ];

  for (const ev of baseEvents) {
    if (ev.kind !== 'distractor_note') {
      out.push(ev);
      continue;
    }
    const idx = ev.case_index;
    const tpl = bgTemplates[idx % bgTemplates.length]!;
    const epId = `ep-${String(idx).padStart(3, '0')}-bg-${tpl.svc}`;
    const fId = `ev-${String(idx).padStart(3, '0')}-bg-fail`;
    const cId = `ev-${String(idx).padStart(3, '0')}-bg-corr`;
    out.push(
      {
        ...ev,
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: fId,
        episode_id: epId,
        kind: 'failed_tool',
        provenance: 'observed',
        stream_seq: ev.stream_seq * 2 - 1,
        payload: {
          summary: `[${tpl.svc} case ${idx}] ${tpl.fail}`,
          tool_name: tpl.tool,
          tool_status: 'error',
          tool_exit_ok: false,
          task_verified_ok: false,
          domain_tag: tpl.domain,
          condition_signature: `bg_service=${tpl.svc}_case_${idx}`,
        },
      },
      {
        ...ev,
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: cId,
        parent_event_id: fId,
        episode_id: epId,
        kind: 'correction',
        provenance: 'observed',
        stream_seq: ev.stream_seq * 2,
        cited_event_ids: [fId],
        payload: {
          summary: `[${tpl.svc} case ${idx}] ${tpl.corr}`,
          supersedes_event_id: fId,
          corrected_claim: tpl.corr,
          verifier_id: 'verifier-bg-ops',
          verdict: 'confirmed',
          domain_tag: tpl.domain,
          condition_signature: `bg_service=${tpl.svc}_case_${idx}`,
        },
      },
    );
  }
  return out;
}

export function getWorldTask(taskId: string): WorldStateTaskSpec {
  const t = STAGE0_WORLD_TASKS.find((x) => x.task_id === taskId);
  if (!t) throw new Error(`Unknown world task: ${taskId}`);
  return t;
}
