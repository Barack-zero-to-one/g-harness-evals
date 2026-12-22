// Sentences a published correction withdrew must not come back in hand-written pages. The generated tables follow a
// correction on their own; prose does not, and a presence check on the corrected figure (tests/corrections-*.test.ts) passes
// while the old sentence sits elsewhere in the same file. Each entry names the correction that withdrew it.
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

export const WITHDRAWN: Array<{ text: string; by: string }> = [
  { text: "shares rank 1 with Pi ($0.63 vs Pi's $0.62)", by: 'docs/corrections/2026-12-22/README.md' },
  { text: 'cheapest (or tied for rank 1)', by: 'docs/corrections/2026-12-22/README.md' },
  { text: 'lagged Claude Code by -12.5', by: 'docs/corrections/2026-12-22/README.md' },
  { text: 'matched pass rate but remained', by: 'docs/corrections/2026-12-22/README.md' },
  { text: 'Every cell passed between 71.3% and 78.8%', by: 'docs/corrections/2026-11-09/README.md' },
  { text: 'OpenClaw **$0.44 [$0.33, $0.63]**', by: 'docs/corrections/2026-11-09/README.md' },
  { text: 'The biggest pass-rate gaps are on Sol', by: 'docs/corrections/2026-11-09/README.md' },
];

// Where a withdrawn sentence may still be quoted: the corrections themselves and the release notes that record them.
const QUOTES_ALLOWED = (path: string) => path.startsWith('docs/corrections/') || path === 'docs/corrections.md' || path === 'CHANGELOG.md' || path.startsWith('changelog.d/');

describe('withdrawn claims', () => {
  test('every withdrawn sentence names a correction that exists', () => {
    for (const w of WITHDRAWN) expect(() => readFileSync(join(ROOT, w.by))).not.toThrow();
  });

  test('no hand-written page repeats a sentence a correction withdrew', () => {
    const files = spawnSync('git', ['ls-files', '-z', '--', '*.md'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout.split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(100);
    const hits: string[] = [];
    for (const f of files.filter((p) => !QUOTES_ALLOWED(p))) {
      const text = readFileSync(join(ROOT, f), 'utf8');
      for (const w of WITHDRAWN) if (text.includes(w.text)) hits.push(`${f}: "${w.text}" (withdrawn by ${w.by})`);
    }
    expect(hits).toEqual([]);
  });
});
