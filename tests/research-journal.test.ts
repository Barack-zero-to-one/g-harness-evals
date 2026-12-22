// Guards structural and factual invariants of docs/research-journal/ and additive errata without reading DOCS-listed files.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { advisory } from '../scripts/ci/warn.ts';

const ROOT = resolve(import.meta.dir, '..');
const JOURNAL_DIR = join(ROOT, 'docs', 'research-journal');
const BENCH_DIR = join(ROOT, 'docs', 'benchmarks');
const FINDINGS_DIR = join(ROOT, 'findings');

function listJournalFiles(): string[] {
  return readdirSync(JOURNAL_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();
}

function listBenchmarkFolders(): string[] {
  return readdirSync(BENCH_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^202\d-/.test(d.name))
    .map((d) => d.name)
    .sort();
}

function listStandaloneFindings(): string[] {
  const out: string[] = [];
  for (const ent of readdirSync(FINDINGS_DIR, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith('.md') && ent.name !== 'README.md') {
      out.push('findings/' + ent.name);
    } else if (ent.isDirectory()) {
      for (const sub of readdirSync(join(FINDINGS_DIR, ent.name), { withFileTypes: true })) {
        if (sub.isFile() && sub.name.endsWith('.md')) {
          out.push('findings/' + ent.name + '/' + sub.name);
        }
      }
    }
  }
  return out.sort();
}

function sliceSection(src: string, startRe: RegExp, endRe: RegExp): string {
  const start = src.search(startRe);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = src.slice(start);
  const relEnd = rest.search(endRe);
  expect(relEnd).toBeGreaterThan(0);
  return rest.slice(0, relEnd);
}

describe('research journal integrity', () => {
  const journalFiles = listJournalFiles();
  const benchFolders = listBenchmarkFolders();
  const findingPaths = listStandaloneFindings();
  const journalReadme = readFileSync(join(JOURNAL_DIR, 'README.md'), 'utf8');
  const byDate = readFileSync(join(JOURNAL_DIR, 'by-date.md'), 'utf8');
  const byModel = readFileSync(join(JOURNAL_DIR, 'by-model.md'), 'utf8');
  const byHarness = readFileSync(join(JOURNAL_DIR, 'by-harness.md'), 'utf8');
  const byQuestion = readFileSync(join(JOURNAL_DIR, 'by-question.md'), 'utf8');

  test('covers 100% of benchmark folders and standalone findings across README, by-date, and by-question', () => {
    expect(benchFolders.length).toBeGreaterThanOrEqual(91);
    expect(findingPaths.length).toBeGreaterThanOrEqual(15);
    const pages = { 'README.md': journalReadme, 'by-date.md': byDate, 'by-model.md': byModel, 'by-harness.md': byHarness, 'by-question.md': byQuestion };
    for (const [page, text] of Object.entries(pages)) {
      const listed = page === 'README.md' || page === 'by-date.md' ? [...benchFolders, ...findingPaths] : benchFolders;
      advisory(`docs/research-journal/${page}`, 'A run or finding is not listed in the research journal', () => {
        expect(listed.filter((name) => !text.includes('[' + name + ']'))).toEqual([]);
      });
    }
    const qMatches = [...byQuestion.matchAll(/\| 202\d-\d\d-\d\d \| \[(202\d-[^\]]+)\]/g)].map((m) => m[1]!);
    advisory('docs/research-journal/by-question.md', 'A run is listed more than once or not at all by question', () => {
      expect(qMatches.sort()).toEqual(benchFolders);
    });
  });

  test('has zero literal none verdicts, live sister journal links, and zero em dashes across all journal notes', () => {
    for (const file of journalFiles) {
      const txt = readFileSync(join(JOURNAL_DIR, file), 'utf8');
      expect(txt).not.toMatch(/\bjam_[0-9A-Z]+\b/);
      const wording = txt.split('\n').filter((l) => l.includes('\u2014') || /\brank(?:ed)?\s+#?1\b|(?<![a-zA-Z0-9_])#1\b/i.test(l));
      advisory(`docs/research-journal/${file}`, 'A journal line has an em dash or calls something #1', () => {
        expect(wording).toEqual([]);
      });
    }
    for (const hub of [journalReadme, byDate, byModel, byHarness, byQuestion]) {
      expect(hub).toContain('https://github.com/garrytan/gstack-evals/blob/main/docs/research-journal/README.md');
      expect(hub).toContain('https://github.com/garrytan/gstack-evals#research-journal');
    }
    advisory('docs/research-journal/by-question.md', 'A verdict reads "none"', () => {
      expect(byQuestion.split('\n').filter((l) => /\|\s*none\s*\|/i.test(l))).toEqual([]);
    });
    const dateBenchSection = sliceSection(
      byDate,
      /^## All \d+ benchmark folders/m,
      /^## All \d+ standalone findings/m,
    );
    advisory('docs/research-journal/by-date.md', 'A verdict reads "none"', () => {
      expect(dateBenchSection.split('\n').filter((l) => /\|\s*none\s*\|/i.test(l))).toEqual([]);
    });
  });

  test('keeps by-harness.md lines under 200 chars and fixes prior version misattributions', () => {
    const maxLen = Math.max(...byHarness.split('\n').map((l) => l.length));
    advisory('docs/research-journal/by-harness.md', 'A line is longer than 200 characters', () => {
      expect(maxLen).toBeLessThanOrEqual(200);
    });
    const openclaw106 = sliceSection(byHarness, /^### `OpenClaw 2026\.10\.6`/m, /^## Hermes Agent$/m);
    expect(openclaw106).not.toContain('2026-12-openclaw-2026-12-10-astra');
    const cc312 = sliceSection(byHarness, /^### `Claude Code 2\.1\.312`/m, /^## Codex$/m);
    expect(cc312).not.toContain('2026-11-12-fable-5-2-coding-cc322');
    expect(byHarness).toContain('### `gbrain v0.60.809.0`');
    expect(byHarness).toContain('### `gbrain v0.60.764.0`');
  });

  test('keeps by-model.md free of prose-scraped exclusions and housekeeping misclassifications', () => {
    const evalSection = sliceSection(byModel, /^# Research Journal:/m, /^## Observer, judge, labeller/m);
    expect(evalSection).not.toContain('## `openai:gpt-5.6-luna`');
    expect(evalSection).toContain('## `anthropic:claude-fable-5-1`');
    const particleSection = sliceSection(evalSection, /^## `particle:particle-1`/m, /^## `xai:grok-4\.7`/m);
    expect(particleSection).not.toContain('2026-10-30-laneb-tb2-replication');
    expect(particleSection).not.toContain('2026-11-10-gstack-skill-ablation');
    expect(particleSection).not.toContain('2026-12-06-owner-identity-b2');
  });

  test('preserves audited factual corrections in dated notes and 2026-12-16 errata', () => {
    const idealNote = readFileSync(join(JOURNAL_DIR, '2026-12-13-ideal-harness-v2.md'), 'utf8');
    expect(idealNote).toContain('anthropic:claude-opus-5-5');
    expect(idealNote).toContain('mem-review');
    expect(idealNote).toContain('[-2.8, +27.8]');
    expect(idealNote).not.toContain('ideal-core');

    const errata = readFileSync(join(ROOT, 'docs', 'corrections', '2026-12-16-opus-stop-gate-52', 'README.md'), 'utf8');
    expect(errata).toContain('raw-opus-stop-gate-52-2026-12');
    expect(errata).toContain('faa5319ed7c48c4ccfe68724c784d37878f8d41d647c8c7c817e1169ace2ef64');
    expect(errata).toContain('report.md:232');
    expect(errata).toContain('docs/backfill-inventory.md');
  });
});
