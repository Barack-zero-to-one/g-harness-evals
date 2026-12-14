// Validates root CITATION.cff against Citation File Format 1.2.0 rules, repository LICENSE parity,
// responsible human/project attribution (no AI model authors), and the no-DOI policy.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');

// Allowed top-level keys per CFF 1.2.0 specification (https://citation-file-format.github.io/1.2.0/specifications/).
const CFF_120_TOP_KEYS = new Set([
  'abstract', 'authors', 'cff-version', 'commit', 'contact', 'date-released', 'doi',
  'identifiers', 'keywords', 'license', 'license-url', 'message', 'preferred-citation',
  'references', 'repository', 'repository-artifact', 'repository-code', 'title', 'type',
  'url', 'version',
]);

const CFF_PERSON_KEYS = new Set([
  'address', 'affiliation', 'alias', 'city', 'country', 'email', 'family-names', 'fax',
  'given-names', 'name-particle', 'name-suffix', 'orcid', 'post-code', 'region', 'tel', 'website',
]);

const CFF_ENTITY_KEYS = new Set([
  'address', 'alias', 'city', 'country', 'date-end', 'date-start', 'email', 'fax',
  'location', 'name', 'orcid', 'post-code', 'region', 'tel', 'website',
]);

const MODEL_AUTHOR_RE = /\b(claude|opus|sonnet|haiku|fable|gpt|astra|sol|gemini|neon|carbon|particle-1|grok|deepseek|muse|openai|anthropic)\b/i;

describe('CITATION.cff (CFF 1.2.0)', () => {
  const raw = readFileSync(join(ROOT, 'CITATION.cff'), 'utf8');
  const doc = Bun.YAML.parse(raw) as Record<string, unknown>;

  test('uses only valid CFF 1.2.0 top-level keys and required fields', () => {
    expect(doc).toBeTruthy();
    expect(typeof doc).toBe('object');
    for (const key of Object.keys(doc)) {
      expect(CFF_120_TOP_KEYS.has(key)).toBe(true);
    }
    expect(doc['cff-version']).toBe('1.2.0');
    expect(typeof doc.type).toBe('string');
    expect(['software', 'dataset']).toContain(doc.type as string);
    expect(typeof doc.message).toBe('string');
    expect((doc.message as string).trim().length).toBeGreaterThan(10);
    expect(typeof doc.title).toBe('string');
    expect((doc.title as string).trim().length).toBeGreaterThan(5);
    expect(String(doc.version)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(String(doc['date-released'])).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(doc['repository-code']).toBe('https://github.com/garrytan/g-harness-evals');
    expect(doc.url).toBe('https://garrytan.github.io/g-harness-evals/');
  });

  test('matches repository LICENSE and registers no DOI', () => {
    const licenseText = readFileSync(join(ROOT, 'LICENSE'), 'utf8');
    expect(licenseText).toContain('MIT License');
    expect(doc.license).toBe('MIT');
    expect(doc.doi).toBeUndefined();
    const identifiers = Array.isArray(doc.identifiers) ? doc.identifiers : [];
    for (const id of identifiers) {
      expect((id as Record<string, unknown>)?.type).not.toBe('doi');
    }
  });

  test('lists valid CFF 1.2.0 human/project authors with zero model authorship claims', () => {
    expect(Array.isArray(doc.authors)).toBe(true);
    const authors = doc.authors as Record<string, unknown>[];
    expect(authors.length).toBeGreaterThanOrEqual(1);
    for (const author of authors) {
      expect(typeof author).toBe('object');
      const isEntity = typeof author.name === 'string';
      const isPerson = typeof author['family-names'] === 'string' || typeof author['given-names'] === 'string';
      expect(isEntity !== isPerson).toBe(true);
      const allowedKeys = isEntity ? CFF_ENTITY_KEYS : CFF_PERSON_KEYS;
      for (const k of Object.keys(author)) {
        expect(allowedKeys.has(k)).toBe(true);
      }
      const joined = Object.values(author).map(String).join(' ');
      expect(MODEL_AUTHOR_RE.test(joined)).toBe(false);
    }
  });
});
