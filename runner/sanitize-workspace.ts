#!/usr/bin/env bun
/**
 * Shared post-run workspace secret sanitizer.
 *
 * Scans a trial or session directory for token shapes (scripts/publish-audit.ts
 * TOKEN_PATTERNS minus ALLOW) and optional exact secret values, then either
 * redacts matched spans in-place or quarantines individual matched files into a
 * separate directory outside rootDir. Files whose path and bytes match an
 * unchanged committed blob in a separate base repository (for example vendored
 * upstream test fixtures containing key-shaped test strings) are skipped
 * untouched. Plain-text .git metadata (config, COMMIT_EDITMSG, FETCH_HEAD,
 * packed-refs, description, MERGE_MSG, logs/**) is also scanned so tokens in
 * remote URLs or commit logs are never left behind. Gzip files are decompressed
 * under a size cap, scanned with the same rules and recompressed; one that cannot
 * be read in full is quarantined. Never deletes parent or session directories.
 */
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ALLOW, TOKEN_PATTERNS } from '../scripts/publish-audit.ts';

export type SanitizeMode = 'redact' | 'quarantine';

export interface SanitizeWorkspaceOptions {
  /** Root directory of the session or workspace to scan and sanitize. */
  rootDir: string;
  /** redact (default): redact matched spans in-place (binary/non-UTF-8 files quarantine individually); quarantine: move each matched file to quarantineDir. */
  mode?: SanitizeMode;
  /** Destination directory outside rootDir for quarantined individual files (required for mode='quarantine'; defaults to `<rootDir>.quarantine` for binary/non-UTF-8 fallback in redact mode). */
  quarantineDir?: string;
  /** Optional separate base git checkout whose unchanged committed files (matched by relative path + SHA-256 content digest at baseRef) are skipped untouched. Must not overlap rootDir. */
  baseRepoDir?: string;
  /** Optional git ref/commit SHA in baseRepoDir to read committed blobs from (default: 'HEAD'). */
  baseRef?: string;
  /** Optional precomputed SHA-256 digests of unchanged base-repo blobs to skip untouched. */
  baseBlobHashes?: ReadonlySet<string>;
  /** Optional live secret values (length >= 8) to detect and redact/quarantine in addition to TOKEN_PATTERNS. Values are never logged or returned. */
  secretValues?: Record<string, string>;
  /** Optional extra regex patterns to scan alongside TOKEN_PATTERNS. */
  extraPatterns?: Record<string, RegExp>;
  /** Directory basenames to skip completely while walking (default: empty; .git is walked selectively for plain-text metadata). */
  skipDirs?: ReadonlySet<string>;
  /** Largest decompressed size, in bytes, a gzip file may reach before it is treated as unreadable (default: 64 MiB). */
  maxGzipBytes?: number;
}

/** Why a gzip file could not be read in full: bad or truncated data, past maxGzipBytes, wrapped in more than MAX_GZIP_LAYERS gzips, or binary data under a .gz name. */
export type GzipProblem = 'corrupt' | 'oversized' | 'nested_too_deep' | 'not_gzip';

export interface SanitizedFileRecord {
  relPath: string;
  action: 'redacted' | 'quarantined' | 'unreadable';
  patterns: string[];
  valueNames: string[];
  spanCount: number;
  quarantinedTo?: string;
  /** Set when a gzip file was quarantined because its contents could not be checked. */
  gzipProblem?: GzipProblem;
}

export interface SanitizeWorkspaceReport {
  rootDir: string;
  mode: SanitizeMode;
  scanned_files: number;
  skipped_base_blobs: number;
  redacted_files: number;
  quarantined_files: number;
  unreadable_files: number;
  findings: SanitizedFileRecord[];
}

export interface WorkspaceScanMatch {
  relPath: string;
  patterns: string[];
  valueNames: string[];
  spanCount: number;
  binary: boolean;
}

export interface WorkspaceScanReport {
  rootDir: string;
  scanned_files: number;
  skipped_base_blobs: number;
  unreadable_files: number;
  /** The gzip files among unreadable_files, and why each could not be read in full. */
  gzip_problems: Array<{ relPath: string; gzipProblem: GzipProblem }>;
  matches: WorkspaceScanMatch[];
}

const DEFAULT_SKIP_DIRS = new Set<string>();
const DEFAULT_MAX_GZIP_BYTES = 64 * 1024 * 1024;
const MAX_GZIP_LAYERS = 4;
const GIT_TEXT_METADATA_FILES = new Set([
  'config',
  'COMMIT_EDITMSG',
  'FETCH_HEAD',
  'packed-refs',
  'description',
  'MERGE_MSG',
]);

function isSameOrInside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent + sep);
}

function toPosixRel(rel: string): string {
  return sep === '/' ? rel : rel.split(sep).join('/');
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function isAllowedMatch(match: string): boolean {
  return ALLOW.some((re) => re.test(match));
}

function isBinaryOrNonUtf8(buf: Buffer): boolean {
  const sample = buf.subarray(0, Math.min(buf.length, 8192));
  for (let i = 0; i < sample.length; i++) {
    if (sample[i] === 0) return true;
  }
  // If decoding as UTF-8 loses or alters bytes (e.g. latin1 / invalid UTF-8 sequences),
  // treat as non-UTF-8 binary so redact mode quarantines individually rather than corrupting bytes with U+FFFD.
  const decoded = buf.toString('utf8');
  return !Buffer.from(decoded, 'utf8').equals(buf);
}

function moveIndividualFile(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  try {
    if (lstatSync(dest).isSymbolicLink()) {
      throw new Error(`sanitize-workspace: refusing to quarantine onto symlink destination ${dest}`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
  }
  try {
    renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'EXDEV') throw err;
    copyFileSync(src, dest);
    unlinkSync(src);
  }
}

/** Collect a map of repo-relative POSIX path -> SHA-256 content digest for every regular file blob committed at ref in a base git repository. */
export function collectBaseBlobEntries(repoDir: string, ref = 'HEAD'): Map<string, string> {
  const abs = resolve(repoDir);
  if (!ref || ref.startsWith('-')) {
    throw new Error(`sanitize-workspace: invalid baseRef ${JSON.stringify(ref)}`);
  }
  const ls = spawnSync('git', ['-C', abs, 'ls-tree', '-r', '-z', ref], {
    maxBuffer: 128 * 1024 * 1024,
  });
  if (ls.status !== 0) {
    throw new Error(`sanitize-workspace: git ls-tree ${ref} failed in ${abs}: ${ls.stderr?.toString('utf8').trim() ?? ''}`);
  }
  const pathToOid = new Map<string, string>();
  const uniqueOids = new Set<string>();
  const entries = ls.stdout.toString('utf8').split('\0').filter(Boolean);
  for (const entry of entries) {
    const tab = entry.indexOf('\t');
    if (tab < 0) continue;
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    const relPath = entry.slice(tab + 1);
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755') || !oid || !relPath) continue;
    pathToOid.set(relPath, oid);
    uniqueOids.add(oid);
  }
  const result = new Map<string, string>();
  if (uniqueOids.size === 0) return result;
  const oidList = [...uniqueOids];
  const cat = spawnSync('git', ['-C', abs, 'cat-file', '--batch'], {
    input: Buffer.from(oidList.join('\n') + '\n'),
    maxBuffer: 512 * 1024 * 1024,
  });
  if (cat.status !== 0) {
    throw new Error(`sanitize-workspace: git cat-file --batch failed in ${abs}: ${cat.stderr?.toString('utf8').trim() ?? ''}`);
  }
  const oidToHash = new Map<string, string>();
  const buf = cat.stdout;
  let offset = 0;
  while (offset < buf.length) {
    const nl = buf.indexOf(0x0a, offset);
    if (nl < 0) break;
    const header = buf.subarray(offset, nl).toString('utf8');
    offset = nl + 1;
    const parts = header.split(' ');
    if (parts.length < 3 || parts[1] !== 'blob') continue;
    const oid = parts[0]!;
    const size = Number(parts[2]);
    if (!Number.isInteger(size) || size < 0 || offset + size > buf.length) {
      throw new Error(`sanitize-workspace: malformed git cat-file header ${JSON.stringify(header)}`);
    }
    oidToHash.set(oid, sha256Buffer(buf.subarray(offset, offset + size)));
    offset += size + 1;
  }
  for (const [relPath, oid] of pathToOid.entries()) {
    const hash = oidToHash.get(oid);
    if (hash) result.set(relPath, hash);
  }
  return result;
}

/** Collect SHA-256 digests of every regular file blob committed at ref in a base git repository (ignoring dirty working-tree edits). */
export function collectBaseBlobHashes(repoDir: string, ref = 'HEAD'): Set<string> {
  return new Set(collectBaseBlobEntries(repoDir, ref).values());
}

interface ResolvedBaseBlobs {
  entries: Map<string, string>;
  hashes: Set<string>;
}

function resolveBaseBlobs(
  rootAbs: string,
  opts: Pick<SanitizeWorkspaceOptions, 'baseRepoDir' | 'baseRef' | 'baseBlobHashes'>,
): ResolvedBaseBlobs {
  const entries = new Map<string, string>();
  const hashes = new Set<string>();
  if (opts.baseBlobHashes) {
    for (const h of opts.baseBlobHashes) hashes.add(h);
  }
  if (opts.baseRepoDir) {
    const baseAbs = resolve(opts.baseRepoDir);
    if (isSameOrInside(baseAbs, rootAbs) || isSameOrInside(rootAbs, baseAbs)) {
      throw new Error('sanitize-workspace: baseRepoDir must not overlap rootDir (pass a separate clean base checkout)');
    }
    for (const [relPath, hash] of collectBaseBlobEntries(baseAbs, opts.baseRef ?? 'HEAD').entries()) {
      entries.set(relPath, hash);
    }
  }
  return { entries, hashes };
}

function isUnchangedBaseBlob(relPath: string, buf: Buffer, base: ResolvedBaseBlobs): boolean {
  if (base.entries.size === 0 && base.hashes.size === 0) return false;
  const hash = sha256Buffer(buf);
  if (base.hashes.has(hash)) return true;
  if (base.entries.size > 0) {
    const posix = toPosixRel(relPath);
    if (base.entries.get(posix) === hash) return true;
  }
  return false;
}

interface TextScan {
  matched: boolean;
  patterns: string[];
  valueNames: string[];
  spanCount: number;
  redactedText: string;
}

function scanAndRedactText(
  text: string,
  patterns: Record<string, RegExp>,
  secretValues: Record<string, string>,
): TextScan {
  const matchedPatterns = new Set<string>();
  const matchedValues = new Set<string>();
  let spanCount = 0;
  let redacted = text;

  // Replace exact secret values longest-first so shorter substrings never mask prefixes of longer tokens.
  const orderedValues = Object.entries(secretValues)
    .filter(([, value]) => typeof value === 'string' && value.length >= 8)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of orderedValues) {
    if (!value || value.length < 8) continue;
    if (!redacted.includes(value)) continue;
    const parts = redacted.split(value);
    spanCount += parts.length - 1;
    matchedValues.add(name);
    redacted = parts.join(`[REDACTED:value:${name}]`);
  }

  for (const [name, re] of Object.entries(patterns)) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    redacted = redacted.replace(g, (match) => {
      if (isAllowedMatch(match)) return match;
      matchedPatterns.add(name);
      spanCount += 1;
      return `[REDACTED:${name}]`;
    });
  }

  return {
    matched: matchedPatterns.size > 0 || matchedValues.size > 0,
    patterns: [...matchedPatterns].sort(),
    valueNames: [...matchedValues].sort(),
    spanCount,
    redactedText: redacted,
  };
}

/** Scan bytes of unknown encoding as UTF-8 and as latin1. The result only says what matched, never a text to write back. */
function scanBytes(buf: Buffer, patterns: Record<string, RegExp>, secretValues: Record<string, string>): TextScan {
  const scans = [scanAndRedactText(buf.toString('utf8'), patterns, secretValues), scanAndRedactText(buf.toString('latin1'), patterns, secretValues)];
  return {
    matched: scans.some((s) => s.matched),
    patterns: scans.flatMap((s) => s.patterns),
    valueNames: scans.flatMap((s) => s.valueNames),
    spanCount: Math.max(...scans.map((s) => s.spanCount)),
    redactedText: '',
  };
}

interface FileInspection extends TextScan {
  /** The contents are binary or not valid UTF-8, so a match cannot be redacted in place and redactedText is empty. */
  binary: boolean;
  /** How many gzip layers wrap redactedText. */
  gzipLayers: number;
  gzipProblem?: GzipProblem;
}

function isGzip(buf: Buffer): boolean {
  return buf.length >= 3 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 0x08;
}

/** Decompress one gzip layer, every member of it. zlib stops without an error at a NUL byte after a member, so anything but NUL padding left unread counts as corrupt. */
function gunzipWhole(buf: Buffer, maxBytes: number): Buffer | GzipProblem {
  try {
    const { buffer, engine } = gunzipSync(buf, { maxOutputLength: maxBytes, info: true }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    return buf.subarray(engine.bytesWritten).every((byte) => byte === 0) ? buffer : 'corrupt';
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ERR_BUFFER_TOO_LARGE' ? 'oversized' : 'corrupt';
  }
}

/** Scan a file's bytes, looking inside gzip data (recognised by its magic bytes, whatever the file is called). */
function inspectFile(
  relPath: string,
  buf: Buffer,
  patterns: Record<string, RegExp>,
  secretValues: Record<string, string>,
  maxGzipBytes: number,
): FileInspection {
  const layers: TextScan[] = [];
  let content = buf;
  let gzipProblem: GzipProblem | undefined;
  while (isGzip(content) && !gzipProblem) {
    // A gzip header can carry a file name or comment in the clear. Recompressing drops it.
    layers.push(scanBytes(content, patterns, secretValues));
    const inner = layers.length > MAX_GZIP_LAYERS ? 'nested_too_deep' : gunzipWhole(content, maxGzipBytes);
    if (typeof inner === 'string') gzipProblem = inner;
    else content = inner;
  }
  const gzipLayers = layers.length;
  const binary = gzipProblem !== undefined || isBinaryOrNonUtf8(content);
  if (!gzipProblem) layers.push(binary ? scanBytes(content, patterns, secretValues) : scanAndRedactText(content.toString('utf8'), patterns, secretValues));
  if (binary && gzipLayers === 0 && /\.t?gz$/i.test(relPath)) gzipProblem = 'not_gzip';
  return {
    matched: layers.some((l) => l.matched),
    patterns: [...new Set(layers.flatMap((l) => l.patterns))].sort(),
    valueNames: [...new Set(layers.flatMap((l) => l.valueNames))].sort(),
    spanCount: layers.reduce((n, l) => n + l.spanCount, 0),
    redactedText: layers[layers.length - 1]!.redactedText,
    binary,
    gzipLayers,
    gzipProblem,
  };
}

function walkWorkspaceFiles(
  rootAbs: string,
  skipDirs: ReadonlySet<string>,
  onFile: (fullPath: string, st: Stats) => void,
  onUnreadable: (fullPath: string) => void,
): void {
  const walkGitLogs = (logsDir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(logsDir);
    } catch {
      onUnreadable(logsDir);
      return;
    }
    for (const name of entries) {
      const full = join(logsDir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        onUnreadable(full);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walkGitLogs(full);
      } else if (st.isFile()) {
        onFile(full, st);
      }
    }
  };

  const walkGitDir = (gitDir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(gitDir);
    } catch {
      onUnreadable(gitDir);
      return;
    }
    for (const name of entries) {
      const full = join(gitDir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        onUnreadable(full);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (name === 'logs') walkGitLogs(full);
        continue;
      }
      if (st.isFile() && GIT_TEXT_METADATA_FILES.has(name)) {
        onFile(full, st);
      }
    }
  };

  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      onUnreadable(dir);
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        onUnreadable(full);
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (skipDirs.has(name)) continue;
        if (name === '.git') {
          walkGitDir(full);
          continue;
        }
        walk(full);
        continue;
      }
      if (st.isFile()) {
        onFile(full, st);
      }
    }
  };

  walk(rootAbs);
}

/** Read-only workspace secret scan: reports matched files and pattern/value names without mutating disk or printing secrets. */
export function scanWorkspaceForSecrets(
  opts: Pick<SanitizeWorkspaceOptions, 'rootDir' | 'baseRepoDir' | 'baseRef' | 'baseBlobHashes' | 'secretValues' | 'extraPatterns' | 'skipDirs' | 'maxGzipBytes'>,
): WorkspaceScanReport {
  const rootAbs = resolve(opts.rootDir);
  const baseBlobs = resolveBaseBlobs(rootAbs, opts);
  const patterns: Record<string, RegExp> = { ...TOKEN_PATTERNS, ...(opts.extraPatterns ?? {}) };
  const secretValues = opts.secretValues ?? {};
  const skipDirs = opts.skipDirs ?? DEFAULT_SKIP_DIRS;
  const maxGzipBytes = opts.maxGzipBytes ?? DEFAULT_MAX_GZIP_BYTES;

  const report: WorkspaceScanReport = {
    rootDir: rootAbs,
    scanned_files: 0,
    skipped_base_blobs: 0,
    unreadable_files: 0,
    gzip_problems: [],
    matches: [],
  };

  walkWorkspaceFiles(
    rootAbs,
    skipDirs,
    (full) => {
      const rel = relative(rootAbs, full);
      let buf: Buffer;
      try {
        buf = readFileSync(full);
      } catch {
        report.unreadable_files += 1;
        return;
      }
      report.scanned_files += 1;
      if (isUnchangedBaseBlob(rel, buf, baseBlobs)) {
        report.skipped_base_blobs += 1;
        return;
      }
      const res = inspectFile(rel, buf, patterns, secretValues, maxGzipBytes);
      if (res.gzipProblem) {
        report.unreadable_files += 1;
        report.gzip_problems.push({ relPath: rel, gzipProblem: res.gzipProblem });
      }
      if (res.matched) {
        report.matches.push({
          relPath: rel,
          patterns: res.patterns,
          valueNames: res.valueNames,
          spanCount: res.spanCount,
          binary: res.binary,
        });
      }
    },
    () => {
      report.unreadable_files += 1;
    },
  );

  return report;
}

/**
 * Sanitize a workspace or session directory per file without ever deleting parent/session directories.
 * - Unchanged base-repo blobs (matching both path and SHA-256 at baseRef in a separate baseRepoDir) are skipped untouched.
 * - Plain-text .git metadata files (config, COMMIT_EDITMSG, FETCH_HEAD, packed-refs, description, MERGE_MSG, logs/**) are scanned and sanitized.
 * - In 'redact' mode: valid UTF-8 text files are atomically redacted in-place; binary or non-UTF-8 matches are quarantined individually outside rootDir.
 * - Gzip files follow the same rules on their decompressed contents; one that cannot be read in full (corrupt, past maxGzipBytes, nested too deep, or binary data named .gz) is quarantined in either mode with a gzipProblem.
 * - In 'quarantine' mode: each matched file is moved individually into quarantineDir (outside rootDir) preserving its relative path.
 */
export function sanitizeWorkspace(opts: SanitizeWorkspaceOptions): SanitizeWorkspaceReport {
  const mode: SanitizeMode = opts.mode ?? 'redact';
  if (mode !== 'redact' && mode !== 'quarantine') {
    throw new Error(`sanitize-workspace: mode must be redact or quarantine, not ${JSON.stringify(mode)}`);
  }
  const rootAbs = resolve(opts.rootDir);
  if (!existsSync(rootAbs)) {
    throw new Error(`sanitize-workspace: rootDir does not exist: ${rootAbs}`);
  }
  if (mode === 'quarantine' && !opts.quarantineDir) {
    throw new Error('sanitize-workspace: mode="quarantine" requires quarantineDir');
  }
  const quarantineRoot = resolve(opts.quarantineDir ?? `${rootAbs}.quarantine`);
  if (isSameOrInside(quarantineRoot, rootAbs) || isSameOrInside(rootAbs, quarantineRoot)) {
    throw new Error('sanitize-workspace: quarantineDir must lie outside rootDir');
  }
  const baseBlobs = resolveBaseBlobs(rootAbs, opts);
  const patterns: Record<string, RegExp> = { ...TOKEN_PATTERNS, ...(opts.extraPatterns ?? {}) };
  const secretValues = opts.secretValues ?? {};
  const skipDirs = opts.skipDirs ?? DEFAULT_SKIP_DIRS;
  const maxGzipBytes = opts.maxGzipBytes ?? DEFAULT_MAX_GZIP_BYTES;

  const report: SanitizeWorkspaceReport = {
    rootDir: rootAbs,
    mode,
    scanned_files: 0,
    skipped_base_blobs: 0,
    redacted_files: 0,
    quarantined_files: 0,
    unreadable_files: 0,
    findings: [],
  };

  walkWorkspaceFiles(
    rootAbs,
    skipDirs,
    (full, st) => {
      const rel = relative(rootAbs, full);
      let buf: Buffer;
      try {
        buf = readFileSync(full);
      } catch {
        report.unreadable_files += 1;
        report.findings.push({ relPath: rel, action: 'unreadable', patterns: [], valueNames: [], spanCount: 0 });
        return;
      }
      report.scanned_files += 1;
      if (isUnchangedBaseBlob(rel, buf, baseBlobs)) {
        report.skipped_base_blobs += 1;
        return;
      }

      const res = inspectFile(rel, buf, patterns, secretValues, maxGzipBytes);
      if (!res.matched && !res.gzipProblem) return;

      if (mode === 'quarantine' || res.binary) {
        const dest = join(quarantineRoot, rel);
        moveIndividualFile(full, dest);
        report.quarantined_files += 1;
        report.findings.push({
          relPath: rel,
          action: 'quarantined',
          patterns: res.patterns,
          valueNames: res.valueNames,
          spanCount: res.spanCount,
          quarantinedTo: dest,
          ...(res.gzipProblem ? { gzipProblem: res.gzipProblem } : {}),
        });
      } else {
        const tmpFile = `${full}.sanitize-${process.pid}-${randomUUID().slice(0, 8)}.tmp`;
        let data: Buffer = Buffer.from(res.redactedText, 'utf8');
        for (let i = 0; i < res.gzipLayers; i++) data = gzipSync(data);
        try {
          writeFileSync(tmpFile, data, { mode: st.mode & 0o777 });
          chmodSync(tmpFile, st.mode & 0o777);
          renameSync(tmpFile, full);
        } catch (err) {
          try { unlinkSync(tmpFile); } catch { /* ignore cleanup error */ }
          throw err;
        }
        report.redacted_files += 1;
        report.findings.push({
          relPath: rel,
          action: 'redacted',
          patterns: res.patterns,
          valueNames: res.valueNames,
          spanCount: res.spanCount,
        });
      }
    },
    (full) => {
      report.unreadable_files += 1;
      report.findings.push({ relPath: relative(rootAbs, full) || '.', action: 'unreadable', patterns: [], valueNames: [], spanCount: 0 });
    },
  );

  return report;
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const one = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const rootDir = one('--root');
  const mode = (one('--mode') ?? 'redact') as SanitizeMode;
  const quarantineDir = one('--quarantine-dir');
  const baseRepoDir = one('--base-repo');
  const baseRef = one('--base-ref');
  const dryRun = argv.includes('--dry-run');
  const asJson = argv.includes('--json');

  if (!rootDir || argv.includes('--help') || argv.includes('-h')) {
    console.error(
      'usage: bun runner/sanitize-workspace.ts --root <dir> [--mode redact|quarantine] [--quarantine-dir <dir>] [--base-repo <git dir>] [--base-ref <rev>] [--dry-run] [--json]',
    );
    process.exit(argv.includes('--help') || argv.includes('-h') ? 0 : 2);
  }
  try {
    if (dryRun) {
      const scan = scanWorkspaceForSecrets({ rootDir, baseRepoDir, baseRef });
      if (asJson) console.log(JSON.stringify(scan, null, 2));
      else console.log(`sanitize-workspace: scanned ${scan.scanned_files} file(s), skipped ${scan.skipped_base_blobs} base blob(s), ${scan.matches.length} match(es), unreadable ${scan.unreadable_files}`);
      process.exit(scan.matches.length > 0 || scan.unreadable_files > 0 ? 1 : 0);
    }
    const report = sanitizeWorkspace({ rootDir, mode, quarantineDir, baseRepoDir, baseRef });
    if (asJson) console.log(JSON.stringify(report, null, 2));
    else console.log(`sanitize-workspace: scanned ${report.scanned_files} file(s), skipped ${report.skipped_base_blobs} base blob(s), redacted ${report.redacted_files}, quarantined ${report.quarantined_files}, unreadable ${report.unreadable_files}`);
    process.exit(report.unreadable_files > 0 ? 1 : 0);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(2);
  }
}
