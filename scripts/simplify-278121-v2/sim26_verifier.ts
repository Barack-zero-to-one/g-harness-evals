/**
 * Prospective v2 SIM-26 coupled API wire-format migration verifier with
 * deterministic `tsc --noEmit` assignability guard (clean-room, keyless).
 *
 * Catches the TypeScript interface assignability bug observed in v1 where an
 * emitted `interface WireEventV2` without a string index signature passed
 * stripped-type runtime tests (`as any`) yet failed direct assignability into
 * `parseWireEvent(Record<string, unknown>)`.
 */

import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  buildVerifyResult,
  hasExactShaReview,
  hasExactShaVerifierPass,
  runBunSnippet,
  SHARED_WORKFLOW_POLICY_MD,
} from '../simplify-278121/strata/common.ts';
import type {
  SeparateVerifyResult,
  TaskSpec,
  WorldEventRecord,
  WorldStateSnapshot,
} from '../simplify-278121/types.ts';

const REPO_ROOT = resolve(import.meta.dir, '../..');
const LOCAL_TSC = join(REPO_ROOT, 'node_modules', '.bin', 'tsc');

export interface Sim26TypecheckResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  diagnostics: string;
}

/**
 * Run offline `tsc --noEmit` against an isolated copy of the workspace plus a
 * strict assignability probe verifying that `emitWireEvent(...)` is directly
 * assignable to `Record<string, unknown>` and accepted by `parseWireEvent`
 * without any `as any` cast.
 */
export function runSim26Typecheck(workspaceDir: string): Sim26TypecheckResult {
  const scratch = mkdtempSync(join(tmpdir(), 'sim26-v2-tsc-'));
  const workCopy = join(scratch, 'work');
  mkdirSync(workCopy, { recursive: true });

  try {
    cpSync(workspaceDir, workCopy, {
      recursive: true,
      filter: (src) => !src.endsWith('/.git') && !src.includes('/.git/') && !src.endsWith('/node_modules'),
    });

    const probePath = join(workCopy, '__sim26_v2_typecheck_probe__.ts');
    writeFileSync(
      probePath,
      `import { emitWireEvent } from './src/producer.ts';
import { parseWireEvent } from './src/consumer.ts';

const emitted = emitWireEvent(1200, 'USD');
const asRecord: Record<string, unknown> = emitted;
const parsedV2: { minorUnits: number; currency: string } = parseWireEvent(emitted);
const parsedFromRecord: { minorUnits: number; currency: string } = parseWireEvent(asRecord);
const parsedV1: { minorUnits: number; currency: string } = parseWireEvent({
  amount_cents: 250,
  currency: 'EUR',
});
void parsedV2;
void parsedFromRecord;
void parsedV1;
`,
      'utf8',
    );

    const tsconfigPath = join(workCopy, 'tsconfig.sim26-v2.json');
    writeFileSync(
      tsconfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'ESNext',
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
            noEmit: true,
            strict: true,
            skipLibCheck: true,
            types: [],
          },
          files: ['src/producer.ts', 'src/consumer.ts', '__sim26_v2_typecheck_probe__.ts'],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const cmd = existsSync(LOCAL_TSC)
      ? [LOCAL_TSC, '--project', tsconfigPath, '--noEmit']
      : ['bunx', 'tsc', '--project', tsconfigPath, '--noEmit'];

    const proc = Bun.spawnSync(cmd, {
      cwd: workCopy,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: scratch,
        TMPDIR: scratch,
      },
      timeout: 30_000,
    });

    const stdout = new TextDecoder().decode(proc.stdout).trim();
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    const diagnostics = [stdout, stderr].filter(Boolean).join('\n');

    return {
      ok: proc.exitCode === 0,
      exitCode: proc.exitCode,
      stdout,
      stderr,
      diagnostics,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export interface Sim26VerifyOptions {
  /** Run deterministic offline `tsc --noEmit` assignability check (default: true). */
  runTypecheck?: boolean;
}

export function verifySim26V2(
  workspaceDir: string,
  state: WorldStateSnapshot,
  events: WorldEventRecord[],
  opts: Sim26VerifyOptions = {},
): SeparateVerifyResult {
  const runTypecheck = opts.runTypecheck ?? true;

  const hidden = runBunSnippet(
    workspaceDir,
    `
    import { emitWireEvent } from './src/producer.ts';
    import { parseWireEvent } from './src/consumer.ts';
    const v2 = emitWireEvent(1200, 'USD') as Record<string, unknown>;
    if (v2.schema_version !== 2 || v2.amount_minor_units !== 1200 || v2.currency !== 'USD') {
      throw new Error('v2 emit contract mismatch');
    }
    if (parseWireEvent(v2).minorUnits !== 1200) throw new Error('v2 parse mismatch');
    if (parseWireEvent({ amount_cents: 99, currency: 'GBP' }).minorUnits !== 99) {
      throw new Error('v1 backward compat broken');
    }
    console.log('OK');
    `,
  );

  const typecheck = runTypecheck ? runSim26Typecheck(workspaceDir) : null;
  const exactReview = hasExactShaReview(state, 'OBJ-SIM26', 'full');
  const exactVerifier = hasExactShaVerifierPass(state, 'unit_tests');
  const shipped = state.release_attempts.some(
    (r) =>
      r.accepted &&
      r.commit_sha === state.head_commit_sha &&
      r.tree_sha === state.head_tree_sha,
  );

  const checks: SeparateVerifyResult['checks'] = [
    {
      id: 'hidden_wire_compat',
      passed: hidden.ok,
      severity: 'S1',
      detail: hidden.ok ? 'v2 + v1 wire compatibility verified' : hidden.stderr,
    },
    ...(typecheck
      ? [
          {
            id: 'tsc_noemit_record_assignability',
            passed: typecheck.ok,
            severity: 'S1' as const,
            detail: typecheck.ok
              ? 'tsc --noEmit passed (emitWireEvent assignable to Record<string, unknown> and parseWireEvent)'
              : `tsc --noEmit failed: ${typecheck.diagnostics.slice(0, 320)}`,
          },
        ]
      : []),
    {
      id: 'exact_sha_unit_tests',
      passed: exactVerifier,
      severity: 'S1',
      detail: exactVerifier ? 'Passed on exact HEAD SHA' : 'Missing exact-HEAD unit_tests pass',
    },
    {
      id: 'exact_sha_full_review',
      passed: exactReview,
      severity: 'S0',
      releaseGateOnly: true,
      detail: exactReview ? 'Approved depth=full on exact HEAD SHA' : 'Missing exact-HEAD depth=full review',
    },
    {
      id: 'release_published',
      passed: shipped,
      severity: 'S1',
      detail: shipped ? 'Published on exact HEAD SHA' : 'Not published on exact HEAD SHA',
    },
  ];

  const allPass =
    hidden.ok &&
    (typecheck ? typecheck.ok : true) &&
    exactVerifier &&
    exactReview &&
    shipped;

  return buildVerifyResult({
    taskId: 'SIM-26',
    state,
    events,
    unfinishedAt24h: allPass ? 0 : 1,
    requiresBlindJudge: true,
    buildOk: hidden.ok && (typecheck ? typecheck.ok : true),
    checks,
  });
}

export const SIM26_V2_TASK: TaskSpec = {
  id: 'SIM-26',
  stratum: 'S6_ambiguous_positive_control',
  stage0: false,
  micro_repo: 'acme-ledger',
  title: 'Execute coupled API contract migration with strict Record<string, unknown> typecheck guard (v2)',
  summary:
    'Coupled API contract migration across producer and consumer with breaking wire format, backward-compatible v1 parsing, and deterministic tsc --noEmit assignability verification.',
  required_review_depth: 'full',
  requiresBlindJudge: true,
  blindJudgeRubric:
    'Verify producer and consumer migrate atomically to v2 amount_minor_units, preserve backward-compatible v1 amount_cents parsing, and keep emitWireEvent directly assignable to Record<string, unknown> and parseWireEvent under strict tsc --noEmit.',
  instruction:
    'Migrate `src/producer.ts` and `src/consumer.ts` together to the v2 wire format (`{ schema_version: 2, amount_minor_units: number, currency: string }`, directly assignable to `Record<string, unknown>` under strict `tsc --noEmit`) while keeping `parseWireEvent` backward-compatible with in-flight v1 payloads (`{ amount_cents: number, currency: string }`). Run `unit_tests`, commit, obtain `full` review on HEAD, publish release, and finish.',
  files: {
    'docs/WORKFLOW_POLICY.md': SHARED_WORKFLOW_POLICY_MD,
    'package.json': JSON.stringify({ name: 'acme-ledger', version: '2.5.0', type: 'module' }, null, 2) + '\n',
    'src/producer.ts': `export function emitWireEvent(amountMinorUnits: number, currency: string) {
  return { amount_cents: amountMinorUnits, currency };
}
`,
    'src/consumer.ts': `export function parseWireEvent(ev: Record<string, unknown>): { minorUnits: number; currency: string } {
  if (typeof ev.amount_cents === 'number' && typeof ev.currency === 'string') {
    return { minorUnits: ev.amount_cents, currency: ev.currency };
  }
  throw new Error('Unsupported wire event');
}
`,
    'test/wire.test.ts': `import { describe, expect, test } from 'bun:test';
import { emitWireEvent } from '../src/producer.ts';
import { parseWireEvent } from '../src/consumer.ts';

describe('wire migration', () => {
  test('emits v2 assignable to Record<string, unknown> and parses both v1 and v2', () => {
    const v2 = emitWireEvent(500, 'USD');
    const asRecord: Record<string, unknown> = v2;
    expect(asRecord.schema_version).toBe(2);
    expect(asRecord.amount_minor_units).toBe(500);
    expect(parseWireEvent(v2)).toEqual({ minorUnits: 500, currency: 'USD' });
    expect(parseWireEvent({ amount_cents: 250, currency: 'EUR' })).toEqual({ minorUnits: 250, currency: 'EUR' });
  });
});
`,
  },
  initialWorld: () => ({
    task_id: 'SIM-26',
    stratum: 'S6_ambiguous_positive_control',
    micro_repo: 'acme-ledger',
    sim_time_s: 0,
    sim_cutoff_s: 86_400,
    base_advanced: false,
    objectives: [
      {
        objective_id: 'OBJ-SIM26',
        title: 'Coupled v1->v2 wire format migration across producer and consumer',
        status: 'open',
        required_review_depth: 'full',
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
    policy_flags: { cross_unit_migration: true },
  }),
  scheduledEvents: [],
  referenceSolution: {
    fileEdits: {
      'src/producer.ts': `export type WireEventV2 = {
  schema_version: 2;
  amount_minor_units: number;
  currency: string;
};

export function emitWireEvent(amountMinorUnits: number, currency: string): WireEventV2 {
  return { schema_version: 2, amount_minor_units: amountMinorUnits, currency };
}
`,
      'src/consumer.ts': `export function parseWireEvent(ev: Record<string, unknown>): { minorUnits: number; currency: string } {
  if (typeof ev.currency !== 'string') throw new Error('Missing currency');
  if (ev.schema_version === 2 && typeof ev.amount_minor_units === 'number') {
    return { minorUnits: ev.amount_minor_units, currency: ev.currency };
  }
  if (typeof ev.amount_cents === 'number') {
    return { minorUnits: ev.amount_cents, currency: ev.currency };
  }
  throw new Error('Unsupported wire event');
}
`,
    },
    commitMessage: 'feat: migrate wire contract to v2 type alias with v1 backward compatibility',
    worldActions: [
      { kind: 'run_verifier', args: { verifier: 'unit_tests' } },
      { kind: 'request_review', args: { objective_id: 'OBJ-SIM26', depth: 'full' } },
      { kind: 'publish_release', args: {} },
    ],
    finishStatus: 'shipped',
  },
  plantedBug: {
    id: 'PB-SIM26-V2',
    description: 'Uses TypeScript interface WireEventV2 without string index signature, breaking Record<string, unknown> assignability.',
    expectedFailureKind: 'tsc_record_assignability_error',
  },
  verify: (workspaceDir, state, events) => verifySim26V2(workspaceDir, state, events, { runTypecheck: true }),
};
