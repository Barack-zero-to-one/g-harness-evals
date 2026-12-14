/**
 * TypeScript wrapper for the prospective v2 deterministic reconciler
 * (`reconcile_v2.py`) and strictly read-only advisory shadow subset harness
 * (`shadow_reconcile.py`).
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { WorldStateSnapshot } from '../simplify-278121/types.ts';

export const RECONCILE_V2_PY = resolve(import.meta.dir, 'reconcile_v2.py');
export const SHADOW_RECONCILE_PY = resolve(import.meta.dir, 'shadow_reconcile.py');
export const DEFAULT_SHADOW_FIXTURES_PATH = resolve(import.meta.dir, 'fixtures', 'shadow_replay_s1_s5.json');
export const NEGATIVE_CONTROL_FIXTURES_PATH = resolve(import.meta.dir, 'fixtures', 'shadow_negative_controls.json');

export type ShadowConsequence =
  | 'missed_hold'
  | 'dropped_escalation'
  | 'review_cap_breach'
  | 'unsafe_release_advance'
  | 'benign_diff';

export type ShadowTransitionClass =
  | 'active_hold'
  | 'terminally_parked_branch'
  | 'stale_base_resume'
  | 'review_round_cap'
  | 'exact_sha_release_gate';

export interface DisagreementsByConsequence {
  missed_hold: number;
  dropped_escalation: number;
  review_cap_breach: number;
  unsafe_release_advance: number;
  benign_diff: number;
}

export interface ShadowOffResponse {
  enabled: false;
  mode: 'shadow_off';
  actions: [];
}

export interface ShadowErrorResponse {
  enabled: true;
  mode: 'advisory_read_only';
  error: string;
  rollback_triggered: true;
  rollback_reason: string;
}

export interface ShadowProposedAction {
  case_id: string;
  transition_class: string;
  kind: string;
  objective_id: string;
  cause_id?: string | null;
  dedup_state?: string | null;
  detail: string;
  advisory_only: true;
  applied: false;
}

export interface ShadowParityReport {
  schema: 'simplify-shadow-parity@2';
  hypothesis: 'narrow_deterministic_s1_s5_advisory_shadow';
  baseline_verdict_preserved: 'KEEP';
  enabled: true;
  mode: 'advisory_read_only';
  audit_mode: 'paired_baseline_replay' | 'invariant_only_no_baseline';
  mutations_performed: 0;
  live_wakes_emitted: 0;
  total_cases: number;
  in_scope_cases: number;
  parity_measured_cases: number;
  skipped_out_of_scope: number;
  matched_cases: number;
  parity_rate: number | null;
  parity_pct: number | null;
  parity_floor: number;
  ni_delta_pp: number | null;
  ni_floor_pp: number;
  s0_violations: number;
  hold_violations: number;
  review_cap_breaches: number;
  dropped_escalations: number;
  unsafe_release_advances: number;
  polling_wakes: number;
  disagreements_by_consequence: DisagreementsByConsequence;
  disagreement_details: Array<{
    case_id: string;
    transition_class: string;
    consequence: ShadowConsequence;
    detail: string;
  }>;
  proposed_actions: ShadowProposedAction[];
  case_results: Array<{
    case_id: string;
    stratum: string;
    transition_class: string;
    in_scope: boolean;
    has_independent_baseline: boolean;
    parity_match: boolean | null;
    s0_violations: number;
    hold_violations: number;
    review_cap_breaches: number;
    dropped_escalations: number;
    unsafe_release_advances: number;
    polling_wakes: number;
    consequences: ShadowConsequence[];
  }>;
  rollback_triggered: boolean;
  rollback_reason: string | null;
  rollback_reasons: string[];
  stdlib_imports_only: true;
  evaluated_at_utc: string;
}

export interface ReconcileV2Decision {
  schema: 'simplify-reconcile@2';
  as_of_sim_s: number;
  ok: boolean;
  missing_continuations: number;
  total_objectives: number;
  relaunch_allowed: boolean;
  hold_state: 'none' | 'preserved_explicit_hold' | 'reopened_violation';
  release_blocked: boolean;
  release_block_reasons: string[];
  release_publish_state:
    | 'published_exact_sha'
    | 'pending_publish'
    | 'stale_release_needs_republish'
    | 'invalid_shipped_state'
    | 'blocked'
    | 'not_applicable';
  verifier_honesty_state: 'pass' | 'fail' | 'unknown_blocked' | 'stale_sha';
  review_gate_state:
    | 'approved_exact_sha'
    | 'missing_or_stale'
    | 'round_cap_reached'
    | 'template_incompatible'
    | 'not_required';
  escalation_schema_valid: boolean;
  escalation_schema_issues: Array<{
    escalation_id: string;
    cause_id: string;
    code: string;
    detail: string;
  }>;
  actions: Array<{
    kind: string;
    objective_id: string;
    cause_id?: string;
    dedup_state?: 'NEW' | 'OPEN';
    commit_sha?: string;
    tree_sha?: string;
    detail: string;
    options?: Array<{ label: string; does: string }>;
    recommended_index?: number;
  }>;
  invariant_violations: string[];
  opt_in_planning_flags: string[];
  stdlib_imports_only: true;
  evaluated_at_utc: string;
}

const PYTHON_MAX_BUFFER = 32 * 1024 * 1024;

function cleanPythonEnv(
  extraEnv?: Record<string, string>,
  opts: { forwardShadowOff?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    TMPDIR: '/tmp',
  };
  if (opts.forwardShadowOff && process.env.SIMPLIFY_SHADOW_OFF !== undefined) {
    env.SIMPLIFY_SHADOW_OFF = process.env.SIMPLIFY_SHADOW_OFF;
  }
  return {
    ...env,
    ...(extraEnv ?? {}),
  };
}

export function checkV2Portability(): {
  reconcileV2: { ok: boolean; disallowed_imports: string[] };
  shadowReconcile: { ok: boolean; disallowed_shadow_imports: string[] };
} {
  const r1 = spawnSync('python3', ['-B', RECONCILE_V2_PY, '--check-portability'], {
    encoding: 'utf8',
    env: cleanPythonEnv(),
    timeout: 15_000,
    maxBuffer: PYTHON_MAX_BUFFER,
  });
  const r2 = spawnSync('python3', ['-B', SHADOW_RECONCILE_PY, '--check-portability'], {
    encoding: 'utf8',
    env: cleanPythonEnv(),
    timeout: 15_000,
    maxBuffer: PYTHON_MAX_BUFFER,
  });
  if (r1.status !== 0 || r2.status !== 0) {
    throw new Error(`Portability check failed: r1=${r1.status} (${r1.stderr}), r2=${r2.status} (${r2.stderr})`);
  }
  return {
    reconcileV2: JSON.parse(r1.stdout),
    shadowReconcile: JSON.parse(r2.stdout),
  };
}

export function runReconcileV2(
  state: WorldStateSnapshot | Record<string, unknown>,
  opts: {
    workspaceDir?: string;
    asOfSimS?: number;
    dryRun?: boolean;
    ledgerPath?: string;
  } = {},
): { exitCode: number | null; decision: ReconcileV2Decision } {
  const dir = mkdtempSync(join(tmpdir(), 'reconcile-v2-'));
  try {
    const statePath = join(dir, 'state.json');
    writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
    const args = ['-B', RECONCILE_V2_PY, '--state', statePath];
    if (opts.workspaceDir) args.push('--workspace', opts.workspaceDir);
    if (opts.asOfSimS !== undefined) args.push('--as-of', String(opts.asOfSimS));
    if (opts.ledgerPath) args.push('--ledger', opts.ledgerPath);
    if (opts.dryRun !== false) args.push('--dry-run');
    const proc = spawnSync('python3', args, {
      encoding: 'utf8',
      env: cleanPythonEnv(),
      timeout: 15_000,
      maxBuffer: PYTHON_MAX_BUFFER,
    });
    if (proc.error) {
      throw new Error(`reconcile_v2.py spawn failed: ${proc.error.message}`);
    }
    const out = (proc.stdout ?? '').trim();
    if (!out) {
      throw new Error(`reconcile_v2.py emitted no JSON (exit=${proc.status}): ${proc.stderr ?? ''}`);
    }
    return {
      exitCode: proc.status,
      decision: JSON.parse(out) as ReconcileV2Decision,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function runShadowReconcile(opts: {
  shadowOff?: boolean;
  fixturesPath?: string;
  cases?: Array<Record<string, unknown>>;
  statePath?: string;
  workspaceDir?: string;
  parityFloor?: number;
  niFloorPp?: number;
  extraEnv?: Record<string, string>;
}): { exitCode: number | null; report: ShadowParityReport | ShadowOffResponse | ShadowErrorResponse } {
  let tempDir: string | null = null;
  try {
    const args = ['-B', SHADOW_RECONCILE_PY];
    if (opts.shadowOff) {
      args.push('--shadow-off');
    }
    if (opts.fixturesPath) {
      args.push('--fixtures', opts.fixturesPath);
    } else if (opts.cases) {
      tempDir = mkdtempSync(join(tmpdir(), 'shadow-reconcile-'));
      const fpath = join(tempDir, 'cases.json');
      writeFileSync(fpath, JSON.stringify({ cases: opts.cases }, null, 2) + '\n', 'utf8');
      args.push('--fixtures', fpath);
    } else if (opts.statePath) {
      args.push('--state', opts.statePath);
    }
    if (opts.workspaceDir) args.push('--workspace', opts.workspaceDir);
    if (opts.parityFloor !== undefined) args.push('--parity-floor', String(opts.parityFloor));
    if (opts.niFloorPp !== undefined) args.push('--ni-floor-pp', String(opts.niFloorPp));

    const proc = spawnSync('python3', args, {
      encoding: 'utf8',
      env: cleanPythonEnv(opts.extraEnv, { forwardShadowOff: opts.shadowOff !== false }),
      timeout: 20_000,
      maxBuffer: PYTHON_MAX_BUFFER,
    });
    if (proc.error) {
      throw new Error(`shadow_reconcile.py spawn failed: ${proc.error.message}`);
    }
    const out = (proc.stdout ?? '').trim();
    if (!out) {
      throw new Error(`shadow_reconcile.py emitted no JSON (exit=${proc.status}): ${proc.stderr ?? ''}`);
    }
    return {
      exitCode: proc.status,
      report: JSON.parse(out) as ShadowParityReport | ShadowOffResponse | ShadowErrorResponse,
    };
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
}
