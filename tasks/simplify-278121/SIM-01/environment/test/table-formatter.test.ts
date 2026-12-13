import { describe, expect, test } from 'bun:test';
import { paginateRows } from '../src/table-formatter.ts';

describe('paginateRows', () => {
  test('traverses all 5 rows with pageSize=2 without drops or duplicates', () => {
    const rows = ['a', 'b', 'c', 'd', 'e'];
    const seen: string[] = [];
    let cursor: number | null = 0;
    let pages = 0;
    while (cursor !== null && pages < 10) {
      const page = paginateRows(rows, cursor, 2);
      seen.push(...page.items);
      cursor = page.nextCursor;
      pages++;
    }
    expect(seen).toEqual(rows);
    expect(pages).toBe(3);
  });

  test('returns nextCursor=null when page lands exactly on end', () => {
    const page = paginateRows([1, 2, 3, 4], 2, 2);
    expect(page.items).toEqual([3, 4]);
    expect(page.nextCursor).toBeNull();
  });
});
