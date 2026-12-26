import type {ReportListQuery} from './report_contract.js';

type Cursor = NonNullable<ReportListQuery['after']>;

// A page boundary is the last visible record. Private results neither consume
// a slot nor become cursors sent to the client.
export async function visiblePage<Row, Item>(
  query: Pick<ReportListQuery, 'limit' | 'after'>,
  fetch: (after: Cursor | undefined, count: number) => Promise<readonly Row[]>,
  select: (rows: readonly Row[]) => Promise<(row: Row) => Item | undefined>,
  cursor: (row: Row) => Cursor,
) {
  const limit = query.limit ?? 100;
  let after = query.after;
  const items: Item[] = [];
  let last: Cursor | undefined;
  for (;;) {
    const rows = await fetch(after, limit + 1);
    if (!rows.length) break;
    const project = await select(rows);
    for (const row of rows) {
      const item = project(row);
      if (item === undefined) continue;
      if (items.length === limit) return {items, nextCursor: last};
      items.push(item);
      last = cursor(row);
    }
    const tail = rows.at(-1);
    if (!tail || rows.length <= limit) break;
    after = cursor(tail);
  }
  return {items, nextCursor: null};
}
