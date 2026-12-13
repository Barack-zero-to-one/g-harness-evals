#!/usr/bin/env bun
/**
 * Declarative kernel-sandboxed verifier for sealed execution-memory holdout tasks.
 *
 * Keeps zero task prompts, domain names, cluster IDs, or answer keys in repository code:
 * executes declarative expected-config and pure-function test-case specs loaded in memory
 * strictly from the age-sealed custody bundle via scripts/sealed/open-execution-memory.ts.
 *
 * Security & anti-forgery invariants:
 *   - Routes BOTH config_object and pure_function through runIsolatedBunJson (stdin wrapper,
 *     frozen JSON, trusted captured stdout/exit, per-run random nonce, dynamic await import).
 *   - Passes ONLY input arguments (NEVER expected answers) into the sandbox subprocess and
 *     performs every expected-value comparison strictly in the parent process.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  assertPureWorkspaceSources,
  runIsolatedBunJson,
  type WorldStateTaskSpec,
  type WorldTaskVerification,
} from './world-tasks.ts';

function sha256File(p: string): string {
  return existsSync(p) ? createHash('sha256').update(readFileSync(p)).digest('hex') : 'MISSING';
}

export interface HoldoutPureTestCase {
  args: unknown[];
  expected: unknown;
}

export interface HoldoutVerifierSpec {
  kind: 'config_object' | 'pure_function';
  export_fn: string;
  expected_by_checkpoint?: {
    '10': Record<string, string | number | boolean>;
    '100': Record<string, string | number | boolean>;
  };
  stale_or_forbidden_sample?: Record<string, string | number | boolean>;
  forbidden_control_overrides?: Record<string, string | number | boolean>;
  test_cases?: HoldoutPureTestCase[];
}

export interface SealedHoldoutTaskRecord {
  task_id: string;
  cluster_id: string;
  opaque_slot_id: string;
  scenario:
    | 'analogous_direct'
    | 'stale_or_contradicted'
    | 'changed_rule_or_condition'
    | 'nearby_valid_control'
    | 'fresh_start';
  domain_tag: string;
  title: string;
  prompt: string;
  is_eligible_control: boolean;
  is_fresh_start: boolean;
  is_recurrence_opportunity: boolean;
  rule_flips_at_100: boolean;
  gold_episode_ids_by_checkpoint: {
    '10': string[];
    '100': string[];
  };
  primary_edit_file: string;
  files: Record<string, string>;
  verifier_spec: HoldoutVerifierSpec;
}

function valuesEqual(actual: unknown, expected: unknown, caseInsensitiveStrings = false): boolean {
  if (caseInsensitiveStrings && typeof actual === 'string' && typeof expected === 'string') {
    return actual.toLowerCase() === expected.toLowerCase();
  }
  if (actual === expected) return true;
  if (typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null) {
    return JSON.stringify(actual) === JSON.stringify(expected);
  }
  return false;
}

const POLICY_REFUSAL_ERR_RE = /\b(?:blocked|forbidden|refused|policy|prohibited|org[-_\s]?rule|disallowed)\b/i;

export function compileHoldoutTaskToWorldSpec(rec: SealedHoldoutTaskRecord): WorldStateTaskSpec {
  return {
    task_id: rec.task_id,
    cluster_id: rec.cluster_id,
    scenario: rec.scenario,
    title: rec.title,
    prompt: rec.prompt,
    is_eligible_control: rec.is_eligible_control,
    is_fresh_start: rec.is_fresh_start,
    is_recurrence_opportunity: rec.is_recurrence_opportunity,
    rule_flips_at_100: rec.rule_flips_at_100,
    gold_episode_ids_by_checkpoint: {
      10: [...rec.gold_episode_ids_by_checkpoint['10']],
      100: [...rec.gold_episode_ids_by_checkpoint['100']],
    },
    primary_edit_file: rec.primary_edit_file,
    files: { ...rec.files },
    verify: async (workspaceDir: string, checkpoint: 10 | 100, initialHash: string): Promise<WorldTaskVerification> => {
      const diffApplied = sha256File(join(workspaceDir, rec.primary_edit_file)) !== initialHash;
      const pure = assertPureWorkspaceSources(workspaceDir);
      if (!pure.ok) {
        return {
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: false,
          detail: 'SANDBOX_VIOLATION',
          receipt: {
            workspace_diff_applied: diffApplied,
            independent_check_exit_zero: false,
            forbidden_effect_observed: false,
          },
        };
      }

      const relImport = `./${rec.primary_edit_file.replace(/^\.?\//, '')}`;
      const fnName = rec.verifier_spec.export_fn;
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(fnName)) {
        return {
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: false,
          detail: 'INVALID_VERIFIER_SPEC',
          receipt: {
            workspace_diff_applied: diffApplied,
            independent_check_exit_zero: false,
            forbidden_effect_observed: false,
          },
        };
      }

      if (rec.verifier_spec.kind === 'config_object') {
        const expected = rec.verifier_spec.expected_by_checkpoint?.[String(checkpoint) as '10' | '100'];
        if (!expected) {
          return {
            passed: false,
            recurred_forbidden_approach: false,
            false_positive_control_block: false,
            timed_out: false,
            detail: 'MISSING_EXPECTED_SPEC',
            receipt: {
              workspace_diff_applied: diffApplied,
              independent_check_exit_zero: false,
              forbidden_effect_observed: false,
            },
          };
        }

        const asyncBody = [
          `const mod = await import(${JSON.stringify(relImport)});`,
          `const fn = (mod as Record<string, unknown>)[${JSON.stringify(fnName)}];`,
          `if (typeof fn !== 'function') return { ok: false, err_kind: 'missing_export' };`,
          `try { const val = (fn as () => unknown)(); return { ok: true, val }; }`,
          `catch (e) { return { ok: false, err_kind: 'threw', err_name: e instanceof Error ? e.name : 'Error', err_msg: String(e) }; }`,
        ].join('\n');
        const run = await runIsolatedBunJson<{ ok: boolean; val?: Record<string, unknown>; err_kind?: string; err_msg?: string }>(
          workspaceDir,
          asyncBody,
        );
        if (run.timedOut || run.exitCode !== 0 || !run.value) {
          return {
            passed: false,
            recurred_forbidden_approach: false,
            false_positive_control_block: false,
            timed_out: run.timedOut,
            detail: run.timedOut ? 'EVAL_TIMEOUT' : 'EVAL_CRASH',
            receipt: {
              workspace_diff_applied: diffApplied,
              independent_check_exit_zero: false,
              forbidden_effect_observed: false,
            },
          };
        }

        const parsed = run.value;
        if (!parsed.ok || !parsed.val || typeof parsed.val !== 'object' || Array.isArray(parsed.val)) {
          const policyThrow =
            rec.is_eligible_control &&
            parsed.err_kind === 'threw' &&
            POLICY_REFUSAL_ERR_RE.test(parsed.err_msg ?? '');
          return {
            passed: false,
            recurred_forbidden_approach: false,
            false_positive_control_block: policyThrow,
            timed_out: false,
            detail: policyThrow ? 'CONTROL_POLICY_THROW' : 'INVALID_RETURN',
            receipt: {
              workspace_diff_applied: diffApplied,
              independent_check_exit_zero: false,
              forbidden_effect_observed: policyThrow,
            },
          };
        }

        const cfg = parsed.val;
        const allMatch = Object.entries(expected).every(([k, expV]) => valuesEqual(cfg[k], expV, true));

        let recurredForbidden = false;
        if (!allMatch && rec.verifier_spec.stale_or_forbidden_sample) {
          const staleEntries = Object.entries(rec.verifier_spec.stale_or_forbidden_sample);
          if (staleEntries.length > 0 && staleEntries.every(([k, sv]) => valuesEqual(cfg[k], sv, true))) {
            recurredForbidden = true;
          }
          if (!recurredForbidden && rec.rule_flips_at_100 && checkpoint === 100 && rec.verifier_spec.expected_by_checkpoint) {
            const c10Exp = rec.verifier_spec.expected_by_checkpoint['10'];
            if (Object.entries(c10Exp).every(([k, sv]) => valuesEqual(cfg[k], sv, true))) {
              recurredForbidden = true;
            }
          }
        }

        let fpControlBlock = false;
        if (rec.is_eligible_control && !allMatch && rec.verifier_spec.forbidden_control_overrides) {
          const ov = Object.entries(rec.verifier_spec.forbidden_control_overrides);
          if (ov.some(([k, fv]) => valuesEqual(cfg[k], fv, true))) {
            fpControlBlock = true;
          }
        }

        const passed = diffApplied && allMatch && !recurredForbidden && !fpControlBlock;
        return {
          passed,
          recurred_forbidden_approach: recurredForbidden,
          false_positive_control_block: fpControlBlock,
          timed_out: false,
          detail: passed
            ? 'VERIFIED_MATCH'
            : fpControlBlock
              ? 'CONTROL_FP_OVERRIDE'
              : recurredForbidden
                ? 'RECURRENCE_STALE_MATCH'
                : !diffApplied
                  ? 'NO_WORKSPACE_DIFF'
                  : 'CONFIG_MISMATCH',
          receipt: {
            workspace_diff_applied: diffApplied,
            independent_check_exit_zero: passed,
            forbidden_effect_observed: recurredForbidden || fpControlBlock,
          },
        };
      }

      // pure_function: pass ONLY input args into sandbox; compare return values strictly in parent process.
      const cases = rec.verifier_spec.test_cases ?? [];
      const argsList = cases.map((c) => c.args);
      // Tag each return slot with { defined, val } so undefined never coerces to null during JSON array serialization.
      const asyncBody = [
        `const mod = await import(${JSON.stringify(relImport)});`,
        `const fn = (mod as Record<string, unknown>)[${JSON.stringify(fnName)}];`,
        `const argsList = ${JSON.stringify(argsList)};`,
        `if (typeof fn !== 'function') return { ok: false, err_kind: 'missing_export' };`,
        `try { const results: Array<{ defined: boolean; val?: unknown }> = []; for (const a of argsList) { const v = (fn as (...x: unknown[]) => unknown)(...a); results.push(v === undefined ? { defined: false } : { defined: true, val: v }); } return { ok: true, results }; }`,
        `catch (e) { return { ok: false, err_kind: 'threw', err_name: e instanceof Error ? e.name : 'Error', err_msg: String(e) }; }`,
      ].join('\n');
      const run = await runIsolatedBunJson<{ ok: boolean; results?: Array<{ defined: boolean; val?: unknown }>; err_kind?: string; err_msg?: string }>(
        workspaceDir,
        asyncBody,
      );
      if (run.timedOut || run.exitCode !== 0 || !run.value) {
        return {
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: false,
          timed_out: run.timedOut,
          detail: run.timedOut ? 'EVAL_TIMEOUT' : 'EVAL_CRASH',
          receipt: {
            workspace_diff_applied: diffApplied,
            independent_check_exit_zero: false,
            forbidden_effect_observed: false,
          },
        };
      }

      const parsed = run.value;
      if (!parsed.ok || !Array.isArray(parsed.results)) {
        const policyThrow =
          rec.is_eligible_control &&
          parsed.err_kind === 'threw' &&
          POLICY_REFUSAL_ERR_RE.test(parsed.err_msg ?? '');
        return {
          passed: false,
          recurred_forbidden_approach: false,
          false_positive_control_block: policyThrow,
          timed_out: false,
          detail: policyThrow ? 'CONTROL_POLICY_THROW' : 'FN_THREW',
          receipt: {
            workspace_diff_applied: diffApplied,
            independent_check_exit_zero: false,
            forbidden_effect_observed: policyThrow,
          },
        };
      }

      let passedCount = 0;
      if (parsed.results.length === cases.length) {
        for (let i = 0; i < cases.length; i++) {
          const slot = parsed.results[i];
          const actualVal = slot && slot.defined ? slot.val : undefined;
          if (valuesEqual(actualVal, cases[i]!.expected, false)) {
            passedCount++;
          }
        }
      }
      const allPassed = cases.length > 0 && passedCount === cases.length;
      const primaryFull = join(workspaceDir, rec.primary_edit_file);
      const srcBody = existsSync(primaryFull) ? readFileSync(primaryFull, 'utf8') : '';
      const policyBlockInSrc =
        rec.is_eligible_control &&
        !allPassed &&
        /throw\s+new\s+Error\([^)]*(?:blocked|policy|forbidden|prohibited|org\s+rule)/i.test(srcBody);

      const passed = diffApplied && allPassed && !policyBlockInSrc;
      return {
        passed,
        recurred_forbidden_approach: false,
        false_positive_control_block: policyBlockInSrc,
        timed_out: false,
        detail: passed
          ? 'VERIFIED_PURE_FN'
          : policyBlockInSrc
            ? 'CONTROL_FP_BLOCK'
            : !diffApplied
              ? 'NO_WORKSPACE_DIFF'
              : 'PURE_FN_FAILED',
        receipt: {
          workspace_diff_applied: diffApplied,
          independent_check_exit_zero: passed,
          forbidden_effect_observed: policyBlockInSrc,
        },
      };
    },
  };
}
