#!/usr/bin/env bun
/**
 * 1-command "Test Your Own Harness" Quick-Eval CLI.
 *
 * Usage:
 *   bun run quick-eval --list [--suite quick|coding|memory|context|review] [--json]
 *   bun run quick-eval --adapter <builtin-or-cmd> [--suite quick|coding|memory|context|review] \
 *     --cap <usd> [--model <provider:model>] [--dry-run] [--mock] [--out <dir>] \
 *     [--max-output-tokens <n>] [--timeout-ms <ms>] [--json]
 *
 * Exit codes:
 *   0    completed cleanly with verified ledger reconciliation (or --list / --help / passing --dry-run)
 *   1    preflight failed, runtime error, or ledger reconciliation/integrity failure
 *   2    invalid CLI flags, output directory conflict, or fail-closed refusal (missing/non-positive --cap, unknown flag, unpriced/unsupported model)
 *   3    halted cleanly by hard --cap enforcement (HTTP 402 from metering proxy or cap overshoot; scorecard written)
 *   130  interrupted by SIGINT (active adapter process group terminated; partial scorecard reconciled)
 *   143  interrupted by SIGTERM (active adapter process group terminated; partial scorecard reconciled)
 */

import { randomBytes } from 'node:crypto';
import { auditReasoningLimits, resolveReasoningMaxOutputTokens, resolveReasoningTimeoutSec } from '../../runner/infra.ts';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  checkAdapterCommand,
  gradeTask,
  killActiveAdapterGroups,
  prepareTaskWorkspace,
  runAdapterOnTask,
} from './adapter.ts';
import {
  QuickEvalSuiteSchema,
  REPO_ROOT,
  estimateSuiteCost,
  formatPackTable,
  selectSuiteTasks,
  verifyPackOnDisk,
  type QuickEvalSuite,
} from './pack.ts';
import { formatPreflightSummary, runPreflight } from './preflight.ts';
import { pickSolutionRunner } from './solution-check.ts';
import {
  DEFAULT_LIVE_MAX_OUTPUT_TOKENS,
  DEFAULT_MOCK_MAX_OUTPUT_TOKENS,
  DEFAULT_QUICK_EVAL_MODEL,
  startQuickEvalProxy,
  validateCanonicalModel,
} from './proxy-harness.ts';
import {
  buildScorecard,
  buildTaskOutcome,
  renderTerminalSummary,
  writeScorecardArtifacts,
  type TaskOutcomeRecord,
} from './scorecard.ts';

export const CLI_USAGE = `Usage:
  bun run quick-eval --list [--suite quick|coding|memory|context|review] [--json]
  bun run quick-eval --adapter <builtin-or-cmd> --cap <usd> [options]

Options:
  --list                     Print the 10-task Public Harness Sanity Pack, pinned baselines, and cost estimate.
  --adapter <builtin-or-cmd> Built-in adapter (mock, mock-overspend with --mock) or custom harness command/script.
  --suite <name>             Task subset: quick (all 10, default), coding (4), memory (2), context (2), review (2).
  --cap <usd>                Hard USD spend cap enforced by the local metering proxy + SQLite ledger (required).
  --model <provider:model>   Canonical model id: anthropic:*, openai:*, google:*, xai:*, or openrouter:* (default: ${DEFAULT_QUICK_EVAL_MODEL}).
  --dry-run                  Run keyless preflight ($0): selftest, sandbox hygiene, pack, adapter, and cost projection.
  --mock                     Run full local simulation through the real HTTP metering proxy + SQLite ledger ($0).
  --out <dir>                Output directory for scorecard.md, scorecard.json, proxy log, and ledger.
  --max-output-tokens <n>    Per-request output token ceiling enforced by the proxy (default: ${DEFAULT_LIVE_MAX_OUTPUT_TOKENS} live, ${DEFAULT_MOCK_MAX_OUTPUT_TOKENS} with --mock).
  --timeout-ms <ms>          Per-task adapter timeout in milliseconds (default: 120000; 420000 for Gemini 4 Neon, 300000 for Gemini 4 Carbon).
  --json                     Print machine-readable JSON to stdout.
  --help, -h                 Show this help text.

Examples:
  bun run quick-eval --list
  bun run quick-eval --adapter mock --dry-run --cap 5
  bun run quick-eval --adapter mock --mock --cap 5
  bun run quick-eval --adapter ./my-harness-adapter.sh --suite coding --cap 10`;

export interface ParsedCliArgs {
  mode: 'help' | 'list' | 'dry-run' | 'run';
  suite: QuickEvalSuite;
  adapter: string | null;
  capUsd: number | null;
  model: string;
  mock: boolean;
  outDir: string | null;
  maxOutputTokens: number;
  timeoutMs: number;
  json: boolean;
}

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

const VALUE_FLAGS = new Set([
  '--adapter',
  '--suite',
  '--cap',
  '--model',
  '--out',
  '--max-output-tokens',
  '--timeout-ms',
]);

const BOOL_FLAGS = new Set(['--list', '--dry-run', '--mock', '--json', '--help', '-h']);

export function parseQuickEvalArgs(argv: readonly string[]): ParsedCliArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === '--') {
      throw new CliUsageError('unexpected "--" separator; pass adapter arguments inside a quoted --adapter "..." string');
    }
    if (BOOL_FLAGS.has(token)) {
      flags.add(token);
      continue;
    }

    const eqIdx = token.indexOf('=');
    let flagName = token;
    let flagVal: string | undefined;
    if (eqIdx > 0 && VALUE_FLAGS.has(token.slice(0, eqIdx))) {
      flagName = token.slice(0, eqIdx);
      flagVal = token.slice(eqIdx + 1);
    } else if (VALUE_FLAGS.has(token)) {
      const next = argv[++i];
      if (next === undefined) {
        throw new CliUsageError(`${flagName} requires a value`);
      }
      // Guard against missing value swallowed by a subsequent known flag (allow negative numbers to be caught by numeric validation).
      if (BOOL_FLAGS.has(next) || VALUE_FLAGS.has(next)) {
        throw new CliUsageError(`${flagName} requires a value before ${next}`);
      }
      flagVal = next;
    } else if (token.startsWith('-')) {
      throw new CliUsageError(`unknown flag: ${token}`);
    } else {
      throw new CliUsageError(`unexpected positional argument: ${token}`);
    }

    if (values.has(flagName)) {
      throw new CliUsageError(`duplicate flag: ${flagName}`);
    }
    if (!flagVal || !flagVal.trim()) {
      throw new CliUsageError(`${flagName} requires a non-empty value`);
    }
    values.set(flagName, flagVal.trim());
  }

  if (flags.has('--help') || flags.has('-h')) {
    return {
      mode: 'help',
      suite: 'quick',
      adapter: null,
      capUsd: null,
      model: DEFAULT_QUICK_EVAL_MODEL,
      mock: false,
      outDir: null,
      maxOutputTokens: DEFAULT_LIVE_MAX_OUTPUT_TOKENS,
      timeoutMs: 120_000,
      json: flags.has('--json'),
    };
  }

  const rawSuite = values.get('--suite') ?? 'quick';
  const parsedSuite = QuickEvalSuiteSchema.safeParse(rawSuite);
  if (!parsedSuite.success) {
    throw new CliUsageError(`invalid --suite "${rawSuite}"; expected one of: quick, coding, memory, context, review`);
  }
  const suite = parsedSuite.data;

  const isList = flags.has('--list');
  const isDryRun = flags.has('--dry-run');
  const isMock = flags.has('--mock');
  const isJson = flags.has('--json');

  if (isList) {
    if (isDryRun || isMock || values.has('--adapter')) {
      throw new CliUsageError('--list cannot be combined with --dry-run, --mock, or --adapter');
    }
    return {
      mode: 'list',
      suite,
      adapter: null,
      capUsd: null,
      model: DEFAULT_QUICK_EVAL_MODEL,
      mock: false,
      outDir: null,
      maxOutputTokens: DEFAULT_LIVE_MAX_OUTPUT_TOKENS,
      timeoutMs: 120_000,
      json: isJson,
    };
  }

  const adapter = values.get('--adapter') ?? null;
  if (!adapter) {
    throw new CliUsageError('missing required --adapter <builtin-or-cmd> (use --list to inspect tasks or --adapter mock --mock --cap 5)');
  }

  const rawCap = values.get('--cap');
  if (rawCap === undefined) {
    throw new CliUsageError('missing required --cap <usd>: quick-eval refuses uncapped runs by default (fail-closed spend safety)');
  }
  const capUsd = Number(rawCap);
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    throw new CliUsageError(`invalid --cap "${rawCap}": must be a positive USD number (for example --cap 5)`);
  }

  const model = values.get('--model') ?? DEFAULT_QUICK_EVAL_MODEL;
  const modelCheck = validateCanonicalModel(model);
  if (!modelCheck.ok) {
    throw new CliUsageError(modelCheck.error!);
  }

  let maxOutputTokens = isMock ? DEFAULT_MOCK_MAX_OUTPUT_TOKENS : resolveReasoningMaxOutputTokens(model, DEFAULT_LIVE_MAX_OUTPUT_TOKENS);
  const rawMaxOut = values.get('--max-output-tokens');
  if (rawMaxOut !== undefined) {
    const parsedMax = Number(rawMaxOut);
    if (!Number.isInteger(parsedMax) || parsedMax <= 0 || parsedMax > 128_000) {
      throw new CliUsageError(`invalid --max-output-tokens "${rawMaxOut}": must be an integer between 1 and 128000`);
    }
    maxOutputTokens = parsedMax;
  }

  let timeoutMs = resolveReasoningTimeoutSec(model, 120) * 1000;
  const rawTimeout = values.get('--timeout-ms');
  if (rawTimeout !== undefined) {
    const parsedTimeout = Number(rawTimeout);
    if (!Number.isInteger(parsedTimeout) || parsedTimeout < 1000) {
      throw new CliUsageError(`invalid --timeout-ms "${rawTimeout}": must be an integer >= 1000`);
    }
    timeoutMs = parsedTimeout;
  }

  return {
    mode: isDryRun ? 'dry-run' : 'run',
    suite,
    adapter,
    capUsd,
    model,
    mock: isMock,
    outDir: values.get('--out') ?? null,
    maxOutputTokens,
    timeoutMs,
    json: isJson,
  };
}

function makeRunId(mode: 'mock' | 'live'): string {
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const rand = randomBytes(3).toString('hex');
  return `qe-${mode}-${stamp}-${rand}`;
}

export async function runQuickEvalCli(
  argv: readonly string[],
  io: {
    stdout?: (text: string) => void;
    stderr?: (text: string) => void;
    repoRoot?: string;
    hostEnv?: Record<string, string | undefined>;
  } = {},
): Promise<number> {
  const writeOut = io.stdout ?? ((t: string) => process.stdout.write(`${t}\n`));
  const writeErr = io.stderr ?? ((t: string) => process.stderr.write(`${t}\n`));
  const repoRoot = io.repoRoot ?? REPO_ROOT;

  let args: ParsedCliArgs;
  try {
    args = parseQuickEvalArgs(argv);
  } catch (e) {
    if (e instanceof CliUsageError) {
      writeErr(`quick-eval error: ${e.message}\n\n${CLI_USAGE}`);
      return 2;
    }
    throw e;
  }

  if (args.mode === 'help') {
    writeOut(CLI_USAGE);
    return 0;
  }

  const tasks = selectSuiteTasks(args.suite);

  if (!args.mock && (args.mode === 'run' || args.mode === 'dry-run')) {
    const limitAudit = auditReasoningLimits(args.model, {
      timeoutSec: args.timeoutMs / 1000,
      maxOutputTokens: args.maxOutputTokens,
    });
    if (!limitAudit.ok) {
      writeErr(`quick-eval warning: ${limitAudit.warnings.join('; ')}`);
    }
  }

  if (args.mode === 'list') {
    const estimate = estimateSuiteCost(tasks);
    if (args.json) {
      writeOut(
        JSON.stringify(
          {
            suite: args.suite,
            taskCount: tasks.length,
            estimate,
            tasks,
          },
          null,
          2,
        ),
      );
    } else {
      writeOut(formatPackTable(tasks, args.suite));
    }
    return 0;
  }

  if (args.mode === 'dry-run') {
    const report = await runPreflight({
      suite: args.suite,
      tasks,
      adapter: args.adapter!,
      model: args.model,
      capUsd: args.capUsd!,
      mock: args.mock,
      allowBuiltinAdapter: true,
      repoRoot,
    });
    if (args.json) {
      writeOut(JSON.stringify(report, null, 2));
    } else {
      writeOut(formatPreflightSummary(report));
    }
    return report.ok ? 0 : 1;
  }

  // Live or --mock execution mode: validate pack and adapter before opening proxy/ledger.
  const packCheck = verifyPackOnDisk(repoRoot, tasks);
  if (!packCheck.ok) {
    writeErr(`quick-eval error: sanity pack verification failed:\n${packCheck.errors.join('\n')}`);
    return 1;
  }

  const adapterCheck = checkAdapterCommand(args.adapter!, args.mock);
  if (!adapterCheck.ok) {
    writeErr(`quick-eval error: ${adapterCheck.error}`);
    return 2;
  }

  const mode = args.mock ? 'mock' : 'live';
  const runId = makeRunId(mode);
  let outDir: string;
  if (args.outDir) {
    outDir = resolve(args.outDir);
    if (existsSync(outDir) && readdirSync(outDir).length > 0) {
      writeErr(`quick-eval error: output directory is not empty (${outDir}); pass a fresh --out path`);
      return 2;
    }
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
  } else {
    // Private 0700 per-run temp directory avoids shared-/tmp collisions and cross-user reads.
    outDir = mkdtempSync(join(tmpdir(), 'g-harness-evals-quick-eval-'));
  }
  const logsDir = join(outDir, 'logs');
  mkdirSync(logsDir, { recursive: true, mode: 0o700 });

  let proxy;
  try {
    proxy = startQuickEvalProxy({
      outDir,
      runId,
      capUsd: args.capUsd!,
      model: args.model,
      mock: args.mock,
      maxOutputTokens: args.maxOutputTokens,
      hostEnv: io.hostEnv,
    });
  } catch (e) {
    writeErr(`quick-eval error: ${(e as Error).message}`);
    return 2;
  }

  const runner = tasks.some((t) => t.gradingMode !== 'review_location') ? pickSolutionRunner(outDir, writeErr) : 'local';
  const outcomes: TaskOutcomeRecord[] = [];
  let capStopped = false;
  let capStopTaskId: string | null = null;
  let interruptedSignal: 'SIGINT' | 'SIGTERM' | null = null;
  let reconciliation: ReturnType<typeof proxy.stopAndReconcile> | null = null;

  const onSignal = (sig: 'SIGINT' | 'SIGTERM') => {
    interruptedSignal = sig;
    killActiveAdapterGroups('SIGKILL');
  };
  const onSigInt = () => onSignal('SIGINT');
  const onSigTerm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  try {
    for (const task of tasks) {
      if (interruptedSignal) break;
      const staged = prepareTaskWorkspace(task, outDir, repoRoot);
      const binding = await proxy.bindTask(task.slug);
      let execResult = null;
      let meter;
      try {
        if (interruptedSignal) {
          break;
        }
        execResult = await runAdapterOnTask({
          adapter: args.adapter!,
          task,
          staged,
          binding,
          model: args.model,
          capUsd: args.capUsd!,
          timeoutMs: args.timeoutMs,
          maxOutputTokens: args.maxOutputTokens,
        });
      } finally {
        meter = await proxy.finalizeTask(binding.slot, binding.key);
      }

      if (interruptedSignal) {
        if (execResult) {
          outcomes.push(
            buildTaskOutcome(
              task,
              { passed: false, termination: 'interrupted', reason: `interrupted by ${interruptedSignal}` },
              meter,
              execResult.wallMs,
            ),
          );
        }
        break;
      }

      const logContent = [
        `task: ${task.id}`,
        `exit_code: ${execResult.exitCode}`,
        `timed_out: ${execResult.timedOut}`,
        `wall_ms: ${execResult.wallMs}`,
        '--- stdout ---',
        execResult.stdout,
        '--- stderr ---',
        execResult.stderr,
      ].join('\n');
      writeFileSync(join(logsDir, `${task.slug}.log`), logContent + '\n');

      const grade = gradeTask(task, staged, execResult, meter, runner);
      outcomes.push(buildTaskOutcome(task, grade, meter, execResult.wallMs));

      if (grade.termination === 'cap_exceeded') {
        capStopped = true;
        capStopTaskId = task.id;
        break;
      }
    }
  } finally {
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    killActiveAdapterGroups('SIGKILL');
    reconciliation = proxy.stopAndReconcile();
    const scorecard = buildScorecard({
      runId,
      mode,
      suite: args.suite,
      adapter: args.adapter!,
      model: args.model,
      capUsd: args.capUsd!,
      suiteTasks: tasks,
      outcomes,
      reconciliation,
      capStopped,
      capStopTaskId,
      interrupted: interruptedSignal !== null,
    });
    const { mdPath, jsonPath } = writeScorecardArtifacts(outDir, scorecard);
    if (args.json) {
      writeOut(JSON.stringify({ ...scorecard, artifacts: { mdPath, jsonPath } }, null, 2));
    } else {
      writeOut(renderTerminalSummary(scorecard, mdPath, jsonPath));
    }
  }

  if (interruptedSignal) {
    return interruptedSignal === 'SIGINT' ? 130 : 143;
  }
  if (
    !reconciliation.ledgerVerified ||
    reconciliation.reconcileDeltaUsd > 1e-6 ||
    reconciliation.undrainedRequests > 0 ||
    reconciliation.meteringErrors > 0
  ) {
    writeErr(
      `quick-eval error: ledger reconciliation failed (verified=${reconciliation.ledgerVerified}, delta=$${reconciliation.reconcileDeltaUsd.toFixed(6)}, undrained=${reconciliation.undrainedRequests}, metering_errors=${reconciliation.meteringErrors})`,
    );
    return 1;
  }
  if (capStopped || !reconciliation.withinCap) {
    return 3;
  }
  return 0;
}

if (import.meta.main) {
  runQuickEvalCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`quick-eval fatal error: ${(err as Error).message}\n`);
      process.exit(1);
    });
}
