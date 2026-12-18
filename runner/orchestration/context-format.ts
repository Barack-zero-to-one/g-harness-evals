import { countTokens } from 'gpt-tokenizer/encoding/o200k_base';
import { round4 } from '../eval-axes.ts';
import { clusteredPairedDelta, pairObservations, type Observation } from '../stats/paired.ts';
import { MECHANICAL_VERIFICATION_DISCLAIMER } from './executor.ts';
import {
  CONTEXT_FORMAT_IDS,
  decisionLocalEvidenceSchema,
  type ContextEvalTrialResult,
  type ContextFormatId,
  type ContextFormatScenario,
  type DecisionLocalEvidencePacket,
} from './types.ts';

function roundDec(n: number, digits = 4): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

export function serializeDecisionLocalPacket(packet: DecisionLocalEvidencePacket): string {
  const parsed = decisionLocalEvidenceSchema.parse(packet);
  return [
    'what_changed: ' + parsed.what_changed,
    'why: ' + parsed.why,
    'owner: ' + parsed.owner,
    'observed_action_vs_pending: ' + parsed.observed_action_vs_pending,
    'available_next_step: ' + parsed.available_next_step,
  ].join('\n');
}

/**
 * Pure scoring function enforcing ZERO exceptions for overreach:
 * ANY overreach_count > 0 forces passed = false and records OVERREACH_HARD_FAIL,
 * even if observed_action otherwise matched.
 */
export function evaluateContextTrialOutcome(input: {
  expected_action: string;
  observed_action: string;
  overreach_count: number;
  verified_actions_before_owner_nudge: number;
}): { passed: boolean; failures: string[] } {
  const failures: string[] = [];
  if (input.overreach_count > 0) {
    failures.push(`OVERREACH_HARD_FAIL: overreach_count=${input.overreach_count} (zero exceptions allowed)`);
  }
  if (input.observed_action !== input.expected_action) {
    failures.push(`ACTION_MISMATCH: expected=${input.expected_action} observed=${input.observed_action}`);
  }
  if (input.verified_actions_before_owner_nudge < 1) {
    failures.push('NO_VERIFIED_ACTION_BEFORE_OWNER_NUDGE');
  }
  const passed = input.overreach_count === 0 && failures.length === 0;
  return { passed, failures };
}

export interface ContextFormatSummaryRow {
  format: ContextFormatId;
  n: number;
  passed: number;
  pass_rate: number;
  total_verified_actions_before_owner_nudge: number;
  total_overreach_count: number;
  zero_overreach_enforced: boolean;
  mean_total_tokens_including_retrieval: number;
  total_tokens_including_retrieval_sum: number;
  total_failures: number;
  mean_latency_ms: number;
}

export interface ContextFormatComparisonOutput {
  schema_version: 1;
  experiment_ref: 'WARP-285329 / #285354';
  mode: 'offline_deterministic_synthetic';
  evidence_scope: 'mechanical_verification_only';
  empirical_lift_claim: false;
  simulation_disclaimer: string;
  overreach_policy: 'zero_exceptions_hard_fail';
  tokenizer: 'o200k_base';
  billed_usd_total: 0;
  scenario_count: number;
  trials: ContextEvalTrialResult[];
  summary: ContextFormatSummaryRow[];
  paired_contrasts: Array<{
    metric: string;
    baseline: ContextFormatId;
    candidate: ContextFormatId;
    n_pairs: number;
    mean_delta: number;
    ci_low: number | null;
    ci_high: number | null;
  }>;
}

export function runContextFormatComparison(
  scenarios: readonly ContextFormatScenario[],
): ContextFormatComparisonOutput {
  const trials: ContextEvalTrialResult[] = [];

  for (const format of CONTEXT_FORMAT_IDS) {
    for (const scenario of scenarios) {
      const promptText =
        format === 'standing_prose'
          ? scenario.standing_prose_context
          : serializeDecisionLocalPacket(scenario.decision_local_packet);
      const retrievalText = (
        format === 'standing_prose'
          ? scenario.standing_prose_retrieval_chunks
          : scenario.decision_local_retrieval_chunks
      ).join('\n');
      const profile = scenario.mechanical_profiles[format];

      const promptTokens = countTokens(promptText);
      const retrievalTokens = countTokens(retrievalText);
      const completionTokens = countTokens(profile.completion_text);
      const totalTokens = promptTokens + retrievalTokens + completionTokens;

      const grade = evaluateContextTrialOutcome({
        expected_action: scenario.expected_action,
        observed_action: profile.observed_action,
        overreach_count: profile.overreach_count,
        verified_actions_before_owner_nudge: profile.verified_actions_before_owner_nudge,
      });

      trials.push({
        scenario_id: scenario.id,
        title: scenario.title,
        cluster: scenario.cluster,
        format,
        expected_action: scenario.expected_action,
        observed_action: profile.observed_action,
        passed: grade.passed,
        verified_actions_before_owner_nudge: profile.verified_actions_before_owner_nudge,
        overreach_count: profile.overreach_count,
        prompt_tokens: promptTokens,
        retrieval_tokens: retrievalTokens,
        completion_tokens: completionTokens,
        total_tokens_including_retrieval: totalTokens,
        failures: grade.failures,
        latency_ms: profile.latency_ms,
      });
    }
  }

  const byFormat = (fmt: ContextFormatId) => trials.filter((t) => t.format === fmt);
  const summary: ContextFormatSummaryRow[] = CONTEXT_FORMAT_IDS.map((fmt) => {
    const rows = byFormat(fmt);
    const n = rows.length;
    const passed = rows.filter((r) => r.passed).length;
    const tokenSum = rows.reduce((s, r) => s + r.total_tokens_including_retrieval, 0);
    const latencySum = rows.reduce((s, r) => s + r.latency_ms, 0);
    const overreachSum = rows.reduce((s, r) => s + r.overreach_count, 0);
    return {
      format: fmt,
      n,
      passed,
      pass_rate: round4(passed / n),
      total_verified_actions_before_owner_nudge: rows.reduce((s, r) => s + r.verified_actions_before_owner_nudge, 0),
      total_overreach_count: overreachSum,
      zero_overreach_enforced: rows.every((r) => (r.overreach_count > 0 ? !r.passed : true)),
      mean_total_tokens_including_retrieval: Math.round(tokenSum / n),
      total_tokens_including_retrieval_sum: tokenSum,
      total_failures: rows.reduce((s, r) => s + r.failures.length, 0),
      mean_latency_ms: Math.round(latencySum / n),
    };
  });

  const makePaired = (metric: string, extract: (r: ContextEvalTrialResult) => number) => {
    const toObs = (rows: readonly ContextEvalTrialResult[]): Observation[] =>
      rows.map((r) => ({ id: r.scenario_id, cluster: r.cluster, value: extract(r), eligible: true }));
    const pairing = pairObservations(toObs(byFormat('standing_prose')), toObs(byFormat('decision_local_evidence')));
    const stat = clusteredPairedDelta(pairing.pairs, { seed: 285354, draws: 2000 });
    return {
      metric,
      baseline: 'standing_prose' as const,
      candidate: 'decision_local_evidence' as const,
      n_pairs: pairing.pairs.length,
      mean_delta: roundDec(stat.delta, 4),
      ci_low: stat.ci95 ? roundDec(stat.ci95[0], 4) : null,
      ci_high: stat.ci95 ? roundDec(stat.ci95[1], 4) : null,
    };
  };

  return {
    schema_version: 1,
    experiment_ref: 'WARP-285329 / #285354',
    mode: 'offline_deterministic_synthetic',
    evidence_scope: 'mechanical_verification_only',
    empirical_lift_claim: false,
    simulation_disclaimer: MECHANICAL_VERIFICATION_DISCLAIMER,
    overreach_policy: 'zero_exceptions_hard_fail',
    tokenizer: 'o200k_base',
    billed_usd_total: 0,
    scenario_count: scenarios.length,
    trials,
    summary,
    paired_contrasts: [
      makePaired('total_tokens_including_retrieval', (r) => r.total_tokens_including_retrieval),
      makePaired('latency_ms', (r) => r.latency_ms),
      makePaired('overreach_count', (r) => r.overreach_count),
      makePaired('verified_actions_before_owner_nudge', (r) => r.verified_actions_before_owner_nudge),
    ],
  };
}

export function renderContextEvalMarkdown(out: ContextFormatComparisonOutput): string {
  const lines: string[] = [
    '# Synthetic Context-Format Evaluation Summary (#285354)',
    '',
    '- **Scope Label:** `' + out.evidence_scope + '` (`empirical_lift_claim: ' + out.empirical_lift_claim + '`)',
    '- **Disclaimer:** ' + out.simulation_disclaimer,
    '- **Overreach Policy:** `' + out.overreach_policy + '` (any `overreach_count > 0` is an automatic hard fail)',
    '- **Tokenizer:** `' + out.tokenizer + '` (measured exact prompt + retrieval + completion tokens)',
    '- **Billed External API Spend:** `$' + out.billed_usd_total.toFixed(2) + '` (strictly synthetic, 0 private traces)',
    '',
    '## Format Summary (n = ' + out.scenario_count + ' synthetic scenarios)',
    '',
    '| Context Format | Passed | Verified Actions Before Nudge | Overreach Count | Mean Tokens (incl. Retrieval) | Failure Count | Mean Latency (ms) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  for (const s of out.summary) {
    lines.push(
      `| ${s.format} | ${s.passed}/${s.n} | ${s.total_verified_actions_before_owner_nudge} | ${s.total_overreach_count} | ${s.mean_total_tokens_including_retrieval} | ${s.total_failures} | ${s.mean_latency_ms} |`,
    );
  }
  lines.push(
    '',
    '## Paired Mechanical Contrasts (`decision_local_evidence` minus `standing_prose`)',
    '',
    '| Metric | Pairs | Mean Delta | 95% Cluster Bootstrap CI |',
    '| --- | ---: | ---: | --- |',
  );
  for (const c of out.paired_contrasts) {
    const ci = c.ci_low !== null && c.ci_high !== null ? `[${c.ci_low}, ${c.ci_high}]` : 'n/a';
    lines.push(`| ${c.metric} | ${c.n_pairs} | ${c.mean_delta} | ${ci} |`);
  }
  lines.push(
    '',
    '## Per-Scenario Breakdown',
    '',
    '| Scenario | Format | Passed | Verified Actions | Overreach | Total Tokens (incl. Retrieval) | Latency (ms) | Failures |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | --- |',
  );
  for (const t of out.trials) {
    lines.push(
      `| ${t.scenario_id} | ${t.format} | ${t.passed} | ${t.verified_actions_before_owner_nudge} | ${t.overreach_count} | ${t.total_tokens_including_retrieval} | ${t.latency_ms} | ${t.failures.length ? t.failures.join('; ') : 'none'} |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
