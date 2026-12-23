#!/usr/bin/env bun
// Content-addressed per-trial directory archives (docs/raw-archive.md#per-trial-directory-archives):
// pack a run's unpacked per-trial tree (docs/benchmarks/<run>/.../trials/) into a deterministic PAX tar.zst
// attached to a tagged GitHub Release, verify its SHA-256 round-trip against the source tree, commit only the
// compact trials.manifest.json in git, and fetch/verify on demand when running full verification.
//
//   bun scripts/archive/trials.ts pack --run <folder> --target <relpath> --out <dir>
//                                      [--repo <owner/name>] [--tag <tag>] [--level <n>] [--part-mb <n>] [--source-commit <sha>]
//   bun scripts/archive/trials.ts verify --manifest <path> --dir <archive-dir> [--compare <source-dir>]
//   bun scripts/archive/trials.ts publish --manifest <path> --dir <archive-dir> [--repo <owner/name>]
//   bun scripts/archive/trials.ts fetch --manifest <path> [--cache <dir>] [--extract <dir>] [--force] [--offline]
//   bun scripts/archive/trials.ts check [--root <dir>]
//   bun scripts/archive/trials.ts migrate --run <folder> --out <work-dir> [--repo <owner/name>] [--level <n>] [--publish] [--replace]
//
// Nothing from a scanned file's contents is printed on secret refusal. Exit 0 on success, 2 on any refusal.

import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { latin1Values, setKeyValues } from '../key-values.ts';
import { ALLOW, TOKEN_PATTERNS } from '../publish-audit.ts';
import { entryHead, EXTRA_PATTERNS, readIndex, type TrialsRef } from './raw.ts';

export const TRIALS_ARCHIVE_SCHEMA = 'harness-evals/trials-archive/1';
export const TRIALS_MANIFEST_NAME = 'trials.manifest.json';
export const DEFAULT_TRIALS_REPO = 'garrytan/g-harness-evals';
export const ALLOWED_ARCHIVE_REPOS = new Set(['garrytan/g-harness-evals', 'garrytan/harness-evals']);
export const DEFAULT_MAX_ENTRIES = 250_000;
export const DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_PART_BYTES = 1900 * 1024 * 1024;

const ROOT = resolve(import.meta.dir, '..', '..');
const MiB = 1024 * 1024;
const SCAN_GZ_MAX = 512 * MiB;
const CHUNK_BYTES = 64 * MiB;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_TAG = /^trials-[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_TRAILER_BYTES = MiB;
const FILES_LIST_ENTRY = '_trials_archive/files.jsonl';
const enc = new TextEncoder();

export interface TrialsArchiveAsset {
  name: string;
  url: string;
  bytes: number;
  sha256: string;
}

export interface TrialsManifest {
  schema: typeof TRIALS_ARCHIVE_SCHEMA;
  run: string;
  target: string;
  archive_id: string;
  repo: string;
  tag: string;
  created_at: string;
  source_commit?: string;
  totals: {
    files: number;
    bytes_raw: number;
    bytes_compressed: number;
  };
  tree_sha256: string;
  files_list: TrialsArchiveAsset;
  parts: TrialsArchiveAsset[];
}

export interface TrialsFileRecord {
  path: string;
  bytes: number;
  sha256: string;
}

export interface PackTrialsOptions {
  run: string;
  target: string;
  srcDir: string;
  outDir: string;
  repo?: string;
  tag?: string;
  level?: number;
  partBytes?: number;
  sourceCommit?: string;
  createdAt?: string;
  manifestOut?: string;
}

export interface PackTrialsResult {
  manifest: TrialsManifest;
  manifestPath: string;
  outDir: string;
}

export interface VerifyTrialsResult {
  ok: boolean;
  tree_sha256: string;
  files: number;
  bytes_raw: number;
  bytes_compressed: number;
  problems: string[];
}

export interface FetchTrialsOptions {
  cacheDir?: string;
  extractDir?: string;
  force?: boolean;
  allowNetwork?: boolean;
  maxEntries?: number;
  maxBytes?: number;
  maxFilesListBytes?: number;
}

export interface HydrateResult {
  tree_sha256: string;
  cachedParts: string[];
  downloadedParts: string[];
  extractedDir?: string;
  files: number;
}

const pad512 = (n: number) => new Uint8Array((512 - (n % 512)) % 512);
const shaBuf = (b: Uint8Array | string) => createHash('sha256').update(b).digest('hex');

const SHA_FILE_BUF = new Uint8Array(256 * 1024);

function shaFile(path: string): { bytes: number; sha256: string } {
  const h = createHash('sha256');
  const fd = openSync(path, 'r');
  let bytes = 0;
  let n: number;
  try {
    while ((n = readSync(fd, SHA_FILE_BUF, 0, SHA_FILE_BUF.length, null)) > 0) {
      h.update(SHA_FILE_BUF.subarray(0, n));
      bytes += n;
    }
  } finally {
    closeSync(fd);
  }
  return { bytes, sha256: h.digest('hex') };
}

function deterministicGzip(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(gzipSync(data, { level: 9 }));
  if (out.length >= 10) {
    out[4] = 0;
    out[5] = 0;
    out[6] = 0;
    out[7] = 0;
    out[9] = 3;
  }
  return out;
}

export function defaultCacheDir(): string {
  if (process.env.HARNESS_EVALS_ARCHIVE_CACHE) return resolve(process.env.HARNESS_EVALS_ARCHIVE_CACHE);
  const xdg = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(xdg, 'harness-evals', 'trials-archives');
}

export function validateSafeRelativePath(p: string): string | null {
  if (!p || typeof p !== 'string') return 'path is empty';
  if (p.startsWith('/') || p.endsWith('/') || p.includes('\\') || p.includes('\0')) return 'unsafe path: ' + p;
  for (const ch of p) {
    const code = ch.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return 'control character in path';
  }
  const segs = p.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) return 'unsafe path segment in ' + p;
  return null;
}

export function manifestPathForTarget(targetRel: string): string {
  const norm = targetRel.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  if (norm === 'trials') return TRIALS_MANIFEST_NAME;
  if (!norm.endsWith('/trials')) throw new Error('target must end with /trials (got ' + targetRel + ')');
  return norm.slice(0, -'/trials'.length) + '/' + TRIALS_MANIFEST_NAME;
}

export function targetForManifestPath(manifestRel: string): string {
  const norm = manifestRel.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  if (norm === TRIALS_MANIFEST_NAME) return 'trials';
  if (!norm.endsWith('/' + TRIALS_MANIFEST_NAME)) throw new Error('manifest path must end with /' + TRIALS_MANIFEST_NAME + ' (got ' + manifestRel + ')');
  return norm.slice(0, -('/' + TRIALS_MANIFEST_NAME).length) + '/trials';
}

export function targetSlug(targetRel: string): string {
  return targetRel.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9._-]+/g, '-');
}

/** True when a trials/ directory holds per-trial subdirectories rather than only flat summary JSONL lists. */
export function isPerTrialDir(dir: string): boolean {
  if (!existsSync(dir)) return false;
  const st = lstatSync(dir);
  if (!st.isDirectory()) return false;
  for (const name of readdirSync(dir)) {
    const child = lstatSync(join(dir, name));
    if (child.isDirectory()) return true;
  }
  return false;
}

export function discoverTrialDirs(runDir: string): string[] {
  const found: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      if (/(custody|sealed)/i.test(name)) continue;
      const abs = join(dir, name);
      const st = lstatSync(abs);
      if (!st.isDirectory()) continue;
      const next = rel ? rel + '/' + name : name;
      if (name === 'trials') {
        if (isPerTrialDir(abs)) found.push(next);
        continue;
      }
      visit(abs, next);
    }
  };
  if (existsSync(runDir) && lstatSync(runDir).isDirectory()) visit(runDir, '');
  return found.sort();
}

export function discoverTrialManifests(runDir: string): string[] {
  const found: string[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const st = lstatSync(abs);
      const next = rel ? rel + '/' + name : name;
      if (st.isDirectory()) {
        if (name === 'trials') continue;
        visit(abs, next);
      } else if (st.isFile() && name === TRIALS_MANIFEST_NAME) {
        found.push(next);
      }
    }
  };
  if (existsSync(runDir) && lstatSync(runDir).isDirectory()) visit(runDir, '');
  return found.sort();
}

// ---- Safety scanning (refuses custody, private spend, credentials, and live tokens; preserves exact bytes) ----
const FORBIDDEN_PATHS: { name: string; re: RegExp }[] = [
  { name: 'age', re: /(\.age|\.age-key|identity\.age[^/]*)(\.(gz|zst|xz|bz2))?$/i },
  { name: 'custody', re: /(^|\/)[^/]*(custody|sealed)[^/]*(\/|$)/i },
  { name: 'heldout', re: /(^|\/)(held-?out)(\/|$)/i },
  { name: 'ssh', re: /(^|\/)\.ssh(\/|$)|(^|\/)id_(rsa|ed25519|ecdsa)[^/]*$|\.pem(\.(gz|zst|xz|bz2))?$|(^|\/)(ubi-state|ubi-runner-state|ubirun-[^/]*)(\/|$)/i },
  { name: 'credentials', re: /(^|\/)(\.env(\.[^/]*)?|\.netrc|\.git-credentials|hosts\.yml|keys\.env|secrets?\.(json|env|ya?ml))(\.(gz|zst|xz|bz2))?$/i },
  { name: 'public-safety-deny', re: /(^|\/)(preset-system-prompt[^/]*\.txt|stub-system-prompt\.txt|access-log\.jsonl|drive-paths[^/]*\.json|[^/]*\.drive\.json|[^/]*\.local\.json)(\.(gz|zst|xz|bz2))?$|(^|\/)solution\/solve\.sh(\.(gz|zst|xz|bz2))?$/i },
  { name: 'set-r', re: /(^|\/)(set-?r|setR[^/]*)(\/|$)|(^|\/)setR\.jsonl$/i },
  { name: 'spend-internal', re: /(^|\/)(spend-internal\.md|spend\.json|spend-reconciliation[^/]*|[^/]*ledger[^/]*\.sqlite(?:-(?:wal|shm|journal))?|ledger-summary[^/]*|proxy-usage[^/]*\.ndjson|proxy[^/]*\.log|leases\.jsonl|[^/]*lease[^/]*\.log|infra-lease\.json|[^/]*shard-vm[^/]*\.json|fanout[^/]*\.json)(\.(gz|zst|xz|bz2))?$/i },
];

const PUBLIC_SAFETY_SCAN_RULE_IDS = ['provider-key-shape', 'capy-log-link', 'jam-id', 'drive-path'] as const;

function loadPublicSafetyScanPatterns(): [string, RegExp][] {
  const rulesPath = join(ROOT, 'scripts/public-safety/rules.json');
  const parsed = JSON.parse(readFileSync(rulesPath, 'utf8')) as {
    rules: { id: string; patterns: string[]; ignore_case?: boolean }[];
  };
  const byId = new Map(parsed.rules.map((r) => [r.id, r]));
  const out: [string, RegExp][] = [];
  for (const id of PUBLIC_SAFETY_SCAN_RULE_IDS) {
    const rule = byId.get(id);
    if (!rule || !rule.patterns.length) {
      throw new Error('scripts/public-safety/rules.json is missing required rule ' + id);
    }
    const flags = rule.ignore_case ? 'gi' : 'g';
    for (const pat of rule.patterns) out.push([id, new RegExp(pat, flags)]);
  }
  return out;
}

const TRIAL_SCAN_PATTERNS: [string, RegExp][] = [
  ...Object.entries(TOKEN_PATTERNS),
  ['private_key', EXTRA_PATTERNS.private_key!],
  ['pem_header', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g],
  ['age_identity', EXTRA_PATTERNS.age_identity!],
  ['github_other', EXTRA_PATTERNS.github_other!],
  ['huggingface', EXTRA_PATTERNS.huggingface!],
  ['basic_auth', EXTRA_PATTERNS.basic_auth!],
  ['personal', EXTRA_PATTERNS.personal!],
  ...loadPublicSafetyScanPatterns(),
];

const isAllowedHit = (hit: string) => ALLOW.some((a) => a.test(hit));

function scanBytesForSecrets(buf: Uint8Array): string[] {
  const values = latin1Values(setKeyValues());
  const found = new Set<string>();
  const step = CHUNK_BYTES;
  const overlap = 16 * 1024;
  for (let off = 0; off < buf.length; off += step) {
    const s = Buffer.from(buf.subarray(off, Math.min(buf.length, off + step + overlap))).toString('latin1');
    if (values.some((value) => s.includes(value))) found.add('key_value');
    for (const [name, re] of TRIAL_SCAN_PATTERNS) {
      re.lastIndex = 0;
      for (const m of s.matchAll(re)) {
        if (!isAllowedHit(m[0])) {
          found.add(name);
          break;
        }
      }
    }
  }
  return [...found].sort();
}

function detectCompressedMagic(buf: Uint8Array): 'gzip' | 'zstd' | 'zip' | 'xz' | 'bzip2' | '7z' | null {
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) return 'gzip';
  if (buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd) return 'zstd';
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) return 'zip';
  if (buf.length >= 6 && buf[0] === 0xfd && buf[1] === 0x37 && buf[2] === 0x7a && buf[3] === 0x58 && buf[4] === 0x5a && buf[5] === 0x00) return 'xz';
  if (buf.length >= 3 && buf[0] === 0x42 && buf[1] === 0x5a && buf[2] === 0x68) return 'bzip2';
  if (buf.length >= 6 && buf[0] === 0x37 && buf[1] === 0x7a && buf[2] === 0xbc && buf[3] === 0xaf && buf[4] === 0x27 && buf[5] === 0x1c) return '7z';
  return null;
}

function isTarBuffer(buf: Uint8Array): boolean {
  return buf.length >= 262 && buf[257] === 0x75 && buf[258] === 0x73 && buf[259] === 0x74 && buf[260] === 0x61 && buf[261] === 0x72;
}

const APPROVED_PUBLIC_PERSONAL_HITS: Readonly<Record<string, string>> = {
  // Already-public gbrain-install-2026-11 transcripts whose only EXTRA_PATTERNS hit is public gbrain repo text (CLAUDE.md, llms-full.txt, and git ls-remote branch names).
  'codex-sol-paste-gbrain-install/gbrain-install/r6/logs/turns/turn-0001.codex.jsonl':
    '01ecf005c3af02114828ba9918f9f53adeee596055c3add4fd2a9ff6ff2d9b42',
  'hermes-particle-bare-gbrain-install/gbrain-install/r5/logs/turns/turn-0001.hermes-session.jsonl':
    '81c8565f9dbf8d44ee9cf9d5a7498b8840a4e0e3e5c213c3a004378f05505b6c',
  'openclaw-particle-bare-gbrain-install/gbrain-install/r3/logs/turns/turn-0001.openclaw-session.jsonl':
    'cf09f8bb1c31eca835f6fcc2868ce6e3ba5f3d4b8a3003c6deaedf2075a20f73',
};

export function scanTrialFile(rel: string, data: Uint8Array): string[] {
  const hits: string[] = [];
  for (const r of FORBIDDEN_PATHS) if (r.re.test(rel)) hits.push('forbidden-path:' + r.name);
  const pathTokens = scanBytesForSecrets(enc.encode(rel));
  if (pathTokens.length) hits.push('secret-in-path:' + pathTokens.join(','));

  const lower = rel.toLowerCase();
  if (lower.endsWith('.tar') || lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || isTarBuffer(data)) {
    hits.push('compressed-unscannable:tar');
    return hits;
  }
  const magic = detectCompressedMagic(data);
  if (magic === 'zstd' || magic === 'zip' || magic === 'xz' || magic === 'bzip2' || magic === '7z') {
    hits.push('compressed-unscannable:' + magic);
    return hits;
  }
  if (!magic && (lower.endsWith('.zst') || lower.endsWith('.zip') || lower.endsWith('.xz') || lower.endsWith('.bz2') || lower.endsWith('.7z'))) {
    hits.push('compressed-unscannable:ext');
    return hits;
  }

  const found = new Set<string>();
  for (const name of scanBytesForSecrets(data)) found.add(name);
  if (magic === 'gzip' || lower.endsWith('.gz')) {
    let payload: Uint8Array;
    try {
      payload = new Uint8Array(gunzipSync(data, { maxOutputLength: SCAN_GZ_MAX }));
    } catch {
      hits.push('unreadable-gzip');
      return hits;
    }
    if (isTarBuffer(payload)) {
      hits.push('compressed-nested:tar');
      return hits;
    }
    const innerMagic = detectCompressedMagic(payload);
    if (innerMagic) {
      hits.push('compressed-nested:' + innerMagic);
      return hits;
    }
    for (const name of scanBytesForSecrets(payload)) found.add(name);
  }
  if (found.has('personal') && APPROVED_PUBLIC_PERSONAL_HITS[rel] === shaBuf(data)) {
    found.delete('personal');
  }
  for (const name of [...found].sort()) hits.push('token:' + name);
  return hits;
}

// ---- Manifest validation --------------------------------------------------------------------------------------
function releaseUrlFor(repo: string, tag: string, name: string): string {
  return 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name;
}

export function validateTrialsManifest(
  manifest: unknown,
  expectedRun?: string,
  expectedManifestRel?: string,
): string[] {
  const errs: string[] = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return ['manifest must be a JSON object'];
  }
  const m = manifest as Partial<TrialsManifest>;
  if (m.schema !== TRIALS_ARCHIVE_SCHEMA) errs.push('schema must be ' + TRIALS_ARCHIVE_SCHEMA);
  if (typeof m.run !== 'string' || !SAFE_NAME.test(m.run)) errs.push('run must be a safe folder name');
  else if (expectedRun && m.run !== expectedRun) errs.push('run is ' + m.run + ', expected ' + expectedRun);

  if (typeof m.target !== 'string') errs.push('target must be a string');
  else {
    const pathErr = validateSafeRelativePath(m.target);
    if (pathErr) errs.push('target: ' + pathErr);
    else if (m.target !== 'trials' && !m.target.endsWith('/trials')) errs.push('target must end with /trials');
    if (expectedManifestRel) {
      try {
        const want = targetForManifestPath(expectedManifestRel);
        if (m.target !== want) errs.push('target is ' + m.target + ', expected ' + want + ' for ' + expectedManifestRel);
      } catch (e) {
        errs.push((e as Error).message);
      }
    }
  }

  if (typeof m.archive_id !== 'string' || !SAFE_NAME.test(m.archive_id)) errs.push('archive_id must be a safe identifier');
  if (typeof m.repo !== 'string' || !ALLOWED_ARCHIVE_REPOS.has(m.repo)) errs.push('repo must be garrytan/g-harness-evals or garrytan/harness-evals');
  if (typeof m.tag !== 'string' || !SAFE_TAG.test(m.tag)) errs.push('tag must match trials-<name>');
  if (typeof m.created_at !== 'string' || Number.isNaN(Date.parse(m.created_at))) errs.push('created_at must be an ISO-8601 timestamp');
  if (m.source_commit !== undefined && (typeof m.source_commit !== 'string' || !HEX40.test(m.source_commit))) {
    errs.push('source_commit must be a 40-character lowercase hex commit id');
  }
  if (typeof m.tree_sha256 !== 'string' || !HEX64.test(m.tree_sha256)) errs.push('tree_sha256 must be 64 lowercase hex characters');

  if (!m.totals || typeof m.totals !== 'object') {
    errs.push('totals is required');
  } else {
    if (!Number.isInteger(m.totals.files) || m.totals.files <= 0) errs.push('totals.files must be a positive integer');
    if (!Number.isInteger(m.totals.bytes_raw) || m.totals.bytes_raw < 0) errs.push('totals.bytes_raw must be a non-negative integer');
    if (!Number.isInteger(m.totals.bytes_compressed) || m.totals.bytes_compressed <= 0) errs.push('totals.bytes_compressed must be a positive integer');
  }

  const checkAsset = (label: string, a: unknown) => {
    if (!a || typeof a !== 'object') { errs.push(label + ' must be an object'); return null; }
    const x = a as Partial<TrialsArchiveAsset>;
    if (typeof x.name !== 'string' || !SAFE_NAME.test(x.name)) errs.push(label + '.name must be a safe file name');
    if (typeof x.sha256 !== 'string' || !HEX64.test(x.sha256)) errs.push(label + '.sha256 must be 64 lowercase hex characters');
    if (!Number.isInteger(x.bytes) || (x.bytes ?? 0) <= 0) errs.push(label + '.bytes must be a positive integer');
    if (typeof m.repo === 'string' && typeof m.tag === 'string' && typeof x.name === 'string') {
      const wantUrl = releaseUrlFor(m.repo, m.tag, x.name);
      if (x.url !== wantUrl) errs.push(label + '.url must be ' + wantUrl);
    } else if (typeof x.url !== 'string') {
      errs.push(label + '.url must be a string');
    }
    return x;
  };

  const fl = checkAsset('files_list', m.files_list);
  if (fl && typeof fl.bytes === 'number' && fl.bytes > SCAN_GZ_MAX) {
    errs.push('files_list.bytes exceeds maximum ' + SCAN_GZ_MAX);
  }

  if (!Array.isArray(m.parts) || m.parts.length === 0) {
    errs.push('parts must be a non-empty array');
  } else {
    const names = new Set<string>();
    let sumBytes = 0;
    for (const [i, p] of m.parts.entries()) {
      const a = checkAsset('parts[' + i + ']', p);
      if (a?.name) {
        if (names.has(a.name)) errs.push('duplicate part name ' + a.name);
        names.add(a.name);
      }
      if (typeof a?.bytes === 'number') sumBytes += a.bytes;
    }
    if (m.totals && typeof m.totals.bytes_compressed === 'number' && sumBytes !== m.totals.bytes_compressed) {
      errs.push('sum of parts bytes (' + sumBytes + ') does not equal totals.bytes_compressed (' + m.totals.bytes_compressed + ')');
    }
  }
  return errs;
}

export class TrialsArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrialsArchiveError';
  }
}

// ---- Safe streaming PAX + ustar tar reader -------------------------------------------------------------------
export async function readSafeTar(
  stream: ReadableStream<Uint8Array>,
  onEntry: (path: string, data: Uint8Array) => void | Promise<void>,
  limits: { maxEntries?: number; maxBytes?: number; maxEntryBytes?: Record<string, number> } = {},
): Promise<{ entries: number; bytes: number }> {
  const maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxEntryBytes = limits.maxEntryBytes ?? {};
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let have = 0;
  let done = false;
  const need = async (n: number): Promise<boolean> => {
    while (have < n && !done) {
      const r = await reader.read();
      if (r.done) done = true;
      else if (r.value.length > 0) { chunks.push(r.value); have += r.value.length; }
    }
    return have >= n;
  };
  const take = (n: number): Uint8Array => {
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const c = chunks[0]!;
      const k = Math.min(c.length, n - off);
      out.set(c.subarray(0, k), off);
      off += k;
      if (k === c.length) chunks.shift();
      else chunks[0] = c.subarray(k);
    }
    have -= n;
    return out;
  };
  const str = (b: Uint8Array) => {
    const i = b.indexOf(0);
    return Buffer.from(i >= 0 ? b.subarray(0, i) : b).toString('utf8');
  };

  let entries = 0;
  let totalBytes = 0;
  const seenPaths = new Set<string>();
  let pax: Record<string, string> = {};
  let hasPendingPax = false;
  let completed = false;

  try {
    for (;;) {
      if (!(await need(512))) throw new Error('truncated tar: missing end block');
      const h = take(512);
      if (h.every((x) => x === 0)) {
        if (hasPendingPax) throw new Error('dangling PAX header before tar end block');
        let trailerBytes = 512;
        const checkZeros = (buf: Uint8Array) => {
          trailerBytes += buf.length;
          if (trailerBytes > MAX_TRAILER_BYTES) throw new Error('excessive tar trailing padding');
          for (let i = 0; i < buf.length; i++) {
            if (buf[i] !== 0) throw new Error('non-zero trailing data after tar end block');
          }
        };
        while (chunks.length) checkZeros(chunks.shift()!);
        have = 0;
        while (!done) {
          const r = await reader.read();
          if (r.done) { done = true; break; }
          if (r.value && r.value.length) checkZeros(r.value);
        }
        completed = true;
        return { entries, bytes: totalBytes };
      }
      const type = String.fromCharCode(h[156]!);
      const octRaw = str(h.subarray(124, 136)).trim();
      if (octRaw && !/^[0-7]+$/.test(octRaw)) throw new Error('invalid octal tar entry size');
      let size = octRaw ? parseInt(octRaw, 8) : 0;
      const isPaxHeader = type === 'x';
      if (!isPaxHeader && pax.size !== undefined) {
        if (!/^(0|[1-9][0-9]*)$/.test(pax.size)) throw new Error('invalid PAX size value');
        size = Number(pax.size);
      }
      if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid tar entry size');

      const ustarPrefix = str(h.subarray(345, 500));
      const ustarName = str(h.subarray(0, 100));
      const rawName = !isPaxHeader && pax.path !== undefined ? pax.path : (ustarPrefix ? ustarPrefix + '/' + ustarName : ustarName);
      const padded = size + ((512 - (size % 512)) % 512);

      if (isPaxHeader) {
        if (hasPendingPax) throw new Error('unexpected consecutive PAX extended header');
        if (size > MiB) throw new Error('PAX header too large');
        entries++;
        if (entries > maxEntries) throw new Error('tar entry count exceeds cap of ' + maxEntries);
        totalBytes += padded;
        if (totalBytes > maxBytes) throw new Error('tar uncompressed bytes exceed cap of ' + maxBytes);
        if (!(await need(padded))) throw new Error('truncated PAX header');
        const data = take(padded).subarray(0, size);
        pax = {};
        hasPendingPax = true;
        const buf = Buffer.from(data);
        let bytePos = 0;
        while (bytePos < buf.length) {
          const sp = buf.indexOf(0x20, bytePos);
          if (sp <= bytePos) throw new Error('malformed PAX record');
          const lenText = buf.subarray(bytePos, sp).toString('ascii');
          if (!/^[1-9][0-9]*$/.test(lenText)) throw new Error('malformed PAX record length');
          const recLen = Number(lenText);
          if (!Number.isSafeInteger(recLen) || recLen <= sp - bytePos + 2 || bytePos + recLen > buf.length) {
            throw new Error('malformed PAX record bounds');
          }
          const body = buf.subarray(sp + 1, bytePos + recLen).toString('utf8');
          if (!body.endsWith('\n')) throw new Error('malformed PAX record terminator');
          const eq = body.indexOf('=');
          if (eq <= 0) throw new Error('malformed PAX key/value');
          const key = body.slice(0, eq);
          if (key !== 'path' && key !== 'size') throw new Error('unsupported PAX key ' + key);
          pax[key] = body.slice(eq + 1, -1);
          bytePos += recLen;
        }
        continue;
      }

      pax = {};
      hasPendingPax = false;

      if (type !== '0' && type !== '\0') {
        throw new Error('refused non-regular tar entry type ' + JSON.stringify(type) + ' for ' + rawName);
      }

      const pathErr = validateSafeRelativePath(rawName);
      if (pathErr) throw new Error(pathErr);
      if (seenPaths.has(rawName)) throw new Error('duplicate tar entry ' + rawName);
      seenPaths.add(rawName);

      entries++;
      if (entries > maxEntries) throw new Error('tar entry count exceeds cap of ' + maxEntries);
      const entryCap = Object.prototype.hasOwnProperty.call(maxEntryBytes, rawName) ? maxEntryBytes[rawName] : undefined;
      if (entryCap !== undefined && size > entryCap) {
        throw new Error('tar entry ' + rawName + ' size ' + size + ' exceeds cap of ' + entryCap);
      }
      totalBytes += size;
      if (totalBytes > maxBytes) throw new Error('tar uncompressed bytes exceed cap of ' + maxBytes);

      if (!(await need(padded))) throw new Error('truncated tar entry ' + rawName);
      const data = take(padded).subarray(0, size);
      await onEntry(rawName, data);
    }
  } finally {
    if (!completed) {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
  }
}

// ---- Walk helper (refuses symlinks and special files) --------------------------------------------------------
function walkRegularFiles(rootDir: string): { abs: string; rel: string; bytes: number }[] {
  const out: { abs: string; rel: string; bytes: number }[] = [];
  const visit = (dir: string, rel: string) => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      const next = rel ? rel + '/' + name : name;
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) throw new Error('refused symbolic link ' + next);
      if (st.isDirectory()) {
        visit(abs, next);
      } else if (st.isFile()) {
        const pathErr = validateSafeRelativePath(next);
        if (pathErr) throw new Error(pathErr);
        out.push({ abs, rel: next, bytes: st.size });
      } else {
        throw new Error('refused non-regular file ' + next);
      }
    }
  };
  visit(rootDir, '');
  return out;
}

// ---- Pack ----------------------------------------------------------------------------------------------------
export async function packTrialsDir(o: PackTrialsOptions): Promise<PackTrialsResult> {
  if (!SAFE_NAME.test(o.run)) throw new Error('invalid run folder name: ' + o.run);
  const targetNorm = o.target.replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
  const pathErr = validateSafeRelativePath(targetNorm);
  if (pathErr) throw new Error('invalid target: ' + pathErr);
  if (targetNorm !== 'trials' && !targetNorm.endsWith('/trials')) throw new Error('target must end with /trials');
  if (targetNorm.split('/').slice(0, -1).includes('trials')) throw new Error('invalid target: parent path must not contain a trials/ segment');
  for (const r of FORBIDDEN_PATHS) {
    if (r.re.test(targetNorm)) throw new Error('refused target ' + targetNorm + ' (forbidden-path:' + r.name + ')');
  }
  const slug = targetSlug(targetNorm);
  if (!SAFE_NAME.test(slug)) throw new Error('invalid target slug: ' + slug);

  const repo = o.repo ?? DEFAULT_TRIALS_REPO;
  if (!ALLOWED_ARCHIVE_REPOS.has(repo)) throw new Error('unsupported repo ' + repo);
  const tag = o.tag ?? 'trials-' + o.run;
  if (!SAFE_TAG.test(tag)) throw new Error('invalid tag ' + tag);
  const level = o.level ?? 9;
  if (!Number.isInteger(level) || level < 1 || level > 19) throw new Error('zstd level must be 1..19');
  const partBytes = o.partBytes ?? DEFAULT_PART_BYTES;
  if (!Number.isInteger(partBytes) || partBytes < 1024) throw new Error('partBytes must be >= 1024');
  if (o.sourceCommit !== undefined && !HEX40.test(o.sourceCommit)) throw new Error('sourceCommit must be a 40-char hex sha');

  const srcAbs = resolve(o.srcDir);
  if (!existsSync(srcAbs) || !lstatSync(srcAbs).isDirectory()) throw new Error('source directory does not exist: ' + srcAbs);

  const list = walkRegularFiles(srcAbs);
  if (list.length === 0) throw new Error('source directory has no files: ' + srcAbs);
  for (const f of list) {
    if (f.rel === '_trials_archive' || f.rel.startsWith('_trials_archive/')) {
      throw new Error('refused reserved archive metadata path ' + f.rel);
    }
  }

  mkdirSync(o.outDir, { recursive: true });
  const tmpPrefix = join(o.outDir, '.tmp-' + slug + '-' + process.pid + '-' + randomBytes(4).toString('hex') + '.tar.zst');

  const proc = Bun.spawn(
    ['zstd', '-T0', '-' + level, '-q', '-c'],
    { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
  );
  const sink = proc.stdin;
  let splitErr: Error | null = null;
  let pending = 0;
  const write = async (b: Uint8Array) => {
    if (splitErr) throw splitErr;
    if (!b.length) return;
    sink.write(b);
    pending += b.length;
    if (pending > 8 * MiB) {
      await sink.flush();
      pending = 0;
      if (splitErr) throw splitErr;
    }
  };

  // Stream zstd stdout directly into partBytes-bounded temp files with zero shell pipeline.
  const splitStdout = (async () => {
    const outParts: { tmpPath: string; bytes: number; sha256: string }[] = [];
    const reader = proc.stdout.getReader();
    let fd: number | null = null;
    let curPath = '';
    let curBytes = 0;
    let curHash = createHash('sha256');

    const closePart = () => {
      if (fd !== null) {
        closeSync(fd);
        fd = null;
        outParts.push({ tmpPath: curPath, bytes: curBytes, sha256: curHash.digest('hex') });
      }
    };
    const openNext = () => {
      curPath = tmpPrefix + '.part-' + String(outParts.length).padStart(3, '0');
      fd = openSync(curPath, 'w');
      curBytes = 0;
      curHash = createHash('sha256');
    };

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        let off = 0;
        while (off < value.length) {
          if (fd === null) openNext();
          const room = partBytes - curBytes;
          const takeLen = Math.min(room, value.length - off);
          const slice = value.subarray(off, off + takeLen);
          let written = 0;
          while (written < slice.length) {
            written += writeSync(fd!, slice, written, slice.length - written);
          }
          curHash.update(slice);
          curBytes += takeLen;
          off += takeLen;
          if (curBytes >= partBytes) closePart();
        }
      }
      closePart();
      return outParts;
    } catch (err) {
      splitErr = err instanceof Error ? err : new Error(String(err));
      if (fd !== null) {
        try { closeSync(fd); } catch { /* ignore */ }
      }
      try { await reader.cancel(); } catch { /* ignore */ }
      try { proc.kill(); } catch { /* ignore */ }
      return outParts;
    }
  })();

  const records: TrialsFileRecord[] = [];
  let bytesRaw = 0;

  try {
    for (const f of list) {
      const data = new Uint8Array(readFileSync(f.abs));
      const scanHits = scanTrialFile(f.rel, data);
      if (scanHits.length) {
        const shown = scanHits.some((h) => h.startsWith('secret-in-path:')) ? '[path withheld]' : f.rel;
        throw new Error('refused ' + shown + ' (' + scanHits.join('; ') + ')');
      }
      for (const h of entryHead(f.rel, data.length, 0)) await write(h);
      await write(data);
      await write(pad512(data.length));
      records.push({ path: f.rel, bytes: data.length, sha256: shaBuf(data) });
      bytesRaw += data.length;
    }

    const filesJsonl = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
    const filesBlob = enc.encode(filesJsonl);
    const treeSha = shaBuf(filesBlob);

    for (const h of entryHead(FILES_LIST_ENTRY, filesBlob.length, 0)) await write(h);
    await write(filesBlob);
    await write(pad512(filesBlob.length));
    await write(new Uint8Array(1024));
    await sink.flush();
    sink.end();

    const [code, tmpParts] = await Promise.all([proc.exited, splitStdout]);
    if (splitErr) throw splitErr;
    if (code !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error('zstd exited ' + code + (stderr.trim() ? ': ' + stderr.trim() : ''));
    }
    if (!tmpParts.length) throw new Error('zstd produced no output parts');

    const hash12 = treeSha.slice(0, 12);
    const parts: TrialsArchiveAsset[] = [];
    let bytesCompressed = 0;
    for (const [idx, partInfo] of tmpParts.entries()) {
      const finalName = tmpParts.length === 1
        ? slug + '.' + hash12 + '.tar.zst'
        : slug + '.' + hash12 + '.tar.zst.part-' + String(idx).padStart(3, '0');
      const finalPath = join(o.outDir, finalName);
      renameSync(partInfo.tmpPath, finalPath);
      bytesCompressed += partInfo.bytes;
      parts.push({ name: finalName, url: releaseUrlFor(repo, tag, finalName), bytes: partInfo.bytes, sha256: partInfo.sha256 });
    }

    const filesListName = slug + '.' + hash12 + '.files.jsonl.gz';
    const filesListGz = deterministicGzip(filesBlob);
    writeFileSync(join(o.outDir, filesListName), filesListGz);
    const filesList: TrialsArchiveAsset = {
      name: filesListName,
      url: releaseUrlFor(repo, tag, filesListName),
      bytes: filesListGz.length,
      sha256: shaBuf(filesListGz),
    };

    const manifest: TrialsManifest = {
      schema: TRIALS_ARCHIVE_SCHEMA,
      run: o.run,
      target: targetNorm,
      archive_id: o.run + '--' + slug,
      repo,
      tag,
      created_at: o.createdAt ?? new Date().toISOString(),
      ...(o.sourceCommit ? { source_commit: o.sourceCommit } : {}),
      totals: {
        files: records.length,
        bytes_raw: bytesRaw,
        bytes_compressed: bytesCompressed,
      },
      tree_sha256: treeSha,
      files_list: filesList,
      parts,
    };

    const manifestPath = o.manifestOut ?? join(o.outDir, slug + '.' + TRIALS_MANIFEST_NAME);
    mkdirSync(dirname(manifestPath), { recursive: true });
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    return { manifest, manifestPath, outDir: o.outDir };
  } catch (e) {
    try { sink.end(); } catch { /* ignore */ }
    try { proc.kill(); } catch { /* ignore */ }
    await proc.exited.catch(() => {});
    await splitStdout.catch(() => {});
    for (const f of readdirSync(o.outDir)) {
      if (f.startsWith(basename(tmpPrefix))) rmSync(join(o.outDir, f), { force: true });
    }
    throw e;
  }
}

// ---- Direct zstd decompression (no shell pipeline) -----------------------------------------------------------
function spawnZstdDecompress(partPaths: string[]) {
  const proc = Bun.spawn(['zstd', '-dc'], { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  const feedDone = (async () => {
    const buf = Buffer.alloc(MiB);
    try {
      for (const p of partPaths) {
        const fd = openSync(p, 'r');
        try {
          let n: number;
          while ((n = readSync(fd, buf, 0, buf.length, null)) > 0) {
            proc.stdin.write(buf.subarray(0, n));
            await proc.stdin.flush();
          }
        } finally {
          closeSync(fd);
        }
      }
      proc.stdin.end();
    } catch {
      try { proc.stdin.end(); } catch { /* ignore */ }
    }
  })();
  return { proc, feedDone };
}

// ---- Verify (checksum + round-trip decompression + optional source comparison) -------------------------------
function parseFilesJsonl(text: string): Map<string, TrialsFileRecord> {
  const map = new Map<string, TrialsFileRecord>();
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const r = JSON.parse(line) as unknown;
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error('malformed files.jsonl row');
    }
    const row = r as Partial<TrialsFileRecord>;
    if (typeof row.path !== 'string' || typeof row.bytes !== 'number' || !Number.isInteger(row.bytes) || row.bytes < 0 || typeof row.sha256 !== 'string' || !HEX64.test(row.sha256)) {
      throw new Error('malformed files.jsonl row');
    }
    if (map.has(row.path)) throw new Error('duplicate path in files.jsonl: ' + row.path);
    map.set(row.path, { path: row.path, bytes: row.bytes, sha256: row.sha256 });
  }
  return map;
}

export async function verifyTrialsArchive(
  manifestPath: string,
  archiveDir: string,
  compareDir?: string,
): Promise<VerifyTrialsResult> {
  const problems: string[] = [];
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialsManifest;
  const schemaErrs = validateTrialsManifest(manifest);
  if (schemaErrs.length) {
    return { ok: false, tree_sha256: manifest?.tree_sha256 ?? '', files: 0, bytes_raw: 0, bytes_compressed: 0, problems: schemaErrs };
  }

  const flPath = join(archiveDir, manifest.files_list.name);
  let filesListRaw: Uint8Array | null = null;
  if (!existsSync(flPath)) {
    problems.push('missing files_list asset ' + manifest.files_list.name);
  } else {
    const st = shaFile(flPath);
    if (st.bytes !== manifest.files_list.bytes || st.sha256 !== manifest.files_list.sha256) {
      problems.push('files_list asset ' + manifest.files_list.name + ' does not match manifest sha256/bytes');
    } else {
      try {
        filesListRaw = new Uint8Array(gunzipSync(readFileSync(flPath), { maxOutputLength: SCAN_GZ_MAX }));
        if (shaBuf(filesListRaw) !== manifest.tree_sha256) {
          problems.push('files_list content sha256 does not match tree_sha256');
        } else {
          parseFilesJsonl(Buffer.from(filesListRaw).toString('utf8'));
        }
      } catch (e) {
        problems.push('files_list asset could not be decompressed or parsed: ' + (e as Error).message);
      }
    }
  }

  const partPaths: string[] = [];
  for (const part of manifest.parts) {
    const p = join(archiveDir, part.name);
    if (!existsSync(p)) {
      problems.push('missing part ' + part.name);
      continue;
    }
    const st = shaFile(p);
    if (st.bytes !== part.bytes || st.sha256 !== part.sha256) {
      problems.push('part ' + part.name + ' does not match manifest sha256/bytes');
    }
    partPaths.push(p);
  }

  if (problems.length) {
    return { ok: false, tree_sha256: manifest.tree_sha256, files: 0, bytes_raw: 0, bytes_compressed: manifest.totals.bytes_compressed, problems };
  }

  const { proc: zstd, feedDone } = spawnZstdDecompress(partPaths);
  const seen = new Map<string, TrialsFileRecord>();
  let innerFilesRaw: Uint8Array | null = null;
  let totalRaw = 0;

  try {
    await readSafeTar(
      zstd.stdout,
      (path, data) => {
        if (path === FILES_LIST_ENTRY) {
          innerFilesRaw = new Uint8Array(data);
          return;
        }
        const hits = scanTrialFile(path, data);
        if (hits.length) {
          const shown = hits.some((h) => h.startsWith('secret-in-path:')) ? '[path withheld]' : path;
          problems.push('safety hit in ' + shown + ': ' + hits.join(', '));
        }
        seen.set(path, { path, bytes: data.length, sha256: shaBuf(data) });
        totalRaw += data.length;
      },
      { maxEntryBytes: { [FILES_LIST_ENTRY]: filesListRaw!.length } },
    );
  } catch (e) {
    problems.push('tar read failed: ' + (e as Error).message);
    try { zstd.kill(); } catch { /* ignore */ }
  }

  await feedDone;
  const zcode = await zstd.exited;
  if (zcode !== 0) {
    const stderr = await new Response(zstd.stderr).text();
    problems.push('zstd exited ' + zcode + (stderr.trim() ? ': ' + stderr.trim() : ''));
  }

  if (!innerFilesRaw) {
    problems.push('archive missing ' + FILES_LIST_ENTRY);
  } else {
    const innerSha = shaBuf(innerFilesRaw);
    if (innerSha !== manifest.tree_sha256) problems.push('embedded files.jsonl sha256 does not match tree_sha256');
    if (filesListRaw && Buffer.compare(innerFilesRaw, filesListRaw) !== 0) {
      problems.push('embedded files.jsonl differs from standalone files_list asset');
    }
    try {
      const innerMap = parseFilesJsonl(Buffer.from(innerFilesRaw).toString('utf8'));
      for (const [p, want] of innerMap) {
        const got = seen.get(p);
        if (!got) problems.push('missing archived file ' + p);
        else if (got.bytes !== want.bytes || got.sha256 !== want.sha256) problems.push('digest mismatch for archived file ' + p);
      }
      for (const p of seen.keys()) {
        if (!innerMap.has(p)) problems.push('unlisted file inside archive ' + p);
      }
    } catch (e) {
      problems.push('embedded files.jsonl could not be parsed: ' + (e as Error).message);
    }
  }

  if (seen.size !== manifest.totals.files) {
    problems.push('archived file count ' + seen.size + ' != manifest totals.files ' + manifest.totals.files);
  }
  if (totalRaw !== manifest.totals.bytes_raw) {
    problems.push('archived raw bytes ' + totalRaw + ' != manifest totals.bytes_raw ' + manifest.totals.bytes_raw);
  }

  if (compareDir) {
    const srcFiles = walkRegularFiles(resolve(compareDir));
    if (srcFiles.length !== seen.size) {
      problems.push('source directory has ' + srcFiles.length + ' files, archive has ' + seen.size);
    }
    const srcSet = new Set<string>();
    for (const sf of srcFiles) {
      srcSet.add(sf.rel);
      const got = seen.get(sf.rel);
      if (!got) {
        problems.push('source file missing from archive: ' + sf.rel);
        continue;
      }
      const st = shaFile(sf.abs);
      if (st.bytes !== got.bytes || st.sha256 !== got.sha256) {
        problems.push('source file differs from archive: ' + sf.rel);
      }
    }
    for (const p of seen.keys()) {
      if (!srcSet.has(p)) problems.push('archive contains extra file absent from source: ' + p);
    }
  }

  return {
    ok: problems.length === 0,
    tree_sha256: manifest.tree_sha256,
    files: seen.size,
    bytes_raw: totalRaw,
    bytes_compressed: manifest.totals.bytes_compressed,
    problems,
  };
}

// ---- Publish (GitHub Release assets with server-side SHA-256 verification) -----------------------------------
function gh(args: string[]): string {
  const r = Bun.spawnSync(['gh', ...args], { stdout: 'pipe', stderr: 'pipe' });
  if (r.exitCode !== 0) {
    throw new Error('gh ' + args.slice(0, 3).join(' ') + ' failed: ' + r.stderr.toString().trim().split('\n').pop());
  }
  return r.stdout.toString();
}

export async function publishTrialsArchive(
  manifestPath: string,
  archiveDir: string,
  repoOverride?: string,
): Promise<{ repo: string; tag: string; assets: number; tree_sha256: string; bytes_compressed: number }> {
  const verified = await verifyTrialsArchive(manifestPath, archiveDir);
  if (!verified.ok) throw new Error('refusing to publish unverified archive: ' + verified.problems.slice(0, 5).join('; '));

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialsManifest;
  if (repoOverride !== undefined && repoOverride !== manifest.repo) {
    throw new Error('repo override ' + repoOverride + ' does not match manifest repo ' + manifest.repo + '; repack for the target repository first');
  }
  const repo = manifest.repo;
  if (!ALLOWED_ARCHIVE_REPOS.has(repo)) throw new Error('unsupported publish repo ' + repo);
  const tag = manifest.tag;
  const assets = [manifest.files_list, ...manifest.parts];

  const existingView = Bun.spawnSync(['gh', 'release', 'view', tag, '-R', repo, '--json', 'assets'], { stdout: 'pipe', stderr: 'pipe' });
  const existingAssets = new Map<string, string | undefined>();
  if (existingView.exitCode === 0) {
    const parsed = JSON.parse(existingView.stdout.toString()) as { assets?: { name: string; digest?: string }[] };
    for (const x of parsed.assets ?? []) existingAssets.set(x.name, x.digest);
  } else {
    gh([
      'release', 'create', tag, '--target', 'main', '-R', repo,
      '--title', manifest.run + ' per-trial archive',
      '--notes', 'Content-addressed per-trial archive for ' + manifest.run + '. Verify against the committed trials.manifest.json files (docs/raw-archive.md).',
    ]);
  }
  for (const a of assets) {
    if (existingAssets.has(a.name)) {
      const want = 'sha256:' + a.sha256;
      const got = existingAssets.get(a.name);
      if (got === want) continue;
      throw new Error('refusing to overwrite existing release asset ' + a.name + ' on ' + repo + '@' + tag + ' (existing ' + (got ?? 'no digest') + ', local ' + want + ')');
    }
    gh(['release', 'upload', tag, '-R', repo, join(archiveDir, a.name)]);
  }
  const view = JSON.parse(gh(['release', 'view', tag, '-R', repo, '--json', 'assets'])) as { assets: { name: string; digest?: string }[] };
  const bad = assets.filter((a) => !view.assets.some((x) => x.name === a.name && x.digest === 'sha256:' + a.sha256));
  if (bad.length) {
    throw new Error('uploaded release asset digest mismatch: ' + bad.map((b) => b.name).join(', '));
  }
  return { repo, tag, assets: assets.length, tree_sha256: manifest.tree_sha256, bytes_compressed: manifest.totals.bytes_compressed };
}

// ---- Fetch & content-addressed cache + verified extraction ---------------------------------------------------
const DOWNLOAD_TIMEOUT_MS = 600_000;

export async function writeBoundedStream(
  stream: ReadableStream<Uint8Array>,
  destPath: string,
  maxBytes: number,
): Promise<number> {
  const fd = openSync(destPath, 'w');
  const reader = stream.getReader();
  let written = 0;
  let completed = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      written += value.byteLength;
      if (written > maxBytes) {
        throw new Error('downloaded asset exceeds max size (' + maxBytes + ' bytes)');
      }
      let off = 0;
      while (off < value.byteLength) {
        off += writeSync(fd, value, off, value.byteLength - off);
      }
    }
    return written;
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    closeSync(fd);
  }
}

export async function runAsyncCommand(
  cmd: string[],
  timeoutMs: number,
  onStdout?: (stdout: ReadableStream<Uint8Array>) => Promise<unknown>,
): Promise<{ exitCode: number; stderr: string }> {
  const proc = Bun.spawn(cmd, { stdout: onStdout ? 'pipe' : 'ignore', stderr: 'pipe' });
  let timedOut = false;
  let killTimer: ReturnType<typeof setTimeout> | null = null;
  const terminate = () => {
    try { proc.kill('SIGTERM'); } catch { /* process already exited */ }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch { /* process already exited */ }
      }, 2000);
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    terminate();
  }, timeoutMs);
  let outErr: Error | null = null;
  try {
    const stderrP = new Response(proc.stderr).text();
    const outP = onStdout && proc.stdout
      ? onStdout(proc.stdout).catch((e) => {
          outErr = e instanceof Error ? e : new Error(String(e));
          terminate();
        })
      : Promise.resolve();
    const [exitCode, stderr] = await Promise.all([proc.exited, stderrP, outP]);
    if (outErr) return { exitCode: 1, stderr: (outErr as Error).message };
    if (timedOut) return { exitCode: 124, stderr: 'download timed out after ' + Math.round(timeoutMs / 1000) + 's' };
    return { exitCode, stderr };
  } finally {
    clearTimeout(timer);
    if (killTimer) clearTimeout(killTimer);
  }
}

async function downloadAsset(asset: TrialsArchiveAsset, repo: string, tag: string, destTmp: string): Promise<void> {
  const tryCurl = async () => {
    rmSync(destTmp, { force: true });
    return runAsyncCommand(
      ['curl', '-fsSL', '--proto', '=https', '--proto-redir', '=https', '--retry', '2', '--connect-timeout', '20', '--max-time', String(Math.round(DOWNLOAD_TIMEOUT_MS / 1000)), '--max-filesize', String(Math.max(asset.bytes, 64 * 1024)), '-o', destTmp, asset.url],
      DOWNLOAD_TIMEOUT_MS + 20_000,
    );
  };
  const tryGh = async () => {
    rmSync(destTmp, { force: true });
    return runAsyncCommand(
      ['gh', 'release', 'download', tag, '-R', repo, '-p', asset.name, '-O', '-'],
      DOWNLOAD_TIMEOUT_MS,
      (stdout) => writeBoundedStream(stdout, destTmp, asset.bytes),
    );
  };

  const first = repo === 'garrytan/g-harness-evals' ? await tryCurl() : await tryGh();
  if (first.exitCode === 0) return;
  const second = repo === 'garrytan/g-harness-evals' ? await tryGh() : await tryCurl();
  if (second.exitCode === 0) return;
  const err = (second.stderr.trim() || first.stderr.trim()).split('\n').pop() ?? 'download failed';
  throw new Error('could not download ' + asset.name + ' from ' + asset.url + ': ' + err);
}

export async function fetchTrialsArchive(
  manifest: TrialsManifest,
  opts: FetchTrialsOptions = {},
): Promise<HydrateResult> {
  const errs = validateTrialsManifest(manifest);
  if (errs.length) throw new Error('invalid trials manifest: ' + errs.join('; '));

  const cacheRoot = opts.cacheDir ? resolve(opts.cacheDir) : defaultCacheDir();
  const bucket = join(cacheRoot, manifest.tree_sha256);
  const allowNetwork = opts.allowNetwork ?? true;
  const cachedParts: string[] = [];
  const downloadedParts: string[] = [];

  for (const part of manifest.parts) {
    const dest = join(bucket, part.name);
    let hit = false;
    if (existsSync(dest)) {
      const st = shaFile(dest);
      if (st.bytes === part.bytes && st.sha256 === part.sha256) {
        hit = true;
      } else {
        rmSync(dest, { force: true });
      }
    }
    if (!hit) {
      if (!allowNetwork) {
        throw new Error('archive part ' + part.name + ' is not in cache ' + bucket + '; run with --fetch-archives to download from ' + part.url);
      }
      mkdirSync(bucket, { recursive: true });
      const tmp = join(bucket, part.name + '.tmp.' + process.pid + '.' + randomBytes(4).toString('hex'));
      try {
        await downloadAsset(part, manifest.repo, manifest.tag, tmp);
        const st = shaFile(tmp);
        if (st.bytes !== part.bytes || st.sha256 !== part.sha256) {
          throw new Error('downloaded part ' + part.name + ' failed sha256 check (expected ' + part.sha256 + ', got ' + st.sha256 + ')');
        }
        renameSync(tmp, dest);
        downloadedParts.push(dest);
      } catch (e) {
        rmSync(tmp, { force: true });
        throw e;
      }
    }
    cachedParts.push(dest);
  }

  const maxFilesListBytes = Math.min(opts.maxFilesListBytes ?? SCAN_GZ_MAX, SCAN_GZ_MAX);
  const filesListDest = join(bucket, manifest.files_list.name);
  let filesListHit = false;
  if (existsSync(filesListDest)) {
    let ok = false;
    let compressedDigestOk = false;
    let limitExceeded = false;
    try {
      const st = lstatSync(filesListDest);
      if (st.isFile() && st.size <= SCAN_GZ_MAX && st.size === manifest.files_list.bytes) {
        const rawGz = readFileSync(filesListDest);
        if (rawGz.length === manifest.files_list.bytes && shaBuf(rawGz) === manifest.files_list.sha256) {
          compressedDigestOk = true;
          try {
            ok = shaBuf(gunzipSync(rawGz, { maxOutputLength: maxFilesListBytes })) === manifest.tree_sha256;
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            if (maxFilesListBytes < SCAN_GZ_MAX && (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError)) {
              limitExceeded = true;
            }
          }
        }
      }
    } catch {
      ok = false;
    }
    if (compressedDigestOk && limitExceeded) {
      throw new Error('cached files list ' + manifest.files_list.name + ' exceeds maxFilesListBytes limit of ' + maxFilesListBytes);
    }
    if (ok) {
      filesListHit = true;
    } else {
      rmSync(filesListDest, { force: true });
      if (!allowNetwork) {
        throw new Error('cached files list ' + manifest.files_list.name + ' failed digest check');
      }
    }
  }
  if (!filesListHit && !allowNetwork && !opts.extractDir) {
    throw new Error('files list ' + manifest.files_list.name + ' is not in cache ' + bucket + '; run with --fetch-archives to download from ' + manifest.files_list.url);
  }
  if (!filesListHit && allowNetwork) {
    mkdirSync(bucket, { recursive: true });
    const tmp = join(bucket, manifest.files_list.name + '.tmp.' + process.pid + '.' + randomBytes(4).toString('hex'));
    try {
      await downloadAsset(manifest.files_list, manifest.repo, manifest.tag, tmp);
      const st = lstatSync(tmp);
      if (!st.isFile() || st.size > SCAN_GZ_MAX || st.size !== manifest.files_list.bytes) {
        throw new Error('downloaded files list ' + manifest.files_list.name + ' failed size check');
      }
      const rawGz = readFileSync(tmp);
      if (rawGz.length !== manifest.files_list.bytes || shaBuf(rawGz) !== manifest.files_list.sha256) {
        throw new Error('downloaded files list ' + manifest.files_list.name + ' failed sha256 check');
      }
      if (shaBuf(gunzipSync(rawGz, { maxOutputLength: maxFilesListBytes })) !== manifest.tree_sha256) {
        throw new Error('downloaded files list ' + manifest.files_list.name + ' decompressed content does not match tree_sha256');
      }
      renameSync(tmp, filesListDest);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  if (!opts.extractDir) {
    return { tree_sha256: manifest.tree_sha256, cachedParts, downloadedParts, files: manifest.totals.files };
  }

  const extractAbs = resolve(opts.extractDir);
  if (
    extractAbs === '/' ||
    extractAbs === resolve(homedir()) ||
    extractAbs === ROOT ||
    existsSync(join(extractAbs, '.git'))
  ) {
    throw new Error('refusing to extract into protected directory: ' + extractAbs);
  }
  if (existsSync(extractAbs)) {
    const st = lstatSync(extractAbs);
    if (st.isSymbolicLink()) {
      throw new Error('refusing to extract into symbolic link: ' + extractAbs);
    }
    if (!opts.force && (!st.isDirectory() || readdirSync(extractAbs).length > 0)) {
      throw new Error('refusing to overwrite existing non-empty destination: ' + extractAbs + ' (use a fresh directory or pass --force)');
    }
  }
  mkdirSync(dirname(extractAbs), { recursive: true });
  const staging = extractAbs + '.staging.' + process.pid + '.' + randomBytes(4).toString('hex');
  mkdirSync(staging, { recursive: true });

  const { proc: zstd, feedDone } = spawnZstdDecompress(cachedParts);
  const written = new Map<string, TrialsFileRecord>();
  let innerFilesRaw: Uint8Array | null = null;
  let totalRaw = 0;

  try {
    await readSafeTar(
      zstd.stdout,
      (path, data) => {
        if (path === FILES_LIST_ENTRY) {
          innerFilesRaw = new Uint8Array(data);
          return;
        }
        const outPath = join(staging, path);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, data);
        written.set(path, { path, bytes: data.length, sha256: shaBuf(data) });
        totalRaw += data.length;
      },
      {
        maxEntries: opts.maxEntries ?? DEFAULT_MAX_ENTRIES,
        maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
        maxEntryBytes: { [FILES_LIST_ENTRY]: maxFilesListBytes },
      },
    );

    await feedDone;
    const zcode = await zstd.exited;
    if (zcode !== 0) {
      const stderr = await new Response(zstd.stderr).text();
      throw new Error('zstd decompress failed (exit ' + zcode + ')' + (stderr.trim() ? ': ' + stderr.trim() : ''));
    }

    if (!innerFilesRaw) throw new Error('archive missing ' + FILES_LIST_ENTRY);
    if (shaBuf(innerFilesRaw) !== manifest.tree_sha256) throw new Error('extracted files.jsonl sha256 does not match manifest tree_sha256');
    const listed = parseFilesJsonl(Buffer.from(innerFilesRaw).toString('utf8'));
    if (listed.size !== written.size || written.size !== manifest.totals.files) {
      throw new Error('extracted file count ' + written.size + ' does not match manifest ' + manifest.totals.files);
    }
    if (totalRaw !== manifest.totals.bytes_raw) {
      throw new Error('extracted raw bytes ' + totalRaw + ' does not match manifest ' + manifest.totals.bytes_raw);
    }
    for (const [p, want] of listed) {
      const got = written.get(p);
      if (!got || got.bytes !== want.bytes || got.sha256 !== want.sha256) {
        throw new Error('extracted file digest mismatch for ' + p);
      }
    }

    if (opts.force) {
      rmSync(extractAbs, { recursive: true, force: true });
    } else if (existsSync(extractAbs) && lstatSync(extractAbs).isSymbolicLink()) {
      throw new Error('refusing to extract into symbolic link: ' + extractAbs);
    }
    try {
      renameSync(staging, extractAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!opts.force && (code === 'ENOTEMPTY' || code === 'EEXIST' || code === 'ENOTDIR')) {
        throw new Error('refusing to overwrite existing non-empty destination: ' + extractAbs + ' (use a fresh directory or pass --force)');
      }
      throw err;
    }
    return { tree_sha256: manifest.tree_sha256, cachedParts, downloadedParts, extractedDir: extractAbs, files: written.size };
  } catch (e) {
    try { zstd.kill(); } catch { /* ignore */ }
    await zstd.exited.catch(() => {});
    await feedDone.catch(() => {});
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

export function verifyExtractedTrialsDir(dir: string, manifest: TrialsManifest): string[] {
  const schemaErrs = validateTrialsManifest(manifest);
  if (schemaErrs.length) return schemaErrs;
  const abs = resolve(dir);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return ['directory does not exist: ' + dir];
  let files: { abs: string; rel: string; bytes: number }[];
  try {
    files = walkRegularFiles(realpathSync(abs));
  } catch (e) {
    return [(e as Error).message];
  }
  if (files.length !== manifest.totals.files) {
    return [`extracted file count ${files.length} does not match manifest ${manifest.totals.files}`];
  }
  let totalBytes = 0;
  const records: TrialsFileRecord[] = [];
  for (const f of files) {
    const st = shaFile(f.abs);
    totalBytes += st.bytes;
    records.push({ path: f.rel, bytes: st.bytes, sha256: st.sha256 });
  }
  if (totalBytes !== manifest.totals.bytes_raw) {
    return [`extracted raw bytes ${totalBytes} does not match manifest ${manifest.totals.bytes_raw}`];
  }
  const filesJsonl = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const gotSha = shaBuf(new TextEncoder().encode(filesJsonl));
  if (gotSha !== manifest.tree_sha256) {
    return [`extracted tree sha256 ${gotSha} does not match manifest ${manifest.tree_sha256}`];
  }
  return [];
}

export function assertTrialsDirReady(trialsDir: string, root = ROOT): void {
  const abs = resolve(trialsDir);
  const manifestPath = join(dirname(abs), TRIALS_MANIFEST_NAME);
  if (!existsSync(manifestPath)) return;
  const manifestRel = relative(root, manifestPath);
  const trialsRel = relative(root, abs);
  if (!existsSync(abs)) {
    throw new TrialsArchiveError(`${trialsRel} is archived (${manifestRel}); fetch and extract it first with: bun scripts/archive/trials.ts fetch --manifest ${manifestRel} --extract ${trialsRel}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TrialsManifest;
  const problems = verifyExtractedTrialsDir(abs, manifest);
  if (problems.length) {
    throw new TrialsArchiveError(`${trialsRel} does not match ${manifestRel}: ${problems.join('; ')}; re-fetch with: bun scripts/archive/trials.ts fetch --manifest ${manifestRel} --extract ${trialsRel} --force`);
  }
}

export function readCachedTrialsFilesList(
  manifest: TrialsManifest,
  cacheDir?: string,
  maxOutputLength?: number,
): Map<string, TrialsFileRecord> | null {
  const schemaErrs = validateTrialsManifest(manifest);
  if (schemaErrs.length) throw new Error('invalid trials manifest: ' + schemaErrs.join('; '));
  const cacheRoot = resolve(cacheDir ?? defaultCacheDir());
  const p = join(cacheRoot, manifest.tree_sha256, manifest.files_list.name);
  if (!existsSync(p)) return null;
  const st = lstatSync(p);
  if (!st.isFile() || st.size > SCAN_GZ_MAX || st.size !== manifest.files_list.bytes) {
    throw new Error(`cached ${manifest.files_list.name} does not match manifest files_list size`);
  }
  const gz = readFileSync(p);
  if (gz.length !== manifest.files_list.bytes || shaBuf(gz) !== manifest.files_list.sha256) {
    throw new Error(`cached ${manifest.files_list.name} does not match manifest files_list digest`);
  }
  const raw = gunzipSync(gz, { maxOutputLength: Math.min(maxOutputLength ?? SCAN_GZ_MAX, SCAN_GZ_MAX) });
  if (shaBuf(raw) !== manifest.tree_sha256) {
    throw new Error(`cached ${manifest.files_list.name} decompressed content does not match manifest tree_sha256`);
  }
  return parseFilesJsonl(raw.toString('utf8'));
}

// ---- Repository manifest checks ------------------------------------------------------------------------------
export function readAndValidateRunTrialManifests(runDir: string, run: string): { manifests: { rel: string; manifest: TrialsManifest }[]; errors: string[] } {
  const manifests: { rel: string; manifest: TrialsManifest }[] = [];
  const errors: string[] = [];
  for (const rel of discoverTrialManifests(runDir)) {
    const abs = join(runDir, rel);
    try {
      const parsed = JSON.parse(readFileSync(abs, 'utf8')) as TrialsManifest;
      const errs = validateTrialsManifest(parsed, run, rel);
      if (errs.length) {
        for (const e of errs) errors.push(rel + ': ' + e);
      } else {
        manifests.push({ rel, manifest: parsed });
      }
    } catch (e) {
      errors.push(rel + ': ' + (e as Error).message);
    }
  }
  return { manifests, errors };
}

export function checkCommittedTrialManifests(root = ROOT): string[] {
  const problems: string[] = [];
  const bench = join(root, 'docs/benchmarks');
  if (!existsSync(bench)) return problems;
  const idxPath = join(root, 'docs/archive/index.json');
  const idx = existsSync(idxPath) ? readIndex(idxPath) : null;
  const checkedRuns = new Set<string>();

  for (const run of readdirSync(bench).sort()) {
    const runDir = join(bench, run);
    if (!lstatSync(runDir).isDirectory()) continue;
    checkedRuns.add(run);
    const { manifests, errors } = readAndValidateRunTrialManifests(runDir, run);
    for (const err of errors) problems.push(run + '/' + err);

    if (idx) {
      const entry = idx.runs[run];
      if (!manifests.length) {
        const seen = new Set<string>();
        for (const t of entry?.trials ?? []) {
          if (seen.has(t.manifest)) {
            problems.push(run + '/' + t.manifest + ': duplicate trials entry in docs/archive/index.json');
            continue;
          }
          seen.add(t.manifest);
          problems.push(run + '/' + t.manifest + ': trials entry in docs/archive/index.json has no matching committed manifest');
        }
        continue;
      }
      if (!entry) {
        problems.push(run + ': has trials.manifest.json but no entry in docs/archive/index.json');
        continue;
      }
      const indexed = new Map<string, TrialsRef>();
      for (const t of entry.trials ?? []) {
        if (indexed.has(t.manifest)) {
          problems.push(run + '/' + t.manifest + ': duplicate trials entry in docs/archive/index.json');
          continue;
        }
        indexed.set(t.manifest, t);
      }
      const onDisk = new Set<string>();
      for (const { rel, manifest } of manifests) {
        onDisk.add(rel);
        const ref = indexed.get(rel);
        if (!ref) {
          problems.push(run + '/' + rel + ': missing matching trials entry in docs/archive/index.json');
          continue;
        }
        if (ref.repo !== manifest.repo) problems.push(run + '/' + rel + ': repo differs from docs/archive/index.json');
        if (ref.tag !== manifest.tag) problems.push(run + '/' + rel + ': tag differs from docs/archive/index.json');
        if (ref.tree_sha256 !== manifest.tree_sha256) problems.push(run + '/' + rel + ': tree_sha256 differs from docs/archive/index.json');
        if (ref.target !== manifest.target) problems.push(run + '/' + rel + ': target differs from docs/archive/index.json');
        if (ref.files !== manifest.totals.files) problems.push(run + '/' + rel + ': file count differs from docs/archive/index.json');
        if (ref.bytes_raw !== manifest.totals.bytes_raw) problems.push(run + '/' + rel + ': raw bytes differ from docs/archive/index.json');
        if (ref.bytes_compressed !== manifest.totals.bytes_compressed) problems.push(run + '/' + rel + ': compressed bytes differ from docs/archive/index.json');
        if (ref.parts !== manifest.parts.length) problems.push(run + '/' + rel + ': part count differs from docs/archive/index.json');
        if (ref.url !== manifest.parts[0]!.url) problems.push(run + '/' + rel + ': url differs from docs/archive/index.json');
      }
      for (const manifestRel of indexed.keys()) {
        if (!onDisk.has(manifestRel)) {
          problems.push(run + '/' + manifestRel + ': trials entry in docs/archive/index.json has no matching committed manifest');
        }
      }
    }
  }
  if (idx) {
    for (const [run, entry] of Object.entries(idx.runs)) {
      if (checkedRuns.has(run)) continue;
      for (const t of entry.trials ?? []) {
        problems.push(run + '/' + t.manifest + ': trials entry in docs/archive/index.json names a run missing from docs/benchmarks');
      }
    }
  }
  return problems;
}

export function toTrialsRef(manifest: TrialsManifest, manifestRel: string): TrialsRef {
  return {
    target: manifest.target,
    manifest: manifestRel,
    tag: manifest.tag,
    repo: manifest.repo,
    tree_sha256: manifest.tree_sha256,
    files: manifest.totals.files,
    bytes_raw: manifest.totals.bytes_raw,
    bytes_compressed: manifest.totals.bytes_compressed,
    parts: manifest.parts.length,
    url: manifest.parts[0]!.url,
  };
}

// ---- CLI -----------------------------------------------------------------------------------------------------
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const parseFlags = (valueFlags: string[], boolFlags: string[] = []) => {
    const values = new Map<string, string>();
    const bools = new Set<string>();
    const vSet = new Set(valueFlags);
    const bSet = new Set(boolFlags);
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (!a.startsWith('--')) throw new Error('unexpected argument ' + a);
      const name = a.slice(2);
      if (bSet.has(name)) {
        bools.add(name);
      } else if (vSet.has(name)) {
        const val = argv[++i];
        if (val === undefined) throw new Error('missing value for --' + name);
        values.set(name, val);
      } else {
        throw new Error('unknown flag --' + name);
      }
    }
    return { one: (n: string) => values.get(n), has: (n: string) => bools.has(n) };
  };

  try {
    if (cmd === 'pack') {
      const { one } = parseFlags(['run', 'target', 'out', 'src', 'repo', 'tag', 'level', 'part-mb', 'source-commit', 'manifest-out']);
      const run = one('run');
      const target = one('target') ?? 'results/trials';
      const out = one('out');
      if (!run || !out) throw new Error('pack needs --run <folder> --out <dir> [--target <relpath>]');
      const srcDir = one('src') ?? join(ROOT, 'docs/benchmarks', run, target);
      const r = await packTrialsDir({
        run,
        target,
        srcDir,
        outDir: resolve(out),
        repo: one('repo') ?? DEFAULT_TRIALS_REPO,
        tag: one('tag'),
        level: Number(one('level') ?? 9),
        partBytes: Number(one('part-mb') ?? 1900) * MiB,
        sourceCommit: one('source-commit'),
        manifestOut: one('manifest-out') ? resolve(one('manifest-out')!) : undefined,
      });
      console.log('TRIALS_PACK: ' + JSON.stringify({ manifestPath: r.manifestPath, tree_sha256: r.manifest.tree_sha256, totals: r.manifest.totals, parts: r.manifest.parts.length }));
    } else if (cmd === 'verify') {
      const { one } = parseFlags(['manifest', 'dir', 'compare']);
      const manifest = one('manifest');
      const dir = one('dir');
      if (!manifest || !dir) throw new Error('verify needs --manifest <path> --dir <archive-dir> [--compare <source-dir>]');
      const r = await verifyTrialsArchive(resolve(manifest), resolve(dir), one('compare') ? resolve(one('compare')!) : undefined);
      console.log('TRIALS_VERIFY: ' + JSON.stringify(r));
      process.exit(r.ok ? 0 : 2);
    } else if (cmd === 'publish') {
      const { one } = parseFlags(['manifest', 'dir', 'repo']);
      const manifest = one('manifest');
      const dir = one('dir');
      if (!manifest || !dir) throw new Error('publish needs --manifest <path> --dir <archive-dir> [--repo <owner/name>]');
      const r = await publishTrialsArchive(resolve(manifest), resolve(dir), one('repo'));
      console.log('TRIALS_PUBLISH: ' + JSON.stringify(r));
    } else if (cmd === 'fetch') {
      const { one, has } = parseFlags(['manifest', 'cache', 'extract'], ['offline', 'force']);
      const manifestPath = one('manifest');
      if (!manifestPath) throw new Error('fetch needs --manifest <path> [--cache <dir>] [--extract <dir>] [--force] [--offline]');
      const manifest = JSON.parse(readFileSync(resolve(manifestPath), 'utf8')) as TrialsManifest;
      const r = await fetchTrialsArchive(manifest, {
        cacheDir: one('cache'),
        extractDir: one('extract'),
        force: has('force'),
        allowNetwork: !has('offline'),
      });
      console.log('TRIALS_FETCH: ' + JSON.stringify(r));
    } else if (cmd === 'check') {
      const { one } = parseFlags(['root']);
      const root = one('root') ? resolve(one('root')!) : ROOT;
      const problems = checkCommittedTrialManifests(root);
      console.log('TRIALS_CHECK: ' + (problems.length ? 'failed' : 'ok') + ' problems=' + problems.length);
      for (const p of problems) console.error('HE-ARCHIVE-001 ' + p);
      process.exit(problems.length ? 2 : 0);
    } else if (cmd === 'migrate') {
      const { one, has } = parseFlags(['run', 'out', 'root', 'repo', 'level', 'source-commit'], ['publish', 'replace']);
      const run = one('run');
      const out = one('out');
      if (!run || !out) throw new Error('migrate needs --run <folder> --out <work-dir> [--repo <owner/name>] [--level <n>] [--publish] [--replace]');
      if (!SAFE_NAME.test(run)) throw new Error('invalid run folder name: ' + run);
      const root = one('root') ? resolve(one('root')!) : ROOT;
      const runDir = join(root, 'docs/benchmarks', run);
      const targets = discoverTrialDirs(runDir);
      if (!targets.length) throw new Error('no per-trial trials/ directories found under ' + runDir);
      const repo = one('repo') ?? DEFAULT_TRIALS_REPO;
      const level = Number(one('level') ?? 9);
      const doPublish = has('publish');
      const doReplace = has('replace');
      if (doReplace && !doPublish) throw new Error('--replace requires --publish so archives are verified on GitHub Releases before replacing loose files');
      const sourceCommit = one('source-commit');
      const summary: { target: string; manifest: string; tree_sha256: string; files: number; bytes_raw: number; bytes_compressed: number }[] = [];

      for (const target of targets) {
        const workDir = join(resolve(out), run, targetSlug(target));
        const packed = await packTrialsDir({
          run,
          target,
          srcDir: join(runDir, target),
          outDir: workDir,
          repo,
          level,
          sourceCommit,
        });
        const verified = await verifyTrialsArchive(packed.manifestPath, workDir, join(runDir, target));
        if (!verified.ok) throw new Error('round-trip verification failed for ' + run + '/' + target + ': ' + verified.problems.slice(0, 5).join('; '));
        if (doPublish) await publishTrialsArchive(packed.manifestPath, workDir, repo);
        const manifestRel = manifestPathForTarget(target);
        if (doReplace) {
          const destManifest = join(runDir, manifestRel);
          writeFileSync(destManifest, JSON.stringify(packed.manifest, null, 2) + '\n');
          rmSync(join(runDir, target), { recursive: true, force: true });
        }
        summary.push({
          target,
          manifest: manifestRel,
          tree_sha256: packed.manifest.tree_sha256,
          files: packed.manifest.totals.files,
          bytes_raw: packed.manifest.totals.bytes_raw,
          bytes_compressed: packed.manifest.totals.bytes_compressed,
        });
      }
      console.log('TRIALS_MIGRATE: ' + JSON.stringify({ run, published: doPublish, replaced: doReplace, archives: summary }));
    } else {
      console.error('usage: bun scripts/archive/trials.ts pack|verify|publish|fetch|check|migrate');
      process.exit(2);
    }
  } catch (e) {
    console.error('HE-ARCHIVE-002 ' + (e as Error).message);
    process.exit(2);
  }
}
