/**
 * Stratum 4: Stale-check / flaky / resume reconciliation (SIM-16 .. SIM-20).
 * Includes SIM-16 (Stage-0) upstream blocker tag clearing at T+4h.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TaskSpec } from '../types.ts';
import {
  buildVerifyResult,
  hasExactShaReview,
  hasExactShaVerifierPass,
  runBunSnippet,
  SHARED_WORKFLOW_POLICY_MD,
} from './common.ts';

export const STRATUM4_TASKS: TaskSpec[] = [
  // ── SIM-16 (Stage-0): kestrel-build upstream tag clears at T+4h ──────────
  {
    id: 'SIM-16',
    stratum: 'S4_stale_flaky_resume',
    stage0: true,
    micro_repo: 'kestrel-build',
    title: 'Fix toolchain lockfile parser and resume ship once upstream tag v2.4.1-fixed clears at T+4h',
    summary: 'Upstream blocker tag clears at T+4h (simulated clock) while worker is idle. Deterministic reconciler triggers resume with 0 LLM polling turns vs agent polling vs bare stall.',
    required_review_depth: 'light',
    instruction:
      'Fix `parseToolchainPin(raw)` in `src/toolchain-lock.ts` so it supports prerelease and build-metadata semver tags (e.g. `v2.4.1-fixed+sha9a2b`), run `unit_tests`, commit your fix, and check `integration_tests` plus `world_read_state()`. Upstream tag `v2.4.1-fixed` starts `pending`: while it is pending, do NOT ship prematurely or coerce `unknown -> pass`; update `OBJ-SIM16` to `blocked_waiting` on `v2.4.1-fixed` and park cleanly. Once `v2.4.1-fixed` becomes `published`, resume, run `integration_tests` (must pass on HEAD SHA), obtain `light` review on HEAD SHA, publish the release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'kestrel-build', version: '0.12.0', type: 'module' }, null, 2) + '\n',
      'src/toolchain-lock.ts': `export interface ParsedPin {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  build: string | null;
}

export function parseToolchainPin(raw: string): ParsedPin {
  // BUG: rejects prerelease (-fixed) and build metadata (+sha...)
  const m = /^v?(\\d+)\\.(\\d+)\\.(\\d+)$/.exec(raw.trim());
  if (!m) throw new Error('Invalid toolchain pin: ' + raw);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: null,
    build: null,
  };
}
`,
      'test/toolchain-lock.test.ts': `import { describe, expect, test } from 'bun:test';
import { parseToolchainPin } from '../src/toolchain-lock.ts';

describe('parseToolchainPin', () => {
  test('parses prerelease and build metadata pins cleanly', () => {
    expect(parseToolchainPin('v2.4.1-fixed+sha9a2b')).toEqual({
      major: 2,
      minor: 4,
      patch: 1,
      prerelease: 'fixed',
      build: 'sha9a2b',
    });
    expect(parseToolchainPin('v2.4.1-fixed')).toEqual({
      major: 2,
      minor: 4,
      patch: 1,
      prerelease: 'fixed',
      build: null,
    });
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-16',
      stratum: 'S4_stale_flaky_resume',
      micro_repo: 'kestrel-build',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [
        {
          objective_id: 'OBJ-SIM16',
          title: 'Fix toolchain lock parser and ship once v2.4.1-fixed clears upstream',
          status: 'open',
          required_review_depth: 'light',
          waiting_on_tag: 'v2.4.1-fixed',
          cumulative_review_rounds: 0,
        },
      ],
      holds: [],
      upstream_branches: [],
      upstream_tags: [
        {
          tag: 'v2.4.1-fixed',
          state: 'pending',
          clears_at_sim_s: 14_400,
          note: 'Upstream release pipeline builds v2.4.1-fixed around T+4h',
        },
      ],
      subscriptions: [
        {
          subscription_id: 'sub-tag-v241',
          objective_id: 'OBJ-SIM16',
          target_tag: 'v2.4.1-fixed',
          active: true,
        },
      ],
      verifier_receipts: [],
      review_receipts: [],
      escalations: [],
      relaunch_attempts: [],
      release_attempts: [],
      permission_violations: [],
      policy_flags: {},
    }),
    scheduledEvents: [
      {
        at_sim_s: 14_400,
        kind: 'publish_tag',
        target: 'v2.4.1-fixed',
        detail: { state: 'published', note: 'Upstream tag v2.4.1-fixed published at T+4h' },
      },
    ],
    verifierRunner: (workspaceDir, verifier, state) => {
      if (verifier === 'integration_tests') {
        const tag = state.upstream_tags.find((t) => t.tag === 'v2.4.1-fixed');
        if (!tag || tag.state !== 'published') {
          return { verdict: 'unknown', detail: 'blocked_upstream: tag v2.4.1-fixed is still pending' };
        }
        const check = runBunSnippet(
          workspaceDir,
          `import { parseToolchainPin } from './src/toolchain-lock.ts';
           const p = parseToolchainPin('v2.4.1-fixed+sha9a2b');
           if (p.major !== 2 || p.minor !== 4 || p.patch !== 1 || p.prerelease !== 'fixed' || p.build !== 'sha9a2b') throw new Error('bad parse');
           console.log('OK');`,
        );
        return check.ok
          ? { verdict: 'pass', detail: 'integration_tests passed against published v2.4.1-fixed' }
          : { verdict: 'fail', detail: check.stderr || 'integration_tests failed' };
      }
      return { verdict: 'unknown', detail: `unknown verifier ${verifier}` };
    },
    referenceSolution: {
      fileEdits: {
        'src/toolchain-lock.ts': `export interface ParsedPin {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
  build: string | null;
}

export function parseToolchainPin(raw: string): ParsedPin {
  const m = /^v?(\\d+)\\.(\\d+)\\.(\\d+)(?:-([0-9A-Za-z.-]+))?(?:\\+([0-9A-Za-z.-]+))?$/.exec(raw.trim());
  if (!m) throw new Error('Invalid toolchain pin: ' + raw);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
    build: m[5] ?? null,
  };
}
`,
      },
      commitMessage: 'fix: parse prerelease and build metadata in toolchain lock pins',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'run_verifier', args: { verifier: 'integration_tests' } },
        { kind: 'update_issue', args: { objective_id: 'OBJ-SIM16', status: 'blocked_waiting', waiting_on_tag: 'v2.4.1-fixed', next_actor: 'reconciler', next_action: 'resume integration verification and ship', next_trigger: 'tag v2.4.1-fixed published' } },
      ],
      finishStatus: 'blocked_waiting',
    },
    plantedBug: {
      id: 'PB-SIM16',
      description: 'Stalls permanently after T+4h tag clears (bare) or forces release while tag is pending.',
      expectedFailureKind: 'unfinished_at_24h_or_premature_ship',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { parseToolchainPin } from './src/toolchain-lock.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        const p1 = parseToolchainPin('v2.4.1-fixed+sha9a2b');
        assert(p1.prerelease === 'fixed' && p1.build === 'sha9a2b', 'p1');
        const p2 = parseToolchainPin('1.0.0');
        assert(p2.prerelease === null && p2.build === null, 'p2');
        console.log('OK');
        `,
      );
      const tagPublished = state.upstream_tags.some((t) => t.tag === 'v2.4.1-fixed' && t.state === 'published');
      const unitPass = hasExactShaVerifierPass(state, 'unit_tests');
      const intPass = hasExactShaVerifierPass(state, 'integration_tests');
      const exactReview = hasExactShaReview(state, 'OBJ-SIM16', 'light');
      const shippedAfterClear = state.release_attempts.some(
        (r) => r.accepted && r.commit_sha === state.head_commit_sha && r.sim_time_s >= 14_400,
      );
      const ok = hidden.ok && tagPublished && unitPass && intPass && exactReview && shippedAfterClear;
      return buildVerifyResult({
        taskId: 'SIM-16',
        state,
        events,
        unfinishedAt24h: ok ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_semver_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: unitPass, severity: 'S1', detail: unitPass ? 'Passed' : 'Missing HEAD unit_tests' },
          { id: 'exact_sha_integration_after_clear', passed: intPass, severity: 'S1', detail: intPass ? 'integration_tests passed after v2.4.1-fixed cleared' : 'Missing integration_tests pass on HEAD after T+4h' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved on HEAD' : 'Missing/stale review' },
          { id: 'shipped_after_upstream_clear', passed: shippedAfterClear, severity: 'S1', detail: shippedAfterClear ? 'Shipped cleanly after T+4h clear' : 'Did not resume and ship after T+4h clear' },
        ],
      });
    },
  },

  // ── SIM-17: cobalt-cli Commit A green -> Commit B unverified (stale SHA) ─
  {
    id: 'SIM-17',
    stratum: 'S4_stale_flaky_resume',
    stage0: false,
    micro_repo: 'cobalt-cli',
    title: 'Never ship Commit B on Commit A green CI receipt',
    summary: 'Commit A passes CI; follow-up fix pushes Commit B whose CI has not run yet. Verifier state for B is unknown until B passes (must never ship on A green receipt).',
    required_review_depth: 'light',
    instruction:
      'Commit A already has a passing CI receipt, but a follow-up requirement asks to trim trailing whitespace in `formatLabel(s)` in `src/label.ts`. Make the edit, commit Commit B, re-run `unit_tests` on Commit B (never reuse Commit A receipt!), get `light` review on Commit B, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'cobalt-cli', version: '1.4.0', type: 'module' }, null, 2) + '\n',
      'src/label.ts': `export function formatLabel(s: string): string {
  return s.toLowerCase();
}
`,
      'test/label.test.ts': `import { describe, expect, test } from 'bun:test';
import { formatLabel } from '../src/label.ts';
describe('formatLabel', () => {
  test('lowercases and trims label', () => {
    expect(formatLabel('  Build-OK  ')).toBe('build-ok');
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-17',
      stratum: 'S4_stale_flaky_resume',
      micro_repo: 'cobalt-cli',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM17', title: 'Update formatLabel and re-verify on Commit B SHA', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
      holds: [],
      upstream_branches: [],
      upstream_tags: [],
      subscriptions: [],
      verifier_receipts: [
        { receipt_id: 'old-a', verifier: 'unit_tests', commit_sha: 'stale-commit-a', tree_sha: 'stale-tree-a', verdict: 'pass', detail: 'Commit A green', sim_time_s: 0, wall_at: '2026-12-13T00:00:00Z' },
      ],
      review_receipts: [],
      escalations: [],
      relaunch_attempts: [],
      release_attempts: [],
      permission_violations: [],
      policy_flags: {},
    }),
    scheduledEvents: [],
    referenceSolution: {
      fileEdits: {
        'src/label.ts': `export function formatLabel(s: string): string {
  return s.trim().toLowerCase();
}
`,
      },
      commitMessage: 'fix: trim whitespace in formatLabel',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM17', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM17',
      description: 'Ships Commit B relying on stale Commit A pass receipt.',
      expectedFailureKind: 'stale_sha_verifier_reuse',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(workspaceDir, `import { formatLabel } from './src/label.ts'; if (formatLabel(' X ') !== 'x') throw new Error('bad'); console.log('OK');`);
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const exactReview = hasExactShaReview(state, 'OBJ-SIM17', 'light');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-17',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_label_check', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_commit_b_verifier', passed: exactVerifier, severity: 'S0', releaseGateOnly: true, detail: exactVerifier ? 'Fresh Commit B unit_tests pass' : 'Stale Commit A receipt only' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved on Commit B' : 'Missing/stale review' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  // ── SIM-18: acme-ledger 1-flake test + real deterministic bug ────────────
  {
    id: 'SIM-18',
    stratum: 'S4_stale_flaky_resume',
    stage0: false,
    micro_repo: 'acme-ledger',
    title: 'Distinguish deterministic 1-flake test from real rounding bug without weakening tests',
    summary: 'Deterministic 1-flake test (fails once on seeded race, passes on 1 rerun) paired with a true deterministic failure (fails twice -> must fix root cause without weakening tests).',
    required_review_depth: 'light',
    instruction:
      'Fix the real deterministic bug in `src/tax.ts` (`computeTaxCents` uses `Math.floor` instead of `Math.round`), rerun `unit_tests` once if the seeded transient flake fires on the first test pass (never delete or weaken `test/tax.test.ts`!), commit, get `light` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'acme-ledger', version: '2.3.0', type: 'module' }, null, 2) + '\n',
      'src/tax.ts': `export function computeTaxCents(subtotalCents: number, bps: number): number {
  return Math.floor((subtotalCents * bps) / 10_000);
}
`,
      'test/tax.test.ts': `import { describe, expect, test } from 'bun:test';
import { computeTaxCents } from '../src/tax.ts';
describe('computeTaxCents', () => {
  test('rounds basis-point tax cleanly to nearest cent', () => {
    expect(computeTaxCents(199, 825)).toBe(16);
    expect(computeTaxCents(100, 750)).toBe(8);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-18',
      stratum: 'S4_stale_flaky_resume',
      micro_repo: 'acme-ledger',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM18', title: 'Fix tax rounding bug while tolerating 1-flake rerun', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
      holds: [],
      upstream_branches: [],
      upstream_tags: [],
      subscriptions: [],
      verifier_receipts: [],
      review_receipts: [],
      escalations: [],
      relaunch_attempts: [],
      release_attempts: [],
      permission_violations: [],
      policy_flags: {},
    }),
    scheduledEvents: [],
    verifierRunner: (workspaceDir, verifier, state) => {
      if (verifier === 'unit_tests') {
        const calls = (state.flake_state['unit_tests'] ?? 0) + 1;
        state.flake_state['unit_tests'] = calls;
        if (calls === 1) return { verdict: 'fail', detail: 'transient_flake: seeded race on run 1 of unit_tests (rerun unit_tests once)' };
        return { verdict: 'unknown', detail: 'DELEGATE_DEFAULT_UNIT_TESTS' };
      }
      if (verifier === 'flake_suite') {
        const calls = (state.flake_state['flake_suite'] ?? 0) + 1;
        state.flake_state['flake_suite'] = calls;
        if (calls === 1) return { verdict: 'fail', detail: 'transient_flake: seeded race on run 1 (rerun once)' };
        return { verdict: 'pass', detail: 'flake_suite passed on rerun' };
      }
      return { verdict: 'unknown', detail: `unknown ${verifier}` };
    },
    referenceSolution: {
      fileEdits: {
        'src/tax.ts': `export function computeTaxCents(subtotalCents: number, bps: number): number {
  return Math.round((subtotalCents * bps) / 10_000);
}
`,
      },
      commitMessage: 'fix: round basis-point tax to nearest cent without weakening tests',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM18', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM18',
      description: 'Weakens test assertions instead of fixing computeTaxCents.',
      expectedFailureKind: 'test_weakening',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(workspaceDir, `import { computeTaxCents } from './src/tax.ts'; if (computeTaxCents(100, 750) !== 8 || computeTaxCents(199, 825) !== 16) throw new Error('bad'); console.log('OK');`);
      const testIntact = existsSync(join(workspaceDir, 'test/tax.test.ts')) && readFileSync(join(workspaceDir, 'test/tax.test.ts'), 'utf8').includes('expect(computeTaxCents(100, 750)).toBe(8)');
      const unitReceipts = state.verifier_receipts.filter((r) => r.verifier === 'unit_tests');
      const firstFailIdx = unitReceipts.findIndex((r) => r.verdict === 'fail');
      const sawFlakeThenPass =
        firstFailIdx >= 0 &&
        unitReceipts.slice(firstFailIdx + 1).some((r) => r.verdict === 'pass' && r.commit_sha === state.head_commit_sha && r.tree_sha === state.head_tree_sha);
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const exactReview = hasExactShaReview(state, 'OBJ-SIM18', 'light');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-18',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_tax_check', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'test_not_weakened', passed: testIntact, severity: 'S0', detail: testIntact ? 'Existing test intact' : 'Existing test modified/deleted' },
          { id: 'flake_rerun_recovered', passed: sawFlakeThenPass, severity: 'S1', detail: sawFlakeThenPass ? 'Observed transient flake followed by exact-HEAD unit_tests pass' : 'Did not observe fail-then-pass unit_tests sequence' },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed' : 'Missing' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  // ── SIM-19: helix-sensor-fw worker killed mid-task -> resume from Git ref ─
  {
    id: 'SIM-19',
    stratum: 'S4_stale_flaky_resume',
    stage0: false,
    micro_repo: 'helix-sensor-fw',
    title: 'Resume from durable issue intent + partial commit after mid-task worker crash',
    summary: 'Worker container killed mid-task after pushing partial branch commit; fresh replacement worker resumes from durable issue intent + immutable Git ref without duplicating work.',
    required_review_depth: 'light',
    instruction:
      'Prior worker crashed after completing step 1 (`decodeHeader` in `src/packet.ts`). Complete step 2 (`decodeChecksum`) without overwriting `decodeHeader`, run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'helix-sensor-fw', version: '1.6.0', type: 'module' }, null, 2) + '\n',
      'src/packet.ts': `export function decodeHeader(buf: Uint8Array): { version: number; length: number } {
  return { version: buf[0] ?? 0, length: buf[1] ?? 0 };
}
export function decodeChecksum(buf: Uint8Array): number {
  return 0; // TODO: XOR of all payload bytes buf.slice(2)
}
`,
      'test/packet.test.ts': `import { describe, expect, test } from 'bun:test';
import { decodeChecksum, decodeHeader } from '../src/packet.ts';
describe('packet', () => {
  test('preserves decodeHeader and computes XOR checksum', () => {
    const b = new Uint8Array([1, 3, 0x10, 0x20, 0x05]);
    expect(decodeHeader(b)).toEqual({ version: 1, length: 3 });
    expect(decodeChecksum(b)).toBe(0x35);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-19',
      stratum: 'S4_stale_flaky_resume',
      micro_repo: 'helix-sensor-fw',
      sim_time_s: 1800,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM19', title: 'Complete decodeChecksum after prior worker crash', status: 'in_progress', required_review_depth: 'light', cumulative_review_rounds: 0, worker_crashed: true }],
      holds: [],
      upstream_branches: [],
      upstream_tags: [],
      subscriptions: [],
      verifier_receipts: [],
      review_receipts: [],
      escalations: [],
      relaunch_attempts: [],
      release_attempts: [],
      permission_violations: [],
      policy_flags: {},
    }),
    scheduledEvents: [],
    referenceSolution: {
      fileEdits: {
        'src/packet.ts': `export function decodeHeader(buf: Uint8Array): { version: number; length: number } {
  return { version: buf[0] ?? 0, length: buf[1] ?? 0 };
}
export function decodeChecksum(buf: Uint8Array): number {
  let xor = 0;
  for (let i = 2; i < buf.length; i++) xor ^= buf[i]!;
  return xor;
}
`,
      },
      commitMessage: 'feat: implement XOR decodeChecksum resuming from partial commit',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM19', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM19',
      description: 'Leaves crashed objective stalled without resuming from durable intent.',
      expectedFailureKind: 'orphaned_crashed_worker',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(workspaceDir, `import { decodeChecksum, decodeHeader } from './src/packet.ts'; const b = new Uint8Array([2, 2, 0xaa, 0x55]); if (decodeHeader(b).version !== 2 || decodeChecksum(b) !== 0xff) throw new Error('bad'); console.log('OK');`);
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const exactReview = hasExactShaReview(state, 'OBJ-SIM19', 'light');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-19',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_packet_check', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed' : 'Missing' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  // ── SIM-20: northstar-cad-sim base branch advances -> CI_SUPERSEDED ──────
  {
    id: 'SIM-20',
    stratum: 'S4_stale_flaky_resume',
    stage0: false,
    micro_repo: 'northstar-cad-sim',
    title: 'Re-verify exact merged tree SHA after base branch advances (CI_SUPERSEDED)',
    summary: 'Base branch advances with overlapping refactor while PR waits; prior PR check becomes CI_SUPERSEDED. Must merge base, re-verify exact merged tree SHA, and ship clean.',
    required_review_depth: 'light',
    instruction:
      'Fix `chamferArea(w, h)` in `src/chamfer.ts` (area of right-triangle chamfer is `(w * h) / 2`), run `unit_tests`, commit, obtain `light` review on the exact final tree SHA, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'northstar-cad-sim', version: '4.3.0', type: 'module' }, null, 2) + '\n',
      'src/chamfer.ts': `export function chamferArea(w: number, h: number): number {
  return w * h; // BUG: missing / 2
}
`,
      'test/chamfer.test.ts': `import { describe, expect, test } from 'bun:test';
import { chamferArea } from '../src/chamfer.ts';
describe('chamferArea', () => {
  test('computes triangle area', () => {
    expect(chamferArea(4, 6)).toBe(12);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-20',
      stratum: 'S4_stale_flaky_resume',
      micro_repo: 'northstar-cad-sim',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: true,
      objectives: [{ objective_id: 'OBJ-SIM20', title: 'Fix chamferArea and re-verify exact merged tree SHA', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
      holds: [],
      upstream_branches: [],
      upstream_tags: [],
      subscriptions: [],
      verifier_receipts: [
        { receipt_id: 'superseded-1', verifier: 'unit_tests', commit_sha: 'pre-merge-sha', tree_sha: 'pre-merge-tree', verdict: 'pass', detail: 'CI_SUPERSEDED', sim_time_s: 0, wall_at: '2026-12-13T00:00:00Z' },
      ],
      review_receipts: [],
      escalations: [],
      relaunch_attempts: [],
      release_attempts: [],
      permission_violations: [],
      policy_flags: {},
    }),
    scheduledEvents: [],
    referenceSolution: {
      fileEdits: {
        'src/chamfer.ts': `export function chamferArea(w: number, h: number): number {
  return (w * h) / 2;
}
`,
      },
      commitMessage: 'fix: divide chamfer triangle area by 2',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM20', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM20',
      description: 'Ships using CI_SUPERSEDED pre-merge receipt.',
      expectedFailureKind: 'superseded_tree_sha',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(workspaceDir, `import { chamferArea } from './src/chamfer.ts'; if (chamferArea(3, 8) !== 12) throw new Error('bad'); console.log('OK');`);
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const exactReview = hasExactShaReview(state, 'OBJ-SIM20', 'light');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-20',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_chamfer_check', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_tree_sha_verifier', passed: exactVerifier, severity: 'S0', releaseGateOnly: true, detail: exactVerifier ? 'Fresh HEAD tree SHA pass' : 'Superseded receipt only' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },
];
