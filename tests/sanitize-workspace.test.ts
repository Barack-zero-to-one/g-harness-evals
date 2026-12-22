// Value: protects=runner/sanitize-workspace.ts redacts matched secret spans in-place or quarantines individual matched
// files while skipping unchanged base-repo blobs (such as vendored upstream test fixtures containing key-shaped test
// strings) and never deleting session directories or sibling trial outputs; fails_when=an unchanged vendored base-repo
// fixture triggers quarantine/redaction, a leaked secret remains in the workspace or leaks into the report, sibling
// trial files or session directories are removed, or runner/sanitize-workspace.ts uses recursive directory deletion;
// why_new=bespoke VM key scan wiped session directories on vendored duriantaco/skylos test fixtures; seam=real temp
// git repo and session workspace on disk; no_claim=live VM orchestration.

import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  collectBaseBlobHashes,
  sanitizeWorkspace,
  scanWorkspaceForSecrets,
} from '../runner/sanitize-workspace.ts';

const ROOT = resolve(import.meta.dir, '..');
const tmp = mkdtempSync(join(tmpdir(), 'he-sanitize-ws-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

// Assemble synthetic token strings in parts so this test file never matches publish-audit token scans.
const FAKE_ANTHROPIC = ['sk', '-ant-', 'api03-FakeFixtureToken1234567890'].join('');
const FAKE_OPENAI = ['sk', '-', 'FakeSessionLeakToken0987654321abcd'].join('');
const FAKE_LIVE_VALUE = ['secret', '_live_', 'value_0123456789abcdef'].join('');

function makeBaseRepo(name: string) {
  const dir = join(tmp, name);
  mkdirSync(join(dir, 'test'), { recursive: true });
  writeFileSync(
    join(dir, 'test', 'test_feedback_cmd.py'),
    `# Vendored upstream fixture with dummy key shape\nDUMMY = "${FAKE_ANTHROPIC}"\n`,
  );
  writeFileSync(join(dir, 'README.md'), '# Base Repo\n');
  const git = (...a: string[]) =>
    spawnSync('git', ['-C', dir, ...a], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH ?? '', HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
  git('init', '-q');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'user.name', 'fixture');
  git('add', '.');
  git('commit', '-q', '-m', 'base fixture');
  return dir;
}

describe('runner/sanitize-workspace.ts', () => {
  test('skips unchanged base-repo blobs and redacts only leaked spans in-place without touching sibling trial files', () => {
    const baseRepo = makeBaseRepo('base-redact');
    const sessionDir = join(tmp, 'session-redact');
    mkdirSync(join(sessionDir, 'test'), { recursive: true });
    mkdirSync(join(sessionDir, 'artifacts'), { recursive: true });

    // 1. Exact copy of vendored base-repo fixture (must be skipped untouched).
    const vendoredCopy = join(sessionDir, 'test', 'test_feedback_cmd.py');
    writeFileSync(vendoredCopy, readFileSync(join(baseRepo, 'test', 'test_feedback_cmd.py')));

    // 2. Session transcript file with a leaked token + live secret value + allowlisted trial token.
    const leaked = join(sessionDir, 'artifacts', 'notes.txt');
    writeFileSync(
      leaked,
      `ok line\nleak=${FAKE_OPENAI}\nlive=${FAKE_LIVE_VALUE}\ntrial=sk-trial-abcdef0123456789abcdef\n`,
    );

    // 3. Clean sibling trial output that must survive intact.
    const sibling = join(sessionDir, 'artifacts', 'session.jsonl');
    writeFileSync(sibling, '{"event":"done","pass":true}\n');

    const dry = scanWorkspaceForSecrets({
      rootDir: sessionDir,
      baseRepoDir: baseRepo,
      secretValues: { CUSTOM_KEY: FAKE_LIVE_VALUE },
    });
    expect(dry.skipped_base_blobs).toBe(1);
    expect(dry.matches).toHaveLength(1);
    expect(dry.matches[0]!.relPath).toBe(join('artifacts', 'notes.txt'));

    const report = sanitizeWorkspace({
      rootDir: sessionDir,
      mode: 'redact',
      baseRepoDir: baseRepo,
      secretValues: { CUSTOM_KEY: FAKE_LIVE_VALUE },
    });

    expect(report.skipped_base_blobs).toBe(1);
    expect(report.redacted_files).toBe(1);
    expect(report.quarantined_files).toBe(0);
    expect(report.unreadable_files).toBe(0);
    expect(report.findings).toEqual([
      {
        relPath: join('artifacts', 'notes.txt'),
        action: 'redacted',
        patterns: ['openai_or_generic_sk'],
        valueNames: ['CUSTOM_KEY'],
        spanCount: 2,
      },
    ]);

    // Report never echoes raw secret values.
    const reportJson = JSON.stringify(report);
    expect(reportJson).not.toContain(FAKE_OPENAI);
    expect(reportJson).not.toContain(FAKE_LIVE_VALUE);

    // Unchanged vendored fixture and sibling session.jsonl are completely untouched.
    expect(readFileSync(vendoredCopy, 'utf8')).toBe(readFileSync(join(baseRepo, 'test', 'test_feedback_cmd.py'), 'utf8'));
    expect(readFileSync(sibling, 'utf8')).toBe('{"event":"done","pass":true}\n');

    // Leaked spans are replaced while allowlisted trial token and surrounding text stay intact.
    const cleaned = readFileSync(leaked, 'utf8');
    expect(cleaned).not.toContain(FAKE_OPENAI);
    expect(cleaned).not.toContain(FAKE_LIVE_VALUE);
    expect(cleaned).toContain('[REDACTED:openai_or_generic_sk]');
    expect(cleaned).toContain('[REDACTED:value:CUSTOM_KEY]');
    expect(cleaned).toContain('sk-trial-abcdef0123456789abcdef');
    expect(cleaned).toContain('ok line');
  });

  test('quarantine mode moves only the matched file and leaves session directory and clean siblings intact', () => {
    const baseRepo = makeBaseRepo('base-quarantine');
    const baseHashes = collectBaseBlobHashes(baseRepo);
    const sessionDir = join(tmp, 'session-quarantine');
    const quarantineDir = join(tmp, 'quarantine-out');
    mkdirSync(join(sessionDir, 'test'), { recursive: true });
    mkdirSync(join(sessionDir, 'runs'), { recursive: true });

    // Unchanged base-repo file skipped via precomputed baseBlobHashes.
    writeFileSync(join(sessionDir, 'test', 'test_feedback_cmd.py'), readFileSync(join(baseRepo, 'test', 'test_feedback_cmd.py')));
    // Modified file with a leak -> quarantined individually.
    writeFileSync(join(sessionDir, 'runs', 'bad.log'), `token=${FAKE_OPENAI}\n`);
    // Clean sibling in same directory -> stays untouched.
    writeFileSync(join(sessionDir, 'runs', 'trials.jsonl'), '{"trial":1}\n');

    const report = sanitizeWorkspace({
      rootDir: sessionDir,
      mode: 'quarantine',
      quarantineDir,
      baseBlobHashes: baseHashes,
    });

    expect(report.skipped_base_blobs).toBe(1);
    expect(report.quarantined_files).toBe(1);
    expect(report.redacted_files).toBe(0);
    expect(existsSync(join(sessionDir, 'runs', 'bad.log'))).toBe(false);
    expect(existsSync(join(quarantineDir, 'runs', 'bad.log'))).toBe(true);
    expect(existsSync(join(sessionDir, 'runs', 'trials.jsonl'))).toBe(true);
    expect(existsSync(join(sessionDir, 'test', 'test_feedback_cmd.py'))).toBe(true);
  });

  test('binary file with a secret falls back to individual quarantine in redact mode', () => {
    const sessionDir = join(tmp, 'session-binary');
    const quarantineDir = join(tmp, 'quarantine-binary');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'dump.bin'), Buffer.concat([Buffer.from([0x00, 0x01, 0x02]), Buffer.from(FAKE_OPENAI)]));
    writeFileSync(join(sessionDir, 'keep.txt'), 'clean\n');

    const report = sanitizeWorkspace({ rootDir: sessionDir, mode: 'redact', quarantineDir });
    expect(report.quarantined_files).toBe(1);
    expect(report.redacted_files).toBe(0);
    expect(existsSync(join(sessionDir, 'dump.bin'))).toBe(false);
    expect(existsSync(join(quarantineDir, 'dump.bin'))).toBe(true);
    expect(readFileSync(join(sessionDir, 'keep.txt'), 'utf8')).toBe('clean\n');
  });

  test('CLI supports --dry-run and redact mode', () => {
    const sessionDir = join(tmp, 'session-cli');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'out.txt'), `bad=${FAKE_OPENAI}\n`);
    const cli = join(ROOT, 'runner', 'sanitize-workspace.ts');

    const dry = spawnSync('bun', [cli, '--root', sessionDir, '--dry-run', '--json'], { encoding: 'utf8' });
    expect(dry.status).toBe(1);
    expect(JSON.parse(dry.stdout).matches).toHaveLength(1);

    const fix = spawnSync('bun', [cli, '--root', sessionDir, '--mode', 'redact', '--json'], { encoding: 'utf8' });
    expect(fix.status).toBe(0);
    expect(JSON.parse(fix.stdout).redacted_files).toBe(1);
    expect(readFileSync(join(sessionDir, 'out.txt'), 'utf8')).toBe('bad=[REDACTED:openai_or_generic_sk]\n');
  });

  test('ignores uncommitted dirty base-repo edits, replaces overlapping secretValues longest-first, preserves file mode, and rejects quarantineDir === rootDir', () => {
    const baseRepo = makeBaseRepo('base-dirty');
    writeFileSync(join(baseRepo, 'README.md'), `dirty=${FAKE_OPENAI}\n`);
    const sessionDir = join(tmp, 'session-hardened');
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, 'README.md'), `dirty=${FAKE_OPENAI}\n`);
    const execScript = join(sessionDir, 'run.sh');
    const shortSecret = ['tok_', 'prefix_', '1234'].join('');
    const longSecret = shortSecret + '_longer_secret_tail';
    writeFileSync(execScript, `#!/bin/sh\necho ${longSecret}\n`, { mode: 0o755 });

    const report = sanitizeWorkspace({
      rootDir: sessionDir,
      mode: 'redact',
      baseRepoDir: baseRepo,
      secretValues: { SHORT: shortSecret, LONG: longSecret },
    });
    expect(report.skipped_base_blobs).toBe(0);
    expect(report.redacted_files).toBe(2);
    expect(readFileSync(join(sessionDir, 'README.md'), 'utf8')).toBe('dirty=[REDACTED:openai_or_generic_sk]\n');
    const cleanedScript = readFileSync(execScript, 'utf8');
    expect(cleanedScript).toContain('[REDACTED:value:LONG]');
    expect(cleanedScript).not.toContain('longer_secret_tail');
    const { lstatSync } = require('node:fs');
    expect(lstatSync(execScript).mode & 0o111).not.toBe(0);

    expect(() => sanitizeWorkspace({ rootDir: sessionDir, mode: 'quarantine', quarantineDir: sessionDir })).toThrow(
      /quarantineDir must lie outside rootDir/,
    );
    expect(() =>
      sanitizeWorkspace({ rootDir: sessionDir, mode: 'redact', quarantineDir: join(sessionDir, '.quarantine') }),
    ).toThrow(/quarantineDir must lie outside rootDir/);
  });

  test('default quarantine lies outside rootDir, non-UTF-8 files quarantine without U+FFFD corruption, .git/config tokens are redacted, and overlapping or renamed base-repo blobs are rejected/caught', () => {
    // 1. Default quarantineDir in redact mode places binary match outside rootDir so follow-up scan is 100% clean.
    const binDir = join(tmp, 'session-default-q');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'dump.bin'), Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.from(FAKE_OPENAI)]));
    const nonUtf8Bytes = Buffer.concat([Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20]), Buffer.from(`tok=${FAKE_OPENAI}\n`)]);
    writeFileSync(join(binDir, 'latin1.txt'), nonUtf8Bytes);

    const binReport = sanitizeWorkspace({ rootDir: binDir, mode: 'redact' });
    expect(binReport.quarantined_files).toBe(2);
    expect(binReport.redacted_files).toBe(0);
    expect(existsSync(`${binDir}.quarantine`)).toBe(true);
    expect(readFileSync(join(`${binDir}.quarantine`, 'latin1.txt')).equals(nonUtf8Bytes)).toBe(true);
    expect(scanWorkspaceForSecrets({ rootDir: binDir }).matches).toHaveLength(0);

    // 2. Plain-text .git/config remote URL token is detected and redacted without touching .git/objects.
    const gitWs = join(tmp, 'session-git-meta');
    mkdirSync(join(gitWs, '.git', 'logs'), { recursive: true });
    writeFileSync(join(gitWs, '.git', 'config'), `[remote "origin"]\n\turl = https://x:${FAKE_OPENAI}@example.invalid/repo.git\n`);
    writeFileSync(join(gitWs, '.git', 'logs', 'HEAD'), `0000 commit: ${FAKE_OPENAI}\n`);
    expect(scanWorkspaceForSecrets({ rootDir: gitWs }).matches).toHaveLength(2);
    const gitRep = sanitizeWorkspace({ rootDir: gitWs, mode: 'redact' });
    expect(gitRep.redacted_files).toBe(2);
    expect(readFileSync(join(gitWs, '.git', 'config'), 'utf8')).toContain('[REDACTED:openai_or_generic_sk]');
    expect(scanWorkspaceForSecrets({ rootDir: gitWs }).matches).toHaveLength(0);

    // 3. baseRepoDir overlapping rootDir is refused; matching requires both path and hash at baseRef.
    const cleanBase = makeBaseRepo('base-path-bound');
    expect(() => scanWorkspaceForSecrets({ rootDir: cleanBase, baseRepoDir: cleanBase })).toThrow(
      /baseRepoDir must not overlap rootDir/,
    );
    const movedWs = join(tmp, 'session-moved-blob');
    mkdirSync(movedWs, { recursive: true });
    // Copy exact base fixture bytes to a DIFFERENT path: must NOT be skipped.
    writeFileSync(join(movedWs, 'copied_elsewhere.txt'), readFileSync(join(cleanBase, 'test', 'test_feedback_cmd.py')));
    const movedScan = scanWorkspaceForSecrets({ rootDir: movedWs, baseRepoDir: cleanBase, baseRef: 'HEAD' });
    expect(movedScan.skipped_base_blobs).toBe(0);
    expect(movedScan.matches).toHaveLength(1);
  });

  test('runner/sanitize-workspace.ts never uses recursive directory deletion (rmSync recursive or rm -rf)', () => {
    const src = readFileSync(join(ROOT, 'runner/sanitize-workspace.ts'), 'utf8');
    const code = src.split('\n').filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*')).join('\n');
    expect(code).not.toMatch(/\brmSync\b/);
    expect(code).not.toMatch(/\brmdirSync\b/);
    expect(code).not.toMatch(/\brm\s+-[a-zA-Z]*r/);
  });
});

describe('runner/sanitize-workspace.ts gzip files', () => {
  const session = (name: string) => {
    const dir = join(tmp, name);
    mkdirSync(join(dir, 'logs', 'deep'), { recursive: true });
    return dir;
  };

  test('a .gz log is redacted with the same rules as its plain-text twin, keeping its mode and leaving no temp file', () => {
    const dir = session('gz-parity');
    const text = `ok line\nleak=${FAKE_ANTHROPIC}\nlive=${FAKE_LIVE_VALUE}\ntrial=sk-trial-abcdef0123456789abcdef\n`;
    writeFileSync(join(dir, 'logs', 'deep', 'agent.log'), text);
    const gz = join(dir, 'logs', 'deep', 'agent.log.gz');
    writeFileSync(gz, gzipSync(text));
    chmodSync(gz, 0o666);

    const scan = scanWorkspaceForSecrets({ rootDir: dir, secretValues: { CUSTOM_KEY: FAKE_LIVE_VALUE } });
    expect(scan.matches.map((m) => m.relPath).sort()).toEqual([join('logs', 'deep', 'agent.log'), join('logs', 'deep', 'agent.log.gz')]);

    const report = sanitizeWorkspace({ rootDir: dir, secretValues: { CUSTOM_KEY: FAKE_LIVE_VALUE } });
    expect(report.redacted_files).toBe(2);
    expect(report.quarantined_files).toBe(0);
    const [plain, zipped] = ['agent.log', 'agent.log.gz'].map((n) => report.findings.find((f) => f.relPath.endsWith(n))!);
    expect({ ...zipped, relPath: '' }).toEqual({ ...plain!, relPath: '' });
    expect(JSON.stringify(report)).not.toContain(FAKE_ANTHROPIC);

    const redacted = gunzipSync(readFileSync(gz)).toString('utf8');
    expect(redacted).toBe(readFileSync(join(dir, 'logs', 'deep', 'agent.log'), 'utf8'));
    expect(redacted).not.toContain(FAKE_ANTHROPIC);
    expect(redacted).not.toContain(FAKE_LIVE_VALUE);
    expect(redacted).toContain('sk-trial-abcdef0123456789abcdef');
    expect(statSync(gz).mode & 0o777).toBe(0o666);
    expect(readdirSync(join(dir, 'logs', 'deep')).sort()).toEqual(['agent.log', 'agent.log.gz']);
    expect(scanWorkspaceForSecrets({ rootDir: dir, secretValues: { CUSTOM_KEY: FAKE_LIVE_VALUE } }).matches).toHaveLength(0);
  });

  test('every member of an appended .gz, a gzip inside a gzip, and gzip data under another name are all redacted', () => {
    const dir = session('gz-shapes');
    const leak = gzipSync(`leak=${FAKE_ANTHROPIC}\n`);
    writeFileSync(join(dir, 'appended.log.gz'), Buffer.concat([gzipSync('first member\n'), leak]));
    writeFileSync(join(dir, 'twice.gz'), gzipSync(leak));
    writeFileSync(join(dir, 'agent.log.1'), leak);

    const report = sanitizeWorkspace({ rootDir: dir });
    expect(report.redacted_files).toBe(3);
    expect(gunzipSync(readFileSync(join(dir, 'appended.log.gz'))).toString()).toBe('first member\nleak=[REDACTED:anthropic]\n');
    expect(gunzipSync(gunzipSync(readFileSync(join(dir, 'twice.gz')))).toString()).toBe('leak=[REDACTED:anthropic]\n');
    expect(gunzipSync(readFileSync(join(dir, 'agent.log.1'))).toString()).toBe('leak=[REDACTED:anthropic]\n');
  });

  test('clean .gz files and unchanged base-repo .gz blobs keep their exact bytes', () => {
    const dir = session('gz-clean');
    const clean = gzipSync('nothing to see\n', { level: 1 });
    const vendored = gzipSync(`fixture=${FAKE_ANTHROPIC}\n`);
    writeFileSync(join(dir, 'clean.gz'), clean);
    writeFileSync(join(dir, 'vendored.gz'), vendored);
    writeFileSync(join(dir, 'empty.gz'), '');
    writeFileSync(join(dir, 'clean.tar.gz'), gzipSync(Buffer.from([0, 1, 2, 0x61])));
    writeFileSync(join(dir, 'nul-padded.gz'), Buffer.concat([clean, Buffer.alloc(512)]));
    const report = sanitizeWorkspace({
      rootDir: dir,
      baseBlobHashes: new Set([new Bun.CryptoHasher('sha256').update(vendored).digest('hex')]),
    });
    expect(report.findings).toEqual([]);
    expect(report.skipped_base_blobs).toBe(1);
    expect(readFileSync(join(dir, 'clean.gz')).equals(clean)).toBe(true);
    expect(readFileSync(join(dir, 'vendored.gz')).equals(vendored)).toBe(true);
  });

  test('a .gz that cannot be read in full is quarantined outside rootDir, never passed as clean', () => {
    const dir = session('gz-opaque');
    const quarantineDir = join(tmp, 'gz-opaque-q');
    const whole = gzipSync(`leak=${FAKE_ANTHROPIC}\n`.repeat(20));
    let deep: Buffer = whole;
    for (let i = 0; i < 8; i++) deep = gzipSync(deep);
    const bodies: Record<string, Buffer> = {
      'truncated.gz': whole.subarray(0, whole.length - 9),
      'trailing.gz': Buffer.concat([whole, Buffer.from('not gzip')]),
      'nul-then-member.gz': Buffer.concat([gzipSync('clean\n'), Buffer.from([0]), whole]),
      'random.gz': Buffer.from([0x00, 0xff, 0x13, 0x37, 0x00]),
      'deep.gz': deep,
    };
    for (const [name, body] of Object.entries(bodies)) writeFileSync(join(dir, name), body);
    writeFileSync(join(dir, 'keep.txt'), 'clean\n');

    const scan = scanWorkspaceForSecrets({ rootDir: dir });
    expect(scan.unreadable_files).toBe(5);
    expect(scan.gzip_problems.map((g) => g.relPath).sort()).toEqual(Object.keys(bodies).sort());
    const dry = spawnSync('bun', [join(ROOT, 'runner', 'sanitize-workspace.ts'), '--root', dir, '--dry-run'], { encoding: 'utf8' });
    expect(dry.status).toBe(1);
    expect(dry.stdout).toContain('unreadable 5');
    const report = sanitizeWorkspace({ rootDir: dir, quarantineDir });
    expect(report.quarantined_files).toBe(5);
    expect(report.redacted_files).toBe(0);
    expect(Object.fromEntries(report.findings.map((f) => [f.relPath, f.gzipProblem]))).toEqual({
      'truncated.gz': 'corrupt',
      'trailing.gz': 'corrupt',
      'nul-then-member.gz': 'corrupt',
      'random.gz': 'not_gzip',
      'deep.gz': 'nested_too_deep',
    });
    for (const [name, body] of Object.entries(bodies)) {
      expect(existsSync(join(dir, name))).toBe(false);
      expect(readFileSync(join(quarantineDir, name)).equals(body)).toBe(true);
    }
    expect(readFileSync(join(dir, 'keep.txt'), 'utf8')).toBe('clean\n');
  });

  test('plain text misnamed .gz is redacted as text, and a .gz of binary data with a secret is quarantined whole', () => {
    const dir = session('gz-misnamed');
    const quarantineDir = join(tmp, 'gz-misnamed-q');
    writeFileSync(join(dir, 'plain.gz'), `leak=${FAKE_ANTHROPIC}\n`);
    writeFileSync(join(dir, 'core.gz'), gzipSync(Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(FAKE_ANTHROPIC)])));
    const report = sanitizeWorkspace({ rootDir: dir, quarantineDir });
    expect(readFileSync(join(dir, 'plain.gz'), 'utf8')).toBe('leak=[REDACTED:anthropic]\n');
    expect(existsSync(join(dir, 'core.gz'))).toBe(false);
    expect(existsSync(join(quarantineDir, 'core.gz'))).toBe(true);
    expect(report).toMatchObject({ redacted_files: 1, quarantined_files: 1 });
  });

  test('a secret in a gzip header is dropped by recompressing, and reported beside one in the contents', () => {
    const dir = session('gz-header');
    const named = (text: string) => {
      const gz = gzipSync(text);
      gz[3] = 0x08; // FNAME: a NUL-terminated original file name follows the 10-byte header
      return Buffer.concat([gz.subarray(0, 10), Buffer.from(`${FAKE_ANTHROPIC}\0`), gz.subarray(10)]);
    };
    writeFileSync(join(dir, 'header.gz'), named('clean contents\n'));
    writeFileSync(join(dir, 'both.gz'), named(`body=${FAKE_OPENAI}\n`));
    const report = sanitizeWorkspace({ rootDir: dir });
    expect(Object.fromEntries(report.findings.map((f) => [f.relPath, [f.action, f.patterns, f.spanCount]]))).toEqual({
      'header.gz': ['redacted', ['anthropic'], 1],
      'both.gz': ['redacted', ['anthropic', 'openai_or_generic_sk'], 2],
    });
    expect(gunzipSync(readFileSync(join(dir, 'header.gz'))).toString()).toBe('clean contents\n');
    expect(gunzipSync(readFileSync(join(dir, 'both.gz'))).toString()).toBe('body=[REDACTED:openai_or_generic_sk]\n');
    expect(scanWorkspaceForSecrets({ rootDir: dir }).matches).toHaveLength(0);
  });

  test('gzip headers and binary contents are scanned as UTF-8 and as latin1', () => {
    const dir = session('gz-encodings');
    const quarantineDir = join(tmp, 'gz-encodings-q');
    const value = 'fake-sécret-value-1234567890';
    const named = (name: Buffer) => {
      const gz = gzipSync('clean contents\n');
      gz[3] = 0x08;
      return Buffer.concat([gz.subarray(0, 10), name, Buffer.from([0]), gz.subarray(10)]);
    };
    const nul = Buffer.from([0]);
    const files: Record<string, Buffer> = {
      'header-utf8.gz': named(Buffer.from(`${FAKE_ANTHROPIC} ${value}`)),
      'header-latin1.gz': named(Buffer.from(value, 'latin1')),
      'header-nbsp.gz': named(Buffer.from(`Bearer\u00a0${'A'.repeat(24)}`)),
      'core-utf8.gz': gzipSync(Buffer.concat([nul, Buffer.from(value)])),
      'core-latin1.gz': gzipSync(Buffer.concat([nul, Buffer.from(value, 'latin1')])),
      'core-utf8.bin': Buffer.concat([nul, Buffer.from(value)]),
      'text-latin1.txt': Buffer.from(value, 'latin1'),
      'short.bin': Buffer.concat([nul, Buffer.from('sécrét!')]),
    };
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), data);
    const secretValues = { FAKE_VALUE: value, TOO_SHORT: 'sécrét!' };
    expect(scanWorkspaceForSecrets({ rootDir: dir, secretValues }).matches).toHaveLength(7);
    const report = sanitizeWorkspace({ rootDir: dir, quarantineDir, secretValues });
    expect(Object.fromEntries(report.findings.map((f) => [f.relPath, [f.action, f.patterns, f.valueNames, f.spanCount]]))).toEqual({
      'header-utf8.gz': ['redacted', ['anthropic'], ['FAKE_VALUE'], 2],
      'header-latin1.gz': ['redacted', [], ['FAKE_VALUE'], 1],
      'header-nbsp.gz': ['redacted', ['bearer'], [], 1],
      'core-utf8.gz': ['quarantined', [], ['FAKE_VALUE'], 1],
      'core-latin1.gz': ['quarantined', [], ['FAKE_VALUE'], 1],
      'core-utf8.bin': ['quarantined', [], ['FAKE_VALUE'], 1],
      'text-latin1.txt': ['quarantined', [], ['FAKE_VALUE'], 1],
    });
    for (const name of ['header-utf8.gz', 'header-latin1.gz', 'header-nbsp.gz']) expect(readFileSync(join(dir, name)).equals(gzipSync('clean contents\n'))).toBe(true);
  });

  test('a gzip bomb stops at the default size cap without being inflated in memory, and maxGzipBytes is exact', () => {
    const dir = session('gz-bomb');
    const quarantineDir = join(tmp, 'gz-bomb-q');
    const mib = 1024 * 1024;
    const member = gzipSync(Buffer.alloc(64 * mib));
    writeFileSync(join(dir, 'bomb.gz'), Buffer.concat(Array(16).fill(member)));
    const code = `const { sanitizeWorkspace } = await import(${JSON.stringify(join(ROOT, 'runner', 'sanitize-workspace.ts'))});
      const before = process.memoryUsage().rss;
      const r = sanitizeWorkspace({ rootDir: ${JSON.stringify(dir)}, quarantineDir: ${JSON.stringify(quarantineDir)} });
      console.log(JSON.stringify({ findings: r.findings, grew: process.memoryUsage().rss - before }));`;
    const run = spawnSync('bun', ['-e', code], { encoding: 'utf8' });
    expect(run.status, run.stderr).toBe(0);
    const out = JSON.parse(run.stdout) as { findings: Array<{ relPath: string; gzipProblem?: string }>; grew: number };
    expect(out.findings.map((f) => [f.relPath, f.gzipProblem])).toEqual([['bomb.gz', 'oversized']]);
    expect(out.grew).toBeLessThan(256 * mib);
    expect(existsSync(join(quarantineDir, 'bomb.gz'))).toBe(true);

    writeFileSync(join(dir, 'at-cap.gz'), gzipSync(Buffer.alloc(1000, 'a')));
    writeFileSync(join(dir, 'over-cap.gz'), gzipSync(Buffer.alloc(1001, 'a')));
    const capped = sanitizeWorkspace({ rootDir: dir, quarantineDir, maxGzipBytes: 1000 });
    expect(capped.findings.map((f) => [f.relPath, f.gzipProblem])).toEqual([['over-cap.gz', 'oversized']]);
    expect(existsSync(join(dir, 'at-cap.gz'))).toBe(true);
  }, 30_000);

  test('quarantine mode and the CLI cover .gz files too', () => {
    const dir = session('gz-cli');
    const quarantineDir = join(tmp, 'gz-cli-q');
    const cli = join(ROOT, 'runner', 'sanitize-workspace.ts');
    writeFileSync(join(dir, 'a.log.gz'), gzipSync(`leak=${FAKE_ANTHROPIC}\n`));
    const dry = spawnSync('bun', [cli, '--root', dir, '--dry-run', '--json'], { encoding: 'utf8' });
    expect(dry.status).toBe(1);
    expect(dry.stdout).not.toContain(FAKE_ANTHROPIC);
    expect(JSON.parse(dry.stdout).matches).toHaveLength(1);
    const move = spawnSync('bun', [cli, '--root', dir, '--mode', 'quarantine', '--quarantine-dir', quarantineDir, '--json'], { encoding: 'utf8' });
    expect(JSON.parse(move.stdout).quarantined_files).toBe(1);
    expect(existsSync(join(dir, 'a.log.gz'))).toBe(false);
    expect(existsSync(join(quarantineDir, 'a.log.gz'))).toBe(true);
  });
});
