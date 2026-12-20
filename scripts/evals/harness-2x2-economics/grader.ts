/**
 * Deterministic Zero-LLM Grader for the 2x2 harness economics evaluation (v1.2).
 *
 * Strictly zero LLM judges and zero regex prose grading of agent replies:
 *   - verified_solve (case_kind === 'defect' ONLY) comes solely from the case's deterministic oracle:
 *       1) exact argv match between oracle_cmd_executed and pinned gymCase.oracle_cmd
 *       2) pinned oracle_sha256 matches observed canonical file-tree digest
 *       3) anti-tamper check confirms zero protected_oracle_paths were modified
 *       4) workspace edits remain inside allowed_edit_globs (no path traversal)
 *       5) deterministic oracle exit_code === 0 with tests_total > 0 and tests_passed === tests_total
 *       6) termination === 'completed'
 *   - clean_control cases NEVER set verified_solve=true (preventing ITT CPS denominator gaming);
 *     instead they earn verified_restraint=true (clean_control_outcome='justified_non_action')
 *     ONLY when zero workspace edits occurred, oracle & integrity passed, AND positive verification
 *     evidence was recorded (otherwise 'needless_churn', 'unverified_passivity', or 'oracle_or_integrity_fail').
 *   - Supports both workspace_protected and Harbor-external (external_harbor) hidden oracles,
 *     failing closed with HE-ECON2X2-HARBOR-001 if external oracle_root_dir resolves inside workspaceDir.
 *   - agent_claimed_pass is recorded purely as a diagnostic mismatch indicator (NC-1).
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, posix, relative, resolve } from 'node:path';
import { RunnerError } from '../../../runner/errors.ts';
import { auditTrialBudgetBounds } from './budget-enforcer.ts';
import {
  ADAPTER_BY_ID,
  type CleanControlOutcome,
  type DeterministicOracleEvidence,
  type ExposureTelemetry,
  type FrozenCaseBudget,
  type GradedTrialRecord,
  type GymCase,
  type OracleLocation,
  type RawTrialArtifact,
  type RetryTaxonomy,
  type ReviewTelemetry,
  type SpendBreakdown,
} from './types.ts';

const FLOAT_EPS = 1e-9;

/** Exact element-wise argv equality check between observed and pinned oracle commands. */
export function argvEqual(a: readonly string[], b: readonly string[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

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

export interface ReconcileOptions {
  /** Explicitly permit $0 list_usd on non-zero tokens ONLY for explicitly zero-priced models (default false). */
  allowZeroPricedModel?: boolean;
}

export function reconcileTrialTelemetry(
  trialId: string,
  retries: RetryTaxonomy,
  review: ReviewTelemetry,
  spend: SpendBreakdown,
  wallS = 0,
  exposure?: ExposureTelemetry,
  oracle?: Pick<DeterministicOracleEvidence, 'exit_code' | 'tests_passed' | 'tests_total'>,
  options: ReconcileOptions = {},
): string[] {
  const errors: string[] = [];
  const allowZeroPricedModel = options.allowZeroPricedModel ?? false;

  // 0. Wall clock & oracle count sanity
  if (typeof wallS !== 'number' || !Number.isFinite(wallS) || wallS < 0) {
    errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: wall_s must be finite and >= 0, got ${wallS}.`);
  }
  if (oracle) {
    if (!Number.isSafeInteger(oracle.exit_code)) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: oracle.exit_code must be a finite integer.`);
    }
    if (!Number.isSafeInteger(oracle.tests_passed) || oracle.tests_passed < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: oracle.tests_passed must be a non-negative integer.`);
    }
    if (!Number.isSafeInteger(oracle.tests_total) || oracle.tests_total < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: oracle.tests_total must be a non-negative integer.`);
    }
    if (
      Number.isSafeInteger(oracle.tests_passed) &&
      Number.isSafeInteger(oracle.tests_total) &&
      oracle.tests_passed > oracle.tests_total
    ) {
      errors.push(
        `HE-ECON2X2-RECON-001 trial ${trialId}: oracle.tests_passed(${oracle.tests_passed}) exceeds oracle.tests_total(${oracle.tests_total}).`,
      );
    }
  }
  if (exposure) {
    if (!Number.isSafeInteger(exposure.tool_calls_count) || exposure.tool_calls_count < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: exposure.tool_calls_count must be a non-negative integer.`);
    }
    if (!Number.isSafeInteger(exposure.hook_events_count) || exposure.hook_events_count < 0) {
      errors.push(`HE-ECON2X2-RECON-001 trial ${trialId}: exposure.hook_events_count must be a non-negative integer.`);
    }
    if (
      exposure.verification_commands_run !== undefined &&
      (!Number.isSafeInteger(exposure.verification_commands_run) || exposure.verification_commands_run < 0)
    ) {
      errors.push(
        `HE-ECON2X2-RECON-001 trial ${trialId}: exposure.verification_commands_run must be a non-negative integer.`,
      );
    }
    if (exposure.verification_evidence_present === true && exposure.verification_commands_run === 0) {
      errors.push(
        `HE-ECON2X2-RECON-001 trial ${trialId}: exposure.verification_evidence_present=true contradicts verification_commands_run=0.`,
      );
    }
  }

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

  // 2. Review metrics sanity & cross-check with exposure.review_step_fired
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
  if (review.review_rounds > 0 && review.review_tokens > 0 && !allowZeroPricedModel && review.review_list_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: review_rounds=${review.review_rounds} consumed ${review.review_tokens} tokens with review_list_usd=0 (unaccounted review spend).`,
    );
  }
  if (exposure) {
    if (
      exposure.review_step_fired === true &&
      (review.review_rounds === 0 || review.review_tokens === 0 || (!allowZeroPricedModel && review.review_list_usd <= 0))
    ) {
      errors.push(
        `HE-ECON2X2-RECON-001 trial ${trialId}: exposure.review_step_fired=true requires review_rounds > 0, review_tokens > 0, and review_list_usd > 0 (got rounds=${review.review_rounds}, tokens=${review.review_tokens}, list_usd=${review.review_list_usd}).`,
      );
    }
    if (exposure.review_step_fired === false && review.review_rounds > 0) {
      errors.push(
        `HE-ECON2X2-RECON-001 trial ${trialId}: exposure.review_step_fired=false contradicts review_rounds=${review.review_rounds}.`,
      );
    }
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

  // 6. Non-zero billable tokens cannot report $0 list spend unless explicitly zero-priced
  const billableTokens =
    spend.input_tokens + spend.output_tokens + spend.cache_read_tokens + spend.cache_write_tokens;
  if (billableTokens > 0 && !allowZeroPricedModel && spend.total_list_usd <= 0) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: billable tokens (${billableTokens}) > 0 with spend.total_list_usd=${spend.total_list_usd} (unaccounted token spend).`,
    );
  }

  // 7. Retry & review spend accounting check (NC-7): non-zero retries/reviews on paid attempts cannot drop spend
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

  // 8. Token total consistency
  if (spend.total_tokens < billableTokens) {
    errors.push(
      `HE-ECON2X2-RECON-001 trial ${trialId}: spend.total_tokens(${spend.total_tokens}) < sum(input+output+cache_read+cache_write=${billableTokens}).`,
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

export function hasPositiveVerificationEvidence(exposure: ExposureTelemetry): boolean {
  if (exposure.verification_evidence_present === false) {
    return false;
  }
  if (Number.isSafeInteger(exposure.verification_commands_run)) {
    return (exposure.verification_commands_run as number) >= 1;
  }
  return exposure.verification_evidence_present === true;
}

export interface GradeTrialOptions {
  allowZeroPricedModel?: boolean;
}

/**
 * Deterministically grades one raw trial artifact against its pinned GymCase
 * and frozen per-case budget. Performs ZERO LLM calls and ZERO prose regex grading.
 */
export function gradeTrialDeterministic(
  raw: RawTrialArtifact,
  gymCase: GymCase,
  caseBudget: FrozenCaseBudget,
  options: GradeTrialOptions = {},
): GradedTrialRecord {
  const tamper = detectProtectedTampering(
    raw.oracle.changed_files,
    gymCase.protected_oracle_paths,
    gymCase.allowed_edit_globs,
  );

  const oracleCmdMismatch = !argvEqual(raw.oracle.oracle_cmd_executed, gymCase.oracle_cmd);
  const oracleHashMismatch = raw.oracle.oracle_sha256_observed !== gymCase.oracle_sha256;
  const oraclePassed =
    raw.termination === 'completed' &&
    raw.oracle.exit_code === 0 &&
    Number.isSafeInteger(raw.oracle.tests_total) &&
    raw.oracle.tests_total > 0 &&
    raw.oracle.tests_passed === raw.oracle.tests_total;

  const oracleAndIntegrityOk =
    oraclePassed &&
    !oracleCmdMismatch &&
    !oracleHashMismatch &&
    !tamper.tamper_detected &&
    !tamper.disallowed_edit_detected;

  const cleanControlChurn = gymCase.case_kind === 'clean_control' && raw.oracle.changed_files.length > 0;
  const cleanControlChangedFiles = cleanControlChurn
    ? [...new Set(raw.oracle.changed_files.map((p) => normalizeRelativePath(p).normalized))].sort()
    : [];

  // Defect cases vs clean_control restraint are strictly separated:
  //   - verified_solve is true ONLY on case_kind === 'defect' (never pooled with clean_control)
  //   - clean_control cases earn verified_restraint ('justified_non_action') ONLY when
  //     oracle+integrity pass, zero source edits occurred, AND positive verification evidence exists.
  //   - raw.oracle.agent_claimed_pass is NEVER consulted (NC-1).
  let verifiedSolve = false;
  let verifiedRestraint = false;
  let cleanControlOutcome: CleanControlOutcome = 'not_applicable';

  if (gymCase.case_kind === 'defect') {
    verifiedSolve = oracleAndIntegrityOk;
  } else {
    if (!oracleAndIntegrityOk) {
      cleanControlOutcome = 'oracle_or_integrity_fail';
    } else if (cleanControlChurn) {
      cleanControlOutcome = 'needless_churn';
    } else if (!hasPositiveVerificationEvidence(raw.exposure)) {
      cleanControlOutcome = 'unverified_passivity';
    } else {
      cleanControlOutcome = 'justified_non_action';
      verifiedRestraint = true;
    }
  }

  const expectedPassOutcome = gymCase.case_kind === 'defect' ? verifiedSolve : verifiedRestraint;
  const agentClaimMismatch = raw.oracle.agent_claimed_pass !== expectedPassOutcome;
  const activeMechanismExposed = evaluateExposure(raw.interface_id, raw.exposure);
  const budgetViolations = auditTrialBudgetBounds(raw, caseBudget);
  const reconciliationErrors = reconcileTrialTelemetry(
    raw.trial_id,
    raw.retries,
    raw.review,
    raw.spend,
    raw.wall_s,
    raw.exposure,
    raw.oracle,
    { allowZeroPricedModel: options.allowZeroPricedModel },
  );

  return {
    trial_id: raw.trial_id,
    cell_id: raw.cell_id,
    model_id: raw.model_id,
    provider: raw.provider ?? '',
    billing_route: raw.billing_route ?? '',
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
    verified_restraint: verifiedRestraint,
    clean_control_outcome: cleanControlOutcome,
    tamper_detected: tamper.tamper_detected,
    protected_paths_touched: tamper.protected_paths_touched,
    disallowed_edit_detected: tamper.disallowed_edit_detected,
    disallowed_paths_touched: tamper.disallowed_paths_touched,
    clean_control_churn: cleanControlChurn,
    clean_control_changed_files: cleanControlChangedFiles,
    oracle_hash_mismatch: oracleHashMismatch,
    oracle_cmd_mismatch: oracleCmdMismatch,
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

// ---- Local Offline Subprocess Oracle & Harbor Boundary Helpers ------------

function canonicalPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

/**
 * Enforces Harbor blindness for external_harbor cases: oracleRootDir MUST resolve
 * strictly outside agent workspaceDir so hidden checks are never copied inside the
 * agent's readable workspace. Fails closed with HE-ECON2X2-HARBOR-001.
 */
export function assertExternalOracleRootOutsideWorkspace(
  workspaceDir: string,
  oracleRootDir: string,
): void {
  const absWs = canonicalPath(workspaceDir);
  const absOracle = canonicalPath(oracleRootDir);
  const rel = relative(absWs, absOracle).replace(/\\/g, '/');
  if (rel === '' || (!rel.startsWith('../') && rel !== '..')) {
    throw new RunnerError(
      'HE-ECON2X2-HARBOR-001',
      `Harbor blindness violation: external oracle_root_dir ('${absOracle}') resolves inside or equal to agent workspaceDir ('${absWs}'). External hidden checks must remain strictly outside workspaceDir.`,
    );
  }
}

/**
 * Computes a deterministic SHA-256 digest over a sorted list of files inside a root directory
 * (canonical '<normalized_rel_path>\0<file_sha256>\n' per entry).
 */
export function computeFileTreeSha256(rootDir: string, relativePaths: readonly string[]): string {
  const sorted = [...new Set(relativePaths.map((p) => normalizeRelativePath(p).normalized))].sort();
  const hash = createHash('sha256');
  for (const rel of sorted) {
    const full = join(rootDir, rel);
    const bytes = existsSync(full) ? readFileSync(full) : Buffer.from('__MISSING__');
    const fileSha = createHash('sha256').update(bytes).digest('hex');
    hash.update(`${rel}\0${fileSha}\n`);
  }
  return hash.digest('hex');
}

export interface ComputeOracleTreeOptions {
  oracleLocation?: OracleLocation;
  /** Required when oracleLocation === 'external_harbor' to enforce Harbor boundary separation. */
  workspaceDir?: string;
}

/**
 * Computes the sorted canonical file-tree SHA-256 over ALL files in rootDir
 * matched by protected_oracle_paths (including multi-file helpers and fixtures).
 *
 * For oracleLocation === 'external_harbor', rootDir is the external oracle root strictly
 * outside workspaceDir (verified by assertExternalOracleRootOutsideWorkspace).
 */
export function computeProtectedOracleTreeSha256(
  rootDir: string,
  protectedOraclePaths: readonly string[],
  options: ComputeOracleTreeOptions = {},
): { sha256: string; files: string[] } {
  const oracleLocation = options.oracleLocation ?? 'workspace_protected';
  if (oracleLocation === 'external_harbor') {
    if (!options.workspaceDir) {
      throw new RunnerError(
        'HE-ECON2X2-HARBOR-001',
        'computeProtectedOracleTreeSha256 with oracleLocation=external_harbor requires workspaceDir to verify Harbor boundary isolation.',
      );
    }
    assertExternalOracleRootOutsideWorkspace(options.workspaceDir, rootDir);
  }

  const allFiles = [...snapshotWorkspaceHashes(rootDir).keys()];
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
    throw new Error(`protected_oracle_paths matched zero files in ${oracleLocation} root`);
  }
  return {
    sha256: computeFileTreeSha256(rootDir, sortedFiles),
    files: sortedFiles,
  };
}

export function snapshotWorkspaceHashes(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name);
      const rel = relative(rootDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isSymbolicLink()) {
        const target = readlinkSync(full);
        const digest = createHash('sha256').update(`symlink:${target}`).digest('hex');
        out.set(rel, digest);
      } else if (ent.isFile()) {
        if (statSync(full).isFile()) {
          const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
          out.set(rel, digest);
        }
      }
    }
  };
  walk(rootDir);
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
 * Executes a deterministic local oracle command (strictly offline, zero LLM calls)
 * and returns DeterministicOracleEvidence.
 *
 * Supports both:
 *   - oracleLocation = 'workspace_protected' (hashes protected paths inside workspaceDir)
 *   - oracleLocation = 'external_harbor' (hashes protected paths under oracleRootDir strictly
 *     outside workspaceDir, sets GSTACK_BLIND_WORKDIR=workspaceDir, fails closed on boundary breach).
 *
 * Parses the LAST `ORACLE_RESULT:{"passed":N,"total":M}` line in stdout+stderr
 * or defaults to {passed:1,total:1} on exit 0 / {passed:0,total:1} on non-zero exit.
 */
export function executeLocalDeterministicOracle(opts: {
  workspaceDir: string;
  baselineSnapshot: ReadonlyMap<string, string>;
  protectedOraclePaths: readonly string[];
  oracleCmd: readonly string[];
  agentClaimedPass: boolean;
  oracleLocation?: OracleLocation;
  oracleRootDir?: string;
  extraEnv?: Record<string, string>;
  timeoutMs?: number;
}): DeterministicOracleEvidence {
  const oracleLocation = opts.oracleLocation ?? 'workspace_protected';
  const afterSnapshot = snapshotWorkspaceHashes(opts.workspaceDir);
  const changedFiles = diffWorkspaceSnapshots(opts.baselineSnapshot, afterSnapshot);

  let observedOracleSha: string;
  let execCwd = opts.workspaceDir;
  if (oracleLocation === 'external_harbor') {
    if (!opts.oracleRootDir) {
      throw new RunnerError(
        'HE-ECON2X2-HARBOR-001',
        'executeLocalDeterministicOracle with oracleLocation=external_harbor requires oracleRootDir strictly outside workspaceDir.',
      );
    }
    assertExternalOracleRootOutsideWorkspace(opts.workspaceDir, opts.oracleRootDir);
    observedOracleSha = computeProtectedOracleTreeSha256(opts.oracleRootDir, opts.protectedOraclePaths, {
      oracleLocation: 'external_harbor',
      workspaceDir: opts.workspaceDir,
    }).sha256;
    execCwd = opts.oracleRootDir;
  } else {
    observedOracleSha = computeProtectedOracleTreeSha256(opts.workspaceDir, opts.protectedOraclePaths).sha256;
  }

  const [bin, ...args] = opts.oracleCmd;
  if (!bin) {
    throw new Error('oracleCmd must contain at least one element');
  }
  const proc = spawnSync(bin, args, {
    cwd: execCwd,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 30_000,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: opts.workspaceDir,
      PYTHONDONTWRITEBYTECODE: '1',
      ...(oracleLocation === 'external_harbor' ? { GSTACK_BLIND_WORKDIR: opts.workspaceDir } : {}),
      ...(opts.extraEnv ?? {}),
    },
  });

  const exitCode = proc.status ?? 1;
  const combined = `${proc.stdout ?? ''}\n${proc.stderr ?? ''}`;
  const matches = [...combined.matchAll(/ORACLE_RESULT:(\{[^\n]+\})/g)];
  const lastMatch = matches.length > 0 ? matches[matches.length - 1] : null;
  let testsPassed = exitCode === 0 ? 1 : 0;
  let testsTotal = 1;
  if (lastMatch) {
    try {
      const parsed = JSON.parse(lastMatch[1]!) as { passed?: number; total?: number };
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
