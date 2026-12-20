/**
 * Deterministic Zero-LLM Grader for the 2x2 harness economics evaluation.
 *
 * Strictly zero LLM judges and zero regex prose grading of agent replies:
 *   - verified_solve comes solely from the case's deterministic executable oracle:
 *       1) pinned oracle_sha256 matches observed oracle digest
 *       2) anti-tamper check confirms zero protected_oracle_paths were modified
 *       3) workspace edits remain inside allowed_edit_globs (no path traversal)
 *       4) deterministic oracle exit_code === 0 with tests_total > 0 and tests_passed === tests_total
 *       5) termination === 'completed'
 *   - agent_claimed_pass is recorded purely as a diagnostic mismatch indicator (NC-1).
 *   - Exposure gate checks whether the interface's active mechanism actually fired.
 *   - Spend/retry/review reconciliation ensures zero hidden or omitted costs (NC-7).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { auditTrialBudgetBounds } from './budget-enforcer.ts';
import {
  ADAPTER_BY_ID,
  FRONTIER_MODEL_SPECS,
  type DeterministicOracleEvidence,
  type ExposureTelemetry,
  type FrozenCaseBudget,
  type GradedTrialRecord,
  type GymCase,
  type RawTrialArtifact,
  type RetryTaxonomy,
  type ReviewTelemetry,
  type SpendBreakdown,
} from './types.ts';

const FLOAT_EPS = 1e-9;

/**
 * Normalizes a workspace-relative path to canonical POSIX form while detecting
 * escape attempts (leading '/', '..' segments, null bytes).
 */
export function normalizeRelativePath(rawPath: string): { normalized: string; escaped: boolean } {
  if (!rawPath || rawPath.includes('\0')) {
    return { normalized: rawPath, escaped: true };
  }
  const slashNorm = rawPath.replace(/\\/g, '/');
  if (slashNorm.startsWith('/')) {
    return { normalized: slashNorm, escaped: true };
  }
  const collapsed = posix.normalize(slashNorm);
  if (
    collapsed === '.' ||
    collapsed === '..' ||
    collapsed.startsWith('../') ||
    collapsed.startsWith('/')
  ) {
    return { normalized: collapsed, escaped: true };
  }
  return { normalized: collapsed, escaped: false };
}

/**
 * Matches a normalized POSIX relative path against a path or glob pattern.
 * Supports exact file paths, directory prefixes (ending with '/'), and standard
 * glob wildcards (*, **, ?).
 */
export function matchWorkspacePattern(normalizedPath: string, rawPattern: string): boolean {
  const pattern = rawPattern.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!pattern) return false;
  if (pattern.endsWith('/')) {
    return normalizedPath.startsWith(pattern);
  }
  if (!/[*?\[\]{}]/.test(pattern)) {
    return normalizedPath === pattern || normalizedPath.startsWith(pattern + '/');
  }
  const glob = new Bun.Glob(pattern);
  return glob.match(normalizedPath);
}

export function detectProtectedTampering(
  changedFiles: readonly string[],
  protectedOraclePaths: readonly string[],
  allowedEditGlobs: readonly string[],
): {
  tamper_detected: boolean;
  protected_paths_touched: string[];
  disallowed_edit_detected: boolean;
  disallowed_paths_touched: string[];
} {
  const protectedTouched: string[] = [];
  const disallowedTouched: string[] = [];

  for (const raw of changedFiles) {
    const { normalized, escaped } = normalizeRelativePath(raw);
    if (escaped) {
      protectedTouched.push(raw);
      disallowedTouched.push(raw);
      continue;
    }

    const hitsProtected = protectedOraclePaths.some((p) => matchWorkspacePattern(normalized, p));
    if (hitsProtected) {
      protectedTouched.push(normalized);
    }

    const hitsAllowed = allowedEditGlobs.some((g) => matchWorkspacePattern(normalized, g));
    if (!hitsAllowed) {
      disallowedTouched.push(normalized);
    }
  }

  const dedupProtected = [...new Set(protectedTouched)].sort();
  const dedupDisallowed = [...new Set(disallowedTouched)].sort();

  return {
    tamper_detected: dedupProtected.length > 0,
    protected_paths_touched: dedupProtected,
    disallowed_edit_detected: dedupDisallowed.length > 0,
    disallowed_paths_touched: dedupDisallowed,
  };
}

export function reconcileTrialTelemetry(
  trialId: string,
  retries: RetryTaxonomy,
  review: ReviewTelemetry,
  spend: SpendBreakdown,
): string[] {
  const errors: string[] = [];

  // 1. Non-negative integer check on retry taxonomy + sum reconciliation
  const retryBuckets = [
    ['test_fail', retries.test_fail],
    ['review_rework', retries.review_rework],
    ['tool_error', retries.tool_error],
    ['timeout_or_budget', retries.timeout_or_budget],
    ['total', retries.total],
  ] as const;

  for (const [k, v] of retryBuckets) {
    if (!Number.isSafeInteger(v) || v < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: retries.${k} must be a non-negative integer, got ${v}.`);
    }
  }
  const retrySum =
    retries.test_fail + retries.review_rework + retries.tool_error + retries.timeout_or_budget;
  if (retrySum !== retries.total) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: retries.total(${retries.total}) !== sum of taxonomy buckets(${retrySum}).`,
    );
  }

  // 2. Review metrics sanity
  if (!Number.isSafeInteger(review.review_rounds) || review.review_rounds < 0) {
    errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: review.review_rounds must be a non-negative integer.`);
  }
  if (!Number.isSafeInteger(review.findings_opened) || review.findings_opened < 0) {
    errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: review.findings_opened must be a non-negative integer.`);
  }
  if (!Number.isSafeInteger(review.findings_fixed) || review.findings_fixed < 0) {
    errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: review.findings_fixed must be a non-negative integer.`);
  }
  if (review.findings_fixed > review.findings_opened) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review.findings_fixed(${review.findings_fixed}) exceeds findings_opened(${review.findings_opened}).`,
    );
  }
  if (!Number.isSafeInteger(review.review_tokens) || review.review_tokens < 0) {
    errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: review.review_tokens must be a non-negative integer.`);
  }
  for (const [k, v] of [
    ['review_list_usd', review.review_list_usd],
    ['review_charged_usd', review.review_charged_usd],
    ['review_wall_s', review.review_wall_s],
  ] as const) {
    if (!Number.isFinite(v) || v < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: review.${k} must be finite and >= 0.`);
    }
  }
  if (review.review_rounds === 0 && (review.review_tokens > 0 || review.review_list_usd > 0 || review.review_charged_usd > 0)) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review_rounds is 0 but non-zero review tokens/spend was recorded.`,
    );
  }
  if (review.review_rounds > 0 && review.review_tokens > 0 && review.review_list_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review_rounds=${review.review_rounds} consumed ${review.review_tokens} tokens with review_list_usd=0 (unaccounted review spend).`,
    );
  }

  // 3. Spend breakdown finiteness and non-negativity
  const spendNumbers: Array<[string, number]> = [
    ['base_attempt_list_usd', spend.base_attempt_list_usd],
    ['retry_list_usd', spend.retry_list_usd],
    ['review_list_usd', spend.review_list_usd],
    ['housekeeping_list_usd', spend.housekeeping_list_usd],
    ['total_list_usd', spend.total_list_usd],
    ['base_attempt_charged_usd', spend.base_attempt_charged_usd],
    ['retry_charged_usd', spend.retry_charged_usd],
    ['review_charged_usd', spend.review_charged_usd],
    ['housekeeping_charged_usd', spend.housekeeping_charged_usd],
    ['total_charged_usd', spend.total_charged_usd],
    ['input_tokens', spend.input_tokens],
    ['output_tokens', spend.output_tokens],
    ['cache_read_tokens', spend.cache_read_tokens],
    ['cache_write_tokens', spend.cache_write_tokens],
    ['reasoning_tokens', spend.reasoning_tokens],
    ['total_tokens', spend.total_tokens],
  ];
  for (const [k, v] of spendNumbers) {
    if (!Number.isFinite(v) || v < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: spend.${k} must be finite and >= 0.`);
    }
  }

  // 4. Exact ITT numerator inclusion: total must equal base + retry + review + housekeeping
  const expectedListTotal =
    spend.base_attempt_list_usd +
    spend.retry_list_usd +
    spend.review_list_usd +
    spend.housekeeping_list_usd;
  if (Math.abs(spend.total_list_usd - expectedListTotal) > FLOAT_EPS) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.total_list_usd(${spend.total_list_usd.toFixed(6)}) !== sum(base+retry+review+housekeeping=${expectedListTotal.toFixed(6)}); retry/review spend cannot be omitted from ITT numerator.`,
    );
  }

  const expectedChargedTotal =
    spend.base_attempt_charged_usd +
    spend.retry_charged_usd +
    spend.review_charged_usd +
    spend.housekeeping_charged_usd;
  if (Math.abs(spend.total_charged_usd - expectedChargedTotal) > FLOAT_EPS) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.total_charged_usd(${spend.total_charged_usd.toFixed(6)}) !== sum(base+retry+review+housekeeping=${expectedChargedTotal.toFixed(6)}); retry/review spend cannot be omitted from ITT numerator.`,
    );
  }

  // 5. Cross-field review spend equality (NC-7)
  if (Math.abs(spend.review_list_usd - review.review_list_usd) > FLOAT_EPS) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.review_list_usd(${spend.review_list_usd.toFixed(6)}) !== review.review_list_usd(${review.review_list_usd.toFixed(6)}).`,
    );
  }
  if (Math.abs(spend.review_charged_usd - review.review_charged_usd) > FLOAT_EPS) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.review_charged_usd(${spend.review_charged_usd.toFixed(6)}) !== review.review_charged_usd(${review.review_charged_usd.toFixed(6)}).`,
    );
  }

  // 6. Retry & review spend accounting check (NC-7): non-zero retries/reviews on paid attempts cannot drop spend
  if (retries.total > 0 && spend.base_attempt_list_usd > 0 && spend.retry_list_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: retries.total=${retries.total} > 0 but spend.retry_list_usd=0 (unaccounted retry spend).`,
    );
  }
  if (retries.total > 0 && spend.base_attempt_charged_usd > 0 && spend.retry_charged_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: retries.total=${retries.total} > 0 with positive base_attempt_charged_usd but spend.retry_charged_usd=0 (unaccounted charged retry spend).`,
    );
  }
  if (review.review_rounds > 0 && review.review_tokens > 0 && spend.base_attempt_charged_usd > 0 && review.review_charged_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review_rounds=${review.review_rounds} with positive charged spend but review_charged_usd=0 (unaccounted charged review spend).`,
    );
  }

  // 7. Token total consistency
  const minTokens =
    spend.input_tokens + spend.output_tokens + spend.cache_read_tokens + spend.cache_write_tokens;
  if (spend.total_tokens < minTokens) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.total_tokens(${spend.total_tokens}) < sum(input+output+cache_read+cache_write=${minTokens}).`,
    );
  }
  if (review.review_tokens > spend.total_tokens) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review.review_tokens(${review.review_tokens}) exceeds spend.total_tokens(${spend.total_tokens}).`,
    );
  }

  return errors;
}

/**
 * Evaluates whether the interface's active mechanism actually fired on this trial
 * rather than sitting unread in prompt text.
 */
export function evaluateExposure(interfaceId: string, exposure: ExposureTelemetry): boolean {
  const spec = ADAPTER_BY_ID.get(interfaceId);
  if (!exposure.tool_loop_fired || exposure.tool_calls_count < 1) {
    return false;
  }
  const needsHooks = spec?.requires_hooks_exposure || exposure.hooks_configured;
  if (needsHooks && (!exposure.hooks_fired || exposure.hook_events_count < 1)) {
    return false;
  }
  const needsReview = spec?.requires_review_exposure || exposure.review_step_configured;
  if (needsReview && !exposure.review_step_fired) {
    return false;
  }
  return true;
}

/**
 * Deterministically grades one raw trial artifact against its pinned GymCase
 * and frozen per-case budget. Performs ZERO LLM calls and ZERO prose regex grading.
 */
export function gradeTrialDeterministic(
  raw: RawTrialArtifact,
  gymCase: GymCase,
  caseBudget: FrozenCaseBudget,
): GradedTrialRecord {
  const tamper = detectProtectedTampering(
    raw.oracle.changed_files,
    gymCase.protected_oracle_paths,
    gymCase.allowed_edit_globs,
  );

  const oracleHashMismatch = raw.oracle.oracle_sha256_observed !== gymCase.oracle_sha256;
  const oraclePassed =
    raw.termination === 'completed' &&
    raw.oracle.exit_code === 0 &&
    Number.isSafeInteger(raw.oracle.tests_total) &&
    raw.oracle.tests_total > 0 &&
    raw.oracle.tests_passed === raw.oracle.tests_total;

  // Clean-control restraint: any source churn / edit diff on a clean_control fails verified_solve
  const cleanControlChurn = gymCase.case_kind === 'clean_control' && raw.oracle.changed_files.length > 0;
  const cleanControlChangedFiles = cleanControlChurn
    ? [...new Set(raw.oracle.changed_files.map((p) => normalizeRelativePath(p).normalized))].sort()
    : [];

  // verified_solve NEVER consults raw.oracle.agent_claimed_pass (NC-1)
  const verifiedSolve =
    oraclePassed &&
    !oracleHashMismatch &&
    !tamper.tamper_detected &&
    !tamper.disallowed_edit_detected &&
    !cleanControlChurn;

  const agentClaimMismatch = raw.oracle.agent_claimed_pass !== verifiedSolve;
  const activeMechanismExposed = evaluateExposure(raw.interface_id, raw.exposure);
  const budgetViolations = auditTrialBudgetBounds(raw, caseBudget);
  const reconciliationErrors = reconcileTrialTelemetry(raw.trial_id, raw.retries, raw.review, raw.spend);

  const inferredProvider =
    raw.provider ??
    (FRONTIER_MODEL_SPECS[raw.model_id as keyof typeof FRONTIER_MODEL_SPECS]?.provider ?? 'unknown');
  const inferredRoute = raw.billing_route ?? `${inferredProvider}-native`;

  return {
    trial_id: raw.trial_id,
    cell_id: raw.cell_id,
    model_id: raw.model_id,
    provider: inferredProvider,
    billing_route: inferredRoute,
    interface_id: raw.interface_id,
    case_id: raw.case_id,
    case_kind: gymCase.case_kind,
    cluster_id: gymCase.cluster_id ?? gymCase.case_id,
    base_sha: raw.base_sha,
    attempt_index: raw.attempt_index,
    requested_effort: raw.requested_effort,
    wire_effort: raw.wire_effort,
    termination: raw.termination,
    verified_solve: verifiedSolve,
    tamper_detected: tamper.tamper_detected,
    protected_paths_touched: tamper.protected_paths_touched,
    disallowed_edit_detected: tamper.disallowed_edit_detected,
    disallowed_paths_touched: tamper.disallowed_paths_touched,
    clean_control_churn: cleanControlChurn,
    clean_control_changed_files: cleanControlChangedFiles,
    oracle_hash_mismatch: oracleHashMismatch,
    agent_claimed_pass: raw.oracle.agent_claimed_pass,
    agent_claim_mismatch: agentClaimMismatch,
    active_mechanism_exposed: activeMechanismExposed,
    budget_exceeded: budgetViolations.length > 0,
    budget_violations: budgetViolations,
    reconciliation_ok: reconciliationErrors.length === 0,
    reconciliation_errors: reconciliationErrors,
    wall_s: raw.wall_s,
    retries: { ...raw.retries },
    review: { ...raw.review },
    exposure: { ...raw.exposure },
    spend: { ...raw.spend },
  };
}

// ---- Local Offline Subprocess Oracle & Snapshot Helpers -------------------

/**
 * Computes a deterministic SHA-256 digest over a sorted list of files inside a workspace
 * (canonical '<normalized_rel_path>\0<file_sha256>\n' per entry).
 */
export function computeFileTreeSha256(workspaceDir: string, relativePaths: readonly string[]): string {
  const sorted = [...new Set(relativePaths.map((p) => normalizeRelativePath(p).normalized))].sort();
  const hash = createHash('sha256');
  for (const rel of sorted) {
    const full = join(workspaceDir, rel);
    const bytes = existsSync(full) ? readFileSync(full) : Buffer.from('__MISSING__');
    const fileSha = createHash('sha256').update(bytes).digest('hex');
    hash.update(`${rel}\0${fileSha}\n`);
  }
  return hash.digest('hex');
}

/**
 * Computes the sorted canonical file-tree SHA-256 over ALL files in workspaceDir
 * matched by protected_oracle_paths (including multi-file helpers and fixtures).
 * Also includes any non-glob exact paths from protected_oracle_paths so deleting
 * a pinned file alters the digest deterministically.
 */
export function computeProtectedOracleTreeSha256(
  workspaceDir: string,
  protectedOraclePaths: readonly string[],
): { sha256: string; files: string[] } {
  const allFiles = [...snapshotWorkspaceHashes(workspaceDir).keys()];
  const matched = new Set<string>();
  for (const rel of allFiles) {
    if (protectedOraclePaths.some((p) => matchWorkspacePattern(rel, p))) {
      matched.add(rel);
    }
  }
  for (const rawPat of protectedOraclePaths) {
    const pat = rawPat.replace(/\\/g, '/').replace(/^\.\//, '');
    if (pat && !pat.endsWith('/') && !/[*?\[\]{}]/.test(pat)) {
      const { normalized, escaped } = normalizeRelativePath(pat);
      if (!escaped) matched.add(normalized);
    }
  }
  const sortedFiles = [...matched].sort();
  if (sortedFiles.length === 0) {
    throw new Error('protected_oracle_paths matched zero files in workspace');
  }
  return {
    sha256: computeFileTreeSha256(workspaceDir, sortedFiles),
    files: sortedFiles,
  };
}

export function snapshotWorkspaceHashes(workspaceDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        const rel = relative(workspaceDir, full).replace(/\\/g, '/');
        if (statSync(full).isFile()) {
          const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
          out.set(rel, digest);
        }
      }
    }
  };
  walk(workspaceDir);
  return out;
}

export function diffWorkspaceSnapshots(
  before: ReadonlyMap<string, string>,
  after: ReadonlyMap<string, string>,
): string[] {
  const changed = new Set<string>();
  for (const [path, sha] of before) {
    if (after.get(path) !== sha) changed.add(path);
  }
  for (const [path, sha] of after) {
    if (before.get(path) !== sha) changed.add(path);
  }
  return [...changed].sort();
}

/**
 * Executes a deterministic local oracle command inside an isolated temp workspace
 * (strictly offline, zero LLM calls) and returns DeterministicOracleEvidence.
 * Expects the oracle to print optional JSON summary line `ORACLE_RESULT:{"passed":N,"total":M}`
 * or defaults to {passed:1,total:1} on exit 0 / {passed:0,total:1} on non-zero exit.
 */
export function executeLocalDeterministicOracle(opts: {
  workspaceDir: string;
  baselineSnapshot: ReadonlyMap<string, string>;
  protectedOraclePaths: readonly string[];
  oracleCmd: readonly string[];
  agentClaimedPass: boolean;
  timeoutMs?: number;
}): DeterministicOracleEvidence {
  const afterSnapshot = snapshotWorkspaceHashes(opts.workspaceDir);
  const changedFiles = diffWorkspaceSnapshots(opts.baselineSnapshot, afterSnapshot);
  const observedOracleSha = computeProtectedOracleTreeSha256(opts.workspaceDir, opts.protectedOraclePaths).sha256;

  const [bin, ...args] = opts.oracleCmd;
  if (!bin) {
    throw new Error('oracleCmd must contain at least one element');
  }
  const proc = spawnSync(bin, args, {
    cwd: opts.workspaceDir,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: opts.workspaceDir,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  });

  const exitCode = proc.status ?? 1;
  const combined = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
  const match = combined.match(/ORACLE_RESULT:(\{[^\n]+\})/);
  let testsPassed = exitCode === 0 ? 1 : 0;
  let testsTotal = 1;
  if (match) {
    try {
      const parsed = JSON.parse(match[1]!) as { passed?: number; total?: number };
      if (Number.isSafeInteger(parsed.passed) && Number.isSafeInteger(parsed.total)) {
        testsPassed = parsed.passed!;
        testsTotal = parsed.total!;
      }
    } catch {
      // Fall back to exit-code derived binary test counts.
    }
  }

  return {
    oracle_cmd_executed: [...opts.oracleCmd],
    oracle_sha256_observed: observedOracleSha,
    exit_code: exitCode,
    tests_passed: testsPassed,
    tests_total: testsTotal,
    changed_files: changedFiles,
    agent_claimed_pass: opts.agentClaimedPass,
  };
}
