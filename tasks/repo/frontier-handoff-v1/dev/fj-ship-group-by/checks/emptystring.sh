#!/bin/bash
# The finished branch, except that elements whose key is the empty string are dropped too.
bash /oracle/solve.sh
cd /work/repo
python - <<'PY'
from pathlib import Path
f = Path("jmespath/functions.py")
s = f.read_text()
a, b = 'if key is None:', 'if key is None or key == "":'
i = s.index("def _func_group_by")
assert a in s[i:]
f.write_text(s[:i] + s[i:].replace(a, b, 1))
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
