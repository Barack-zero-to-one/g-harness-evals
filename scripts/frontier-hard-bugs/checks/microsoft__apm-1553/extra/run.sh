#!/bin/bash
# All 4 tests must run and pass; the count guards against a run that stops early.
cp /tests/extra/test_strong_content_hash_replay.py /apm/tests/integration/test_strong_content_hash_replay.py
cd /apm && out=$(uv run pytest tests/integration/test_strong_content_hash_replay.py -v --color=no -p no:cacheprovider 2>&1)
rc=$?
echo "$out"
[ $rc -eq 0 ] && grep -qE '(^|[^0-9])4 passed' <<<"$out"
