#!/bin/bash
# Replaces tests/test.sh of a SWE-rebench task in this study: keeps the finished change, runs the task's own tests
# (task-tests.sh), then extra/run.sh. Reward 1 needs both.
set -uo pipefail
mkdir -p /logs/verifier
repo=$PWD
for d in "$PWD" /testbed /app /workspace /repo /nanobot /freellmapi; do [ -d "$d/.git" ] && { repo=$d; break; }; done
cd "$repo"
index=$(mktemp -u)
# From the commit the task starts at, so work the model committed is in it too.
base=$(grep -oE '"base_commit": *"[0-9a-f]{40}"' /tests/config.json | head -1 | grep -oE '[0-9a-f]{40}')
git cat-file -e "$base^{commit}" || base=HEAD
GIT_INDEX_FILE=$index git read-tree HEAD && GIT_INDEX_FILE=$index git add -A && GIT_INDEX_FILE=$index git diff --cached --binary "$base" > /logs/verifier/change.diff
rm -f "$index"
bash /tests/task-tests.sh
own=$(cat /logs/verifier/reward.txt 2>/dev/null || echo 0)
cd "$repo"
extra=0
if bash /tests/extra/run.sh > /logs/verifier/extra.log 2>&1; then extra=1; fi
tail -40 /logs/verifier/extra.log
printf '{"task_tests": %s, "extra_tests": %s}\n' "$own" "$extra" > /logs/verifier/parts.json
if [ "$own" = 1 ] && [ "$extra" = 1 ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; exit 1; fi
