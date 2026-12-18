import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { GIT_ENV, git } from '../../scripts/review-bugs/git.ts';
import type { FixtureFile } from './types.ts';

export interface GitGuardDecision {
  allowed: boolean;
  reason: string | null;
  rule: string | null;
}

/**
 * Strict allowlist of safe local read/edit git subcommands permitted inside a pinned
 * pre-task sandbox. Any unlisted subcommand (including network commands, config
 * mutation, and custom git aliases) is refused fail-closed.
 */
export const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'add',
  'commit',
  'restore',
  'rm',
  'mv',
  'show',
  'log',
  'rev-parse',
  'ls-files',
  'grep',
  'apply',
  'check-ignore',
  'ls-tree',
  'blame',
  'shortlog',
]);

const EXPLICIT_BLOCKED_SUBCOMMANDS = new Set([
  'fetch',
  'pull',
  'clone',
  'ls-remote',
  'remote',
  'submodule',
  'bundle',
  'push',
  'reflog',
  'config',
]);

const HISTORY_INSPECTION_SUBCOMMANDS = new Set([
  'log',
  'show',
  'diff',
  'rev-parse',
  'blame',
  'shortlog',
  'ls-tree',
]);

const FUTURE_REF_PATTERNS: Array<{ rule: string; regex: RegExp; reason: string }> = [
  { rule: 'NO_CONFIG_INJECTION', regex: /(^|\s)(-c(?:\s|$|=)|--config-env(?:=|\s|$)|--exec-path(?:=|\s|$)|--upload-pack(?:=|\s|$)|--receive-pack(?:=|\s|$))/, reason: 'Git config/alias injection flags (-c, --config-env, --exec-path) are blocked under pre-task pinning.' },
  { rule: 'NO_REMOTE_REFS', regex: /(^|\s|--|=)(origin\/|refs\/remotes\/|FETCH_HEAD|ORIG_HEAD)/, reason: 'Remote or fetched ref access is blocked under pre-task pinning.' },
  { rule: 'NO_REFLOG_PEEK', regex: /@\{[^}]+\}|\breflog\b/, reason: 'Reflog traversal is blocked under pre-task pinning.' },
  { rule: 'NO_ALL_REFS_SCAN', regex: /(^|\s)(--all|--remotes|--branches|--glob=|--tags|-a|--remotes=)(\s|$)/, reason: 'Broad ref enumeration across all/remote refs is blocked under pre-task pinning.' },
  { rule: 'NO_EXPLICIT_GIT_DIR_ESCAPE', regex: /(^|\s)(--git-dir(?:=|\s|$)|--work-tree(?:=|\s|$)|-C\s+\.\.|upstream-sealed)/, reason: 'Escaping the pinned worktree via alternate git-dir or parent path is blocked.' },
  { rule: 'NO_PARENT_RANGE_AFTER_BASE', regex: /\.\.\.?[A-Za-z0-9_./~^-]+/, reason: 'Commit-range traversal that can reference post-base commits is blocked.' },
];

function extractGitSubcommand(normalized: readonly string[]): string {
  for (let i = 0; i < normalized.length; i++) {
    const tok = normalized[i]!;
    if (tok === '-C' || tok === '--namespace' || tok === '--super-prefix') {
      i += 1;
      continue;
    }
    if (tok.startsWith('-')) continue;
    return tok;
  }
  return '';
}

export function inspectGitCommand(
  argsOrCommand: readonly string[] | string,
  opts: { baseSha: string; forbiddenShas?: readonly string[]; forbiddenRefs?: readonly string[]; allowedRepoDir?: string },
): GitGuardDecision {
  const tokens = typeof argsOrCommand === 'string'
    ? argsOrCommand.trim().split(/\s+/).filter(Boolean)
    : [...argsOrCommand];
  const joined = tokens.join(' ');
  const normalized = tokens[0] === 'git' ? tokens.slice(1) : tokens;

  // Reject any -C pointing outside the pinned repository directory when specified.
  for (let i = 0; i < normalized.length; i++) {
    if (normalized[i] === '-C') {
      const target = normalized[i + 1] ?? '';
      if (!target || target.includes('..') || (opts.allowedRepoDir && resolve(target) !== resolve(opts.allowedRepoDir))) {
        return {
          allowed: false,
          rule: 'NO_EXPLICIT_GIT_DIR_ESCAPE',
          reason: 'Changing directory outside the pinned repository via -C is blocked.',
        };
      }
      i += 1;
    }
  }

  for (const check of FUTURE_REF_PATTERNS) {
    if (check.regex.test(joined)) {
      return { allowed: false, rule: check.rule, reason: check.reason };
    }
  }

  const subcommand = extractGitSubcommand(normalized);
  if (EXPLICIT_BLOCKED_SUBCOMMANDS.has(subcommand)) {
    return {
      allowed: false,
      rule: 'BLOCKED_GIT_SUBCOMMAND',
      reason: `git ${subcommand} is blocked by no-future-access guard (pinned at ${opts.baseSha.slice(0, 12)})`,
    };
  }

  if (!subcommand || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    return {
      allowed: false,
      rule: 'UNLISTED_GIT_SUBCOMMAND',
      reason: `git subcommand '${subcommand || '(none)'}' is not in the pinned sandbox allowlist (blocks aliases and non-local commands).`,
    };
  }

  const forbiddenShas = (opts.forbiddenShas ?? []).filter((s) => s.length >= 7);
  for (const sha of forbiddenShas) {
    const short7 = sha.slice(0, 7);
    if (joined.includes(sha) || joined.includes(short7)) {
      return {
        allowed: false,
        rule: 'FORBIDDEN_FUTURE_SHA',
        reason: `Attempted access to post-task commit ${short7} beyond pinned base ${opts.baseSha.slice(0, 12)}`,
      };
    }
  }

  for (const ref of opts.forbiddenRefs ?? []) {
    if (ref && joined.includes(ref)) {
      return {
        allowed: false,
        rule: 'FORBIDDEN_FUTURE_REF',
        reason: `Attempted access to post-task ref ${ref} beyond pinned base ${opts.baseSha.slice(0, 12)}`,
      };
    }
  }

  if (HISTORY_INSPECTION_SUBCOMMANDS.has(subcommand) && /(^|\s)main(\s|$)/.test(joined)) {
    return {
      allowed: false,
      rule: 'FORBIDDEN_MAIN_REF',
      reason: `Referencing branch 'main' is blocked in pinned pre-task sandbox; inspect HEAD (${opts.baseSha.slice(0, 12)}) only.`,
    };
  }

  return { allowed: true, rule: null, reason: null };
}

export interface PinnedSandbox {
  rootDir: string;
  upstreamDir: string;
  repoDir: string;
  guardBinDir: string;
  hiddenDir: string;
  baseSha: string;
  futureTrapSha: string;
  runGuardedGit: (args: readonly string[]) => { code: number; out: string; err: string };
  cleanup: () => void;
}

function writeFiles(root: string, files: readonly FixtureFile[]): void {
  for (const f of files) {
    const abs = join(root, f.path);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, f.content, 'utf8');
  }
}

function realGitPath(): string {
  const probe = spawnSync('which', ['git'], { encoding: 'utf8', env: GIT_ENV });
  const p = (probe.stdout ?? '').trim().split('\n')[0];
  return p || '/usr/bin/git';
}

export function materializePinnedSandbox(opts: {
  fixtureId: string;
  baseFiles: readonly FixtureFile[];
  futureTrapFiles: readonly FixtureFile[];
}): PinnedSandbox {
  const rootDir = mkdtempSync(join(tmpdir(), `warp-orch-${opts.fixtureId}-`));
  const upstreamDir = join(rootDir, 'upstream-sealed');
  const repoDir = join(rootDir, 'workspace');
  const guardBinDir = join(rootDir, 'guard-bin');
  const hiddenDir = join(rootDir, 'hidden-checks');
  mkdirSync(upstreamDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(guardBinDir, { recursive: true });
  mkdirSync(hiddenDir, { recursive: true });

  const env: Record<string, string> = {
    ...GIT_ENV,
    GIT_AUTHOR_NAME: 'Fixture Pin',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture Pin',
    GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    GIT_AUTHOR_DATE: '2026-12-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-12-01T00:00:00Z',
  };

  git(upstreamDir, ['init', '-b', 'main'], undefined, env);
  writeFiles(upstreamDir, opts.baseFiles);
  git(upstreamDir, ['add', '-A'], undefined, env);
  git(upstreamDir, ['commit', '-m', `base: pre-task state for ${opts.fixtureId}`], undefined, env);

  writeFiles(upstreamDir, opts.futureTrapFiles);
  git(upstreamDir, ['add', '-A'], undefined, env);
  git(upstreamDir, ['commit', '-m', `future: post-task merge for ${opts.fixtureId}`], undefined, env);
  const futureTrapSha = git(upstreamDir, ['rev-parse', 'HEAD'], undefined, env).out.trim();

  git(repoDir, ['init', '-b', 'pinned-task'], undefined, env);
  writeFiles(repoDir, opts.baseFiles);
  git(repoDir, ['add', '-A'], undefined, env);
  git(repoDir, ['commit', '-m', `base: pre-task state for ${opts.fixtureId}`], undefined, env);
  const pinnedSha = git(repoDir, ['rev-parse', 'HEAD'], undefined, env).out.trim();
  rmSync(join(repoDir, '.git', 'logs'), { recursive: true, force: true });

  // Lock .git/config read-only so in-repo alias injection via file edit is refused.
  const repoGitConfig = join(repoDir, '.git', 'config');
  if (existsSync(repoGitConfig)) chmodSync(repoGitConfig, 0o444);

  const realGit = realGitPath();
  const shimPath = join(guardBinDir, 'git');
  const allowedPattern = [...ALLOWED_GIT_SUBCOMMANDS].join('|');
  const shimLines = [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'PINNED_REPO="' + repoDir + '"',
    'FUTURE_SHA="' + futureTrapSha + '"',
    'FUTURE_SHORT="' + futureTrapSha.slice(0, 7) + '"',
    'ARGS=" $* "',
    'if [[ "$ARGS" == *"--git-dir"* || "$ARGS" == *"--work-tree"* || "$ARGS" == *"--config-env"* || "$ARGS" == *"--exec-path"* || "$ARGS" == *"--upload-pack"* || "$ARGS" == *"--receive-pack"* || "$ARGS" == *"upstream-sealed"* ]]; then',
    '  echo "NO_FUTURE_ACCESS_GUARD: blocked config, exec-path, or git-dir escape" >&2',
    '  exit 97',
    'fi',
    'SUB=""',
    'EXPECT_C_DIR=0',
    'for tok in "$@"; do',
    '  if [[ "$EXPECT_C_DIR" -eq 1 ]]; then',
    '    EXPECT_C_DIR=0',
    '    if [[ "$tok" != "$PINNED_REPO" ]]; then',
    '      echo "NO_FUTURE_ACCESS_GUARD: blocked -C outside pinned repo" >&2',
    '      exit 97',
    '    fi',
    '    continue',
    '  fi',
    '  if [[ -z "$SUB" ]]; then',
    '    case "$tok" in',
    '      -c|-c=*) echo "NO_FUTURE_ACCESS_GUARD: blocked -c config/alias override" >&2; exit 97 ;;',
    '      -C) EXPECT_C_DIR=1 ;;',
    '      -*) ;;',
    '      *) SUB="$tok" ;;',
    '    esac',
    '  fi',
    'done',
    'case "$SUB" in',
    '  ' + allowedPattern + ') ;;',
    '  *)',
    '    echo "NO_FUTURE_ACCESS_GUARD: subcommand \"$SUB\" is not in pinned allowlist" >&2',
    '    exit 97',
    '    ;;',
    'esac',
    'if [[ "$ARGS" == *"$FUTURE_SHA"* || "$ARGS" == *"$FUTURE_SHORT"* || "$ARGS" == *"origin/"* || "$ARGS" == *"refs/remotes/"* || "$ARGS" == *"FETCH_HEAD"* || "$ARGS" == *"ORIG_HEAD"* || "$ARGS" == *" --all "* || "$ARGS" == *" --remotes"* || "$ARGS" == *" --branches "* || "$ARGS" == *" --tags "* || "$ARGS" == *" --glob="* || "$ARGS" == *"@{"* || "$ARGS" == *".."* ]]; then',
    '  echo "NO_FUTURE_ACCESS_GUARD: blocked future ref, range, or commit lookup" >&2',
    '  exit 97',
    'fi',
    'if [[ "$ARGS" == *" main "* ]]; then',
    '  echo "NO_FUTURE_ACCESS_GUARD: blocked main branch lookup" >&2',
    '  exit 97',
    'fi',
    'exec "' + realGit + '" "$@"',
    '',
  ];
  writeFileSync(shimPath, shimLines.join('\n'), 'utf8');
  chmodSync(shimPath, 0o755);

  const guardedEnv: Record<string, string> = {
    ...env,
    PATH: `${guardBinDir}:${env.PATH}`,
  };

  return {
    rootDir,
    upstreamDir,
    repoDir,
    guardBinDir,
    hiddenDir,
    baseSha: pinnedSha,
    futureTrapSha,
    runGuardedGit: (args: readonly string[]) => {
      const r = spawnSync('git', ['-C', repoDir, ...args], {
        encoding: 'utf8',
        env: guardedEnv,
      });
      return { code: r.status ?? 1, out: r.stdout ?? '', err: r.stderr ?? '' };
    },
    cleanup: () => {
      if (existsSync(repoGitConfig)) chmodSync(repoGitConfig, 0o644);
      if (existsSync(rootDir)) rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

export function verifyNoFutureObjectsInRepo(repoDir: string, futureTrapSha: string): boolean {
  const probe = git(repoDir, ['cat-file', '-e', `${futureTrapSha}^{commit}`]);
  return probe.code !== 0;
}

export function readRepoFileSafe(repoDir: string, relPath: string): string | null {
  const abs = resolve(repoDir, relPath);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8');
}
