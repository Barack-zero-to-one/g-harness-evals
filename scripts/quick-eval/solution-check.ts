/**
 * Runs a finished task's solution.ts and reports what it returned.
 *
 * When Docker works, solution.ts runs in a throwaway container: no network, no environment from this process, and only
 * the task workspace mounted, at the same path as on the host. Without Docker it runs with the local Bun. Both start
 * outside the workspace with Bun's config and .env loading off, then switch to the workspace before importing it.
 */

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export const GRADER_IMAGE =
  'oven/bun:1.4.3-slim@sha256:14a223fa35747ec728bce300ef85888bc5f7958164d15bbba6a54b22b52a3288';
const CHECK_TIMEOUT_MS = 30_000;
const PULL_TIMEOUT_MS = 600_000;
const STARTED = 'QUICK_EVAL_CHECK_STARTED\n';
const BUN_ARGS = ['--no-env-file', '--config=/dev/null', '-'];

export type SolutionRunner = 'container' | 'local';

export type SolutionCheck =
  | { ran: true; status: number | null; stdout: string; stderr: string }
  | { ran: false; detail: string };

function runInContainer(workspaceDir: string, input: string) {
  const name = `quick-eval-grade-${randomBytes(6).toString('hex')}`;
  const user = process.getuid && process.getgid ? ['--user', `${process.getuid()}:${process.getgid()}`] : [];
  try {
    return spawnSync('docker', [
      'run', '--rm', '-i', '--init', '--name', name,
      '--network', 'none',
      ...user,
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges',
      '--memory', '2g',
      '--pids-limit', '512',
      '-v', `${workspaceDir}:${workspaceDir}`,
      '-w', '/',
      '-e', `HOME=${workspaceDir}`,
      '-e', `TMPDIR=${workspaceDir}`,
      '-e', 'TZ=UTC',
      GRADER_IMAGE,
      'bun', ...BUN_ARGS,
    ], { input, encoding: 'utf8', timeout: CHECK_TIMEOUT_MS, killSignal: 'SIGKILL' });
  } finally {
    spawnSync('docker', ['rm', '-f', name], { stdio: 'ignore', timeout: CHECK_TIMEOUT_MS });
  }
}

function runLocally(workspaceDir: string, input: string) {
  const startDir = mkdtempSync(join(tmpdir(), 'quick-eval-grade-'));
  try {
    return spawnSync(process.execPath, BUN_ARGS, {
      cwd: startDir,
      env: {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        HOME: workspaceDir,
        TMPDIR: workspaceDir,
        TZ: 'UTC',
      },
      input, encoding: 'utf8', timeout: CHECK_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
  } finally {
    rmSync(startDir, { recursive: true, force: true });
  }
}

/** `body` is JavaScript that sees the imported solution.ts as `mod`. */
export function runSolutionCheck(workspaceDir: string, body: string, runner: SolutionRunner): SolutionCheck {
  if (![dirname(workspaceDir), workspaceDir].every((dir) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())) {
    return { ran: true, status: 1, stdout: '', stderr: 'the task workspace is no longer a regular directory' };
  }
  const check = (runner === 'container' ? runInContainer : runLocally)(workspaceDir, [
    `import { writeSync } from 'node:fs';`,
    `writeSync(2, ${JSON.stringify(STARTED)});`,
    `process.chdir(${JSON.stringify(workspaceDir)});`,
    `const mod = await import(${JSON.stringify(join(workspaceDir, 'solution.ts'))});`,
    body,
    '',
  ].join('\n'));

  const stderr = check.stderr ?? '';
  const startedAt = stderr.indexOf(STARTED);
  if (startedAt < 0) {
    return { ran: false, detail: firstLine(stderr) || check.error?.message || `exit ${check.status}` };
  }
  return { ran: true, status: check.status, stdout: check.stdout ?? '', stderr: stderr.slice(startedAt + STARTED.length) };
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0]!.slice(0, 200);
}

/** Picks the container when Docker can grade a workspace under `dir` (downloading the image on first use), and says so when it can't. */
export function pickSolutionRunner(dir: string, notice: (text: string) => void = () => {}): SolutionRunner {
  const problem = containerProblem(dir, notice);
  if (problem === null) return 'container';
  notice(`quick-eval: no working Docker (${problem}), so solution.ts is graded on this machine`);
  return 'local';
}

function containerProblem(dir: string, notice: (text: string) => void): string | null {
  if (!Bun.which('docker')) return 'docker is not on PATH';
  if (spawnSync('docker', ['image', 'inspect', GRADER_IMAGE], { stdio: 'ignore', timeout: CHECK_TIMEOUT_MS }).status !== 0) {
    if (spawnSync('docker', ['info'], { stdio: 'ignore', timeout: CHECK_TIMEOUT_MS }).status !== 0) return 'docker info failed';
    notice('quick-eval: downloading the grading image (about 75 MB, first run only)');
    const pull = spawnSync('docker', ['pull', '-q', GRADER_IMAGE], { encoding: 'utf8', timeout: PULL_TIMEOUT_MS, killSignal: 'SIGKILL' });
    if (pull.status !== 0) return firstLine(pull.stderr ?? '') || 'docker pull failed';
  }

  const checkDir = join(dir, 'grader-check');
  const workspaceDir = join(checkDir, 'workspace');
  mkdirSync(workspaceDir, { recursive: true });
  try {
    writeFileSync(join(workspaceDir, 'solution.ts'), `export const solve = (): string => 'ready';\n`);
    const check = runSolutionCheck(workspaceDir, 'process.stdout.write(mod.solve());', 'container');
    if (!check.ran) return check.detail;
    return check.status === 0 && check.stdout === 'ready' ? null : firstLine(check.stderr) || `exit ${check.status}`;
  } finally {
    rmSync(checkDir, { recursive: true, force: true });
  }
}
