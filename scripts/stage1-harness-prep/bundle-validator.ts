/**
 * Deterministic fail-closed validator for a read-only stripped review skill bundle
 * (mounted at /opt/gstack-review-v1.113.1.0:ro in treatment containers).
 *
 * Proves:
 *   1. Zero overlap against every excluded target module path (covering all 18 cases
 *      across all distinct module clusters and companion/caller files).
 *   2. Zero forbidden repository trees (CHANGELOG.md, test/, tests/, docs/, .git/,
 *      careful/, setup, AGENTS.md, CLAUDE.md, GEMINI.md, .claude/, .github/) and
 *      explicitly banned transitive-leak helper binaries/scripts.
 *   3. Strict allowlist enforcement (only unmodified review/ skill docs, verified-clean
 *      review helper commands, and their verified-clean sourced .sh/.ts runtime closure).
 *   4. Static import / require / shell-source closure check AND full file content +
 *      printable ASCII strings scan (covering both text scripts and compiled binaries)
 *      for any transitive reference to excluded target modules or test/helpers/.
 *   5. Mandatory presence of every required review doc and sourced runtime closure file
 *      so offline execution in a single-commit --network none container exits 0.
 *   6. Zero path traversal or symlink escapes when scanning a directory on disk.
 *   7. Deterministic SHA-256 manifest digest over sorted (relPath, sha256) entries.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export const DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES: readonly string[] = [
  'review/SKILL.md',
  'review/checklist.md',
  'review/references/blocker-gate.md',
  'bin/gstack-skill-start',
  'bin/gstack-review-precision',
  'bin/gstack-gate-diff',
  'bin/gstack-review-log',
  'bin/gstack-state-root.sh',
  'bin/gstack-session-kind',
  'bin/gstack-lock.sh',
  'bin/gstack-lab-env.sh',
  'bin/gstack-wtree',
  'bin/gstack-slug',
  'lib/default-base.ts',
  'lib/diff-scope.ts',
] as const;

export const DEFAULT_REVIEW_BUNDLE_ALLOWLIST_FILES: readonly string[] = [
  ...DEFAULT_REVIEW_BUNDLE_REQUIRED_CLOSURE_FILES,
  'review/sections/preamble.md',
  'review/sections/edge-case-audit.md',
  'review/sections/shared-code-reuse.md',
  'review/references/secondary-flows.md',
  'bin/gstack-skill-end',
  'bin/gstack-diff-scope',
  'bin/gstack-paths',
  'bin/gstack-codex-probe',
] as const;

export const FORBIDDEN_LEAKY_HELPER_PATHS: readonly string[] = [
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

export const FORBIDDEN_CONTENT_MARKERS: readonly string[] = [
  'test/helpers/',
  'gstack-state-matrix',
  'gstack-contributor-mode',
  'gstack-review-scope',
  'gstack-skill-route',
  'gstack-outside-voice',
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
 * Extract printable ASCII strings (length >= 6) from arbitrary text or compiled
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

function buildExcludedContentTokens(excludedTargetPaths: readonly string[]): string[] {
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
  for (const m of FORBIDDEN_CONTENT_MARKERS) tokens.add(m.toLowerCase());
  return [...tokens].sort();
}

const LOCAL_IMPORT_RE = /(?:import\s+(?:[^'"]+\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"](\.\.?\/[^'"]+)['"]/g;
const SHELL_SOURCE_RE = /(?:^|[;&\n])\s*(?:source|\.)\s+["']?(?:\$\{?[A-Za-z0-9_]+\}?\/)?([A-Za-z0-9_./-]+\.sh)["']?/gm;

function resolveLocalRef(fromRelPath: string, ref: string): string | null {
  const dir = posix.dirname(fromRelPath);
  const joined = dir === '.' ? ref : posix.join(dir, ref);
  const norm = posix.normalize(joined);
  if (norm.startsWith('..') || norm.startsWith('/')) return null;
  return norm;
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
  const contentTokens = buildExcludedContentTokens(input.excludedTargetPaths);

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

    // 5. Full content + compiled binary printable-strings scan for transitive leak references
    const printableJoined = extractPrintableAsciiStrings(item.content).join('\n').toLowerCase();
    for (const tok of contentTokens) {
      if (printableJoined.includes(tok)) {
        violations.push({
          code: 'CONTENT_OR_BINARY_STRING_LEAK',
          relPath: norm,
          detail: `file content or binary strings reference excluded module/helper token "${tok}"`,
        });
        break;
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

  // 6. Verify static local import & shell `source` closure across all bundle files
  for (const item of validEntries) {
    const isTextCode = !item.content.includes(0);
    if (!isTextCode) continue;
    const text = item.content.toString('utf8');

    for (const match of text.matchAll(LOCAL_IMPORT_RE)) {
      const ref = match[1]!;
      const resolved = resolveLocalRef(item.relPath, ref);
      const candidates = resolved
        ? [resolved, resolved + '.ts', resolved + '.js', resolved + '/index.ts', resolved + '/index.js']
        : [];
      const foundInBundle = candidates.some((c) => seenNormalized.has(c));
      if (!foundInBundle) {
        violations.push({
          code: 'BROKEN_SOURCE_CLOSURE',
          relPath: item.relPath,
          detail: `local import "${ref}" resolves outside bundle or to missing file`,
        });
      }
    }

    if (item.relPath.startsWith('bin/') || item.relPath.endsWith('.sh')) {
      for (const match of text.matchAll(SHELL_SOURCE_RE)) {
        const shRef = match[1]!;
        const normSh = shRef.includes('/') ? shRef.replace(/^\.\//, '') : `bin/${shRef}`;
        const resolved = resolveLocalRef(item.relPath, shRef);
        const foundInBundle = seenNormalized.has(normSh) || (resolved !== null && seenNormalized.has(resolved));
        if (!foundInBundle) {
          violations.push({
            code: 'BROKEN_SOURCE_CLOSURE',
            relPath: item.relPath,
            detail: `shell source "${shRef}" missing from stripped bundle closure`,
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
