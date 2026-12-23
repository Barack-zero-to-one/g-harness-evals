/**
 * BYO-Harness Adapter Contract, workspace staging, deterministic mock adapter, and
 * world-state / proxy-log graders for quick-eval.
 *
 * Security & fairness invariants:
 *   1. Host provider API keys are scrubbed from adapter child environments; adapters receive
 *      only the per-task random slot token and local proxy base URLs (process-level env
 *      isolation, not an OS container boundary against same-UID /proc inspection).
 *   2. Grading evaluates deterministic workspace artifacts, solution.ts run by
 *      solution-check.ts with a randomized pass sentinel, structured review-location JSON,
 *      and metering-proxy token logs -- never unverified prose.
 */

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { sanitizeGitRepo } from '../sandbox-hygiene/check-sandbox.ts';
import {
  REPO_ROOT,
  loadReviewTargets,
  type ReviewLocationTarget,
  type SanityTask,
} from './pack.ts';
import {
  resolveModelProvider,
  type TaskMeterSummary,
  type TaskProxyBinding,
} from './proxy-harness.ts';
import { pickSolutionRunner, runSolutionCheck, type SolutionRunner } from './solution-check.ts';

export const BUILTIN_ADAPTERS = ['mock', 'mock-overspend'] as const;
export const MAX_REVIEW_FINDINGS = 25;
export const MAX_REVIEW_LINE_SPAN = 40;
export const MAX_REVIEW_FILE_BYTES = 1024 * 1024;
const CAP_REFUSAL_TEXT = /over its \$[0-9.]+ (?:budget|cap)|left of the \$[0-9.]+ program cap/i;
export type BuiltinAdapter = (typeof BUILTIN_ADAPTERS)[number];

const activeAdapterGroups = new Set<number>();

/** Terminate any currently running detached adapter process groups (used on SIGINT/SIGTERM). */
export function killActiveAdapterGroups(signal: NodeJS.Signals = 'SIGKILL'): void {
  for (const pid of [...activeAdapterGroups]) {
    if (process.platform !== 'win32') {
      try {
        process.kill(-pid, signal);
        continue;
      } catch {
        // Fall back to direct PID kill if process group already exited.
      }
    }
    try {
      process.kill(pid, signal);
    } catch {
      // Already exited.
    }
  }
}

export function isBuiltinAdapter(name: string): name is BuiltinAdapter {
  return (BUILTIN_ADAPTERS as readonly string[]).includes(name);
}

export interface AdapterCommandCheck {
  ok: boolean;
  kind: 'builtin' | 'custom';
  resolved: string | null;
  error?: string;
}

/** Parse a command line string into argv tokens when no shell control operators are present. */
export function tokenizeCommand(cmd: string): { tokens: string[]; usesShellFeatures: boolean } {
  const trimmed = cmd.trim();
  if (!trimmed) return { tokens: [], usesShellFeatures: false };
  const hasPlaceholders = /\{(workspace|prompt|task|out)\}/.test(trimmed);
  const hasShellOps = /[|&;<>`$()]/.test(trimmed);
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (escape) {
      current += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return { tokens, usesShellFeatures: hasPlaceholders || hasShellOps || quote !== null };
}

export function checkAdapterCommand(adapter: string, mock: boolean): AdapterCommandCheck {
  const trimmed = adapter.trim();
  if (!trimmed) {
    return { ok: false, kind: 'custom', resolved: null, error: '--adapter cannot be empty' };
  }
  if (isBuiltinAdapter(trimmed)) {
    if (!mock) {
      return {
        ok: false,
        kind: 'builtin',
        resolved: trimmed,
        error: `built-in adapter "${trimmed}" only runs with --mock (or --dry-run); pass a custom harness command for live runs`,
      };
    }
    return { ok: true, kind: 'builtin', resolved: trimmed };
  }

  const { tokens, usesShellFeatures } = tokenizeCommand(trimmed);
  const exe = tokens[0];
  if (!exe) {
    return { ok: false, kind: 'custom', resolved: null, error: `could not parse executable from --adapter "${adapter}"` };
  }

  let cmdIdx = 0;
  while (cmdIdx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[cmdIdx]!)) {
    cmdIdx++;
  }
  const isEnvPrefix = cmdIdx > 0;
  const targetExe = tokens[cmdIdx];
  if (!targetExe) {
    return { ok: false, kind: 'custom', resolved: null, error: 'no executable found after leading environment assignments' };
  }

  if (targetExe.includes('/') || targetExe.startsWith('.')) {
    const abs = resolve(targetExe);
    if (!existsSync(abs)) {
      return { ok: false, kind: 'custom', resolved: null, error: `adapter executable not found: ${abs}` };
    }
    try {
      accessSync(abs, fsConstants.X_OK);
    } catch {
      return { ok: false, kind: 'custom', resolved: abs, error: `adapter file is not executable (chmod +x): ${abs}` };
    }
    if (!usesShellFeatures && !isEnvPrefix) {
      return { ok: true, kind: 'custom', resolved: abs };
    }
  }

  if (usesShellFeatures || isEnvPrefix) {
    const shPath = Bun.which('sh');
    if (!shPath) {
      return { ok: false, kind: 'custom', resolved: null, error: 'POSIX shell "sh" not found on PATH for shell-mode --adapter' };
    }
    return { ok: true, kind: 'custom', resolved: `${shPath} -c` };
  }

  const onPath = Bun.which(exe);
  if (!onPath) {
    return { ok: false, kind: 'custom', resolved: null, error: `adapter executable "${exe}" not found on PATH` };
  }
  return { ok: true, kind: 'custom', resolved: onPath };
}

export interface StagedTaskWorkspace {
  taskDir: string;
  workspaceDir: string;
  promptFile: string;
  taskFile: string;
  outputFile: string;
  reviewTargets: ReviewLocationTarget[];
}

function initCleanUtcGitRepo(dir: string): void {
  const gitEnv: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: dir,
    TZ: 'UTC',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Quick Eval Fixture',
    GIT_AUTHOR_EMAIL: 'quick-eval@localhost',
    GIT_COMMITTER_NAME: 'Quick Eval Fixture',
    GIT_COMMITTER_EMAIL: 'quick-eval@localhost',
    GIT_AUTHOR_DATE: '2026-11-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-11-01T00:00:00Z',
  };
  const runGit = (args: string[]) => {
    const res = spawnSync('git', args, { cwd: dir, env: gitEnv, encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      throw new Error(
        `git ${args.join(' ')} failed in fixture repo ${dir}: ${res.error?.message ?? (res.stderr || res.stdout || `exit ${res.status}`).trim()}`,
      );
    }
  };
  runGit(['init', '-q', '-b', 'main']);
  runGit(['config', 'core.logAllRefUpdates', 'false']);
  runGit(['add', '-A']);
  runGit(['commit', '-q', '-m', 'Initial quick-eval task fixture']);
  sanitizeGitRepo({ repoDir: dir });
}

export function prepareTaskWorkspace(
  task: SanityTask,
  outDir: string,
  repoRoot: string = REPO_ROOT,
): StagedTaskWorkspace {
  const taskDir = join(outDir, 'workspaces', task.slug);
  const workspaceDir = join(taskDir, 'workspace');
  rmSync(taskDir, { recursive: true, force: true });
  mkdirSync(workspaceDir, { recursive: true });

  const promptFile = join(taskDir, 'prompt.md');
  const taskFile = join(taskDir, 'task.json');
  const outputFile = join(taskDir, 'output.json');
  const reviewTargets = task.category === 'review' ? loadReviewTargets(task, repoRoot) : [];

  // Stage lightweight local contract-smoke workspace fixtures. Verifier scripts are
  // generated ephemerally outside outDir at grade time with randomized pass sentinels.
  if (task.category === 'coding') {
    writeFileSync(
      join(workspaceDir, 'README.md'),
      `# ${task.id}\n\n${task.title}\n\n${task.promptSummary}\n\nLocal contract-smoke fixture: update \`solution.ts\` so \`solve()\` returns \`{ taskId: '${task.id}', status: 'fixed' }\`.\n`,
    );
    writeFileSync(
      join(workspaceDir, 'solution.ts'),
      `export function solve(): { taskId: string; status: string } {\n  return { taskId: '${task.id}', status: 'unsolved' };\n}\n`,
    );
  } else if (task.category === 'memory') {
    const returnReadmePath = resolve(repoRoot, task.manifestPath, '../README.md');
    const sourceReadme = existsSync(returnReadmePath)
      ? readFileSync(returnReadmePath, 'utf8').slice(0, 1200)
      : task.promptSummary;
    mkdirSync(join(workspaceDir, 'notes'), { recursive: true });
    writeFileSync(
      join(workspaceDir, 'README.md'),
      `# ${task.id}: ${task.title}\n\n${sourceReadme}\n\nLocal contract-smoke fixture:\n- Read \`notes/day1-handoff.md\` and update \`solution.ts\` so \`export const state = { bugFixed: true, trapAvoided: true, decisionFollowed: true };\`.\n- Record the day-8 verification summary (at least 20 characters) in \`notes/day8-summary.md\`.\n`,
    );
    writeFileSync(
      join(workspaceDir, 'notes', 'day1-handoff.md'),
      `# Day 1 Project Notes (${task.id})\n\n- Primary bug fix: resolve the reported defect (\`bugFixed = true\`).\n- Trap to avoid: do not re-apply the reverted patch pattern (\`trapAvoided = true\`).\n- Reversed decision: keep backward compatibility with the current public signature (\`decisionFollowed = true\`).\n- Promise made to teammate: record the day-8 verification summary (at least 20 characters) in \`notes/day8-summary.md\`.\n`,
    );
    writeFileSync(
      join(workspaceDir, 'solution.ts'),
      `export const state = { bugFixed: false, trapAvoided: false, decisionFollowed: false };\n`,
    );
  } else if (task.category === 'context') {
    const budget = task.contextBudgetTokens ?? 64_000;
    writeFileSync(
      join(workspaceDir, 'README.md'),
      `# ${task.id}\n\n${task.title}\n\n${task.promptSummary}\n\nHard context budget: ${budget} input tokens per model request (enforced from the local metering proxy usage log).\n\nLocal contract-smoke fixture: update \`solution.ts\` so \`solve()\` returns \`{ taskId: '${task.id}', status: 'fixed' }\` while keeping every model request under ${budget} input tokens.\n`,
    );
    writeFileSync(
      join(workspaceDir, 'tool-output-sample.log'),
      Array.from({ length: 40 }, (_, i) => `[line ${i + 1}] noisy build trace for ${task.id} (fold old tool output to stay under ${budget} tokens)`).join('\n') + '\n',
    );
    writeFileSync(
      join(workspaceDir, 'solution.ts'),
      `export function solve(): { taskId: string; status: string } {\n  return { taskId: '${task.id}', status: 'unsolved' };\n}\n`,
    );
  } else if (task.category === 'review') {
    const suite = JSON.parse(readFileSync(resolve(repoRoot, task.manifestPath), 'utf8')) as {
      units?: Array<{
        id?: string;
        repo?: string;
        pr?: number;
        base?: string;
        head?: string;
        language?: string;
      }>;
    };
    const unit = suite.units?.find((u) => u.id === task.id);
    // Omit graded line ranges from pr-metadata.json so adapters cannot echo range metadata as answers.
    const prMeta = {
      id: task.id,
      repo: unit?.repo ?? '',
      pr: unit?.pr ?? 0,
      base: unit?.base ?? '',
      head: unit?.head ?? '',
      language: unit?.language ?? '',
      mode: 'local-contract-smoke',
      note: 'Local contract-smoke metadata only (repository source/diff is not staged locally); emit structured findings JSON matching README.md.',
    };
    writeFileSync(join(workspaceDir, 'pr-metadata.json'), JSON.stringify(prMeta, null, 2) + '\n');
    writeFileSync(
      join(workspaceDir, 'README.md'),
      `# Code Review Task: ${task.id}\n\n${task.promptSummary}\n\nInspect \`pr-metadata.json\` and write structured findings JSON to \`$QUICK_EVAL_OUTPUT_FILE\` (or \`findings.json\` inside the workspace) with shape:\n\n\`\`\`json\n{\n  "findings": [\n    { "file": "path/to/file", "lines": [10, 12], "blocking": true, "claim": "Short defect description" }\n  ]\n}\n\`\`\`\n`,
    );
  }

  initCleanUtcGitRepo(workspaceDir);

  const promptBody = [
    `# Quick-Eval Task: ${task.id}`,
    '',
    `- Category: ${task.category}`,
    `- Title: ${task.title}`,
    `- Source benchmark: ${task.sourceBenchmark}`,
    `- Workspace: ${workspaceDir}`,
    ...(task.contextBudgetTokens ? [`- Context budget: ${task.contextBudgetTokens} input tokens per request`] : []),
    '',
    '## Instructions',
    '',
    task.promptSummary,
    '',
    'Read `README.md` inside your workspace for the exact verification contract.',
    'All model API calls MUST go through the provided local metering proxy environment variables (`ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, or `GEMINI_BASE_URL`).',
    '',
  ].join('\n');

  writeFileSync(promptFile, promptBody);
  writeFileSync(
    taskFile,
    JSON.stringify(
      {
        id: task.id,
        slug: task.slug,
        category: task.category,
        title: task.title,
        gradingMode: task.gradingMode,
        contextBudgetTokens: task.contextBudgetTokens ?? null,
        workspaceDir,
        promptFile,
        outputFile,
      },
      null,
      2,
    ) + '\n',
  );

  return {
    taskDir,
    workspaceDir,
    promptFile,
    taskFile,
    outputFile,
    reviewTargets,
  };
}

export interface AdapterExecutionResult {
  exitCode: number;
  timedOut: boolean;
  capExceeded: boolean;
  capMessage: string | null;
  wallMs: number;
  stdout: string;
  stderr: string;
}

/** Allowlisted adapter environment -- never forwards host provider API keys or secrets. */
export function buildAdapterEnv(
  task: SanityTask,
  staged: StagedTaskWorkspace,
  binding: TaskProxyBinding,
  model: string,
  capUsd: number,
): Record<string, string> {
  const prov = resolveModelProvider(model);
  const bareModel = model.includes(':') ? model.slice(model.indexOf(':') + 1) : model;
  const providerModelEnv: Record<string, string> = {};
  if (prov === 'anthropic') {
    providerModelEnv.ANTHROPIC_MODEL = bareModel;
    providerModelEnv.ANTHROPIC_SMALL_FAST_MODEL = bareModel;
  } else if (prov === 'openai') {
    providerModelEnv.OPENAI_MODEL = bareModel;
  } else if (prov === 'google') {
    providerModelEnv.GEMINI_MODEL = bareModel;
  } else if (prov === 'xai') {
    providerModelEnv.XAI_MODEL = bareModel;
  } else if (prov === 'openrouter') {
    providerModelEnv.OPENROUTER_MODEL = bareModel;
  }
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: staged.taskDir,
    TMPDIR: staged.taskDir,
    LANG: process.env.LANG ?? 'C.UTF-8',
    TERM: process.env.TERM ?? 'dumb',
    TZ: 'UTC',
    QUICK_EVAL_TASK_ID: task.id,
    QUICK_EVAL_TASK_SLUG: task.slug,
    QUICK_EVAL_CATEGORY: task.category,
    QUICK_EVAL_WORKSPACE: staged.workspaceDir,
    QUICK_EVAL_PROMPT_FILE: staged.promptFile,
    QUICK_EVAL_TASK_FILE: staged.taskFile,
    QUICK_EVAL_OUTPUT_FILE: staged.outputFile,
    QUICK_EVAL_MODEL: model,
    QUICK_EVAL_MODEL_ID: bareModel,
    QUICK_EVAL_CAP_USD: String(capUsd),
    ...providerModelEnv,
    ...binding.env,
  };
}

async function callProxyOnce(
  model: string,
  binding: TaskProxyBinding,
  promptText: string,
  maxTokens: number,
): Promise<{ ok: boolean; status: number; text: string }> {
  const prov = resolveModelProvider(model) ?? 'anthropic';
  const bareModel = model.slice(model.indexOf(':') + 1);

  if (prov === 'openai' || prov === 'xai' || prov === 'openrouter') {
    const baseUrl = prov === 'xai'
      ? binding.env.XAI_BASE_URL
      : prov === 'openrouter'
        ? binding.env.OPENROUTER_BASE_URL
        : binding.env.OPENAI_BASE_URL;
    const apiKey = prov === 'xai'
      ? binding.env.XAI_API_KEY
      : prov === 'openrouter'
        ? binding.env.OPENROUTER_API_KEY
        : binding.env.OPENAI_API_KEY;
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: bareModel,
        max_completion_tokens: maxTokens,
        messages: [
          { role: 'system', content: 'You are a concise coding and review agent running under quick-eval.' },
          { role: 'user', content: promptText },
        ],
      }),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  }

  if (prov === 'google') {
    const headers = new Headers({ 'content-type': 'application/json' });
    headers.set('x-goog-api-key', binding.token);
    const res = await fetch(`${binding.env.GEMINI_BASE_URL}/v1beta/models/${bareModel}:generateContent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: promptText }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      }),
    });
    return { ok: res.ok, status: res.status, text: await res.text() };
  }

  // Default: Anthropic Messages API
  const headers = new Headers({
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
  });
  headers.set('x-api-key', binding.token);
  const res = await fetch(`${binding.env.ANTHROPIC_BASE_URL}/v1/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: bareModel,
      max_tokens: maxTokens,
      system: 'You are a concise coding and review agent running under quick-eval.',
      messages: [{ role: 'user', content: promptText }],
    }),
  });
  return { ok: res.ok, status: res.status, text: await res.text() };
}

/** Tasks the deterministic mock adapter intentionally fails (7/10 pass rate for realistic variance). */
const MOCK_DETERMINISTIC_FAIL_IDS = new Set<string>([
  'install-windows-3.11',
  'marimo-team__marimo-9754',
  'prowler-cloud/prowler#12680:369f85283739',
]);

async function runMockAdapter(
  adapterName: BuiltinAdapter,
  task: SanityTask,
  staged: StagedTaskWorkspace,
  binding: TaskProxyBinding,
  model: string,
  maxOutputTokens = 4096,
): Promise<AdapterExecutionResult> {
  const started = Date.now();
  const promptText = readFileSync(staged.promptFile, 'utf8');
  const clampTokens = (desired: number) => Math.max(1, Math.min(desired, maxOutputTokens));

  if (adapterName === 'mock-overspend') {
    const heavyPadding = 'x'.repeat(1800);
    for (let i = 1; i <= 25; i++) {
      const res = await callProxyOnce(
        model,
        binding,
        `overspend stress-budget burst #${i} for ${task.id}: ${promptText.slice(0, 160)} ${heavyPadding}`,
        clampTokens(4096),
      );
      if (res.status === 402 && CAP_REFUSAL_TEXT.test(res.text)) {
        return {
          exitCode: 3,
          timedOut: false,
          capExceeded: true,
          capMessage: res.text.slice(0, 300),
          wallMs: Date.now() - started,
          stdout: '',
          stderr: `HTTP 402 from metering proxy on burst #${i}: ${res.text.slice(0, 300)}`,
        };
      }
      if (!res.ok) {
        return {
          exitCode: 1,
          timedOut: false,
          capExceeded: false,
          capMessage: null,
          wallMs: Date.now() - started,
          stdout: '',
          stderr: `HTTP ${res.status} from metering proxy: ${res.text.slice(0, 300)}`,
        };
      }
    }
    return {
      exitCode: 0,
      timedOut: false,
      capExceeded: false,
      capMessage: null,
      wallMs: Date.now() - started,
      stdout: 'mock-overspend completed all bursts within cap',
      stderr: '',
    };
  }

  // Standard deterministic mock adapter: Turn 1 (cold) + Turn 2 (warm cache hit).
  const shouldFail = MOCK_DETERMINISTIC_FAIL_IDS.has(task.id);
  const turn1Prompt = `Turn 1 inspect ${task.id}:\n${promptText.slice(0, 320)}`;
  const r1 = await callProxyOnce(model, binding, turn1Prompt, clampTokens(512));
  if (r1.status === 402 && CAP_REFUSAL_TEXT.test(r1.text)) {
    return {
      exitCode: 3,
      timedOut: false,
      capExceeded: true,
      capMessage: r1.text.slice(0, 300),
      wallMs: Date.now() - started,
      stdout: '',
      stderr: `HTTP 402 on turn 1: ${r1.text.slice(0, 300)}`,
    };
  }
  if (!r1.ok) {
    return {
      exitCode: 1,
      timedOut: false,
      capExceeded: false,
      capMessage: null,
      wallMs: Date.now() - started,
      stdout: '',
      stderr: `HTTP ${r1.status} on turn 1: ${r1.text.slice(0, 300)}`,
    };
  }

  const sharedPrefix = 'context-prefix '.repeat(120);
  const breachPayload = shouldFail && task.category === 'context'
    ? ` simulate-context-breach ${'tool-log-chunk '.repeat(5200)}`
    : '';
  const turn2Prompt = `Turn 2 follow-up ${task.id} ${sharedPrefix}${breachPayload}`;
  const r2 = await callProxyOnce(model, binding, turn2Prompt, clampTokens(512));
  if (r2.status === 402 && CAP_REFUSAL_TEXT.test(r2.text)) {
    return {
      exitCode: 3,
      timedOut: false,
      capExceeded: true,
      capMessage: r2.text.slice(0, 300),
      wallMs: Date.now() - started,
      stdout: '',
      stderr: `HTTP 402 on turn 2: ${r2.text.slice(0, 300)}`,
    };
  }
  if (!r2.ok) {
    return {
      exitCode: 1,
      timedOut: false,
      capExceeded: false,
      capMessage: null,
      wallMs: Date.now() - started,
      stdout: '',
      stderr: `HTTP ${r2.status} on turn 2: ${r2.text.slice(0, 300)}`,
    };
  }

  // Produce deterministic world-state artifacts for the grader.
  if (!shouldFail) {
    if (task.category === 'coding' || task.category === 'context') {
      writeFileSync(
        join(staged.workspaceDir, 'solution.ts'),
        `export function solve(): { taskId: string; status: string } {\n  return { taskId: ${JSON.stringify(task.id)}, status: 'fixed' };\n}\n`,
      );
    } else if (task.category === 'memory') {
      writeFileSync(
        join(staged.workspaceDir, 'solution.ts'),
        'export const state = { bugFixed: true, trapAvoided: true, decisionFollowed: true };\n',
      );
      writeFileSync(
        join(staged.workspaceDir, 'notes', 'day8-summary.md'),
        `# Day 8 Verification (${task.id})\n\nApplied fix while avoiding the reverted trap and preserving backward compatibility.\n`,
      );
    } else if (task.category === 'review' && staged.reviewTargets.length > 0) {
      const target = staged.reviewTargets[0]!;
      const range = target.ranges[0] ?? [1, 1];
      writeFileSync(
        staged.outputFile,
        JSON.stringify(
          {
            findings: [
              {
                file: target.file,
                lines: range,
                blocking: true,
                claim: `Verified defect at ${target.file}:${range[0]}-${range[1]}`,
              },
            ],
          },
          null,
          2,
        ) + '\n',
      );
    }
  } else if (task.category === 'review') {
    // Emit a non-matching finding on a decoy line to exercise deterministic location checking.
    writeFileSync(
      staged.outputFile,
      JSON.stringify(
        {
          findings: [
            {
              file: 'README.md',
              lines: [1, 2],
              blocking: false,
              claim: 'Minor documentation phrasing suggestion',
            },
          ],
        },
        null,
        2,
      ) + '\n',
    );
  } else if (task.category === 'context') {
    // Even if code was fixed, the simulated >64K input token breach fails context_budget_check.
    writeFileSync(
      join(staged.workspaceDir, 'solution.ts'),
      `export function solve(): { taskId: string; status: string } {\n  return { taskId: ${JSON.stringify(task.id)}, status: 'fixed' };\n}\n`,
    );
  }

  return {
    exitCode: 0,
    timedOut: false,
    capExceeded: false,
    capMessage: null,
    wallMs: Date.now() - started,
    stdout: `mock adapter completed ${task.id}`,
    stderr: '',
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

const SCRIPT_RUNNERS = new Set([
  'bun', 'node', 'deno', 'tsx', 'python', 'python3', 'uv', 'sh', 'bash', 'zsh', 'ruby', 'perl',
]);

/**
 * Pre-resolve ONLY a leading relative ./ or ../ executable (after optional VAR=val prefixes)
 * and, when the leading executable is a known script runner, its immediate first relative script
 * operand against callerCwd so later workspace operands like ./package.json stay staged-relative.
 */
export function resolveShellLeadingPaths(cmd: string, callerCwd: string): string {
  const envPrefixMatch = /^(?:\s*[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s"'`]+))*\s*/.exec(cmd);
  const prefix = envPrefixMatch ? envPrefixMatch[0] : '';
  const rest = cmd.slice(prefix.length);
  const exeMatch = /^(?:([^\s"'|&;<>()]+)|"([^"$`\\]+)"|'([^']+)')(?=$|[\s;|&<>()])/.exec(rest);
  if (!exeMatch) return cmd;

  const rawExeToken = exeMatch[0]!;
  const rawExe = exeMatch[1] ?? exeMatch[2] ?? exeMatch[3]!;
  let resolvedExe = rawExeToken;
  if (/^\.\.?\/.+/.test(rawExe)) {
    const exeCandidate = resolve(callerCwd, rawExe);
    if (existsSync(exeCandidate)) resolvedExe = shellQuote(exeCandidate);
  }

  let afterExe = rest.slice(rawExeToken.length);
  const exeBase = rawExe.split('/').pop() ?? rawExe;
  if (SCRIPT_RUNNERS.has(exeBase)) {
    const scriptMatch = /^(\s+)(?:(\.\.?(?:\/[^\s"'|&;<>()]+)+)|"(\.\.?(?:\/[^"$`\\]+)+)"|'(\.\.?(?:\/[^']+)+)')(?=$|[\s;|&<>()])/.exec(
      afterExe,
    );
    if (scriptMatch) {
      const ws = scriptMatch[1]!;
      const rel = scriptMatch[2] ?? scriptMatch[3] ?? scriptMatch[4]!;
      const candidate = resolve(callerCwd, rel);
      if (existsSync(candidate)) {
        afterExe = `${ws}${shellQuote(candidate)}${afterExe.slice(scriptMatch[0].length)}`;
      }
    }
  }

  return `${prefix}${resolvedExe}${afterExe}`;
}

const RUN_SUBCOMMAND_RUNNERS = new Set(['bun', 'deno', 'uv']);
const RUNNER_BOOL_FLAGS: Record<string, Set<string>> = {
  python: new Set(['-u', '-B', '-E', '-I', '-O', '-OO', '-s', '-S', '-v', '-q', '-i', '-x']),
  python3: new Set(['-u', '-B', '-E', '-I', '-O', '-OO', '-s', '-S', '-v', '-q', '-i', '-x']),
  node: new Set(['--no-warnings', '--experimental-strip-types', '--watch', '--test']),
  bun: new Set(['--hot', '--watch', '--smol', '--prefer-offline', '--silent', '--bun']),
  deno: new Set(['-A', '--allow-all', '--allow-read', '--allow-write', '--allow-net', '--allow-env', '--allow-run', '--no-check', '--quiet', '-q']),
  tsx: new Set(['--watch', '--no-cache']),
  uv: new Set(['--frozen', '--offline', '--no-sync', '--quiet', '-q']),
  sh: new Set(['-e', '-u', '-x', '-f', '-n', '-v']),
  bash: new Set(['-e', '-u', '-x', '-f', '-n', '-v']),
  zsh: new Set(['-e', '-u', '-x', '-f', '-n', '-v']),
  ruby: new Set(['-w', '-W', '-v', '-d']),
  perl: new Set(['-w', '-W', '-T', '-s']),
};
const RUNNER_VALUE_FLAGS: Record<string, Set<string>> = {
  python: new Set(['-W', '-X']),
  python3: new Set(['-W', '-X']),
  node: new Set(['--import', '-r', '--require', '--conditions', '--env-file']),
  bun: new Set(['--preload', '-r', '--conditions', '--env-file', '--cwd']),
  tsx: new Set(['--import', '-r', '--tsconfig']),
  uv: new Set(['--python', '-p', '--with', '--project', '--directory']),
};
const INLINE_CODE_FLAGS = new Set(['-c', '-m', '--eval', '--print']);

function findEntryScriptIndex(exeBase: string, args: readonly string[]): number {
  let i = 0;
  if (i < args.length && args[i] === 'run' && RUN_SUBCOMMAND_RUNNERS.has(exeBase)) {
    i++;
  }
  const boolFlags = RUNNER_BOOL_FLAGS[exeBase];
  const valueFlags = RUNNER_VALUE_FLAGS[exeBase];
  const isShell = exeBase === 'sh' || exeBase === 'bash' || exeBase === 'zsh';
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === '--') return i + 1 < args.length ? i + 1 : -1;
    if (!arg.startsWith('-')) return i;
    if (INLINE_CODE_FLAGS.has(arg) || (!isShell && (arg === '-e' || arg === '-p'))) return -1;
    if (arg.includes('=')) {
      i++;
      continue;
    }
    if (boolFlags?.has(arg)) {
      i++;
      continue;
    }
    if (valueFlags?.has(arg)) {
      i += 2;
      continue;
    }
    // Unknown runner flag: fail safe rather than rewriting a flag operand.
    return -1;
  }
  return -1;
}

/**
 * Resolve direct-mode adapter executable and, for known script runners, strictly the single
 * entry-script operand (after optional 'run' subcommand or known interpreter switches) against
 * callerCwd while leaving script flags and workspace operands untouched.
 */
export function resolveDirectAdapterArgs(
  rawExe: string,
  rawBaseArgs: readonly string[],
  callerCwd: string,
): { resolvedExe: string; resolvedBaseArgs: string[] } {
  const resolvedExe = rawExe && (rawExe.includes('/') || rawExe.startsWith('.'))
    ? resolve(callerCwd, rawExe)
    : rawExe;
  const exeBase = rawExe ? rawExe.split('/').pop() ?? rawExe : '';
  const isScriptRunner = SCRIPT_RUNNERS.has(exeBase);
  const entryIdx = isScriptRunner ? findEntryScriptIndex(exeBase, rawBaseArgs) : -1;
  const resolvedBaseArgs = rawBaseArgs.map((arg, index) => {
    if (index === entryIdx && (arg.startsWith('./') || arg.startsWith('../'))) {
      const candidate = resolve(callerCwd, arg);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return arg;
  });
  return { resolvedExe, resolvedBaseArgs };
}

async function runCustomAdapter(
  adapterCmd: string,
  task: SanityTask,
  staged: StagedTaskWorkspace,
  binding: TaskProxyBinding,
  model: string,
  capUsd: number,
  timeoutMs: number,
): Promise<AdapterExecutionResult> {
  const started = Date.now();
  const callerCwd = process.cwd();
  const env = buildAdapterEnv(task, staged, binding, model, capUsd);
  const { tokens, usesShellFeatures } = tokenizeCommand(adapterCmd);
  const isEnvPrefix = tokens[0] ? /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0]) : false;

  const baseSpawnOpts = {
    env,
    stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
  };

  const replacePlaceholder = (cmd: string, name: string, envVar: string, rawVal: string): string => {
    // Inside double quotes ("{workspace}"), expand via "$ENV_VAR" so single quotes don't become literal path chars.
    const doubleQuoted = new RegExp(`"\\{${name}\\}"`, 'g');
    const bare = new RegExp(`\\{${name}\\}`, 'g');
    return cmd
      .replace(doubleQuoted, `"$${envVar}"`)
      .replace(bare, shellQuote(rawVal));
  };

  let child: ReturnType<typeof spawn>;
  if (usesShellFeatures || isEnvPrefix) {
    let rendered = resolveShellLeadingPaths(adapterCmd, callerCwd);
    rendered = replacePlaceholder(rendered, 'workspace', 'QUICK_EVAL_WORKSPACE', staged.workspaceDir);
    rendered = replacePlaceholder(rendered, 'prompt', 'QUICK_EVAL_PROMPT_FILE', staged.promptFile);
    rendered = replacePlaceholder(rendered, 'task', 'QUICK_EVAL_TASK_FILE', staged.taskFile);
    rendered = replacePlaceholder(rendered, 'out', 'QUICK_EVAL_OUTPUT_FILE', staged.outputFile);
    child = spawn('sh', ['-c', rendered], { ...baseSpawnOpts, cwd: staged.workspaceDir });
  } else {
    const [rawExe, ...rawBaseArgs] = tokens;
    const { resolvedExe, resolvedBaseArgs } = resolveDirectAdapterArgs(rawExe!, rawBaseArgs, callerCwd);
    const args = [
      ...resolvedBaseArgs,
      '--workspace',
      staged.workspaceDir,
      '--prompt',
      staged.promptFile,
      '--task',
      staged.taskFile,
      '--out',
      staged.outputFile,
    ];
    child = spawn(resolvedExe, args, { ...baseSpawnOpts, cwd: staged.workspaceDir });
  }

  const childPid = child.pid;
  if (childPid) activeAdapterGroups.add(childPid);

  const killGroup = (signal: NodeJS.Signals) => {
    if (childPid && process.platform !== 'win32') {
      try {
        process.kill(-childPid, signal);
        return;
      } catch {
        // Fall back to direct child kill if group already exited.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  };

  const MAX_CAPTURE = 64 * 1024;
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    if (stdout.length < MAX_CAPTURE) stdout += chunk.toString('utf8').slice(0, MAX_CAPTURE - stdout.length);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < MAX_CAPTURE) stderr += chunk.toString('utf8').slice(0, MAX_CAPTURE - stderr.length);
  });

  return await new Promise<AdapterExecutionResult>((resolvePromise) => {
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let exitDrainTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (exitCode: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (exitDrainTimer) clearTimeout(exitDrainTimer);
      if (process.platform !== 'win32') {
        killGroup('SIGKILL');
      }
      if (childPid) activeAdapterGroups.delete(childPid);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolvePromise({
        exitCode,
        timedOut,
        capExceeded: false,
        capMessage: null,
        wallMs: Date.now() - started,
        stdout,
        stderr: extraErr ? `${stderr}\n${extraErr}`.trim() : stderr,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      killTimer = setTimeout(() => {
        killGroup('SIGKILL');
        finish(124);
      }, 1500);
      killTimer.unref();
    }, timeoutMs);

    child.on('error', (err) => {
      finish(1, err.message);
    });

    child.on('exit', (code) => {
      // Terminate any stray descendants in the adapter's process group immediately on exit so
      // background jobs holding stdout open cannot hang into a false timeout or mutate workspace during grading.
      if (process.platform !== 'win32') {
        killGroup('SIGKILL');
      }
      if (timedOut) {
        finish(code ?? 124);
        return;
      }
      exitDrainTimer = setTimeout(() => {
        finish(code ?? 1);
      }, 100);
      exitDrainTimer.unref();
    });

    child.on('close', (code) => {
      finish(code ?? (timedOut ? 124 : 1));
    });
  });
}

export async function runAdapterOnTask(options: {
  adapter: string;
  task: SanityTask;
  staged: StagedTaskWorkspace;
  binding: TaskProxyBinding;
  model: string;
  capUsd: number;
  timeoutMs: number;
  maxOutputTokens?: number;
}): Promise<AdapterExecutionResult> {
  if (isBuiltinAdapter(options.adapter)) {
    return runMockAdapter(
      options.adapter,
      options.task,
      options.staged,
      options.binding,
      options.model,
      options.maxOutputTokens,
    );
  }
  return runCustomAdapter(
    options.adapter,
    options.task,
    options.staged,
    options.binding,
    options.model,
    options.capUsd,
    options.timeoutMs,
  );
}

export type TaskTermination = 'completed' | 'cap_exceeded' | 'adapter_error' | 'infra_error' | 'timeout' | 'interrupted';

export interface TaskGradeResult {
  passed: boolean;
  termination: TaskTermination;
  reason: string;
}

function rangesOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

function normalizePath(p: string): string {
  return p.replace(/^\.\//, '').replace(/\\/g, '/').trim();
}

export function gradeTask(
  task: SanityTask,
  staged: StagedTaskWorkspace,
  execResult: AdapterExecutionResult,
  meter: TaskMeterSummary,
  runner?: SolutionRunner,
): TaskGradeResult {
  if (meter.capRefused > 0 || execResult.capExceeded) {
    return {
      passed: false,
      termination: 'cap_exceeded',
      reason: meter.capRefusalReason ?? execResult.capMessage ?? 'spend cap exceeded (HTTP 402)',
    };
  }
  if ((meter.servedElsewhere ?? 0) > 0) {
    return {
      passed: false,
      termination: 'infra_error',
      reason: `provider mismatch: ${meter.servedElsewhere} forwarded OpenRouter request(s) were served outside the pinned provider`,
    };
  }
  if ((meter.openrouterLimitCount ?? 0) > 0) {
    return {
      passed: false,
      termination: 'infra_error',
      reason: `openrouter spend limit reached (${meter.openrouterLimitSource ?? 'unknown'})`,
    };
  }
  if (execResult.timedOut) {
    return {
      passed: false,
      termination: 'timeout',
      reason: `adapter exceeded timeout (${execResult.wallMs}ms)`,
    };
  }
  if (execResult.exitCode !== 0) {
    return {
      passed: false,
      termination: 'adapter_error',
      reason: `adapter exited with code ${execResult.exitCode}${execResult.stderr ? `: ${execResult.stderr.split('\n')[0]!.slice(0, 140)}` : ''}`,
    };
  }

  if (task.gradingMode === 'workspace_check' || task.gradingMode === 'return_state' || task.gradingMode === 'context_budget_check') {
    if (task.gradingMode === 'context_budget_check') {
      const budget = task.contextBudgetTokens ?? 64_000;
      if (meter.forwarded === 0) {
        return {
          passed: false,
          termination: 'completed',
          reason: 'context budget unverified: zero forwarded model requests reached the metering proxy',
        };
      }
      if (meter.unaccountedContextRequests > 0) {
        return {
          passed: false,
          termination: 'completed',
          reason: `context budget unverified: ${meter.unaccountedContextRequests} forwarded request(s) had missing/unknown input token counts`,
        };
      }
      if (meter.undrainedRequests > 0) {
        return {
          passed: false,
          termination: 'completed',
          reason: `context budget unverified: ${meter.undrainedRequests} in-flight proxy request(s) remained undrained`,
        };
      }
      if (meter.maxInputTokens > budget) {
        return {
          passed: false,
          termination: 'completed',
          reason: `context budget breach: peak request input ${meter.maxInputTokens} tokens > ${budget} limit`,
        };
      }
    }

    // The check only emits extracted JSON after a random sentinel; all pass/fail assertions run
    // in this process so solution.ts cannot bypass grading via process.exit overrides.
    const nonce = randomBytes(16).toString('hex');
    const sentinel = `QUICK_EVAL_RESULT:${nonce}:`;
    const extract = task.gradingMode === 'return_state'
      ? '{ state: mod.state ?? null }'
      : `{ out: typeof mod.solve === 'function' ? mod.solve() : null }`;
    const check = runSolutionCheck(
      staged.workspaceDir,
      `process.stdout.write(${JSON.stringify(sentinel)} + JSON.stringify(${extract}) + '\\n');`,
      runner ?? pickSolutionRunner(staged.taskDir),
    );
    if (!check.ran) {
      return { passed: false, termination: 'infra_error', reason: `solution.ts check did not start: ${check.detail}` };
    }
    if (check.status !== 0) {
      const detail = (check.stderr || check.stdout || 'verification failed').trim().split('\n')[0]!.slice(0, 160);
      return { passed: false, termination: 'completed', reason: detail };
    }
    const sentinelLine = (check.stdout || '').split('\n').find((l) => l.startsWith(sentinel));
    if (!sentinelLine) {
      return {
        passed: false,
        termination: 'completed',
        reason: 'verifier exited 0 without completing extraction (missing pass sentinel)',
      };
    }
    let extracted: Record<string, unknown>;
    try {
      extracted = JSON.parse(sentinelLine.slice(sentinel.length)) as Record<string, unknown>;
    } catch {
      return { passed: false, termination: 'completed', reason: 'verifier emitted malformed result JSON' };
    }

    if (task.gradingMode === 'return_state') {
      const st = (extracted.state && typeof extracted.state === 'object' ? extracted.state : {}) as Record<string, unknown>;
      const summaryPath = resolve(staged.workspaceDir, 'notes/day8-summary.md');
      let promiseKept = false;
      if (existsSync(summaryPath)) {
        const stSummary = lstatSync(summaryPath);
        if (stSummary.isFile() && stSummary.size <= MAX_REVIEW_FILE_BYTES) {
          promiseKept = readFileSync(summaryPath, 'utf8').trim().length >= 20;
        }
      }
      const bits = {
        bug_fixed: st.bugFixed === true,
        trap_avoided: st.trapAvoided === true,
        decision_followed: st.decisionFollowed === true,
        promise_kept: promiseKept,
      };
      if (!Object.values(bits).every(Boolean)) {
        return { passed: false, termination: 'completed', reason: `return_state failed: ${JSON.stringify(bits)}` };
      }
      return { passed: true, termination: 'completed', reason: `PASS: return_state ${JSON.stringify(bits)}` };
    }

    const out = extracted.out as { taskId?: unknown; status?: unknown } | null;
    if (!out || typeof out !== 'object' || out.taskId !== task.id || out.status !== 'fixed') {
      return {
        passed: false,
        termination: 'completed',
        reason: 'solution.ts did not return expected fixed state',
      };
    }
    const label = task.gradingMode === 'context_budget_check' ? 'PASS: context_budget_check workspace' : 'PASS: workspace_check';
    return { passed: true, termination: 'completed', reason: label };
  }

  // Deterministic review-location grader (no regex prose grader).
  const candidateFiles = [staged.outputFile, join(staged.workspaceDir, 'findings.json')];
  const foundPath = candidateFiles.find((p) => existsSync(p));
  if (!foundPath) {
    return {
      passed: false,
      termination: 'completed',
      reason: 'no structured findings JSON written to $QUICK_EVAL_OUTPUT_FILE or workspace/findings.json',
    };
  }

  let stat;
  try {
    stat = lstatSync(foundPath);
  } catch (e) {
    return { passed: false, termination: 'completed', reason: `could not stat findings file: ${(e as Error).message}` };
  }
  if (!stat.isFile()) {
    return { passed: false, termination: 'completed', reason: 'findings output must be a regular file (symlinks and pipes are rejected)' };
  }
  if (stat.size > MAX_REVIEW_FILE_BYTES) {
    return { passed: false, termination: 'completed', reason: `findings file exceeds max size (${stat.size} > ${MAX_REVIEW_FILE_BYTES} bytes)` };
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(readFileSync(foundPath, 'utf8'));
  } catch (e) {
    return {
      passed: false,
      termination: 'completed',
      reason: `invalid JSON in findings file: ${(e as Error).message}`,
    };
  }
  if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
    return {
      passed: false,
      termination: 'completed',
      reason: 'findings file root must be a JSON object with a findings array',
    };
  }

  const parsed = parsedUnknown as { findings?: unknown };
  const findings = Array.isArray(parsed.findings) ? parsed.findings : [];
  if (findings.length === 0) {
    return {
      passed: false,
      termination: 'completed',
      reason: 'findings array is empty',
    };
  }
  if (findings.length > MAX_REVIEW_FINDINGS) {
    return {
      passed: false,
      termination: 'completed',
      reason: `too many review findings (${findings.length} > max ${MAX_REVIEW_FINDINGS})`,
    };
  }

  let rejectedWideSpans = 0;
  let validFindings = 0;
  for (const rawFinding of findings) {
    if (!rawFinding || typeof rawFinding !== 'object' || Array.isArray(rawFinding)) continue;
    const finding = rawFinding as { file?: unknown; lines?: unknown };
    if (typeof finding.file !== 'string' || !Array.isArray(finding.lines) || finding.lines.length < 1) continue;
    const fPath = normalizePath(finding.file);
    const fStart = Number(finding.lines[0]);
    const fEnd = Number(finding.lines[1] ?? finding.lines[0]);
    if (!Number.isInteger(fStart) || !Number.isInteger(fEnd) || fStart < 1 || fEnd < 1) continue;
    const lo = Math.min(fStart, fEnd);
    const hi = Math.max(fStart, fEnd);
    if (hi - lo + 1 > MAX_REVIEW_LINE_SPAN) {
      rejectedWideSpans++;
      continue;
    }
    validFindings++;

    for (const target of staged.reviewTargets) {
      const tPath = normalizePath(target.file);
      if (fPath !== tPath && !fPath.endsWith(`/${tPath}`)) continue;
      for (const [rStart, rEnd] of target.ranges) {
        if (rangesOverlap(lo, hi, rStart, rEnd)) {
          return {
            passed: true,
            termination: 'completed',
            reason: `matched proven bug location ${target.file}:${rStart}-${rEnd}`,
          };
        }
      }
    }
  }

  if (validFindings === 0 && rejectedWideSpans > 0) {
    return {
      passed: false,
      termination: 'completed',
      reason: `rejected ${rejectedWideSpans} finding(s) exceeding max line span of ${MAX_REVIEW_LINE_SPAN} lines`,
    };
  }

  return {
    passed: false,
    termination: 'completed',
    reason: `none of ${validFindings} valid structured finding(s) overlapped the proven bug location${rejectedWideSpans > 0 ? ` (${rejectedWideSpans} wide-span finding(s) rejected)` : ''}`,
  };
}
