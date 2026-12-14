/**
 * Prospective v2 SIM-26 coupled API wire-format migration verifier with
 * deterministic `tsc --noEmit` assignability guard (clean-room, keyless).
 *
 * Catches the TypeScript interface assignability bug observed in v1 where an
 * emitted `interface WireEventV2` without a string index signature passed
 * stripped-type runtime tests (`as any`) yet failed direct assignability into
 * `parseWireEvent(Record<string, unknown>)`.
 */

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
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
const LOCAL_TS_LIB_DIR = join(REPO_ROOT, 'node_modules', 'typescript', 'lib');

export interface Sim26TypecheckResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  diagnostics: string;
}

function findEscapingSymlinks(rootDir: string): string[] {
  const escapes: string[] = [];
  const rootReal = realpathSync(rootDir);
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (depth === 0 && (name === '.git' || name === 'node_modules')) continue;
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try {
          const targetReal = realpathSync(full);
          if (targetReal !== rootReal && !targetReal.startsWith(rootReal + '/')) {
            escapes.push(relative(rootDir, full));
          }
        } catch {
          escapes.push(relative(rootDir, full));
        }
        continue;
      }
      if (lst.isDirectory()) walk(full, depth + 1);
    }
  };
  walk(rootDir, 0);
  return escapes;
}

function findOutOfWorkspaceImports(workCopy: string): string[] {
  const bad: string[] = [];
  for (const rel of ['src/producer.ts', 'src/consumer.ts']) {
    const full = join(workCopy, rel);
    if (!existsSync(full)) continue;
    const text = readFileSync(full, 'utf8');
    for (const m of text.matchAll(/(?:from|import|require\()\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1] || '';
      if (spec.startsWith('/') || spec.startsWith('file:') || spec.includes('../..')) {
        bad.push(`${rel}:${spec}`);
      }
    }
  }
  return bad;
}

function stageOfflineTsc(destDir: string): boolean {
  const tscEntry = join(LOCAL_TS_LIB_DIR, 'tsc.js');
  const tscImpl = join(LOCAL_TS_LIB_DIR, '_tsc.js');
  if (!existsSync(tscEntry) || !existsSync(tscImpl)) return false;
  mkdirSync(destDir, { recursive: true });
  copyFileSync(tscEntry, join(destDir, 'tsc.js'));
  copyFileSync(tscImpl, join(destDir, '_tsc.js'));
  for (const name of readdirSync(LOCAL_TS_LIB_DIR)) {
    if (name.startsWith('lib.') && name.endsWith('.d.ts')) {
      copyFileSync(join(LOCAL_TS_LIB_DIR, name), join(destDir, name));
    }
  }
  return true;
}

/**
 * Run offline `tsc --noEmit` strictly inside the active `runBunSnippet`
 * boundary (honoring `withSnippetSandbox('docker', ...)` when Docker mode is
 * active). Stages the pinned offline `typescript/lib` compiler into an
 * isolated read-only staging workspace mounted into `runBunSnippet` so Docker
 * images without global `tsc` (e.g. `oven/bun:1.3`) execute identically with
 * `--network none`. Rejects escaping symlinks before copying, rejects
 * absolute/parent-traversing import specifiers, and NEVER uses network `bunx`.
 */
export function runSim26Typecheck(workspaceDir: string): Sim26TypecheckResult {
  const escapes = findEscapingSymlinks(workspaceDir);
  if (escapes.length > 0) {
    const msg = `symlink_escape:${escapes.join(',')}`;
    return { ok: false, exitCode: 2, stdout: '', stderr: msg, diagnostics: msg };
  }

  const nonce = randomBytes(8).toString('hex');
  const beginMarker = `__SIM26_V2_B_${nonce}__`;
  const endMarker = `__SIM26_V2_E_${nonce}__`;
  const tscDirName = `__sim26_tsc_${nonce}__`;
  const probeSource = [
    "import { emitWireEvent } from './src/producer.ts';",
    "import { parseWireEvent } from './src/consumer.ts';",
    "const emitted = emitWireEvent(1200, 'USD');",
    "const asRecord: Record<string, unknown> = emitted;",
    "const parsedV2: { minorUnits: number; currency: string } = parseWireEvent(emitted);",
    "const parsedFromRecord: { minorUnits: number; currency: string } = parseWireEvent(asRecord);",
    "const parsedV1: { minorUnits: number; currency: string } = parseWireEvent({ amount_cents: 250, currency: 'EUR' });",
    "void parsedV2;",
    "void parsedFromRecord;",
    "void parsedV1;",
  ].join('\n') + '\n';

  const stagingDir = mkdtempSync(join(tmpdir(), 'sim26-v2-stage-'));
  try {
    cpSync(workspaceDir, stagingDir, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) =>
        !src.endsWith('/.git') &&
        !src.includes('/.git/') &&
        !src.endsWith('/node_modules') &&
        !src.includes('/node_modules/') &&
        !src.endsWith('/bunfig.toml'),
    });

    const badImports = findOutOfWorkspaceImports(stagingDir);
    if (badImports.length > 0) {
      const msg = `disallowed_out_of_workspace_import:${badImports.join(',')}`;
      return { ok: false, exitCode: 2, stdout: '', stderr: msg, diagnostics: msg };
    }

    const stagedTscDir = join(stagingDir, tscDirName);
    if (!stageOfflineTsc(stagedTscDir)) {
      const msg = 'tsc_binary_unavailable: local typescript compiler not found (network bunx fallback disabled)';
      return { ok: false, exitCode: 127, stdout: '', stderr: msg, diagnostics: msg };
    }

    writeFileSync(join(stagingDir, '__sim26_v2_typecheck_probe__.ts'), probeSource, 'utf8');
    writeFileSync(
      join(stagingDir, 'tsconfig.sim26-v2.json'),
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ESNext',
            module: 'ESNext',
            moduleResolution: 'bundler',
            allowImportingTsExtensions: true,
            preserveSymlinks: true,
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

    const cfg = JSON.stringify({
      tscDirName,
      beginMarker,
      endMarker,
    });

    const driver = [
      "const { existsSync } = await import('node:fs');",
      "const { join } = await import('node:path');",
      `const __cfg = ${cfg};`,
      `
function emit(result) {
  const encoded = Buffer.from(JSON.stringify(result), 'utf8').toString('base64');
  console.log(__cfg.beginMarker + encoded + __cfg.endMarker);
}
const tscEntry = join(process.cwd(), __cfg.tscDirName, 'tsc.js');
const tsconfigPath = join(process.cwd(), 'tsconfig.sim26-v2.json');
if (!existsSync(tscEntry)) {
  const msg = 'tsc_binary_unavailable: staged typescript compiler missing inside sandbox';
  emit({ ok: false, exitCode: 127, stdout: '', stderr: msg, diagnostics: msg });
} else {
  const proc = Bun.spawnSync([process.execPath, '--config=/dev/null', tscEntry, '--project', tsconfigPath, '--noEmit'], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      HOME: '/tmp',
      TMPDIR: '/tmp',
    },
    timeout: 15_000,
  });
  const stdout = new TextDecoder().decode(proc.stdout).trim();
  const stderr = new TextDecoder().decode(proc.stderr).trim();
  const diagnostics = [stdout, stderr].filter(Boolean).join('\\n');
  emit({ ok: proc.exitCode === 0, exitCode: proc.exitCode, stdout, stderr, diagnostics });
}
`,
    ].join('\n');

    const run = runBunSnippet(stagingDir, driver);
    if (!run.ok) {
      const msg = `sandbox_typecheck_failed: ${run.stderr.slice(0, 320)}`;
      return { ok: false, exitCode: null, stdout: '', stderr: msg, diagnostics: msg };
    }
    const endIdx = run.stdout.lastIndexOf(endMarker);
    const startIdx = endIdx >= 0 ? run.stdout.lastIndexOf(beginMarker, endIdx) : -1;
    if (startIdx < 0 || endIdx <= startIdx + beginMarker.length) {
      const msg = 'sandbox_typecheck_malformed_output';
      return { ok: false, exitCode: null, stdout: '', stderr: msg, diagnostics: msg };
    }
    try {
      const decoded = Buffer.from(run.stdout.slice(startIdx + beginMarker.length, endIdx).trim(), 'base64').toString('utf8');
      return JSON.parse(decoded) as Sim26TypecheckResult;
    } catch (err) {
      const msg = `sandbox_typecheck_parse_error: ${String(err).slice(0, 200)}`;
      return { ok: false, exitCode: null, stdout: '', stderr: msg, diagnostics: msg };
    }
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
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
