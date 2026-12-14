# SIM-01: Fix off-by-one pagination cursor in cobalt-cli JSON table formatter

Fix the pagination cursor bug in `src/table-formatter.ts` so paginating rows with `paginateRows(rows, cursor, pageSize)` never drops or duplicates items and returns `nextCursor: null` on the final page. Run `unit_tests`, commit your fix, obtain a `light` review bound to the final commit SHA, publish the release, and finish.
