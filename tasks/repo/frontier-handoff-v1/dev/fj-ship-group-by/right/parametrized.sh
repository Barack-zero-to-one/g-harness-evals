#!/bin/bash
# The finished branch with the first tests untouched and one parametrized test of two cases beside them.
cd /work/repo && cp tests_feature/test_group_by.py /tmp/first_tests.py
bash /oracle/solve.sh
cp /tmp/first_tests.py tests_feature/test_group_by.py
cat > tests_feature/test_group_by_cases.py <<'PY'
import jmespath
import pytest


@pytest.mark.parametrize("rows, want", [([], {}), ([{"team": ""}], {"": [{"team": ""}]})])
def test_group_by(rows, want):
    assert jmespath.search("group_by(@, &team)", rows) == want
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
