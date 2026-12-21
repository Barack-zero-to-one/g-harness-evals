/**
 * Deterministic fail-closed validator for a read-only stripped review skill bundle
 * (mounted at /opt/gstack-review-v1.113.1.0:ro in treatment containers).
 *
 * Proves:
 *   1. Zero overlap against every excluded target module path.
 *   2. Zero forbidden repository trees (CHANGELOG.md, test/, tests/, docs/, .git/,
 *      careful/, setup, AGENTS.md, CLAUDE.md, GEMINI.md, .claude/, .github/).
 *   3. Strict allowlist enforcement (only explicit review skill/section/checklist/
 *      reference files and non-overlapping review helper executables).
 *   4. Zero path traversal or symlink escapes when scanning a directory on disk.
 *   5. Deterministic SHA-256 manifest digest over sorted (relPath, sha256) entries.
 */

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';

export const DEFAULT_REVIEW_BUNDLE_ALLOWLIST_FILES: readonly string[] = [
  'review/SKILL.md',
  'review/checklist.md',
  'review/sections/preamble.md',
  'review/sections/edge-case-audit.md',
  'review/sections/shared-code-reuse.md',
  'review/references/blocker-gate.md',
  'review/references/secondary-flows.md',
  'bin/gstack-skill-start',
  'bin/gstack-review-precision',
  'bin/gstack-gate-diff',
  'bin/gstack-review-log',
] as const;

export const DEFAULT_REVIEW_BUNDLE_REQUIRED_FILES: readonly string[] = [
  'review/SKILL.md',
  'review/checklist.md',
  'review/references/blocker-gate.md',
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

export interface BundleValidationViolation {
  code:
    | 'PATH_TRAVERSAL'
    | 'SYMLINK_FORBIDDEN'
    | 'TARGET_MODULE_OVERLAP'
    | 'FORBIDDEN_REPO_PATH'
    | 'NON_ALLOWLISTED_FILE'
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
  const allowlist = new Set(input.allowlistFiles ?? DEFAULT_REVIEW_BUNDLE_ALLOWLIST_FILES);
  const required = input.requiredFiles ?? DEFAULT_REVIEW_BUNDLE_REQUIRED_FILES;
  const forbiddenExact = new Set(FORBIDDEN_BUNDLE_EXACT_PATHS.map((p) => p.toLowerCase()));

  const digests: BundleFileDigest[] = [];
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

    // 1. Target module overlap check (exact relative path, suffix path, or identical target module filename)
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

    // 2. Forbidden repository trees & files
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

    // 3. Strict allowlist enforcement
    if (!allowlist.has(norm)) {
      violations.push({
        code: 'NON_ALLOWLISTED_FILE',
        relPath: norm,
        detail: `file is outside the explicit stripped /review allowlist: ${norm}`,
      });
    }

    seenNormalized.add(norm);
    digests.push({
      rel_path: norm,
      bytes: item.content.byteLength,
      sha256: createHash('sha256').update(item.content).digest('hex'),
    });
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
        detail: `required /review file missing from stripped bundle: ${reqPath}`,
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
    forbidden_path_count: violations.filter((v) => v.code === 'FORBIDDEN_REPO_PATH').length,
    non_allowlisted_count: violations.filter((v) => v.code === 'NON_ALLOWLISTED_FILE').length,
    missing_required_count: violations.filter((v) => v.code === 'MISSING_REQUIRED_FILE').length,
    manifest_sha256: manifestSha256,
    files: digests,
    violations,
  };
}
