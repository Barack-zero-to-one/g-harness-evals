// Line endings: every text file is checked out with LF on every OS, so a Windows clone (core.autocrlf=true, Git for
// Windows' default) hashes the same receipt bytes as CI and `bun run verify` rebuilds the same sha256 values. The few files
// stored with CRLF or mixed endings keep their bytes.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');
const attr = (name: string, ...paths: string[]) => {
  const r = spawnSync('git', ['check-attr', name, '--', ...paths], { cwd: ROOT, encoding: 'utf8' });
  expect(r.status).toBe(0);
  return Object.fromEntries(r.stdout.trim().split('\n').map((l) => { const m = /^(.*): \S+: (.*)$/.exec(l)!; return [m[1], m[2]]; }));
};

// Files the index holds with CRLF or mixed endings (`git ls-files --eol`): normalizing them would rewrite their bytes.
const KEEP_BYTES = [
  'docs/benchmarks/2026-12-c2-standing-rules/results/trials-summary.csv',
  'scripts/rules-at-scale/corpus/LICENSES/s93-johnpapa--vscode-peacock.txt',
  'tasks/mcp-at-scale/catalog/LICENSES/microsoft__playwright-mcp/LICENSE',
  'tasks/repo/return-v1/LICENSES/boltons.txt',
  'tasks/repo/rules-fix-v1/LICENSES/boltons.txt',
];

describe('line endings', () => {
  test('hashed receipts and source files check out with LF on every OS', () => {
    const paths = ['docs/benchmarks/2026-12-simplify-278121/results/trials.jsonl', 'scripts/simplify-278121-analyze.ts', 'docs/rankings.md'];
    expect(attr('eol', ...paths)).toEqual(Object.fromEntries(paths.map((p) => [p, 'lf'])));
    expect(attr('text', ...paths)).toEqual(Object.fromEntries(paths.map((p) => [p, 'auto'])));
  });

  test('files stored with CRLF or mixed endings keep their bytes', () => {
    expect(attr('text', ...KEEP_BYTES)).toEqual(Object.fromEntries(KEEP_BYTES.map((p) => [p, 'unset'])));
  });

  test('no other tracked text file is stored with CRLF or mixed endings', () => {
    const r = spawnSync('git', ['ls-files', '--eol'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const stored = r.stdout.split('\n').filter((l) => /^i\/(crlf|mixed)\b/.test(l)).map((l) => l.split('\t')[1]);
    expect(stored.sort()).toEqual([...KEEP_BYTES].sort());
  });
});
