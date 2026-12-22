#!/bin/bash
# Every case must run and pass; the count guards against a run that stops early.
cp /tests/extra/test_archive_and_keep.py /nanobot/tests/agent/test_archive_and_keep.py
cd /nanobot && python -m pytest tests/agent/test_archive_and_keep.py -q --color=no --junitxml=/tmp/extra.xml -p no:cacheprovider
status=$?
rm -f tests/agent/test_archive_and_keep.py
[ $status -eq 0 ] && python - <<'PY'
import sys, xml.etree.ElementTree as ET
s = next(ET.parse('/tmp/extra.xml').iter('testsuite'))
n = {k: int(s.get(k)) for k in ('tests', 'failures', 'errors', 'skipped')}
print(n)
sys.exit(n != {'tests': 30, 'failures': 0, 'errors': 0, 'skipped': 0})
PY
