/**
 * Deterministic fail-closed validator and real-commit materializer for a read-only
 * stripped review skill bundle (mounted at /opt/gstack-review-v1.113.1.0:ro).
 *
 * Security & correctness invariants:
 *   1. Zero path/basename overlap against every excluded target & companion path
 *      covering all 18 evaluated cases (21 paths total).
 *   2. Explicitly bans leaky transitive helpers (including bin/gstack-review-log,
 *      bin/gstack-state-matrix, bin/gstack-contributor-mode, bin/gstack-review-scope,
 *      bin/gstack-skill-route, bin/gstack-config) and forbidden repo trees
 *      (CHANGELOG.md, test/, tests/, docs/, .git/, careful/, setup, .claude/, etc.).
 *   3. Strict allowlist enforcement over the exact verified-clean 59-file transitive
 *      closure of gstack-skill-start, gstack-review-precision, and gstack-gate-diff.
 *   4. Static code dependency scanning WITHOUT prose/comment false positives:
 *      - Compiled binaries (NUL byte / ELF / Mach-O / PE): full printable ASCII strings
 *        scan (minLen=6) against all excluded target paths/stems, banned helpers, and
 *        test/helpers/.
 *      - JS/TS modules: comment-stripped static import / export-from / require /
 *        dynamic import() target checks (both leak scan & closure completeness).
 *      - Shell scripts: comment-stripped source / . / relative path & variable lib-path
 *        checks (both leak scan & closure completeness).
 *      - Markdown docs (*.md): governed by strict path allowlist & forbidden-path rules
 *        (never false-positiving on ordinary prose mentioning helper names or "setup").
 *   5. Zero path traversal or symlink escapes on disk.
 *   6. Deterministic sorted SHA-256 manifest digest over (sha256, rel_path) pairs.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';

export const DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES: readonly string[] = [
  'bin/gstack-bun-version.sh',
  'bin/gstack-doctor-components.sh',
  'bin/gstack-gate-diff',
  'bin/gstack-gbrain-home.sh',
  'bin/gstack-git-fast.sh',
  'bin/gstack-harness-pid.sh',
  'bin/gstack-install-verdict.sh',
  'bin/gstack-lab-env.sh',
  'bin/gstack-lock.sh',
  'bin/gstack-remote-identity.sh',
  'bin/gstack-review-precision',
  'bin/gstack-session-kind',
  'bin/gstack-skill-start',
  'bin/gstack-slug',
  'bin/gstack-state-root.sh',
  'bin/gstack-wtree',
  'lib/bun-isolation.ts',
  'lib/claude-bin.ts',
  'lib/default-base.ts',
  'lib/diff-parts.ts',
  'lib/diff-scope.ts',
  'lib/egress-receipt.ts',
  'lib/frontend-scope.ts',
  'lib/gate-diff/classify.ts',
  'lib/gate-diff/git.ts',
  'lib/gate-diff/index.ts',
  'lib/gate-diff/render.ts',
  'lib/gate-diff/tags.ts',
  'lib/gate-diff/types.ts',
  'lib/gate-outcomes.ts',
  'lib/outside-consent.ts',
  'lib/result-codes-autoplan.ts',
  'lib/result-codes-browse.ts',
  'lib/result-codes-budget.ts',
  'lib/result-codes-capy.ts',
  'lib/result-codes-ci-audit.ts',
  'lib/result-codes-clean.ts',
  'lib/result-codes-complexity-killer.ts',
  'lib/result-codes-e2e.ts',
  'lib/result-codes-eval.ts',
  'lib/result-codes-plain.ts',
  'lib/result-codes-plan.ts',
  'lib/result-codes-port.ts',
  'lib/result-codes-pregate.ts',
  'lib/result-codes-release.ts',
  'lib/result-codes.ts',
  'lib/review-dismissal-memory.ts',
  'lib/review-hunks.ts',
  'lib/review-precision.ts',
  'lib/script-invocation.ts',
  'lib/spawn-sync.ts',
  'lib/state-root.ts',
  'review/SKILL.md',
  'review/checklist.md',
  'review/references/blocker-gate.md',
  'review/references/secondary-flows.md',
  'review/sections/edge-case-audit.md',
  'review/sections/preamble.md',
  'review/sections/shared-code-reuse.md',
] as const;

export const DEFAULT_REVIEW_BUNDLE_ALLOWLIST_FILES: readonly string[] = [
  ...DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES,
  'bin/gstack-skill-end',
  'bin/gstack-diff-scope',
  'bin/gstack-paths',
  'bin/gstack-codex-probe',
] as const;

export const FORBIDDEN_LEAKY_HELPER_PATHS: readonly string[] = [
  'bin/gstack-review-log',
  'bin/gstack-state-matrix',
  'bin/gstack-contributor-mode',
  'bin/gstack-review-scope',
  'bin/gstack-skill-route',
  'bin/gstack-config',
  'bin/gstack-outside-voice',
  'bin/gstack-gbrain-detect',
  'bin/gstack-gbrain-sync.ts',
  'bin/gstack-memory-ingest.ts',
  'scripts/build.sh',
] as const;

export const FORBIDDEN_BUNDLE_EXACT_PATHS: readonly string[] = [
  'CHANGELOG.md',
  'setup',
  'AGENTS.md',
  'CLAUDE.md',
  'CLAUDE.local.md',
  'GEMINI.md',
  '.cursorrules',
  '.clinerules',
  '.windsurfrules',
] as const;

export const FORBIDDEN_BUNDLE_DIR_PREFIXES: readonly string[] = [
  '.git/',
  '.github/',
  '.claude/',
  'test/',
  'tests/',
  'docs/',
  'careful/',
] as const;

export const FORBIDDEN_CODE_REF_MARKERS: readonly string[] = [
  'test/helpers/',
  'lib/review-evidence.ts',
  'lib/branch-review-rounds.ts',
  'lib/ship-budget.ts',
  'bin/gstack-review-log',
  'bin/gstack-state-matrix',
  'bin/gstack-contributor-mode',
  'bin/gstack-review-scope',
  'bin/gstack-skill-route',
  'bin/gstack-outside-voice',
] as const;

export interface BundleValidationViolation {
  code:
    | 'PATH_TRAVERSAL'
    | 'SYMLINK_FORBIDDEN'
    | 'TARGET_MODULE_OVERLAP'
    | 'FORBIDDEN_LEAKY_HELPER'
    | 'FORBIDDEN_REPO_PATH'
    | 'NON_ALLOWLISTED_FILE'
    | 'CONTENT_OR_BINARY_STRING_LEAK'
    | 'BROKEN_SOURCE_CLOSURE'
    | 'MISSING_REQUIRED_FILE'
    | 'EMPTY_BUNDLE';
  relPath: string;
  detail: string;
}

export interface BundleFileDigest {
  rel_path: string;
  bytes: number;
  sha256: string;
}

export interface StrippedReviewBundleValidationResult {
  valid: boolean;
  file_count: number;
  target_overlap_count: number;
  leaky_helper_count: number;
  content_or_binary_leak_count: number;
  broken_source_closure_count: number;
  forbidden_path_count: number;
  non_allowlisted_count: number;
  missing_required_count: number;
  manifest_sha256: string | null;
  files: BundleFileDigest[];
  violations: BundleValidationViolation[];
}

function normalizeRelPath(raw: string): string | null {
  if (!raw || raw.includes('\0') || raw.includes('\\')) return null;
  if (raw.startsWith('/')) return null;
  const parts = raw.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) return null;
  return posix.normalize(raw);
}

/**
 * Extract printable ASCII strings (length >= minLen) from arbitrary text or compiled
 * binary buffers, mirroring GNU `strings -n 6` deterministically in-process.
 */
export function extractPrintableAsciiStrings(buf: Buffer, minLen = 6): string[] {
  const out: string[] = [];
  let start = -1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    const printable = (b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d;
    if (printable) {
      if (start === -1) start = i;
    } else if (start !== -1) {
      if (i - start >= minLen) out.push(buf.subarray(start, i).toString('latin1'));
      start = -1;
    }
  }
  if (start !== -1 && buf.length - start >= minLen) {
    out.push(buf.subarray(start).toString('latin1'));
  }
  return out;
}

function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.includes(0)) return true;
  if (buf.length >= 4) {
    // ELF, Mach-O, PE magic headers
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    if ((buf[0] === 0xcf && buf[1] === 0xfa && buf[2] === 0xed && buf[3] === 0xfe) || (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)) return true;
  }
  return false;
}

function stripJsComments(code: string): string {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function stripShellComments(code: string): string {
  return code
    .split('\n')
    .filter((line, idx) => idx === 0 || !line.trimStart().startsWith('#'))
    .join('\n');
}

function buildBinaryLeakTokens(excludedTargetPaths: readonly string[]): string[] {
  const tokens = new Set<string>();
  for (const raw of excludedTargetPaths) {
    const clean = raw.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase();
    if (!clean) continue;
    tokens.add(clean);
    const base = posix.basename(clean);
    if (base && base !== 'setup' && base.length >= 6) {
      tokens.add(base);
      const stem = base.replace(/\.(?:ts|tsx|js|mjs|cjs|sh)$/i, '');
      if (stem.length >= 8) tokens.add(stem);
    }
  }
  for (const m of FORBIDDEN_CODE_REF_MARKERS) tokens.add(m.toLowerCase());
  return [...tokens].sort();
}

const JS_IMPORT_RE = /(?:import\s+(?:type\s+)?(?:[^'"]+\s+from\s+)?|export\s+(?:type\s+)?[^'"]+\s+from\s+|require\s*\(\s*|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
const SHELL_SOURCE_RE = /(?:^|[;&\n\s])(?:source|\.)\s+["']?(?:\$\{?[A-Za-z0-9_]+\}?\/)?([A-Za-z0-9_./-]+\.sh)["']?/gm;
const SHELL_LIB_REF_RE = /\.\.\/((?:lib|scripts|test|careful)\/[A-Za-z0-9_./-]+)/g;

function resolveLocalRef(fromRelPath: string, ref: string): string | null {
  const dir = posix.dirname(fromRelPath);
  const joined = dir === '.' ? ref : posix.join(dir, ref);
  const norm = posix.normalize(joined);
  if (norm.startsWith('..') || norm.startsWith('/')) return null;
  return norm;
}

function isJsTsFile(relPath: string, text: string): boolean {
  if (/\.(?:ts|tsx|js|mjs|cjs)$/i.test(relPath)) return true;
  const firstLine = text.split('\n', 1)[0] ?? '';
  return /^#!.*\b(?:bun|node)\b/.test(firstLine);
}

function isShellFile(relPath: string, text: string): boolean {
  if (relPath.endsWith('.sh')) return true;
  const firstLine = text.split('\n', 1)[0] ?? '';
  return /^#!.*\b(?:ba|z|da)?sh\b/.test(firstLine);
}

function collectDiskFiles(
  rootDir: string,
  relPrefix: string,
  files: Array<{ relPath: string; content: Buffer }>,
  violations: BundleValidationViolation[],
): void {
  const dir = relPrefix ? join(rootDir, relPrefix) : rootDir;
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of entries) {
    const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
    const full = join(rootDir, relPath);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      violations.push({
        code: 'SYMLINK_FORBIDDEN',
        relPath,
        detail: `symbolic link refused in stripped read-only review bundle: ${relPath}`,
      });
      continue;
    }
    if (st.isDirectory()) {
      collectDiskFiles(rootDir, relPath, files, violations);
    } else if (st.isFile()) {
      files.push({ relPath, content: readFileSync(full) });
    }
  }
}

export function materializeStrippedReviewBundle(input: {
  gstackRepoDir: string;
  commitSha: string;
  destDir: string;
  files?: readonly string[];
  makeReadOnly?: boolean;
}): { fileCount: number; files: string[] } {
  const files = [...(input.files ?? DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES)].sort();
  mkdirSync(input.destDir, { recursive: true });
  for (const rel of files) {
    const bytes = execFileSync('git', ['-C', input.gstackRepoDir, 'show', `${input.commitSha}:${rel}`]);
    const dest = join(input.destDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    const execMode = rel.startsWith('bin/') && !rel.endsWith('.sh') ? 0o555 : 0o444;
    writeFileSync(dest, bytes, { mode: execMode });
  }
  if (input.makeReadOnly !== false) {
    execFileSync('chmod', ['-R', 'a-w', input.destDir]);
  }
  return { fileCount: files.length, files };
}

export function validateStrippedReviewBundle(input: {
  rootDir?: string;
  entries?: ReadonlyArray<{ relPath: string; content: Buffer | string }>;
  excludedTargetPaths: readonly string[];
  allowlistFiles?: readonly string[];
  requiredFiles?: readonly string[];
}): StrippedReviewBundleValidationResult {
  const violations: BundleValidationViolation[] = [];
  const rawFiles: Array<{ relPath: string; content: Buffer }> = [];

  if (input.rootDir) {
    collectDiskFiles(input.rootDir, '', rawFiles, violations);
  } else if (input.entries) {
    for (const ent of input.entries) {
      rawFiles.push({
        relPath: ent.relPath,
        content: typeof ent.content === 'string' ? Buffer.from(ent.content, 'utf8') : ent.content,
      });
    }
  }

  const normalizedExcluded = new Set(
    input.excludedTargetPaths.map((p) => p.replace(/^\/+/, '').replace(/\/+$/, '').toLowerCase()),
  );
  const excludedBasenames = new Set(
    input.excludedTargetPaths.map((p) => posix.basename(p).toLowerCase()),
  );
  const leakyHelpers = new Set(FORBIDDEN_LEAKY_HELPER_PATHS.map((p) => p.toLowerCase()));
  const allowlist = new Set(input.allowlistFiles ?? DEFAULT_REVIEW_BUNDLE_ALLOWLIST_FILES);
  const required = input.requiredFiles ?? DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES;
  const forbiddenExact = new Set(FORBIDDEN_BUNDLE_EXACT_PATHS.map((p) => p.toLowerCase()));
  const binaryTokens = buildBinaryLeakTokens(input.excludedTargetPaths);
  const forbiddenCodeRefSet = new Set(FORBIDDEN_CODE_REF_MARKERS.map((m) => m.toLowerCase()));

  const digests: BundleFileDigest[] = [];
  const validEntries: Array<{ relPath: string; content: Buffer }> = [];
  const seenNormalized = new Set<string>();

  for (const item of rawFiles) {
    const norm = normalizeRelPath(item.relPath);
    if (!norm) {
      violations.push({
        code: 'PATH_TRAVERSAL',
        relPath: item.relPath,
        detail: `invalid or traversal path refused: ${item.relPath}`,
      });
      continue;
    }
    const lower = norm.toLowerCase();
    const baseLower = posix.basename(norm).toLowerCase();

    // 1. Target module overlap check
    let matchedTarget: string | null = null;
    if (normalizedExcluded.has(lower)) {
      matchedTarget = norm;
    } else {
      for (const excl of normalizedExcluded) {
        if (lower.endsWith('/' + excl) || lower.startsWith(excl + '/')) {
          matchedTarget = excl;
          break;
        }
      }
      if (!matchedTarget && excludedBasenames.has(baseLower)) {
        matchedTarget = baseLower;
      }
    }
    if (matchedTarget) {
      violations.push({
        code: 'TARGET_MODULE_OVERLAP',
        relPath: norm,
        detail: `path overlaps excluded target module (${matchedTarget})`,
      });
    }

    // 2. Explicitly banned transitive-leak helpers
    if (leakyHelpers.has(lower)) {
      violations.push({
        code: 'FORBIDDEN_LEAKY_HELPER',
        relPath: norm,
        detail: `helper transitively imports excluded target or test modules and is banned: ${norm}`,
      });
    }

    // 3. Forbidden repository trees & files
    const hitForbiddenExact = forbiddenExact.has(lower) || forbiddenExact.has(baseLower);
    const hitForbiddenPrefix = FORBIDDEN_BUNDLE_DIR_PREFIXES.some(
      (pref) => lower.startsWith(pref) || lower.includes('/' + pref),
    );
    if (hitForbiddenExact || hitForbiddenPrefix) {
      violations.push({
        code: 'FORBIDDEN_REPO_PATH',
        relPath: norm,
        detail: `path falls in forbidden repo tree/file class: ${norm}`,
      });
    }

    // 4. Strict allowlist enforcement
    if (!allowlist.has(norm)) {
      violations.push({
        code: 'NON_ALLOWLISTED_FILE',
        relPath: norm,
        detail: `file is outside the explicit stripped /review allowlist: ${norm}`,
      });
    }

    // 5. Compiled binary printable ASCII strings scan (zero prose false positives on text/md!)
    if (isBinaryBuffer(item.content)) {
      const printableJoined = extractPrintableAsciiStrings(item.content).join('\n').toLowerCase();
      for (const tok of binaryTokens) {
        if (printableJoined.includes(tok)) {
          violations.push({
            code: 'CONTENT_OR_BINARY_STRING_LEAK',
            relPath: norm,
            detail: `compiled binary strings reference excluded module/helper token "${tok}"`,
          });
          break;
        }
      }
    }

    seenNormalized.add(norm);
    validEntries.push({ relPath: norm, content: item.content });
    digests.push({
      rel_path: norm,
      bytes: item.content.byteLength,
      sha256: createHash('sha256').update(item.content).digest('hex'),
    });
  }

  // 6. Static code import / shell source closure & leak target check (ignores .md prose & comment-only lines)
  const checkCodeRefTarget = (ownerRel: string, resolved: string | null, rawRef: string): void => {
    const refLower = (resolved ?? rawRef).toLowerCase();
    const isExcludedTarget =
      (resolved !== null &&
        (normalizedExcluded.has(refLower) ||
          normalizedExcluded.has(refLower + '.ts') ||
          normalizedExcluded.has(refLower + '.js') ||
          normalizedExcluded.has(refLower + '.sh') ||
          leakyHelpers.has(refLower))) ||
      refLower.includes('test/helpers/') ||
      [...forbiddenCodeRefSet].some((m) => refLower.includes(m));
    if (isExcludedTarget) {
      violations.push({
        code: 'CONTENT_OR_BINARY_STRING_LEAK',
        relPath: ownerRel,
        detail: `code dependency "${rawRef}" references excluded target module or banned helper`,
      });
    }
  };

  for (const item of validEntries) {
    if (isBinaryBuffer(item.content) || item.relPath.endsWith('.md')) continue;
    const text = item.content.toString('utf8');

    if (isJsTsFile(item.relPath, text)) {
      const stripped = stripJsComments(text);
      for (const match of stripped.matchAll(JS_IMPORT_RE)) {
        const ref = match[1]!;
        const resolved = resolveLocalRef(item.relPath, ref);
        checkCodeRefTarget(item.relPath, resolved, ref);
        const candidates = resolved
          ? [resolved, resolved + '.ts', resolved + '.js', resolved + '/index.ts', resolved + '/index.js']
          : [];
        if (!candidates.some((c) => seenNormalized.has(c))) {
          violations.push({
            code: 'BROKEN_SOURCE_CLOSURE',
            relPath: item.relPath,
            detail: `local import "${ref}" resolves outside bundle or to missing file`,
          });
        }
      }
    }

    if (isShellFile(item.relPath, text)) {
      const stripped = stripShellComments(text);
      for (const match of stripped.matchAll(SHELL_SOURCE_RE)) {
        const shRef = match[1]!;
        const normSh = shRef.includes('/') ? shRef.replace(/^\.\//, '') : `bin/${shRef}`;
        const resolved = resolveLocalRef(item.relPath, shRef);
        checkCodeRefTarget(item.relPath, resolved ?? normSh, shRef);
        if (!seenNormalized.has(normSh) && !(resolved !== null && seenNormalized.has(resolved))) {
          violations.push({
            code: 'BROKEN_SOURCE_CLOSURE',
            relPath: item.relPath,
            detail: `shell source "${shRef}" missing from stripped bundle closure`,
          });
        }
      }
      for (const match of stripped.matchAll(SHELL_LIB_REF_RE)) {
        const relTarget = match[1]!;
        checkCodeRefTarget(item.relPath, relTarget, '../' + relTarget);
        if (!seenNormalized.has(relTarget)) {
          violations.push({
            code: 'BROKEN_SOURCE_CLOSURE',
            relPath: item.relPath,
            detail: `shell relative library reference "../${relTarget}" missing from stripped bundle closure`,
          });
        }
      }
    }
  }

  if (digests.length === 0) {
    violations.push({
      code: 'EMPTY_BUNDLE',
      relPath: '.',
      detail: 'stripped review bundle contains zero files',
    });
  }

  for (const reqPath of required) {
    if (!seenNormalized.has(reqPath)) {
      violations.push({
        code: 'MISSING_REQUIRED_FILE',
        relPath: reqPath,
        detail: `required /review file or sourced runtime closure helper missing from stripped bundle: ${reqPath}`,
      });
    }
  }

  digests.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
  const valid = violations.length === 0;
  const manifestText = digests.map((d) => `${d.sha256}  ${d.rel_path}\n`).join('');
  const manifestSha256 = valid ? createHash('sha256').update(manifestText).digest('hex') : null;

  return {
    valid,
    file_count: digests.length,
    target_overlap_count: violations.filter((v) => v.code === 'TARGET_MODULE_OVERLAP').length,
    leaky_helper_count: violations.filter((v) => v.code === 'FORBIDDEN_LEAKY_HELPER').length,
    content_or_binary_leak_count: violations.filter((v) => v.code === 'CONTENT_OR_BINARY_STRING_LEAK').length,
    broken_source_closure_count: violations.filter((v) => v.code === 'BROKEN_SOURCE_CLOSURE').length,
    forbidden_path_count: violations.filter((v) => v.code === 'FORBIDDEN_REPO_PATH').length,
    non_allowlisted_count: violations.filter((v) => v.code === 'NON_ALLOWLISTED_FILE').length,
    missing_required_count: violations.filter((v) => v.code === 'MISSING_REQUIRED_FILE').length,
    manifest_sha256: manifestSha256,
    files: digests,
    violations,
  };
}
