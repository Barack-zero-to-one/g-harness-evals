#!/usr/bin/env bun
/**
 * Offline CLI for the 2x2 harness economics grader, manifest validator,
 * adapter capability audit, and adversarial self-test suite (v1.2).
 *
 * Strictly $0.00 external spend while PAID_RUNS_HELD === true; installs
 * runtime globalThis.fetch hard-throw guard at startup.
 *
 * Usage:
 *   bun scripts/evals/harness-2x2-economics/cli.ts selftest [--out-dir <dir>]
 *   bun scripts/evals/harness-2x2-economics/cli.ts validate-manifest --manifest <file> [--live-preflight]
 *   bun scripts/evals/harness-2x2-economics/cli.ts grade --manifest <file> --plan <file> --trials <file> [--out <file>]
 *   bun scripts/evals/harness-2x2-economics/cli.ts adapters
 *   bun scripts/evals/harness-2x2-economics/cli.ts dispatch --live --model <id>
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { RunnerError } from '../../../runner/errors.ts';
import { evaluateFactorialRun } from './aggregator.ts';
import { assertLiveDispatchAllowed, installOfflineFetchGuard } from './budget-enforcer.ts';
import { runOfflineSelftest } from './fixtures.ts';
import { validateGymCaseManifest } from './schema-validator.ts';
import {
  ADAPTER_CAPABILITY_MATRIX,
  FRONTIER_MODEL_SPECS,
  PAID_RUNS_HELD,
  type FactorialPlan,
  type GymCaseManifest,
  type RawTrialArtifact,
} from './types.ts';

function flagValue(argv: string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === name) {
      return argv[i + 1];
    }
    if (arg.startsWith(`${name}=`)) {
      return arg.slice(name.length + 1);
    }
  }
  return undefined;
}

function hasBoolFlag(argv: string[], name: string): boolean {
  for (const arg of argv) {
    if (arg === name) return true;
    if (arg.startsWith(`${name}=`)) {
      const val = arg.slice(name.length + 1).trim().toLowerCase();
      return val !== 'false' && val !== '0' && val !== 'no';
    }
  }
  return false;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function readTrialsFile(path: string): RawTrialArtifact[] {
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    return JSON.parse(raw) as RawTrialArtifact[];
  }
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RawTrialArtifact);
}

function printUsage(): void {
  console.error(
    [
      'Usage: bun scripts/evals/harness-2x2-economics/cli.ts <command> [options]',
      '',
      'Commands:',
      '  selftest [--out-dir <dir>]                                      Run $0 gold 2x2 + determinism + NC-1..NC-11',
      '  validate-manifest --manifest <file> [--live-preflight]          Validate Gym case manifest (v1.2 schema; --live-preflight requires measured baselines <0.75)',
      '  grade --manifest <file> --plan <file> --trials <file> [--out <file>]  Grade trials & compute defect-only ITT CPS',
      '  adapters                                                        Print verified repo adapter capability matrix',
      '  dispatch [--live] [--model <id>] [--provider <name>]            Guarded live dispatch (refused while HELD)',
    ].join('\n'),
  );
}

if (import.meta.main) {
  if (PAID_RUNS_HELD) {
    installOfflineFetchGuard();
  }

  const args = process.argv.slice(2);
  const cmd = args[0];

  try {
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      printUsage();
      process.exit(0);
    }

    if (cmd === 'selftest') {
      const outDir = flagValue(args, '--out-dir');
      const summary = runOfflineSelftest(outDir);
      process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
      process.exit(summary.all_passed ? 0 : 1);
    }

    if (cmd === 'validate-manifest') {
      const manifestPath = flagValue(args, '--manifest');
      if (!manifestPath) {
        console.error('Missing --manifest <file>');
        process.exit(2);
      }
      const livePreflight = hasBoolFlag(args, '--live-preflight');
      const manifest = readJson<unknown>(manifestPath);
      const res = validateGymCaseManifest(manifest, { requireMeasuredBaseline: livePreflight });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      process.exit(res.ok ? 0 : 1);
    }

    if (cmd === 'grade') {
      const manifestPath = flagValue(args, '--manifest');
      const planPath = flagValue(args, '--plan');
      const trialsPath = flagValue(args, '--trials');
      const outPath = flagValue(args, '--out');
      if (!manifestPath || !planPath || !trialsPath) {
        console.error('Missing required --manifest, --plan, or --trials argument.');
        process.exit(2);
      }
      const manifest = readJson<GymCaseManifest>(manifestPath);
      const plan = readJson<FactorialPlan>(planPath);
      const trials = readTrialsFile(trialsPath);
      const report = evaluateFactorialRun(manifest, plan, trials);
      const rendered = JSON.stringify(report, null, 2) + '\n';
      if (outPath) {
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, rendered, 'utf8');
      } else {
        process.stdout.write(rendered);
      }
      process.exit(report.body.gates.overall_valid ? 0 : 1);
    }

    if (cmd === 'adapters') {
      process.stdout.write(
        JSON.stringify(
          {
            paid_runs_held: PAID_RUNS_HELD,
            matched_frontier_models: FRONTIER_MODEL_SPECS,
            adapters: ADAPTER_CAPABILITY_MATRIX,
          },
          null,
          2,
        ) + '\n',
      );
      process.exit(0);
    }

    if (cmd === 'dispatch') {
      const isLive = hasBoolFlag(args, '--live');
      const modelId = flagValue(args, '--model');
      const provider = flagValue(args, '--provider');
      assertLiveDispatchAllowed({
        mode: isLive ? 'live' : 'offline',
        model_id: modelId,
        provider,
        allow_live: isLive,
      });
      process.stdout.write(JSON.stringify({ mode: 'offline', paid_runs_held: PAID_RUNS_HELD, dispatched: false }) + '\n');
      process.exit(0);
    }

    console.error(`Unknown command: ${cmd}`);
    printUsage();
    process.exit(2);
  } catch (err) {
    if (err instanceof RunnerError) {
      console.error(`${err.code}: ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
}
