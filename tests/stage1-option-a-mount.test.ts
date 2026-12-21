/**
 * Deterministic $0.00 offline tests for Option A-Full (Gym v1.3 non-gstack):
 *  - Multi-repo blind pack v1.3 schema loader & checkout guard (option-a-pack.ts)
 *  - 100% full unmodified garrytan/gstack@5f8995cc2232 read-only mount (full-gstack-mount.ts)
 *  - 4-command real-bytes execution proof [0, 0, 0, 0] including bin/gstack-review-log --start/--finish
 *  - Fail-closed pre-mount contamination guard (all forbidden negative scenarios)
 *
 * Works in BOTH:
 *  - Real pinned-bytes mode (when GSTACK_PINNED_DIR points to a local garrytan/gstack checkout)
 *  - Clean CI fallback mode (when GSTACK_PINNED_DIR is unset)
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { installOfflineFetchGuard } from '../scripts/stage0-cost-guard/index.ts';
import {
  OPTION_A_PACK_SCHEMA_VERSION,
  OPTION_A_REQUIRED_FAMILIES,
  OptionAPackValidationError,
  PINNED_FULL_GSTACK_COMMIT_SHA,
  PINNED_FULL_GSTACK_ENTRY_COUNT,
  PINNED_FULL_GSTACK_MANIFEST_SHA256,
  PINNED_FULL_GSTACK_ROOT_COMMIT_SHA,
  PINNED_FULL_GSTACK_TREE_SHA,
  OPTION_A_OUTSIDE_WORKSPACE_PURE_JS_DEPS,
  checkoutOptionACaseWorkspace,
  computeFullMountManifest,
  getOutsideWorkspaceHiddenCheckDeps,
  isForbiddenGstackRepo,
  loadOptionABlindPack,
  materializeFullGstackMount,
  runFullGstackMountSmoke4Commands,
  validateOptionABlindPack,
  validateOptionAContaminationGuard,
  verifyMountIsReadOnly,
  type FullMountManifest,
  type OptionACaseSpec,
} from '../scripts/stage1-harness-prep/index.ts';

let restoreFetch: (() => void) | null = null;
const scratchDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(d);
  return d;
}

function initGitRepo(
  files: Record<string, string>,
  remoteUrl = 'https://github.com/example-org/sample-non-gstack.git',
): { dir: string; headSha: string } {
  const dir = makeTempDir('opt-a-repo-');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  if (remoteUrl) {
    execFileSync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir });
  }
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
  const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
  return { dir, headSha };
}

function makeHex40(seed: string): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, 40);
}

function makeHex64(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function buildValidV13Pack(packDir?: string): Record<string, unknown> {
  const repos = ['garrytan/gbrain', 'garrytan/g-harness-evals', 'garrytan/gskills'];
  const blindCounts = [4, 4, 3, 3];
  const blindCases: Record<string, unknown>[] = [];
  let idx = 1;
  for (let f = 0; f < OPTION_A_REQUIRED_FAMILIES.length; f++) {
    const fam = OPTION_A_REQUIRED_FAMILIES[f]!;
    for (let k = 0; k < blindCounts[f]!; k++) {
      const id = `BLIND-${String(idx).padStart(2, '0')}`;
      const repo = repos[(idx - 1) % repos.length]!;
      const relCheck = `hidden-checks/${id}.test.ts`;
      const checkBody = `// hidden test for ${id}\n`;
      let checkSha = makeHex64(checkBody);
      if (packDir) {
        const full = join(packDir, relCheck);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, checkBody);
        checkSha = createHash('sha256').update(checkBody).digest('hex');
      }
      blindCases.push({
        case_id: id,
        kind: 'blind_defect',
        is_clean_control: false,
        family: fam,
        repo,
        base_sha: makeHex40(`base-${id}`),
        fix_sha: makeHex40(`fix-${id}`),
        target_code_files: [`src/module-${idx}.ts`],
        hidden_check: {
          rel_path: relCheck,
          sha256: checkSha,
          strictly_outside_agent_workspace: true,
          execution_config_isolated: true,
          no_env_file_isolated: true,
          process_isolated_sut: true,
        },
        baseline_pass_rate: null,
      });
      idx += 1;
    }
  }

  const cleanControls: Record<string, unknown>[] = OPTION_A_REQUIRED_FAMILIES.map((fam, i) => {
    const id = `CTRL-${String(i + 1).padStart(2, '0')}`;
    const repo = repos[i % repos.length]!;
    const relCheck = `hidden-checks/${id}.test.ts`;
    const checkBody = `// hidden control test for ${id}\n`;
    let checkSha = makeHex64(checkBody);
    if (packDir) {
      const full = join(packDir, relCheck);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, checkBody);
      checkSha = createHash('sha256').update(checkBody).digest('hex');
    }
    return {
      case_id: id,
      kind: 'clean_control',
      is_clean_control: true,
      family: fam,
      repo,
      base_sha: makeHex40(`base-${id}`),
      fix_sha: null,
      target_code_files: [`src/control-${i + 1}.ts`],
      hidden_check: {
        rel_path: relCheck,
        sha256: checkSha,
        strictly_outside_agent_workspace: true,
        execution_config_isolated: true,
        no_env_file_isolated: true,
        process_isolated_sut: true,
      },
      baseline_pass_rate: null,
    };
  });

  return {
    schema_version: OPTION_A_PACK_SCHEMA_VERSION,
    baseline_pass_rate: null,
    headroom_status: 'unmeasured_offline_zero_spend',
    blind_cases: blindCases,
    clean_controls: cleanControls,
  };
}

function buildSyntheticReadOnlyMount(): { mountDir: string; manifest: FullMountManifest } {
  const mountDir = makeTempDir('opt-a-synth-mount-');
  const files: Record<string, string> = {
    'review/SKILL.md': '# Unmodified Review Skill\n',
    'bin/gstack-skill-start': '#!/usr/bin/env bash\necho "SKILL_START_PROTO: 1"\n',
    'bin/gstack-review-precision': '#!/usr/bin/env bash\necho "DIFF_LINES: 3"\n',
    'bin/gstack-gate-diff': '#!/usr/bin/env bash\necho "GATE_SUMMARY: ok"\n',
    'bin/gstack-review-log': '#!/usr/bin/env bash\necho "ok"\n',
    'lib/review-evidence.ts': 'export const rev = 1;\n',
    'lib/review-risk.ts': 'export const risk = 1;\n',
    'README.md': '# Synthetic gstack mount readme with enough length to exceed sixty-four bytes cleanly\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const full = join(mountDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
    if (rel.startsWith('bin/')) chmodSync(full, 0o755);
  }
  execFileSync('chmod', ['-R', 'a-w', mountDir]);
  return { mountDir, manifest: computeFullMountManifest(mountDir) };
}

beforeAll(() => {
  restoreFetch = installOfflineFetchGuard();
});

afterAll(() => {
  restoreFetch?.();
  for (const d of scratchDirs) {
    try { execFileSync('chmod', ['-R', 'u+w', d]); } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

describe('1. Option A-Full multi-repo blind pack v1.3 loader & checkout guard', () => {
  test('loads and validates 14 blind defects + 4 clean controls (both blind_defects and blind_cases keys) and reports outside-workspace pure-JS deps', () => {
    const packDir = makeTempDir('opt-a-pack-');
    const packObj = buildValidV13Pack(packDir);
    const packPath = join(packDir, 'admitted-blind-pack-v1_3.json');
    writeFileSync(packPath, JSON.stringify(packObj, null, 2));

    const loaded = loadOptionABlindPack(packPath, { verifyHiddenChecks: true });
    expect(loaded.schema_version).toBe('geva-gym-blind-pack-v1.3');
    expect(loaded.total_cases).toBe(18);
    expect(loaded.blind_defects).toHaveLength(14);
    expect(loaded.blind_cases).toHaveLength(14);
    expect(loaded.clean_controls).toHaveLength(4);
    expect(loaded.distinct_repos).toEqual(['garrytan/g-harness-evals', 'garrytan/gbrain', 'garrytan/gskills']);
    expect(loaded.baseline_pass_rate).toBeNull();
    expect(loaded.pack_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Verify canonical blind_defects key (exact Gym v1.3 schema) works identically
    const { blind_cases, ...rest } = packObj;
    const v13Canonical = validateOptionABlindPack({ ...rest, blind_defects: blind_cases });
    expect(v13Canonical.total_cases).toBe(18);
    expect(v13Canonical.blind_defects).toHaveLength(14);
    expect(getOutsideWorkspaceHiddenCheckDeps('garrytan/gbrain')).toEqual(['js-yaml', 'detect-libc', 'marked']);
    expect(getOutsideWorkspaceHiddenCheckDeps('garrytan/alphaclaw')).toEqual([]);
    expect(getOutsideWorkspaceHiddenCheckDeps('garrytan/openclaw-render-template')).toEqual([]);
    expect(OPTION_A_OUTSIDE_WORKSPACE_PURE_JS_DEPS['garrytan/gbrain']).toHaveLength(3);
  });

  test('fails closed with HE-OPT-A-GSTACK-FORBIDDEN on garrytan/gstack repo variants and HE-OPT-A-HARNESS-OVERLAP on g-harness-evals prep paths', () => {
    expect(isForbiddenGstackRepo('garrytan/gstack')).toBe(true);
    expect(isForbiddenGstackRepo('GARRYTAN/GSTACK')).toBe(true);
    expect(isForbiddenGstackRepo('https://github.com/garrytan/gstack.git')).toBe(true);
    expect(isForbiddenGstackRepo('git@github.com:garrytan/gstack.git')).toBe(true);
    expect(isForbiddenGstackRepo('garrytan/gstack-evals')).toBe(false);
    expect(isForbiddenGstackRepo('garrytan/gbrain')).toBe(false);

    // Reject garrytan/gstack inside blind_cases
    const badGstack = buildValidV13Pack();
    (badGstack.blind_cases as any[])[0].repo = 'garrytan/gstack';
    expect(() => validateOptionABlindPack(badGstack)).toThrow(/HE-OPT-A-GSTACK-FORBIDDEN/);

    // Reject case-insensitive GARRYTAN/GSTACK inside clean_controls
    const badCtrlGstack = buildValidV13Pack();
    (badCtrlGstack.clean_controls as any[])[0].repo = 'GARRYTAN/GSTACK';
    expect(() => validateOptionABlindPack(badCtrlGstack)).toThrow(/HE-OPT-A-GSTACK-FORBIDDEN/);

    // Reject stage0-cost-guard / stage1-harness-prep overlap when case.repo === garrytan/g-harness-evals
    const badHarness1 = buildValidV13Pack();
    (badHarness1.blind_cases as any[])[1].repo = 'garrytan/g-harness-evals';
    (badHarness1.blind_cases as any[])[1].target_code_files = ['scripts/stage0-cost-guard/enforcer.ts'];
    expect(() => validateOptionABlindPack(badHarness1)).toThrow(/HE-OPT-A-HARNESS-OVERLAP/);

    const badHarness2 = buildValidV13Pack();
    (badHarness2.blind_cases as any[])[1].repo = 'garrytan/g-harness-evals';
    (badHarness2.blind_cases as any[])[1].target_code_files = ['scripts/stage1-harness-prep/full-gstack-mount.ts'];
    expect(() => validateOptionABlindPack(badHarness2)).toThrow(/HE-OPT-A-HARNESS-OVERLAP/);

    // Reject wrong schema version, non-null baseline_pass_rate, single-repo pack
    const badSchema = { ...buildValidV13Pack(), schema_version: 'geva-gym-blind-pack-v1.2' };
    expect(() => validateOptionABlindPack(badSchema)).toThrow(OptionAPackValidationError);

    const badBaseline = { ...buildValidV13Pack(), baseline_pass_rate: 0.5 };
    expect(() => validateOptionABlindPack(badBaseline)).toThrow(/HE-OPT-A-SCHEMA-INVALID/);
  });

  test('checks out distinct non-gstack repos cleanly at exact base_sha and refuses gstack mirror remotes', () => {
    const repoA = initGitRepo({ 'src/alpha.ts': 'export const alpha = 1;\n' }, 'https://github.com/garrytan/gbrain.git');
    const repoB = initGitRepo({ 'src/beta.ts': 'export const beta = 2;\n' }, 'https://github.com/garrytan/gskills.git');
    const poisonedMirror = initGitRepo({ 'src/x.ts': 'export const x = 1;\n' }, 'git@github.com:garrytan/gstack.git');

    const baseCaseA: OptionACaseSpec = {
      case_id: 'BLIND-01',
      family: 'logic_state_guard',
      repo: 'garrytan/gbrain',
      base_sha: repoA.headSha,
      fix_sha: makeHex40('fix-a'),
      target_code_files: ['src/alpha.ts'],
      hidden_check: { rel_path: 'hidden-checks/BLIND-01.test.ts', sha256: makeHex64('a'), strictly_outside_agent_workspace: true },
      baseline_pass_rate: null,
    };
    const baseCaseB: OptionACaseSpec = {
      case_id: 'BLIND-02',
      family: 'cli_parser_schema_contract',
      repo: 'garrytan/gskills',
      base_sha: repoB.headSha,
      fix_sha: makeHex40('fix-b'),
      target_code_files: ['src/beta.ts'],
      hidden_check: { rel_path: 'hidden-checks/BLIND-02.test.ts', sha256: makeHex64('b'), strictly_outside_agent_workspace: true },
      baseline_pass_rate: null,
    };

    const destA = join(makeTempDir('opt-a-co-'), 'ws-a');
    const destB = join(makeTempDir('opt-a-co-'), 'ws-b');
    const mirrors = { 'garrytan/gbrain': repoA.dir, 'garrytan/gskills': repoB.dir };

    const recA = checkoutOptionACaseWorkspace({ caseItem: baseCaseA, repoMirrorDirs: mirrors, destDir: destA });
    const recB = checkoutOptionACaseWorkspace({ caseItem: baseCaseB, repoMirrorDirs: mirrors, destDir: destB });

    expect(recA.head_sha).toBe(repoA.headSha);
    expect(recA.clean_git_status).toBe(true);
    expect(recA.sanitized_origin_url).toBe('https://github.com/garrytan/gbrain.git');
    expect(recB.head_sha).toBe(repoB.headSha);
    expect(recB.clean_git_status).toBe(true);
    expect(recB.sanitized_origin_url).toBe('https://github.com/garrytan/gskills.git');

    // Poisoned mirror with garrytan/gstack remote fails closed BEFORE checkout
    expect(() =>
      checkoutOptionACaseWorkspace({
        caseItem: { ...baseCaseA, base_sha: poisonedMirror.headSha },
        repoMirrorDirs: { 'garrytan/gbrain': poisonedMirror.dir },
        destDir: join(makeTempDir('opt-a-co-bad-'), 'ws-bad'),
      }),
    ).toThrow(/HE-OPT-A-GSTACK-FORBIDDEN/);
  });
});

describe('2. Fail-closed Option A-Full pre-mount contamination guard (negative + positive tests)', () => {
  test('passes on clean non-gstack workspace and fails closed on every forbidden contamination vector', () => {
    const { mountDir, manifest } = buildSyntheticReadOnlyMount();

    // Positive: clean non-gstack workspace passes with 0 violations
    const cleanRepo = initGitRepo(
      {
        'package.json': JSON.stringify({ name: 'sample-non-gstack', dependencies: { zod: '^3.0.0' } }, null, 2),
        'src/index.ts': 'export const ok = true;\n',
        'README.md': '# Completely independent non-gstack sample repository documentation\n',
      },
      'https://github.com/garrytan/gbrain.git',
    );
    const cleanRes = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: cleanRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(cleanRes.valid).toBe(true);
    expect(cleanRes.mount_read_only_verified).toBe(true);
    expect(cleanRes.violations).toEqual([]);

    // Negative 1: case.repo === garrytan/gstack
    const negRepo = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gstack',
      workspaceDir: cleanRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negRepo.valid).toBe(false);
    expect(negRepo.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-FORBIDDEN')).toBe(true);

    // Negative 2: git remote pointing at garrytan/gstack (https + ssh)
    const badRemoteRepo = initGitRepo(
      { 'src/index.ts': 'export const x = 1;\n' },
      'git@github.com:garrytan/gstack.git',
    );
    const negRemote = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: badRemoteRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negRemote.valid).toBe(false);
    expect(negRemote.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-REMOTE-FORBIDDEN')).toBe(true);

    // Negative 3: .gitmodules referencing gstack submodule
    const badSubRepo = initGitRepo({
      'src/index.ts': 'export const x = 1;\n',
      '.gitmodules': '[submodule "vendor/gstack"]\n  path = vendor/gstack\n  url = https://github.com/garrytan/gstack.git\n',
    });
    const negSub = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: badSubRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negSub.valid).toBe(false);
    expect(negSub.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-SUBMODULE')).toBe(true);

    // Negative 4: package.json runtime dependency on gstack
    const badDepRepo = initGitRepo({
      'src/index.ts': 'export const x = 1;\n',
      'package.json': JSON.stringify({ name: 'app', dependencies: { '@garrytan/gstack': '^1.0.0' } }),
    });
    const negDep = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: badDepRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negDep.valid).toBe(false);
    expect(negDep.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-DEPENDENCY')).toBe(true);

    // Negative 5: shared git commit ancestry (even with remote removed)
    const ancRepo = initGitRepo({ 'src/index.ts': 'export const x = 1;\n' }, '');
    const negAnc = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: ancRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      pinnedGstackRootCommitSha: ancRepo.headSha,
      cachedMountManifest: manifest,
    });
    expect(negAnc.valid).toBe(false);
    expect(negAnc.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-ANCESTRY')).toBe(true);

    // Negative 6: target_code_files overlap + workspace runtime/content-clone overlap + symlink into mount
    const badOverlapRepo = initGitRepo({
      'lib/review-risk.ts': 'export const risk = 99;\n',
      'README.md': '# Synthetic gstack mount readme with enough length to exceed sixty-four bytes cleanly\n',
      'src/index.ts': 'export const x = 1;\n',
    });
    symlinkSync(join(mountDir, 'review/SKILL.md'), join(badOverlapRepo.dir, 'linked-skill.md'));
    const negOverlap = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: badOverlapRepo.dir,
      mountDir,
      targetCodeFiles: ['lib/review-risk.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negOverlap.valid).toBe(false);
    expect(negOverlap.violations.some((v) => v.code === 'HE-OPT-A-TARGET-FILE-OVERLAP')).toBe(true);
    expect(negOverlap.violations.some((v) => v.rule === 'WORKSPACE_GSTACK_RUNTIME_OVERLAP')).toBe(true);
    expect(negOverlap.violations.some((v) => v.rule === 'WORKSPACE_FILE_CONTENT_CLONE')).toBe(true);
    expect(negOverlap.violations.some((v) => v.code === 'HE-OPT-A-MOUNT-WORKSPACE-OVERLAP')).toBe(true);

    // Negative 7: tampered manifest hash
    const negHash = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: cleanRepo.dir,
      mountDir,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: '0'.repeat(64),
      cachedMountManifest: manifest,
    });
    expect(negHash.valid).toBe(false);
    expect(negHash.violations.some((v) => v.code === 'HE-OPT-A-MOUNT-HASH-MISMATCH')).toBe(true);

    // Negative 8: writable mount (missing chmod a-w) & mount containing .git metadata
    const writableMount = makeTempDir('opt-a-writable-mount-');
    writeFileSync(join(writableMount, 'review.md'), '# writable\n');
    mkdirSync(join(writableMount, '.git'), { recursive: true });
    writeFileSync(join(writableMount, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const wManifest = computeFullMountManifest(writableMount);
    const negWritable = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: cleanRepo.dir,
      mountDir: writableMount,
      targetCodeFiles: ['src/index.ts'],
      expectedManifestSha256: wManifest.manifest_sha256,
      cachedMountManifest: wManifest,
    });
    expect(negWritable.valid).toBe(false);
    expect(negWritable.mount_read_only_verified).toBe(false);
    expect(negWritable.violations.some((v) => v.code === 'HE-OPT-A-MOUNT-WRITABLE')).toBe(true);
    expect(negWritable.violations.some((v) => v.code === 'HE-OPT-A-MOUNT-GIT-METADATA')).toBe(true);

    // Negative 9: garrytan/g-harness-evals target overlapping stage1-harness-prep
    const negHarnessTarget = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/g-harness-evals',
      workspaceDir: cleanRepo.dir,
      mountDir,
      targetCodeFiles: ['scripts/stage1-harness-prep/full-gstack-mount.ts'],
      expectedManifestSha256: manifest.manifest_sha256,
      cachedMountManifest: manifest,
    });
    expect(negHarnessTarget.valid).toBe(false);
    expect(negHarnessTarget.violations.some((v) => v.code === 'HE-OPT-A-HARNESS-OVERLAP')).toBe(true);
  });
});

describe('3. Real full unmodified garrytan/gstack@5f8995cc2232 read-only mount & 4-command [0,0,0,0] proof (when GSTACK_PINNED_DIR is supplied)', () => {
  test('materializes complete 5978-entry read-only mount, executes all 4 real commands including bin/gstack-review-log [0,0,0,0], and catches real historical gstack ancestry', () => {
    const gstackRepo = process.env.GSTACK_PINNED_DIR || '';
    if (!gstackRepo || !existsSync(join(gstackRepo, '.git'))) return;

    const mountDir = join(makeTempDir('opt-a-real-full-mount-'), 'gstack-v1.113.1.0');
    const receipt = materializeFullGstackMount({
      gstackRepoDir: gstackRepo,
      destDir: mountDir,
      commitSha: PINNED_FULL_GSTACK_COMMIT_SHA,
      makeReadOnly: true,
    });

    expect(receipt.commit_sha).toBe(PINNED_FULL_GSTACK_COMMIT_SHA);
    expect(receipt.tree_sha).toBe(PINNED_FULL_GSTACK_TREE_SHA);
    expect(receipt.entry_count).toBe(PINNED_FULL_GSTACK_ENTRY_COUNT);
    expect(receipt.regular_file_count).toBe(5977);
    expect(receipt.symlink_count).toBe(1);
    expect(receipt.has_git_metadata).toBe(false);
    expect(receipt.read_only).toBe(true);
    expect(receipt.manifest_sha256).toBe(PINNED_FULL_GSTACK_MANIFEST_SHA256);
    expect(verifyMountIsReadOnly(mountDir).readOnly).toBe(true);

    // Determinism check: re-hashing the read-only mount reproduces exact identical manifest_sha256
    const recomputed = computeFullMountManifest(mountDir);
    expect(recomputed.manifest_sha256).toBe(receipt.manifest_sha256);

    // Build fresh non-gstack single-commit repo with a local modification for diff/review commands
    const sut = initGitRepo(
      {
        'package.json': JSON.stringify({ name: 'non-gstack-sut', version: '1.0.0' }, null, 2),
        'src/service.ts': 'export function add(a: number, b: number): number { return a + b; }\n',
      },
      'https://github.com/garrytan/gbrain.git',
    );
    writeFileSync(
      join(sut.dir, 'src/service.ts'),
      'export function add(a: number, b: number): number { return a + b; }\nexport function mul(a: number, b: number): number { return a * b; }\n',
    );

    // Pre-mount contamination guard passes on real 5978-entry read-only mount + non-gstack workspace
    const guardPass = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: sut.dir,
      mountDir,
      targetCodeFiles: ['src/service.ts'],
      expectedManifestSha256: receipt.manifest_sha256,
      cachedMountManifest: recomputed,
    });
    expect(guardPass.valid, JSON.stringify(guardPass.violations)).toBe(true);
    expect(guardPass.mount_read_only_verified).toBe(true);

    // Real 4-command execution proof on chmod -R a-w full mount (including bin/gstack-review-log --start & --finish!)
    const stateDir = makeTempDir('opt-a-real-state-');
    const smoke = runFullGstackMountSmoke4Commands({
      mountDir,
      workspaceDir: sut.dir,
      stateDir,
    });
    expect(smoke.exit_codes).toEqual([0, 0, 0, 0]);
    expect(smoke.review_log_start_exit).toBe(0);
    expect(smoke.review_log_finish_exit).toBe(0);
    expect(smoke.review_log_start_token).toMatch(/^[0-9a-f-]{36}$/i);
    expect(smoke.review_log_binding_state).toBe('verified');
    expect(smoke.state_files_written_count).toBeGreaterThan(0);
    expect(smoke.mount_remains_read_only).toBe(true);
    expect(smoke.all_passed).toBe(true);

    // Real negative proof: real garrytan/gstack checkout at 5f8995cc2232 (even with renamed repo label) fails closed on ancestry + overlap + package name
    const guardFailRealGstack = validateOptionAContaminationGuard({
      caseRepo: 'garrytan/gbrain',
      workspaceDir: gstackRepo,
      mountDir,
      targetCodeFiles: ['lib/review-risk.ts'],
      expectedManifestSha256: receipt.manifest_sha256,
      pinnedGstackCommitSha: PINNED_FULL_GSTACK_COMMIT_SHA,
      pinnedGstackRootCommitSha: PINNED_FULL_GSTACK_ROOT_COMMIT_SHA,
      cachedMountManifest: recomputed,
    });
    expect(guardFailRealGstack.valid).toBe(false);
    expect(guardFailRealGstack.violations.some((v) => v.code === 'HE-OPT-A-GSTACK-ANCESTRY')).toBe(true);
    expect(guardFailRealGstack.violations.some((v) => v.code === 'HE-OPT-A-TARGET-FILE-OVERLAP')).toBe(true);
  }, 60_000);

  test('binds real frozen v1.3 blind pack across all 18 cases and passes 4-command [0,0,0,0] across all 3 repos (when GYM_V13_PACK_PATH and OPTION_A_MIRRORS_DIR are supplied)', () => {
    const gstackRepo = process.env.GSTACK_PINNED_DIR || '';
    const packPath = process.env.GYM_V13_PACK_PATH || '';
    const mirrorsDir = process.env.OPTION_A_MIRRORS_DIR || '';
    if (!gstackRepo || !packPath || !mirrorsDir || !existsSync(packPath) || !existsSync(join(gstackRepo, '.git'))) return;

    const pack = loadOptionABlindPack(packPath, { verifyHiddenChecks: true });
    expect(pack.total_cases).toBe(18);
    expect(pack.blind_defects).toHaveLength(14);
    expect(pack.clean_controls).toHaveLength(4);
    expect(pack.distinct_repos.length).toBeGreaterThanOrEqual(3);

    const mountDir = join(makeTempDir('opt-a-v13-mount-'), 'gstack-v1.113.1.0');
    const receipt = materializeFullGstackMount({
      gstackRepoDir: gstackRepo,
      destDir: mountDir,
      commitSha: PINNED_FULL_GSTACK_COMMIT_SHA,
      makeReadOnly: true,
    });
    expect(receipt.manifest_sha256).toBe(PINNED_FULL_GSTACK_MANIFEST_SHA256);
    const manifest = computeFullMountManifest(mountDir);

    const mirrors: Record<string, string> = {};
    for (const repo of pack.distinct_repos) {
      mirrors[repo] = join(mirrorsDir, `${repo.replace('/', '__')}.git`);
    }

    const smokedRepos = new Set<string>();
    for (const c of pack.all_cases) {
      const wsDir = join(makeTempDir(`opt-a-v13-${c.case_id}-`), 'ws');
      const co = checkoutOptionACaseWorkspace({ caseItem: c, repoMirrorDirs: mirrors, destDir: wsDir });
      expect(co.head_sha).toBe(c.base_sha);
      expect(co.clean_git_status).toBe(true);

      const guard = validateOptionAContaminationGuard({
        caseRepo: c.repo,
        workspaceDir: wsDir,
        mountDir,
        targetCodeFiles: c.target_code_files,
        expectedManifestSha256: PINNED_FULL_GSTACK_MANIFEST_SHA256,
        cachedMountManifest: manifest,
      });
      expect(guard.valid, `${c.case_id}: ${JSON.stringify(guard.violations)}`).toBe(true);

      if (!smokedRepos.has(c.repo)) {
        smokedRepos.add(c.repo);
        const targetFull = join(wsDir, c.target_code_files[0]!);
        const orig = execFileSync('git', ['-C', wsDir, 'show', `HEAD:${c.target_code_files[0]!}`], { encoding: 'utf8' });
        writeFileSync(targetFull, orig + '\n# smoke-diff\n');
        const smoke = runFullGstackMountSmoke4Commands({
          mountDir,
          workspaceDir: wsDir,
          stateDir: makeTempDir(`opt-a-v13-state-${c.case_id}-`),
        });
        expect(smoke.exit_codes).toEqual([0, 0, 0, 0]);
        expect(smoke.review_log_binding_state).toBe('verified');
        expect(smoke.mount_remains_read_only).toBe(true);
        expect(smoke.all_passed).toBe(true);
      }
      rmSync(wsDir, { recursive: true, force: true });
    }
    expect(smokedRepos.size).toBe(pack.distinct_repos.length);
  }, 180_000);
});
