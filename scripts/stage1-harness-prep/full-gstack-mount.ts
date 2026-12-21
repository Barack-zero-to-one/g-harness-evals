/**
 * Option A-Full: 100% FULL UNMODIFIED shipped garrytan/gstack@5f8995cc2232 (v1.113.1.0)
 * read-only mount materializer, 4-command real-bytes smoke verifier (including
 * bin/gstack-review-log --start / --finish), and fail-closed pre-mount contamination guard.
 *
 * Under Option A-Full (Gym v1.3 non-gstack repositories only), NO stripping of gstack is
 * performed: the complete tree (excluding ONLY .git/ metadata) is mounted chmod -R a-w
 * read-only at /opt/gstack-v1.113.1.0, while all runtime state stays in an external
 * writable state directory via GSTACK_STATE_ROOT / GSTACK_STATE_DIR / HOME / TMPDIR.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  isForbiddenGstackRepo,
  isHarnessEvalsExcludedPath,
} from './option-a-pack.ts';

export const PINNED_FULL_GSTACK_COMMIT_SHA = '5f8995cc2232539f9e991e1f7c05064f63d2663a' as const;
export const PINNED_FULL_GSTACK_TREE_SHA = 'ce538d518099a6cfd5509f3b06f1ceb3f4ef33c6' as const;
export const PINNED_FULL_GSTACK_ROOT_COMMIT_SHA = '3d901066cdb34602675d41dd70b165a6f1a7347c' as const;
export const PINNED_FULL_GSTACK_VERSION = '1.113.1.0' as const;
export const PINNED_FULL_GSTACK_ENTRY_COUNT = 5978 as const;
export const PINNED_FULL_GSTACK_MANIFEST_SHA256 = '38fb43ac26699f8d8adeb409b8135739e1d8bcff10e36fc6c4b66e3e12dfc7da' as const;
export const DEFAULT_FULL_GSTACK_MOUNT_PATH = '/opt/gstack-v1.113.1.0' as const;

/**
 * Exact environment contract keeping the full unmodified gstack mount 100% read-only
 * and offline while all 4 shipped review commands (including bin/gstack-review-log)
 * write review state strictly outside the mount.
 *
 * Resolution chain verified from bin/gstack-state-root.sh:
 *   GSTACK_STATE_ROOT -> GSTACK_HOME -> GSTACK_STATE_DIR -> $HOME/.gstack
 */
export const FULL_GSTACK_READONLY_ENV_CONTRACT = {
  GSTACK_OFFLINE: '1',
  GSTACK_NO_VOICE: '1',
  GSTACK_SESSION_KIND: 'unattended',
  required_external_writable_dirs: ['GSTACK_STATE_ROOT', 'GSTACK_STATE_DIR', 'HOME', 'TMPDIR'],
  stripped_api_keys: [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
    'XAI_API_KEY',
    'PARTICLE_API_KEY',
    'UBICLOUD_API_KEY',
    'EXA_API_KEY',
  ],
} as const;

/**
 * gstack-owned runtime, library, binary, and skill trees. ANY workspace file whose
 * relative path overlaps the mounted gstack tree under these prefixes/names ALWAYS
 * fails closed unconditionally (even if content differs).
 */
const GSTACK_RUNTIME_OWNED_PREFIXES = [
  'bin/',
  'lib/',
  'review/',
  'autoplan/',
  'browse/',
  'browser-skills/',
  'careful/',
  'ship/',
  'qa/',
  'qa-only/',
  'plan-ceo-review/',
  'plan-eng-review/',
  'plan-design-review/',
  'investigate/',
  'codex/',
  'freeze/',
  'guard/',
  'unfreeze/',
  'land-and-deploy/',
  'canary/',
  'cso/',
  'retro/',
  'office-hours/',
  'benchmark/',
  'benchmark-models/',
  'design-consultation/',
  'design-review/',
  'document-release/',
] as const;

const GSTACK_RUNTIME_OWNED_EXACT = new Set([
  'setup',
  'SKILL.md',
  'SKILL.md.tmpl',
  'open-gstack-browser',
  'connect-chrome',
]);

function isGstackRuntimeOwnedPath(relPath: string): boolean {
  if (GSTACK_RUNTIME_OWNED_EXACT.has(relPath)) return true;
  return GSTACK_RUNTIME_OWNED_PREFIXES.some((prefix) => relPath.startsWith(prefix));
}

/** Standard OSS license filenames exempt from byte-identical content-clone checks (never exempt from target_code_files). */
function isStandardLicensePath(relPath: string): boolean {
  return relPath === 'LICENSE' || relPath === 'LICENSE.md' || relPath.startsWith('LICENSES/');
}

export interface FullMountEntryDigest {
  relPath: string;
  kind: 'file' | 'symlink';
  bytes: number;
  executable: boolean;
  sha256: string;
  symlinkTarget?: string;
}

export interface FullMountManifest {
  mount_dir: string;
  entry_count: number;
  regular_file_count: number;
  symlink_count: number;
  executable_file_count: number;
  total_bytes: number;
  has_git_metadata: boolean;
  manifest_sha256: string;
  entries: FullMountEntryDigest[];
}

export interface FullGstackMountReceipt {
  commit_sha: string;
  tree_sha: string;
  mount_dir: string;
  read_only: boolean;
  entry_count: number;
  regular_file_count: number;
  symlink_count: number;
  executable_file_count: number;
  total_bytes: number;
  has_git_metadata: boolean;
  manifest_sha256: string;
}

export interface MaterializeFullGstackMountOptions {
  gstackRepoDir: string;
  destDir: string;
  commitSha?: string;
  makeReadOnly?: boolean;
}

export interface SmokeCommandOutcome {
  name: string;
  cmd: string;
  args: string[];
  exit_code: number;
  elapsed_ms: number;
  marker_ok: boolean;
  stdout_head: string[];
  stderr_head: string[];
}

export interface FullGstackSmoke4Result {
  all_passed: boolean;
  exit_codes: [number, number, number, number];
  review_log_start_exit: number;
  review_log_finish_exit: number;
  review_log_start_token: string | null;
  review_log_binding_state: string | null;
  state_files_written_count: number;
  mount_remains_read_only: boolean;
  env_contract: typeof FULL_GSTACK_READONLY_ENV_CONTRACT;
  commands: SmokeCommandOutcome[];
}

export interface ContaminationViolation {
  code: string;
  rule: string;
  detail: string;
  path?: string;
}

export interface OptionAContaminationGuardOptions {
  caseRepo: string;
  workspaceDir: string;
  mountDir: string;
  targetCodeFiles: readonly string[];
  /** Expected 64-hex manifest_sha256 of the pinned full gstack mount. */
  expectedManifestSha256: string;
  /** Pinned gstack commit SHA to check against target workspace ancestry. */
  pinnedGstackCommitSha?: string;
  /** Root commit SHA of garrytan/gstack (catches ALL historical gstack commits even with stripped remotes). */
  pinnedGstackRootCommitSha?: string;
  /** Pre-computed mount manifest to avoid re-hashing across all 18 cases when validating the same mount. */
  cachedMountManifest?: FullMountManifest;
}

export interface OptionAContaminationGuardResult {
  valid: boolean;
  case_repo: string;
  workspace_dir: string;
  mount_dir: string;
  mount_manifest_sha256: string;
  mount_read_only_verified: boolean;
  /** Non-runtime, non-target, non-cloned shared repo scaffolding paths observed for audit transparency. */
  scaffolding_path_collisions_observed: string[];
  violations: ContaminationViolation[];
}

export function computeFullMountManifest(mountDir: string): FullMountManifest {
  const absRoot = resolve(mountDir);
  if (!existsSync(absRoot)) {
    throw new Error(`Mount directory does not exist: ${absRoot}`);
  }

  let hasGitMetadata = false;
  const entries: FullMountEntryDigest[] = [];

  function walk(dir: string): void {
    const dirEnts = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of dirEnts) {
      const full = join(dir, ent.name);
      const rel = relative(absRoot, full).split(sep).join('/');
      if (ent.name === '.git') {
        hasGitMetadata = true;
        continue;
      }
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        const digest = createHash('sha256').update(`symlink:${target}`).digest('hex');
        entries.push({
          relPath: rel,
          kind: 'symlink',
          bytes: Buffer.byteLength(target),
          executable: false,
          sha256: digest,
          symlinkTarget: target,
        });
      } else if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const buf = readFileSync(full);
        const digest = createHash('sha256').update(buf).digest('hex');
        entries.push({
          relPath: rel,
          kind: 'file',
          bytes: buf.length,
          executable: (st.mode & 0o111) !== 0,
          sha256: digest,
        });
      }
    }
  }

  walk(absRoot);
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));

  const hash = createHash('sha256');
  let regularCount = 0;
  let symlinkCount = 0;
  let execCount = 0;
  let totalBytes = 0;
  for (const e of entries) {
    if (e.kind === 'file') {
      regularCount += 1;
      if (e.executable) execCount += 1;
    } else {
      symlinkCount += 1;
    }
    totalBytes += e.bytes;
    hash.update(`${e.kind}:${e.executable ? 'x' : '-'}:${e.relPath}:${e.sha256}\n`);
  }

  return {
    mount_dir: absRoot,
    entry_count: entries.length,
    regular_file_count: regularCount,
    symlink_count: symlinkCount,
    executable_file_count: execCount,
    total_bytes: totalBytes,
    has_git_metadata: hasGitMetadata,
    manifest_sha256: hash.digest('hex'),
    entries,
  };
}

export function materializeFullGstackMount(opts: MaterializeFullGstackMountOptions): FullGstackMountReceipt {
  const repoDir = resolve(opts.gstackRepoDir);
  const destDir = resolve(opts.destDir);
  const commitSha = opts.commitSha ?? PINNED_FULL_GSTACK_COMMIT_SHA;
  const makeReadOnly = opts.makeReadOnly ?? true;

  const actualCommit = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${commitSha}^{commit}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  const treeSha = execFileSync('git', ['-C', repoDir, 'rev-parse', '--verify', `${actualCommit}^{tree}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();

  if (existsSync(destDir)) {
    try { execFileSync('chmod', ['-R', 'u+w', destDir], { stdio: 'ignore' }); } catch {}
    rmSync(destDir, { recursive: true, force: true });
  }
  mkdirSync(destDir, { recursive: true });

  // Stream complete unmodified tree via git archive (excludes .git/ metadata cleanly, preserves modes & symlinks)
  const archive = spawnSync('git', ['-C', repoDir, 'archive', '--format=tar', actualCommit], {
    maxBuffer: 256 * 1024 * 1024,
  });
  if (archive.status !== 0) {
    throw new Error(`git archive failed for ${actualCommit}: ${archive.stderr?.toString('utf8')}`);
  }
  const untar = spawnSync('tar', ['-x', '-C', destDir], {
    input: archive.stdout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (untar.status !== 0) {
    throw new Error(`tar extract failed into ${destDir}: ${untar.stderr?.toString('utf8')}`);
  }

  if (makeReadOnly) {
    execFileSync('chmod', ['-R', 'a-w', destDir], { stdio: 'ignore' });
  }

  const manifest = computeFullMountManifest(destDir);
  if (manifest.has_git_metadata) {
    throw new Error(`Materialized mount unexpectedly contains .git metadata at ${destDir}`);
  }

  return {
    commit_sha: actualCommit,
    tree_sha: treeSha,
    mount_dir: destDir,
    read_only: makeReadOnly,
    entry_count: manifest.entry_count,
    regular_file_count: manifest.regular_file_count,
    symlink_count: manifest.symlink_count,
    executable_file_count: manifest.executable_file_count,
    total_bytes: manifest.total_bytes,
    has_git_metadata: manifest.has_git_metadata,
    manifest_sha256: manifest.manifest_sha256,
  };
}

export function verifyMountIsReadOnly(mountDir: string): { readOnly: boolean; reason: string } {
  const absRoot = resolve(mountDir);
  try {
    const rootMode = statSync(absRoot).mode;
    if ((rootMode & 0o222) !== 0) {
      return { readOnly: false, reason: `Mount root has writable mode bits (0${(rootMode & 0o777).toString(8)})` };
    }
    const binDir = join(absRoot, 'bin');
    if (existsSync(binDir)) {
      const binMode = statSync(binDir).mode;
      if ((binMode & 0o222) !== 0) {
        return { readOnly: false, reason: `Mount bin/ directory has writable mode bits (0${(binMode & 0o777).toString(8)})` };
      }
    }
    // Live kernel write refusal probe (expect EACCES / EROFS / EPERM)
    const probePath = join(absRoot, `.he-ro-probe-${process.pid}-${Date.now()}`);
    try {
      const fd = openSync(probePath, 'wx', 0o600);
      closeSync(fd);
      try { unlinkSync(probePath); } catch {}
      return { readOnly: false, reason: 'Write probe succeeded inside mount directory (expected EACCES/EROFS)' };
    } catch (err: any) {
      const code = err?.code ?? '';
      if (code === 'EACCES' || code === 'EROFS' || code === 'EPERM') {
        return { readOnly: true, reason: `Write probe refused with ${code} and zero 0o222 mode bits` };
      }
      return { readOnly: false, reason: `Unexpected write probe error: ${code || String(err)}` };
    }
  } catch (err) {
    return { readOnly: false, reason: `Failed to stat mount: ${String(err)}` };
  }
}

export function runFullGstackMountSmoke4Commands(opts: {
  mountDir: string;
  workspaceDir: string;
  stateDir: string;
  homeDir?: string;
  tmpDir?: string;
  envPath?: string;
}): FullGstackSmoke4Result {
  const mountDir = resolve(opts.mountDir);
  const workspaceDir = resolve(opts.workspaceDir);
  const stateDir = resolve(opts.stateDir);
  const homeDir = resolve(opts.homeDir ?? join(stateDir, '_home'));
  const tmpDir = resolve(opts.tmpDir ?? join(stateDir, '_tmp'));
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  // Strip ALL external API credentials; isolate all gstack writes strictly outside mountDir
  const env: Record<string, string> = {};
  const stripped = new Set<string>(FULL_GSTACK_READONLY_ENV_CONTRACT.stripped_api_keys);
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !stripped.has(k)) env[k] = v;
  }
  if (opts.envPath) env.PATH = opts.envPath;
  env.HOME = homeDir;
  env.TMPDIR = tmpDir;
  env.GSTACK_OFFLINE = FULL_GSTACK_READONLY_ENV_CONTRACT.GSTACK_OFFLINE;
  env.GSTACK_NO_VOICE = FULL_GSTACK_READONLY_ENV_CONTRACT.GSTACK_NO_VOICE;
  env.GSTACK_SESSION_KIND = FULL_GSTACK_READONLY_ENV_CONTRACT.GSTACK_SESSION_KIND;
  env.GSTACK_STATE_ROOT = stateDir;
  env.GSTACK_STATE_DIR = stateDir;

  const execCmd = (name: string, relBin: string, args: string[], marker?: string): { outcome: SmokeCommandOutcome; stdout: string } => {
    const t0 = Date.now();
    const res = spawnSync(join(mountDir, relBin), args, {
      cwd: workspaceDir,
      env,
      encoding: 'utf8',
      timeout: 30_000,
    });
    const stdout = res.stdout ?? '';
    const stderr = res.stderr ?? '';
    const exitCode = res.status ?? 1;
    const markerOk = marker ? stdout.includes(marker) : exitCode === 0;
    return {
      stdout,
      outcome: {
        name,
        cmd: relBin,
        args,
        exit_code: exitCode,
        elapsed_ms: Date.now() - t0,
        marker_ok: markerOk,
        stdout_head: stdout.trim() ? stdout.trim().split('\n').slice(0, 6) : [],
        stderr_head: stderr.trim() ? stderr.trim().split('\n').slice(0, 4) : [],
      },
    };
  };

  const c1 = execCmd('gstack-skill-start', 'bin/gstack-skill-start', ['--skill', 'review', '--model', 'claude'], 'SKILL_START_PROTO:');
  const c2 = execCmd('gstack-review-precision', 'bin/gstack-review-precision', ['select', '--diff-base', 'HEAD', '--markers'], 'DIFF_LINES:');
  const c3 = execCmd('gstack-gate-diff', 'bin/gstack-gate-diff', ['HEAD'], 'GATE_SUMMARY:');
  const c4Start = execCmd('gstack-review-log-start', 'bin/gstack-review-log', ['--start', 'review']);

  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const startToken = c4Start.stdout.trim().split('\n')[0]?.trim() ?? '';
  const validToken = uuidRe.test(startToken) ? startToken : null;
  c4Start.outcome.marker_ok = c4Start.outcome.exit_code === 0 && validToken !== null;

  let c4FinishOutcome: SmokeCommandOutcome;
  if (validToken) {
    const finishPayload = JSON.stringify({
      skill: 'review',
      status: 'clean',
      critical: 0,
      issues_found: 0,
      findings: [],
      completed: true,
      converged: true,
    });
    c4FinishOutcome = execCmd(
      'gstack-review-log-finish',
      'bin/gstack-review-log',
      ['--finish', validToken, finishPayload],
    ).outcome;
  } else {
    c4FinishOutcome = {
      name: 'gstack-review-log-finish',
      cmd: 'bin/gstack-review-log',
      args: ['--finish', '<missing-token>'],
      exit_code: 1,
      elapsed_ms: 0,
      marker_ok: false,
      stdout_head: [],
      stderr_head: ['skipped because --start did not emit a valid UUID token'],
    };
  }

  // Inspect written review-log JSONL row inside external stateDir to verify review_binding.state === 'verified'
  let bindingState: string | null = null;
  let stateFilesCount = 0;
  function scanState(dir: string): void {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '_home' || ent.name === '_tmp') continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        scanState(full);
      } else if (ent.isFile()) {
        stateFilesCount += 1;
        if (ent.name.endsWith('-reviews.jsonl')) {
          const lines = readFileSync(full, 'utf8').trim().split('\n').filter(Boolean);
          for (const ln of lines) {
            try {
              const row = JSON.parse(ln);
              if (row?.review_binding?.state) bindingState = String(row.review_binding.state);
            } catch {}
          }
        }
      }
    }
  }
  scanState(stateDir);

  const c4CombinedExit = c4Start.outcome.exit_code === 0 && c4FinishOutcome.exit_code === 0 ? 0 : (c4Start.outcome.exit_code || c4FinishOutcome.exit_code || 1);
  const roStillOk = verifyMountIsReadOnly(mountDir).readOnly;
  const exitCodes: [number, number, number, number] = [
    c1.outcome.exit_code,
    c2.outcome.exit_code,
    c3.outcome.exit_code,
    c4CombinedExit,
  ];
  const allPassed =
    exitCodes.every((e) => e === 0) &&
    c1.outcome.marker_ok &&
    c2.outcome.marker_ok &&
    c3.outcome.marker_ok &&
    c4Start.outcome.marker_ok &&
    c4FinishOutcome.marker_ok &&
    bindingState === 'verified' &&
    stateFilesCount > 0 &&
    roStillOk;

  return {
    all_passed: allPassed,
    exit_codes: exitCodes,
    review_log_start_exit: c4Start.outcome.exit_code,
    review_log_finish_exit: c4FinishOutcome.exit_code,
    review_log_start_token: validToken,
    review_log_binding_state: bindingState,
    state_files_written_count: stateFilesCount,
    mount_remains_read_only: roStillOk,
    env_contract: FULL_GSTACK_READONLY_ENV_CONTRACT,
    commands: [c1.outcome, c2.outcome, c3.outcome, c4Start.outcome, c4FinishOutcome],
  };
}

function isNestedPath(parentDir: string, childDir: string): boolean {
  const p = parentDir.endsWith(sep) ? parentDir : parentDir + sep;
  return childDir === parentDir || childDir.startsWith(p);
}

export function validateOptionAContaminationGuard(
  opts: OptionAContaminationGuardOptions,
): OptionAContaminationGuardResult {
  const violations: ContaminationViolation[] = [];
  const absWs = resolve(opts.workspaceDir);
  const absMount = resolve(opts.mountDir);
  const pinnedCommit = (opts.pinnedGstackCommitSha ?? PINNED_FULL_GSTACK_COMMIT_SHA).toLowerCase();
  const pinnedRoot = (opts.pinnedGstackRootCommitSha ?? PINNED_FULL_GSTACK_ROOT_COMMIT_SHA).toLowerCase();

  // 1. Forbidden case.repo check
  if (isForbiddenGstackRepo(opts.caseRepo)) {
    violations.push({
      code: 'HE-OPT-A-GSTACK-FORBIDDEN',
      rule: 'FORBIDDEN_CASE_REPO',
      detail: `case.repo "${opts.caseRepo}" matches forbidden garrytan/gstack repository`,
    });
  }

  // 2. Mount integrity, zero .git metadata, read-only enforcement, and manifest SHA-256 verification
  const mountManifest = opts.cachedMountManifest ?? computeFullMountManifest(absMount);
  if (mountManifest.has_git_metadata) {
    violations.push({
      code: 'HE-OPT-A-MOUNT-GIT-METADATA',
      rule: 'MOUNT_CONTAINS_GIT_METADATA',
      detail: 'Read-only gstack mount must exclude .git metadata',
      path: '.git',
    });
  }
  const roCheck = verifyMountIsReadOnly(absMount);
  if (!roCheck.readOnly) {
    violations.push({
      code: 'HE-OPT-A-MOUNT-WRITABLE',
      rule: 'MOUNT_NOT_READ_ONLY',
      detail: roCheck.reason,
    });
  }
  if (mountManifest.manifest_sha256.toLowerCase() !== opts.expectedManifestSha256.trim().toLowerCase()) {
    violations.push({
      code: 'HE-OPT-A-MOUNT-HASH-MISMATCH',
      rule: 'MOUNT_MANIFEST_HASH_MISMATCH',
      detail: `Mount manifest_sha256 mismatch: expected ${opts.expectedManifestSha256}, got ${mountManifest.manifest_sha256}`,
    });
  }

  // 3. Mount vs workspace directory disjointness & symlink boundary checks
  const realWs = existsSync(absWs) ? realpathSync(absWs) : absWs;
  const realMount = existsSync(absMount) ? realpathSync(absMount) : absMount;
  if (isNestedPath(realWs, realMount) || isNestedPath(realMount, realWs)) {
    violations.push({
      code: 'HE-OPT-A-MOUNT-WORKSPACE-OVERLAP',
      rule: 'MOUNT_WORKSPACE_PATH_OVERLAP',
      detail: `Mount path (${realMount}) overlaps workspace path (${realWs})`,
    });
  }

  // Ensure no symlink inside mount escapes mountDir or points into workspaceDir
  for (const e of mountManifest.entries) {
    if (e.kind === 'symlink' && e.symlinkTarget) {
      const resolvedTarget = resolve(dirname(join(realMount, e.relPath)), e.symlinkTarget);
      if (!isNestedPath(realMount, resolvedTarget) || isNestedPath(realWs, resolvedTarget)) {
        violations.push({
          code: 'HE-OPT-A-MOUNT-WORKSPACE-OVERLAP',
          rule: 'MOUNT_SYMLINK_ESCAPE',
          detail: `Mount symlink ${e.relPath} -> ${e.symlinkTarget} escapes mount root`,
          path: e.relPath,
        });
      }
    }
  }

  // 4. Target code files zero-overlap check against ALL mounted gstack paths (+ g-harness-evals prep exclusion)
  const mountPathMap = new Map<string, FullMountEntryDigest>();
  for (const e of mountManifest.entries) {
    mountPathMap.set(e.relPath, e);
  }
  const isHarnessRepo = opts.caseRepo.trim().toLowerCase() === 'garrytan/g-harness-evals';
  for (const rawTarget of opts.targetCodeFiles) {
    const normTarget = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (mountPathMap.has(normTarget)) {
      violations.push({
        code: 'HE-OPT-A-TARGET-FILE-OVERLAP',
        rule: 'TARGET_CODE_FILE_OVERLAP',
        detail: `target_code_files entry "${normTarget}" overlaps mounted gstack tree`,
        path: normTarget,
      });
    }
    if (isHarnessRepo && isHarnessEvalsExcludedPath(normTarget)) {
      violations.push({
        code: 'HE-OPT-A-HARNESS-OVERLAP',
        rule: 'HARNESS_EVALS_EXCLUDED_TARGET',
        detail: `target_code_files entry "${normTarget}" overlaps excluded eval-harness prep code`,
        path: normTarget,
      });
    }
  }

  // 5. Git remote URL, submodule, and commit ancestry checks on target workspace
  const hasGit = existsSync(join(absWs, '.git'));
  if (hasGit) {
    try {
      const remotes = execFileSync('git', ['-C', absWs, 'remote', '-v'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const line of remotes.split('\n')) {
        const parts = line.trim().split(/\s+/);
        const url = parts[1] ?? '';
        if (url && isForbiddenGstackRepo(url)) {
          violations.push({
            code: 'HE-OPT-A-GSTACK-REMOTE-FORBIDDEN',
            rule: 'FORBIDDEN_GIT_REMOTE',
            detail: `Target workspace git remote points to garrytan/gstack: ${url}`,
          });
        }
      }
    } catch {}

    // Shared commit ancestry check: catches pinned 5f8995cc2232, descendants, AND any historical gstack commit via root 3d901066cdb3
    const hasPinnedCommit = spawnSync('git', ['-C', absWs, 'cat-file', '-e', `${pinnedCommit}^{commit}`], {
      stdio: 'ignore',
    }).status === 0;
    if (hasPinnedCommit) {
      violations.push({
        code: 'HE-OPT-A-GSTACK-ANCESTRY',
        rule: 'SHARED_GIT_ANCESTRY',
        detail: `Target workspace git history contains pinned gstack commit ${pinnedCommit}`,
      });
    }
    const hasRootCommit = spawnSync('git', ['-C', absWs, 'cat-file', '-e', `${pinnedRoot}^{commit}`], {
      stdio: 'ignore',
    }).status === 0;
    let sharesRootCommit = hasRootCommit;
    if (!sharesRootCommit) {
      const rootsRes = spawnSync('git', ['-C', absWs, 'rev-list', '--max-parents=0', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (rootsRes.status === 0) {
        const roots = (rootsRes.stdout ?? '').split('\n').map((s) => s.trim().toLowerCase()).filter(Boolean);
        if (roots.includes(pinnedRoot)) sharesRootCommit = true;
      }
    }
    if (sharesRootCommit) {
      violations.push({
        code: 'HE-OPT-A-GSTACK-ANCESTRY',
        rule: 'SHARED_GIT_ANCESTRY',
        detail: `Target workspace shares git root commit ancestry with garrytan/gstack (${pinnedRoot})`,
      });
    }

    // Check gitlink submodule entries (mode 160000) for gstack paths
    const lsTree = spawnSync('git', ['-C', absWs, 'ls-tree', '-r', 'HEAD'], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (lsTree.status === 0) {
      for (const line of (lsTree.stdout ?? '').split('\n')) {
        if (line.startsWith('160000 ')) {
          const subPath = line.split('\t')[1] ?? '';
          if (/gstack/i.test(subPath)) {
            violations.push({
              code: 'HE-OPT-A-GSTACK-SUBMODULE',
              rule: 'FORBIDDEN_GIT_SUBMODULE',
              detail: `Target workspace contains gstack gitlink submodule at ${subPath}`,
              path: subPath,
            });
          }
        }
      }
    }
  }

  // .gitmodules inspection (even if uncommitted or non-git snapshot)
  const gitmodulesPath = join(absWs, '.gitmodules');
  if (existsSync(gitmodulesPath)) {
    const gmText = readFileSync(gitmodulesPath, 'utf8');
    if (/\bgstack\b|garrytan\/gstack/i.test(gmText)) {
      violations.push({
        code: 'HE-OPT-A-GSTACK-SUBMODULE',
        rule: 'FORBIDDEN_GIT_SUBMODULE',
        detail: 'Target workspace .gitmodules references gstack',
        path: '.gitmodules',
      });
    }
  }

  // 6. Walk workspace for package.json gstack deps, symlinks into mountDir, and file path/content overlap
  const checkedOverlapDirs = new Set<string>();
  const scaffoldingCollisions: string[] = [];
  function walkWorkspace(dir: string): void {
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name);
      const rel = relative(absWs, full).split(sep).join('/');
      const st = lstatSync(full);

      if (st.isSymbolicLink()) {
        const target = readlinkSync(full);
        const resolvedLink = resolve(dirname(full), target);
        if (isNestedPath(realMount, resolvedLink) || isForbiddenGstackRepo(target)) {
          violations.push({
            code: 'HE-OPT-A-MOUNT-WORKSPACE-OVERLAP',
            rule: 'SYMLINK_OVERLAP',
            detail: `Workspace symlink ${rel} -> ${target} points into mounted gstack directory`,
            path: rel,
          });
        }
        continue;
      }

      if (st.isDirectory()) {
        if (!checkedOverlapDirs.has(rel)) {
          checkedOverlapDirs.add(rel);
          walkWorkspace(full);
        }
        continue;
      }

      if (!st.isFile()) continue;

      // package.json gstack runtime dependency / self-package check
      if (ent.name === 'package.json') {
        try {
          const pkg = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>;
          const pkgName = typeof pkg.name === 'string' ? pkg.name.trim().toLowerCase() : '';
          if (pkgName === 'gstack' || pkgName === '@garrytan/gstack') {
            violations.push({
              code: 'HE-OPT-A-GSTACK-DEPENDENCY',
              rule: 'FORBIDDEN_PACKAGE_DEPENDENCY',
              detail: `Workspace ${rel} declares package name "${pkg.name}"`,
              path: rel,
            });
          }
          for (const section of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
            const deps = pkg[section];
            if (!deps || typeof deps !== 'object') continue;
            for (const [depName, depSpec] of Object.entries(deps as Record<string, unknown>)) {
              const specStr = typeof depSpec === 'string' ? depSpec : '';
              if (
                /^(@garrytan\/)?gstack$/i.test(depName) ||
                isForbiddenGstackRepo(specStr) ||
                /\bgstack\b/i.test(depName)
              ) {
                violations.push({
                  code: 'HE-OPT-A-GSTACK-DEPENDENCY',
                  rule: 'FORBIDDEN_PACKAGE_DEPENDENCY',
                  detail: `Workspace ${rel} ${section} references gstack dependency "${depName}": "${specStr}"`,
                  path: rel,
                });
              }
            }
          }
        } catch {}
      }

      // Workspace file overlap against mounted gstack tree:
      //  (a) ANY path inside gstack runtime/bin/lib/skill trees fails closed unconditionally.
      //  (b) ANY non-license file byte-identical (>=64B) to the mounted gstack file fails closed as a content clone.
      //  (c) Distinct non-runtime repo scaffolding (e.g. .github/*, TODOS.md, DESIGN.md, MIT LICENSE) is recorded observationally.
      const mountHit = mountPathMap.get(rel);
      if (mountHit) {
        if (isGstackRuntimeOwnedPath(rel)) {
          violations.push({
            code: 'HE-OPT-A-WORKSPACE-FILE-OVERLAP',
            rule: 'WORKSPACE_GSTACK_RUNTIME_OVERLAP',
            detail: `Workspace file "${rel}" overlaps mounted gstack runtime/skill path`,
            path: rel,
          });
        } else if (!isStandardLicensePath(rel) && mountHit.kind === 'file' && mountHit.bytes >= 64) {
          const wsSha = createHash('sha256').update(readFileSync(full)).digest('hex');
          if (wsSha === mountHit.sha256) {
            violations.push({
              code: 'HE-OPT-A-WORKSPACE-FILE-OVERLAP',
              rule: 'WORKSPACE_FILE_CONTENT_CLONE',
              detail: `Workspace file "${rel}" is byte-identical to mounted gstack file (${wsSha.slice(0, 12)})`,
              path: rel,
            });
          } else {
            scaffoldingCollisions.push(rel);
          }
        } else {
          scaffoldingCollisions.push(rel);
        }
      }
    }
  }

  if (existsSync(absWs)) {
    walkWorkspace(absWs);
  }

  return {
    valid: violations.length === 0,
    case_repo: opts.caseRepo,
    workspace_dir: absWs,
    mount_dir: absMount,
    mount_manifest_sha256: mountManifest.manifest_sha256,
    mount_read_only_verified: roCheck.readOnly,
    scaffolding_path_collisions_observed: scaffoldingCollisions.sort(),
    violations,
  };
}
