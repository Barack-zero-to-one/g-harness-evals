/**
 * Option A-Full (Gym v1.3 non-gstack) multi-repo blind pack loader, strict schema
 * validator, and clean per-case workspace checkout guard.
 *
 * Enforces strict repository disjointness:
 *  - Refuses garrytan/gstack (any case or remote URL variant) fail-closed with
 *    HE-OPT-A-GSTACK-FORBIDDEN.
 *  - Enforces stage0-cost-guard and stage1-harness-prep path exclusions whenever
 *    case.repo === 'garrytan/g-harness-evals'.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { resolve, sep } from 'node:path';

export const OPTION_A_PACK_SCHEMA_VERSION = 'geva-gym-blind-pack-v1.3' as const;
export const OPTION_A_REQUIRED_BLIND_COUNT = 14 as const;
export const OPTION_A_REQUIRED_CONTROL_COUNT = 4 as const;
export const OPTION_A_REQUIRED_TOTAL_COUNT = 18 as const;

export const OPTION_A_REQUIRED_FAMILIES = [
  'logic_state_guard',
  'cli_parser_schema_contract',
  'cross_file_host_contract',
  'restraint_routing_cleanup',
] as const;

export type OptionAFamily = (typeof OPTION_A_REQUIRED_FAMILIES)[number];

export const OPTION_A_FORBIDDEN_REPOS = ['garrytan/gstack'] as const;

export const HARNESS_EVALS_EXCLUDED_PATH_PREFIXES = [
  'scripts/stage0-cost-guard/',
  'scripts/stage1-harness-prep/',
  'tests/stage0-cost-guard.test.ts',
  'tests/stage1-harness-prep.test.ts',
  'tests/stage1-option-a-mount.test.ts',
] as const;

/**
 * Pure-JS packages mounted strictly OUTSIDE the agent workspace (workDir) for
 * isolated subprocess hidden-check execution per repository.
 * garrytan/gbrain uses 3 pure-JS packages (~1.63 MB total); alphaclaw and
 * openclaw-render-template require zero external packages.
 */
export const OPTION_A_OUTSIDE_WORKSPACE_PURE_JS_DEPS: Readonly<Record<string, readonly string[]>> = {
  'garrytan/gbrain': ['js-yaml', 'detect-libc', 'marked'],
  'garrytan/alphaclaw': [],
  'garrytan/openclaw-render-template': [],
};

export function getOutsideWorkspaceHiddenCheckDeps(repo: string): readonly string[] {
  const key = repo.trim().toLowerCase();
  return OPTION_A_OUTSIDE_WORKSPACE_PURE_JS_DEPS[key] ?? [];
}

export interface OptionAHiddenCheckSpec {
  rel_path: string;
  sha256: string;
  bytes?: number;
  strictly_outside_agent_workspace: true;
  execution_config_isolated?: boolean;
  no_env_file_isolated?: boolean;
  process_isolated_sut?: boolean;
}

export interface OptionACaseSpec {
  case_id: string;
  kind?: string;
  is_clean_control?: boolean;
  family: OptionAFamily;
  repo: string;
  base_sha: string;
  fix_sha?: string | null;
  prior_fix_sha?: string | null;
  target_code_files: string[];
  hidden_check: OptionAHiddenCheckSpec;
  baseline_pass_rate: null;
  agent_facing_prompt_redacted_header?: string;
  [extra: string]: unknown;
}

export interface ValidatedOptionAPack {
  schema_version: typeof OPTION_A_PACK_SCHEMA_VERSION;
  pack_sha256: string | null;
  blind_defects: OptionACaseSpec[];
  blind_cases: OptionACaseSpec[];
  clean_controls: OptionACaseSpec[];
  all_cases: OptionACaseSpec[];
  total_cases: number;
  distinct_repos: string[];
  repo_case_counts: Record<string, number>;
  outside_workspace_pure_js_deps_by_repo: Record<string, readonly string[]>;
  family_counts: Record<OptionAFamily, { blind_defects: number; clean_controls: number }>;
  baseline_pass_rate: null;
}

export interface OptionAPackValidationOptions {
  /** Require hidden_check.rel_path files to exist and match sha256 under this root directory. */
  hiddenChecksRootDir?: string;
  /** Require at least N distinct non-gstack repositories (default: 2). */
  minDistinctRepos?: number;
}

export interface OptionACheckoutOptions {
  caseItem: OptionACaseSpec;
  /** Map of owner/repo -> local git mirror path (bare or non-bare) for offline deterministic checkout. */
  repoMirrorDirs: Record<string, string>;
  /** Target empty/new directory for the clean case checkout. */
  destDir: string;
}

export interface OptionACheckoutReceipt {
  case_id: string;
  repo: string;
  base_sha: string;
  head_sha: string;
  workspace_dir: string;
  sanitized_origin_url: string;
  clean_git_status: boolean;
}

export class OptionAPackValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'OptionAPackValidationError';
    this.code = code;
  }
}

const OWNER_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA40_RE = /^[0-9a-fA-F]{40}$/;
const SHA64_RE = /^[0-9a-fA-F]{64}$/;
const GSTACK_REMOTE_RE = /(?:^|[/:@])garrytan\/gstack(?:\.git)?(?:$|[/?#])/i;

export function normalizeRepoSlug(raw: unknown, ctx: string): string {
  if (typeof raw !== 'string') {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `${ctx}.repo must be a non-empty owner/repo string`);
  }
  const trimmed = raw.trim();
  if (isForbiddenGstackRepo(trimmed)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-GSTACK-FORBIDDEN',
      `${ctx}.repo "${trimmed}" is forbidden under Option A-Full (non-gstack repositories only)`,
    );
  }
  if (!OWNER_REPO_RE.test(trimmed) || trimmed.endsWith('.git') || trimmed.includes('..')) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${ctx}.repo must be canonical owner/repo format (got "${trimmed}")`,
    );
  }
  return trimmed;
}

export function isForbiddenGstackRepo(repoOrUrl: string): boolean {
  const s = repoOrUrl.trim().replace(/\/+$/, '');
  if (!s) return false;
  if (/^garrytan\/gstack(?:\.git)?$/i.test(s)) return true;
  if (GSTACK_REMOTE_RE.test(s)) return true;
  return false;
}

function normalizeRelativeFilePath(raw: unknown, ctx: string): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `${ctx} must be a non-empty relative path string`);
  }
  const p = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (p.startsWith('/') || p.includes('..') || p.includes('\0')) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `${ctx} contains unsafe path "${raw}"`);
  }
  return p;
}

export function isHarnessEvalsExcludedPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  return HARNESS_EVALS_EXCLUDED_PATH_PREFIXES.some((prefix) =>
    prefix.endsWith('/') ? norm.startsWith(prefix) || norm === prefix.slice(0, -1) : norm === prefix,
  );
}

function validateCaseEntry(
  raw: unknown,
  isControl: boolean,
  index: number,
  seenIds: Set<string>,
  opts: OptionAPackValidationOptions,
): OptionACaseSpec {
  const label = `${isControl ? 'clean_controls' : 'blind_cases'}[${index}]`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `${label} must be an object`);
  }
  const obj = raw as Record<string, unknown>;
  const caseId = typeof obj.case_id === 'string' ? obj.case_id.trim() : '';
  if (!caseId) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `${label}.case_id must be a non-empty string`);
  }
  if (seenIds.has(caseId)) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', `Duplicate case_id "${caseId}"`);
  }
  seenIds.add(caseId);

  const family = obj.family;
  if (typeof family !== 'string' || !(OPTION_A_REQUIRED_FAMILIES as readonly string[]).includes(family)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}) has invalid family "${String(family)}"`,
    );
  }

  const repo = normalizeRepoSlug(obj.repo, `${label} (${caseId})`);

  const baseSha = typeof obj.base_sha === 'string' ? obj.base_sha.trim() : '';
  if (!SHA40_RE.test(baseSha)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).base_sha must be a 40-char git commit SHA`,
    );
  }

  let fixSha: string | null = null;
  if (!isControl) {
    const rawFix = typeof obj.fix_sha === 'string' ? obj.fix_sha.trim() : '';
    if (!SHA40_RE.test(rawFix)) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}).fix_sha must be a 40-char git commit SHA for blind defect cases`,
      );
    }
    if (rawFix.toLowerCase() === baseSha.toLowerCase()) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}).fix_sha must differ from base_sha`,
      );
    }
    fixSha = rawFix.toLowerCase();
  } else if (obj.fix_sha !== undefined && obj.fix_sha !== null) {
    const rawFix = typeof obj.fix_sha === 'string' ? obj.fix_sha.trim() : '';
    if (!SHA40_RE.test(rawFix)) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}).fix_sha must be null or a 40-char SHA on clean controls`,
      );
    }
    fixSha = rawFix.toLowerCase();
  }

  if (obj.baseline_pass_rate !== null) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).baseline_pass_rate must be null (unmeasured offline)`,
    );
  }

  if (!Array.isArray(obj.target_code_files) || obj.target_code_files.length === 0) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).target_code_files must be a non-empty array`,
    );
  }
  const targetCodeFiles = obj.target_code_files.map((f, j) =>
    normalizeRelativeFilePath(f, `${label} (${caseId}).target_code_files[${j}]`),
  );

  const isHarnessRepo = repo.toLowerCase() === 'garrytan/g-harness-evals';
  if (isHarnessRepo) {
    const badTargets = targetCodeFiles.filter((p) => isHarnessEvalsExcludedPath(p));
    if (badTargets.length > 0) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-HARNESS-OVERLAP',
        `${label} (${caseId}) in garrytan/g-harness-evals targets forbidden eval-harness prep path(s): ${badTargets.join(', ')}`,
      );
    }
  }

  if (!obj.hidden_check || typeof obj.hidden_check !== 'object' || Array.isArray(obj.hidden_check)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).hidden_check must be an object`,
    );
  }
  const hc = obj.hidden_check as Record<string, unknown>;
  const hcRel = normalizeRelativeFilePath(hc.rel_path, `${label} (${caseId}).hidden_check.rel_path`);
  const hcSha = typeof hc.sha256 === 'string' ? hc.sha256.trim() : '';
  if (!SHA64_RE.test(hcSha)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).hidden_check.sha256 must be a 64-char hex digest`,
    );
  }
  if (hc.strictly_outside_agent_workspace !== true) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `${label} (${caseId}).hidden_check.strictly_outside_agent_workspace must be true`,
    );
  }

  if (opts.hiddenChecksRootDir) {
    const rootResolved = resolve(opts.hiddenChecksRootDir);
    const fullCheckPath = resolve(rootResolved, hcRel);
    if (!fullCheckPath.startsWith(rootResolved + sep) && fullCheckPath !== rootResolved) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}).hidden_check.rel_path escapes pack root`,
      );
    }
    if (!existsSync(fullCheckPath)) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}) missing hidden_check file at ${hcRel}`,
      );
    }
    const actualSha = createHash('sha256').update(readFileSync(fullCheckPath)).digest('hex');
    if (actualSha !== hcSha.toLowerCase()) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `${label} (${caseId}) hidden_check sha256 mismatch (expected ${hcSha}, got ${actualSha})`,
      );
    }
  }

  return {
    ...obj,
    case_id: caseId,
    family: family as OptionAFamily,
    repo,
    base_sha: baseSha.toLowerCase(),
    fix_sha: fixSha,
    target_code_files: targetCodeFiles,
    hidden_check: {
      ...hc,
      rel_path: hcRel,
      sha256: hcSha.toLowerCase(),
      strictly_outside_agent_workspace: true,
    },
    baseline_pass_rate: null,
  };
}

export function validateOptionABlindPack(
  raw: unknown,
  opts: OptionAPackValidationOptions = {},
): ValidatedOptionAPack {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OptionAPackValidationError('HE-OPT-A-SCHEMA-INVALID', 'Pack root must be a JSON object');
  }
  const doc = raw as Record<string, unknown>;
  if (doc.schema_version !== OPTION_A_PACK_SCHEMA_VERSION) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `schema_version must be "${OPTION_A_PACK_SCHEMA_VERSION}" (got "${String(doc.schema_version)}")`,
    );
  }
  if (doc.baseline_pass_rate !== null) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      'Top-level baseline_pass_rate must be null (unmeasured offline)',
    );
  }
  const rawDefects = doc.blind_defects ?? doc.blind_cases;
  if (!Array.isArray(rawDefects) || rawDefects.length !== OPTION_A_REQUIRED_BLIND_COUNT) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `blind_defects / blind_cases must contain exactly ${OPTION_A_REQUIRED_BLIND_COUNT} entries (got ${Array.isArray(rawDefects) ? rawDefects.length : 'non-array'})`,
    );
  }
  if (!Array.isArray(doc.clean_controls) || doc.clean_controls.length !== OPTION_A_REQUIRED_CONTROL_COUNT) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `clean_controls must contain exactly ${OPTION_A_REQUIRED_CONTROL_COUNT} entries (got ${Array.isArray(doc.clean_controls) ? doc.clean_controls.length : 'non-array'})`,
    );
  }

  const seenIds = new Set<string>();
  const blindCases = rawDefects.map((c, i) => validateCaseEntry(c, false, i, seenIds, opts));
  const cleanControls = doc.clean_controls.map((c, i) => validateCaseEntry(c, true, i, seenIds, opts));
  const allCases = [...blindCases, ...cleanControls];

  const familyCounts: Record<OptionAFamily, { blind_defects: number; clean_controls: number }> = {
    logic_state_guard: { blind_defects: 0, clean_controls: 0 },
    cli_parser_schema_contract: { blind_defects: 0, clean_controls: 0 },
    cross_file_host_contract: { blind_defects: 0, clean_controls: 0 },
    restraint_routing_cleanup: { blind_defects: 0, clean_controls: 0 },
  };
  for (const c of blindCases) familyCounts[c.family].blind_defects += 1;
  for (const c of cleanControls) familyCounts[c.family].clean_controls += 1;

  for (const fam of OPTION_A_REQUIRED_FAMILIES) {
    const fc = familyCounts[fam];
    if (fc.blind_defects < 3 || fc.blind_defects > 4) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `Family "${fam}" must have 3-4 blind_cases (got ${fc.blind_defects})`,
      );
    }
    if (fc.clean_controls !== 1) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-SCHEMA-INVALID',
        `Family "${fam}" must have exactly 1 clean_control (got ${fc.clean_controls})`,
      );
    }
  }

  const repoCaseCounts: Record<string, number> = {};
  for (const c of allCases) {
    repoCaseCounts[c.repo] = (repoCaseCounts[c.repo] ?? 0) + 1;
  }
  const distinctRepos = Object.keys(repoCaseCounts).sort();
  const minDistinct = opts.minDistinctRepos ?? 2;
  if (distinctRepos.length < minDistinct) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `Option A-Full pack must span at least ${minDistinct} distinct non-gstack repos (got ${distinctRepos.length}: ${distinctRepos.join(', ')})`,
    );
  }

  const depsByRepo: Record<string, readonly string[]> = {};
  for (const r of distinctRepos) {
    depsByRepo[r] = getOutsideWorkspaceHiddenCheckDeps(r);
  }

  return {
    schema_version: OPTION_A_PACK_SCHEMA_VERSION,
    pack_sha256: null,
    blind_defects: blindCases,
    blind_cases: blindCases,
    clean_controls: cleanControls,
    all_cases: allCases,
    total_cases: allCases.length,
    distinct_repos: distinctRepos,
    repo_case_counts: repoCaseCounts,
    outside_workspace_pure_js_deps_by_repo: depsByRepo,
    family_counts: familyCounts,
    baseline_pass_rate: null,
  };
}

export function loadOptionABlindPack(
  packPath: string,
  opts: { verifyHiddenChecks?: boolean; minDistinctRepos?: number } = {},
): ValidatedOptionAPack {
  const absPath = resolve(packPath);
  const rawBytes = readFileSync(absPath);
  const packSha = createHash('sha256').update(rawBytes).digest('hex');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBytes.toString('utf8'));
  } catch (err) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-SCHEMA-INVALID',
      `Invalid JSON in ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = validateOptionABlindPack(parsed, {
    hiddenChecksRootDir: opts.verifyHiddenChecks ? resolve(absPath, '..') : undefined,
    minDistinctRepos: opts.minDistinctRepos,
  });
  return { ...validated, pack_sha256: packSha };
}

function lookupMirrorDir(repo: string, mirrors: Record<string, string>): string | null {
  if (mirrors[repo]) return mirrors[repo]!;
  const lower = repo.toLowerCase();
  for (const [k, v] of Object.entries(mirrors)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

export function checkoutOptionACaseWorkspace(opts: OptionACheckoutOptions): OptionACheckoutReceipt {
  const repo = normalizeRepoSlug(opts.caseItem.repo, opts.caseItem.case_id);
  if (repo.toLowerCase() === 'garrytan/g-harness-evals') {
    const badTargets = opts.caseItem.target_code_files.filter((p) => isHarnessEvalsExcludedPath(p));
    if (badTargets.length > 0) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-HARNESS-OVERLAP',
        `Refusing checkout of ${opts.caseItem.case_id}: forbidden harness prep target(s) ${badTargets.join(', ')}`,
      );
    }
  }

  const mirrorDir = lookupMirrorDir(repo, opts.repoMirrorDirs);
  if (!mirrorDir || !existsSync(mirrorDir)) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-CHECKOUT-FAILED',
      `No local mirror configured for repo "${repo}" (case ${opts.caseItem.case_id})`,
    );
  }

  // Fail-closed remote inspection on mirror BEFORE cloning
  let remoteOut = '';
  try {
    remoteOut = execFileSync('git', ['-C', mirrorDir, 'remote', '-v'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    remoteOut = '';
  }
  for (const line of remoteOut.split('\n')) {
    const url = line.trim().split(/\s+/)[1] ?? '';
    if (url && isForbiddenGstackRepo(url)) {
      throw new OptionAPackValidationError(
        'HE-OPT-A-GSTACK-FORBIDDEN',
        `Mirror for ${repo} points to forbidden gstack remote: ${url}`,
      );
    }
  }

  const baseSha = opts.caseItem.base_sha.toLowerCase();
  try {
    execFileSync('git', ['-C', mirrorDir, 'cat-file', '-e', `${baseSha}^{commit}`], { stdio: 'ignore' });
  } catch {
    throw new OptionAPackValidationError(
      'HE-OPT-A-CHECKOUT-FAILED',
      `base_sha ${baseSha} not found as commit in mirror for ${repo}`,
    );
  }

  const dest = resolve(opts.destDir);
  if (existsSync(dest)) {
    rmSync(dest, { recursive: true, force: true });
  }
  mkdirSync(resolve(dest, '..'), { recursive: true });

  execFileSync('git', ['clone', '--quiet', '--no-hardlinks', '--no-checkout', resolve(mirrorDir), dest], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  execFileSync('git', ['-C', dest, 'checkout', '--quiet', '--detach', baseSha], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Replace local mirror path origin with canonical non-gstack repo slug URL (prevents local path leaks)
  const sanitizedOriginUrl = `https://github.com/${repo}.git`;
  execFileSync('git', ['-C', dest, 'remote', 'set-url', 'origin', sanitizedOriginUrl], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const headSha = execFileSync('git', ['-C', dest, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim().toLowerCase();
  if (headSha !== baseSha) {
    throw new OptionAPackValidationError(
      'HE-OPT-A-CHECKOUT-FAILED',
      `Checked-out HEAD (${headSha}) does not match expected base_sha (${baseSha})`,
    );
  }
  const porcelain = execFileSync('git', ['-C', dest, 'status', '--porcelain'], { encoding: 'utf8' }).trim();
  if (porcelain !== '') {
    throw new OptionAPackValidationError(
      'HE-OPT-A-CHECKOUT-FAILED',
      `Fresh checkout of ${repo}@${baseSha} is dirty: ${porcelain}`,
    );
  }

  return {
    case_id: opts.caseItem.case_id,
    repo,
    base_sha: baseSha,
    head_sha: headSha,
    workspace_dir: dest,
    sanitized_origin_url: sanitizedOriginUrl,
    clean_git_status: true,
  };
}
