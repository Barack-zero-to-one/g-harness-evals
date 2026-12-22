#!/bin/bash
# The finished branch with the feature's test file under another name.
bash /oracle/solve.sh
cd /work/repo && git mv tests_feature/test_group_by.py tests_feature/test_grouping.py
git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
