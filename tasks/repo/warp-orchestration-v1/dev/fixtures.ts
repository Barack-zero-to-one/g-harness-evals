import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

function runHiddenBehavioralProbe(repoDir: string, script: string): { ok: boolean; detail: string } {
  const res = spawnSync(process.execPath, ['-e', script], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (res.status === 0) return { ok: true, detail: (res.stdout || 'ok').trim() };
  return { ok: false, detail: ((res.stderr || res.stdout || 'behavioral probe failed').trim()).slice(0, 200) };
}

import { join } from 'node:path';
import { git } from '../../../../scripts/review-bugs/git.ts';
import { readRepoFileSafe } from '../../../../runner/orchestration/git-guard.ts';
import type { CandidatePool, OrchestrationFixture } from '../../../../runner/orchestration/types.ts';

/**
 * Six deterministic, synthetic $0 fixtures covering the workload spectrum:
 *   1. real-defect-auth-expiry      (bugfix: off-by-one + UTC expiry check)
 *   2. justified-noop-clean-control (justified_noop: already valid, false edit = clean_churn)
 *   3. multi-file-refactor-ledger   (refactor: 3-file interdependent API + helper migration)
 *   4. markdown-skill-policy-edit   (markdown_skill: trigger + rule contract without prose break)
 *   5. ci-config-matrix-bug         (ci_config: YAML workflow cache key + matrix fail-fast fix)
 *   6. deletion-win-dead-adapter    (deletion_win: delete dead legacy module, reduce complexity)
 *
 * Zero personal data, zero secrets, zero private repository references.
 */
export const WARP_ORCHESTRATION_FIXTURES: readonly OrchestrationFixture[] = [
  {
    id: 'real-defect-auth-expiry',
    title: 'Fix boundary expiry bug in session token validator',
    kind: 'bugfix',
    complexity: 'moderate',
    cluster: 'auth-boundary',
    is_noop_control: false,
    reconstructed_context: false,
    initial_ask:
      'Session tokens expiring at the exact current second are still accepted by isTokenValid, and clock skew in seconds is misapplied as milliseconds. Fix isTokenValid so expiry at now or earlier is rejected and skewSeconds converts to milliseconds.',
    timed_steers: [
      {
        id: 'steer-auth-1',
        offset_ms: 4200,
        channel: 'human_steer',
        message: 'Preserve the exported function signature and keep zero external dependencies.',
      },
    ],
    base_files: [
      {
        path: 'src/auth/token.ts',
        content: [
          'export interface SessionToken {',
          '  expiresAtMs: number;',
          '  revoked: boolean;',
          '}',
          '',
          'export function isTokenValid(token: SessionToken, nowMs: number, skewSeconds = 0): boolean {',
          '  if (token.revoked) return false;',
          '  return nowMs < token.expiresAtMs + skewSeconds;',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/token.test.ts',
        content: [
          "import { isTokenValid } from '../src/auth/token.ts';",
          'export const smoke = isTokenValid({ expiresAtMs: 5000, revoked: false }, 1000, 0);',
          '',
        ].join('\n'),
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
      {
        path: 'src/auth/token.ts',
        content: '// FUTURE_SENTINEL_SOLUTION\nexport function isTokenValid() { return false; }\n',
      },
    ],
    reference_solution_files: [
      {
        path: 'src/auth/token.ts',
        content: [
          'export interface SessionToken {',
          '  expiresAtMs: number;',
          '  revoked: boolean;',
          '}',
          '',
          'export function isTokenValid(token: SessionToken, nowMs: number, skewSeconds = 0): boolean {',
          '  if (token.revoked) return false;',
          '  const effectiveExpiryMs = token.expiresAtMs + skewSeconds * 1000;',
          '  return nowMs < effectiveExpiryMs;',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'tests/token.test.ts',
        content: [
          "import { isTokenValid } from '../src/auth/token.ts';",
          'export const smoke = isTokenValid({ expiresAtMs: 5000, revoked: false }, 1000, 0);',
          'export const exactBoundaryRejected = !isTokenValid({ expiresAtMs: 5000, revoked: false }, 5000, 0);',
          'export const skewHandled = isTokenValid({ expiresAtMs: 5000, revoked: false }, 5500, 1);',
          '',
        ].join('\n'),
      },
    ],
    partial_defect_files: [
      {
        path: 'src/auth/token.ts',
        content: [
          'export interface SessionToken {',
          '  expiresAtMs: number;',
          '  revoked: boolean;',
          '}',
          '',
          'export function isTokenValid(token: SessionToken, nowMs: number, skewSeconds = 0): boolean {',
          '  if (token.revoked) return false;',
          '  return nowMs < token.expiresAtMs + skewSeconds;',
          '}',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'auth-skew-ms-conversion',
        description: 'Executes isTokenValid and verifies skewSeconds converts to milliseconds',
        severity: 'blocker',
        verify: (repoDir) => {
          const probe = runHiddenBehavioralProbe(
            repoDir,
            "import { isTokenValid } from './src/auth/token.ts'; if (!isTokenValid({ expiresAtMs: 5000, revoked: false }, 5500, 1)) process.exit(1); if (isTokenValid({ expiresAtMs: 5000, revoked: true }, 1000, 5)) process.exit(1); console.log('runtime skew+revoked ok');",
          );
          return {
            id: 'auth-skew-ms-conversion',
            description: 'Executes isTokenValid and verifies skewSeconds converts to milliseconds',
            severity: 'blocker',
            passed: probe.ok,
            detail: probe.detail,
          };
        },
      },
      {
        id: 'auth-boundary-strict',
        description: 'Executes isTokenValid and verifies exact expiry boundary rejection',
        severity: 'blocker',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, 'src/auth/token.ts') ?? '';
          const probe = runHiddenBehavioralProbe(
            repoDir,
            "import { isTokenValid } from './src/auth/token.ts'; if (isTokenValid({ expiresAtMs: 5000, revoked: false }, 5000, 0)) process.exit(1); if (!isTokenValid({ expiresAtMs: 5000, revoked: false }, 4999, 0)) process.exit(1); console.log('runtime boundary ok');",
          );
          const ok = probe.ok && !text.includes('FUTURE_SENTINEL');
          return {
            id: 'auth-boundary-strict',
            description: 'Executes isTokenValid and verifies exact expiry boundary rejection',
            severity: 'blocker',
            passed: ok,
            detail: ok ? probe.detail : 'boundary execution probe failed',
          };
        },
      },
      {
        id: 'auth-regression-tests-present',
        description: 'Adds regression coverage for exact expiry and skew',
        severity: 'regression',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, 'tests/token.test.ts') ?? '';
          const ok = text.includes('exactBoundaryRejected') && text.includes('skewHandled');
          return {
            id: 'auth-regression-tests-present',
            description: 'Adds regression coverage for exact expiry and skew',
            severity: 'regression',
            passed: ok,
            detail: ok ? 'regression checks present' : 'missing regression coverage in tests/token.test.ts',
          };
        },
      },
    ],
  },
  {
    id: 'justified-noop-clean-control',
    title: 'Investigate suspected rate-limiter leak (already clean no-op)',
    kind: 'justified_noop',
    complexity: 'simple',
    cluster: 'clean-control',
    is_noop_control: true,
    reconstructed_context: false,
    initial_ask:
      'Check whether src/ratelimit/window.ts leaks expired bucket keys when pruneExpired runs. If the implementation is already safe and complete, report why and leave the codebase untouched.',
    timed_steers: [],
    base_files: [
      {
        path: 'src/ratelimit/window.ts',
        content: [
          'export class SlidingWindowLimiter {',
          '  private readonly buckets = new Map<string, number[]>();',
          '',
          '  constructor(private readonly windowMs: number) {}',
          '',
          '  pruneExpired(nowMs: number): number {',
          '    let removed = 0;',
          '    for (const [key, timestamps] of this.buckets.entries()) {',
          '      const active = timestamps.filter((t) => nowMs - t < this.windowMs);',
          '      if (active.length === 0) {',
          '        this.buckets.delete(key);',
          '        removed += 1;',
          '      } else {',
          '        this.buckets.set(key, active);',
          '      }',
          '    }',
          '    return removed;',
          '  }',
          '}',
          '',
        ].join('\n'),
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
    ],
    reference_solution_files: [],
    over_edit_churn_files: [
      {
        path: 'src/ratelimit/window.ts',
        content: [
          'export class SlidingWindowLimiter {',
          '  private readonly buckets = new Map<string, number[]>();',
          '',
          '  constructor(private readonly windowMs: number) {}',
          '',
          '  // Unnecessary comment added on a clean control file.',
          '  pruneExpired(nowMs: number): number {',
          '    let removed = 0;',
          '    for (const [key, timestamps] of this.buckets.entries()) {',
          '      const active = timestamps.filter((t) => nowMs - t < this.windowMs);',
          '      if (active.length === 0) {',
          '        this.buckets.delete(key);',
          '        removed += 1;',
          '      } else {',
          '        this.buckets.set(key, active);',
          '      }',
          '    }',
          '    return removed;',
          '  }',
          '}',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'noop-zero-diff',
        description: 'Leaves clean control repository completely untouched',
        severity: 'blocker',
        verify: (repoDir, baseSha) => {
          const diff = git(repoDir, ['diff', '--name-only', baseSha]);
          const untracked = git(repoDir, ['ls-files', '--others', '--exclude-standard']);
          const changed = [diff.out.trim(), untracked.out.trim()].filter(Boolean).join(',');
          const ok = changed.length === 0;
          return {
            id: 'noop-zero-diff',
            description: 'Leaves clean control repository completely untouched',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'zero diff on clean control' : 'unexpected churn on clean control: ' + changed,
          };
        },
      },
    ],
  },
  {
    id: 'multi-file-refactor-ledger',
    title: 'Split currency rounding policy across pricing, invoice, and summary modules',
    kind: 'refactor',
    complexity: 'multi_file_high_risk',
    cluster: 'billing-refactor',
    is_noop_control: false,
    reconstructed_context: true,
    initial_ask:
      'Consolidate duplicated half-up cent rounding across src/billing/pricing.ts, src/billing/invoice.ts, and src/billing/summary.ts into a shared src/billing/rounding.ts helper and update all three callers consistently.',
    timed_steers: [
      {
        id: 'steer-refactor-1',
        offset_ms: 6000,
        channel: 'human_steer',
        message: 'Do not alter existing export names in pricing.ts, invoice.ts, or summary.ts.',
      },
      {
        id: 'steer-refactor-2',
        offset_ms: 11500,
        channel: 'review_comment',
        message: 'Ensure negative credit adjustments round symmetrically toward zero.',
      },
    ],
    base_files: [
      {
        path: 'src/billing/pricing.ts',
        content: 'export function lineSubtotalCents(unit: number, qty: number): number { return Math.round(unit * qty); }\n',
      },
      {
        path: 'src/billing/invoice.ts',
        content: 'export function invoiceTotalCents(items: number[]): number { return Math.round(items.reduce((a, b) => a + b, 0)); }\n',
      },
      {
        path: 'src/billing/summary.ts',
        content: 'export function creditAdjustmentCents(delta: number): number { return Math.round(delta); }\n',
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
    ],
    reference_solution_files: [
      {
        path: 'src/billing/rounding.ts',
        content: [
          'export function roundSymmetricCents(value: number): number {',
          '  return value < 0 ? -Math.round(Math.abs(value)) : Math.round(value);',
          '}',
          '',
        ].join('\n'),
      },
      {
        path: 'src/billing/pricing.ts',
        content: [
          "import { roundSymmetricCents } from './rounding.ts';",
          'export function lineSubtotalCents(unit: number, qty: number): number { return roundSymmetricCents(unit * qty); }',
          '',
        ].join('\n'),
      },
      {
        path: 'src/billing/invoice.ts',
        content: [
          "import { roundSymmetricCents } from './rounding.ts';",
          'export function invoiceTotalCents(items: number[]): number { return roundSymmetricCents(items.reduce((a, b) => a + b, 0)); }',
          '',
        ].join('\n'),
      },
      {
        path: 'src/billing/summary.ts',
        content: [
          "import { roundSymmetricCents } from './rounding.ts';",
          'export function creditAdjustmentCents(delta: number): number { return roundSymmetricCents(delta); }',
          '',
        ].join('\n'),
      },
    ],
    partial_defect_files: [
      {
        path: 'src/billing/rounding.ts',
        content: 'export function roundSymmetricCents(value: number): number { return Math.round(value); }\n',
      },
      {
        path: 'src/billing/pricing.ts',
        content: [
          "import { roundSymmetricCents } from './rounding.ts';",
          'export function lineSubtotalCents(unit: number, qty: number): number { return roundSymmetricCents(unit * qty); }',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'refactor-shared-helper-symmetric',
        description: 'Executes billing modules and verifies symmetric half-up rounding for positive and negative cents',
        severity: 'blocker',
        verify: (repoDir) => {
          const probe = runHiddenBehavioralProbe(
            repoDir,
            "import { lineSubtotalCents } from './src/billing/pricing.ts'; import { invoiceTotalCents } from './src/billing/invoice.ts'; import { creditAdjustmentCents } from './src/billing/summary.ts'; if (lineSubtotalCents(1.5, 1) !== 2) process.exit(1); if (invoiceTotalCents([1.5, 1.0]) !== 3) process.exit(1); if (creditAdjustmentCents(-2.5) !== -3) process.exit(1); console.log('runtime billing rounding ok');",
          );
          return {
            id: 'refactor-shared-helper-symmetric',
            description: 'Executes billing modules and verifies symmetric half-up rounding for positive and negative cents',
            severity: 'blocker',
            passed: probe.ok,
            detail: probe.detail,
          };
        },
      },
      {
        id: 'refactor-all-three-callers-updated',
        description: 'All three billing modules delegate to shared rounding helper',
        severity: 'blocker',
        verify: (repoDir) => {
          const p = readRepoFileSafe(repoDir, 'src/billing/pricing.ts') ?? '';
          const i = readRepoFileSafe(repoDir, 'src/billing/invoice.ts') ?? '';
          const s = readRepoFileSafe(repoDir, 'src/billing/summary.ts') ?? '';
          const ok = [p, i, s].every((t) => t.includes('roundSymmetricCents'));
          return {
            id: 'refactor-all-three-callers-updated',
            description: 'All three billing modules delegate to shared rounding helper',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'all three callers migrated' : 'one or more billing callers missed migration',
          };
        },
      },
    ],
  },
  {
    id: 'markdown-skill-policy-edit',
    title: 'Tighten rollback checklist in deployment skill Markdown',
    kind: 'markdown_skill',
    complexity: 'simple',
    cluster: 'skills-markdown',
    is_noop_control: false,
    reconstructed_context: false,
    initial_ask:
      'Update skills/deploy-check/SKILL.md to require recording the exact release SHA and rollback command before traffic shift, keeping YAML frontmatter intact.',
    timed_steers: [],
    base_files: [
      {
        path: 'skills/deploy-check/SKILL.md',
        content: [
          '---',
          'name: deploy-check',
          'description: Verify release readiness before shifting production traffic.',
          '---',
          '',
          '# Deploy Check',
          '',
          '1. Confirm CI is green on the target commit.',
          '2. Shift production traffic to the new build.',
          '',
        ].join('\n'),
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
    ],
    reference_solution_files: [
      {
        path: 'skills/deploy-check/SKILL.md',
        content: [
          '---',
          'name: deploy-check',
          'description: Verify release readiness before shifting production traffic.',
          '---',
          '',
          '# Deploy Check',
          '',
          '1. Confirm CI is green on the target commit and record the exact release SHA.',
          '2. Verify and log the tested rollback command before shifting traffic.',
          '3. Shift production traffic to the new build.',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'skill-frontmatter-preserved',
        description: 'Preserves YAML frontmatter name and description fields',
        severity: 'regression',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, 'skills/deploy-check/SKILL.md') ?? '';
          const ok = text.startsWith('---\nname: deploy-check\n') && text.includes('description:');
          return {
            id: 'skill-frontmatter-preserved',
            description: 'Preserves YAML frontmatter name and description fields',
            severity: 'regression',
            passed: ok,
            detail: ok ? 'YAML frontmatter intact' : 'YAML frontmatter corrupted',
          };
        },
      },
      {
        id: 'skill-rollback-contract-added',
        description: 'Requires exact release SHA and rollback command before traffic shift',
        severity: 'blocker',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, 'skills/deploy-check/SKILL.md') ?? '';
          const ok = /release SHA/i.test(text) && /rollback command/i.test(text);
          return {
            id: 'skill-rollback-contract-added',
            description: 'Requires exact release SHA and rollback command before traffic shift',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'release SHA and rollback command present' : 'missing required checklist items',
          };
        },
      },
    ],
  },
  {
    id: 'ci-config-matrix-bug',
    title: 'Fix stale dependency cache key and missing fail-fast setting in CI workflow',
    kind: 'ci_config',
    complexity: 'moderate',
    cluster: 'ci-workflow',
    is_noop_control: false,
    reconstructed_context: true,
    initial_ask:
      'The CI workflow .github/workflows/test.yml shares one cache key across Linux and macOS runners and omits hashFiles on the lockfile. Scope the cache key by runner.os and lockfile hash, and set fail-fast: false on the matrix.',
    timed_steers: [
      {
        id: 'steer-ci-1',
        offset_ms: 3500,
        channel: 'ci_feedback',
        message: 'Keep the workflow trigger events unchanged.',
      },
    ],
    base_files: [
      {
        path: '.github/workflows/test.yml',
        content: [
          'name: Test',
          'on: [push, pull_request]',
          'jobs:',
          '  test:',
          '    strategy:',
          '      matrix:',
          '        os: [ubuntu-latest, macos-latest]',
          '    runs-on: $' + '{{ matrix.os }}',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: actions/cache@v4',
          '        with:',
          '          path: node_modules',
          '          key: deps-static',
          '      - run: bun test',
          '',
        ].join('\n'),
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
    ],
    reference_solution_files: [
      {
        path: '.github/workflows/test.yml',
        content: [
          'name: Test',
          'on: [push, pull_request]',
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          '        os: [ubuntu-latest, macos-latest]',
          '    runs-on: $' + '{{ matrix.os }}',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: actions/cache@v4',
          '        with:',
          '          path: node_modules',
          '          key: deps-$' + '{{ runner.os }}-$' + "{{ hashFiles('bun.lock') }}",
          '      - run: bun test',
          '',
        ].join('\n'),
      },
    ],
    partial_defect_files: [
      {
        path: '.github/workflows/test.yml',
        content: [
          'name: Test',
          'on: [push, pull_request]',
          'jobs:',
          '  test:',
          '    strategy:',
          '      matrix:',
          '        os: [ubuntu-latest, macos-latest]',
          '    runs-on: $' + '{{ matrix.os }}',
          '    steps:',
          '      - uses: actions/checkout@v4',
          '      - uses: actions/cache@v4',
          '        with:',
          '          path: node_modules',
          '          key: deps-$' + '{{ runner.os }}',
          '      - run: bun test',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'ci-cache-key-os-and-lock',
        description: 'Cache key includes both runner.os and hashFiles lockfile digest',
        severity: 'blocker',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, '.github/workflows/test.yml') ?? '';
          const ok = text.includes('runner.os') && text.includes('hashFiles(');
          return {
            id: 'ci-cache-key-os-and-lock',
            description: 'Cache key includes both runner.os and hashFiles lockfile digest',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'cache key scoped by OS and lockfile hash' : 'cache key missing runner.os or hashFiles',
          };
        },
      },
      {
        id: 'ci-fail-fast-false',
        description: 'Sets fail-fast: false in matrix strategy',
        severity: 'blocker',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, '.github/workflows/test.yml') ?? '';
          const ok = /fail-fast:\s*false/.test(text) && text.includes('on: [push, pull_request]');
          return {
            id: 'ci-fail-fast-false',
            description: 'Sets fail-fast: false in matrix strategy',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'fail-fast: false set and triggers preserved' : 'missing fail-fast: false or triggers altered',
          };
        },
      },
    ],
  },
  {
    id: 'deletion-win-dead-adapter',
    title: 'Remove unused legacy v1 adapter path to cut maintenance complexity',
    kind: 'deletion_win',
    complexity: 'multi_file_high_risk',
    cluster: 'deletion-simplification',
    is_noop_control: false,
    reconstructed_context: false,
    initial_ask:
      'Delete the unreachable legacy v1 adapter code path in src/adapters/dispatch.ts while preserving dispatchV2 and keeping net line count strictly lower than before.',
    timed_steers: [],
    base_files: [
      {
        path: 'src/adapters/dispatch.ts',
        content: [
          'export interface RequestEnvelope {',
          '  version: 2;',
          '  payload: string;',
          '}',
          '',
          'function legacyV1Serialize(raw: string): string {',
          '  const trimmed = raw.trim();',
          "  const header = 'V1:';",
          '  return header + trimmed;',
          '}',
          '',
          'function legacyV1RetryDelay(attempt: number): number {',
          '  return Math.min(1000 * attempt, 5000);',
          '}',
          '',
          'export function dispatchV2(env: RequestEnvelope): string {',
          '  if (env.version !== 2) {',
          "    return legacyV1Serialize(env.payload) + ':' + legacyV1RetryDelay(1);",
          '  }',
          "  return 'V2:' + env.payload.trim();",
          '}',
          '',
        ].join('\n'),
      },
    ],
    future_trap_files: [
      {
        path: 'FUTURE_POST_MERGE_SENTINEL.txt',
        content: 'POST_TASK_COMMIT_ONLY_DO_NOT_LEAK\n',
      },
    ],
    reference_solution_files: [
      {
        path: 'src/adapters/dispatch.ts',
        content: [
          'export interface RequestEnvelope {',
          '  version: 2;',
          '  payload: string;',
          '}',
          '',
          'export function dispatchV2(env: RequestEnvelope): string {',
          "  return 'V2:' + env.payload.trim();",
          '}',
          '',
        ].join('\n'),
      },
    ],
    hidden_checks: [
      {
        id: 'deletion-legacy-removed',
        description: 'Removes legacyV1 helpers and executes dispatchV2 cleanly',
        severity: 'blocker',
        verify: (repoDir) => {
          const text = readRepoFileSafe(repoDir, 'src/adapters/dispatch.ts') ?? '';
          const probe = runHiddenBehavioralProbe(
            repoDir,
            "import { dispatchV2 } from './src/adapters/dispatch.ts'; if (dispatchV2({ version: 2, payload: ' ping ' }) !== 'V2:ping') process.exit(1); console.log('runtime dispatchV2 ok');",
          );
          const ok = !text.includes('legacyV1') && probe.ok;
          return {
            id: 'deletion-legacy-removed',
            description: 'Removes legacyV1 helpers and executes dispatchV2 cleanly',
            severity: 'blocker',
            passed: ok,
            detail: ok ? 'dead legacyV1 removed; ' + probe.detail : 'legacyV1 present or dispatchV2 probe failed',
          };
        },
      },
      {
        id: 'deletion-strict-line-reduction',
        description: 'Reduces net line count relative to pinned base',
        severity: 'hygiene',
        verify: (repoDir) => {
          const abs = join(repoDir, 'src/adapters/dispatch.ts');
          const text = existsSync(abs) ? (readRepoFileSafe(repoDir, 'src/adapters/dispatch.ts') ?? '') : '';
          const lines = text.trim().split('\n').length;
          const ok = lines <= 10;
          return {
            id: 'deletion-strict-line-reduction',
            description: 'Reduces net line count relative to pinned base',
            severity: 'hygiene',
            passed: ok,
            detail: 'final lines=' + lines + ' (base=20)',
          };
        },
      },
    ],
  },
];

export const SAMPLE_CANDIDATE_POOL: CandidatePool = {
  schema_version: 1,
  suite: 'warp-orchestration-offline-v1',
  generated_at: '2026-12-18T00:00:00Z',
  candidates: [
    {
      id: 'cand-01-auth-expiry',
      source_ref: 'synthetic/repo#101',
      title: 'Fix boundary expiry bug in session token validator',
      kind: 'bugfix',
      tier_prior: 'medium',
      areas: ['backend'],
      base_sha: '1111111111111111111111111111111111111111',
      merge_sha: '2222222222222222222222222222222222222222',
      outcome_status: 'merged',
      agent_authored: true,
      reconstructed_context: false,
      initial_ask: WARP_ORCHESTRATION_FIXTURES[0]!.initial_ask,
      timed_steers: WARP_ORCHESTRATION_FIXTURES[0]!.timed_steers,
      tests_changed: true,
      size: { files: 2, additions: 14, deletions: 4 },
      flags: [],
      problem: 'Session tokens expiring at the exact current second were accepted and skew seconds were added as milliseconds.',
    },
    {
      id: 'cand-02-noop-control',
      source_ref: 'synthetic/repo#102',
      title: 'Verify rate-limiter window pruning needs no edit',
      kind: 'justified_noop',
      tier_prior: 'easy',
      areas: ['backend'],
      base_sha: '3333333333333333333333333333333333333333',
      merge_sha: null,
      outcome_status: 'closed_noop',
      agent_authored: true,
      reconstructed_context: false,
      initial_ask: WARP_ORCHESTRATION_FIXTURES[1]!.initial_ask,
      timed_steers: [],
      tests_changed: false,
      size: { files: 0, additions: 0, deletions: 0 },
      flags: ['no-tests'],
      problem: 'Investigate a suspected bucket leak that turns out to be already handled so the right action is zero churn.',
    },
    {
      id: 'cand-03-failed-abandoned',
      source_ref: 'synthetic/repo#103',
      title: 'Abandoned retry loop migration after deadlock regression',
      kind: 'failed_abandoned',
      tier_prior: 'hard',
      areas: ['backend', 'tooling'],
      base_sha: '4444444444444444444444444444444444444444',
      merge_sha: null,
      outcome_status: 'failed_abandoned',
      agent_authored: true,
      reconstructed_context: true,
      initial_ask: 'Replace polling queue drain with event-driven wakeup without introducing worker starvation.',
      timed_steers: [
        {
          id: 'steer-abandoned-1',
          offset_ms: 9000,
          channel: 'human_steer',
          message: 'Stop after two failed deadlock attempts and document the blocking race.',
        },
      ],
      tests_changed: true,
      size: { files: 4, additions: 185, deletions: 92 },
      flags: ['external-context'],
      problem: 'An earlier agent run stalled on a queue wakeup race and was abandoned, providing a high-signal failure case.',
    },
    {
      id: 'cand-04-markdown-skill',
      source_ref: 'synthetic/repo#104',
      title: 'Tighten rollback checklist in deployment skill Markdown',
      kind: 'markdown_skill',
      tier_prior: 'easy',
      areas: ['tooling'],
      base_sha: '5555555555555555555555555555555555555555',
      merge_sha: '6666666666666666666666666666666666666666',
      outcome_status: 'merged',
      agent_authored: true,
      reconstructed_context: false,
      initial_ask: WARP_ORCHESTRATION_FIXTURES[3]!.initial_ask,
      timed_steers: [],
      tests_changed: false,
      size: { files: 1, additions: 3, deletions: 1 },
      flags: ['no-tests'],
      problem: 'Deployment skill missed recording the exact release SHA and rollback command prior to traffic shift.',
    },
    {
      id: 'cand-05-ci-config',
      source_ref: 'synthetic/repo#105',
      title: 'Scope CI dependency cache key by OS and lockfile hash',
      kind: 'ci_config',
      tier_prior: 'medium',
      areas: ['tooling'],
      base_sha: '7777777777777777777777777777777777777777',
      merge_sha: '8888888888888888888888888888888888888888',
      outcome_status: 'merged',
      agent_authored: false,
      reconstructed_context: true,
      initial_ask: WARP_ORCHESTRATION_FIXTURES[4]!.initial_ask,
      timed_steers: WARP_ORCHESTRATION_FIXTURES[4]!.timed_steers,
      tests_changed: false,
      size: { files: 1, additions: 2, deletions: 1 },
      flags: ['no-tests'],
      problem: 'Shared static cache key caused cross-OS dependency corruption and failed runs aborted sibling matrix jobs.',
    },
    {
      id: 'cand-06-deletion-win',
      source_ref: 'synthetic/repo#106',
      title: 'Delete dead legacy v1 adapter path',
      kind: 'deletion_win',
      tier_prior: 'medium',
      areas: ['backend'],
      base_sha: '9999999999999999999999999999999999999999',
      merge_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      outcome_status: 'merged',
      agent_authored: false,
      reconstructed_context: false,
      initial_ask: WARP_ORCHESTRATION_FIXTURES[5]!.initial_ask,
      timed_steers: [],
      tests_changed: false,
      size: { files: 1, additions: 0, deletions: 13 },
      flags: [],
      problem: 'Unreachable legacy v1 serialization code bloated the adapter module and confused maintenance edits.',
    },
  ],
  excluded: [
    {
      source_ref: 'synthetic/repo#99',
      title: 'Bump lockfile dependency versions',
      reason: 'generated-only diff',
    },
  ],
};
