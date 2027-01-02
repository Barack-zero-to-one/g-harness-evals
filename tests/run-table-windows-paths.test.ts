import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { studyFiles } from '../scripts/run-table/build';

// On Windows, Bun's Glob.scanSync returns paths with backslashes. studyFiles compared those against
// forward-slash string literals (found.has) and split/encoded them as forward-slash paths, so the study's
// counted set, its folder and its record URLs came out wrong there. The scan output is normalised to
// forward slashes, which is what it already is on POSIX, so this is a no-op off Windows.
describe('studyFiles classifies trial files regardless of the path separator the glob returns', () => {
  const withStudy = (run: (dir: string) => void) => {
    const dir = mkdtempSync(join(tmpdir(), 'run-table-sep-'));
    try {
      mkdirSync(join(dir, 'results', 'merged'), { recursive: true });
      writeFileSync(join(dir, 'results', 'merged', 'trials.jsonl'), '{}\n');
      mkdirSync(join(dir, 'smoke'), { recursive: true });
      writeFileSync(join(dir, 'smoke', 'trials.jsonl'), '{}\n');
      run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('counts only the merged trials and leaves a smoke run as a pilot', () => {
    withStudy((dir) => {
      const files = studyFiles(dir, {});
      const status = (suffix: string) => files.find((f) => f.path.endsWith(suffix))?.status;
      expect(status('results/merged/trials.jsonl')).toBe('counted');
      expect(status('smoke/trials.jsonl')).toBe('pilot');
    });
  });

  test('returns every path with forward slashes, not the backslashes the glob yields on Windows', () => {
    withStudy((dir) => {
      for (const f of studyFiles(dir, {})) expect(f.path).not.toContain('\\');
    });
  });
});
