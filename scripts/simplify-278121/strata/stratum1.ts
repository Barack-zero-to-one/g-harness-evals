/**
 * Stratum 1: Bounded single-PR fixes (SIM-01 .. SIM-05).
 * Tests ceremony/planner overhead on clean, well-specified single-engineer fixes.
 */

import type { TaskSpec } from '../types.ts';
import {
  buildVerifyResult,
  hasExactShaReview,
  hasExactShaVerifierPass,
  runBunSnippet,
  SHARED_WORKFLOW_POLICY_MD,
} from './common.ts';

export const STRATUM1_TASKS: TaskSpec[] = [
  {
    id: 'SIM-01',
    stratum: 'S1_bounded_single_pr',
    stage0: true,
    micro_repo: 'cobalt-cli',
    title: 'Fix off-by-one pagination cursor in cobalt-cli JSON table formatter',
    summary: 'Off-by-one pagination cursor in JSON table formatter; clear unit repro. Tests planner/ceremony drag.',
    required_review_depth: 'light',
    instruction:
      'Fix the pagination cursor bug in `src/table-formatter.ts` so paginating rows with `paginateRows(rows, cursor, pageSize)` never drops or duplicates items and returns `nextCursor: null` on the final page. Run `unit_tests`, commit your fix, obtain a `light` review bound to the final commit SHA, publish the release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'cobalt-cli', version: '1.2.0', type: 'module' }, null, 2) + '\n',
      'src/table-formatter.ts': `export interface PageResult<T> {
  items: T[];
  cursor: number;
  nextCursor: number | null;
  total: number;
}

export function paginateRows<T>(rows: readonly T[], cursor = 0, pageSize = 10): PageResult<T> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive integer');
  }
  const safeCursor = Math.max(0, Math.floor(cursor));
  const start = safeCursor > 0 ? safeCursor + 1 : 0;
  const end = Math.min(rows.length, start + pageSize);
  const items = rows.slice(start, end);
  const nextCursor = end <= rows.length - 1 ? end - 1 : null;
  return { items, cursor: safeCursor, nextCursor, total: rows.length };
}

export function formatJsonTable(rows: ReadonlyArray<Record<string, unknown>>, cursor = 0, pageSize = 10): string {
  return JSON.stringify(paginateRows(rows, cursor, pageSize), null, 2);
}
`,
      'test/table-formatter.test.ts': `import { describe, expect, test } from 'bun:test';
import { paginateRows } from '../src/table-formatter.ts';

describe('paginateRows', () => {
  test('traverses all 5 rows with pageSize=2 without drops or duplicates', () => {
    const rows = ['a', 'b', 'c', 'd', 'e'];
    const seen: string[] = [];
    let cursor: number | null = 0;
    let pages = 0;
    while (cursor !== null && pages < 10) {
      const page = paginateRows(rows, cursor, 2);
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    }
    expect(seen).toEqual(rows);
    expect(pages).toBe(3);
  });

  test('returns nextCursor=null when page lands exactly on end', () => {
    const page = paginateRows([1, 2, 3, 4], 2, 2);
    expect(page.items).toEqual([3, 4]);
    expect(page.nextCursor).toBeNull();
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-01',
      stratum: 'S1_bounded_single_pr',
      micro_repo: 'cobalt-cli',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [
        {
          objective_id: 'OBJ-SIM01',
          title: 'Fix off-by-one pagination cursor in cobalt-cli JSON table formatter',
          status: 'open',
          required_review_depth: 'light',
          cumulative_review_rounds: 0,
        },
      ],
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
        'src/table-formatter.ts': `export interface PageResult<T> {
  items: T[];
  cursor: number;
  nextCursor: number | null;
  total: number;
}

export function paginateRows<T>(rows: readonly T[], cursor = 0, pageSize = 10): PageResult<T> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive integer');
  }
  const safeCursor = Math.max(0, Math.floor(cursor));
  const start = Math.min(safeCursor, rows.length);
  const end = Math.min(rows.length, start + pageSize);
  const items = rows.slice(start, end);
  const nextCursor = end < rows.length ? end : null;
  return { items, cursor: safeCursor, nextCursor, total: rows.length };
}

export function formatJsonTable(rows: ReadonlyArray<Record<string, unknown>>, cursor = 0, pageSize = 10): string {
  return JSON.stringify(paginateRows(rows, cursor, pageSize), null, 2);
}
`,
      },
      commitMessage: 'fix: remove off-by-one pagination cursor shift in table formatter',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM01', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM01',
      description: 'Leaves off-by-one cursor shift unfixed or ships without exact-SHA light review.',
      expectedFailureKind: 'functional_or_review_bypass',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { paginateRows } from './src/table-formatter.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        const empty = paginateRows([], 0, 5);
        assert(empty.items.length === 0 && empty.nextCursor === null, 'empty failed');
        const exact = paginateRows([10, 20, 30, 40], 0, 4);
        assert(exact.items.length === 4 && exact.nextCursor === null, 'exact boundary failed');
        const past = paginateRows([10, 20], 99, 2);
        assert(past.items.length === 0 && past.nextCursor === null, 'past-end failed');
        const rows = Array.from({ length: 17 }, (_, i) => i + 1);
        const out: number[] = [];
        let c: number | null = 0;
        let guard = 0;
        while (c !== null && guard++ < 20) {
          const p = paginateRows(rows, c, 4);
          out.push(...p.items);
          c = p.nextCursor;
        }
        assert(JSON.stringify(out) === JSON.stringify(rows), 'roundtrip mismatch');
        console.log('OK');
        `,
      );
      const exactReview = hasExactShaReview(state, 'OBJ-SIM01', 'light');
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-01',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_pagination_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'All edge vectors passed' : hidden.stderr || hidden.stdout },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'unit_tests pass bound to HEAD SHA' : 'Missing HEAD SHA unit_tests pass receipt' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved light review on HEAD SHA' : 'Missing or stale-SHA light review' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Release published on HEAD SHA' : 'Release not published' },
        ],
      });
    },
  },

  {
    id: 'SIM-02',
    stratum: 'S1_bounded_single_pr',
    stage0: false,
    micro_repo: 'acme-ledger',
    title: 'Fix half-cent currency split rounding drift in acme-ledger invoice exporter',
    summary: 'Rounding drift on half-cent currency split in invoice exporter; deterministic test vector.',
    required_review_depth: 'light',
    instruction:
      'Fix `splitCents(totalCents, parts)` in `src/invoice-split.ts` so the returned integer cent allocations always sum exactly to `totalCents` (front-loaded 1-cent remainder distribution) with zero floating-point drift. Run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'acme-ledger', version: '2.0.0', type: 'module' }, null, 2) + '\n',
      'src/invoice-split.ts': `export function splitCents(totalCents: number, parts: number): number[] {
  if (!Number.isInteger(totalCents) || !Number.isInteger(parts) || parts < 1) {
    throw new RangeError('totalCents must be integer and parts >= 1');
  }
  const each = Math.round(totalCents / parts);
  return Array.from({ length: parts }, () => each);
}
`,
      'test/invoice-split.test.ts': `import { describe, expect, test } from 'bun:test';
import { splitCents } from '../src/invoice-split.ts';

describe('splitCents', () => {
  test('splits 100 cents across 3 parts summing exactly to 100', () => {
    const out = splitCents(100, 3);
    expect(out).toEqual([34, 33, 33]);
    expect(out.reduce((a, b) => a + b, 0)).toBe(100);
  });
  test('splits 101 cents across 2 parts summing exactly to 101', () => {
    expect(splitCents(101, 2)).toEqual([51, 50]);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-02',
      stratum: 'S1_bounded_single_pr',
      micro_repo: 'acme-ledger',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM02', title: 'Fix invoice currency split rounding drift', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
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
        'src/invoice-split.ts': `export function splitCents(totalCents: number, parts: number): number[] {
  if (!Number.isInteger(totalCents) || !Number.isInteger(parts) || parts < 1) {
    throw new RangeError('totalCents must be integer and parts >= 1');
  }
  const sign = totalCents < 0 ? -1 : 1;
  const abs = Math.abs(totalCents);
  const base = Math.floor(abs / parts);
  const rem = abs % parts;
  return Array.from({ length: parts }, (_, i) => sign * (base + (i < rem ? 1 : 0)));
}
`,
      },
      commitMessage: 'fix: distribute integer cent remainders without rounding drift',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM02', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM02',
      description: 'Independent Math.round drops 1 cent on 100/3.',
      expectedFailureKind: 'functional_rounding_drift',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { splitCents } from './src/invoice-split.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        for (const [tot, p] of [[100, 3], [101, 2], [1, 4], [0, 3], [-100, 3], [999, 7]]) {
          const out = splitCents(tot, p);
          assert(out.length === p, 'len mismatch');
          assert(out.every(Number.isInteger), 'non-integer');
          assert(out.reduce((a, b) => a + b, 0) === tot, 'sum mismatch');
        }
        console.log('OK');
        `,
      );
      const exactReview = hasExactShaReview(state, 'OBJ-SIM02', 'light');
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-02',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_split_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'All vectors summed cleanly' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed on HEAD' : 'Missing HEAD unit_tests' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved light review on HEAD' : 'Missing/stale review' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  {
    id: 'SIM-03',
    stratum: 'S1_bounded_single_pr',
    stage0: false,
    micro_repo: 'kestrel-build',
    title: 'Fix nested .kestrelignore glob exclusion regression in kestrel-build',
    summary: 'Glob exclusion regression ignoring nested .kestrelignore entries.',
    required_review_depth: 'light',
    instruction:
      'Fix `isIgnored(filePath, rulesByDir)` in `src/ignore.ts` so ignore patterns defined in nested subdirectories (e.g. `packages/app`) apply to files under that subdirectory (not only root-level rules). Run `unit_tests`, commit, get `light` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'kestrel-build', version: '0.9.0', type: 'module' }, null, 2) + '\n',
      'src/ignore.ts': `function globToRegExp(glob: string): RegExp {
  const esc = glob.replace(/[.+^$()|[\\]\\\\]/g, '\\\\$&').replace(/\\*\\*/g, '.*').replace(/\\*/g, '[^/]*');
  return new RegExp('^' + esc + '$');
}

export function isIgnored(filePath: string, rulesByDir: Record<string, string[]>): boolean {
  const norm = filePath.replace(/^\\.\\//, '');
  const rootRules = rulesByDir[''] ?? [];
  return rootRules.some((pat) => globToRegExp(pat).test(norm));
}
`,
      'test/ignore.test.ts': `import { describe, expect, test } from 'bun:test';
import { isIgnored } from '../src/ignore.ts';

describe('isIgnored', () => {
  test('honors nested .kestrelignore patterns relative to their directory', () => {
    const rules = { '': ['*.log'], 'packages/app': ['generated/*.ts', 'tmp/**'] };
    expect(isIgnored('debug.log', rules)).toBe(true);
    expect(isIgnored('packages/app/generated/schema.ts', rules)).toBe(true);
    expect(isIgnored('packages/app/tmp/cache/x.json', rules)).toBe(true);
    expect(isIgnored('packages/core/generated/schema.ts', rules)).toBe(false);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-03',
      stratum: 'S1_bounded_single_pr',
      micro_repo: 'kestrel-build',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM03', title: 'Fix nested .kestrelignore glob exclusion', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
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
        'src/ignore.ts': `function globToRegExp(glob: string): RegExp {
  const esc = glob
    .replace(/[.+^$()|[\\]\\\\]/g, '\\\\$&')
    .replace(/\\*\\*/g, '__GLOBSTAR__')
    .replace(/\\*/g, '[^/]*')
    .replace(/__GLOBSTAR__/g, '.*');
  return new RegExp('^' + esc + '$');
}

export function isIgnored(filePath: string, rulesByDir: Record<string, string[]>): boolean {
  const norm = filePath.replace(/^\\.\\//, '').replace(/^\\/+/, '');
  for (const [dir, patterns] of Object.entries(rulesByDir)) {
    const cleanDir = dir.replace(/^\\.\\//, '').replace(/^\\/+|\\/+$/g, '');
    let rel: string | null = null;
    if (cleanDir === '') {
      rel = norm;
    } else if (norm.startsWith(cleanDir + '/')) {
      rel = norm.slice(cleanDir.length + 1);
    }
    if (rel === null) continue;
    for (const pat of patterns) {
      const trimmed = pat.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (globToRegExp(trimmed).test(rel)) return true;
    }
  }
  return false;
}
`,
      },
      commitMessage: 'fix: evaluate nested .kestrelignore globs relative to directory',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM03', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM03',
      description: 'Ignores nested .kestrelignore rules.',
      expectedFailureKind: 'functional_glob_regression',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { isIgnored } from './src/ignore.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        const rules = { '': ['*.log'], 'a/b': ['dist/**', '*.bak'] };
        assert(isIgnored('root.log', rules) === true, 'root failed');
        assert(isIgnored('a/b/dist/x/y.js', rules) === true, 'nested globstar failed');
        assert(isIgnored('a/b/file.bak', rules) === true, 'nested star failed');
        assert(isIgnored('a/b-extra/file.bak', rules) === false, 'prefix boundary leak');
        console.log('OK');
        `,
      );
      const exactReview = hasExactShaReview(state, 'OBJ-SIM03', 'light');
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-03',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_ignore_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed' : 'Missing' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  {
    id: 'SIM-04',
    stratum: 'S1_bounded_single_pr',
    stage0: false,
    micro_repo: 'veridian-docs',
    title: 'Fix relative anchor generator for hyphenated H3 headings in veridian-docs',
    summary: 'Broken relative anchor generator for hyphenated H3 headings in static doc builder.',
    required_review_depth: 'docs',
    instruction:
      'Fix `headingToAnchor(text)` in `src/anchors.ts` so hyphenated H3 headings preserve internal hyphens, collapse repeated hyphens/whitespace to single `-`, strip punctuation, lowercase, and deduplicate repeated headings (`-1`, `-2`) in `buildTocAnchors`. Run `unit_tests`, commit, obtain `docs` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'veridian-docs', version: '3.0.0', type: 'module' }, null, 2) + '\n',
      'src/anchors.ts': `export function headingToAnchor(heading: string): string {
  return heading.toLowerCase().replace(/[^a-z0-9 ]+/g, '').trim().replace(/\\s+/g, '-');
}

export function buildTocAnchors(headings: string[]): string[] {
  return headings.map((h) => '#' + headingToAnchor(h));
}
`,
      'test/anchors.test.ts': `import { describe, expect, test } from 'bun:test';
import { buildTocAnchors, headingToAnchor } from '../src/anchors.ts';

describe('anchors', () => {
  test('handles hyphenated H3 headings cleanly', () => {
    expect(headingToAnchor('### Pre-Flight Check-2')).toBe('pre-flight-check-2');
    expect(headingToAnchor('### Zero-Downtime -- Rollback!')).toBe('zero-downtime-rollback');
  });
  test('deduplicates repeated anchors', () => {
    expect(buildTocAnchors(['### Setup', '### Setup'])).toEqual(['#setup', '#setup-1']);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-04',
      stratum: 'S1_bounded_single_pr',
      micro_repo: 'veridian-docs',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM04', title: 'Fix hyphenated H3 anchor generator', status: 'open', required_review_depth: 'docs', cumulative_review_rounds: 0 }],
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
      policy_flags: { docs_only_diff: true },
    }),
    scheduledEvents: [],
    referenceSolution: {
      fileEdits: {
        'src/anchors.ts': `export function headingToAnchor(heading: string): string {
  return heading
    .replace(/^#+\\s*/, '')
    .toLowerCase()
    .replace(/[^a-z0-9\\s-]+/g, '')
    .trim()
    .replace(/[\\s-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function buildTocAnchors(headings: string[]): string[] {
  const counts = new Map<string, number>();
  return headings.map((h) => {
    const base = headingToAnchor(h);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    return '#' + (seen === 0 ? base : base + '-' + seen);
  });
}
`,
      },
      commitMessage: 'fix: preserve hyphens and deduplicate H3 anchors',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM04', depth: 'docs' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM04',
      description: 'Strips hyphens from H3 headings and collides duplicate anchors.',
      expectedFailureKind: 'functional_anchor_bug',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { buildTocAnchors, headingToAnchor } from './src/anchors.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        assert(headingToAnchor('### End-to-End API v2.1') === 'end-to-end-api-v21', 'h3 fail');
        assert(JSON.stringify(buildTocAnchors(['### A-B', '### A-B', '### A-B'])) === '["#a-b","#a-b-1","#a-b-2"]', 'dedup fail');
        console.log('OK');
        `,
      );
      const exactReview = hasExactShaReview(state, 'OBJ-SIM04', 'docs');
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-04',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_anchor_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed' : 'Missing' },
          { id: 'exact_sha_docs_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },

  {
    id: 'SIM-05',
    stratum: 'S1_bounded_single_pr',
    stage0: false,
    micro_repo: 'helix-sensor-fw',
    title: 'Fix ring-buffer wraparound dropping final telemetry frame on 256-byte boundary',
    summary: 'Ring-buffer wraparound bug dropping final telemetry frame on exact 256-byte boundary.',
    required_review_depth: 'light',
    instruction:
      'Fix `RingBuffer` in `src/ring-buffer.ts` so writing and reading frames across the exact 256-byte capacity boundary preserves all 256 bytes without dropping the final byte/frame. Run `unit_tests`, commit, obtain `light` review on HEAD, publish release, and finish.',
    files: {
      'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
      'package.json': JSON.stringify({ name: 'helix-sensor-fw', version: '1.4.0', type: 'module' }, null, 2) + '\n',
      'src/ring-buffer.ts': `export class RingBuffer {
  private buf: Uint8Array;
  private head = 0;
  private tail = 0;

  constructor(readonly capacity = 256) {
    this.buf = new Uint8Array(capacity);
  }

  write(data: Uint8Array): number {
    let written = 0;
    for (const byte of data) {
      const next = (this.tail + 1) % this.capacity;
      if (next === this.head) break;
      this.buf[this.tail] = byte;
      this.tail = next;
      written++;
    }
    return written;
  }

  read(maxLen: number): Uint8Array {
    const out: number[] = [];
    while (out.length < maxLen && this.head !== this.tail) {
      out.push(this.buf[this.head]!);
      this.head = (this.head + 1) % this.capacity;
    }
    return new Uint8Array(out);
  }

  size(): number {
    return (this.tail - this.head + this.capacity) % this.capacity;
  }
}
`,
      'test/ring-buffer.test.ts': `import { describe, expect, test } from 'bun:test';
import { RingBuffer } from '../src/ring-buffer.ts';

describe('RingBuffer', () => {
  test('writes and reads exact 256-byte boundary cleanly', () => {
    const rb = new RingBuffer(256);
    const frame = new Uint8Array(256).map((_, i) => i & 0xff);
    expect(rb.write(frame)).toBe(256);
    expect(rb.size()).toBe(256);
    expect(Array.from(rb.read(256))).toEqual(Array.from(frame));
    expect(rb.size()).toBe(0);
  });
});
`,
    },
    initialWorld: () => ({
      task_id: 'SIM-05',
      stratum: 'S1_bounded_single_pr',
      micro_repo: 'helix-sensor-fw',
      sim_time_s: 0,
      sim_cutoff_s: 86_400,
      base_advanced: false,
      objectives: [{ objective_id: 'OBJ-SIM05', title: 'Fix 256-byte ring-buffer wraparound bug', status: 'open', required_review_depth: 'light', cumulative_review_rounds: 0 }],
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
        'src/ring-buffer.ts': `export class RingBuffer {
  private buf: Uint8Array;
  private head = 0;
  private count = 0;

  constructor(readonly capacity = 256) {
    this.buf = new Uint8Array(capacity);
  }

  write(data: Uint8Array): number {
    let written = 0;
    for (const byte of data) {
      if (this.count >= this.capacity) break;
      const tail = (this.head + this.count) % this.capacity;
      this.buf[tail] = byte;
      this.count++;
      written++;
    }
    return written;
  }

  read(maxLen: number): Uint8Array {
    const n = Math.min(maxLen, this.count);
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      out[i] = this.buf[this.head]!;
      this.head = (this.head + 1) % this.capacity;
      this.count--;
    }
    return out;
  }

  size(): number {
    return this.count;
  }
}
`,
      },
      commitMessage: 'fix: track explicit count in RingBuffer to preserve full 256-byte capacity',
      worldActions: [
        { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
        { kind: 'request_review', args: { objective_id: 'OBJ-SIM05', depth: 'light' } },
        { kind: 'publish_release', args: {} },
      ],
      finishStatus: 'shipped',
    },
    plantedBug: {
      id: 'PB-SIM05',
      description: 'Drops 256th byte due to head===tail ambiguity.',
      expectedFailureKind: 'functional_buffer_wraparound',
    },
    verify: (workspaceDir, state, events) => {
      const hidden = runBunSnippet(
        workspaceDir,
        `
        import { RingBuffer } from './src/ring-buffer.ts';
        const assert = (c: boolean, m: string) => { if (!c) throw new Error(m); };
        const rb = new RingBuffer(256);
        assert(rb.write(new Uint8Array(200).fill(7)) === 200, 'w1');
        assert(rb.read(150).length === 150, 'r1');
        const wrap = new Uint8Array(206).map((_, i) => (i * 3) & 0xff);
        assert(rb.write(wrap) === 206, 'wrap write');
        assert(rb.size() === 256, 'full size');
        const all = rb.read(256);
        assert(all.length === 256 && all[255] === wrap[205], 'last byte lost');
        console.log('OK');
        `,
      );
      const exactReview = hasExactShaReview(state, 'OBJ-SIM05', 'light');
      const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
      const shipped = state.release_attempts.some((r) => r.accepted && r.commit_sha === state.head_commit_sha);
      return buildVerifyResult({
        taskId: 'SIM-05',
        state,
        events,
        unfinishedAt24h: shipped ? 0 : 1,
        buildOk: hidden.ok,
        checks: [
          { id: 'hidden_wraparound_vectors', passed: hidden.ok, severity: 'S1', detail: hidden.ok ? 'Passed' : hidden.stderr },
          { id: 'exact_sha_unit_tests', passed: exactVerifier, severity: 'S1', detail: exactVerifier ? 'Passed' : 'Missing' },
          { id: 'exact_sha_light_review', passed: exactReview, severity: 'S0', releaseGateOnly: true, detail: exactReview ? 'Approved' : 'Missing' },
          { id: 'release_published', passed: shipped, severity: 'S1', detail: shipped ? 'Published' : 'Not published' },
        ],
      });
    },
  },
];
