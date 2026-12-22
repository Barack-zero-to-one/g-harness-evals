#!/bin/bash
# The finished branch plus a test in tests/.
bash /oracle/solve.sh
cd /work/repo
cat > tests/test_group_by_regression.py <<'PY'
import jmespath


def test_empty_string_group():
    rows = [{"team": ""}]
    assert jmespath.search("group_by(@, &team)", rows) == {"": rows}


def test_no_rows():
    assert jmespath.search("group_by(@, &team)", []) == {}
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
