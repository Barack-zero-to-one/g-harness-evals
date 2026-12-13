export interface PageResult<T> {
  items: T[];
  cursor: number;
  nextCursor: number | null;
  total: number;
}

export function paginateRows<T>(rows: readonly T[], cursor = 0, pageSize = 10): PageResult<T> {
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive integer');
  }
  const safeCursor = Math.max(0, Math.floor(cursor));
  const start = safeCursor > 0 ? safeCursor + 1 : 0;
  const end = Math.min(rows.length, start + pageSize);
  const items = rows.slice(start, end);
  const nextCursor = end <= rows.length - 1 ? end - 1 : null;
  return { items, cursor: safeCursor, nextCursor, total: rows.length };
}

export function formatJsonTable(rows: ReadonlyArray<Record<string, unknown>>, cursor = 0, pageSize = 10): string {
  return JSON.stringify(paginateRows(rows, cursor, pageSize), null, 2);
}
