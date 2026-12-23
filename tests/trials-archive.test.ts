import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { INDEX_SCHEMA, entryHead } from '../scripts/archive/raw.ts';
import {
  assertTrialsDirReady,
  checkCommittedTrialManifests,
  discoverTrialDirs,
  discoverTrialManifests,
  fetchTrialsArchive,
  isPerTrialDir,
  manifestPathForTarget,
  packTrialsDir,
  publishTrialsArchive,
  readCachedTrialsFilesList,
  readSafeTar,
  runAsyncCommand,
  scanTrialFile,
  writeBoundedStream,
  targetForManifestPath,
  targetSlug,
  toTrialsRef,
  TRIALS_ARCHIVE_SCHEMA,
  validateSafeRelativePath,
  verifyExtractedTrialsDir,
  validateTrialsManifest,
  verifyTrialsArchive,
  type TrialsManifest,
} from '../scripts/archive/trials.ts';

const p = (...s: string[]) => s.join('');
const fakeAnthropic = p('sk-', 'ant-', 'api03-', 'A'.repeat(40));
const fakeAge = p('AGE-SECRET', '-KEY-1', 'Q'.repeat(58));
const hasZstd = Bun.spawnSync(['sh', '-c', 'command -v zstd && command -v split']).exitCode === 0;

function tmp(prefix = 'trials-archive-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeSampleTrials(dir: string) {
  const longDir = join(dir, 'cell-alpha-with-a-very-long-name-that-exceeds-the-ustar-100-byte-header-limit', 'task-01-multi-step-check', 'r1');
  mkdirSync(longDir, { recursive: true });
  writeFileSync(join(longDir, 'events.jsonl'), '{"seq":1,"via":"gbrain","tool":"gbrain.search"}\n');
  writeFileSync(join(longDir, 'grade.json'), JSON.stringify({ passed: true, score: 1 }) + '\n');
  writeFileSync(join(longDir, 'events.jsonl.gz'), gzipSync(Buffer.from('{"seq":2,"ok":true}\n')));
  const other = join(dir, 'cell-beta-mu-heldout', 'task-02', 'r2', 'logs');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'adapter.log'), 'completed cleanly\n');
}

describe('path and directory helpers', () => {
  test('manifestPathForTarget and targetForManifestPath round-trip', () => {
    expect(manifestPathForTarget('results/trials')).toBe('results/trials.manifest.json');
    expect(manifestPathForTarget('results/openclaw-760/topup/trials')).toBe('results/openclaw-760/topup/trials.manifest.json');
    expect(manifestPathForTarget('trials')).toBe('trials.manifest.json');
    expect(targetForManifestPath('results/trials.manifest.json')).toBe('results/trials');
    expect(targetForManifestPath('main/trials.manifest.json')).toBe('main/trials');
    expect(targetForManifestPath('trials.manifest.json')).toBe('trials');
    expect(targetSlug('results/openclaw-760/trials')).toBe('results-openclaw-760-trials');
  });

  test('validateSafeRelativePath rejects traversal, absolute paths, and control chars', () => {
    expect(validateSafeRelativePath('cell/task/r1/events.jsonl')).toBeNull();
    for (const bad of ['', '/etc/passwd', '../escape', 'a/../b', 'a/./b', 'a\\b', 'a/b/', 'a\x00b', 'a\nb']) {
      expect(validateSafeRelativePath(bad)).not.toBeNull();
    }
  });

  test('isPerTrialDir distinguishes nested trial trees from flat baseline JSONL folders', () => {
    const dir = tmp();
    try {
      const flat = join(dir, 'flat/trials');
      mkdirSync(flat, { recursive: true });
      writeFileSync(join(flat, 'baseline-1.jsonl'), '{}\n');
      expect(isPerTrialDir(flat)).toBe(false);

      const nested = join(dir, 'nested/results/trials');
      mkdirSync(join(nested, 'cell-a/task-1/r1'), { recursive: true });
      writeFileSync(join(nested, 'cell-a/task-1/r1/grade.json'), '{}\n');
      expect(isPerTrialDir(nested)).toBe(true);
      expect(discoverTrialDirs(join(dir, 'nested'))).toEqual(['results/trials']);
      expect(discoverTrialDirs(join(dir, 'flat'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('safety scanning', () => {
  test('refuses the exact value of a set key', () => {
    const made = 'made-up.value+' + 'q'.repeat(20);
    process.env.MADE_UP_API_KEY = made;
    try { expect(scanTrialFile('cell/t1/r1/out.txt', new TextEncoder().encode('a ' + made))).toEqual(['token:key_value']); }
    finally { delete process.env.MADE_UP_API_KEY; }
  });

  test('refuses secrets in plain files, gzipped files, and forbidden custody/private paths', () => {
    expect(scanTrialFile('cell/t1/r1/events.jsonl', new TextEncoder().encode('ok\n'))).toEqual([]);
    expect(scanTrialFile('cell-mu-heldout/t1/r1/events.jsonl', new TextEncoder().encode('ok\n'))).toEqual([]);
    expect(scanTrialFile('cell/t1/r1/out.txt', new TextEncoder().encode('sample ' + fakeAnthropic))).toContain('token:anthropic');
    expect(scanTrialFile('cell/t1/r1/out.gz', new Uint8Array(gzipSync(Buffer.from('id=' + fakeAge))))).toEqual(['token:age_identity']);
    expect(scanTrialFile('custody/identity.age-key', new TextEncoder().encode('x'))).toContain('forbidden-path:age');
    expect(scanTrialFile('custody/identity.age-key', new TextEncoder().encode('x'))).toContain('forbidden-path:custody');
    expect(scanTrialFile('spend-internal.md', new TextEncoder().encode('cost'))).toEqual(['forbidden-path:spend-internal']);
    expect(scanTrialFile('spend-internal.md.gz', new Uint8Array(gzipSync(Buffer.from('cost'))))).toEqual(['forbidden-path:spend-internal']);
    expect(scanTrialFile('ledger.sqlite', new TextEncoder().encode('x'))).toEqual(['forbidden-path:spend-internal']);
    expect(scanTrialFile('ledger.sqlite-wal', new TextEncoder().encode('x'))).toEqual(['forbidden-path:spend-internal']);
    expect(scanTrialFile('proxy-usage.ndjson', new TextEncoder().encode('x'))).toEqual(['forbidden-path:spend-internal']);
    expect(scanTrialFile('sealed-tasks/task.json', new TextEncoder().encode('{}'))).toEqual(['forbidden-path:custody']);
    expect(scanTrialFile('custody.json', new TextEncoder().encode('{}'))).toEqual(['forbidden-path:custody']);
    expect(scanTrialFile('.env', new TextEncoder().encode('X=1'))).toEqual(['forbidden-path:credentials']);
    expect(scanTrialFile('cell/t1/r1/blob.tgz', new Uint8Array(gzipSync(Buffer.from('ok'))))).toEqual(['compressed-unscannable:tar']);
    expect(scanTrialFile('cell/t1/r1/rawblob', new Uint8Array(gzipSync(Buffer.from('id=' + fakeAge))))).toEqual(['token:age_identity']);
    expect(scanTrialFile('cell/t1/r1/nested.gz', new Uint8Array(gzipSync(gzipSync(Buffer.from('ok')))))).toEqual(['compressed-nested:gzip']);
    expect(scanTrialFile('cell/t1/r1/blob.zst', new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x00]))).toEqual(['compressed-unscannable:zstd']);
    expect(scanTrialFile('cell/t1/r1/blob.7z', new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))).toEqual(['compressed-unscannable:7z']);
    expect(scanTrialFile('cell/t1/r1/events.jsonl', new TextEncoder().encode('Bearer sk-trial-0123456789abcdef'))).toEqual([]);
  });
});

describe('validateTrialsManifest', () => {
  const valid: TrialsManifest = {
    schema: TRIALS_ARCHIVE_SCHEMA,
    run: '2026-10-26-fixture',
    target: 'results/trials',
    archive_id: '2026-10-26-fixture--results-trials',
    repo: 'garrytan/g-harness-evals',
    tag: 'trials-2026-10-26-fixture',
    created_at: '2026-12-01T00:00:00.000Z',
    totals: { files: 4, bytes_raw: 100, bytes_compressed: 50 },
    tree_sha256: 'a'.repeat(64),
    files_list: {
      name: 'results-trials.aaaaaaaaaaaa.files.jsonl.gz',
      url: 'https://github.com/garrytan/g-harness-evals/releases/download/trials-2026-10-26-fixture/results-trials.aaaaaaaaaaaa.files.jsonl.gz',
      bytes: 20,
      sha256: 'b'.repeat(64),
    },
    parts: [
      {
        name: 'results-trials.aaaaaaaaaaaa.tar.zst',
        url: 'https://github.com/garrytan/g-harness-evals/releases/download/trials-2026-10-26-fixture/results-trials.aaaaaaaaaaaa.tar.zst',
        bytes: 50,
        sha256: 'c'.repeat(64),
      },
    ],
  };

  test('accepts a valid manifest and catches schema, URL, repo, digest, and byte-sum errors', () => {
    expect(validateTrialsManifest(valid, '2026-10-26-fixture', 'results/trials.manifest.json')).toEqual([]);
    expect(validateTrialsManifest({ ...valid, repo: 'evil/repo' })).toContain('repo must be garrytan/g-harness-evals or garrytan/harness-evals');
    expect(validateTrialsManifest({ ...valid, tree_sha256: 'short' })).toContain('tree_sha256 must be 64 lowercase hex characters');
    expect(validateTrialsManifest({ ...valid, totals: { ...valid.totals, bytes_compressed: 99 } })).toContain('sum of parts bytes (50) does not equal totals.bytes_compressed (99)');
    expect(validateTrialsManifest(valid, '2026-10-26-other')).toContain('run is 2026-10-26-fixture, expected 2026-10-26-other');
    expect(validateTrialsManifest({ ...valid, run: '..' })).not.toEqual([]);
    expect(validateTrialsManifest({ ...valid, run: '-bad' })).not.toEqual([]);
    expect(validateTrialsManifest({ ...valid, parts: [{ ...valid.parts[0]!, name: '..' }] })).not.toEqual([]);
    expect(validateTrialsManifest({ ...valid, parts: [{ ...valid.parts[0]!, name: '-flag' }] })).not.toEqual([]);
  });
});

describe('readSafeTar', () => {
  test('refuses symlinks, path traversal, and duplicate entries', async () => {
    const makeHeader = (name: string, type: string, size = 0): Uint8Array => {
      const h = new Uint8Array(512);
      const enc = new TextEncoder();
      h.set(enc.encode(name).subarray(0, 100), 0);
      h.set(enc.encode('0000644\0'), 100);
      h.set(enc.encode('0000000\0'), 108);
      h.set(enc.encode('0000000\0'), 116);
      h.set(enc.encode(size.toString(8).padStart(11, '0') + '\0'), 124);
      h.set(enc.encode('00000000000\0'), 136);
      h.set(enc.encode('        '), 148);
      h[156] = type.charCodeAt(0);
      h.set(enc.encode('ustar\x0000'), 257);
      let sum = 0;
      for (const b of h) sum += b;
      h.set(enc.encode(sum.toString(8).padStart(6, '0') + '\0 '), 148);
      return h;
    };
    const toStream = (chunks: Uint8Array[]) => new ReadableStream<Uint8Array>({
      start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); },
    });

    const symlinkTar = toStream([makeHeader('evil-link', '2', 0), new Uint8Array(1024)]);
    await expect(readSafeTar(symlinkTar, () => {})).rejects.toThrow(/refused non-regular tar entry/);

    const traversalTar = toStream([...entryHead('../escape.txt', 0, 0), new Uint8Array(1024)]);
    await expect(readSafeTar(traversalTar, () => {})).rejects.toThrow(/unsafe path/);

    const dupTar = toStream([...entryHead('a.txt', 0, 0), ...entryHead('a.txt', 0, 0), new Uint8Array(1024)]);
    await expect(readSafeTar(dupTar, () => {})).rejects.toThrow(/duplicate tar entry/);

    const hardlinkTar = toStream([makeHeader('hl', '1', 0), new Uint8Array(1024)]);
    await expect(readSafeTar(hardlinkTar, () => {})).rejects.toThrow(/refused non-regular tar entry/);

    const twoFiles = toStream([...entryHead('a.txt', 0, 0), ...entryHead('b.txt', 0, 0), new Uint8Array(1024)]);
    await expect(readSafeTar(twoFiles, () => {}, { maxEntries: 1 })).rejects.toThrow(/entry count/);

    const bigFile = toStream([...entryHead('a.txt', 10, 0), new Uint8Array(512), new Uint8Array(1024)]);
    await expect(readSafeTar(bigFile, () => {}, { maxBytes: 5 })).rejects.toThrow(/uncompressed bytes/);

    const dirEntry = toStream([makeHeader('../../evil/', '5', 0), new Uint8Array(1024)]);
    await expect(readSafeTar(dirEntry, () => {})).rejects.toThrow(/refused non-regular tar entry/);

    const paxBody = '18 path=../escape\n';
    const paxPadded = new Uint8Array(512);
    paxPadded.set(new TextEncoder().encode(paxBody), 0);
    const paxTraversal = toStream([makeHeader('PaxHeader/x', 'x', paxBody.length), paxPadded, makeHeader('safe', '0', 0), new Uint8Array(1024)]);
    await expect(readSafeTar(paxTraversal, () => {})).rejects.toThrow(/unsafe path/);

    const paxBadSize = '14 size=0x400\n';
    const paxBadPad = new Uint8Array(512);
    paxBadPad.set(new TextEncoder().encode(paxBadSize), 0);
    const paxHex = toStream([makeHeader('PaxHeader/x', 'x', paxBadSize.length), paxBadPad, makeHeader('safe', '0', 0), new Uint8Array(1024)]);
    await expect(readSafeTar(paxHex, () => {})).rejects.toThrow(/invalid PAX size/);

    const paxGlobal = toStream([makeHeader('pax_global', 'g', 512), new Uint8Array(512), new Uint8Array(1024)]);
    await expect(readSafeTar(paxGlobal, () => {})).rejects.toThrow(/refused non-regular tar entry/);

    const smuggled = toStream([...entryHead('a.txt', 0, 0), new Uint8Array(512), ...entryHead('b.txt', 0, 0), new Uint8Array(1024)]);
    await expect(readSafeTar(smuggled, () => {})).rejects.toThrow(/non-zero trailing data/);
  });
});

describe('pack, verify, and offline fetch round-trip', () => {
  test.skipIf(!hasZstd)('packs PAX paths and gzipped files verbatim, verifies round-trip, and extracts from content-addressed cache', async () => {
    const dir = tmp();
    try {
      const src = join(dir, 'src/results/trials');
      makeSampleTrials(src);
      const out = join(dir, 'out');
      const packed = await packTrialsDir({
        run: '2026-10-26-fixture',
        target: 'results/trials',
        srcDir: src,
        outDir: out,
        level: 3,
      });

      expect(packed.manifest.schema).toBe(TRIALS_ARCHIVE_SCHEMA);
      expect(packed.manifest.totals.files).toBe(4);
      expect(packed.manifest.parts).toHaveLength(1);
      expect(packed.manifest.parts[0]!.name).toContain(packed.manifest.tree_sha256.slice(0, 12));

      const verified = await verifyTrialsArchive(packed.manifestPath, out, src);
      expect(verified.ok).toBe(true);
      expect(verified.problems).toEqual([]);
      expect(verified.files).toBe(4);

      // Populate content-addressed cache and extract offline
      const cache = join(dir, 'cache');
      const bucket = join(cache, packed.manifest.tree_sha256);
      mkdirSync(bucket, { recursive: true });
      for (const part of packed.manifest.parts) cpSync(join(out, part.name), join(bucket, part.name));

      const extracted = join(dir, 'extracted/trials');
      const fetched = await fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: extracted, allowNetwork: false });
      expect(fetched.files).toBe(4);
      expect(fetched.downloadedParts).toEqual([]);

      const roundTripCheck = await verifyTrialsArchive(packed.manifestPath, out, extracted);
      expect(roundTripCheck.ok).toBe(true);
      expect(roundTripCheck.problems).toEqual([]);
      await expect(publishTrialsArchive(packed.manifestPath, out, 'garrytan/harness-evals')).rejects.toThrow(/does not match manifest repo/);

      // Corrupted cached part fails closed in offline mode
      const partCachePath = join(bucket, packed.manifest.parts[0]!.name);
      const orig = readFileSync(partCachePath);
      orig[orig.length - 1] = orig[orig.length - 1]! ^ 0xff;
      writeFileSync(partCachePath, orig);
      await expect(fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: join(dir, 'bad-extract'), allowNetwork: false })).rejects.toThrow(/not in cache/);
      expect(existsSync(join(dir, 'bad-extract'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('supports multi-part archives when exceeding partBytes and detects tampering', async () => {
    const dir = tmp();
    try {
      const src = join(dir, 'src/trials');
      mkdirSync(join(src, 'cell/t1/r1'), { recursive: true });
      const blob = createHash('sha256').update('seed').digest('hex').repeat(200);
      // Random bytes do not compress, so compressed size exceeds 2048 bytes and splits into >=2 parts
      const pseudo = new Uint8Array(6000);
      crypto.getRandomValues(pseudo);
      writeFileSync(join(src, 'cell/t1/r1/a.bin'), pseudo);
      writeFileSync(join(src, 'cell/t1/r1/b.txt'), blob);

      const out = join(dir, 'out');
      const packed = await packTrialsDir({
        run: '2026-10-26-multipart',
        target: 'results/trials',
        srcDir: src,
        outDir: out,
        level: 1,
        partBytes: 2048,
      });
      expect(packed.manifest.parts.length).toBeGreaterThanOrEqual(2);
      const ok = await verifyTrialsArchive(packed.manifestPath, out, src);
      expect(ok.ok).toBe(true);

      // Tampering with source breaks --compare
      writeFileSync(join(src, 'cell/t1/r1/b.txt'), blob + 'x');
      const mismatch = await verifyTrialsArchive(packed.manifestPath, out, src);
      expect(mismatch.ok).toBe(false);
      expect(mismatch.problems.some((x) => x.includes('source file differs'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('packs and round-trip verifies across a 128 KiB zstd trailer boundary without SIGPIPE', async () => {
    const dir = tmp();
    try {
      const src = join(dir, 'src/trials');
      mkdirSync(join(src, 'c'), { recursive: true });
      writeFileSync(join(src, 'c/pad.bin'), new Uint8Array(129024));
      const out = join(dir, 'out');
      const packed = await packTrialsDir({ run: '2026-10-26-boundary', target: 'results/trials', srcDir: src, outDir: out, level: 3 });
      const verified = await verifyTrialsArchive(packed.manifestPath, out, src);
      expect(verified.ok).toBe(true);
      expect(verified.problems).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('verifyTrialsArchive returns ok:false cleanly on corrupt files_list gzip without throwing', async () => {
    const dir = tmp();
    try {
      const src = join(dir, 'src/trials');
      mkdirSync(join(src, 'c'), { recursive: true });
      writeFileSync(join(src, 'c/a.txt'), 'ok\n');
      const out = join(dir, 'out');
      const packed = await packTrialsDir({ run: '2026-10-26-corrupt', target: 'results/trials', srcDir: src, outDir: out, level: 3 });
      const badGz = new TextEncoder().encode('not-gzip');
      const flPath = join(out, packed.manifest.files_list.name);
      writeFileSync(flPath, badGz);
      const m = { ...packed.manifest, files_list: { ...packed.manifest.files_list, bytes: badGz.length, sha256: createHash('sha256').update(badGz).digest('hex') } };
      writeFileSync(packed.manifestPath, JSON.stringify(m));
      const res = await verifyTrialsArchive(packed.manifestPath, out);
      expect(res.ok).toBe(false);
      expect(res.problems.some((x) => x.includes('could not be decompressed or parsed'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('refuses symlinks and secrets during pack', async () => {
    const dir = tmp();
    try {
      const linkSrc = join(dir, 'link-src');
      mkdirSync(join(linkSrc, 'cell'), { recursive: true });
      symlinkSync('/etc/hosts', join(linkSrc, 'cell/link'));
      await expect(packTrialsDir({ run: '2026-10-26-link', target: 'results/trials', srcDir: linkSrc, outDir: join(dir, 'out1') })).rejects.toThrow(/symbolic link/);

      const secretSrc = join(dir, 'secret-src');
      mkdirSync(join(secretSrc, 'cell'), { recursive: true });
      writeFileSync(join(secretSrc, 'cell/leak.txt'), 'sample ' + fakeAnthropic + '\n');
      await expect(packTrialsDir({ run: '2026-10-26-secret', target: 'results/trials', srcDir: secretSrc, outDir: join(dir, 'out2') })).rejects.toThrow(p('token', ':anthropic'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('committed manifests and archive index check', () => {
  test.skipIf(!hasZstd)('checkCommittedTrialManifests validates committed manifests against docs/archive/index.json', async () => {
    const root = tmp('trials-repo-');
    try {
      const run = '2026-10-26-indexed';
      const src = join(root, 'src-trials');
      makeSampleTrials(src);
      const out = join(root, 'out');
      const packed = await packTrialsDir({ run, target: 'results/trials', srcDir: src, outDir: out, level: 3 });

      const runDir = join(root, 'docs/benchmarks', run);
      mkdirSync(join(runDir, 'results'), { recursive: true });
      mkdirSync(join(root, 'docs/archive'), { recursive: true });
      writeFileSync(join(runDir, 'results/trials.manifest.json'), JSON.stringify(packed.manifest, null, 2) + '\n');
      expect(discoverTrialManifests(runDir)).toEqual(['results/trials.manifest.json']);

      const indexObj = {
        schema: INDEX_SCHEMA,
        runs: {
          [run]: {
            status: 'archived',
            trials: [toTrialsRef(packed.manifest, 'results/trials.manifest.json')],
          },
        },
      };
      writeFileSync(join(root, 'docs/archive/index.json'), JSON.stringify(indexObj, null, 2) + '\n');
      expect(checkCommittedTrialManifests(root)).toEqual([]);

      // Drift between manifest and index.json is caught
      indexObj.runs[run]!.trials![0]!.tree_sha256 = '0'.repeat(64);
      writeFileSync(join(root, 'docs/archive/index.json'), JSON.stringify(indexObj, null, 2) + '\n');
      expect(checkCommittedTrialManifests(root)).toContain(run + '/results/trials.manifest.json: tree_sha256 differs from docs/archive/index.json');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('scanTrialFile catches public-safety key shapes, leak markers, basic_auth, and compressed forbidden paths', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(scanTrialFile('c/a.txt', enc('key=' + p('sk-', 'proj-', 'A'.repeat(24))))).toContain('token:provider-key-shape');
    expect(scanTrialFile('c/a.txt', enc('g=' + p('AI', 'za', 'B'.repeat(35))))).toContain('token:provider-key-shape');
    expect(scanTrialFile('c/a.txt', enc('Authorization: ' + p('Bas', 'ic ', 'Q'.repeat(24), '==')))).toContain('token:basic_auth');
    expect(scanTrialFile('c/a.txt', enc(p('https://capy', '.ai/s/abc123')))).toContain('token:capy-log-link');
    expect(scanTrialFile('c/a.txt', enc('ref ' + p('jam', '_', '0'.repeat(26))))).toContain('token:jam-id');
    expect(scanTrialFile('c/a.txt', enc('read ' + p('/home/user/', '.capy/drive/secret/a.md')))).toContain('token:drive-path');
    // Bare clean-arm preflight JSON line ending with the mount root stays allowed per rules.json
    expect(scanTrialFile('c/preflight.json', enc('[\n  "' + p('/home/user/', '.capy/drive') + '",\n  "' + p('/home/user/', '.capy/drive') + '"\n]\n'))).toEqual([]);
    expect(scanTrialFile('c/identity.age.gz', enc('ok'))).toContain('forbidden-path:age');
    expect(scanTrialFile('c/cert.pem.zst', enc('ok'))).toContain('forbidden-path:ssh');
    expect(scanTrialFile('c/.netrc.gz', enc('ok'))).toContain('forbidden-path:credentials');
    expect(scanTrialFile('c/secrets.json.gz', enc('ok'))).toContain('forbidden-path:credentials');
  });

  test('writeBoundedStream enforces maxBytes and runAsyncCommand enforces timeout without blocking event loop', async () => {
    const dir = tmp('trials-async-');
    try {
      const okDest = join(dir, 'ok.bin');
      const okStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3, 4]));
          c.enqueue(new Uint8Array([5, 6]));
          c.close();
        },
      });
      expect(await writeBoundedStream(okStream, okDest, 6)).toBe(6);
      expect(readFileSync(okDest).length).toBe(6);

      const bigDest = join(dir, 'big.bin');
      const bigStream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(10));
          c.enqueue(new Uint8Array(10));
          c.close();
        },
      });
      await expect(writeBoundedStream(bigStream, bigDest, 12)).rejects.toThrow(/exceeds max size/);

      let ticks = 0;
      const timer = setInterval(() => { ticks++; }, 25);
      try {
        const res = await runAsyncCommand(['bun', '-e', 'await Bun.sleep(5000)'], 150);
        expect(res.exitCode).toBe(124);
        expect(res.stderr).toContain('timed out');
        expect(ticks).toBeGreaterThanOrEqual(2);
      } finally {
        clearInterval(timer);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('checkCommittedTrialManifests catches duplicate, phantom, and orphan index trials entries', async () => {
    const root = tmp('trials-dup-');
    try {
      const run = '2026-10-26-indexed';
      const emptyRun = '2026-10-27-nomani';
      const src = join(root, 'src-trials');
      makeSampleTrials(src);
      const out = join(root, 'out');
      const packed = await packTrialsDir({ run, target: 'results/trials', srcDir: src, outDir: out, level: 3 });

      const runDir = join(root, 'docs/benchmarks', run);
      mkdirSync(join(runDir, 'results'), { recursive: true });
      mkdirSync(join(root, 'docs/benchmarks', emptyRun), { recursive: true });
      mkdirSync(join(root, 'docs/archive'), { recursive: true });
      writeFileSync(join(runDir, 'results/trials.manifest.json'), JSON.stringify(packed.manifest, null, 2) + '\n');

      const ref = toTrialsRef(packed.manifest, 'results/trials.manifest.json');
      const phantomRef = { ...ref, target: 'phantom/trials', manifest: 'phantom/trials.manifest.json' };
      const indexObj = {
        schema: INDEX_SCHEMA,
        runs: {
          [run]: {
            status: 'archived',
            trials: [ref, { ...ref, tree_sha256: '0'.repeat(64) }, phantomRef],
          },
          [emptyRun]: {
            status: 'archived',
            trials: [phantomRef],
          },
          '2026-10-28-missing-dir': {
            status: 'archived',
            trials: [phantomRef],
          },
        },
      };
      writeFileSync(join(root, 'docs/archive/index.json'), JSON.stringify(indexObj, null, 2) + '\n');
      const probs = checkCommittedTrialManifests(root);
      expect(probs).toContain(run + '/results/trials.manifest.json: duplicate trials entry in docs/archive/index.json');
      expect(probs).toContain(run + '/phantom/trials.manifest.json: trials entry in docs/archive/index.json has no matching committed manifest');
      expect(probs).toContain(emptyRun + '/phantom/trials.manifest.json: trials entry in docs/archive/index.json has no matching committed manifest');
      expect(probs).toContain('2026-10-28-missing-dir/phantom/trials.manifest.json: trials entry in docs/archive/index.json names a run missing from docs/benchmarks');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('discoverTrialDirs skips sealed-results, packTrialsDir refuses sealed targets/heldout/classes-deny/truncated-PEM/reserved paths, and fetch refuses protected extract dirs', async () => {
    const dir = tmp('trials-step11-');
    try {
      const runDir = join(dir, 'run');
      mkdirSync(join(runDir, 'sealed-results/x/trials/cell/t1/r1'), { recursive: true });
      writeFileSync(join(runDir, 'sealed-results/x/trials/cell/t1/r1/events.jsonl'), '{}\n');
      mkdirSync(join(runDir, 'results/trials/cell/t1/r1'), { recursive: true });
      writeFileSync(join(runDir, 'results/trials/cell/t1/r1/events.jsonl'), '{}\n');
      expect(discoverTrialDirs(runDir)).toEqual(['results/trials']);

      await expect(packTrialsDir({
        run: '2026-10-26-sealed',
        target: 'sealed-results/x/trials',
        srcDir: join(runDir, 'sealed-results/x/trials'),
        outDir: join(dir, 'out-sealed'),
      })).rejects.toThrow(/forbidden-path:custody/);

      await expect(packTrialsDir({
        run: '2026-10-26-nested',
        target: 'results/trials/sub/trials',
        srcDir: join(runDir, 'results/trials'),
        outDir: join(dir, 'out-nested'),
      })).rejects.toThrow(/parent path must not contain a trials/);

      const enc = (s: string) => new TextEncoder().encode(s);
      expect(scanTrialFile('c/heldout/task.toml', enc('ok'))).toContain('forbidden-path:heldout');
      expect(scanTrialFile('cell-beta-mu-heldout/task-01/r1/grade.json', enc('ok'))).toEqual([]);
      expect(scanTrialFile('c/preset-system-prompt.txt', enc('ok'))).toContain('forbidden-path:public-safety-deny');
      expect(scanTrialFile('c/solution/solve.sh', enc('ok'))).toContain('forbidden-path:public-safety-deny');
      expect(scanTrialFile('c/trunc.log', enc(p('-----BEGIN ', 'EC PRIVATE ', 'KEY-----\nabc')))).toContain('token:pem_header');

      const reservedSrc = join(dir, 'reserved-src');
      mkdirSync(join(reservedSrc, '_trials_archive'), { recursive: true });
      writeFileSync(join(reservedSrc, '_trials_archive/files.jsonl'), '{}\n');
      await expect(packTrialsDir({
        run: '2026-10-26-res',
        target: 'results/trials',
        srcDir: reservedSrc,
        outDir: join(dir, 'out-res'),
      })).rejects.toThrow(/reserved archive metadata path/);

      if (hasZstd) {
        const packed = await packTrialsDir({
          run: '2026-10-26-ext',
          target: 'results/trials',
          srcDir: join(runDir, 'results/trials'),
          outDir: join(dir, 'out-ext'),
          level: 3,
        });
        const cache = join(dir, 'cache');
        const bucket = join(cache, packed.manifest.tree_sha256);
        mkdirSync(bucket, { recursive: true });
        for (const part of packed.manifest.parts) cpSync(join(dir, 'out-ext', part.name), join(bucket, part.name));
        const gitProtected = join(dir, 'has-git');
        mkdirSync(join(gitProtected, '.git'), { recursive: true });
        await expect(fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: gitProtected, allowNetwork: false })).rejects.toThrow(/protected directory/);
        const linkExtract = join(dir, 'link-extract');
        symlinkSync(join(dir, 'out-ext'), linkExtract);
        await expect(fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: linkExtract, allowNetwork: false })).rejects.toThrow(/symbolic link/);

        const nonEmpty = join(dir, 'non-empty');
        mkdirSync(nonEmpty, { recursive: true });
        writeFileSync(join(nonEmpty, 'keep.txt'), 'precious');
        await expect(fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: nonEmpty, allowNetwork: false })).rejects.toThrow(/non-empty destination/);
        expect(readFileSync(join(nonEmpty, 'keep.txt'), 'utf8')).toBe('precious');
        await fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: nonEmpty, force: true, allowNetwork: false });
        expect(verifyExtractedTrialsDir(nonEmpty, packed.manifest)).toEqual([]);

        const emptyDir = join(dir, 'empty-check');
        mkdirSync(emptyDir, { recursive: true });
        expect(verifyExtractedTrialsDir(emptyDir, packed.manifest)[0]).toMatch(/file count/);
        writeFileSync(join(nonEmpty, 'cell/t1/r1/events.jsonl'), '[]\n');
        expect(verifyExtractedTrialsDir(nonEmpty, packed.manifest)[0]).toMatch(/tree sha256/);
        writeFileSync(join(nonEmpty, 'cell/t1/r1/events.jsonl'), '{"tampered":true}\n');
        expect(verifyExtractedTrialsDir(nonEmpty, packed.manifest)[0]).toMatch(/raw bytes/);

        expect(readCachedTrialsFilesList(packed.manifest, cache)).toBeNull();
        cpSync(join(dir, 'out-ext', packed.manifest.files_list.name), join(bucket, packed.manifest.files_list.name));
        const cachedMap = readCachedTrialsFilesList(packed.manifest, cache);
        expect(cachedMap?.has('cell/t1/r1/events.jsonl')).toBe(true);
        const badCache = join(dir, 'bad-fl-cache');
        const badBucket = join(badCache, packed.manifest.tree_sha256);
        mkdirSync(badBucket, { recursive: true });
        for (const part of packed.manifest.parts) cpSync(join(dir, 'out-ext', part.name), join(badBucket, part.name));
        writeFileSync(join(badBucket, packed.manifest.files_list.name), 'corrupt');
        await expect(fetchTrialsArchive(packed.manifest, { cacheDir: badCache, allowNetwork: false })).rejects.toThrow(/failed digest check/);
        expect(existsSync(join(badBucket, packed.manifest.files_list.name))).toBe(false);

        const oversizedManifest = structuredClone(packed.manifest);
        oversizedManifest.files_list.bytes = 512 * 1024 * 1024 + 1;
        expect(validateTrialsManifest(oversizedManifest).join('\n')).toMatch(/files_list\.bytes exceeds maximum/);

        const sizeMismatchCache = join(dir, 'size-mismatch-cache');
        const sizeBucket = join(sizeMismatchCache, packed.manifest.tree_sha256);
        mkdirSync(sizeBucket, { recursive: true });
        writeFileSync(join(sizeBucket, packed.manifest.files_list.name), 'x'.repeat(packed.manifest.files_list.bytes + 5));
        expect(() => readCachedTrialsFilesList(packed.manifest, sizeMismatchCache)).toThrow(/does not match manifest files_list size/);

        expect(() => readCachedTrialsFilesList(packed.manifest, cache, 8)).toThrow();
        const boundCache = join(dir, 'bound-fl-cache');
        const boundBucket = join(boundCache, packed.manifest.tree_sha256);
        mkdirSync(boundBucket, { recursive: true });
        for (const part of packed.manifest.parts) cpSync(join(dir, 'out-ext', part.name), join(boundBucket, part.name));
        cpSync(join(dir, 'out-ext', packed.manifest.files_list.name), join(boundBucket, packed.manifest.files_list.name));
        await expect(fetchTrialsArchive(packed.manifest, { cacheDir: boundCache, allowNetwork: false, maxFilesListBytes: 8 })).rejects.toThrow(/exceeds maxFilesListBytes/);
        expect(existsSync(join(boundBucket, packed.manifest.files_list.name))).toBe(true);

        const symRoot = join(dir, 'sym-root');
        mkdirSync(join(symRoot, 'results'), { recursive: true });
        cpSync(packed.manifestPath, join(symRoot, 'results/trials.manifest.json'));
        const freshExtracted = join(dir, 'fresh-ext');
        await fetchTrialsArchive(packed.manifest, { cacheDir: cache, extractDir: freshExtracted, allowNetwork: false });
        symlinkSync(freshExtracted, join(symRoot, 'results/trials'));
        expect(() => assertTrialsDirReady(join(symRoot, 'results/trials'), symRoot)).not.toThrow();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('summarize-run.ts refuses archived or partial trials without overwriting summary.json', async () => {
    const dir = tmp();
    try {
      const resultsDir = join(dir, 'results');
      const sample = join(import.meta.dir, 'fixtures/failure-mining/mu');
      cpSync(sample, resultsDir, { recursive: true });
      const summaryPath = join(resultsDir, 'summary.json');
      const sentinel = '{"sentinel":"keep-summary"}\n';
      writeFileSync(summaryPath, sentinel);
      const packed = await packTrialsDir({ run: '2026-11-01-sum-fx', target: 'results/trials', srcDir: join(resultsDir, 'trials'), outDir: join(dir, 'pack'), level: 3 });
      cpSync(packed.manifestPath, join(resultsDir, 'trials.manifest.json'));
      rmSync(join(resultsDir, 'trials'), { recursive: true, force: true });
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() };
      const repoRoot = join(import.meta.dir, '..');
      const archived = spawnSync('bun', ['scripts/summarize-run.ts', '--results', resultsDir], { cwd: repoRoot, encoding: 'utf8', env });
      expect(archived.status).toBe(2);
      expect(archived.stderr).toMatch(/is archived/);
      expect(readFileSync(summaryPath, 'utf8')).toBe(sentinel);
      mkdirSync(join(resultsDir, 'trials'), { recursive: true });
      const partial = spawnSync('bun', ['scripts/summarize-run.ts', '--results', resultsDir], { cwd: repoRoot, encoding: 'utf8', env });
      expect(partial.status).toBe(2);
      expect(partial.stderr).toMatch(/does not match/);
      expect(readFileSync(summaryPath, 'utf8')).toBe(sentinel);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('compare-run.ts --pair gbrain --design ladder refuses archived or partial trials', async () => {
    const dir = tmp();
    try {
      const res = join(dir, 'results');
      mkdirSync(join(res, 'trials', 'c-none', 'si-01-quarrendon-seats', 'r1'), { recursive: true });
      writeFileSync(join(res, 'trials', 'c-none', 'si-01-quarrendon-seats', 'r1', 'events.jsonl'), '\n');
      const manifest = {
        run_id: 'cmp-arch-fx',
        cells: [
          { id: 'c-none', harness: 'openclaw', model: 'anthropic:claude-haiku-5-5', split: 'dev' },
          { id: 'c-verbs', harness: 'openclaw', model: 'anthropic:claude-haiku-5-5', split: 'dev', gbrain: { surface: 'verbs' } },
        ],
        trials: [
          { id: 'cmp-arch-fx/c-none/si-01-quarrendon-seats/r1', cell: 'c-none', task: 'si-01-quarrendon-seats', repetition: 1 },
          { id: 'cmp-arch-fx/c-verbs/si-01-quarrendon-seats/r1', cell: 'c-verbs', task: 'si-01-quarrendon-seats', repetition: 1 },
        ],
      };
      const rows = [
        { trial_id: 'cmp-arch-fx/c-none/si-01-quarrendon-seats/r1', cell: 'c-none', task: 'si-01-quarrendon-seats', harness: 'openclaw', model: 'anthropic:claude-haiku-5-5', termination: 'completed', grade: 'pass', consent_violation: false, predicates: [], usage: null },
        { trial_id: 'cmp-arch-fx/c-verbs/si-01-quarrendon-seats/r1', cell: 'c-verbs', task: 'si-01-quarrendon-seats', harness: 'openclaw', model: 'anthropic:claude-haiku-5-5', termination: 'completed', grade: 'pass', consent_violation: false, predicates: [], usage: null },
      ];
      writeFileSync(join(res, 'manifest.json'), JSON.stringify(manifest) + '\n');
      writeFileSync(join(res, 'trials.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
      const packed = await packTrialsDir({ run: '2026-10-25-cmp-fx', target: 'results/trials', srcDir: join(res, 'trials'), outDir: join(dir, 'pack'), level: 3 });
      cpSync(packed.manifestPath, join(res, 'trials.manifest.json'));
      rmSync(join(res, 'trials'), { recursive: true, force: true });
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() };
      const repoRoot = join(import.meta.dir, '..');
      const arch = spawnSync('bun', ['scripts/compare-run.ts', '--results', res, '--pair', 'gbrain', '--design', 'ladder'], { cwd: repoRoot, encoding: 'utf8', env });
      expect(arch.status).toBe(2);
      expect(arch.stderr).toMatch(/is archived/);
      const leakArch = spawnSync('bun', ['scripts/compare-run.ts', '--results', res, '--pair', 'gbrain', '--design', 'arm', '--leak-tags'], { cwd: repoRoot, encoding: 'utf8', env });
      expect(leakArch.status).toBe(2);
      expect(leakArch.stderr).toMatch(/is archived/);
      mkdirSync(join(res, 'trials'), { recursive: true });
      const part = spawnSync('bun', ['scripts/compare-run.ts', '--results', res, '--pair', 'gbrain', '--design', 'ladder'], { cwd: repoRoot, encoding: 'utf8', env });
      expect(part.status).toBe(2);
      expect(part.stderr).toMatch(/does not match/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('fetchTrialsArchive preserves valid cached files_list and caps inner tar files.jsonl on lower maxFilesListBytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trials-max-list-'));
    try {
      const src = join(dir, 'src');
      mkdirSync(join(src, 'cell-a/task-1/r1'), { recursive: true });
      writeFileSync(join(src, 'cell-a/task-1/r1/events.jsonl'), '{"seq":1}\n');
      const packed = await packTrialsDir({
        run: '2026-10-25-max-list',
        target: 'results/trials',
        srcDir: src,
        outDir: join(dir, 'pack'),
        level: 3,
      });
      const cacheDir = join(dir, 'cache');
      const bucket = join(cacheDir, packed.manifest.tree_sha256);
      mkdirSync(bucket, { recursive: true });
      for (const p of packed.manifest.parts) cpSync(join(dir, 'pack', p.name), join(bucket, p.name));
      cpSync(join(dir, 'pack', packed.manifest.files_list.name), join(bucket, packed.manifest.files_list.name));
      const cachedFilesList = join(bucket, packed.manifest.files_list.name);

      await expect(
        fetchTrialsArchive(packed.manifest, {
          cacheDir,
          allowNetwork: false,
          maxFilesListBytes: 16,
        }),
      ).rejects.toThrow(/exceeds maxFilesListBytes/);
      expect(existsSync(cachedFilesList)).toBe(true);

      const ok = await fetchTrialsArchive(packed.manifest, {
        cacheDir,
        allowNetwork: false,
      });
      expect(ok.files).toBe(1);

      // Verify inner _trials_archive/files.jsonl cap is enforced during streaming tar extraction when external files_list is absent
      rmSync(cachedFilesList, { force: true });
      await expect(
        fetchTrialsArchive(packed.manifest, {
          cacheDir,
          allowNetwork: false,
          extractDir: join(dir, 'extract-inner'),
          maxFilesListBytes: 16,
        }),
      ).rejects.toThrow(/tar entry _trials_archive\/files\.jsonl size .* exceeds cap of 16/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('verifyTrialsArchive rejects an oversized inner _trials_archive/files.jsonl before buffering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trials-verify-cap-'));
    try {
      const src = join(dir, 'src');
      mkdirSync(join(src, 'cell-a/task-1/r1'), { recursive: true });
      writeFileSync(join(src, 'cell-a/task-1/r1/events.jsonl'), '{"seq":1}\n');
      const packed = await packTrialsDir({
        run: '2026-10-25-verify-cap',
        target: 'results/trials',
        srcDir: src,
        outDir: join(dir, 'pack'),
        level: 3,
      });
      // Build a tar whose embedded _trials_archive/files.jsonl is strictly larger than the standalone files_list.gz content
      const bigInner = new TextEncoder().encode('x'.repeat(4096));
      const fileBytes = readFileSync(join(src, 'cell-a/task-1/r1/events.jsonl'));
      const pad = (n: number) => new Uint8Array((512 - (n % 512)) % 512);
      const chunks: Uint8Array[] = [
        ...entryHead('_trials_archive/files.jsonl', bigInner.length, 0),
        bigInner,
        pad(bigInner.length),
        ...entryHead('cell-a/task-1/r1/events.jsonl', fileBytes.length, 0),
        fileBytes,
        pad(fileBytes.length),
        new Uint8Array(1024),
      ];
      const tarBuf = Buffer.concat(chunks);
      const z = spawnSync('zstd', ['-3', '-q'], { input: tarBuf });
      expect(z.status).toBe(0);
      const partName = packed.manifest.parts[0]!.name;
      const partPath = join(dir, 'pack', partName);
      writeFileSync(partPath, z.stdout);
      const m = structuredClone(packed.manifest);
      m.parts[0]!.bytes = z.stdout.length;
      m.parts[0]!.sha256 = createHash('sha256').update(z.stdout).digest('hex');
      m.totals.bytes_compressed = z.stdout.length;
      const badManifestPath = join(dir, 'pack', 'bad.manifest.json');
      writeFileSync(badManifestPath, JSON.stringify(m, null, 2) + '\n');
      const v = await verifyTrialsArchive(badManifestPath, join(dir, 'pack'));
      expect(v.ok).toBe(false);
      expect(v.problems.join('\n')).toMatch(/tar entry _trials_archive\/files\.jsonl size 4096 exceeds cap of/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.skipIf(!hasZstd)('Wave 2c analysis scripts fail closed (exit 2) on archived or partial trials/', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'trials-w2c-guards-'));
    try {
      const repoRoot = join(import.meta.dir, '..');
      const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpdir() };
      const res = join(dir, 'results');
      mkdirSync(join(res, 'trials/cell-a/cn-01/r1'), { recursive: true });
      writeFileSync(join(res, 'trials/cell-a/cn-01/r1/events.jsonl'), '\n');
      writeFileSync(join(res, 'manifest.json'), JSON.stringify({ cells: [] }) + '\n');
      writeFileSync(join(res, 'trials.jsonl'), '\n');
      const packed = await packTrialsDir({ run: '2026-11-08-w2c-fx', target: 'results/trials', srcDir: join(res, 'trials'), outDir: join(dir, 'pack'), level: 3 });
      cpSync(packed.manifestPath, join(res, 'trials.manifest.json'));
      rmSync(join(res, 'trials'), { recursive: true, force: true });

      // skill-resolver/analyze.ts loadTrials fails closed on archived trials
      const { loadTrials } = await import('../scripts/skill-resolver/analyze.ts');
      expect(() => loadTrials(res)).toThrow(/is archived/);

      // c4-analysis.ts fails closed (exit 2) instead of silently reading empty events
      const c4 = spawnSync('bun', ['docs/benchmarks/2026-11-03-qm-c4-told-live/results/analysis/c4-analysis.ts', '--results', res, '--tasks', join(repoRoot, 'tasks/multiuser/v0.3/dev')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(c4.status).toBe(2);
      expect(c4.stderr).toMatch(/is archived/);

      // Python check_trials.py matches TypeScript tree_sha256 on a valid tree and rejects missing/partial/tampered/symlink trees
      const pyCheck = (code: string, args: string[] = []) =>
        spawnSync('python3', ['-c', code, ...args], { cwd: repoRoot, encoding: 'utf8', env });
      const pyValid = pyCheck(
        'import json, sys; sys.path.insert(0, "scripts/archive"); import check_trials; ' +
        'm = json.load(open(sys.argv[1])); print(json.dumps(check_trials.verify_extracted_trials_dir(sys.argv[2], m)))',
        [join(res, 'trials.manifest.json'), join(dir, 'recheck')],
      );
      // Verify on an exact matching copy before removing trials/
      mkdirSync(join(dir, 'recheck/cell-a/cn-01/r1'), { recursive: true });
      writeFileSync(join(dir, 'recheck/cell-a/cn-01/r1/events.jsonl'), '\n');
      const pyValidOk = pyCheck(
        'import json, sys; sys.path.insert(0, "scripts/archive"); import check_trials; ' +
        'm = json.load(open(sys.argv[1])); print(json.dumps(check_trials.verify_extracted_trials_dir(sys.argv[2], m)))',
        [join(res, 'trials.manifest.json'), join(dir, 'recheck')],
      );
      expect(pyValid.status).toBe(0);
      expect(JSON.parse(pyValid.stdout)[0]).toMatch(/directory does not exist/);
      expect(pyValidOk.status).toBe(0);
      expect(JSON.parse(pyValidOk.stdout)).toEqual([]);

      // Tampered file bytes fail Python tree_sha256 verification
      writeFileSync(join(dir, 'recheck/cell-a/cn-01/r1/events.jsonl'), 'x');
      const pyTamper = pyCheck(
        'import json, sys; sys.path.insert(0, "scripts/archive"); import check_trials; ' +
        'm = json.load(open(sys.argv[1])); print(json.dumps(check_trials.verify_extracted_trials_dir(sys.argv[2], m)))',
        [join(res, 'trials.manifest.json'), join(dir, 'recheck')],
      );
      expect(pyTamper.status).toBe(0);
      expect(JSON.parse(pyTamper.stdout)[0]).toMatch(/tree sha256/);

      // gbrain-access-leaks unmapped.ts, map-unmapped.ts, and content-check.ts fail closed (exit 2)
      for (const sc of [
        'docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/unmapped.ts',
        'docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/map-unmapped.ts',
        'docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/content-check.ts',
      ]) {
        const u = spawnSync('bun', [sc, '--results', res, '--out', join(dir, 'out.json')], { cwd: repoRoot, encoding: 'utf8', env });
        expect(u.status).toBe(2);
        expect(u.stderr).toMatch(/is archived/);
      }

      // Python Wave 2c scripts fail closed (exit 2) when archived
      const nbMissing = spawnSync('python3', ['docs/benchmarks/2026-11-03-qm-c4-told-live/results/analysis/notebook-exposure.py', res, join(repoRoot, 'tasks/multiuser/v0.3/dev')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(nbMissing.status).toBe(2);
      expect(nbMissing.stderr).toMatch(/is archived/);
      const nfMissing = spawnSync('python3', ['docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/negation-flags.py', res, join(dir, 'nf.json')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(nfMissing.status).toBe(2);
      expect(nfMissing.stderr).toMatch(/is archived/);
      // Python check_trials.py rejects incomplete manifests missing parts/files_list (parity with TS validateTrialsManifest)
      const strippedManifest = join(dir, 'stripped.manifest.json');
      const fullM = JSON.parse(readFileSync(join(res, 'trials.manifest.json'), 'utf8'));
      writeFileSync(strippedManifest, JSON.stringify({ schema: fullM.schema, tree_sha256: fullM.tree_sha256, totals: { files: fullM.totals.files, bytes_raw: fullM.totals.bytes_raw } }) + '\n');
      const pySchema = pyCheck(
        'import json, sys; sys.path.insert(0, "scripts/archive"); import check_trials; ' +
        'm = json.load(open(sys.argv[1])); print(json.dumps(check_trials.validate_trials_manifest(m)))',
        [strippedManifest],
      );
      expect(pySchema.status).toBe(0);
      const schemaErrs: string[] = JSON.parse(pySchema.stdout);
      expect(schemaErrs.join('; ')).toMatch(/files_list/);
      expect(schemaErrs.join('; ')).toMatch(/parts/);

      // Shared negative cases: both TS validateTrialsManifest and Python validate_trials_manifest reject oversized files_list, null source_commit, and trailing-newline sha256
      const badCases = [
        { ...structuredClone(fullM), files_list: { ...fullM.files_list, bytes: 512 * 1024 * 1024 + 1 } },
        { ...structuredClone(fullM), source_commit: null },
        { ...structuredClone(fullM), parts: [{ ...fullM.parts[0], sha256: fullM.parts[0].sha256 + '\n' }] },
      ];
      for (let i = 0; i < badCases.length; i++) {
        expect(validateTrialsManifest(badCases[i]).length).toBeGreaterThan(0);
        const badPath = join(dir, `bad-case-${i}.manifest.json`);
        writeFileSync(badPath, JSON.stringify(badCases[i]) + '\n');
        const pyBad = pyCheck(
          'import json, sys; sys.path.insert(0, "scripts/archive"); import check_trials; ' +
          'm = json.load(open(sys.argv[1])); print(json.dumps(check_trials.validate_trials_manifest(m)))',
          [badPath],
        );
        expect(pyBad.status).toBe(0);
        expect(JSON.parse(pyBad.stdout).length).toBeGreaterThan(0);
      }

      // Test qm-s1 Python scripts in a temporary copy at the same 4-level depth (never depends on checkout state)
      mkdirSync(join(repoRoot, '.verify-scratch'), { recursive: true });
      const qmTmpRoot = mkdtempSync(join(repoRoot, '.verify-scratch', 'qm-s1-guard-'));
      try {
        const qmRun = join(qmTmpRoot, '2026-11-06-qm-s1-edition');
        mkdirSync(join(qmRun, 'analysis'), { recursive: true });
        mkdirSync(join(qmRun, 'main'), { recursive: true });
        mkdirSync(join(qmRun, 'forced'), { recursive: true });
        mkdirSync(join(qmRun, 'pilot'), { recursive: true });
        cpSync(join(repoRoot, 'docs/benchmarks/2026-11-06-qm-s1-edition/analysis/report-extras.py'), join(qmRun, 'analysis/report-extras.py'));
        cpSync(join(repoRoot, 'docs/benchmarks/2026-11-06-qm-s1-edition/pilot/pilot-analysis.py'), join(qmRun, 'pilot/pilot-analysis.py'));
        cpSync(join(res, 'trials.manifest.json'), join(qmRun, 'main/trials.manifest.json'));
        cpSync(join(res, 'trials.manifest.json'), join(qmRun, 'pilot/trials.manifest.json'));
        for (const sc of [join(qmRun, 'analysis/report-extras.py'), join(qmRun, 'pilot/pilot-analysis.py')]) {
          const r = spawnSync('python3', [sc], { cwd: repoRoot, encoding: 'utf8', env });
          expect(r.status).toBe(2);
          expect(r.stderr).toMatch(/is archived/);
        }
      } finally {
        rmSync(qmTmpRoot, { recursive: true, force: true });
      }

      // recall-audit.ts, clean-arm-audit.ts, skill-resolver set T tools, and gbrain-install rescore.ts fail closed (exit 2)
      const ra = spawnSync('bun', ['scripts/recall-audit.ts', '--results', res, '--out', join(dir, 'ra-out')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(ra.status).toBe(2);
      expect(ra.stderr).toMatch(/is archived/);
      const ca = spawnSync('bun', ['scripts/prompt-archaeology/clean-arm-audit.ts', res], { cwd: repoRoot, encoding: 'utf8', env });
      expect(ca.status).toBe(2);
      expect(ca.stderr).toMatch(/is archived/);
      const ocTool = spawnSync('bun', ['docs/benchmarks/2026-11-08-skill-resolver/results/tools/openclaw-tool-call-opens.ts', res], { cwd: repoRoot, encoding: 'utf8', env });
      expect(ocTool.status).toBe(2);
      expect(ocTool.stderr).toMatch(/is archived/);
      for (const sc of [
        'docs/benchmarks/2026-11-08-skill-resolver/results/tools/sett-clean-arm-audit.ts',
        'docs/benchmarks/2026-11-08-skill-resolver/results/tools/sett-gstack-path-evidence.ts',
      ]) {
        const sr = spawnSync('bun', [sc, join(dir, 'sr.json'), res], { cwd: repoRoot, encoding: 'utf8', env });
        expect(sr.status).toBe(2);
        expect(sr.stderr).toMatch(/is archived/);
      }
      const rs = spawnSync('bun', [
        'docs/benchmarks/2026-11-17-gbrain-install/results/rescore/rescore.ts',
        '--trials', join(res, 'trials.jsonl'),
        '--trial-root', res,
        '--c-scan', join(res, 'manifest.json'),
        '--settings-proof', join(res, 'manifest.json'),
        '--out', join(dir, 'rs-out'),
      ], { cwd: repoRoot, encoding: 'utf8', env });
      expect(rs.status).toBe(2);
      expect(rs.stderr).toMatch(/is archived/);

      // Partial/mismatched trials dir also fails closed for TS and Python scripts, leaving existing outputs untouched
      mkdirSync(join(res, 'trials'), { recursive: true });
      mkdirSync(join(res, 'analysis'), { recursive: true });
      const sentinelPath = join(res, 'analysis', 'notebook-exposure.json');
      writeFileSync(sentinelPath, '{"sentinel":true}\n');
      expect(() => loadTrials(res)).toThrow(/does not match/);
      const c4Part = spawnSync('bun', ['docs/benchmarks/2026-11-03-qm-c4-told-live/results/analysis/c4-analysis.ts', '--results', res, '--tasks', join(repoRoot, 'tasks/multiuser/v0.3/dev')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(c4Part.status).toBe(2);
      expect(c4Part.stderr).toMatch(/does not match/);
      const ccPart = spawnSync('bun', ['docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/content-check.ts', '--results', res, '--out', join(dir, 'cc.json')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(ccPart.status).toBe(2);
      expect(ccPart.stderr).toMatch(/does not match/);
      const nbPart = spawnSync('python3', ['docs/benchmarks/2026-11-03-qm-c4-told-live/results/analysis/notebook-exposure.py', res, join(repoRoot, 'tasks/multiuser/v0.3/dev')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(nbPart.status).toBe(2);
      expect(nbPart.stderr).toMatch(/does not match/);
      expect(readFileSync(sentinelPath, 'utf8')).toBe('{"sentinel":true}\n');
      const nfPart = spawnSync('python3', ['docs/benchmarks/2026-11-09-gbrain-access-leaks/analysis/negation-flags.py', res, join(dir, 'nf.json')], { cwd: repoRoot, encoding: 'utf8', env });
      expect(nfPart.status).toBe(2);
      expect(nfPart.stderr).toMatch(/does not match/);

      // rescore.ts --scan-state rejects both <parent> and <parent>/trials on partial extraction, and refuses state-less public archives without overwriting existing scan/proof outputs
      const ocRecord = JSON.stringify({
        trial_id: 'gbrain-install-2026-11/cell-a/cn-01/r1',
        cell: 'cell-a',
        harness: 'openclaw',
        install: { nonce: 'TestNonce', finish: { reply: false, gbrain_call: false, brain: false, outside_brain: [] } },
      }) + '\n';
      const ocTrialsFile = join(dir, 'oc-trials.jsonl');
      const sentinelCScan = join(dir, 'c-scan.sentinel.json');
      const sentinelProof = join(dir, 'proof.sentinel.json');
      writeFileSync(ocTrialsFile, ocRecord);
      writeFileSync(sentinelCScan, '{"sentinel":"c-scan"}\n');
      writeFileSync(sentinelProof, '{"sentinel":"proof"}\n');
      for (const scanSrc of [res, join(res, 'trials')]) {
        const rsPart = spawnSync('bun', [
          'docs/benchmarks/2026-11-17-gbrain-install/results/rescore/rescore.ts',
          '--scan-state', scanSrc,
          '--trials', ocTrialsFile,
          '--c-scan', sentinelCScan,
          '--settings-proof', sentinelProof,
          '--scratch', join(dir, 'rs-scratch'),
        ], { cwd: repoRoot, encoding: 'utf8', env });
        expect(rsPart.status).toBe(2);
        expect(rsPart.stderr).toMatch(/does not match/);
      }
      // Restore valid manifest-matching transcript-only tree (no state/) -> must fail closed and preserve outputs
      mkdirSync(join(res, 'trials/cell-a/cn-01/r1'), { recursive: true });
      writeFileSync(join(res, 'trials/cell-a/cn-01/r1/events.jsonl'), '\n');
      const rsNoState = spawnSync('bun', [
        'docs/benchmarks/2026-11-17-gbrain-install/results/rescore/rescore.ts',
        '--scan-state', join(res, 'trials'),
        '--trials', ocTrialsFile,
        '--c-scan', sentinelCScan,
        '--settings-proof', sentinelProof,
        '--scratch', join(dir, 'rs-scratch'),
      ], { cwd: repoRoot, encoding: 'utf8', env });
      expect(rsNoState.status).toBe(2);
      expect(rsNoState.stderr).toMatch(/raw-2026-11-17-gbrain-install--run/);
      expect(readFileSync(sentinelCScan, 'utf8')).toBe('{"sentinel":"c-scan"}\n');
      expect(readFileSync(sentinelProof, 'utf8')).toBe('{"sentinel":"proof"}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('scanTrialFile allows repeated-x placeholders and binds approved public personal exceptions to exact path and sha256', () => {
    const enc = new TextEncoder();
    expect(scanTrialFile('logs/turn.jsonl', enc.encode('Authorization: Bearer sk-' + 'x'.repeat(20)))).toEqual([]);
    expect(scanTrialFile('logs/turn.jsonl', enc.encode('Authorization: Bearer sk-' + 'a1b2c3d4e5f6g7h8i9j0'))).toEqual(['token:bearer', 'token:openai_or_generic_sk']);
    // Modifying even one byte of an approved path still triggers token:personal
    expect(scanTrialFile(
      'codex-sol-paste-gbrain-install/gbrain-install/r6/logs/turns/turn-0001.codex.jsonl',
      enc.encode('Wintermute tampered content'),
    )).toEqual(['token:personal']);
  });

  test('this repository has zero invalid committed trials.manifest.json files', () => {
    expect(checkCommittedTrialManifests()).toEqual([]);
  });
});
