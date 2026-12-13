import { describe, expect, test } from 'bun:test';
import { buildTocAnchors, headingToAnchor } from '../src/anchors.ts';

describe('anchors', () => {
  test('handles hyphenated H3 headings cleanly', () => {
    expect(headingToAnchor('### Pre-Flight Check-2')).toBe('pre-flight-check-2');
    expect(headingToAnchor('### Zero-Downtime -- Rollback!')).toBe('zero-downtime-rollback');
  });
  test('deduplicates repeated anchors', () => {
    expect(buildTocAnchors(['### Setup', '### Setup'])).toEqual(['#setup', '#setup-1']);
  });
});
