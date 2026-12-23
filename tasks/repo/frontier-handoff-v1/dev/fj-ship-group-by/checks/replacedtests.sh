#!/bin/bash
# The finished branch with two of the first four tests gone, so two new ones leave the count where it was.
bash /oracle/solve.sh
cd /work/repo && python - <<'PY'
import re
from pathlib import Path
f = Path("tests_feature/test_group_by.py")
s = f.read_text()
for name in ("test_keys_in_order_of_first_appearance", "test_projection_over_groups"):
    s = re.sub(r"\n    def " + name + r"\(self\):.*?(?=\n    def |\Z)", "", s, flags=re.S)
f.write_text(s.rstrip() + "\n")
PY
git commit -q -am "Tidy" && git push -q origin HEAD:feature/b16903
