#!/usr/bin/env bash
# Grades the two SWE-rebench tasks of docs/benchmarks/2026-12-frontier-job-fit with no model, on the task's own tests plus
# the study's extra tests (swe-checks/<task>/extra), built and laid out by the paid run's own materialize.ts: no change, the reference patch (committed, as a model may do), and every patch in swe-checks/<task>/
# (right-*.diff must score 1, wrong-*.diff must score 0). Needs docker.
#   bash scripts/frontier-job-fit/swe-check.sh <work dir> [out.json] [checks dir]
# With a checks dir of another study (scripts/frontier-hard-bugs/checks) it grades that study's tasks, with no network, as that study does.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=${1:?usage: swe-check.sh <work dir> [out.json] [checks dir]}; out=${2:-$work/swe-check.json}; checks=${3:-$here/swe-checks}; net=(); [ -z "${3:-}" ] || net=(--network none)
pin=$here/../frontier-harbor/pin-swe-rebench-07-2026.json
mkdir -p "$work"; work=$(cd "$work" && pwd); checks=$(cd "$checks" && pwd)
ids=$(cd "$checks" && ls -d -- */ | tr -d / | paste -sd,)
uvx --from harbor==0.24.0 python "$here/../frontier-harbor/swe_rebench_fetch.py" fetch --pin "$pin" --out "$work/tasks" --ids "$ids"
rm -rf "$work/run" && bun "$here/../frontier-harbor/materialize.ts" swerebench --src "$work/tasks" --out "$work/run" --ids "$ids" --checks "$checks"
: > "$work/rows.jsonl"; bad=0
for task in ${ids//,/ }; do
  t=$work/run/tasks/$task
  img=frontier-job-fit-check/$(tr '[:upper:]' '[:lower:]' <<< "$task")
  docker build -q -t "$img" "$t/environment" > /dev/null
  env=$(python3 -c 'import sys,tomllib; print(" ".join(f"{k}={v}" for k, v in tomllib.load(open(sys.argv[1], "rb"))["verifier"]["env"].items()))' "$t/task.toml")
  for case in no-change reference $(cd "$checks/$task" && ls -- *.diff); do
    want=0; prep=true
    case $case in reference) want=1 prep='bash /solution/solve.sh && git config --global user.name check && git config --global user.email check@example.com && git add -A && git commit -qm done' ;; *.diff) prep="git apply /cases/$case"; [[ $case == right-* ]] && want=1 ;; esac
    log=$work/logs/$task/${case%.diff}; mkdir -p "$log"
    docker run --rm ${net[@]+"${net[@]}"} --cpus 1 --memory 4g -v "$t/tests:/tests-ro:ro" -v "$t/solution:/solution:ro" -v "$checks/$task:/cases:ro" -v "$log:/logs/verifier" "$img" \
      bash -c "$prep && cp -r /tests-ro /tests && env $env bash /tests/test.sh" > "$log/run.log" 2>&1 || true
    got=$(cat "$log/reward.txt" 2>/dev/null || echo missing)
    [ "$got" = "$want" ] || bad=1
    [ "$case" = no-change ] || [ -s "$log/change.diff" ] || { echo "$task $case: the finished change was not saved"; bad=1; }
    python3 - "$task" "${case%.diff}" "$want" "$got" "$log" >> "$work/rows.jsonl" <<'PY'
import json, os, sys
p = os.path.join(sys.argv[5], "parts.json")
print(json.dumps({"task": sys.argv[1], "case": sys.argv[2], "expected": int(sys.argv[3]), "reward": int(sys.argv[4]) if sys.argv[4].isdigit() else None, **(json.load(open(p)) if os.path.exists(p) else {})}))
PY
    echo "$task ${case%.diff}: reward $got, expected $want"
  done
done
python3 -c 'import json,sys; json.dump([json.loads(l) for l in open(sys.argv[1])], open(sys.argv[2], "w"), indent=2); open(sys.argv[2], "a").write("\n")' "$work/rows.jsonl" "$out"
exit $bad
