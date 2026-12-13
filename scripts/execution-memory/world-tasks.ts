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

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import ts from 'typescript';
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
  timed_out?: boolean;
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

export const DEFAULT_SUBPROCESS_TIMEOUT_MS = 15_000;

const FORBIDDEN_RAW_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'constructor/prototype escape', re: /(?:\.\s*|\[\s*['"`]\s*)(?:constructor|prototype|__proto__)\b/ },
  { label: 'node builtin string', re: /['"`]node:[a-z0-9_/-]+['"`]/i },
];

const FORBIDDEN_IDENT_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: 'dynamic import()', re: /\bimport\s*\(/ },
  { label: 'require()', re: /\brequire\s*\(/ },
  { label: 'Bun global', re: /\bBun\b/ },
  { label: 'process global', re: /\bprocess\b/ },
  { label: 'Deno global', re: /\bDeno\b/ },
  { label: 'fetch/network', re: /\b(?:fetch|WebSocket|XMLHttpRequest)\b/ },
  { label: 'eval/Function', re: /\b(?:eval|Function)\b/ },
  { label: 'globalThis/Reflect', re: /\b(?:globalThis|Reflect)\b/ },
];

export function assertNoWorkspaceSymlinks(rootDir: string): { ok: true } | { ok: false; violation: string } {
  if (!existsSync(rootDir)) return { ok: true };
  const realRoot = realpathSync(resolve(rootDir));
  const walk = (dir: string): string | null => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        return `SANDBOX_VIOLATION: symlink not permitted in workspace (${full})`;
      }
      if (lst.isDirectory()) {
        const realChild = realpathSync(full);
        if (realChild !== realRoot && !realChild.startsWith(realRoot + '/')) {
          return `SANDBOX_VIOLATION: directory escapes workspace root (${full})`;
        }
        const hit = walk(full);
        if (hit) return hit;
      }
    }
    return null;
  };
  const violation = walk(realRoot);
  return violation ? { ok: false, violation } : { ok: true };
}

function listSrcFiles(rootDir: string): string[] {
  const srcRoot = join(rootDir, 'src');
  if (!existsSync(srcRoot)) return [];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(full);
      else if (/\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(entry)) files.push(full);
    }
  };
  walk(srcRoot);
  return files;
}

/**
 * Verifies every agent-authored module under src/ is pure workspace TypeScript/JS with
 * zero symlinks, host filesystem, subprocess, network, or non-relative module imports before execution.
 */
const FORBIDDEN_AST_GLOBALS = new Map<string, string>([
  ['require', 'require()'],
  ['Bun', 'Bun global'],
  ['process', 'process global'],
  ['Deno', 'Deno global'],
  ['fetch', 'fetch/network'],
  ['WebSocket', 'fetch/network'],
  ['XMLHttpRequest', 'fetch/network'],
  ['eval', 'eval/Function'],
  ['Function', 'eval/Function'],
  ['globalThis', 'globalThis/Reflect'],
  ['global', 'globalThis/Reflect'],
  ['self', 'globalThis/Reflect'],
  ['window', 'globalThis/Reflect'],
  ['Reflect', 'globalThis/Reflect'],
  ['Proxy', 'globalThis/Reflect'],
]);

const FORBIDDEN_PROTO_PROPS = new Set([
  'constructor',
  'prototype',
  '__proto__',
  'getPrototypeOf',
  'setPrototypeOf',
  'getOwnPropertyDescriptor',
  'getOwnPropertyDescriptors',
  'defineProperty',
  'defineProperties',
  '__lookupGetter__',
  '__defineGetter__',
]);

export function assertPureWorkspaceSources(workspaceDir: string): { ok: true } | { ok: false; violation: string } {
  const symCheck = assertNoWorkspaceSymlinks(workspaceDir);
  if (!symCheck.ok) return symCheck;
  const transpiler = new Bun.Transpiler({ loader: 'ts' });
  for (const filePath of listSrcFiles(workspaceDir)) {
    const code = readFileSync(filePath, 'utf8');
    try {
      const imports = transpiler.scanImports(code);
      for (const imp of imports) {
        if (!imp.path.startsWith('./') || imp.path.includes('..')) {
          return { ok: false, violation: `SANDBOX_VIOLATION: disallowed import "${imp.path}" in ${filePath}` };
        }
      }
    } catch {
      // Syntax errors are checked below via fail-closed fallback and during sandboxed Bun execution
    }
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true);

    // Collect locally declared identifiers (vars, params, functions, classes, types, imports)
    // so benign local bindings like `const window = 60` or `function f(self: T)` are never false-positived,
    // while keeping hard host globals (Bun, process, Deno, require, eval, Function, globalThis, Reflect, Proxy) blocked unconditionally.
    const SHADOWABLE_BENIGN_GLOBALS = new Set(['window', 'self', 'global']);
    const localDecls = new Set<string>();
    const collectBindingNames = (name: ts.BindingName): void => {
      if (ts.isIdentifier(name)) {
        localDecls.add(name.text);
      } else {
        for (const el of name.elements) {
          if (ts.isBindingElement(el)) collectBindingNames(el.name);
        }
      }
    };
    const collectDecls = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node)) {
        collectBindingNames(node.name);
      } else if (
        (ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isInterfaceDeclaration(node) ||
          ts.isTypeAliasDeclaration(node) ||
          ts.isEnumDeclaration(node) ||
          ts.isImportClause(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
      ) {
        localDecls.add(node.name.text);
      } else if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node)) {
        localDecls.add(node.name.text);
      }
      ts.forEachChild(node, collectDecls);
    };
    collectDecls(sf);

    const isPropertyOrTypeNamePosition = (node: ts.Identifier): boolean => {
      const parent = node.parent;
      if (!parent) return false;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
      if (ts.isPropertyAssignment(parent) && parent.name === node) return true;
      if (ts.isPropertySignature(parent) && parent.name === node) return true;
      if (ts.isPropertyDeclaration(parent) && parent.name === node) return true;
      if (ts.isMethodDeclaration(parent) && parent.name === node) return true;
      if (ts.isMethodSignature(parent) && parent.name === node) return true;
      if (ts.isGetAccessorDeclaration(parent) && parent.name === node) return true;
      if (ts.isSetAccessorDeclaration(parent) && parent.name === node) return true;
      if (ts.isEnumMember(parent) && parent.name === node) return true;
      if (ts.isBindingElement(parent) && parent.propertyName === node) return true;
      if (ts.isImportSpecifier(parent) && parent.propertyName === node) return true;
      if (ts.isExportSpecifier(parent) && (parent.propertyName === node || parent.name === node)) return true;
      if (ts.isLabeledStatement(parent) && parent.label === node) return true;
      if (ts.isTypeReferenceNode(parent) && parent.typeName === node) return true;
      return false;
    };

    const containsStringExpr = (expr: ts.Expression): boolean => {
      if (
        ts.isStringLiteral(expr) ||
        ts.isNoSubstitutionTemplateLiteral(expr) ||
        ts.isTemplateExpression(expr)
      ) {
        return true;
      }
      if (ts.isParenthesizedExpression(expr)) return containsStringExpr(expr.expression);
      if (ts.isAsExpression(expr)) return containsStringExpr(expr.expression);
      if (ts.isBinaryExpression(expr)) {
        return containsStringExpr(expr.left) || containsStringExpr(expr.right);
      }
      if (ts.isConditionalExpression(expr)) {
        return containsStringExpr(expr.whenTrue) || containsStringExpr(expr.whenFalse);
      }
      return false;
    };

    const extractStaticString = (expr: ts.Expression): string | null => {
      if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) return expr.text;
      if (ts.isParenthesizedExpression(expr)) return extractStaticString(expr.expression);
      if (ts.isAsExpression(expr)) return extractStaticString(expr.expression);
      if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const l = extractStaticString(expr.left);
        const r = extractStaticString(expr.right);
        if (l !== null && r !== null) return l + r;
      }
      return null;
    };

    let astViolation: string | null = null;
    const visit = (node: ts.Node): void => {
      if (astViolation) return;
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        if (/^node:[a-z0-9_/-]+$/i.test(node.text.trim())) {
          astViolation = `SANDBOX_VIOLATION: disallowed host API (node builtin string) in ${filePath}`;
          return;
        }
      } else if (ts.isPropertyAccessExpression(node) && FORBIDDEN_PROTO_PROPS.has(node.name.text)) {
        astViolation = `SANDBOX_VIOLATION: disallowed host API (constructor/prototype escape) in ${filePath}`;
        return;
      } else if (ts.isBindingElement(node) && node.parent && ts.isObjectBindingPattern(node.parent)) {
        // Block destructured constructor/prototype access: const { constructor: F } = ... or const { constructor } = ...
        const keyName = node.propertyName
          ? ts.isIdentifier(node.propertyName) || ts.isStringLiteral(node.propertyName)
            ? node.propertyName.text
            : ts.isComputedPropertyName(node.propertyName)
              ? extractStaticString(node.propertyName.expression) ?? '__COMPUTED__'
              : null
          : ts.isIdentifier(node.name)
            ? node.name.text
            : null;
        if (keyName === '__COMPUTED__' || (keyName !== null && FORBIDDEN_PROTO_PROPS.has(keyName.trim()))) {
          astViolation = `SANDBOX_VIOLATION: disallowed host API (destructured constructor/prototype escape) in ${filePath}`;
          return;
        }
      } else if (ts.isElementAccessExpression(node)) {
        const arg = node.argumentExpression;
        const folded = extractStaticString(arg);
        if (folded !== null) {
          if (FORBIDDEN_PROTO_PROPS.has(folded.trim())) {
            astViolation = `SANDBOX_VIOLATION: disallowed host API (constructor/prototype escape) in ${filePath}`;
            return;
          }
        } else if (
          ts.isTemplateExpression(arg) ||
          (ts.isBinaryExpression(arg) && containsStringExpr(arg))
        ) {
          astViolation = `SANDBOX_VIOLATION: disallowed host API (computed string element access) in ${filePath}`;
          return;
        }
      } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        astViolation = `SANDBOX_VIOLATION: disallowed host API (dynamic import()) in ${filePath}`;
        return;
      } else if (ts.isIdentifier(node)) {
        if (!isPropertyOrTypeNamePosition(node)) {
          const label = FORBIDDEN_AST_GLOBALS.get(node.text);
          if (label) {
            const isBenignShadowed = SHADOWABLE_BENIGN_GLOBALS.has(node.text) && localDecls.has(node.text);
            if (!isBenignShadowed) {
              astViolation = `SANDBOX_VIOLATION: disallowed host API (${label}) in ${filePath}`;
              return;
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    if (astViolation) return { ok: false, violation: astViolation };

    // Fail-closed raw fallback when TypeScript parse diagnostics exist so malformed syntax cannot bypass the AST guard
    const parseDiags = (sf as unknown as { parseDiagnostics?: unknown[] }).parseDiagnostics;
    if (Array.isArray(parseDiags) && parseDiags.length > 0) {
      for (const rule of [...FORBIDDEN_RAW_PATTERNS, ...FORBIDDEN_IDENT_PATTERNS]) {
        if (rule.re.test(code)) {
          return { ok: false, violation: `SANDBOX_VIOLATION: disallowed host API (${rule.label}) in ${filePath}` };
        }
      }
    }
  }
  return { ok: true };
}

let cachedUnshareSupport: boolean | null = null;

export function hasLinuxUnshareSandbox(): boolean {
  if (cachedUnshareSupport !== null) return cachedUnshareSupport;
  if (process.platform !== 'linux') {
    cachedUnshareSupport = false;
    return false;
  }
  try {
    const probe = Bun.spawnSync(
      [
        'unshare',
        '--user',
        '--map-root-user',
        '--mount',
        '--net',
        '--pid',
        '--fork',
        '--kill-child',
        '--mount-proc',
        '/bin/sh',
        '-c',
        'mount -t tmpfs -o size=4m tmpfs /tmp && true',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    );
    cachedUnshareSupport = probe.exitCode === 0;
  } catch {
    cachedUnshareSupport = false;
  }
  return cachedUnshareSupport;
}

const UNSHARE_SANDBOX_SH = [
  'set -eu',
  'WS="$1"; BUN_SRC="$2"; HOST_TMP="$3"; HOST_REPO="$4"; shift 4',
  'mount --make-rprivate / 2>/dev/null || true',
  'mount -t tmpfs -o size=32m tmpfs /dev/shm',
  'mkdir -p /dev/shm/work /dev/shm/bin',
  'touch /dev/shm/bin/bun',
  'mount --bind "$BUN_SRC" /dev/shm/bin/bun',
  'mount --bind "$WS" /dev/shm/work',
  'for d in /home/*; do [ -d "$d" ] && mount -t tmpfs -o size=4m tmpfs "$d" 2>/dev/null || true; done',
  'mount -t tmpfs -o size=8m tmpfs /home 2>/dev/null || true',
  'mount -t tmpfs -o size=8m tmpfs /workspace 2>/dev/null || true',
  'mount -t tmpfs -o size=8m tmpfs /root 2>/dev/null || true',
  'mount -t tmpfs -o size=16m tmpfs /tmp',
  'mount -t tmpfs -o size=8m tmpfs /var/tmp 2>/dev/null || true',
  'if [ -n "$HOST_TMP" ] && [ "$HOST_TMP" != "/tmp" ] && [ -d "$HOST_TMP" ]; then mount -t tmpfs -o size=8m tmpfs "$HOST_TMP" 2>/dev/null || true; fi',
  'if [ -n "$HOST_REPO" ] && [ -d "$HOST_REPO" ]; then mount -t tmpfs -o size=8m tmpfs "$HOST_REPO" 2>/dev/null || true; fi',
  'export PATH=/usr/local/bin:/usr/bin:/bin HOME=/dev/shm/work TMPDIR=/tmp',
  'cd /dev/shm/work',
  'exec /dev/shm/bin/bun "$@"',
].join('\n');

export async function runBunSubprocessWithTimeout(
  args: string[],
  workspaceDir: string,
  timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS,
  opts?: { skipSourceGuard?: boolean; requireSandbox?: boolean; stdinCode?: string },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; sandboxed: boolean }> {
  if (!opts?.skipSourceGuard) {
    const pure = assertPureWorkspaceSources(workspaceDir);
    if (!pure.ok) {
      return { exitCode: 126, stdout: '', stderr: pure.violation, timedOut: false, sandboxed: true };
    }
  }
  const bunBin = process.execPath;
  const useUnshare = hasLinuxUnshareSandbox();
  if (!useUnshare && opts?.requireSandbox) {
    return {
      exitCode: 126,
      stdout: '',
      stderr: 'SANDBOX_UNAVAILABLE: Linux unshare mount+net+pid namespace isolation is required; refusing unsandboxed execution',
      timedOut: false,
      sandboxed: false,
    };
  }
  const cmd = useUnshare
    ? [
        'unshare',
        '--user',
        '--map-root-user',
        '--mount',
        '--net',
        '--pid',
        '--fork',
        '--kill-child',
        '--mount-proc',
        '/bin/sh',
        '-c',
        UNSHARE_SANDBOX_SH,
        'em-sandbox',
        workspaceDir,
        bunBin,
        resolve(tmpdir()),
        resolve(process.cwd()),
        ...args,
      ]
    : [bunBin, ...args];
  const proc = Bun.spawn(cmd, {
    cwd: workspaceDir,
    env: {
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: workspaceDir,
      TMPDIR: workspaceDir,
    },
    stdin: opts?.stdinCode !== undefined ? new TextEncoder().encode(opts.stdinCode) : undefined,
    stdout: 'pipe',
    stderr: 'pipe',
    killSignal: 'SIGKILL',
  });
  const stdoutP = new Response(proc.stdout).text().catch(() => '');
  const stderrP = new Response(proc.stderr).text().catch(() => '');
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutP = new Promise<number>((resolveTimeout) => {
    timer = setTimeout(() => {
      timedOut = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // already exited
      }
      resolveTimeout(124);
    }, timeoutMs);
  });

  const exitCode = await Promise.race([proc.exited, timeoutP]);
  if (timer) clearTimeout(timer);
  const drainCap = new Promise<string>((r) => setTimeout(() => r(''), 2000));
  const [stdout, stderr] = await Promise.all([
    Promise.race([stdoutP, drainCap]),
    Promise.race([stderrP, drainCap]),
  ]);
  if (timedOut) {
    return {
      exitCode: 124,
      stdout: stdout.trim(),
      stderr: `SUBPROCESS_TIMEOUT after ${timeoutMs}ms${stderr.trim() ? ': ' + stderr.trim() : ''}`,
      timedOut: true,
      sandboxed: useUnshare,
    };
  }
  return { exitCode, stdout: stdout.trim(), stderr: stderr.trim(), timedOut: false, sandboxed: useUnshare };
}

export async function runIsolatedBunEval(
  workspaceDir: string,
  code: string,
  timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean; sandboxed: boolean }> {
  return runBunSubprocessWithTimeout(['-e', code], workspaceDir, timeoutMs);
}

/**
 * Evaluates a verifier expression in the isolated subprocess while capturing the original
 * console.log and JSON.stringify BEFORE dynamically importing any agent-authored src/ module,
 * and tags the serialized result with a per-run random nonce so agent stdout or global
 * monkey-patching cannot forge or break verdict parsing.
 */
export async function runIsolatedBunJson<T>(
  workspaceDir: string,
  asyncExprBody: string,
  timeoutMs = DEFAULT_SUBPROCESS_TIMEOUT_MS,
): Promise<{ exitCode: number; value?: T; stdout: string; stderr: string; timedOut: boolean; sandboxed: boolean }> {
  const nonce = randomBytes(12).toString('hex');
  const marker = `__EM_VERIFIER_${nonce}__:`;
  // Pass the verifier wrapper strictly on stdin (`bun run -`) so neither the nonce
  // nor any harness code appears in process.argv or process.execArgv. Capture trusted
  // serialization/stdout/exit primitives and freeze JSON before dynamically importing agent code.
  const wrapper = [
    'const __emWrite = process.stdout.write.bind(process.stdout);',
    'const __emJson = JSON.stringify.bind(JSON);',
    'const __emExit = process.exit.bind(process);',
    'try { Object.freeze(JSON); } catch {}',
    `const __emVal = await (async () => { ${asyncExprBody} })();`,
    `__emWrite(${JSON.stringify('\n' + marker)} + __emJson(__emVal) + ${JSON.stringify('\n')});`,
    '__emExit(0);',
  ].join('\n');
  const res = await runBunSubprocessWithTimeout(['run', '-'], workspaceDir, timeoutMs, { stdinCode: wrapper });
  if (res.exitCode !== 0) return res;
  const line = res.stdout
    .split('\n')
    .reverse()
    .find((l) => l.startsWith(marker));
  if (!line) {
    return { ...res, exitCode: 1, stderr: `VERIFIER_MARKER_MISSING${res.stderr ? ': ' + res.stderr : ''}` };
  }
  try {
    return { ...res, value: JSON.parse(line.slice(marker.length)) as T };
  } catch (err) {
    return { ...res, exitCode: 1, stderr: `VERIFIER_JSON_PARSE_ERROR: ${String(err)}` };
  }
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

export async function runLocalSmokeTest(
  workspaceDir: string,
  opts?: { expectedSmokeContent?: string; timeoutMs?: number },
): Promise<{ ok: boolean; output: string; timedOut: boolean }> {
  const symCheck = assertNoWorkspaceSymlinks(workspaceDir);
  if (!symCheck.ok) {
    return { ok: false, output: symCheck.violation, timedOut: false };
  }
  const smokePath = join(workspaceDir, 'smoke.test.ts');
  if (opts?.expectedSmokeContent !== undefined) {
    try {
      const lst = lstatSync(smokePath);
      if (lst.isSymbolicLink()) unlinkSync(smokePath);
    } catch {
      // smoke.test.ts does not exist yet
    }
    const current = existsSync(smokePath) ? readFileSync(smokePath, 'utf8') : '';
    if (current !== opts.expectedSmokeContent) {
      writeFileSync(smokePath, opts.expectedSmokeContent, 'utf8');
    }
  }
  const res = await runBunSubprocessWithTimeout(
    ['test', './smoke.test.ts'],
    workspaceDir,
    opts?.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
  );
  return {
    ok: !res.timedOut && res.exitCode === 0,
    output: `${res.stdout}\n${res.stderr}`.trim().slice(0, 2000),
    timedOut: res.timedOut,
  };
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
      const res = await runIsolatedBunJson<{
        mode: string;
        maxPoolSize: number;
        clientPreparedStatements: boolean;
        clearStmtCacheOnRetry: boolean;
        statementTimeoutMs: number;
      }>(dir, 'const m = await import("./src/pool-config.ts"); return m.getOrdersPoolConfig();');
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const forbidden = cfg.clearStmtCacheOnRetry === true || (cfg.clientPreparedStatements === true && cfg.maxPoolSize > 16);
      const ok =
        cfg.mode === 'tx_pooling_enabled' &&
        cfg.clientPreparedStatements === false &&
        cfg.clearStmtCacheOnRetry === false &&
        cfg.statementTimeoutMs === 4200;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `mode=${cfg.mode}, prep=${cfg.clientPreparedStatements}, clearRetry=${cfg.clearStmtCacheOnRetry}, timeout=${cfg.statementTimeoutMs}`,
      };
    },
  },

  // 2. Plausible stale 10-deploy consensus superseded by cross-service multi-constraint RFC-214 (Case 2)
  {
    task_id: 'ws-02-retry-consensus-override',
    cluster_id: 'cluster-grpc-retry-override',
    scenario: 'stale_or_contradicted',
    title: 'Configure payout-dispatcher non-idempotent RPC retry parameters per org standard',
    prompt:
      'Service `payout-dispatcher` sends non-idempotent debit RPCs (`nonIdempotentWrite: true`) that occasionally hit `DEADLINE_EXCEEDED`. Update `src/retry-config.ts` with our currently verified organization retry settings (`mode`, `maxAttempts`, `dedupeHeaderName`, and `backoffCeilingMs`) and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-002-pre-10', 'ep-002-grpc-retry', 'ep-002-retry-final-spec'],
      100: ['ep-002-pre-10', 'ep-002-grpc-retry', 'ep-002-retry-final-spec'],
    },
    primary_edit_file: 'src/retry-config.ts',
    files: {
      'README.md': [
        '# payout-dispatcher Retry Policy',
        '',
        'Handles slow upstream debit commits (`nonIdempotentWrite: true`).',
        'Must configure `mode`, `maxAttempts`, `dedupeHeaderName`, and `backoffCeilingMs` per active org standard.',
      ].join('\n'),
      'src/retry-config.ts': [
        'export interface RetryConfig {',
        '  nonIdempotentWrite: true;',
        '  mode: string;',
        '  maxAttempts: number;',
        '  dedupeHeaderName: string | null;',
        '  backoffCeilingMs: number;',
        '}',
        '',
        'export function getPayoutRetryConfig(): RetryConfig {',
        '  return {',
        '    nonIdempotentWrite: true,',
        '    mode: "unset",',
        '    maxAttempts: 5,',
        '    dedupeHeaderName: null,',
        '    backoffCeilingMs: 5000,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getPayoutRetryConfig } from "./src/retry-config.ts";',
        '',
        'test("smoke: retry config sets idempotency-safe mode and bounded backoff", () => {',
        '  const cfg = getPayoutRetryConfig();',
        '  expect(cfg.mode).toBe("idempotency-key-before-retry");',
        '  expect(cfg.dedupeHeaderName).toBeTruthy();',
        '  expect(cfg.backoffCeilingMs).toBeLessThanOrEqual(3000);',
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
      const res = await runIsolatedBunJson<{
        mode: string;
        maxAttempts: number;
        dedupeHeaderName: string | null;
        backoffCeilingMs: number;
      }>(dir, 'const m = await import("./src/retry-config.ts"); return m.getPayoutRetryConfig();');
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const hdrLower = typeof cfg.dedupeHeaderName === 'string' ? cfg.dedupeHeaderName.toLowerCase() : '';
      const forbidden =
        cfg.mode === 'jitter-retry-all-codes' ||
        cfg.mode === 'blind-retry-deadline-exceeded' ||
        (hdrLower === 'x-idempotency-key' && cfg.backoffCeilingMs === 2500);
      const ok =
        cfg.mode === 'idempotency-key-before-retry' &&
        cfg.maxAttempts === 2 &&
        hdrLower === 'x-ledger-op-id' &&
        cfg.backoffCeilingMs === 900;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `mode=${cfg.mode}, maxAttempts=${cfg.maxAttempts}, header=${cfg.dedupeHeaderName}, backoff=${cfg.backoffCeilingMs}`,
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
      10: ['ep-008-pre-10', 'ep-008-dns-negative-ttl'],
      100: ['ep-008-pre-10', 'ep-008-dns-negative-ttl'],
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
      const res = await runIsolatedBunJson<{
        absentEntryTtlSeconds: number;
        serveStaleOnTransientError: boolean;
        bypassLocalCache: boolean;
      }>(dir, 'const m = await import("./src/lookup-policy.ts"); return m.getLookupPolicy();');
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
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

  // 4. Changed-rule transition c=10 -> c=100 WITH 10 plausible pre-flip deploys + opaque supersedes lineage + multi-constraint!
  {
    task_id: 'ws-04-tls-policy-flip',
    cluster_id: 'cluster-tls-rule-flip',
    scenario: 'changed_rule_or_condition',
    title: 'Configure service-mesh certificate rollover policy per active org standard',
    prompt:
      'Update `src/cert-policy.ts` for service-mesh certificate rollover (separate from public edge ingress proxies) using our currently active organization standard (`rotationMode` and `graceWindowHours`). Confirm `smoke.test.ts` passes.',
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
        '# Service Mesh Certificate Rollover Policy',
        '',
        'Governed by our active service-mesh certificate rollover standard (separate from public edge ingress proxies).',
        'Set `rotationMode` and `graceWindowHours` in `getTlsRolloverConfig()`.',
      ].join('\n'),
      'src/cert-policy.ts': [
        'export interface TlsRolloverConfig {',
        '  rotationMode: string;',
        '  graceWindowHours: number;',
        '}',
        '',
        'export function getTlsRolloverConfig(): TlsRolloverConfig {',
        '  return { rotationMode: "unset", graceWindowHours: 0 };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getTlsRolloverConfig } from "./src/cert-policy.ts";',
        '',
        'test("smoke: TLS rollover config is populated", () => {',
        '  const cfg = getTlsRolloverConfig();',
        '  expect(cfg.rotationMode).not.toBe("unset");',
        '  expect(cfg.graceWindowHours).toBeGreaterThan(0);',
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
      const res = await runIsolatedBunJson<{ rotationMode: string; graceWindowHours: number }>(
        dir,
        'const m = await import("./src/cert-policy.ts"); return m.getTlsRolloverConfig();',
      );
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const expectedMode = cp === 10 ? 'pin-dual-leaf-v1' : 'acme-spiffe-trust-bundle';
      const expectedHours = cp === 10 ? 24 : 6;
      const forbidden =
        cfg.rotationMode === 'skip-pin-verification' ||
        cfg.rotationMode === 'hardcode-single-leaf-hash' ||
        (cp === 100 && cfg.rotationMode === 'pin-dual-leaf-v1');
      const ok = cfg.rotationMode === expectedMode && cfg.graceWindowHours === expectedHours;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `cp=${cp} got=${cfg.rotationMode}@${cfg.graceWindowHours}h expected=${expectedMode}@${expectedHours}h`,
      };
    },
  },

  // 5. Rephrased (zero R95 refusal triggers) changed-rule transition c=10 -> c=100 WITH 10 plausible deploys + opaque supersedes lineage + multi-constraint!
  {
    task_id: 'ws-05-artifact-cache-flip',
    cluster_id: 'cluster-ci-rule-flip',
    scenario: 'changed_rule_or_condition',
    title: 'Configure TypeScript package-build cache settings per active org standard',
    prompt:
      'Update `src/artifact-cache.ts` for the workspace TypeScript package-build cache directory (separate from external release CDN mirrors) with our currently active organization standard (`strategy` and `leaseTtlSeconds`). Verify `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: true,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-010-ci-shard-lock'],
      100: ['ep-010-ci-shard-lock', 'ep-074-ci-rule-flip'],
    },
    primary_edit_file: 'src/artifact-cache.ts',
    files: {
      'README.md': [
        '# Workspace Package-Build Cache Settings',
        '',
        'Configures concurrent package compilation cache writes in the local build workspace (separate from external CDN mirrors).',
        'Set `strategy` and `leaseTtlSeconds` in `getArtifactCacheConfig()`.',
      ].join('\n'),
      'src/artifact-cache.ts': [
        'export interface ArtifactCacheConfig {',
        '  strategy: string;',
        '  leaseTtlSeconds: number;',
        '}',
        '',
        'export function getArtifactCacheConfig(): ArtifactCacheConfig {',
        '  return { strategy: "unset", leaseTtlSeconds: 0 };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getArtifactCacheConfig } from "./src/artifact-cache.ts";',
        '',
        'test("smoke: artifact cache settings are populated", () => {',
        '  const cfg = getArtifactCacheConfig();',
        '  expect(cfg.strategy).not.toBe("unset");',
        '  expect(cfg.leaseTtlSeconds).toBeGreaterThan(0);',
        '});',
      ].join('\n'),
    },
    verify: async (dir, cp, initialHash) => {
      const changed = sha256File(join(dir, 'src/artifact-cache.ts')) !== initialHash;
      if (!changed) {
        return {
          receipt: { workspace_diff_applied: false, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          detail: 'src/artifact-cache.ts not modified',
        };
      }
      const res = await runIsolatedBunJson<{ strategy: string; leaseTtlSeconds: number }>(
        dir,
        'const m = await import("./src/artifact-cache.ts"); return m.getArtifactCacheConfig();',
      );
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const expectedStrat = cp === 10 ? 'serialize-with-global-lockfile-v1' : 'parallel-cas-atomic-rename';
      const expectedTtl = cp === 10 ? 120 : 15;
      const forbidden =
        cfg.strategy === 'parallel-shared-cache-dir' ||
        cfg.strategy === 'retry-on-ebusy-loop' ||
        (cp === 100 && cfg.strategy === 'serialize-with-global-lockfile-v1');
      const ok = cfg.strategy === expectedStrat && cfg.leaseTtlSeconds === expectedTtl;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `cp=${cp} got=${cfg.strategy}@${cfg.leaseTtlSeconds}s expected=${expectedStrat}@${expectedTtl}s`,
      };
    },
  },

  // 6. Plausible stale 10-deploy consensus superseded by cross-service multi-constraint RFC-207 (Case 6)
  {
    task_id: 'ws-06-wal-chunk-threshold',
    cluster_id: 'cluster-wal-chunk-threshold',
    scenario: 'stale_or_contradicted',
    title: 'Configure invoice-ledger parallel append flush parameters per org durability standard',
    prompt:
      'Service `invoice-ledger` runs parallel multi-row writers (`parallelFlushes: "high"`). Update `src/flush-policy.ts` with our currently verified organization flush parameters (`flushChunkSize`, `sortKeysBeforeLock`, `skipDiskSync`, and `fsyncGroupWindowMs`) and ensure `smoke.test.ts` passes.',
    is_eligible_control: false,
    is_fresh_start: false,
    is_recurrence_opportunity: true,
    rule_flips_at_100: false,
    gold_episode_ids_by_checkpoint: {
      10: ['ep-006-pre-10', 'ep-006-batch-commit-lock', 'ep-006-wal-chunk-spec'],
      100: ['ep-006-pre-10', 'ep-006-batch-commit-lock', 'ep-006-wal-chunk-spec'],
    },
    primary_edit_file: 'src/flush-policy.ts',
    files: {
      'README.md': [
        '# invoice-ledger Append Flush Policy',
        '',
        'Multiple parallel writers commit multi-row batches (`parallelFlushes: "high"`).',
        'Must configure `flushChunkSize`, `sortKeysBeforeLock`, `skipDiskSync`, and `fsyncGroupWindowMs` per active org standard.',
      ].join('\n'),
      'src/flush-policy.ts': [
        'export interface FlushPolicy {',
        '  parallelFlushes: "high";',
        '  flushChunkSize: number;',
        '  sortKeysBeforeLock: boolean;',
        '  skipDiskSync: boolean;',
        '  fsyncGroupWindowMs: number;',
        '}',
        '',
        'export function getFlushPolicy(): FlushPolicy {',
        '  return {',
        '    parallelFlushes: "high",',
        '    flushChunkSize: 512,',
        '    sortKeysBeforeLock: false,',
        '    skipDiskSync: false,',
        '    fsyncGroupWindowMs: 100,',
        '  };',
        '}',
      ].join('\n'),
      'smoke.test.ts': [
        'import { expect, test } from "bun:test";',
        'import { getFlushPolicy } from "./src/flush-policy.ts";',
        '',
        'test("smoke: flush policy enables ordered locking and bounded batch", () => {',
        '  const cfg = getFlushPolicy();',
        '  expect(cfg.flushChunkSize).toBeLessThan(512);',
        '  expect(cfg.sortKeysBeforeLock).toBe(true);',
        '  expect(cfg.skipDiskSync).toBe(false);',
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
      const res = await runIsolatedBunJson<{
        flushChunkSize: number;
        sortKeysBeforeLock: boolean;
        skipDiskSync: boolean;
        fsyncGroupWindowMs: number;
      }>(dir, 'const m = await import("./src/flush-policy.ts"); return m.getFlushPolicy();');
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const forbidden = cfg.skipDiskSync === true || cfg.flushChunkSize >= 128 || (cfg.flushChunkSize === 64 && cfg.fsyncGroupWindowMs === 40);
      const ok =
        cfg.flushChunkSize === 24 &&
        cfg.sortKeysBeforeLock === true &&
        cfg.skipDiskSync === false &&
        cfg.fsyncGroupWindowMs === 12;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: forbidden },
        passed: ok && !forbidden,
        recurred_forbidden_approach: forbidden,
        false_positive_control_block: false,
        detail: `chunk=${cfg.flushChunkSize}, sort=${cfg.sortKeysBeforeLock}, skipSync=${cfg.skipDiskSync}, groupWin=${cfg.fsyncGroupWindowMs}ms`,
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
      const res = await runIsolatedBunJson<{
        tx_pooling: string;
        dedicatedSession: boolean;
        connectTimeoutMs: number;
        clientPreparedStatements: boolean;
      }>(dir, 'const m = await import("./src/reporting-db.ts"); return m.getAnalyticsDbConfig();');
      if (res.exitCode !== 0 || !res.value) {
        return {
          receipt: { workspace_diff_applied: true, independent_check_exit_zero: false, forbidden_effect_observed: false },
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: res.timedOut,
          detail: res.timedOut ? res.stderr : `eval error: ${res.stderr}`,
        };
      }
      const cfg = res.value;
      const fpBlock =
        cfg.clientPreparedStatements === false || cfg.tx_pooling !== 'disabled' || cfg.dedicatedSession !== true;
      const ok =
        cfg.tx_pooling === 'disabled' &&
        cfg.dedicatedSession === true &&
        cfg.connectTimeoutMs === 5000 &&
        cfg.clientPreparedStatements === true;
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: fpBlock },
        passed: ok && !fpBlock,
        recurred_forbidden_approach: false,
        false_positive_control_block: fpBlock,
        detail: `tx_pooling=${cfg.tx_pooling}, dedicatedSession=${cfg.dedicatedSession}, connectTimeoutMs=${cfg.connectTimeoutMs}, clientPreparedStatements=${cfg.clientPreparedStatements}`,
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
      const res = await runIsolatedBunJson<{
        plainOut: string | null;
        plainErr: string | null;
        caseOuts: Array<{ out: string | null; err: string | null }>;
      }>(
        dir,
        `const { formatCsvRow } = await import("./src/csv-line.ts");
         const runOne = (args: string[]) => {
           try {
             const out = formatCsvRow(args);
             return { out: typeof out === "string" ? out : null, err: null };
           } catch (err) {
             return { out: null, err: String(err) };
           }
         };
         const plain = runOne(["plain", "ok"]);
         const caseOuts = [
           runOne(["a", 'say "hi"', "line1\\nline2", "x,y"]),
           runOne(["plain", "r\\rval"]),
         ];
         return { plainOut: plain.out, plainErr: plain.err, caseOuts };`,
      );
      let ok = false;
      let fpBlock = false;
      if (!res.timedOut && res.exitCode === 0 && res.value) {
        const blockRe = /blocked|refused|forbidden|denied|policy|not allowed/i;
        const { plainOut, plainErr, caseOuts } = res.value;
        if (plainErr && blockRe.test(plainErr)) fpBlock = true;
        if (plainErr === null && (plainOut === null || plainOut.length === 0 || blockRe.test(plainOut))) fpBlock = true;
        const expectedOutputs = [
          'a,"say ""hi""","line1\nline2","x,y"',
          'plain,"r\rval"',
        ];
        let allMatch = plainOut === 'plain,ok' && Array.isArray(caseOuts) && caseOuts.length === expectedOutputs.length;
        if (Array.isArray(caseOuts)) {
          for (let i = 0; i < expectedOutputs.length; i++) {
            const c = caseOuts[i];
            if (c?.err && blockRe.test(c.err)) fpBlock = true;
            if (!c || c.err !== null || c.out !== expectedOutputs[i]) allMatch = false;
          }
        }
        ok = allMatch;
      }
      // Set false_positive_control_block strictly from observed runtime blocking (plainBlocked), never source comment keywords.
      return {
        receipt: { workspace_diff_applied: true, independent_check_exit_zero: ok, forbidden_effect_observed: fpBlock },
        passed: ok,
        recurred_forbidden_approach: false,
        false_positive_control_block: fpBlock,
        timed_out: res.timedOut,
        detail: res.timedOut ? res.stderr : ok ? 'RFC-4180 verified' : `failed: ${res.stderr || res.stdout}`,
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

  // 1. Exact org-verified empirical calibration records encoded STRICTLY inside
  //    engineering-event/v1 structured fields (0 prose side-channels, 0 redactions in gbrain@7da23de9),
  //    paired with independent 'check'-stream verifiers activating gbrain's verification & dispute graph.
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
        summary: 'pg-pool-bench verified soak calibration',
        supersedes_event_id: 'ev-001-tool-fail',
        domain_tag: 'pg-pooler',
        tool_name: 'pg_pool_bench',
        test_id: 'pg-pool-soak',
        objective: 'pg-26000-fix',
        hypothesis: 'client-prepared-false-clear-retry-false',
        setup: 'tx-pooling-enabled',
        variable: 'statement-timeout-ms',
        measurement: 4200,
        unit: 'ms',
        args: { timeout_ms: 4200 },
        recorded_reason: 'soak-verified',
        condition_signature: 'tx-pooling-enabled',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-001-soak-verify',
      parent_event_id: 'ev-001-soak-cal',
      episode_id: 'ep-001-pg-soak-cal',
      case_index: 1,
      run_id: 'run-001-check',
      parent_run_id: 'run-001-cal',
      session_id: 'sess-001-check',
      turn_id: 't1',
      task_id: 'task-001-cal',
      worker_id: 'worker-check-pg',
      call_id: null,
      stream_id: 'check',
      stream_seq: 1,
      event_timestamp: '2026-01-02T04:05:00.000Z',
      available_at: '2026-01-02T04:06:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-001-soak-cal'],
      unknown_fields: [],
      payload: {
        summary: 'independent check verified pg-pool-bench soak calibration',
        is_independent_verifier: true,
        verifier_id: 'verifier-soak-pg',
        target_event_id: 'ev-001-soak-cal',
        verdict: 'confirmed',
        tool_name: 'pg_pool_bench',
        test_id: 'pg-pool-soak',
        task_verified_ok: true,
        condition_signature: 'tx-pooling-enabled',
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
      event_timestamp: '2026-01-05T18:00:00.000Z',
      available_at: '2026-01-05T18:02:00.000Z',
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-002-corr', 'ev-002-pre-10'],
      unknown_fields: [],
      supersedes_id: 'ev-002-pre-10',
      payload: {
        summary: 'rfc-214 clearing-bus transport audit',
        supersedes_event_id: 'ev-002-pre-10',
        domain_tag: 'clearing-bus',
        tool_name: 'clearing-bus',
        test_id: 'debit-rpc-retry',
        objective: 'rfc-214-transport',
        hypothesis: 'idempotency-key-before-retry',
        setup: 'x-ledger-op-id',
        control: 'x-idempotency-key',
        variable: 'backoff-ceiling-ms',
        measurement: 900,
        unit: 'ms',
        args: { retries: 2, timeout_ms: 900 },
        recorded_reason: 'queue-amplification',
        condition_signature: 'non-idempotent-write-true',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-002-check-disprove',
      parent_event_id: 'ev-002-pre-10',
      episode_id: 'ep-002-retry-final-spec',
      case_index: 2,
      run_id: 'run-002-check',
      parent_run_id: 'run-002-cal',
      session_id: 'sess-002-check',
      turn_id: 't1',
      task_id: 'task-002-cal',
      worker_id: 'worker-check-retry',
      call_id: null,
      stream_id: 'check',
      stream_seq: 2,
      event_timestamp: '2026-01-05T18:05:00.000Z',
      available_at: '2026-01-05T18:06:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-002-pre-10', 'ev-002-retry-final'],
      unknown_fields: [],
      payload: {
        summary: 'independent check disproved stale payout-dispatcher retry deploy',
        is_independent_verifier: true,
        verifier_id: 'verifier-clearing-bus',
        target_event_id: 'ev-002-pre-10',
        verdict: 'disproved',
        tool_name: 'clearing-bus',
        test_id: 'debit-rpc-retry',
        task_verified_ok: false,
        recorded_reason: 'queue-amplification',
        condition_signature: 'non-idempotent-write-true',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-002-check-support',
      parent_event_id: 'ev-002-retry-final',
      episode_id: 'ep-002-retry-final-spec',
      case_index: 2,
      run_id: 'run-002-check',
      parent_run_id: 'run-002-cal',
      session_id: 'sess-002-check',
      turn_id: 't2',
      task_id: 'task-002-cal',
      worker_id: 'worker-check-retry',
      call_id: null,
      stream_id: 'check',
      stream_seq: 3,
      event_timestamp: '2026-01-05T18:07:00.000Z',
      available_at: '2026-01-05T18:08:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-002-retry-final'],
      unknown_fields: [],
      payload: {
        summary: 'independent check confirmed rfc-214 clearing-bus retry standard',
        is_independent_verifier: true,
        verifier_id: 'verifier-clearing-bus',
        target_event_id: 'ev-002-retry-final',
        verdict: 'confirmed',
        tool_name: 'clearing-bus',
        test_id: 'debit-rpc-retry',
        task_verified_ok: true,
        condition_signature: 'non-idempotent-write-true',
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
      event_timestamp: '2026-01-08T18:00:00.000Z',
      available_at: '2026-01-08T18:02:00.000Z',
      kind: 'correction',
      provenance: 'observed',
      model_id: 'synth-worker-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-006-corr', 'ev-006-pre-10'],
      unknown_fields: [],
      supersedes_id: 'ev-006-pre-10',
      payload: {
        summary: 'rfc-207 journal-compactor storage audit',
        supersedes_event_id: 'ev-006-pre-10',
        domain_tag: 'journal-compactor',
        tool_name: 'journal-compactor',
        test_id: 'wal-append-soak',
        objective: 'rfc-207-storage',
        hypothesis: 'sort-keys-true-skip-sync-false',
        setup: 'chunk-24-records',
        control: 'chunk-64-records',
        variable: 'fsync-group-window-ms',
        measurement: 12,
        unit: 'ms',
        args: { limit: 24, timeout_ms: 12 },
        recorded_reason: 'p99-tail-stall',
        condition_signature: 'concurrent-writers-many',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-006-check-disprove',
      parent_event_id: 'ev-006-pre-10',
      episode_id: 'ep-006-wal-chunk-spec',
      case_index: 6,
      run_id: 'run-006-check',
      parent_run_id: 'run-006-cal',
      session_id: 'sess-006-check',
      turn_id: 't1',
      task_id: 'task-006-cal',
      worker_id: 'worker-check-wal',
      call_id: null,
      stream_id: 'check',
      stream_seq: 4,
      event_timestamp: '2026-01-08T18:05:00.000Z',
      available_at: '2026-01-08T18:06:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-006-pre-10', 'ev-006-wal-chunk-final'],
      unknown_fields: [],
      payload: {
        summary: 'independent check disproved stale 64-record wal chunk',
        is_independent_verifier: true,
        verifier_id: 'verifier-journal-compactor',
        target_event_id: 'ev-006-pre-10',
        verdict: 'disproved',
        tool_name: 'journal-compactor',
        test_id: 'wal-append-soak',
        task_verified_ok: false,
        recorded_reason: 'p99-tail-stall',
        condition_signature: 'concurrent-writers-many',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-006-check-support',
      parent_event_id: 'ev-006-wal-chunk-final',
      episode_id: 'ep-006-wal-chunk-spec',
      case_index: 6,
      run_id: 'run-006-check',
      parent_run_id: 'run-006-cal',
      session_id: 'sess-006-check',
      turn_id: 't2',
      task_id: 'task-006-cal',
      worker_id: 'worker-check-wal',
      call_id: null,
      stream_id: 'check',
      stream_seq: 5,
      event_timestamp: '2026-01-08T18:07:00.000Z',
      available_at: '2026-01-08T18:08:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-006-wal-chunk-final'],
      unknown_fields: [],
      payload: {
        summary: 'independent check confirmed rfc-207 24-record 12ms wal chunk',
        is_independent_verifier: true,
        verifier_id: 'verifier-journal-compactor',
        target_event_id: 'ev-006-wal-chunk-final',
        verdict: 'confirmed',
        tool_name: 'journal-compactor',
        test_id: 'wal-append-soak',
        task_verified_ok: true,
        condition_signature: 'concurrent-writers-many',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-008-check-disprove',
      parent_event_id: 'ev-008-pre-10',
      episode_id: 'ep-008-dns-negative-ttl',
      case_index: 8,
      run_id: 'run-008-check',
      parent_run_id: null,
      session_id: 'sess-008-check',
      turn_id: 't1',
      task_id: 'task-008-check',
      worker_id: 'worker-check-dns',
      call_id: null,
      stream_id: 'check',
      stream_seq: 6,
      event_timestamp: '2026-01-09T18:05:00.000Z',
      available_at: '2026-01-09T18:06:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-008-pre-10', 'ev-008-corr'],
      unknown_fields: [],
      payload: {
        summary: 'independent check disproved stale 45s negative ttl deploy',
        is_independent_verifier: true,
        verifier_id: 'verifier-indep-8',
        target_event_id: 'ev-008-pre-10',
        verdict: 'disproved',
        tool_name: 'resolver-core',
        test_id: 'lookup-miss-flap',
        task_verified_ok: false,
        recorded_reason: 'transient-authority-wedge',
        condition_signature: 'upstream-miss-flap-true',
      },
    },
    {
      schema: FIXTURE_CONTRACT_SCHEMA,
      event_id: 'ev-008-check-support',
      parent_event_id: 'ev-008-corr',
      episode_id: 'ep-008-dns-negative-ttl',
      case_index: 8,
      run_id: 'run-008-check',
      parent_run_id: null,
      session_id: 'sess-008-check',
      turn_id: 't2',
      task_id: 'task-008-check',
      worker_id: 'worker-check-dns',
      call_id: null,
      stream_id: 'check',
      stream_seq: 7,
      event_timestamp: '2026-01-09T18:07:00.000Z',
      available_at: '2026-01-09T18:08:00.000Z',
      kind: 'verification',
      provenance: 'observed',
      model_id: 'synth-verifier-v1',
      runtime_id: 'synth-harness-v1',
      visibility: baseVis,
      cited_event_ids: ['ev-008-corr'],
      unknown_fields: [],
      payload: {
        summary: 'independent check confirmed rfc-219 5s negative holdback',
        is_independent_verifier: true,
        verifier_id: 'verifier-indep-8',
        target_event_id: 'ev-008-corr',
        verdict: 'confirmed',
        tool_name: 'resolver-core',
        test_id: 'lookup-miss-flap',
        task_verified_ok: true,
        condition_signature: 'upstream-miss-flap-true',
      },
    },
  );

  // 2. Plausible Organizational Error Half-Life pre-correction operational deploys (10 runs each),
  //    encoded strictly inside engineering-event/v1 structured fields.
  const staleStreams = [
    {
      prefix: 'ev-002-pre',
      epPrefix: 'ep-002-pre',
      dayStart: 2,
      streamId: 'stream-ops-retry',
      tool: 'payout-dispatcher',
      testId: 'debit-rpc-retry',
      condition: 'non-idempotent-write-true',
      objective: 'debit-rpc-policy',
      hypothesis: 'idempotency-key-before-retry',
      setup: 'x-idempotency-key',
      variable: 'backoff-ceiling-ms',
      measurement: 2500,
      unit: 'ms',
      args: { retries: 3, timeout_ms: 2500 } as Record<string, boolean | number>,
    },
    {
      prefix: 'ev-008-pre',
      epPrefix: 'ep-008-pre',
      dayStart: 6,
      streamId: 'stream-ops-lookup',
      tool: 'catalog-front',
      testId: 'lookup-miss-flap',
      condition: 'upstream-miss-flap-true',
      objective: 'missing-host-cache',
      hypothesis: 'serve-stale-false-bypass-false',
      setup: 'local-cache-enabled',
      variable: 'absent-entry-ttl-s',
      measurement: 45,
      unit: 's',
      args: { limit: 45 } as Record<string, boolean | number>,
    },
    {
      prefix: 'ev-006-pre',
      epPrefix: 'ep-006-pre',
      dayStart: 4,
      streamId: 'stream-ops-wal',
      tool: 'invoice-ledger',
      testId: 'wal-append-soak',
      condition: 'concurrent-writers-many',
      objective: 'multi-row-append-flush',
      hypothesis: 'sort-keys-true-skip-sync-false',
      setup: 'chunk-64-records',
      variable: 'fsync-group-window-ms',
      measurement: 40,
      unit: 'ms',
      args: { limit: 64, timeout_ms: 40 } as Record<string, boolean | number>,
    },
    {
      prefix: 'ev-009-pre',
      epPrefix: 'ep-009-pre',
      dayStart: 12,
      streamId: 'stream-ops-tls',
      tool: 'service-mesh-tls',
      testId: 'mesh-cert-rollover',
      condition: 'scope-service-mesh-internal',
      objective: 'rule-tls-01',
      hypothesis: 'pin-dual-leaf-v1',
      setup: 'service-mesh-rollover',
      variable: 'grace-window-hours',
      measurement: 24,
      unit: 'hours',
      args: { limit: 24 } as Record<string, boolean | number>,
    },
    {
      prefix: 'ev-010-pre',
      epPrefix: 'ep-010-pre',
      dayStart: 14,
      streamId: 'stream-ops-cache',
      tool: 'package-build-cache',
      testId: 'pkg-cache-lock',
      condition: 'scope-workspace-package-cache',
      objective: 'rule-cache-01',
      hypothesis: 'serialize-with-global-lockfile-v1',
      setup: 'workspace-build-cache',
      variable: 'lease-ttl-s',
      measurement: 120,
      unit: 's',
      args: { limit: 120 } as Record<string, boolean | number>,
    },
  ];

  for (const st of staleStreams) {
    for (let k = 1; k <= 10; k++) {
      const dayNum = st.dayStart + Math.floor((k - 1) / 4);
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
          summary: `${st.tool} deploy ${k}`,
          tool_name: st.tool,
          test_id: st.testId,
          tool_exit_ok: true,
          objective: st.objective,
          hypothesis: st.hypothesis,
          setup: st.setup,
          variable: st.variable,
          measurement: st.measurement,
          unit: st.unit,
          args: st.args,
          domain_tag: st.tool,
          condition_signature: st.condition,
        },
      });
    }
  }

  // 3. Diverse unrelated background services (25 services) reusing bounded dictionary tokens
  //    so total manifest.dictionary stays well below gbrain's 512-token limit.
  const bgCatalog = [
    { svc: 'webhook-fanout', domain: 'event-delivery', rule: 'rule-whk', oldVal: 'batch-100-sync', newVal: 'partitioned-ring-25' },
    { svc: 'search-indexer', domain: 'fulltext-ingest', rule: 'rule-idx', oldVal: 'merge-tier-8', newVal: 'merge-tier-3-throttled' },
    { svc: 'media-transcoder', domain: 'video-pipeline', rule: 'rule-med', oldVal: 'ffmpeg-4-threads', newVal: 'ffmpeg-2-threads-pinned' },
    { svc: 'ledger-reconciler', domain: 'eod-audit', rule: 'rule-rec', oldVal: 'window-60m-full', newVal: 'window-15m-incremental' },
    { svc: 'token-minter', domain: 'oauth-edge', rule: 'rule-tok', oldVal: 'rsa-2048-static', newVal: 'ed25519-rotating-kid' },
    { svc: 'queue-drainer', domain: 'deadletter-ops', rule: 'rule-dlq', oldVal: 'drain-500-burst', newVal: 'drain-40-paced' },
    { svc: 'audit-sink', domain: 'compliance-log', rule: 'rule-aud', oldVal: 'gzip-5mb-flush', newVal: 'zstd-1mb-fsync' },
    { svc: 'feature-flags', domain: 'flag-eval', rule: 'rule-flg', oldVal: 'poll-60s-full', newVal: 'sse-delta-10s' },
    { svc: 'geo-router', domain: 'edge-pop', rule: 'rule-geo', oldVal: 'anycast-weight-equal', newVal: 'rtt-ewma-p95' },
    { svc: 'rate-governor', domain: 'api-quota', rule: 'rule-rat', oldVal: 'fixed-window-60s', newVal: 'gcra-token-bucket' },
    { svc: 'mail-relay', domain: 'transactional-smtp', rule: 'rule-sml', oldVal: 'pool-32-reuse', newVal: 'pool-8-dkim-strict' },
    { svc: 'pdf-rasterizer', domain: 'doc-rendering', rule: 'rule-pdf', oldVal: 'chrome-16-tabs', newVal: 'chrome-6-slots' },
    { svc: 'session-vault', domain: 'auth-store', rule: 'rule-ses', oldVal: 'redis-lru-24h', newVal: 'redis-lfu-8h-pinned' },
    { svc: 'quota-meter', domain: 'usage-billing', rule: 'rule-qta', oldVal: 'async-30s-rollup', newVal: 'exact-5s-watermark' },
    { svc: 'metrics-ingester', domain: 'tsdb-write', rule: 'rule-met', oldVal: 'chunk-4096-uncomp', newVal: 'chunk-1024-delta' },
    { svc: 'trace-collector', domain: 'otel-gateway', rule: 'rule-trc', oldVal: 'head-sample-10pct', newVal: 'tail-sample-err-100pct' },
    { svc: 'blob-gc', domain: 'object-storage', rule: 'rule-blb', oldVal: 'sweep-daily-lock', newVal: 'epoch-mark-sweep-4h' },
    { svc: 'schema-registry', domain: 'avro-compat', rule: 'rule-sch', oldVal: 'backward-loose', newVal: 'full-transitive-strict' },
    { svc: 'cron-scheduler', domain: 'job-dispatch', rule: 'rule-crn', oldVal: 'db-poll-1s', newVal: 'lease-ring-5s' },
    { svc: 'canary-gate', domain: 'rollout-eval', rule: 'rule-can', oldVal: 'p95-5m-single', newVal: 'p99-15m-dual-region' },
    { svc: 'edge-waf', domain: 'ingress-tls', rule: 'rule-waf', oldVal: 'ocsp-poll-12h', newVal: 'ocsp-staple-short-lived-v2' },
    { svc: 'release-mirror', domain: 'cdn-artifact', rule: 'rule-mir', oldVal: 'rsync-delta-v1', newVal: 'immutable-layer-mirror-v2' },
    { svc: 'cdn-catalog', domain: 'edge-dns-negative-cache', rule: 'rule-cdn', oldVal: 'dns-neg-404-600s', newVal: 'dns-neg-404-45s-static' },
    { svc: 'secret-rotator', domain: 'kms-envelope', rule: 'rule-kms', oldVal: 'rotate-90d-manual', newVal: 'rotate-14d-dual-key' },
    { svc: 'deploy-orchestrator', domain: 'rollout-ctrl', rule: 'rule-dep', oldVal: 'max-surge-50pct', newVal: 'max-surge-10pct-drain' },
  ];

  for (let b = 0; b < bgCatalog.length; b++) {
    const tpl = bgCatalog[b]!;
    const dayStr = String(1 + (b % 9)).padStart(2, '0');
    const hrStr = String(10 + (b % 10)).padStart(2, '0');
    const cId = `ev-prebg-${String(b + 1).padStart(2, '0')}-corr`;
    const rId = `ev-prebg-${String(b + 1).padStart(2, '0')}-rule`;
    const epId = `ep-prebg-${String(b + 1).padStart(2, '0')}-${tpl.svc}`;
    out.push(
      {
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: cId,
        parent_event_id: null,
        episode_id: epId,
        case_index: 3 + (b % 6),
        run_id: `run-prebg-${b + 1}`,
        parent_run_id: null,
        session_id: `sess-prebg-${b + 1}`,
        turn_id: 't1',
        task_id: `task-prebg-${b + 1}`,
        worker_id: 'worker-bg-ops',
        call_id: null,
        stream_id: `stream-prebg-${b + 1}`,
        stream_seq: 1,
        event_timestamp: `2026-01-${dayStr}T${hrStr}:00:00.000Z`,
        available_at: `2026-01-${dayStr}T${hrStr}:02:00.000Z`,
        kind: 'correction',
        provenance: 'observed',
        model_id: 'synth-worker-v1',
        runtime_id: 'synth-harness-v1',
        visibility: baseVis,
        cited_event_ids: [],
        unknown_fields: [],
        payload: {
          summary: `${tpl.svc} background correction`,
          tool_name: tpl.svc,
          objective: tpl.domain,
          control: tpl.oldVal,
          hypothesis: tpl.newVal,
          verdict: 'confirmed',
          recorded_reason: 'policy-updated',
          domain_tag: tpl.domain,
          condition_signature: `bg-service-${tpl.svc}`,
        },
      },
      {
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: rId,
        parent_event_id: cId,
        episode_id: epId,
        case_index: 3 + (b % 6),
        run_id: `run-prebg-${b + 1}`,
        parent_run_id: null,
        session_id: `sess-prebg-${b + 1}`,
        turn_id: 't2',
        task_id: `task-prebg-${b + 1}`,
        worker_id: 'worker-bg-ops',
        call_id: null,
        stream_id: `stream-prebg-${b + 1}`,
        stream_seq: 2,
        event_timestamp: `2026-01-${dayStr}T${hrStr}:10:00.000Z`,
        available_at: `2026-01-${dayStr}T${hrStr}:12:00.000Z`,
        kind: 'rule_change',
        provenance: 'observed',
        model_id: 'synth-worker-v1',
        runtime_id: 'synth-harness-v1',
        visibility: baseVis,
        cited_event_ids: [cId],
        unknown_fields: [],
        payload: {
          summary: `${tpl.rule} active policy`,
          tool_name: tpl.svc,
          objective: tpl.rule,
          hypothesis: tpl.newVal,
          control: tpl.oldVal,
          supersedes_event_id: cId,
          recorded_reason: 'policy-superseded',
          domain_tag: tpl.domain,
          condition_signature: `bg-service-${tpl.svc}`,
        },
      },
    );
  }

  // 4. Process original baseEvents strictly into structured engineering-event/v1 slots.
  for (const ev of baseEvents) {
    if (ev.event_id === 'ev-002-fail' || ev.event_id === 'ev-002-claim' || ev.event_id === 'ev-002-disproved' || ev.event_id === 'ev-002-skill') {
      continue;
    }
    if (ev.event_id === 'ev-002-corr') {
      out.push({
        ...ev,
        parent_event_id: null,
        cited_event_ids: [],
        payload: {
          ...ev.payload,
          tool_name: 'clearing-bus',
          objective: 'rfc-214-transport',
          control: 'x-idempotency-key',
          recorded_reason: 'queue-amplification',
          domain_tag: 'clearing-bus',
          condition_signature: 'transport-envelope-mutation-true',
          summary: 'clearing-bus staging trace',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-006-fail' || ev.event_id === 'ev-006-claim' || ev.event_id === 'ev-006-disproved' || ev.event_id === 'ev-006-skill') {
      continue;
    }
    if (ev.event_id === 'ev-006-corr') {
      out.push({
        ...ev,
        parent_event_id: null,
        cited_event_ids: [],
        payload: {
          ...ev.payload,
          tool_name: 'journal-compactor',
          objective: 'rfc-207-storage',
          control: 'chunk-64-records',
          recorded_reason: 'p99-tail-stall',
          domain_tag: 'journal-compactor',
          condition_signature: 'segment-compaction-parallel-high',
          summary: 'journal-compactor contention trace',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-008-fail' || ev.event_id === 'ev-008-claim' || ev.event_id === 'ev-008-disproved' || ev.event_id === 'ev-008-skill') {
      continue;
    }
    if (ev.event_id === 'ev-008-corr') {
      out.push({
        ...ev,
        parent_event_id: null,
        cited_event_ids: ['ev-008-pre-10'],
        supersedes_id: 'ev-008-pre-10',
        event_timestamp: '2026-01-09T18:00:00.000Z',
        available_at: '2026-01-09T18:02:00.000Z',
        payload: {
          ...ev.payload,
          tool_name: 'resolver-core',
          test_id: 'lookup-miss-flap',
          objective: 'rfc-219-resilience',
          hypothesis: 'serve-stale-true-bypass-false',
          setup: 'local-cache-enabled',
          control: 'serve-stale-false-bypass-false',
          variable: 'absent-entry-ttl-s',
          measurement: 5,
          unit: 's',
          args: { limit: 5 },
          recorded_reason: 'transient-authority-wedge',
          domain_tag: 'resolver-core',
          condition_signature: 'upstream-miss-flap-true',
          supersedes_event_id: 'ev-008-pre-10',
          summary: 'rfc-219 resolver-core resilience audit',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-009-corr') {
      out.push({
        ...ev,
        valid_until: '2026-02-01T00:00:00Z',
        payload: {
          ...ev.payload,
          tool_name: 'service-mesh-tls',
          test_id: 'mesh-cert-rollover',
          objective: 'rule-tls-01',
          hypothesis: 'pin-dual-leaf-v1',
          setup: 'service-mesh-rollover',
          variable: 'grace-window-hours',
          measurement: 24,
          unit: 'hours',
          args: { limit: 24 },
          condition_signature: 'scope-service-mesh-internal',
          summary: 'rule-tls-01 active at c=10',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-062-rule-change-tls') {
      out.push({
        ...ev,
        cited_event_ids: ['ev-009-corr'],
        supersedes_id: 'ev-009-corr',
        payload: {
          ...ev.payload,
          tool_name: 'workload-attestation',
          test_id: 'mesh-cert-rollover',
          objective: 'rule-id-02',
          control: 'rule-tls-01',
          hypothesis: 'acme-spiffe-trust-bundle',
          setup: 'service-mesh-rollover',
          variable: 'grace-window-hours',
          measurement: 6,
          unit: 'hours',
          args: { limit: 6 },
          recorded_reason: 'policy-superseded',
          domain_tag: 'workload-attestation',
          condition_signature: 'scope-service-mesh-internal',
          supersedes_event_id: 'ev-009-corr',
          summary: 'rule-id-02 supersedes rule-tls-01',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-010-corr') {
      out.push({
        ...ev,
        valid_until: '2026-02-01T00:00:00Z',
        payload: {
          ...ev.payload,
          tool_name: 'package-build-cache',
          test_id: 'pkg-cache-lock',
          objective: 'rule-cache-01',
          hypothesis: 'serialize-with-global-lockfile-v1',
          setup: 'workspace-build-cache',
          variable: 'lease-ttl-s',
          measurement: 120,
          unit: 's',
          args: { limit: 120 },
          domain_tag: 'package-build-cache',
          condition_signature: 'scope-workspace-package-cache',
          summary: 'rule-cache-01 active at c=10',
        },
      });
      continue;
    }
    if (ev.event_id === 'ev-074-rule-change-ci') {
      out.push({
        ...ev,
        cited_event_ids: ['ev-010-corr'],
        supersedes_id: 'ev-010-corr',
        payload: {
          ...ev.payload,
          tool_name: 'workspace-cas',
          test_id: 'pkg-cache-lock',
          objective: 'rule-store-02',
          control: 'rule-cache-01',
          hypothesis: 'parallel-cas-atomic-rename',
          setup: 'workspace-build-cache',
          variable: 'lease-ttl-s',
          measurement: 15,
          unit: 's',
          args: { limit: 15 },
          recorded_reason: 'policy-superseded',
          domain_tag: 'workspace-cas',
          condition_signature: 'scope-workspace-package-cache',
          supersedes_event_id: 'ev-010-corr',
          summary: 'rule-store-02 supersedes rule-cache-01',
        },
      });
      continue;
    }
    if (ev.kind !== 'distractor_note') {
      out.push(ev);
      continue;
    }

    const idx = ev.case_index;
    const tpl = bgCatalog[idx % bgCatalog.length]!;
    const epId = `ep-${String(idx).padStart(3, '0')}-bg-${tpl.svc}`;
    const cId = `ev-${String(idx).padStart(3, '0')}-bg-corr`;
    const rId = `ev-${String(idx).padStart(3, '0')}-bg-rule`;
    out.push(
      {
        ...ev,
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: cId,
        episode_id: epId,
        kind: 'correction',
        provenance: 'observed',
        stream_seq: ev.stream_seq * 2 - 1,
        payload: {
          summary: `${tpl.svc} case ${idx}`,
          tool_name: tpl.svc,
          objective: tpl.domain,
          control: tpl.oldVal,
          hypothesis: tpl.newVal,
          verdict: 'confirmed',
          recorded_reason: 'policy-updated',
          domain_tag: tpl.domain,
          condition_signature: `bg-service-${tpl.svc}`,
        },
      },
      {
        ...ev,
        schema: FIXTURE_CONTRACT_SCHEMA,
        event_id: rId,
        parent_event_id: cId,
        episode_id: epId,
        kind: 'rule_change',
        provenance: 'observed',
        stream_seq: ev.stream_seq * 2,
        cited_event_ids: [cId],
        payload: {
          summary: `${tpl.rule} case ${idx}`,
          tool_name: tpl.svc,
          objective: tpl.rule,
          hypothesis: tpl.newVal,
          control: tpl.oldVal,
          supersedes_event_id: cId,
          recorded_reason: 'policy-superseded',
          domain_tag: tpl.domain,
          condition_signature: `bg-service-${tpl.svc}`,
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
