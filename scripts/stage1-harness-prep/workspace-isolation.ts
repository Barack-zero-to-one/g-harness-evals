/**
 * Non-destructive workspace instruction isolation and independent timestamped
 * workspace + git-stash checkpoint preservation across interrupted runs.
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type {
  InstructionIsolationEntry,
  InstructionIsolationManifest,
  StashCheckpointEntry,
  WorkspaceCheckpointManifest,
} from './types.ts';

const INSTRUCTION_FILENAMES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'GEMINI.md',
  '.cursorrules',
  '.clinerules',
  '.windsurfrules',
  '.claude',
]);

function sha256Buf(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function isolateWorkspaceInstructions(
  workspaceDir: string,
  quarantineRoot: string,
): {
  manifest: InstructionIsolationManifest;
  restore(): { restoredCount: number; verifiedSha256: boolean };
} {
  const ws = resolve(workspaceDir);
  const qDir = resolve(quarantineRoot, `he-quarantine-${process.pid}-${Date.now()}`);
  mkdirSync(qDir, { recursive: true });
  try { chmodSync(qDir, 0o700); } catch {}

  const isGit = existsSync(join(ws, '.git'));
  const found: Array<{ full: string; rel: string; isDir: boolean }> = [];

  const walk = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = join(dir, ent.name);
      const rel = relative(ws, full);
      if (INSTRUCTION_FILENAMES.has(ent.name) || rel === '.github/copilot-instructions.md') {
        found.push({ full, rel, isDir: ent.isDirectory() });
        continue;
      }
      if (ent.isDirectory()) walk(full);
    }
  };
  walk(ws);
  found.sort((a, b) => a.rel.localeCompare(b.rel));

  const entries: InstructionIsolationEntry[] = [];
  let idx = 0;
  for (const item of found) {
    const qPath = join(qDir, `item-${idx++}`);
    const sha256 = item.isDir ? null : sha256Buf(readFileSync(item.full));
    let gitTracked = false;
    if (isGit && !item.isDir) {
      try {
        execFileSync('git', ['-C', ws, 'ls-files', '--error-unmatch', '--', item.rel], { stdio: 'ignore' });
        gitTracked = true;
      } catch {
        gitTracked = false;
      }
    }
    renameSync(item.full, qPath);
    if (gitTracked) {
      try { execFileSync('git', ['-C', ws, 'update-index', '--assume-unchanged', '--', item.rel], { stdio: 'ignore' }); } catch {}
    }
    entries.push({ relPath: item.rel, quarantinePath: qPath, type: item.isDir ? 'dir' : 'file', sha256, gitTracked });
  }

  const manifest: InstructionIsolationManifest = {
    workspace: ws,
    quarantineDir: qDir,
    isolatedAt: new Date().toISOString(),
    entries,
  };
  writeFileSync(join(qDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  let restored = false;
  return {
    manifest,
    restore() {
      if (restored) return { restoredCount: 0, verifiedSha256: true };
      let restoredCount = 0;
      for (const entry of entries) {
        const dest = join(ws, entry.relPath);
        if (!existsSync(entry.quarantinePath)) continue;
        mkdirSync(dirname(dest), { recursive: true });
        if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
        renameSync(entry.quarantinePath, dest);
        if (entry.type === 'file' && entry.sha256) {
          const got = sha256Buf(readFileSync(dest));
          if (got !== entry.sha256) throw new Error(`Restored SHA-256 mismatch for ${entry.relPath}`);
        }
        if (isGit && entry.gitTracked) {
          try { execFileSync('git', ['-C', ws, 'update-index', '--no-assume-unchanged', '--', entry.relPath], { stdio: 'ignore' }); } catch {}
        }
        restoredCount++;
      }
      rmSync(qDir, { recursive: true, force: true });
      restored = true;
      return { restoredCount, verifiedSha256: true };
    },
  };
}

export function captureWorkspaceCheckpoint(opts: {
  workspaceDir: string;
  checkpointDir: string;
  reason: string;
}): { manifestPath: string; patchPath: string; manifest: WorkspaceCheckpointManifest } {
  const ws = resolve(opts.workspaceDir);
  const outDir = resolve(opts.checkpointDir);
  mkdirSync(outDir, { recursive: true });

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const safeReason = opts.reason.replace(/[^A-Za-z0-9._-]/g, '_') || 'snapshot';
  const base = `${ts}-${safeReason}`;
  const isGit = existsSync(join(ws, '.git'));

  let workingTreeDiff = '';
  let untrackedFiles: string[] = [];
  const stashEntries: StashCheckpointEntry[] = [];
  let stashDiffBytes = 0;

  if (isGit) {
    try {
      workingTreeDiff = execFileSync('git', ['-C', ws, 'diff', 'HEAD'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    } catch {
      try { workingTreeDiff = execFileSync('git', ['-C', ws, 'diff'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); } catch { workingTreeDiff = ''; }
    }
    try {
      untrackedFiles = execFileSync('git', ['-C', ws, 'ls-files', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    } catch { untrackedFiles = []; }
    try {
      const rawStashes = execFileSync('git', ['-C', ws, 'stash', 'list', '--format=%gd%x09%H%x09%s'], { encoding: 'utf8' }).trim();
      if (rawStashes) {
        let idx = 0;
        for (const row of rawStashes.split('\n').filter(Boolean)) {
          const [ref, commit, subject] = row.split('\t');
          if (!ref) continue;
          let patch = '';
          try { patch = execFileSync('git', ['-C', ws, 'stash', 'show', '-p', '--include-untracked', ref], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); }
          catch { try { patch = execFileSync('git', ['-C', ws, 'stash', 'show', '-p', ref], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); } catch { patch = ''; } }
          const patchFile = `${base}.stash-${idx}.patch`;
          writeFileSync(join(outDir, patchFile), patch);
          const diffBytes = Buffer.byteLength(patch, 'utf8');
          stashDiffBytes += diffBytes;
          stashEntries.push({ index: idx, ref, commit: commit ?? null, subject: subject ?? '', patch_file: patchFile, diff_bytes: diffBytes, sha256: sha256Buf(patch) });
          idx++;
        }
      }
    } catch {}
  }

  const patchPath = join(outDir, `${base}.patch`);
  writeFileSync(patchPath, workingTreeDiff);
  const workingTreeDiffBytes = Buffer.byteLength(workingTreeDiff, 'utf8');
  const untrackedManifest: Array<{ rel_path: string; bytes: number; sha256: string }> = [];
  for (const rel of untrackedFiles) {
    const full = join(ws, rel);
    if (!existsSync(full) || statSync(full).isDirectory()) continue;
    const buf = readFileSync(full);
    untrackedManifest.push({ rel_path: rel, bytes: buf.byteLength, sha256: sha256Buf(buf) });
  }

  const manifest: WorkspaceCheckpointManifest = {
    captured_at: new Date().toISOString(),
    reason: safeReason,
    workspace: ws,
    patch_file: `${base}.patch`,
    patch_sha256: sha256Buf(workingTreeDiff),
    working_tree_diff_bytes: workingTreeDiffBytes,
    stash_count: stashEntries.length,
    stash_diff_bytes: stashDiffBytes,
    effective_recovered_diff_bytes: Math.max(workingTreeDiffBytes, stashDiffBytes),
    stash_entries: stashEntries,
    untracked_files: untrackedManifest,
  };
  const manifestPath = join(outDir, `${base}.manifest.json`);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  return { manifestPath, patchPath, manifest };
}

export function recoverWorkspaceDiffFromCheckpoint(manifestPath: string): {
  source: 'working_tree' | 'git_stash' | 'empty';
  diffBytes: number;
  patchText: string;
  sha256: string;
} {
  const dir = dirname(resolve(manifestPath));
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as WorkspaceCheckpointManifest;
  if (manifest.working_tree_diff_bytes > 0) {
    const patchText = readFileSync(join(dir, manifest.patch_file), 'utf8');
    return { source: 'working_tree', diffBytes: manifest.working_tree_diff_bytes, patchText, sha256: manifest.patch_sha256 };
  }
  const nonEmptyStash = manifest.stash_entries.find((s) => s.diff_bytes > 0);
  if (nonEmptyStash) {
    const patchText = readFileSync(join(dir, nonEmptyStash.patch_file), 'utf8');
    return { source: 'git_stash', diffBytes: nonEmptyStash.diff_bytes, patchText, sha256: nonEmptyStash.sha256 };
  }
  return { source: 'empty', diffBytes: 0, patchText: '', sha256: sha256Buf('') };
}
