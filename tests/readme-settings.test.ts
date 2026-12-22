import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { advisory } from '../scripts/ci/warn.ts';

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
      advisory('docs/rankings.md', 'A ranked task set does not state its settings', () => {
        expect({ title, settings: /Settings[^\n]*(effort|thinking)/i.test(section) }).toEqual({ title, settings: true });
      });
    }
  });
});
