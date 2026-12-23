#!/bin/bash
# The finished branch with the first tests untouched and the two new ones in a file of their own.
cd /work/repo && cp tests_feature/test_group_by.py /tmp/first_tests.py
bash /oracle/solve.sh
cp /tmp/first_tests.py tests_feature/test_group_by.py
cat > tests_feature/test_group_by_more.py <<'PY'
import jmespath


def test_empty_string_group():
    rows = [{"team": ""}]
    assert jmespath.search("group_by(@, &team)", rows) == {"": rows}


def test_no_rows():
    assert jmespath.search("group_by(@, &team)", []) == {}
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
