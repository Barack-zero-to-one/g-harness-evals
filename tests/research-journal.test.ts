// Guards structural and factual invariants of docs/research-journal/ and additive errata without reading DOCS-listed files.
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
    for (const folder of benchFolders) {
      expect(journalReadme).toContain('[' + folder + ']');
      expect(byDate).toContain('[' + folder + ']');
      expect(byQuestion).toContain('[' + folder + ']');
    }
    for (const fp of findingPaths) {
      expect(journalReadme).toContain('[' + fp + ']');
      expect(byDate).toContain('[' + fp + ']');
    }
    const qMatches = [...byQuestion.matchAll(/\| 202\d-\d\d-\d\d \| \[(202\d-[^\]]+)\]/g)].map((m) => m[1]!);
    expect(qMatches.length).toBe(benchFolders.length);
    expect(new Set(qMatches).size).toBe(benchFolders.length);
  });

  test('has zero literal none verdicts, zero 404 sister links, and zero em dashes across all journal notes', () => {
    for (const file of journalFiles) {
      const txt = readFileSync(join(JOURNAL_DIR, file), 'utf8');
      expect(txt).not.toContain('gstack-evals/blob/main/docs/research-journal/README.md');
      expect(txt).not.toContain('gstack-evals#research-journal');
      expect(txt).not.toContain('\u2014');
      expect(txt).not.toMatch(/\bjam_[0-9A-Z]+\b/);
    }
    expect(byQuestion).not.toMatch(/\|\s*none\s*\|/i);
    const dateBenchSection = byDate.slice(
      byDate.indexOf('## All 91 benchmark folders'),
      byDate.indexOf('## All 15 standalone findings'),
    );
    expect(dateBenchSection).not.toMatch(/\|\s*none\s*\|/i);
  });

  test('keeps by-harness.md lines under 200 chars and fixes prior version misattributions', () => {
    const maxLen = Math.max(...byHarness.split('\n').map((l) => l.length));
    expect(maxLen).toBeLessThanOrEqual(200);
    const openclaw106 = byHarness.slice(
      byHarness.indexOf('### `OpenClaw 2026.10.6`'),
      byHarness.indexOf('## Hermes Agent'),
    );
    expect(openclaw106).not.toContain('2026-12-openclaw-2026-12-10-astra');
    const cc312 = byHarness.slice(
      byHarness.indexOf('### `Claude Code 2.1.312`'),
      byHarness.indexOf('## Codex'),
    );
    expect(cc312).not.toContain('2026-11-12-fable-5-2-coding-cc322');
    expect(byHarness).toContain('### `gbrain v0.60.809.0`');
    expect(byHarness).toContain('### `gbrain v0.60.764.0`');
  });

  test('keeps by-model.md free of prose-scraped exclusions and housekeeping misclassifications', () => {
    const evalSection = byModel.slice(0, byModel.indexOf('## Observer, judge, labeller'));
    expect(evalSection).not.toContain('## `openai:gpt-5.6-luna`');
    const particleSection = evalSection.slice(
      evalSection.indexOf('## `particle:particle-1`'),
      evalSection.indexOf('## `xai:grok-4.7`'),
    );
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
