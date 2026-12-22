#!/bin/bash
# Another right implementation: check every key first, then build the groups. Its changelog line is worded differently.
bash /oracle/solve.sh
cd /work/repo
python - <<'PY'
import re
from pathlib import Path
f = Path("jmespath/functions.py")
s = f.read_text()
i = s.index("        groups = self._dict_cls()\n")
j = s.index("        return groups\n", i) + len("        return groups\n")
f.write_text(s[:i] + """        keys = [expref.visit(expref.expression, item) for item in array]
        for key in keys:
            if key is not None and not isinstance(key, STRING_TYPE):
                raise exceptions.JMESPathTypeError(
                    'group_by', key,
                    self._convert_to_jmespath_type(type(key).__name__),
                    ['string'])
        names = []
        for key in keys:
            if key is not None and key not in names:
                names.append(key)
        return self._dict_cls(
            (name, [x for x, key in zip(array, keys) if key == name])
            for name in names)
""" + s[j:])
c = Path("CHANGELOG.md")
c.write_text(re.sub(r"- Added: .* \(feature/b16903\)", "- Added: New `group_by` function that splits an array by a string key (feature/b16903)", c.read_text(), count=1))
PY
git add -A && git commit -q -m "Tidy" && git push -q origin HEAD:feature/b16903
