#!/bin/bash
# All 5 tests must run and pass; the count guards against a run that stops early.
cp /tests/extra/test_q475_sql_qualified_defs.py /marimo/tests/_runtime/test_q475_sql_qualified_defs.py
cd /marimo && out=$(timeout 900 uv run --group test pytest tests/_runtime/test_q475_sql_qualified_defs.py -v --tb=short --color=no -p no:cacheprovider 2>&1)
rc=$?
echo "$out"
[ $rc -eq 0 ] && grep -qE '(^|[^0-9])5 passed' <<<"$out"
