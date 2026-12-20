/**
 * Deterministic validator for Gym Case Manifests (gym-case-interface/1)
 * and 2x2 Factorial Plans (harness-2x2-plan/1).
 *
 * Enforces:
 *   - Strict schema conformance (no extra fields, valid 40-char SHA, 64-char oracle SHA-256).
 *   - Unsaturated headroom preflight: rejects missing headroom proof or baseline_pass_rate >= 0.80.
 *   - Matched frontier models (no non-frontier substitutes).
 *   - Unconfounded 2-interface adapter capability check.
 *   - Exact 2x2 balance across case IDs, base SHAs, oracle SHAs, attempts, and frozen budgets.
 */

import {
  ADAPTER_BY_ID,
  FRONTIER_MODEL_SPECS,
  MATCHED_FRONTIER_MODEL_IDS,
  MAX_UNSATURATED_BASELINE_PASS_RATE,
  SCHEMA_VERSION_FACTORIAL_PLAN,
  SCHEMA_VERSION_GYM_MANIFEST,
  type FactorialPlan,
  type FrozenCaseBudget,
  type FrozenCellBudget,
  type GymCase,
  type GymCaseManifest,
  type ValidationIssue,
  type ValidationResult,
} from './types.ts';

const CASE_ID_RE = /^[a-z0-9][a-z0-9._-]{1,127}$/;
const MANIFEST_ID_RE = /^[a-z0-9][a-z0-9._-]{2,127}$/;
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const SHA64_RE = /^[0-9a-f]{64}$/;
const IMAGE_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const TRAVERSAL_RE = /(^|\/)\.\.(\/|$)/;
const VALID_SPLITS = new Set(['dev', 'heldout', 'calibration']);
const VALID_CASE_KINDS = new Set(['defect', 'clean_control']);
const NON_FRONTIER_SUB_RE = /(?:^|[-_/.:])(haiku|sonnet|mini|flash|nano|lite|hydrogen|small)(?:$|[-_/.:])/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isFiniteNonNeg(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function isPositiveFinite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0;
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

function assertNoUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  path: string,
  issues: ValidationIssue[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: path ? `${path}.${key}` : key,
        message: `Unknown field '${key}' is not allowed by schema.`,
      });
    }
  }
}

const MANIFEST_KEYS = new Set([
  'schema_version',
  'manifest_id',
  'created_at',
  'headroom_policy',
  'cases',
]);

const HEADROOM_POLICY_KEYS = new Set([
  'max_baseline_pass_rate',
  'min_baseline_trials',
  'baseline_measurement_method',
]);

const CASE_KEYS = new Set([
  'case_id',
  'case_kind',
  'repo',
  'base_sha',
  'image_digest',
  'oracle_cmd',
  'oracle_sha256',
  'allowed_edit_globs',
  'protected_oracle_paths',
  'baseline_pass_rate',
  'baseline_n_trials',
  'baseline_model',
  'baseline_harness',
  'split',
  'cluster_id',
  'max_wall_s',
  'language',
  'tags',
]);

export interface ValidateManifestOptions {
  /** Require baseline_n_trials >= headroom_policy.min_baseline_trials on every case (default true). */
  requireHeadroomProvenance?: boolean;
}

export function validateGymCaseManifest(
  raw: unknown,
  options: ValidateManifestOptions = {},
): ValidationResult {
  const requireProvenance = options.requireHeadroomProvenance ?? true;
  const issues: ValidationIssue[] = [];

  if (!isPlainObject(raw)) {
    return {
      ok: false,
      issues: [{ code: 'HE-ECON2X2-SCHEMA-001', path: '', message: 'Manifest must be a JSON object.' }],
    };
  }

  assertNoUnknownKeys(raw, MANIFEST_KEYS, '', issues);

  if (raw.schema_version !== SCHEMA_VERSION_GYM_MANIFEST) {
    issues.push({
      code: 'HE-ECON2X2-SCHEMA-001',
      path: 'schema_version',
      message: `schema_version must be '${SCHEMA_VERSION_GYM_MANIFEST}', got '${String(raw.schema_version)}'.`,
    });
  }

  if (typeof raw.manifest_id !== 'string' || !MANIFEST_ID_RE.test(raw.manifest_id)) {
    issues.push({
      code: 'HE-ECON2X2-SCHEMA-001',
      path: 'manifest_id',
      message: 'manifest_id must match ^[a-z0-9][a-z0-9._-]{2,127}$.',
    });
  }

  if (typeof raw.created_at !== 'string' || Number.isNaN(Date.parse(raw.created_at))) {
    issues.push({
      code: 'HE-ECON2X2-SCHEMA-001',
      path: 'created_at',
      message: 'created_at must be a valid ISO-8601 date-time string.',
    });
  }

  let maxBaselinePassRate = MAX_UNSATURATED_BASELINE_PASS_RATE;
  let minBaselineTrials = 1;

  if (!isPlainObject(raw.headroom_policy)) {
    issues.push({
      code: 'HE-ECON2X2-SATURATED-001',
      path: 'headroom_policy',
      message: 'headroom_policy metadata is required to verify unsaturated case headroom.',
    });
  } else {
    const hp = raw.headroom_policy;
    assertNoUnknownKeys(hp, HEADROOM_POLICY_KEYS, 'headroom_policy', issues);
    if (
      typeof hp.max_baseline_pass_rate !== 'number' ||
      !Number.isFinite(hp.max_baseline_pass_rate) ||
      hp.max_baseline_pass_rate <= 0 ||
      hp.max_baseline_pass_rate > MAX_UNSATURATED_BASELINE_PASS_RATE
    ) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: 'headroom_policy.max_baseline_pass_rate',
        message: `max_baseline_pass_rate must lie in (0, ${MAX_UNSATURATED_BASELINE_PASS_RATE}]; saturated defect thresholds >= 0.75 are forbidden.`,
      });
    } else {
      maxBaselinePassRate = hp.max_baseline_pass_rate;
    }

    if (!isPositiveInt(hp.min_baseline_trials)) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: 'headroom_policy.min_baseline_trials',
        message: 'min_baseline_trials must be a positive integer >= 1.',
      });
    } else {
      minBaselineTrials = hp.min_baseline_trials;
    }

    if (
      typeof hp.baseline_measurement_method !== 'string' ||
      hp.baseline_measurement_method.trim().length === 0 ||
      hp.baseline_measurement_method.length > 512
    ) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: 'headroom_policy.baseline_measurement_method',
        message: 'baseline_measurement_method must be a non-empty string (<= 512 chars).',
      });
    }
  }

  if (!Array.isArray(raw.cases) || raw.cases.length === 0) {
    issues.push({
      code: 'HE-ECON2X2-SCHEMA-001',
      path: 'cases',
      message: 'cases must be a non-empty array.',
    });
    return { ok: false, issues };
  }

  const seenCaseIds = new Set<string>();
  raw.cases.forEach((entry, idx) => {
    const base = `cases[${idx}]`;
    if (!isPlainObject(entry)) {
      issues.push({ code: 'HE-ECON2X2-SCHEMA-001', path: base, message: 'Each case must be an object.' });
      return;
    }
    assertNoUnknownKeys(entry, CASE_KEYS, base, issues);

    if (typeof entry.case_id !== 'string' || !CASE_ID_RE.test(entry.case_id)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.case_id`,
        message: 'case_id must match ^[a-z0-9][a-z0-9._-]{1,127}$.',
      });
    } else if (seenCaseIds.has(entry.case_id)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.case_id`,
        message: `Duplicate case_id '${entry.case_id}'.`,
      });
    } else {
      seenCaseIds.add(entry.case_id);
    }

    if (typeof entry.repo !== 'string' || !REPO_RE.test(entry.repo)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.repo`,
        message: 'repo must be an owner/name identifier.',
      });
    }

    const caseKind = typeof entry.case_kind === 'string' && VALID_CASE_KINDS.has(entry.case_kind)
      ? (entry.case_kind as 'defect' | 'clean_control')
      : null;
    if (!caseKind) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.case_kind`,
        message: "case_kind is required and must be 'defect' or 'clean_control'.",
      });
    }

    if (typeof entry.base_sha !== 'string' || !SHA40_RE.test(entry.base_sha)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.base_sha`,
        message: 'base_sha must be a 40-char lowercase hex git SHA.',
      });
    }

    if (entry.image_digest !== undefined && (typeof entry.image_digest !== 'string' || !IMAGE_DIGEST_RE.test(entry.image_digest))) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.image_digest`,
        message: 'image_digest must match ^sha256:[0-9a-f]{64}$ when present.',
      });
    }

    const validCmd =
      Array.isArray(entry.oracle_cmd) &&
      entry.oracle_cmd.length > 0 &&
      entry.oracle_cmd.every((t) => typeof t === 'string' && t.trim().length > 0);
    if (!validCmd) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.oracle_cmd`,
        message: 'oracle_cmd must be a non-empty string[] argv array (shell strings are disallowed to prevent quoting drift).',
      });
    }

    if (typeof entry.oracle_sha256 !== 'string' || !SHA64_RE.test(entry.oracle_sha256)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.oracle_sha256`,
        message: 'oracle_sha256 must be a 64-char lowercase hex SHA-256 digest.',
      });
    }

    for (const field of ['allowed_edit_globs', 'protected_oracle_paths'] as const) {
      const val = entry[field];
      if (!Array.isArray(val) || val.length === 0) {
        issues.push({
          code: 'HE-ECON2X2-SCHEMA-001',
          path: `${base}.${field}`,
          message: `${field} must be a non-empty string array.`,
        });
      } else {
        val.forEach((p, j) => {
          if (typeof p !== 'string' || p.trim().length === 0 || p.startsWith('/') || TRAVERSAL_RE.test(p)) {
            issues.push({
              code: 'HE-ECON2X2-SCHEMA-001',
              path: `${base}.${field}[${j}]`,
              message: `${field}[${j}] must be a non-empty relative path/glob without leading '/' or '..'.`,
            });
          }
        });
      }
    }

    if (typeof entry.baseline_pass_rate !== 'number' || !Number.isFinite(entry.baseline_pass_rate)) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_pass_rate`,
        message: 'Missing or non-finite baseline_pass_rate: headroom proof is required before execution.',
      });
    } else if (entry.baseline_pass_rate < 0 || entry.baseline_pass_rate > 1) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_pass_rate`,
        message: `baseline_pass_rate must be in [0, 1], got ${entry.baseline_pass_rate}.`,
      });
    } else if (caseKind === 'clean_control') {
      if (Math.abs(entry.baseline_pass_rate - 1.0) > 1e-12) {
        issues.push({
          code: 'HE-ECON2X2-CLEANCTRL-001',
          path: `${base}.baseline_pass_rate`,
          message: `Clean-control case '${String(entry.case_id)}' must be untouched-base green (baseline_pass_rate === 1.0), got ${entry.baseline_pass_rate}.`,
        });
      }
    } else if (
      entry.baseline_pass_rate >= MAX_UNSATURATED_BASELINE_PASS_RATE ||
      entry.baseline_pass_rate >= maxBaselinePassRate
    ) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_pass_rate`,
        message: `Defect case '${String(entry.case_id)}' is saturated: baseline_pass_rate=${entry.baseline_pass_rate} >= ${Math.min(maxBaselinePassRate, MAX_UNSATURATED_BASELINE_PASS_RATE)} headroom ceiling.`,
      });
    }

    if (!isPositiveInt(entry.baseline_n_trials) || (requireProvenance && entry.baseline_n_trials < minBaselineTrials)) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_n_trials`,
        message: `Case '${String(entry.case_id)}' lacks baseline headroom proof: baseline_n_trials must be an integer >= ${requireProvenance ? minBaselineTrials : 1}.`,
      });
    }
    if (typeof entry.baseline_model !== 'string' || entry.baseline_model.trim().length === 0) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_model`,
        message: `Case '${String(entry.case_id)}' lacks required baseline_model provenance.`,
      });
    }
    if (typeof entry.baseline_harness !== 'string' || entry.baseline_harness.trim().length === 0) {
      issues.push({
        code: 'HE-ECON2X2-SATURATED-001',
        path: `${base}.baseline_harness`,
        message: `Case '${String(entry.case_id)}' lacks required baseline_harness provenance.`,
      });
    }

    if (typeof entry.split !== 'string' || !VALID_SPLITS.has(entry.split)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.split`,
        message: "split must be one of 'dev', 'heldout', or 'calibration'.",
      });
    }

    if (entry.cluster_id !== undefined && (typeof entry.cluster_id !== 'string' || !entry.cluster_id.trim())) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.cluster_id`,
        message: 'cluster_id must be a non-empty string when present.',
      });
    }

    if (entry.max_wall_s !== undefined && !isPositiveFinite(entry.max_wall_s)) {
      issues.push({
        code: 'HE-ECON2X2-SCHEMA-001',
        path: `${base}.max_wall_s`,
        message: 'max_wall_s must be a positive finite number when present.',
      });
    }
  });

  return { ok: issues.length === 0, issues };
}

function validateCaseBudget(b: FrozenCaseBudget, path: string, issues: ValidationIssue[]): void {
  if (!isPositiveInt(b.max_input_tokens)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_input_tokens`, message: 'max_input_tokens must be a positive integer.' });
  }
  if (!isPositiveInt(b.max_output_tokens)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_output_tokens`, message: 'max_output_tokens must be a positive integer.' });
  }
  if (!isPositiveInt(b.max_total_tokens)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_total_tokens`, message: 'max_total_tokens must be a positive integer.' });
  }
  if (!isPositiveFinite(b.max_list_usd)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_list_usd`, message: 'max_list_usd must be > 0.' });
  }
  if (!isFiniteNonNeg(b.max_charged_usd)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_charged_usd`, message: 'max_charged_usd must be >= 0.' });
  }
  if (!isPositiveFinite(b.max_wall_s)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_wall_s`, message: 'max_wall_s must be > 0.' });
  }
  if (!isNonNegInt(b.max_retries)) {
    issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${path}.max_retries`, message: 'max_retries must be a non-negative integer.' });
  }
}

function budgetsEqual(a: FrozenCellBudget, b: FrozenCellBudget): boolean {
  return (
    a.max_cell_list_usd === b.max_cell_list_usd &&
    a.max_cell_charged_usd === b.max_cell_charged_usd &&
    a.max_cell_tokens === b.max_cell_tokens &&
    a.max_cell_wall_s === b.max_cell_wall_s &&
    a.per_case.max_input_tokens === b.per_case.max_input_tokens &&
    a.per_case.max_output_tokens === b.per_case.max_output_tokens &&
    a.per_case.max_total_tokens === b.per_case.max_total_tokens &&
    a.per_case.max_list_usd === b.per_case.max_list_usd &&
    a.per_case.max_charged_usd === b.per_case.max_charged_usd &&
    a.per_case.max_wall_s === b.per_case.max_wall_s &&
    a.per_case.max_retries === b.per_case.max_retries
  );
}

export interface ValidatePlanOptions {
  /** Allow openclaw-workspace (metered shipped housekeeping) alongside unconfounded_primary adapters. */
  allowMeteredHousekeeping?: boolean;
}

/**
 * Validates that a FactorialPlan defines a true unconfounded 2x2 factorial:
 *   - Exact 2 matched frontier models (google/gemini-4-neon & anthropic/claude-opus-5-5).
 *   - Exact 2 distinct eligible interfaces natively executing both models.
 *   - Exact 4 cells covering identical case sets, identical base SHAs, identical oracle SHAs,
 *     identical attempts_per_case, and identical frozen budgets.
 */
export function validateFactorialPlan(
  plan: FactorialPlan,
  manifest: GymCaseManifest,
  options: ValidatePlanOptions = {},
): ValidationResult {
  const allowMeteredHousekeeping = options.allowMeteredHousekeeping ?? true;
  const issues: ValidationIssue[] = [];

  if (plan.schema_version !== SCHEMA_VERSION_FACTORIAL_PLAN) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'schema_version',
      message: `plan schema_version must be '${SCHEMA_VERSION_FACTORIAL_PLAN}'.`,
    });
  }

  if (plan.manifest_id !== manifest.manifest_id) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'manifest_id',
      message: `plan manifest_id '${plan.manifest_id}' does not match manifest '${manifest.manifest_id}'.`,
    });
  }

  if (!isPositiveInt(plan.attempts_per_case)) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'attempts_per_case',
      message: 'attempts_per_case must be a positive integer.',
    });
  }

  if (!Array.isArray(plan.models) || plan.models.length !== 2) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'models',
      message: 'Factorial requires exactly 2 matched frontier models.',
    });
  } else {
    const modelSet = new Set(plan.models);
    if (modelSet.size !== 2) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: 'models',
        message: 'Factorial models must be 2 distinct frontier models.',
      });
    }
    for (const m of plan.models) {
      if (NON_FRONTIER_SUB_RE.test(m)) {
        issues.push({
          code: 'HE-ECON2X2-MODEL-001',
          path: 'models',
          message: `Non-frontier substitute '${m}' is forbidden; required models are ${MATCHED_FRONTIER_MODEL_IDS.join(', ')}.`,
        });
      }
      if (!(MATCHED_FRONTIER_MODEL_IDS as readonly string[]).includes(m)) {
        issues.push({
          code: 'HE-ECON2X2-MODEL-001',
          path: 'models',
          message: `Model '${m}' is not in the matched frontier pair (${MATCHED_FRONTIER_MODEL_IDS.join(', ')}).`,
        });
      }
    }
  }

  if (!Array.isArray(plan.interfaces) || plan.interfaces.length !== 2 || plan.interfaces[0] === plan.interfaces[1]) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'interfaces',
      message: 'Factorial requires exactly 2 distinct harness interfaces.',
    });
  } else {
    for (const iface of plan.interfaces) {
      const spec = ADAPTER_BY_ID.get(iface);
      if (!spec) {
        issues.push({
          code: 'HE-ECON2X2-INTERFACE-001',
          path: 'interfaces',
          message: `Unknown harness interface '${iface}' not present in verified adapter capability matrix.`,
        });
        continue;
      }
      const eligible =
        spec.eligibility === 'unconfounded_primary' ||
        (allowMeteredHousekeeping && spec.eligibility === 'unconfounded_with_metered_housekeeping');
      if (!spec.supports_both_frontier_models || !eligible) {
        issues.push({
          code: 'HE-ECON2X2-INTERFACE-001',
          path: 'interfaces',
          message: `Harness interface '${iface}' is not unconfounded for both frontier models (eligibility=${spec.eligibility}): ${spec.summary}`,
        });
      }
    }
  }

  const caseById = new Map<string, GymCase>(manifest.cases.map((c) => [c.case_id, c]));
  const expectedCaseOrder = [...caseById.keys()].sort();

  if (!Array.isArray(plan.cells) || plan.cells.length !== 4) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'cells',
      message: `2x2 factorial requires exactly 4 cells, got ${Array.isArray(plan.cells) ? plan.cells.length : 0}.`,
    });
    return { ok: false, issues };
  }

  const seenCellIds = new Set<string>();
  const seenPairs = new Set<string>();
  const refBudget = plan.cells[0]!.budget;
  const requireCrossModelWireParity = plan.require_cross_model_wire_effort_parity ?? true;
  const refWireEffort = plan.cells[0]!.wire_effort;
  const perModelControl = new Map<string, { cell_id: string; provider: string; billing_route: string; requested_effort: string; wire_effort: string }>();

  plan.cells.forEach((cell, idx) => {
    const p = `cells[${idx}]`;
    if (seenCellIds.has(cell.cell_id)) {
      issues.push({ code: 'HE-ECON2X2-BALANCE-001', path: `${p}.cell_id`, message: `Duplicate cell_id '${cell.cell_id}'.` });
    }
    seenCellIds.add(cell.cell_id);

    const pairKey = `${cell.model_id}::${cell.interface_id}`;
    if (seenPairs.has(pairKey)) {
      issues.push({ code: 'HE-ECON2X2-BALANCE-001', path: p, message: `Duplicate (model, interface) cell '${pairKey}'.` });
    }
    seenPairs.add(pairKey);

    if (!plan.models.includes(cell.model_id) || !plan.interfaces.includes(cell.interface_id)) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: p,
        message: `Cell '${cell.cell_id}' pair (${cell.model_id}, ${cell.interface_id}) falls outside declared 2x2 factors.`,
      });
    }

    const expectedProvider = FRONTIER_MODEL_SPECS[cell.model_id]?.provider;
    if (!expectedProvider || cell.provider !== expectedProvider) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.provider`,
        message: `Cell '${cell.cell_id}' provider '${String(cell.provider)}' does not match native provider '${String(expectedProvider)}' for '${cell.model_id}'.`,
      });
    }
    if (typeof cell.billing_route !== 'string' || cell.billing_route.trim().length === 0) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.billing_route`,
        message: `Cell '${cell.cell_id}' must declare a non-empty billing_route.`,
      });
    }

    if (cell.requested_effort !== 'high' && cell.requested_effort !== 'xhigh') {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.requested_effort`,
        message: `Cell '${cell.cell_id}' requested_effort must be 'high' or 'xhigh', got '${String(cell.requested_effort)}'.`,
      });
    }
    if (cell.model_id === 'google/gemini-4-neon' && cell.wire_effort !== 'high') {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.wire_effort`,
        message: `Cell '${cell.cell_id}' uses google/gemini-4-neon whose native wire thinkingLevel ceiling is 'high' (not '${String(cell.wire_effort)}').`,
      });
    }
    if (cell.model_id === 'anthropic/claude-opus-5-5' && cell.wire_effort !== 'xhigh' && cell.wire_effort !== 'high') {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.wire_effort`,
        message: `Cell '${cell.cell_id}' anthropic/claude-opus-5-5 wire_effort must be 'xhigh' or 'high', got '${String(cell.wire_effort)}'.`,
      });
    }

    // Hold provider, billing_route, requested_effort, and wire_effort strictly constant within each model's interface pair
    const prevForModel = perModelControl.get(cell.model_id);
    if (!prevForModel) {
      perModelControl.set(cell.model_id, {
        cell_id: cell.cell_id,
        provider: cell.provider,
        billing_route: cell.billing_route,
        requested_effort: cell.requested_effort,
        wire_effort: cell.wire_effort,
      });
    } else {
      if (cell.provider !== prevForModel.provider) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `${p}.provider`,
          message: `Cell '${cell.cell_id}' provider '${cell.provider}' differs from paired cell '${prevForModel.cell_id}' ('${prevForModel.provider}').`,
        });
      }
      if (cell.billing_route !== prevForModel.billing_route) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `${p}.billing_route`,
          message: `Cell '${cell.cell_id}' billing_route '${cell.billing_route}' differs from paired cell '${prevForModel.cell_id}' ('${prevForModel.billing_route}'); never mix billing routes across compared cells.`,
        });
      }
      if (cell.requested_effort !== prevForModel.requested_effort) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `${p}.requested_effort`,
          message: `Cell '${cell.cell_id}' requested_effort '${cell.requested_effort}' differs from paired cell '${prevForModel.cell_id}' ('${prevForModel.requested_effort}').`,
        });
      }
      if (cell.wire_effort !== prevForModel.wire_effort) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: `${p}.wire_effort`,
          message: `Cell '${cell.cell_id}' wire_effort '${cell.wire_effort}' differs from paired cell '${prevForModel.cell_id}' ('${prevForModel.wire_effort}'); effective reasoning effort must be held constant across compared interfaces.`,
        });
      }
    }

    // Hold wire_effort strictly constant across all 4 cells when cross-model wire-effort parity is required (primary controlled mode)
    if (requireCrossModelWireParity && idx > 0 && cell.wire_effort !== refWireEffort) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.wire_effort`,
        message: `Cell '${cell.cell_id}' wire_effort='${cell.wire_effort}' differs from '${plan.cells[0]!.cell_id}' wire_effort='${refWireEffort}' under require_cross_model_wire_effort_parity=true.`,
      });
    }
    if (cell.attempts_per_case !== plan.attempts_per_case) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.attempts_per_case`,
        message: `Cell '${cell.cell_id}' attempts_per_case=${cell.attempts_per_case} differs from plan attempts_per_case=${plan.attempts_per_case}.`,
      });
    }

    const sortedCellCases = [...cell.case_ids].sort();
    const uniqueCellCases = new Set(cell.case_ids);
    if (uniqueCellCases.size !== cell.case_ids.length) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.case_ids`,
        message: `Cell '${cell.cell_id}' contains duplicate case_ids.`,
      });
    }
    if (
      sortedCellCases.length !== expectedCaseOrder.length ||
      sortedCellCases.some((id, i) => id !== expectedCaseOrder[i])
    ) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.case_ids`,
        message: `Cell '${cell.cell_id}' case_ids do not match manifest case set exactly.`,
      });
    }

    if (!isPositiveFinite(cell.budget.max_cell_list_usd)) {
      issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${p}.budget.max_cell_list_usd`, message: 'max_cell_list_usd must be > 0.' });
    }
    if (!isFiniteNonNeg(cell.budget.max_cell_charged_usd)) {
      issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${p}.budget.max_cell_charged_usd`, message: 'max_cell_charged_usd must be >= 0.' });
    }
    if (!isPositiveInt(cell.budget.max_cell_tokens)) {
      issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${p}.budget.max_cell_tokens`, message: 'max_cell_tokens must be a positive integer.' });
    }
    if (!isPositiveFinite(cell.budget.max_cell_wall_s)) {
      issues.push({ code: 'HE-ECON2X2-BUDGET-001', path: `${p}.budget.max_cell_wall_s`, message: 'max_cell_wall_s must be > 0.' });
    }
    validateCaseBudget(cell.budget.per_case, `${p}.budget.per_case`, issues);

    if (idx > 0 && !budgetsEqual(refBudget, cell.budget)) {
      issues.push({
        code: 'HE-ECON2X2-BALANCE-001',
        path: `${p}.budget`,
        message: `Cell '${cell.cell_id}' has unequal frozen budgets compared to '${plan.cells[0]!.cell_id}'; all 4 cells must freeze identical budgets.`,
      });
    }
  });

  // Verify expected_trials covers exact Cartesian product (4 cells x N cases x K attempts)
  const expectedCount = 4 * expectedCaseOrder.length * plan.attempts_per_case;
  if (!Array.isArray(plan.expected_trials) || plan.expected_trials.length !== expectedCount) {
    issues.push({
      code: 'HE-ECON2X2-BALANCE-001',
      path: 'expected_trials',
      message: `expected_trials must declare all ${expectedCount} preallocated trial slots (4 cells x ${expectedCaseOrder.length} cases x ${plan.attempts_per_case} attempts), got ${Array.isArray(plan.expected_trials) ? plan.expected_trials.length : 0}.`,
    });
  } else {
    const seenTrialIds = new Set<string>();
    const seenSlots = new Set<string>();
    const cellById = new Map(plan.cells.map((c) => [c.cell_id, c]));

    for (const slot of plan.expected_trials) {
      if (seenTrialIds.has(slot.trial_id)) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Duplicate preallocated trial_id '${slot.trial_id}'.`,
        });
      }
      seenTrialIds.add(slot.trial_id);

      const cell = cellById.get(slot.cell_id);
      const gymCase = caseById.get(slot.case_id);
      if (!cell) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' references unknown cell_id '${slot.cell_id}'.`,
        });
        continue;
      }
      if (!gymCase) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' references unknown case_id '${slot.case_id}'.`,
        });
        continue;
      }
      if (slot.model_id !== cell.model_id || slot.interface_id !== cell.interface_id) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' (model=${slot.model_id}, interface=${slot.interface_id}) disagrees with cell '${cell.cell_id}'.`,
        });
      }
      if (slot.base_sha !== gymCase.base_sha) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' base_sha '${slot.base_sha}' does not match pinned case base_sha '${gymCase.base_sha}'.`,
        });
      }
      if (slot.oracle_sha256 !== gymCase.oracle_sha256) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' oracle_sha256 does not match pinned case oracle_sha256.`,
        });
      }
      if (!Number.isSafeInteger(slot.attempt_index) || slot.attempt_index < 1 || slot.attempt_index > plan.attempts_per_case) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Slot '${slot.trial_id}' attempt_index=${slot.attempt_index} is outside 1..${plan.attempts_per_case}.`,
        });
      }
      const slotKey = `${slot.cell_id}::${slot.case_id}::${slot.attempt_index}`;
      if (seenSlots.has(slotKey)) {
        issues.push({
          code: 'HE-ECON2X2-BALANCE-001',
          path: 'expected_trials',
          message: `Duplicate slot '${slotKey}'.`,
        });
      }
      seenSlots.add(slotKey);
    }
  }

  return { ok: issues.length === 0, issues };
}
