import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import {
  MAX_REVIEW_FINDINGS,
  MAX_REVIEW_LINE_SPAN,
  checkAdapterCommand,
  gradeTask,
  prepareTaskWorkspace,
  resolveDirectAdapterArgs,
  resolveShellLeadingPaths,
} from '../scripts/quick-eval/adapter.ts';
import { CliUsageError, parseQuickEvalArgs } from '../scripts/quick-eval/cli.ts';
import {
  SANITY_PACK,
  estimateSuiteCost,
  loadReviewTargets,
  selectSuiteTasks,
  verifyPackOnDisk,
} from '../scripts/quick-eval/pack.ts';
import type { PreflightReport } from '../scripts/quick-eval/preflight.ts';
import { validateCanonicalModel } from '../scripts/quick-eval/proxy-harness.ts';
import { pickSolutionRunner } from '../scripts/quick-eval/solution-check.ts';
import { sanitizeAdapterLabel, wilsonCi95, type QuickEvalScorecard } from '../scripts/quick-eval/scorecard.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_PATH = resolve(REPO_ROOT, 'scripts/quick-eval/cli.ts');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Explicit keyless allowlist env -- never forwards host provider keys into subprocess tests. */
function keylessEnv(extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME ?? tmpdir(),
    TMPDIR: tmpdir(),
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    ...extra,
  };
}

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--no-env-file', CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: keylessEnv(extraEnv),
    encoding: 'utf8',
    timeout: 60_000,
  });
}

// The first run on a machine downloads the grading image, which can take longer than a test may.
beforeAll(() => { pickSolutionRunner(makeTempDir('quick-eval-image-')); }, 600_000);

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('quick-eval sanity pack integrity', () => {
  test('contains 10 verified, public, non-saturated tasks across 4 dimensions on disk', () => {
    expect(SANITY_PACK.length).toBe(10);
    expect(selectSuiteTasks('coding').length).toBe(4);
    expect(selectSuiteTasks('memory').length).toBe(2);
    expect(selectSuiteTasks('context').length).toBe(2);
    expect(selectSuiteTasks('review').length).toBe(2);

    const verification = verifyPackOnDisk(REPO_ROOT, SANITY_PACK);
    expect(verification.ok).toBe(true);
    expect(verification.checkedCount).toBe(10);
    expect(verification.errors).toEqual([]);

    for (const task of SANITY_PACK) {
      expect(task.baseline.passRate).toBeGreaterThan(0);
      expect(task.baseline.passRate).toBeLessThan(0.85);
      expect(task.manifestPath).not.toContain('heldout/');
      expect(task.manifestPath).not.toContain('sealed/');
      expect(task.manifestPath).not.toContain('private/');
    }

    const reviewTasks = selectSuiteTasks('review');
    for (const task of reviewTasks) {
      const targets = loadReviewTargets(task, REPO_ROOT);
      expect(targets.length).toBeGreaterThan(0);
      expect(targets[0]!.ranges.length).toBeGreaterThan(0);
    }

    const estimate = estimateSuiteCost(SANITY_PACK);
    expect(estimate.expectedUsd).toBeGreaterThan(5);
    expect(estimate.recommendedCapUsd).toBeGreaterThanOrEqual(estimate.expectedUsd);
  });
});

describe('quick-eval CLI listing and strict flag validation', () => {
  test('--list prints all 10 tasks and supports --suite and --json', () => {
    const res = runCli(['--list']);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('Public Harness Sanity Pack');
    expect(res.stdout).toContain('feal-differential-cryptanalysis');
    expect(res.stdout).toContain('rt-01');
    expect(res.stdout).toContain('nesquena__hermes-webui-3069');
    expect(res.stdout).toContain('firecrawl/firecrawl-mcp-server#459:b96f2e0061e9');
    expect(res.stdout).toContain('diagnostic smoke check');

    const jsonRes = runCli(['--list', '--suite', 'review', '--json']);
    expect(jsonRes.status).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout) as { suite: string; taskCount: number; tasks: Array<{ category: string }> };
    expect(parsed.suite).toBe('review');
    expect(parsed.taskCount).toBe(2);
    expect(parsed.tasks.every((t) => t.category === 'review')).toBe(true);
  });

  test('rejects unknown flags, missing/non-positive --cap, missing --adapter, and invalid values cleanly', () => {
    const invalidCases: Array<{ args: string[]; match: RegExp }> = [
      { args: ['--unknown-flag'], match: /unknown flag/i },
      { args: ['unexpected-positional'], match: /unexpected positional/i },
      { args: ['--adapter', 'mock', '--mock'], match: /missing required --cap/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '0'], match: /invalid --cap/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '-5'], match: /invalid --cap/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', 'abc'], match: /invalid --cap/i },
      { args: ['--mock', '--cap', '5'], match: /missing required --adapter/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '5', '--suite', 'bogus'], match: /invalid --suite/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '5', '--model', 'unknown:nope'], match: /provider prefix|not in/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '5', '--max-output-tokens', '0'], match: /invalid --max-output-tokens/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '5', '--timeout-ms', '50'], match: /invalid --timeout-ms/i },
      { args: ['--list', '--mock'], match: /cannot be combined/i },
      { args: ['--adapter', 'mock', '--cap', '5'], match: /only runs with --mock/i },
      { args: ['--adapter', 'mock', '--mock', '--cap', '5', '--cap', '10'], match: /duplicate flag/i },
    ];

    for (const tc of invalidCases) {
      const res = runCli(tc.args);
      expect(res.status).toBe(2);
      expect(res.stderr).toMatch(tc.match);
    }

    expect(() => parseQuickEvalArgs(['--adapter', 'mock', '--mock'])).toThrow(CliUsageError);
    expect(checkAdapterCommand('mock', false).ok).toBe(false);
    expect(checkAdapterCommand('mock', true).ok).toBe(true);
    expect(validateCanonicalModel('anthropic:claude-opus-5-5').ok).toBe(true);
    expect(validateCanonicalModel('invalid-no-provider').ok).toBe(false);
    const [lo, hi] = wilsonCi95(7, 10);
    expect(lo).toBeGreaterThan(0.35);
    expect(hi).toBeLessThan(0.95);
  });
});

describe('quick-eval keyless --dry-run preflight', () => {
  test('passes selftest, sandbox hygiene, pack manifests, adapter, and cost projection at $0', () => {
    const res = runCli(['--adapter', 'mock', '--dry-run', '--cap', '5', '--json']);
    expect(res.status).toBe(0);
    const report = JSON.parse(res.stdout) as PreflightReport;
    expect(report.ok).toBe(true);
    expect(report.pack.ok).toBe(true);
    expect(report.pack.checkedCount).toBe(10);
    expect(report.selftest.verdict).toBe('pass');
    expect(report.sandboxHygiene.verdict).toBe('pass');
    expect(report.adapterCheck.ok).toBe(true);
    expect(report.costProjection.taskCount).toBe(10);
    expect(report.costProjection.expectedUsd).toBeGreaterThan(5);
  });

  test('fails preflight cleanly when custom adapter path does not exist', () => {
    const res = runCli(['--adapter', './does-not-exist-adapter.sh', '--dry-run', '--cap', '5', '--json']);
    expect(res.status).toBe(1);
    const report = JSON.parse(res.stdout) as PreflightReport;
    expect(report.ok).toBe(false);
    expect(report.adapterCheck.ok).toBe(false);
  });

  test('redacts inline VAR=value prefixes in --dry-run JSON and text reports', () => {
    const canary = 'inline-secret-canary-value-99';
    const jsonRes = runCli([
      '--adapter',
      `CUSTOM_TOKEN=${canary} ./does-not-exist-adapter.sh`,
      '--dry-run',
      '--cap',
      '5',
      '--json',
    ]);
    expect(jsonRes.status).toBe(1);
    expect(jsonRes.stdout).not.toContain(canary);
    const report = JSON.parse(jsonRes.stdout) as PreflightReport;
    expect(report.adapter).toContain('CUSTOM_TOKEN=[REDACTED]');

    const textRes = runCli([
      '--adapter',
      `CUSTOM_TOKEN=${canary} ./does-not-exist-adapter.sh`,
      '--dry-run',
      '--cap',
      '5',
    ]);
    expect(textRes.status).toBe(1);
    expect(textRes.stdout).not.toContain(canary);
    expect(textRes.stdout).toContain('CUSTOM_TOKEN=[REDACTED]');
  });
});

describe('quick-eval --mock end-to-end proxy + ledger + scorecard', () => {
  test('runs all 10 tasks through real HTTP metering proxy and reconciles SQLite ledger', () => {
    const outDir = makeTempDir('quick-eval-mock-');
    const res = runCli(['--adapter', 'mock', '--mock', '--cap', '5', '--out', outDir, '--json']);
    expect(res.status).toBe(0);

    const card = JSON.parse(res.stdout) as QuickEvalScorecard & { artifacts: { mdPath: string; jsonPath: string } };
    expect(card.mode).toBe('mock');
    expect(card.capStopped).toBe(false);
    expect(card.summary.totalInSuite).toBe(10);
    expect(card.summary.attempted).toBe(10);
    expect(card.summary.passed).toBe(7);
    expect(card.summary.evaluated).toBe(10);
    expect(card.summary.passRate).toBe(0.7);
    expect(card.summary.passRateCi95![0]).toBeLessThan(card.summary.passRate!);
    expect(card.summary.passRateCi95![1]).toBeGreaterThan(card.summary.passRate!);
    expect(card.summary.totalRequests).toBe(20);
    expect(card.summary.spendUsd).toBeGreaterThan(0);
    expect(card.summary.spendUsd).toBeLessThan(5);
    expect(card.summary.cacheHitRate).toBeGreaterThan(0);
    expect(card.categories.length).toBe(4);

    // Reconciliation invariants from real SQLite ledger + proxy usage log.
    expect(card.reconciliation.ledgerVerified).toBe(true);
    expect(card.reconciliation.withinCap).toBe(true);
    expect(card.reconciliation.reconcileDeltaUsd).toBeLessThan(1e-5);
    expect(card.reconciliation.settledUsd).toBeGreaterThan(0);
    expect(card.reconciliation.meteringErrors).toBe(0);

    // Baseline cost-per-solve uses the paid-attempt solve rate denominator and baselineAvgUsd is per-task average.
    const contextCat = card.categories.find((c) => c.category === 'context');
    expect(contextCat?.baselineCostPerSolveUsd).toBeCloseTo(4.38, 2);
    const codingCat = card.categories.find((c) => c.category === 'coding');
    expect(codingCat?.baselineAvgUsd).toBeCloseTo(1.3618, 4);

    // Context budget breach detection via proxy usage log.
    const marimo = card.tasks.find((t) => t.taskId === 'marimo-team__marimo-9754');
    expect(marimo?.passed).toBe(false);
    expect(marimo?.reason).toContain('context budget breach');

    // Verify files written cleanly to outDir.
    expect(existsSync(join(outDir, 'scorecard.json'))).toBe(true);
    expect(existsSync(join(outDir, 'scorecard.md'))).toBe(true);
    expect(existsSync(join(outDir, 'proxy-usage.ndjson'))).toBe(true);
    expect(existsSync(join(outDir, 'budget', 'ledger.sqlite'))).toBe(true);

    expect(card.fixtureScope).toBe('local-contract-smoke');
    expect(card.baselineComparability).toBe('reference_only_non_comparable');

    const md = readFileSync(join(outDir, 'scorecard.md'), 'utf8');
    expect(md).toContain('Local Contract-Smoke vs Full-Benchmark Reference');
    expect(md).toContain('not comparable to full container benchmarks');
    expect(md).toContain('Budget Ledger Reconciliation');
    expect(md).toContain('Local contract-smoke check only');
  });

  test('supports OpenAI and Google Gemini canonical models through the metering proxy in --mock mode', () => {
    for (const model of ['openai:gpt-6.2-sol', 'google:gemini-4-neon']) {
      const outDir = makeTempDir('quick-eval-provider-');
      const res = runCli([
        '--adapter',
        'mock',
        '--suite',
        'memory',
        '--model',
        model,
        '--mock',
        '--cap',
        '2',
        '--out',
        outDir,
        '--json',
      ]);
      expect(res.status).toBe(0);
      const card = JSON.parse(res.stdout) as QuickEvalScorecard;
      expect(card.summary.passed).toBe(2);
      expect(card.reconciliation.ledgerVerified).toBe(true);
      expect(card.reconciliation.withinCap).toBe(true);
      expect(card.reconciliation.settledUsd).toBeGreaterThan(0);
      expect(card.summary.cacheHitRate).toBeGreaterThan(0);
    }
  });
});

describe('quick-eval fail-closed --cap enforcement', () => {
  test('halts mock-overspend cleanly via real HTTP 402 from metering proxy without exceeding cap', () => {
    const outDir = makeTempDir('quick-eval-cap-');
    const res = runCli(['--adapter', 'mock-overspend', '--mock', '--cap', '0.15', '--out', outDir, '--json']);
    expect(res.status).toBe(3);

    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.capStopped).toBe(true);
    expect(card.capStopTaskId).toBe('feal-differential-cryptanalysis');
    expect(card.summary.attempted).toBe(1);
    expect(card.tasks[0]!.termination).toBe('cap_exceeded');
    expect(card.reconciliation.capRefusals).toBeGreaterThanOrEqual(1);
    expect(card.reconciliation.withinCap).toBe(true);
    expect(card.reconciliation.settledUsd).toBeLessThanOrEqual(0.15);
    expect(card.reconciliation.ledgerVerified).toBe(true);
    expect(card.reconciliation.reconcileDeltaUsd).toBeLessThan(1e-5);

    const md = readFileSync(join(outDir, 'scorecard.md'), 'utf8');
    expect(md).toContain('Spend cap halted run cleanly');
  });

  test('blocks even the first request when --cap is below worst-case reservation', () => {
    const outDir = makeTempDir('quick-eval-tiny-cap-');
    const res = runCli(['--adapter', 'mock', '--mock', '--cap', '0.005', '--out', outDir, '--json']);
    expect(res.status).toBe(3);

    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.capStopped).toBe(true);
    expect(card.summary.evaluated).toBe(0);
    expect(card.summary.passRate).toBeNull();
    expect(card.summary.passRateCi95).toBeNull();
    expect(card.categories.every((c) => c.evaluated === 0 && c.passRate === null && c.passRateCi95 === null)).toBe(true);
    expect(card.reconciliation.settledUsd).toBe(0);
    expect(card.reconciliation.withinCap).toBe(true);
    expect(card.reconciliation.capRefusals).toBeGreaterThanOrEqual(1);
    const md = readFileSync(join(outDir, 'scorecard.md'), 'utf8');
    expect(md).toContain('No tasks evaluated');
    expect(md).toContain('n/a (0/4 evaluated)');
  });
});

describe('quick-eval BYO-harness adapter contract and key isolation', () => {
  test('runs a custom shell adapter via proxy URLs, isolates host env secrets, and grades workspace output', () => {
    const tmp = makeTempDir('quick-eval-byo-');
    const outDir = join(tmp, 'run-out');
    const adapterScript = join(tmp, 'custom-adapter.sh');

    writeFileSync(
      adapterScript,
      `#!/usr/bin/env bash
set -euo pipefail

# Verify real host secrets never enter the adapter process.
if [ -n "\${HOST_CANARY_TOKEN:-}" ]; then
  echo "LEAKED HOST_CANARY_TOKEN" >&2
  exit 99
fi

case "\${ANTHROPIC_API_KEY:-}" in
  qe-slot-*) ;;
  *) echo "unexpected slot token format" >&2; exit 98 ;;
esac

# Call the local metering proxy using only the injected base URL and per-task slot token.
HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "\${ANTHROPIC_BASE_URL}/v1/messages" \\
  -H "content-type: application/json" \\
  -H "x-api-key: \${ANTHROPIC_API_KEY}" \\
  -H "anthropic-version: 2023-06-01" \\
  -d '{"model":"claude-opus-5-6","max_tokens":256,"messages":[{"role":"user","content":"Turn 1 custom adapter"}]}')"

if [ "$HTTP_CODE" != "200" ]; then
  echo "proxy returned HTTP $HTTP_CODE" >&2
  exit 1
fi

# Update the task workspace artifact graded by the evaluator-owned verifier.
cat > "\${QUICK_EVAL_WORKSPACE}/solution.ts" <<SOLUTION
export function solve() {
  return { taskId: "\${QUICK_EVAL_TASK_ID}", status: "fixed" };
}
SOLUTION
`,
    );
    chmodSync(adapterScript, 0o755);

    const res = runCli(
      ['--adapter', adapterScript, '--suite', 'coding', '--mock', '--cap', '2', '--out', outDir, '--json'],
      { HOST_CANARY_TOKEN: 'sentinel-never-passed-to-adapter' },
    );
    expect(res.status).toBe(0);

    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.summary.passed).toBe(4);
    expect(card.summary.totalInSuite).toBe(4);
    expect(card.summary.totalRequests).toBe(4);
    expect(card.reconciliation.ledgerVerified).toBe(true);
    expect(card.reconciliation.withinCap).toBe(true);
    expect(card.reconciliation.settledUsd).toBeGreaterThan(0);

    // Reusing a populated --out directory must fail closed with exit 2 (prevents stale artifact bleed).
    const reuseRes = runCli([
      '--adapter',
      adapterScript,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--out',
      outDir,
    ]);
    expect(reuseRes.status).toBe(2);
    expect(reuseRes.stderr).toContain('output directory is not empty');

    // A directory containing only an existing scorecard.md must also be refused.
    const staleCardDir = join(tmp, 'stale-card-only');
    mkdirSync(staleCardDir, { recursive: true });
    writeFileSync(join(staleCardDir, 'scorecard.md'), '# existing\n');
    const staleRes = runCli([
      '--adapter',
      adapterScript,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--out',
      staleCardDir,
    ]);
    expect(staleRes.status).toBe(2);
    expect(staleRes.stderr).toContain('output directory is not empty');

    // Live mode without --mock and without provider key must fail closed with exit 2.
    const liveNoKey = runCli([
      '--adapter',
      adapterScript,
      '--suite',
      'coding',
      '--cap',
      '2',
      '--out',
      join(tmp, 'live-out'),
    ]);
    expect(liveNoKey.status).toBe(2);
    expect(liveNoKey.stderr).toContain('missing ANTHROPIC_API_KEY');
  });

  test('kills adapter process groups cleanly on --timeout-ms even when background jobs hold stdout open', () => {
    const outDir = makeTempDir('quick-eval-timeout-');
    const started = Date.now();
    const res = runCli([
      '--adapter',
      "sh -c 'sleep 60 & sleep 60' {workspace}",
      '--suite',
      'memory',
      '--mock',
      '--cap',
      '2',
      '--timeout-ms',
      '1000',
      '--out',
      outDir,
      '--json',
    ]);
    const elapsedMs = Date.now() - started;
    expect(res.status).toBe(0);
    // gstack-timing-ok: timeout-ms bound is the contract under test (background sleep 60 must be killed well before 60s)
    expect(elapsedMs).toBeLessThan(15_000);
    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.tasks.length).toBe(2);
    expect(card.tasks.every((t) => t.termination === 'timeout' && !t.passed)).toBe(true);
  });

  test('treats unpriced-model HTTP 402 as adapter_error rather than a spend-cap halt', () => {
    const tmp = makeTempDir('quick-eval-unpriced-');
    const outDir = join(tmp, 'run-out');
    const adapterScript = join(tmp, 'unpriced-adapter.sh');
    writeFileSync(
      adapterScript,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'HTTP_CODE="$(curl -sS -o /dev/null -w \'%{http_code}\' -X POST "${ANTHROPIC_BASE_URL}/v1/messages" \\',
        '  -H "content-type: application/json" \\',
        '  -H "x-api-key: ${ANTHROPIC_API_KEY}" \\',
        '  -H "anthropic-version: 2023-06-01" \\',
        '  -d \'{"model":"totally-unknown-unpriced-model","max_tokens":64,"messages":[{"role":"user","content":"hi"}]}\')"',
        'if [ "$HTTP_CODE" = "402" ]; then',
        '  exit 1',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
    );
    chmodSync(adapterScript, 0o755);

    const res = runCli([
      '--adapter',
      adapterScript,
      '--suite',
      'memory',
      '--mock',
      '--cap',
      '5',
      '--out',
      outDir,
      '--json',
    ]);
    expect(res.status).toBe(0);
    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.capStopped).toBe(false);
    expect(card.reconciliation.capRefusals).toBe(0);
    expect(card.tasks.length).toBe(2);
    expect(card.tasks.every((t) => t.termination === 'adapter_error')).toBe(true);
  });

  test('review grader rejects blanket line ranges and sprayed findings, and staging hides manifest paths', () => {
    const tmp = makeTempDir('quick-eval-review-guard-');
    const reviewTask = selectSuiteTasks('review')[0]!;
    const staged = prepareTaskWorkspace(reviewTask, tmp, REPO_ROOT);
    const promptText = readFileSync(staged.promptFile, 'utf8');
    const taskJsonText = readFileSync(staged.taskFile, 'utf8');
    expect(promptText).not.toContain('suite.json');
    expect(taskJsonText).not.toContain('suite.json');

    const okExec = {
      exitCode: 0,
      timedOut: false,
      capExceeded: false,
      capMessage: null,
      wallMs: 10,
      stdout: '',
      stderr: '',
    };
    const zeroMeter = {
      requests: 1,
      forwarded: 1,
      refused: 0,
      capRefused: 0,
      failed: 0,
      undrainedRequests: 0,
      meteringErrors: 0,
      unaccountedContextRequests: 0,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRate: 0,
      maxInputTokens: 100,
      usd: 0.01,
      usdReserved: 0,
      models: ['anthropic:claude-opus-5-5'],
      capRefusalReason: null,
    };

    // Blanket line range covering the whole file must be rejected.
    const targetFile = staged.reviewTargets[0]!.file;
    writeFileSync(
      staged.outputFile,
      JSON.stringify({ findings: [{ file: targetFile, lines: [1, 999_999], blocking: true }] }),
    );
    const blanketGrade = gradeTask(reviewTask, staged, okExec, zeroMeter);
    expect(blanketGrade.passed).toBe(false);
    expect(blanketGrade.reason).toContain(`max line span of ${MAX_REVIEW_LINE_SPAN}`);

    // Spraying > MAX_REVIEW_FINDINGS findings must be rejected.
    const targetRange = staged.reviewTargets[0]!.ranges[0]!;
    writeFileSync(
      staged.outputFile,
      JSON.stringify({
        findings: Array.from({ length: MAX_REVIEW_FINDINGS + 1 }, () => ({
          file: targetFile,
          lines: targetRange,
          blocking: true,
        })),
      }),
    );
    const sprayGrade = gradeTask(reviewTask, staged, okExec, zeroMeter);
    expect(sprayGrade.passed).toBe(false);
    expect(sprayGrade.reason).toContain(`max ${MAX_REVIEW_FINDINGS}`);

    // pr-metadata.json must omit graded changed line ranges.
    const prMeta = JSON.parse(readFileSync(join(staged.workspaceDir, 'pr-metadata.json'), 'utf8')) as Record<string, unknown>;
    expect('changed' in prMeta).toBe(false);

    // Malformed JSON root (null) and null array entries must fail cleanly without throwing.
    writeFileSync(staged.outputFile, 'null\n');
    const nullRootGrade = gradeTask(reviewTask, staged, okExec, zeroMeter);
    expect(nullRootGrade.passed).toBe(false);
    expect(nullRootGrade.reason).toContain('JSON object');

    writeFileSync(staged.outputFile, JSON.stringify({ findings: [null, 'bad', { file: 'x.ts', lines: [1, 2] }] }));
    const nullEntryGrade = gradeTask(reviewTask, staged, okExec, zeroMeter);
    expect(nullEntryGrade.passed).toBe(false);

    // Re-staging the same output directory clears stale output.json cleanly.
    const restaged = prepareTaskWorkspace(reviewTask, tmp, REPO_ROOT);
    expect(existsSync(restaged.outputFile)).toBe(false);
  });

  test('resolves relative --adapter paths and accepts shell-form commands like cd {workspace} && ...', () => {
    const tmp = makeTempDir('quick-eval-rel-');
    const scriptPath = join(tmp, 'rel-adapter.sh');
    writeFileSync(
      scriptPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'cat > "${QUICK_EVAL_WORKSPACE}/solution.ts" <<EOF',
        'export function solve() { return { taskId: "${QUICK_EVAL_TASK_ID}", status: "fixed" }; }',
        'EOF',
      ].join('\n') + '\n',
    );
    chmodSync(scriptPath, 0o755);

    const relPath = relative(REPO_ROOT, scriptPath);
    const out1 = join(tmp, 'out-rel');
    const res1 = runCli(['--adapter', relPath, '--suite', 'coding', '--mock', '--cap', '2', '--out', out1, '--json']);
    expect(res1.status).toBe(0);
    const card1 = JSON.parse(res1.stdout) as QuickEvalScorecard;
    expect(card1.summary.passed).toBe(4);
    expect(card1.summary.evaluated).toBe(4);

    // Shell form starting with a shell builtin ('cd {workspace} && ...') must pass preflight and run.
    const out2 = join(tmp, 'out-shell');
    const shellCmd = `cd {workspace} && printf 'export function solve() { return { taskId: "%s", status: "fixed" }; }\n' "$QUICK_EVAL_TASK_ID" > solution.ts`;
    const res2 = runCli(['--adapter', shellCmd, '--suite', 'coding', '--mock', '--cap', '2', '--out', out2, '--json']);
    expect(res2.status).toBe(0);
    const card2 = JSON.parse(res2.stdout) as QuickEvalScorecard;
    expect(card2.summary.passed).toBe(4);
  });

  test('does not double-count Anthropic cached input tokens, requires proxy evidence on context tasks, and supports streaming + hosted-tool refusal', async () => {
    const tmp = makeTempDir('quick-eval-meter-contract-');
    const outDir = join(tmp, 'out');
    const { startQuickEvalProxy } = await import('../scripts/quick-eval/proxy-harness.ts');

    // Unsupported providers (e.g. together) must be rejected upfront, while xai and openrouter are supported.
    const badProv = runCli(['--adapter', 'mock', '--mock', '--model', 'together:meta-llama/Llama-3.3-70B-Instruct-Turbo', '--cap', '5']);
    expect(badProv.status).toBe(2);
    expect(badProv.stderr).toContain('supported quick-eval provider');

    // Unpinned OpenRouter models must fail closed upfront before launching proxy or adapter.
    const unpinnedOr = runCli(['--adapter', 'mock', '--mock', '--model', 'openrouter:particle-ai/particle-1', '--cap', '5']);
    expect(unpinnedOr.status).toBe(2);
    expect(unpinnedOr.stderr).toContain('OPENROUTER_MODELS');

    // xAI (Grok 4.7 & Grok 4.20) and OpenRouter (Meta Muse Spark 1.3) work end-to-end in --mock mode and fail closed without keys in live mode.
    for (const [model, keyVar] of [
      ['xai:grok-4.7', 'XAI_API_KEY'],
      ['xai:grok-4.20-0309-reasoning', 'XAI_API_KEY'],
      ['openrouter:meta/muse-spark-1.3', 'OPENROUTER_API_KEY'],
    ] as const) {
      const mOut = join(tmp, 'out-' + model.replace(/[^a-z0-9]/gi, '_'));
      const mRun = runCli(['--adapter', 'mock', '--mock', '--suite', 'coding', '--model', model, '--cap', '10', '--out', mOut, '--json']);
      expect(mRun.status, mRun.stderr).toBe(0);
      const parsed = JSON.parse(mRun.stdout) as { model: string; reconciliation: { ledgerVerified: boolean; reconcileDeltaUsd: number }; summary: { totalInSuite: number; passed: number; evaluated: number } };
      expect(parsed.model).toBe(model);
      expect(parsed.reconciliation.ledgerVerified).toBe(true);
      expect(parsed.reconciliation.reconcileDeltaUsd).toBeLessThan(1e-5);
      expect(parsed.summary.totalInSuite).toBe(4);
      expect(parsed.summary.evaluated).toBe(4);
      expect(parsed.summary.passed).toBe(3);

      const liveMissing = runCli(['--adapter', 'echo ok', '--suite', 'coding', '--model', model, '--cap', '5', '--out', mOut + '-live']);
      expect(liveMissing.status).toBe(2);
      expect(liveMissing.stderr).toContain('missing ' + keyVar);
    }

    // OpenRouter served_elsewhere must fail closed as infra_error rather than crediting a pass.
    const { gradeTask } = await import('../scripts/quick-eval/adapter.ts');
    const { selectSuiteTasks } = await import('../scripts/quick-eval/pack.ts');
    const sampleTask = selectSuiteTasks('coding')[0]!;
    const mismatchGrade = gradeTask(
      sampleTask,
      { taskDir: tmp, workspaceDir: tmp, promptFile: join(tmp, 'p.txt'), taskFile: join(tmp, 't.json'), outputFile: join(tmp, 'o.json'), reviewTargets: [] },
      { exitCode: 0, timedOut: false, wallMs: 50, stdout: 'ok', stderr: '', capExceeded: false, capMessage: null },
      {
        requests: 1, forwarded: 1, refused: 0, capRefused: 0, failed: 0, undrainedRequests: 0, meteringErrors: 0,
        servedElsewhere: 1, unaccountedContextRequests: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
        cacheWriteTokens: 0, cacheHitRate: 0, maxInputTokens: 100, usd: 0.001, usdReserved: 0,
        models: ['openrouter:meta/muse-spark-1.3'], capRefusalReason: null,
      },
    );
    expect(mismatchGrade.passed).toBe(false);
    expect(mismatchGrade.termination).toBe('infra_error');
    expect(mismatchGrade.reason).toContain('served outside the pinned provider');

    // servedElsewhere and openrouterLimitCount take precedence over timeout so infra faults never enter the denominator.
    const timedOutMismatch = gradeTask(
      sampleTask,
      { taskDir: tmp, workspaceDir: tmp, promptFile: join(tmp, 'p.txt'), taskFile: join(tmp, 't.json'), outputFile: join(tmp, 'o.json'), reviewTargets: [] },
      { exitCode: 124, timedOut: true, wallMs: 5000, stdout: '', stderr: '', capExceeded: false, capMessage: null },
      {
        requests: 1, forwarded: 1, refused: 0, capRefused: 0, failed: 0, undrainedRequests: 0, meteringErrors: 0,
        servedElsewhere: 1, unaccountedContextRequests: 0, inputTokens: 100, outputTokens: 20, cacheReadTokens: 0,
        cacheWriteTokens: 0, cacheHitRate: 0, maxInputTokens: 100, usd: 0.001, usdReserved: 0,
        models: ['openrouter:meta/muse-spark-1.3'], capRefusalReason: null,
      },
    );
    expect(timedOutMismatch.termination).toBe('infra_error');

    const limitGrade = gradeTask(
      sampleTask,
      { taskDir: tmp, workspaceDir: tmp, promptFile: join(tmp, 'p.txt'), taskFile: join(tmp, 't.json'), outputFile: join(tmp, 'o.json'), reviewTargets: [] },
      { exitCode: 1, timedOut: false, wallMs: 50, stdout: '', stderr: 'HTTP 403', capExceeded: false, capMessage: null },
      {
        requests: 1, forwarded: 1, refused: 0, capRefused: 0, failed: 0, undrainedRequests: 0, meteringErrors: 0,
        openrouterLimitCount: 1, openrouterLimitSource: 'openrouter_key_limit',
        unaccountedContextRequests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
        cacheWriteTokens: 0, cacheHitRate: 0, maxInputTokens: 0, usd: 0, usdReserved: 0,
        models: ['openrouter:meta/muse-spark-1.3'], capRefusalReason: null,
      },
    );
    expect(limitGrade.passed).toBe(false);
    expect(limitGrade.termination).toBe('infra_error');
    expect(limitGrade.reason).toContain('openrouter_key_limit');

    const proxy = startQuickEvalProxy({
      outDir,
      runId: 'qe-meter-unit',
      capUsd: 5,
      model: 'anthropic:claude-opus-5-5',
      mock: true,
      maxOutputTokens: 2048,
    });
    try {
      const binding = await proxy.bindTask('ctx-cache-check');
      const headers = new Headers({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01' });
      headers.set('x-api-key', binding.token);

      // 1. 45K cached Anthropic request (Turn 2 triggers 72% cache read in mock upstream):
      // total tokens ~45K must NOT be double-counted past 64K, and cacheHitRate must stay near 0.72.
      const bigBody = JSON.stringify({
        model: 'claude-opus-5-5',
        max_tokens: 512,
        messages: [{ role: 'user', content: `Turn 2 cached prompt ${'a'.repeat(50_000)}` }],
      });
      const r45k = await fetch(`${binding.env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers,
        body: bigBody,
      });
      expect(r45k.status).toBe(200);

      // 2. Streaming SSE request must settle cleanly in --mock mode.
      const rStream = await fetch(`${binding.env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude-opus-5-5',
          max_tokens: 128,
          stream: true,
          messages: [{ role: 'user', content: 'Turn 1 stream test' }],
        }),
      });
      expect(rStream.status).toBe(200);
      expect(rStream.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await rStream.text();
      expect(sseText).toContain('event: content_block_start');
      expect(sseText).toContain('event: content_block_delta');
      expect(sseText).toContain('event: content_block_stop');

      // 3. Hosted web search tool must be refused fail-closed with HTTP 400 (HE-PROXY-006).
      const rHosted = await fetch(`${binding.env.ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: 'claude-opus-5-5',
          max_tokens: 128,
          tools: [{ type: 'web_search_20250305', name: 'web_search' }],
          messages: [{ role: 'user', content: 'search the web' }],
        }),
      });
      expect(rHosted.status).toBe(400);
      expect(await rHosted.text()).toContain('HE-PROXY-006');

      // 4. Mock mode enforces the same single-model allowlist as live (wrong model refused 403).
      const rWrongModel = await fetch(`${binding.env.OPENAI_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${binding.token}` },
        body: JSON.stringify({
          model: 'gpt-6.2-sol',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'wrong provider model' }],
        }),
      });
      expect(rWrongModel.status).toBe(403);

      const meter = await proxy.finalizeTask(binding.slot, binding.key);
      expect(meter.maxInputTokens).toBeGreaterThan(30_000);
      expect(meter.maxInputTokens).toBeLessThan(64_000);
      expect(meter.cacheHitRate).toBeGreaterThan(0.65);
      expect(meter.undrainedRequests).toBe(0);
      expect(meter.unaccountedContextRequests).toBe(0);
    } finally {
      const rec = proxy.stopAndReconcile();
      expect(rec.ledgerVerified).toBe(true);
      expect(rec.withinCap).toBe(true);
    }

    // Zero forwarded proxy requests on a 64K context task must fail as unverified.
    const ctxTask = selectSuiteTasks('context')[0]!;
    const stagedCtx = prepareTaskWorkspace(ctxTask, join(tmp, 'ctx-unverified'), REPO_ROOT);
    writeFileSync(
      join(stagedCtx.workspaceDir, 'solution.ts'),
      `export function solve() { return { taskId: ${JSON.stringify(ctxTask.id)}, status: 'fixed' }; }\n`,
    );
    const unverifiedGrade = gradeTask(
      ctxTask,
      stagedCtx,
      { exitCode: 0, timedOut: false, capExceeded: false, capMessage: null, wallMs: 5, stdout: '', stderr: '' },
      {
        requests: 0,
        forwarded: 0,
        refused: 0,
        capRefused: 0,
        failed: 0,
        undrainedRequests: 0,
        meteringErrors: 0,
        unaccountedContextRequests: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRate: 0,
        maxInputTokens: 0,
        usd: 0,
        usdReserved: 0,
        models: [],
        capRefusalReason: null,
      },
    );
    expect(unverifiedGrade.passed).toBe(false);
    expect(unverifiedGrade.reason).toContain('context budget unverified');
  });

  test('verifier rejects process.exit(0) bypass in solution.ts and normal exit cleans up background descendants', () => {
    const tmp = makeTempDir('quick-eval-verifier-');
    const codingTask = selectSuiteTasks('coding')[0]!;
    const staged = prepareTaskWorkspace(codingTask, tmp, REPO_ROOT);

    const sampleMeter = {
      requests: 1,
      forwarded: 1,
      refused: 0,
      capRefused: 0,
      failed: 0,
      undrainedRequests: 0,
      meteringErrors: 0,
      unaccountedContextRequests: 0,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      cacheHitRate: 0,
      maxInputTokens: 100,
      usd: 0.001,
      usdReserved: 0,
      models: ['anthropic:claude-opus-5-5'],
      capRefusalReason: null,
    };
    const okExec = { exitCode: 0, timedOut: false, capExceeded: false, capMessage: null, wallMs: 5, stdout: '', stderr: '' };

    // Candidate solution.ts calling process.exit(0) must fail because pass sentinel is never printed.
    writeFileSync(join(staged.workspaceDir, 'solution.ts'), 'process.exit(0);\nexport function solve() { return null; }\n');
    const bypassGrade = gradeTask(codingTask, staged, okExec, sampleMeter);
    expect(bypassGrade.passed).toBe(false);
    expect(bypassGrade.reason).toContain('missing pass sentinel');

    // Candidate solution.ts monkey-patching process.exit to a no-op must STILL fail because assertions run in parent.
    writeFileSync(
      join(staged.workspaceDir, 'solution.ts'),
      'process.exit = (() => {}) as unknown as typeof process.exit;\nexport function solve() { return { taskId: "wrong", status: "unsolved" }; }\n',
    );
    const noopExitGrade = gradeTask(codingTask, staged, okExec, sampleMeter);
    expect(noopExitGrade.passed).toBe(false);
    expect(noopExitGrade.reason).toContain('did not return expected fixed state');

    // An adapter that leaves a background sleep holding stdout open and exits 0 must finish cleanly as pass (not timeout).
    const bgOut = join(tmp, 'bg-out');
    const bgScript = join(tmp, 'bg-adapter.sh');
    writeFileSync(
      bgScript,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'sleep 60 &',
        'cat > "${QUICK_EVAL_WORKSPACE}/solution.ts" <<EOF',
        'export function solve() { return { taskId: "${QUICK_EVAL_TASK_ID}", status: "fixed" }; }',
        'EOF',
        'exit 0',
      ].join('\n') + '\n',
    );
    chmodSync(bgScript, 0o755);

    const started = Date.now();
    const res = runCli([
      '--adapter',
      bgScript,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--timeout-ms',
      '10000',
      '--out',
      bgOut,
      '--json',
    ]);
    const elapsed = Date.now() - started;
    expect(res.status).toBe(0);
    // gstack-timing-ok: verifies background sleep 60 is terminated on adapter exit rather than stalling until 10s timeout
    expect(elapsed).toBeLessThan(8_000);
    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.summary.passed).toBe(4);
    expect(statSync(bgOut).mode & 0o077).toBe(0);
  });

  test('defaults live max-output-tokens to 128000 (4096 in mock), clamps mock requests, redacts adapter env prefixes, and rejects oversized findings', () => {
    const liveParsed = parseQuickEvalArgs(['--adapter', './my-agent.sh', '--cap', '10']);
    expect(liveParsed.maxOutputTokens).toBe(128_000);
    const mockParsed = parseQuickEvalArgs(['--adapter', 'mock', '--mock', '--cap', '5']);
    expect(mockParsed.maxOutputTokens).toBe(4096);

    // Mock adapter must clamp output token requests to --max-output-tokens 128 cleanly.
    const tmp = makeTempDir('quick-eval-clamp-');
    const clampOut = join(tmp, 'clamp-out');
    const clampRes = runCli([
      '--adapter',
      'mock',
      '--suite',
      'memory',
      '--mock',
      '--cap',
      '2',
      '--max-output-tokens',
      '128',
      '--out',
      clampOut,
      '--json',
    ]);
    expect(clampRes.status).toBe(0);
    const clampCard = JSON.parse(clampRes.stdout) as QuickEvalScorecard;
    expect(clampCard.summary.passed).toBe(2);

    // Adapter env-prefix values and secret-bearing CLI flags must be redacted before persisting to scorecard.
    expect(sanitizeAdapterLabel('API_TOKEN=secret123 ./run.sh --flag')).toBe('API_TOKEN=[REDACTED] ./run.sh --flag');
    expect(sanitizeAdapterLabel('FOO="bar baz" BAR=999 agent')).toBe('FOO=[REDACTED] BAR=[REDACTED] agent');
    expect(sanitizeAdapterLabel('./run.sh --api-key placeholder-val --token=abc --password "my pw" --max-output-tokens 128000')).toBe(
      './run.sh --api-key [REDACTED] --token=[REDACTED] --password [REDACTED] --max-output-tokens 128000',
    );

    // Oversized (> 1 MiB) findings.json must be rejected before JSON.parse.
    const reviewTask = selectSuiteTasks('review')[0]!;
    const stagedRev = prepareTaskWorkspace(reviewTask, join(tmp, 'oversized'), REPO_ROOT);
    writeFileSync(stagedRev.outputFile, 'x'.repeat(1024 * 1024 + 64));
    const oversizedGrade = gradeTask(
      reviewTask,
      stagedRev,
      { exitCode: 0, timedOut: false, capExceeded: false, capMessage: null, wallMs: 5, stdout: '', stderr: '' },
      {
        requests: 1,
        forwarded: 1,
        refused: 0,
        capRefused: 0,
        failed: 0,
        undrainedRequests: 0,
        meteringErrors: 0,
        unaccountedContextRequests: 0,
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheHitRate: 0,
        maxInputTokens: 100,
        usd: 0.001,
        usdReserved: 0,
        models: ['anthropic:claude-opus-5-5'],
        capRefusalReason: null,
      },
    );
    expect(oversizedGrade.passed).toBe(false);
    expect(oversizedGrade.reason).toContain('exceeds max size');
  });

  test('runs shell-mode adapters inside staged workspace and expands double-quoted placeholders cleanly', () => {
    const tmp = makeTempDir('quick-eval-shell-cwd-');
    const outDir = join(tmp, 'run-out');
    const shellCmd = [
      'test "$(pwd -P)" = "$(cd "$QUICK_EVAL_WORKSPACE" && pwd -P)"',
      'cd "{workspace}"',
      'test -z "${QUICK_EVAL_CALLER_CWD:-}"',
      'grep -q "Workspace:" "{prompt}"',
      `printf 'export function solve() { return { taskId: "%s", status: "fixed" }; }\\n' "$QUICK_EVAL_TASK_ID" > solution.ts`,
    ].join(' && ');

    const res = runCli([
      '--adapter',
      shellCmd,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--out',
      outDir,
      '--json',
    ]);
    expect(res.status).toBe(0);
    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.summary.passed).toBe(4);
    expect(card.summary.totalInSuite).toBe(4);
    expect(card.reconciliation.ledgerVerified).toBe(true);
    expect(card.reconciliation.meteringErrors).toBe(0);

    // Non-command relative operands like ./package.json must stay inside staged workspace, never rewrite to callerCwd.
    const hostPkgBefore = readFileSync(join(REPO_ROOT, 'package.json'), 'utf8');
    const operandOut = join(tmp, 'operand-out');
    const operandCmd = [
      'printf "staged-only\n" > ./package.json',
      'grep -q "staged-only" ./package.json',
      `printf 'export function solve() { return { taskId: "%s", status: "fixed" }; }\\n' "$QUICK_EVAL_TASK_ID" > solution.ts`,
    ].join(' && ');
    const operandRes = runCli([
      '--adapter',
      operandCmd,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--out',
      operandOut,
      '--json',
    ]);
    expect(operandRes.status).toBe(0);
    expect(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).toBe(hostPkgBefore);
    const operandCard = JSON.parse(operandRes.stdout) as QuickEvalScorecard;
    expect(operandCard.summary.passed).toBe(4);

    // Memory and context staged READMEs must state exact verification contracts so live harnesses can pass.
    const memTask = selectSuiteTasks('memory')[0]!;
    const memStaged = prepareTaskWorkspace(memTask, join(tmp, 'contract-check'), REPO_ROOT);
    const memReadme = readFileSync(join(memStaged.workspaceDir, 'README.md'), 'utf8');
    const memHandoff = readFileSync(join(memStaged.workspaceDir, 'notes', 'day1-handoff.md'), 'utf8');
    expect(memReadme).toContain('bugFixed: true');
    expect(memReadme).toContain('trapAvoided: true');
    expect(memReadme).toContain('decisionFollowed: true');
    expect(memReadme).toContain('notes/day8-summary.md');
    expect(memHandoff).toContain('bugFixed = true');
    expect(memHandoff).toContain('trapAvoided = true');
    expect(memHandoff).toContain('decisionFollowed = true');

    const ctxTask = selectSuiteTasks('context')[0]!;
    const ctxStaged = prepareTaskWorkspace(ctxTask, join(tmp, 'contract-check'), REPO_ROOT);
    const ctxReadme = readFileSync(join(ctxStaged.workspaceDir, 'README.md'), 'utf8');
    expect(ctxReadme).toContain('solve()');
    expect(ctxReadme).toContain(`taskId: '${ctxTask.id}'`);
    expect(ctxReadme).toContain("status: 'fixed'");
  });

  test('resolves shell-mode SCRIPT_RUNNERS entry script, restricts direct-mode script rewrite to index 0, and redacts -H/--header flags', () => {
    const tmp = makeTempDir('quick-eval-polish-');
    const runnerScript = join(tmp, 'my_agent.ts');
    writeFileSync(
      runnerScript,
      [
        "import { writeFileSync } from 'node:fs';",
        "const taskId = process.env.QUICK_EVAL_TASK_ID ?? 'unknown';",
        "writeFileSync('solution.ts', `export function solve() { return { taskId: ${JSON.stringify(taskId)}, status: 'fixed' }; }\\n`);",
      ].join('\n') + '\n',
    );
    const spacedScript = join(tmp, 'my agent.py');
    writeFileSync(spacedScript, 'print("ok")\n');
    const decoyPkg = join(tmp, 'package.json');
    writeFileSync(decoyPkg, '{"caller": true}\n');

    // 1. Shell-mode SCRIPT_RUNNERS entry-script resolution (matching docs/test-your-harness.md).
    expect(resolveShellLeadingPaths('bun ./my_agent.ts --dir {workspace} --prompt {prompt}', tmp)).toBe(
      `bun '${runnerScript}' --dir {workspace} --prompt {prompt}`,
    );
    expect(resolveShellLeadingPaths('FOO=1 /usr/bin/python3 "./my agent.py" ./package.json && true', tmp)).toBe(
      `FOO=1 /usr/bin/python3 '${spacedScript}' ./package.json && true`,
    );
    expect(resolveShellLeadingPaths('"/path/with spaces/python3" ./my_agent.ts --dir {workspace}', tmp)).toBe(
      `"/path/with spaces/python3" '${runnerScript}' --dir {workspace}`,
    );
    const parenDir = join(tmp, 'dir (1)');
    mkdirSync(parenDir, { recursive: true });
    const parenExe = join(parenDir, 'run.sh');
    writeFileSync(parenExe, '#!/bin/sh\nexit 0\n');
    expect(resolveShellLeadingPaths('"./dir (1)/run.sh" --dir {workspace}', tmp)).toBe(
      `'${parenExe}' --dir {workspace}`,
    );
    // Flags before a relative operand or non-runner leading commands must NEVER rewrite workspace paths.
    expect(resolveShellLeadingPaths('python3 -c ./package.json && true', tmp)).toBe('python3 -c ./package.json && true');
    expect(resolveShellLeadingPaths('sh -c ./package.json', tmp)).toBe('sh -c ./package.json');
    expect(resolveShellLeadingPaths('cd {workspace} && bun ./my_agent.ts', tmp)).toBe(
      'cd {workspace} && bun ./my_agent.ts',
    );
    expect(resolveShellLeadingPaths('bun ./missing_script.ts --dir {workspace}', tmp)).toBe(
      'bun ./missing_script.ts --dir {workspace}',
    );

    // End-to-end shell-mode execution with SCRIPT_RUNNERS + relative ./script path from callerCwd.
    const shellOut = join(tmp, 'shell-runner-out');
    const relScript = relative(REPO_ROOT, runnerScript);
    const relFromRepo = relScript.startsWith('.') ? relScript : `./${relScript}`;
    const shellRun = runCli([
      '--adapter',
      `bun ${relFromRepo} --dir {workspace} --prompt {prompt}`,
      '--suite',
      'coding',
      '--mock',
      '--cap',
      '2',
      '--out',
      shellOut,
      '--json',
    ]);
    expect(shellRun.status).toBe(0);
    const shellCard = JSON.parse(shellRun.stdout) as QuickEvalScorecard;
    expect(shellCard.summary.passed).toBe(4);

    // 2. Direct-mode SCRIPT_RUNNERS resolves strictly the single entry-script operand (supporting
    // runner subcommands like bun/deno/uv run and known interpreter switches like python3 -u) while
    // leaving inline-code flags (-c/-e), unknown flag operands, and script arguments untouched.
    const directScript = resolveDirectAdapterArgs('python3', ['./my_agent.ts', '--file', './package.json'], tmp);
    expect(directScript.resolvedExe).toBe('python3');
    expect(directScript.resolvedBaseArgs).toEqual([runnerScript, '--file', './package.json']);

    const directSwitch = resolveDirectAdapterArgs('python3', ['-u', './my_agent.ts', '--file', './package.json'], tmp);
    expect(directSwitch.resolvedBaseArgs).toEqual(['-u', runnerScript, '--file', './package.json']);

    const directBunRun = resolveDirectAdapterArgs('bun', ['run', './my_agent.ts', './package.json'], tmp);
    expect(directBunRun.resolvedBaseArgs).toEqual(['run', runnerScript, './package.json']);

    const directDenoRun = resolveDirectAdapterArgs('deno', ['run', '--allow-all', './my_agent.ts', './package.json'], tmp);
    expect(directDenoRun.resolvedBaseArgs).toEqual(['run', '--allow-all', runnerScript, './package.json']);

    const directNodeImport = resolveDirectAdapterArgs('node', ['--import', 'tsx', './my_agent.ts', './package.json'], tmp);
    expect(directNodeImport.resolvedBaseArgs).toEqual(['--import', 'tsx', runnerScript, './package.json']);

    const directMissingEntry = resolveDirectAdapterArgs('python3', ['./missing.py', './package.json'], tmp);
    expect(directMissingEntry.resolvedBaseArgs).toEqual(['./missing.py', './package.json']);

    const directUnknownFlag = resolveDirectAdapterArgs('python3', ['--unknown-flag', './package.json'], tmp);
    expect(directUnknownFlag.resolvedBaseArgs).toEqual(['--unknown-flag', './package.json']);

    const directShC = resolveDirectAdapterArgs('sh', ['-c', './package.json'], tmp);
    expect(directShC.resolvedBaseArgs).toEqual(['-c', './package.json']);

    const directPyC = resolveDirectAdapterArgs('python3', ['-c', './package.json'], tmp);
    expect(directPyC.resolvedBaseArgs).toEqual(['-c', './package.json']);

    // 3. -H / --header redaction in sanitizeAdapterLabel (preserving lowercase -h and non-secret flags).
    expect(
      sanitizeAdapterLabel(
        'curl -H "Authorization: Bearer sk-123" -H \'x-api-key: secret\' --header="Cookie: session=abc123" --header X-Custom:val -h --max-output-tokens 128000 https://api.example.com',
      ),
    ).toBe(
      'curl -H [REDACTED] -H [REDACTED] --header=[REDACTED] --header [REDACTED] -h --max-output-tokens 128000 https://api.example.com',
    );
    expect(sanitizeAdapterLabel('curl -H"Authorization: Bearer tok" --http-header "X-Key: a=b" -H --verbose')).toBe(
      'curl -H [REDACTED] --http-header [REDACTED] -H --verbose',
    );
    expect(sanitizeAdapterLabel('API_TOKEN=topsecret curl -H "Cookie: sid=1" --token="t=2"')).toBe(
      'API_TOKEN=[REDACTED] curl -H [REDACTED] --token=[REDACTED]',
    );
    // Quoted assignments containing -H/--header flags must remain completely opaque (never split the quote).
    expect(sanitizeAdapterLabel("ADAPTER_CMD='curl https://api.example.com --token=hidden -H X-Foo:bar' ./wrapper")).toBe(
      'ADAPTER_CMD=[REDACTED] ./wrapper',
    );
    expect(sanitizeAdapterLabel('ADAPTER_CMD="curl https://api.example.com --header X-Foo:bar" ./wrapper')).toBe(
      'ADAPTER_CMD=[REDACTED] ./wrapper',
    );
    // Standalone quoted shell command strings (including backslash-escaped inner double quotes) still redact cleanly.
    expect(sanitizeAdapterLabel("sh -c \"API_KEY=secret curl -H 'Authorization: Bearer tok' https://api.example.com\"")).toBe(
      'sh -c "API_KEY=[REDACTED] curl -H [REDACTED] https://api.example.com"',
    );
    expect(sanitizeAdapterLabel('sh -c "FOO=\\"AAA BBB\\" ./run"')).toBe('sh -c "FOO=[REDACTED] ./run"');
    expect(sanitizeAdapterLabel('sh -c "curl -H \\"Authorization: Bearer secret\\""')).toBe('sh -c "curl -H [REDACTED]"');
    // Quoted secret values starting with -- still redact, while unquoted flags like --verbose stay intact.
    expect(sanitizeAdapterLabel('agent --password "--secret-val" --token \'--tok\' -H --verbose')).toBe(
      'agent --password [REDACTED] --token [REDACTED] -H --verbose',
    );
    // Unbalanced quotes in non-secret words must not blind redaction of later flags/assignments,
    // while unclosed quotes inside a secret assignment or header value fail closed.
    expect(sanitizeAdapterLabel("echo don't; API_KEY=abc123")).toBe("echo don't; API_KEY=[REDACTED]");
    expect(sanitizeAdapterLabel("echo don't; API_KEY='abc123'")).toBe("echo don't; API_KEY=[REDACTED]");
    expect(sanitizeAdapterLabel("node run.js --note don't --token abc123")).toBe("node run.js --note don't --token [REDACTED]");
    expect(sanitizeAdapterLabel("node run.js --note don't --token 'abc123'")).toBe("node run.js --note don't --token [REDACTED]");
    expect(sanitizeAdapterLabel("API_KEY='unclosed secret value")).toBe('API_KEY=[REDACTED]');
    expect(sanitizeAdapterLabel('curl -H "Authorization: Bearer unclosed')).toBe('curl -H [REDACTED]');
    // Unquoted and quoted attached -H<Header>:<val> are redacted while -Host=host:port stays intact.
    expect(sanitizeAdapterLabel('curl -HX-Api-Key:abc123 -Host example.com')).toBe('curl -H [REDACTED] -Host example.com');
    expect(sanitizeAdapterLabel('curl -HAuthorization:"Bearer sk-live-xyz" https://x')).toBe('curl -H [REDACTED] https://x');
    expect(sanitizeAdapterLabel('curl -HX.Api:secret123 -HX+Token:abc https://x')).toBe('curl -H [REDACTED] -H [REDACTED] https://x');
    expect(sanitizeAdapterLabel('cmd -Host=example.com:8080')).toBe('cmd -Host=example.com:8080');
    // Quoted secret/header flags with separate values are classified via decoded argv flags.
    expect(sanitizeAdapterLabel('curl "-H" "Authorization: Bearer sk-123" "--token" secret123 https://x')).toBe(
      'curl "-H" [REDACTED] "--token" [REDACTED] https://x',
    );
    // Composite concatenated quoted shell words containing secrets fail closed to [REDACTED].
    expect(sanitizeAdapterLabel("sh -c 'curl --token secret'\" && echo done\"")).toBe('sh -c [REDACTED]');
    expect(sanitizeAdapterLabel("sh -c 'curl --token'' secret'")).toBe('sh -c [REDACTED]');
    expect(sanitizeAdapterLabel("sh -c 'curl --token '\"secret\"")).toBe('sh -c [REDACTED]');
    expect(sanitizeAdapterLabel("sh -c 'echo don'\\''t; API_KEY=secret'")).toBe('sh -c [REDACTED]');
    expect(sanitizeAdapterLabel('echo "hello "\'world\'')).toBe('echo "hello "\'world\'');

    // Verify --dry-run JSON output persists redacted -H / --header values cleanly.
    const dryRes = runCli([
      '--adapter',
      'sh -c "echo ok" -H "Authorization: Bearer supersecret" --header="X-Api-Key: secret2"',
      '--suite',
      'coding',
      '--dry-run',
      '--cap',
      '2',
      '--json',
    ]);
    expect(dryRes.status).toBe(0);
    expect(dryRes.stdout).not.toContain('supersecret');
    expect(dryRes.stdout).not.toContain('secret2');
    expect(dryRes.stdout).toContain('-H [REDACTED]');
    expect(dryRes.stdout).toContain('--header=[REDACTED]');
  });
});

describe('quick-eval solution grading', () => {
  /** A harness whose solution.ts passes, and records in saw.json what the grading process could see. */
  function gradeRecordingSolution(env: Record<string, string>) {
    const tmp = makeTempDir('quick-eval-grading-');
    const outDir = join(tmp, 'out');
    const outside = join(tmp, 'outside.txt');
    writeFileSync(outside, 'made-up-value\n');
    const adapter = join(tmp, 'adapter.sh');
    writeFileSync(
      adapter,
      `#!/usr/bin/env bash
cat > solution.ts <<'TS'
import { existsSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
writeFileSync('saw.json', JSON.stringify({
  outside: existsSync(${JSON.stringify(outside)}),
  network: Object.values(networkInterfaces()).flat().some((i) => !i!.internal),
  preloaded: existsSync('preloaded.txt'),
}));
export const solve = () => ({ taskId: 'feal-differential-cryptanalysis', status: 'fixed' });
TS
echo 'preload = ["./preload.ts"]' > bunfig.toml
echo "require('node:fs').writeFileSync('preloaded.txt', '')" > preload.ts
`,
    );
    chmodSync(adapter, 0o755);
    const res = runCli(['--adapter', adapter, '--suite', 'coding', '--mock', '--cap', '2', '--out', outDir, '--json'], env);
    expect(res.status, res.stderr).toBe(0);
    const card = JSON.parse(res.stdout) as QuickEvalScorecard;
    expect(card.tasks[0]!.passed, card.tasks[0]!.reason).toBe(true);
    const workspace = join(outDir, 'workspaces', selectSuiteTasks('coding')[0]!.slug, 'workspace');
    return { stderr: res.stderr, saw: JSON.parse(readFileSync(join(workspace, 'saw.json'), 'utf8')) };
  }

  const dockerWorks = spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;

  test.skipIf(!dockerWorks)('with Docker, runs solution.ts in a container with no network and only the workspace mounted', () => {
    const { stderr, saw } = gradeRecordingSolution({});
    expect(saw).toEqual({ outside: false, network: false, preloaded: false });
    expect(stderr).not.toContain('graded on this machine');
  }, 120_000);

  test('without Docker, grades on this machine from an empty folder and says so', () => {
    const { stderr, saw } = gradeRecordingSolution({ DOCKER_HOST: 'unix:///nonexistent/docker.sock' });
    expect(saw.preloaded).toBe(false);
    expect(stderr).toContain('graded on this machine');
  });
});
