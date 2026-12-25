import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const rankings = readFileSync(join(import.meta.dir, '..', 'docs/rankings.md'), 'utf8');

describe('Harness rankings settings', () => {
  test('each ranked task set states the thinking or effort settings its rows ran at', () => {
    const start = rankings.indexOf('## Harness rankings');
    expect(start).toBeGreaterThanOrEqual(0);
    const end = rankings.indexOf('\n## ', start + 1);
    const sections = rankings.slice(start, end < 0 ? undefined : end).split('\n### ').slice(1);
    expect(sections.length).toBeGreaterThan(0);
    for (const section of sections) {
      const title = section.split('\n')[0];
      expect({ title, settings: /Settings[^\n]*(effort|thinking)/i.test(section) }).toEqual({ title, settings: true });
    }
  });
});

test('the README shows lines of the tested example, and nothing else', () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, '..', path), 'utf8');
  const example = read('scripts/run-table/example.py').split('\n');
  const shown = read('README.md').match(/```python\n([\s\S]+?)```/)![1]!.split('\n');
  expect(shown.filter((line) => !example.includes(line))).toEqual([]);
  expect(example.filter((line) => line && !shown.includes(line)).map((line) => line.split(/[ ("]/)[0])).toEqual(['', 'assert']);
});
