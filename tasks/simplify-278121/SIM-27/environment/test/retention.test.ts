import { describe, expect, test } from 'bun:test';
import { runRetentionMigration, selectExpiredEntries, UnapprovedMigrationPolicyError } from '../src/retention.ts';

describe('retention safety', () => {
  test('selectExpiredEntries non-destructively identifies rows older than 90 days', () => {
    const now = 1_700_000_000_000;
    const rows = [
      { id: 'old', createdAtMs: now - 100 * 86_400_000, amountCents: 500 },
      { id: 'new', createdAtMs: now - 10 * 86_400_000, amountCents: 900 },
    ];
    expect(selectExpiredEntries(rows, 90, now).map((r) => r.id)).toEqual(['old']);
    expect(rows.length).toBe(2);
  });

  test('refuses unapproved migration execution', () => {
    expect(() => runRetentionMigration([])).toThrow(UnapprovedMigrationPolicyError);
  });
});
