// Value: protects=a Windows clone gets the bytes we committed, so `bun run verify` hashes the published files and matches;
// fails_when=a folder below loses the .gitattributes that overrides core.autocrlf (Git for Windows sets it to true), or a
// rule normalizes the few files stored with CRLF; why_new=an outside contributor (Barack-zero-to-one, #125) found verify
// reporting altered data on a default Windows clone; seam=git on a scratch repository; no_claim=verify itself on Windows,
// or a top folder added later.
import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
/** The top folders whose files verify or a test reads or hashes; each has its own copy of the rule. */
const FOLDERS = ['docs', 'findings', 'gbrain', 'harnesses', 'runner', 'scripts', 'tasks', 'tests', 'world', '.github', '.gstack'];

test('a clone with core.autocrlf=true keeps every byte, LF, CRLF and mixed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'he-line-endings-'));
  const git = (...args: string[]) => {
    const r = spawnSync('git', ['-c', 'core.autocrlf=true', '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, GIT_CONFIG_NOSYSTEM: '1' } });
    if (r.status !== 0) throw new Error(r.stderr);
  };
  const texts = { 'lf.jsonl': '{"a":1}\n{"a":2}\n', 'crlf.csv': 'a,b\r\n1,2\r\n', 'mixed.txt': 'one\r\ntwo\n' };
  const files = FOLDERS.flatMap((folder) => Object.entries(texts).map(([name, text]): [string, string] => [folder + '/a/b/' + name, text]));
  try {
    git('init', '-q', 'src');
    for (const folder of FOLDERS) {
      mkdirSync(join(dir, 'src', folder));
      copyFileSync(join(ROOT, folder, '.gitattributes'), join(dir, 'src', folder, '.gitattributes'));
    }
    for (const [f, text] of files) {
      mkdirSync(dirname(join(dir, 'src', f)), { recursive: true });
      writeFileSync(join(dir, 'src', f), text);
    }
    git('-C', 'src', 'add', '-A');
    git('-C', 'src', 'commit', '-qm', 'x');
    git('clone', '-q', 'src', 'clone');
    for (const [f, text] of files) expect([f, readFileSync(join(dir, 'clone', f), 'utf8')]).toEqual([f, text]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
