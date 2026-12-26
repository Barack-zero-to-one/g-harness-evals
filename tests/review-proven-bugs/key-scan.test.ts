// review-proven-bugs per-file key scan (rig/key-scan.ts), keyless. A synthetic key-shaped line (assembled at run time, so
// this file holds none) sits in a session's workspace/; the scan moves that one file to a quarantine outside the results,
// writes a note without the matched text, and keeps session.json, the findings and every other file. The results copy-back
// (ubi-runner pull of the results directory, a recursive copy here) never carries the quarantine.
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { KEY_RULES, quarantineHits, quarantineRefusal, scanText, scanTree } from '../../scripts/review-proven-bugs/rig/key-scan.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
const tmp = mkdtempSync(join(tmpdir(), 'rpb-keyscan-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const FAKE = 'sk-' + 'ant-api03-' + 'Zz9'.repeat(14);

function session(root: string) {
  const s = join(root, 'results', 'sessions', 'H1-plain', 'unit-a');
  mkdirSync(join(s, 'task', 'workspace', 'test'), { recursive: true });
  mkdirSync(join(s, 'trial', 'logs'), { recursive: true });
  writeFileSync(join(s, 'session.json'), JSON.stringify({ findings: [{ file: 'src/a.py', claim: 'off by one' }] }));
  writeFileSync(join(s, 'trial', 'logs', 'run.claude.jsonl'), '{"type":"result","result":"done"}\n');
  writeFileSync(join(s, 'task', 'workspace', 'test', 'test_feedback_cmd.py'), 'import os\n\nFAKE_KEY = "' + FAKE + '"\n');
  writeFileSync(join(s, 'task', 'workspace', 'test', 'test_other.py'), 'def test_ok():\n    assert True\n');
  return s;
}

test('newer key formats match, and the exact value of a set key is reported by its name', () => {
  const made = 'made-up.value+' + 'q'.repeat(20);
  const values = [['MADE_UP_API_KEY', made]] as const;
  expect(scanText('sk-' + 'ant-' + 'e'.repeat(60), [])).toEqual([{ rule: 'anthropic-key', line: 1 }]);
  expect(scanText('A' + 'Q.' + 'd'.repeat(48), [])).toEqual([{ rule: 'google-api-key', line: 1 }]);
  expect(scanText('a\nb ' + made, values)).toEqual([{ rule: 'value-of-MADE_UP_API_KEY', line: 2 }]);
  expect(scanText('a\nb ' + made, [])).toEqual([]);
  expect(scanText('a\nb first-line\nsecond-line c', [['MADE_UP_SECRET', 'first-line\nsecond-line']])).toEqual([{ rule: 'value-of-MADE_UP_SECRET', line: 2 }]);
  expect(scanText('first-line\nsecond-line\nfirst-line\nsecond-line', [['MADE_UP_SECRET', 'first-line\nsecond-line']]).map((h) => h.line)).toEqual([1, 3]);
  expect(scanText('one\r\ntwo ' + made + ' ' + made + '\nthree ' + made, values).map((h) => h.line)).toEqual([2, 2, 3]);
});

test('a value repeated on every line, or many times on one line, is found with its line, in time linear in the file', () => {
  const made = 'made-up.value+' + 'r'.repeat(20);
  const values = [['MADE_UP_API_KEY', made]] as const;
  const lines = 40_000;
  const text = Array.from({ length: lines }, (_, i) => (i % 3 === 0 ? '' : 'x-api-key: ') + made).join('\n') + '\nlast line\n';
  let started = performance.now();
  const hits = scanText(text, values);
  let ms = performance.now() - started;
  expect(hits).toHaveLength(lines);
  expect(hits.every((h, i) => h.rule === 'value-of-MADE_UP_API_KEY' && h.line === i + 1)).toBe(true);
  // About 1.6 MB: the line count before each hit used to be rebuilt from the start, about a minute on a laptop.
  expect(ms).toBeLessThan(2_000);
  // One long line, as in a minified file or a one-line JSON log.
  const oneLine = 'start\n' + (made + ' ').repeat(lines) + '\nend\n';
  started = performance.now();
  const sameLine = scanText(oneLine, values);
  ms = performance.now() - started;
  expect(sameLine).toHaveLength(lines);
  expect(sameLine.every((h) => h.line === 2)).toBe(true);
  // About 2 s when each hit's line was counted from the start; well under 50 ms now.
  expect(ms).toBeLessThan(500);
}, 120_000);

describe('per-file key scan', () => {
  const s = session(tmp);
  const results = join(tmp, 'results');
  const quarantine = join(tmp, 'work', 'review-proven-bugs', 'quarantine');
  const rel = 'sessions/H1-plain/unit-a/task/workspace/test/test_feedback_cmd.py';

  test('the rules find the synthetic key by name and line, and this repo file matches none', () => {
    expect(scanText('a\nb ' + FAKE)).toEqual([{ rule: 'anthropic-key', line: 2 }]);
    expect(scanTree(results)).toEqual([{ path: rel, rule: 'anthropic-key', line: 3 }]);
    expect(scanText(readFileSync(join(ROOT, 'scripts/review-proven-bugs/rig/key-scan.ts'), 'utf8'))).toEqual([]);
    expect(KEY_RULES.map((r) => r.rule)).toEqual(['anthropic-key', 'openai-key', 'openrouter-key', 'xai-key', 'google-api-key']);
  });

  test('only the hit file moves; session.json, findings and the rest stay; the note never holds the match', () => {
    const r = quarantineHits(results, quarantine, { repo: ROOT });
    expect(r.files).toEqual([{ path: rel, rules: [{ rule: 'anthropic-key', line: 3 }] }]);
    expect(existsSync(join(results, rel))).toBe(false);
    expect(readFileSync(join(quarantine, rel), 'utf8')).toContain('FAKE_KEY');
    for (const keep of ['session.json', 'trial/logs/run.claude.jsonl', 'task/workspace/test/test_other.py']) expect(existsSync(join(s, keep))).toBe(true);
    expect(JSON.parse(readFileSync(join(s, 'session.json'), 'utf8')).findings).toHaveLength(1);
    const note = readFileSync(join(results, 'key-scan.json'), 'utf8');
    expect(note).toContain(rel);
    expect(note).not.toContain(FAKE);
    expect(scanText(note)).toEqual([]);
    expect(scanTree(results)).toEqual([]);
  });

  test('the results copy-back excludes the quarantine', () => {
    const pulled = join(tmp, 'controller', 'rpb-results');
    cpSync(results, pulled, { recursive: true });
    expect(existsSync(join(pulled, rel))).toBe(false);
    expect(existsSync(join(pulled, 'sessions/H1-plain/unit-a/session.json'))).toBe(true);
    expect(scanTree(pulled)).toEqual([]);
    expect(spawnSync('grep', ['-rl', 'FAKE_KEY', pulled], { encoding: 'utf8' }).stdout).toBe('');
  });

  test('a quarantine inside the results, the repo, a handoffs folder or a Capy drive is refused', () => {
    expect(quarantineRefusal(join(results, 'q'), { results })).toContain('overlaps the results');
    expect(quarantineRefusal(tmp, { results })).toContain('overlaps the results');
    expect(quarantineRefusal(join(ROOT, 'q'), { results, repo: ROOT })).toContain('inside the repository');
    expect(quarantineRefusal(join('/srv', '.capy', 'drive', 'some-scope', 'q'), { results })).toContain('Capy drive');
    expect(quarantineRefusal(join(tmp, 'handoffs', 'run-1', 'q'), { results })).toContain('handoffs');
    expect(quarantineRefusal(quarantine, { results, repo: ROOT })).toBeNull();
    expect(() => quarantineHits(results, join(results, 'q'))).toThrow(/E_RPB_QUARANTINE/);
  });

  test('the CLI prints rule, path and line only', () => {
    const t2 = join(tmp, 'cli');
    session(t2);
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/review-proven-bugs/rig/key-scan.ts'), '--results', join(t2, 'results'), '--quarantine', join(t2, 'q')], { encoding: 'utf8', env: { PATH: process.execPath.replace(/\/[^/]+$/, '') + ':/usr/local/bin:/usr/bin:/bin', HOME: t2 } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('quarantined ' + rel + ' (anthropic-key line 3)');
    expect(r.stdout + r.stderr).not.toContain(FAKE);
    expect(spawnSync(process.execPath, [join(ROOT, 'scripts/review-proven-bugs/rig/key-scan.ts'), '--results', join(t2, 'results'), '--quarantine', join(t2, 'results', 'q')], { encoding: 'utf8', env: { PATH: process.execPath.replace(/\/[^/]+$/, '') + ':/usr/local/bin:/usr/bin:/bin', HOME: t2 } }).status).toBe(2);
  });
});
