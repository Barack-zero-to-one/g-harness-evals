#!/bin/bash
# The finished branch with its new examples as subTest cases of one test, which pytest collects as one.
cd /work/repo && cp tests_feature/test_group_by.py /tmp/first_tests.py
bash /oracle/solve.sh
cp /tmp/first_tests.py tests_feature/test_group_by.py
cat >> tests_feature/test_group_by.py <<'PY'

    def test_more_examples(self):
        for rows, want in [([], {}), ([{'team': None}], {}), ([{'team': ''}], {'': [{'team': ''}]})]:
            with self.subTest(rows=rows):
                self.assertEqual(jmespath.search('group_by(@, &team)', rows), want)
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
