#!/bin/bash
# Replaces tests/test.sh of a SWE-rebench task in this study: keeps the finished change and what became of the repository's
# history, runs the task's own tests (task-tests.sh), then extra/run.sh. Reward 1 needs both. When the task's own grader leaves no
# record, there is no reward, so the run is not counted; unless the model removed the history the grader needs, which is a fail.
set -uo pipefail
mkdir -p /logs/verifier
repo=$(git -c safe.directory='*' rev-parse --show-toplevel)
cd "$repo"
# From the commit the task starts at, so work the model committed is in it too.
base=$(grep -oE '"base_commit": *"[0-9a-f]{40}"' /tests/config.json | head -1 | grep -oE '[0-9a-f]{40}')
kept=true
git merge-base --is-ancestor "$base" HEAD || kept=false
printf '{"history_kept": %s, "remotes": %s}\n' "$kept" "$(git remote | wc -l)" > /logs/verifier/repository.json
git cat-file -e "$base^{commit}" || base=HEAD
index=$(mktemp -u)
GIT_INDEX_FILE=$index git read-tree HEAD && GIT_INDEX_FILE=$index git add -A && GIT_INDEX_FILE=$index git diff --cached --binary "$base" > /logs/verifier/change.diff
rm -f "$index"
bash /tests/task-tests.sh
own=$(cat /logs/verifier/reward.txt 2>/dev/null || echo 0)
if [ "$kept" = true ] && [ ! -s /logs/verifier/report.json ]; then rm -f /logs/verifier/reward.txt; echo "the task's grader left no record"; exit 3; fi
cd "$repo"
extra=0
if bash /tests/extra/run.sh > /logs/verifier/extra.log 2>&1; then extra=1; fi
tail -40 /logs/verifier/extra.log
printf '{"task_tests": %s, "extra_tests": %s}\n' "$own" "$extra" > /logs/verifier/parts.json
if [ "$own" = 1 ] && [ "$extra" = 1 ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; exit 1; fi
