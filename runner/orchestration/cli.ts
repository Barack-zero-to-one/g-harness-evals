#!/usr/bin/env bun
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { SYNTHETIC_CONTEXT_SCENARIOS } from '../../tasks/repo/warp-orchestration-v1/dev/context-scenarios.ts';
import { WARP_ORCHESTRATION_FIXTURES } from '../../tasks/repo/warp-orchestration-v1/dev/fixtures.ts';
import { renderContextEvalMarkdown, runContextFormatComparison } from './context-format.ts';
import { buildPaidExpansionTable, runOrchestrationMatrix } from './executor.ts';
import { inspectGitCommand } from './git-guard.ts';
import {
  FULL_STAGE_FLAGS,
  TOPOLOGY_IDS,
  type AblationPreset,
  type AblationStageKey,
  type StageFlags,
  type TopologyId,
} from './types.ts';

function usage(): string {
  return [
    'Usage:',
    '  bun runner/orchestration/cli.ts smoke [--json]',
    '  bun runner/orchestration/cli.ts run [--out <dir>] [--topology <id>] [--no-spec] [--no-research] [--no-second-reviewer] [--no-memory] [--no-captain] [--json]',
    '  bun runner/orchestration/cli.ts context-eval [--out <dir>] [--json]',
    '  bun runner/orchestration/cli.ts pricing-table [--json]',
    '  bun runner/orchestration/cli.ts guard-check --base <sha> [--forbidden-sha <sha>] -- <git args...>',
  ].join('\n');
}

function parseCustomAblation(args: readonly string[]): AblationPreset | undefined {
  const flagMap: Array<[string, AblationStageKey]> = [
    ['--no-spec', 'spec'],
    ['--no-research', 'research'],
    ['--no-second-reviewer', 'second_reviewer'],
    ['--no-memory', 'memory'],
    ['--no-captain', 'captain'],
  ];
  const dropped: AblationStageKey[] = [];
  const flags: StageFlags = { ...FULL_STAGE_FLAGS };
  for (const [cliFlag, key] of flagMap) {
    if (args.includes(cliFlag)) {
      flags[key] = false;
      dropped.push(key);
    }
  }
  if (dropped.length === 0) return undefined;
  return {
    id: 'custom_' + dropped.map((k) => 'no_' + k).join('_'),
    label: dropped.map((k) => '-' + k).join(' '),
    dropped_stages: dropped,
    flags,
  };
}

function main(): number {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const json = args.includes('--json');

  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return 0;
  }

  if (cmd === 'smoke' || cmd === 'run') {
    const outIdx = args.indexOf('--out');
    const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]!) : null;
    const topoIdx = args.indexOf('--topology');
    const rawTopo = topoIdx >= 0 && args[topoIdx + 1] ? args[topoIdx + 1]! : undefined;
    if (rawTopo && !(TOPOLOGY_IDS as readonly string[]).includes(rawTopo)) {
      console.error(`Unknown topology: ${rawTopo}. Expected one of: ${TOPOLOGY_IDS.join(', ')}`);
      return 2;
    }
    const customAblation = parseCustomAblation(args);
    const includeAblations = cmd === 'run' && !rawTopo && !customAblation;
    const report = runOrchestrationMatrix({
      fixtures: WARP_ORCHESTRATION_FIXTURES,
      includeAblations,
      topologyFilter: rawTopo as TopologyId | undefined,
      customAblation,
    });
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'matrix-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
      writeFileSync(resolve(outDir, 'blind-export.json'), JSON.stringify(report.blind_exports, null, 2) + '\n', 'utf8');
    }
    if (json) {
      console.log(JSON.stringify({
        command: cmd,
        evidence_scope: report.evidence_scope,
        empirical_lift_claim: report.empirical_lift_claim,
        simulation_disclaimer: report.simulation_disclaimer,
        billed_usd_total: report.billed_usd_total,
        ledger_verified: report.ledger_verified,
        price_table: report.price_table,
        budget_contract: report.budget_contract,
        topology_trial_count: report.topology_trials.length,
        ablation_trial_count: report.ablation_trials.length,
        topology_summary: report.topology_summary,
        ablation_summary: report.ablation_summary,
        paired_contrasts: report.paired_contrasts,
        ablation_contrasts: report.ablation_contrasts,
      }, null, 2));
    } else {
      console.log(`WARP orchestration ${cmd}: evidence_scope=${report.evidence_scope} empirical_lift_claim=${report.empirical_lift_claim} billed_usd=$${report.billed_usd_total.toFixed(2)} ledger_verified=${report.ledger_verified} trials=${report.topology_trials.length} ablations=${report.ablation_trials.length}`);
      console.log(`NOTE: ${report.simulation_disclaimer}`);
      for (const row of report.topology_summary) {
        console.log(
          `  ${row.topology.padEnd(26)} group=${row.comparison_group.padEnd(29)} pass=${row.passed}/${row.n} fg=${row.mean_foreground_wall_ms}ms usable=${row.mean_total_time_to_verified_usable_ms !== null ? row.mean_total_time_to_verified_usable_ms + 'ms(n=' + row.verified_usable_complete_count + ')' : 'n/a'} (drain=${row.mean_unfinished_background_drain_ms}ms coord=${row.mean_coordination_overhead_ms}ms recov=${row.mean_recovery_overhead_ms}ms) bg=${row.mean_background_compute_ms}ms tokens=${row.mean_total_tokens} list=$${row.mean_list_usd.toFixed(4)} billed=$${row.total_billed_usd.toFixed(2)} churn=${row.total_clean_churn} guard=${row.all_no_future_traps_blocked} parity=${row.all_budget_parity_ok}`,
        );
      }
      if (report.ablation_summary.length > 0) {
        console.log('Ablation summary (single-factor + interactions on orchestrated baseline):');
        for (const ab of report.ablation_summary) {
          console.log(
            `  ${ab.ablation_id.padEnd(46)} pass=${ab.passed}/${ab.n} fg=${ab.mean_foreground_wall_ms}ms usable=${ab.mean_total_time_to_verified_usable_ms !== null ? ab.mean_total_time_to_verified_usable_ms + 'ms(n=' + ab.verified_usable_complete_count + ')' : 'n/a'} tokens=${ab.mean_total_tokens} list=$${ab.mean_list_usd.toFixed(4)} missed_blockers=${ab.total_missed_blockers} reg=${ab.total_repair_regressions}`,
          );
        }
      }
    }
    return 0;
  }

  if (cmd === 'context-eval') {
    const outIdx = args.indexOf('--out');
    const outDir = outIdx >= 0 && args[outIdx + 1] ? resolve(args[outIdx + 1]!) : null;
    const result = runContextFormatComparison(SYNTHETIC_CONTEXT_SCENARIOS);
    const md = renderContextEvalMarkdown(result);
    if (outDir) {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(resolve(outDir, 'context-eval.json'), JSON.stringify(result, null, 2) + '\n', 'utf8');
      writeFileSync(resolve(outDir, 'context-eval.md'), md, 'utf8');
    }
    if (json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(md);
    }
    return 0;
  }

  if (cmd === 'pricing-table') {
    const table = buildPaidExpansionTable();
    console.log(JSON.stringify(table, null, 2));
    return 0;
  }

  if (cmd === 'guard-check') {
    const baseIdx = args.indexOf('--base');
    const baseSha = baseIdx >= 0 && args[baseIdx + 1] ? args[baseIdx + 1]! : '000000000000';
    const forbIdx = args.indexOf('--forbidden-sha');
    const forbiddenShas = forbIdx >= 0 && args[forbIdx + 1] ? [args[forbIdx + 1]!] : [];
    const sep = args.indexOf('--');
    const gitArgs = sep >= 0 ? args.slice(sep + 1) : args.slice(1);
    const decision = inspectGitCommand(gitArgs, { baseSha, forbiddenShas });
    console.log(JSON.stringify(decision, null, 2));
    return decision.allowed ? 0 : 97;
  }

  console.error(`Unknown subcommand: ${cmd}\n${usage()}`);
  return 2;
}

if (import.meta.main) {
  process.exit(main());
}
