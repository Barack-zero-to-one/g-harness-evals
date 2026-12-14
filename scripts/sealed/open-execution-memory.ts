#!/usr/bin/env bun
/**
 * Custody-only sealed holdout opener for execution-memory-2026-12 (procedural custody).
 *
 * Reads the custody identity strictly through scripts/sealed/identity.ts, verifies
 * recipient, bundle_sha256, and plaintext_sha256 against holdout-commitment.json
 * BEFORE returning the parsed bundle in memory, and NEVER prints or persists raw
 * keys, task prompts, domain names, cluster IDs, or answer keys.
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { armor, Decrypter, identityToRecipient } from 'age-encryption';
import { identityFromText, identityPath } from './identity.ts';

export interface ExecutionMemoryCommitment {
  schema: string;
  set_id: string;
  custody_mode: string;
  recipient: string;
  bundle_sha256: string;
  plaintext_sha256: string;
  c10_truncated_events_jsonl_sha256: string;
  c100_truncated_events_jsonl_sha256: string;
  cluster_count: number;
  event_count: number;
  dev_overlap_count: number;
  verified_executable_tasks: number;
}

export interface OpenExecutionMemoryOptions {
  bundlePath: string;
  commitmentPath?: string;
  identityPath?: string;
}

function sha256Buf(buf: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(buf).digest('hex');
}

export async function openSealedExecutionMemoryBundle<T = Record<string, unknown>>(
  opts: OpenExecutionMemoryOptions,
): Promise<{ commitment: ExecutionMemoryCommitment; bundle: T }> {
  const commitPath = resolve(opts.commitmentPath ?? 'docs/benchmarks/2026-12-execution-memory/holdout-commitment.json');
  const commitment = JSON.parse(readFileSync(commitPath, 'utf8')) as ExecutionMemoryCommitment;

  const bundleAbs = resolve(opts.bundlePath);
  if (!existsSync(bundleAbs)) {
    throw new Error(`SEALED_BUNDLE_MISSING: ${bundleAbs}`);
  }
  const cipherBytes = readFileSync(bundleAbs);
  const actualBundleSha = sha256Buf(cipherBytes);
  if (actualBundleSha !== commitment.bundle_sha256) {
    throw new Error(`SEALED_BUNDLE_SHA_MISMATCH: expected ${commitment.bundle_sha256}, got ${actualBundleSha}`);
  }

  const keyPath = identityPath(opts.identityPath);
  if (!existsSync(keyPath)) {
    throw new Error(`CUSTODY_IDENTITY_MISSING: ${keyPath}`);
  }
  const identity = identityFromText(readFileSync(keyPath, 'utf8'), keyPath);
  const derivedRecipient = await identityToRecipient(identity);
  if (derivedRecipient !== commitment.recipient) {
    throw new Error(`CUSTODY_RECIPIENT_MISMATCH: derived ${derivedRecipient.slice(0, 16)}... != committed ${commitment.recipient.slice(0, 16)}...`);
  }

  const dec = new Decrypter();
  dec.addIdentity(identity);
  const cipherTextStart = cipherBytes.subarray(0, 40).toString('utf8');
  const rawCipher = cipherTextStart.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')
    ? armor.decode(cipherBytes.toString('utf8'))
    : new Uint8Array(cipherBytes);
  const plaintext = await dec.decrypt(rawCipher, 'text');
  const actualPlainSha = sha256Buf(plaintext);
  if (actualPlainSha !== commitment.plaintext_sha256) {
    throw new Error(`SEALED_PLAINTEXT_SHA_MISMATCH: expected ${commitment.plaintext_sha256}, got ${actualPlainSha}`);
  }

  const bundle = JSON.parse(plaintext) as T;
  return { commitment, bundle };
}

async function openSealedExecutionMemoryBundleWithPlaintext<T = Record<string, unknown>>(
  opts: OpenExecutionMemoryOptions,
): Promise<{ commitment: ExecutionMemoryCommitment; bundle: T; plaintext: string }> {
  const commitPath = resolve(opts.commitmentPath ?? 'docs/benchmarks/2026-12-execution-memory/holdout-commitment.json');
  const commitment = JSON.parse(readFileSync(commitPath, 'utf8')) as ExecutionMemoryCommitment;

  const bundleAbs = resolve(opts.bundlePath);
  if (!existsSync(bundleAbs)) {
    throw new Error(`SEALED_BUNDLE_MISSING: ${bundleAbs}`);
  }
  const cipherBytes = readFileSync(bundleAbs);
  const actualBundleSha = sha256Buf(cipherBytes);
  if (actualBundleSha !== commitment.bundle_sha256) {
    throw new Error(`SEALED_BUNDLE_SHA_MISMATCH: expected ${commitment.bundle_sha256}, got ${actualBundleSha}`);
  }

  const keyPath = identityPath(opts.identityPath);
  if (!existsSync(keyPath)) {
    throw new Error(`CUSTODY_IDENTITY_MISSING: ${keyPath}`);
  }
  const identity = identityFromText(readFileSync(keyPath, 'utf8'), keyPath);
  const derivedRecipient = await identityToRecipient(identity);
  if (derivedRecipient !== commitment.recipient) {
    throw new Error(`CUSTODY_RECIPIENT_MISMATCH: derived ${derivedRecipient.slice(0, 16)}... != committed ${commitment.recipient.slice(0, 16)}...`);
  }

  const dec = new Decrypter();
  dec.addIdentity(identity);
  const cipherTextStart = cipherBytes.subarray(0, 40).toString('utf8');
  const rawCipher = cipherTextStart.startsWith('-----BEGIN AGE ENCRYPTED FILE-----')
    ? armor.decode(cipherBytes.toString('utf8'))
    : new Uint8Array(cipherBytes);
  const plaintext = await dec.decrypt(rawCipher, 'text');
  const actualPlainSha = sha256Buf(plaintext);
  if (actualPlainSha !== commitment.plaintext_sha256) {
    throw new Error(`SEALED_PLAINTEXT_SHA_MISMATCH: expected ${commitment.plaintext_sha256}, got ${actualPlainSha}`);
  }
  return { commitment, bundle: JSON.parse(plaintext) as T, plaintext };
}

const STRIPPED_GIT_ENV_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
]);

function hasGitMarkerInAncestors(dirPath: string): boolean {
  let cur = resolve(dirPath);
  while (true) {
    if (existsSync(join(cur, '.git'))) return true;
    if (existsSync(join(cur, 'HEAD')) && existsSync(join(cur, 'objects')) && existsSync(join(cur, 'refs'))) {
      return true;
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return false;
}

function isDirInsideGitWorkTree(dirPath: string): boolean {
  if (hasGitMarkerInAncestors(dirPath)) return true;
  const cleanEnv: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!STRIPPED_GIT_ENV_KEYS.has(k)) cleanEnv[k] = v;
  }
  const r = spawnSync('git', ['-c', 'safe.directory=*', '-C', dirPath, 'rev-parse', '--is-inside-work-tree', '--is-inside-git-dir'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanEnv,
  });
  if (r.error !== undefined) return true;
  if (r.status === 128 && /not a git repository/i.test(r.stderr ?? '')) return false;
  if (r.status === 0) {
    const lines = (r.stdout ?? '').trim().split(/\r?\n/).map((l) => l.trim());
    return !(lines.length === 2 && lines[0] === 'false' && lines[1] === 'false');
  }
  return true;
}

function isInsideGitWorkTree(filePath: string): boolean {
  const abs = resolve(filePath);
  if (existsSync(abs)) {
    try {
      const real = realpathSync(abs);
      const st = lstatSync(real);
      if (st.isDirectory() && isDirInsideGitWorkTree(real)) return true;
      if (isDirInsideGitWorkTree(dirname(real))) return true;
    } catch {
      return true;
    }
  }
  let probe = dirname(abs);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  try {
    const realProbe = realpathSync(probe);
    if (isDirInsideGitWorkTree(realProbe)) return true;
  } catch {
    return true;
  }
  return isDirInsideGitWorkTree(probe);
}

function validateSealedExportDest(outPath: string): string {
  const outAbs = resolve(outPath);
  if (isInsideGitWorkTree(outAbs)) {
    throw new Error(`SEALED_OPENED_BUNDLE_IN_GIT_TREE: ${outAbs} must live outside every git checkout`);
  }
  let existingStat: ReturnType<typeof lstatSync> | null = null;
  try {
    existingStat = lstatSync(outAbs);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existingStat) {
    if (existingStat.isSymbolicLink()) {
      throw new Error(`SEALED_EXPORT_SYMLINK_REFUSED: ${outAbs} must not be a symlink`);
    }
    throw new Error(`SEALED_EXPORT_DEST_EXISTS: ${outAbs} already exists; pass a fresh path outside every git checkout`);
  }
  return outAbs;
}

export function writeSealedPlaintextSafely(outPath: string, plaintext: string): string {
  const outAbs = validateSealedExportDest(outPath);
  mkdirSync(dirname(outAbs), { recursive: true, mode: 0o700 });
  const realParent = realpathSync(dirname(outAbs));
  if (isDirInsideGitWorkTree(realParent)) {
    throw new Error(`SEALED_OPENED_BUNDLE_IN_GIT_TREE: ${outAbs} resolves inside a git checkout`);
  }
  const realTarget = join(realParent, basename(outAbs));
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(realTarget, flags, 0o600);
  try {
    writeFileSync(fd, plaintext, { encoding: 'utf8' });
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (err) {
    try {
      unlinkSync(realTarget);
    } catch {
      // best-effort cleanup of partial plaintext
    }
    throw err;
  } finally {
    closeSync(fd);
  }
  return realTarget;
}

export function openPreOpenedExecutionMemoryBundle<T = Record<string, unknown>>(opts: {
  openedBundlePath: string;
  commitmentPath?: string;
}): { commitment: ExecutionMemoryCommitment; bundle: T } {
  const commitPath = resolve(opts.commitmentPath ?? 'docs/benchmarks/2026-12-execution-memory/holdout-commitment.json');
  const commitment = JSON.parse(readFileSync(commitPath, 'utf8')) as ExecutionMemoryCommitment;
  const openedAbs = resolve(opts.openedBundlePath);
  if (isInsideGitWorkTree(openedAbs)) {
    throw new Error(`SEALED_OPENED_BUNDLE_IN_GIT_TREE: ${openedAbs} must live outside every git checkout`);
  }
  if (!existsSync(openedAbs)) {
    throw new Error(`SEALED_OPENED_BUNDLE_MISSING: ${openedAbs}`);
  }
  const plaintext = readFileSync(openedAbs, 'utf8');
  const actualPlainSha = sha256Buf(plaintext);
  if (actualPlainSha !== commitment.plaintext_sha256) {
    throw new Error(`SEALED_PLAINTEXT_SHA_MISMATCH: expected ${commitment.plaintext_sha256}, got ${actualPlainSha}`);
  }
  const bundle = JSON.parse(plaintext) as T;
  return { commitment, bundle };
}

/**
 * Computes strictly non-sensitive structural compatibility metadata from the sealed bundle
 * without exposing any task prompt, domain name, cluster ID, file body, or answer key.
 */
export async function auditSealedBundleStructure(opts: OpenExecutionMemoryOptions): Promise<Record<string, unknown>> {
  const { commitment, bundle } = await openSealedExecutionMemoryBundle<Record<string, unknown>>(opts);
  const topKeys = Object.keys(bundle).sort();
  const tasks = Array.isArray(bundle.tasks) ? (bundle.tasks as Array<Record<string, unknown>>) : [];
  const events = Array.isArray(bundle.events) ? (bundle.events as Array<Record<string, unknown>>) : [];

  const taskKeyCounts: Record<string, number> = {};
  const scenarioCounts: Record<string, number> = {};
  const fileCountHist: Record<string, number> = {};
  let hasVerifyCodeString = 0;
  let hasExpectedSpec = 0;
  let mentionsSourceRemoval = 0;
  let mentionsDeletionPurge = 0;
  let mentionsRealEnrollment = 0;
  let mentionsRustCatalog = 0;

  const reRemoval = /\b(?:source[_-]?removal|removal[_-]?schema|episodes\s+purge|gbrain\s+episodes\s+purge|episodes\s+revoke|episodes\s+enable|rust[_-]?catalog|episode_source_cleanup)\b/i;
  const rePurge = /\b(?:episodes\s+purge|purge\s+--confirm|source[_-]?delete|hard[_-]?cleanup)\b/i;
  const reEnroll = /\b(?:episodes\s+enable|episodes\s+sync|live\s+enrollment|real\s+enrollment)\b/i;
  const reRust = /\b(?:rust\s+catalog|engine\s+swap\s+--to\s+rust|raw_sql\s+refusal)\b/i;

  for (const t of tasks) {
    for (const k of Object.keys(t)) {
      taskKeyCounts[k] = (taskKeyCounts[k] ?? 0) + 1;
    }
    const sc = typeof t.scenario === 'string' ? t.scenario : 'unknown';
    scenarioCounts[sc] = (scenarioCounts[sc] ?? 0) + 1;
    if (t.files && typeof t.files === 'object') {
      const n = String(Object.keys(t.files as Record<string, unknown>).length);
      fileCountHist[n] = (fileCountHist[n] ?? 0) + 1;
    }
    if (typeof t.verify_code === 'string' || typeof t.verify_script === 'string' || typeof t.verifier === 'string' || typeof t.verify_fn === 'string') {
      hasVerifyCodeString++;
    }
    if (t.expected || t.verifier_spec || t.checks || t.assertions) {
      hasExpectedSpec++;
    }
    const serialized = JSON.stringify(t);
    if (reRemoval.test(serialized)) mentionsSourceRemoval++;
    if (rePurge.test(serialized)) mentionsDeletionPurge++;
    if (reEnroll.test(serialized)) mentionsRealEnrollment++;
    if (reRust.test(serialized)) mentionsRustCatalog++;
  }

  const eventTopKeys: Record<string, number> = {};
  const payloadKeys: Record<string, number> = {};
  const eventKinds: Record<string, number> = {};
  const uniqueStreams = new Set<string>();
  const gbrainKnownPayloadMap = new Set([
    'tool_name', 'tool_status', 'tool_exit_ok', 'task_verified_ok', 'error_code',
    'skill_id', 'revision_id', 'skill_stage', 'artifact_refs', 'artifact_hashes',
    'regressed_check', 'introduced_commit', 'objective', 'hypothesis', 'alternatives',
    'setup', 'control', 'variable', 'measurement', 'unit', 'variant', 'test_id',
    'step_id', 'experiment_id', 'args', 'result', 'is_independent_verifier',
    'supersedes_event_id', 'recorded_reason', 'target_event_id', 'verifier_id',
    'verdict', 'condition_signature',
  ]);
  const nonGbrainPayloadOnly: Record<string, number> = {};
  let eventsWithSummary = 0;
  let eventsWithCorrectedClaim = 0;
  let eventsWithRuleId = 0;
  let eventsWithSupersedes = 0;
  let eventsWithAnyStructuredGbrainSignal = 0;

  for (const ev of events) {
    for (const k of Object.keys(ev)) {
      eventTopKeys[k] = (eventTopKeys[k] ?? 0) + 1;
    }
    if (typeof ev.kind === 'string') eventKinds[ev.kind] = (eventKinds[ev.kind] ?? 0) + 1;
    if (typeof ev.stream_id === 'string') uniqueStreams.add(ev.stream_id);
    const p = (ev.payload && typeof ev.payload === 'object' ? ev.payload : {}) as Record<string, unknown>;
    let hasGb = false;
    for (const [pk, pv] of Object.entries(p)) {
      if (pv === undefined || pv === null) continue;
      payloadKeys[pk] = (payloadKeys[pk] ?? 0) + 1;
      if (gbrainKnownPayloadMap.has(pk)) hasGb = true;
      else nonGbrainPayloadOnly[pk] = (nonGbrainPayloadOnly[pk] ?? 0) + 1;
    }
    if (p.summary) eventsWithSummary++;
    if (p.corrected_claim) eventsWithCorrectedClaim++;
    if (p.rule_id) eventsWithRuleId++;
    if (ev.supersedes_id || p.supersedes_event_id) eventsWithSupersedes++;
    if (hasGb) eventsWithAnyStructuredGbrainSignal++;
  }

  return {
    verified_bundle_sha256: commitment.bundle_sha256,
    verified_plaintext_sha256: commitment.plaintext_sha256,
    top_keys: topKeys,
    task_count: tasks.length,
    event_count: events.length,
    task_key_counts: taskKeyCounts,
    scenario_counts: scenarioCounts,
    file_count_hist: fileCountHist,
    has_verify_code_string: hasVerifyCodeString,
    has_expected_spec: hasExpectedSpec,
    gbrain_exclusion_checks: {
      mentions_source_removal: mentionsSourceRemoval,
      mentions_deletion_purge: mentionsDeletionPurge,
      mentions_real_enrollment: mentionsRealEnrollment,
      mentions_rust_catalog: mentionsRustCatalog,
    },
    event_top_keys: eventTopKeys,
    event_kinds: eventKinds,
    payload_keys: payloadKeys,
    non_gbrain_payload_keys: nonGbrainPayloadOnly,
    unique_stream_count: uniqueStreams.size,
    events_with_summary: eventsWithSummary,
    events_with_corrected_claim: eventsWithCorrectedClaim,
    events_with_rule_id: eventsWithRuleId,
    events_with_supersedes: eventsWithSupersedes,
    events_with_any_structured_gbrain_signal: eventsWithAnyStructuredGbrainSignal,
    has_checkpoints: Array.isArray(bundle.checkpoints) ? bundle.checkpoints.length : typeof bundle.checkpoints,
    has_default_auth: Boolean(bundle.default_auth ?? bundle.auth),
  };
}

if (import.meta.main) {
  const flag = (name: string): string | undefined => {
    const idx = process.argv.indexOf(name);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : undefined;
  };
  if (process.argv.includes('--audit-structure')) {
    const bundlePath = flag('--bundle');
    if (!bundlePath) {
      console.error('Usage: bun scripts/sealed/open-execution-memory.ts --audit-structure --bundle <path> [--identity <path>] [--commitment <path>]');
      process.exit(2);
    }
    const report = await auditSealedBundleStructure({
      bundlePath,
      identityPath: flag('--identity'),
      commitmentPath: flag('--commitment'),
    });
    console.log(JSON.stringify(report, null, 2));
  } else if (process.argv.includes('--export-opened')) {
    const bundlePath = flag('--bundle');
    const outPath = flag('--out');
    if (!bundlePath || !outPath) {
      console.error('Usage: bun scripts/sealed/open-execution-memory.ts --export-opened --bundle <path> --out <file> [--identity <path>] [--commitment <path>]');
      process.exit(2);
    }
    const outAbs = validateSealedExportDest(outPath);
    const { commitment, bundle, plaintext: exactPlaintext } = await openSealedExecutionMemoryBundleWithPlaintext<Record<string, unknown>>({
      bundlePath,
      identityPath: flag('--identity'),
      commitmentPath: flag('--commitment'),
    });
    writeSealedPlaintextSafely(outAbs, exactPlaintext);
    console.log(JSON.stringify({
      exported: true,
      out: outAbs,
      plaintext_sha256: commitment.plaintext_sha256,
      bundle_sha256: commitment.bundle_sha256,
      cluster_count: Array.isArray(bundle.tasks) ? bundle.tasks.length : 0,
      event_count: Array.isArray(bundle.events) ? bundle.events.length : 0,
    }));
  } else {
    console.error('Pass --audit-structure or --export-opened');
    process.exit(2);
  }
}
