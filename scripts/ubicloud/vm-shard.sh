#!/usr/bin/env bash
# The VM side of the Ubicloud shard lane (docs/ubicloud.md). scripts/ubicloud/run-shard.sh uploads this file to the VM
# and starts it detached, so a dropped SSH session or a sleeping Capy machine does not stop the shard. It pins the synced
# checkout at the commit, installs dependencies, runs the one-trial smoke under a scratch preregistration and ledger the
# way the Capy shards did (one dev task, one repetition, its own lease, never counted), then the repository's own
# scripts/run-shard.sh for the shard under its lease with --skip-build, and writes ~/shard/exit with the exit code.
#
#   vm-shard.sh --commit <sha> --prereg <path on the VM> --name <shard> --cells a,b --lease-usd <n>
#               [--smoke-lease-usd <n>] [--smoke-concurrency <k>] [--smoke-headroom-usd <n>] [--smoke-task <task id>] [--smoke-first-cell] [--no-smoke] [--resume] [--amendment <sha>]
#               [--embedded] [--gbrain-image <tag>] [--sealed-root <path on the VM> --opening-receipt <path on the VM>]
#               [--workload harness|gstack-laneb|qm-driver|frontier-harbor] [--install-check] [-- <extra run-shard.sh arguments>]
#
# --workload frontier-harbor (scripts/frontier-harbor/README.md): Terminal-Bench 2.1 is cloned at pin.json's commit into
# ~/terminal-bench-2-1 (the install check uses it whatever the run's source). When the preregistration's task_list names
# a second task source's pin (schema frontier-harbor-source/1, today pin-swe-rebench-07-2026.json), vm-run.sh gets
# --tasks-src ~/<source name> in place of --tb21 and fetches that source's pinned tasks there. With --install-check the lane is the keyless install check and nothing else:
# scripts/frontier-harbor/install-check.sh ~/shard/results --prereg <the manifest's preregistration> with every key unset
# (fake upstream, no spend; install-check-prereg.json, or a file whose every cell is one of its cells), its output in
# ~/shard/results/run.stdout.log and its exit code the shard's. Otherwise the smoke is that same keyless install check
# into ~/shard/smoke (--no-smoke skips it; retried only after an AgentSetupTimeoutError; exit 4 when it fails), then the web-tools check on the smoke's captured
# requests (scripts/frontier-harbor/web-tools-check.ts; exit 4 when a cell offers a web tool or has no captured tool list,
# so a counted shard needs the smoke), then scripts/frontier-harbor/vm-run.sh for the shard
# under its lease with --out ~/shard/results and the arguments after -- passed through (--stage <name>, --done <file>),
# its output in ~/shard/results/run.stdout.log. A shard that installs gstack (a gstack_delivery preregistration with an
# installed or skill cell) and no --gstack-bundle among those arguments gets --gstack-bundle ~/shard/gstack-bundle/<tgz>,
# the tarball run-shard.sh --gstack-bundle uploaded (exit 2 when there is none). The bundle is built on the controller,
# not here: its content digest depends on the build host (internal-task found a stock VM's git and missing C compiler change it).
# Sealed flags are refused.
#
# --workload qm-driver: the smoke is harnesses/qm/gstack/s1e-probe.ts --dry-run without any key (the S1 fakes behind the
# proxy in capture mode, no spend; it builds the rig images, so the counted run gets --skip-build), its output and results
# under ~/shard/smoke/results. The counted run creates ~/shard/results/ledger.sqlite with the shard's lease as its program
# cap when it is missing (a --resume brings the earlier one back), then runs s1e-probe.ts with --ledger, --lease-usd, --out
# ~/shard/results, --work ~/shard/work and the arguments after -- as given; its output goes to ~/shard/results/run.stdout.log.
# The driver enforces the stage caps (--stage, --shards). Sealed flags are refused. A main shard (--stage main --run-id
# qm-s1-edition-2026-11-main) or forced shard (--stage forced --run-id qm-s1-edition-2026-11-forced) is then graded by
# harnesses/qm/gstack/judge-shard.ts on the same lease (internal-task Amendment 3), output in ~/shard/results/judge.stdout.log.
#
# --workload gstack-laneb (docs/gstack-laneb.md): the smoke is the bridge's keyless smoke
# (scripts/gstack-laneb/smoke.sh against the pinned fake upstream, no spend; it installs Harbor at its pin) and the shard
# runs scripts/gstack-laneb/vm-run.sh with the Lane B checkout and arms run-shard.sh uploaded to ~/laneb and the shard's
# lease. Sealed flags are refused for this workload (run-shard.sh refuses them first). The smoke's results go to ~/shard/smoke/results and the shard's to ~/shard/results.
#
# --sealed-root and --opening-receipt (docs/sealed-custody.md) name the custodian's sealed root and receipt that
# scripts/ubicloud/run-shard.sh uploaded to ~/sealed, outside the checkout; both go to the counted scripts/run-shard.sh call
# only. The smoke's dev-only preregistration has no sealed cell, so it runs as a public run: without the sealed flags and
# with the public image harness-eval/gbrain:dev (the runner refuses a sealed image for a run with no sealed root,
# HE-SEALED-005). The counted run then builds the receipt-bound image harness-eval/gbrain:sealed-<run_id> from its own copy
# of the root (no --skip-build; the harness images it rebuilds are cached from the smoke's build).
#
# --smoke-lease-usd defaults to what smoke-lease.ts derives from the proxy's per-call reservation for the shard's cells (the
# output cap at the model's list price plus an input allowance, doubled, at least $1): a lease below one reservation refuses
# the smoke's first call. Pass a figure to override it.
#
# A shard whose run-shard.sh arguments (after --) carry --task-half 2, stage 2 of a run planned in two (scripts/run-shard.sh),
# skips the harness smoke and logs it: the smoke's one task always falls in half 1, so half 2 would select no task.
# fanout.sh launches stage 2 with --no-smoke anyway. A --task-half 1 shard's smoke runs as before.
#
# --smoke-first-cell smokes only the first harness cell in --cells order (one trial) instead of every harness cell of the
# shard (one trial each, the default). Use it when every cell of a shard shares the harness, the arm and the smoke task,
# so the other smoke trials would prove the same images, adapter and proxy wiring again.
#
# Phase timestamps go to ~/shard/phases.json (epoch seconds), the smoke's results to ~/shard/smoke/results and the shard's
# to ~/shard/results. The model keys are in this process's environment only (read from ~/.ubirun-env by the launcher,
# which deletes the file before this script starts); nothing here prints them, and run-shard.sh hands them only to the
# metering proxy (CURSOR_API_KEY, the one exception, to the runner's run step and the Cursor containers).
# Exit codes: run-shard.sh's for the shard; 3 for a checkout or install failure; 4 when the smoke did not
# end with every trial completed.
set -uo pipefail
export PATH="$HOME/.bun/bin:$PATH"
# run-shard.sh uploads scripts/ubicloud/provider-keys.sh beside this script, so the key names come with it, not from the pinned checkout.
. "$(cd "$(dirname "$0")" && pwd)/provider-keys.sh" || { echo "vm-shard: cannot read provider-keys.sh beside $0" >&2; mkdir -p ~/shard; echo 3 > ~/shard/exit; exit 3; }
cd "$HOME/work"/*/ 2>/dev/null || { echo "vm-shard: no checkout under ~/work" >&2; mkdir -p ~/shard; echo 3 > ~/shard/exit; exit 3; }
# Group membership from bootstrap.sh's usermod is not in this SSH session yet; re-enter with the docker group (as checks.sh does).
if [ -z "${HE_SHARD_IN_DOCKER_GROUP:-}" ] && getent group docker >/dev/null && ! id -nG | grep -qw docker && id -nG "$USER" | grep -qw docker; then
  export HE_SHARD_IN_DOCKER_GROUP=1
  exec sg docker -c "bash $(printf %q "$0") $(printf '%q ' "$@")"
fi

commit="" prereg="" name="" cells="" lease="" smoke_lease="" smoke_concurrency="" smoke_headroom="" smoke_task="" smoke=1 smoke_first=0 resume=0 amendment="" workload=harness install_check=0
extra=() image=() sealed=()
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit="$2"; shift 2 ;;
    --prereg) prereg="$2"; shift 2 ;;
    --name) name="$2"; shift 2 ;;
    --cells) cells="$2"; shift 2 ;;
    --lease-usd) lease="$2"; shift 2 ;;
    --smoke-lease-usd) smoke_lease="$2"; shift 2 ;;
    --smoke-concurrency) smoke_concurrency="$2"; shift 2 ;;
    --smoke-headroom-usd) smoke_headroom="$2"; shift 2 ;;
    --smoke-task) smoke_task="$2"; shift 2 ;;
    --smoke-first-cell) smoke_first=1; shift ;;
    --no-smoke) smoke=0; shift ;;
    --resume) resume=1; shift ;;
    --amendment) amendment="$2"; shift 2 ;;
    --embedded) extra+=(--embedded); shift ;;
    --gbrain-image) image=(--gbrain-image "$2"); shift 2 ;;
    --sealed-root) sealed+=(--sealed-root "$2"); shift 2 ;;
    --opening-receipt) sealed+=(--opening-receipt "$2"); shift 2 ;;
    --workload) workload="$2"; shift 2 ;;
    --install-check) install_check=1; shift ;;
    --) shift; extra+=("$@"); break ;;
    *) echo "vm-shard: unknown argument $1" >&2; exit 2 ;;
  esac
done
[ -n "$commit" ] && [ -n "$prereg" ] && [ -n "$name" ] && [ -n "$cells" ] && [ -n "$lease" ] || { echo "vm-shard: --commit, --prereg, --name, --cells and --lease-usd are required" >&2; exit 2; }
[ "$install_check" -eq 0 ] || [ "$workload" = frontier-harbor ] || { echo "vm-shard: --install-check applies only to --workload frontier-harbor" >&2; exit 2; }
# CURSOR_API_KEY (a Cursor shard) stays a shell variable here, out of the exported environment, so the checkout, the
# install and every other step run without it; only scripts/run-shard.sh and, for --workload frontier-harbor,
# scripts/frontier-harbor/vm-run.sh get it, through with_cursor_key.
export -n CURSOR_API_KEY 2>/dev/null || true
with_cursor_key() { if [ -n "${CURSOR_API_KEY:+x}" ]; then CURSOR_API_KEY=$CURSOR_API_KEY "$@"; else "$@"; fi; }

shard=$HOME/shard
mkdir -p "$shard"
phases="$shard/phases.json"
echo '{}' > "$phases"
phase() { python3 - "$phases" "$1" <<'PY'
import json, sys, time
p = sys.argv[1]; d = json.load(open(p)); d[sys.argv[2]] = int(time.time()); json.dump(d, open(p, 'w'))
PY
}
log() { printf '%s vm-shard[%s]: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$name" "$*"; }
finish() { echo "$1" > "$shard/exit"; exit "$1"; }

phase checkout_start
log "pinning $(pwd) at $commit"
git checkout -q --detach "$commit" || { log "git checkout --detach $commit failed"; finish 3; }
[ "$(git rev-parse HEAD)" = "$commit" ] || { log "HEAD is $(git rev-parse HEAD), not $commit"; finish 3; }
if [ -n "$(git status --porcelain)" ]; then log "the checkout is not clean at $commit; a shard runs the preregistration commit exactly"; git status --short; finish 3; fi
bun install --frozen-lockfile > "$shard/bun-install.log" 2>&1 || { tail -20 "$shard/bun-install.log"; log "bun install --frozen-lockfile failed"; finish 3; }
log "bun $(bun --version), node $(node --version), docker $(docker version --format '{{.Server.Version}}' 2>/dev/null || echo none), $(nproc) cpus"
phase checkout_end

if [ "$workload" = gstack-laneb ]; then
  if [ "$smoke" -eq 1 ]; then
    phase smoke_start
    log "smoke: scripts/gstack-laneb/smoke.sh (keyless, fake upstream)"
    env "${keyless_unset[@]}" bash scripts/gstack-laneb/smoke.sh --laneb-root "$HOME/laneb" --out "$shard/smoke"
    rc=$?
    phase smoke_end
    [ "$rc" -eq 0 ] || { log "smoke failed (exit $rc); the counted run does not start"; finish 4; }
  fi
  [ ${#sealed[@]} -eq 0 ] || { log "held-out (sealed) Lane B runs are not supported yet (docs/gstack-laneb.md, Known limits)"; finish 2; }
  phase run_start
  log "run: scripts/gstack-laneb/vm-run.sh --name $name --cells $cells --lease-usd $lease"
  # The controller's SIGTERM reaches the whole process group; vm-run.sh traps it, drains its meter and writes its records.
  # This script keeps waiting for it instead of dying, so ~/shard/exit appears only once the records exist.
  trap 'log "signal received; waiting for vm-run.sh to write its records"' TERM HUP
  HE_LANEB_HARBOR_READY=$smoke bash scripts/gstack-laneb/vm-run.sh --prereg "$prereg" --name "$name" --cells "$cells" --lease-usd "$lease" --out "$shard/results" --laneb-root "$HOME/laneb" &
  child=$!
  while :; do wait "$child"; rc=$?; kill -0 "$child" 2>/dev/null || break; done
  trap - TERM HUP
  phase run_end
  log "vm-run.sh exited $rc"
  finish "$rc"
fi

if [ "$workload" = frontier-harbor ]; then
  [ ${#sealed[@]} -eq 0 ] || { log "frontier-harbor takes no sealed flags"; finish 2; }
  planned=$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); print(",".join(next((s["cells"] for s in p["shards"] if s["name"] == sys.argv[2]), [])))' "$prereg" "$name")
  [ "$planned" = "$cells" ] || { log "shard $name of $prereg has cells '$planned', not the manifest's '$cells'"; finish 2; }
  # A shard of QM cells takes QM's own keyless check (scripts/frontier-harbor/qm-install-check.sh, on its cells file
  # install-check-qm-prereg.json, report install-check-qm.json) as its install check and its smoke: install-check.sh runs
  # no QM cell, so the web-tools check and run-shard.sh's zero-data-retention gate would find no QM slot in its captures.
  # QM's check runs its own cells, so a shard mixes no QM cell with another harness's.
  read -r n_qm n_cells <<< "$(python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); want=set(sys.argv[2].split(",")); h=[c["harness"] for c in p["cells"] if c["id"] in want]; print(sum(x == "qm" for x in h), len(h))' "$prereg" "$cells")"
  check=scripts/frontier-harbor/install-check.sh check_report=install-check.json
  if [ "$n_qm" -gt 0 ]; then
    [ "$n_qm" -eq "$n_cells" ] || { log "shard $name mixes $n_qm QM cells with other harnesses' cells; QM's install check and smoke are qm-install-check.sh, so QM cells need a shard of their own"; finish 2; }
    check=scripts/frontier-harbor/qm-install-check.sh check_report=install-check-qm.json
  fi
  read -r tb_repo tb_commit <<< "$(python3 -c 'import json,sys; t=json.load(open(sys.argv[1]))["terminal_bench"]; print(t["repo"], t["commit"])' scripts/frontier-harbor/pin.json)"
  tb21=$HOME/terminal-bench-2-1
  if [ "$(git -C "$tb21" rev-parse HEAD 2>/dev/null)" != "$tb_commit" ]; then
    rm -rf "$tb21"
    git clone --quiet --filter=blob:none "$tb_repo" "$tb21" > "$shard/tb21-clone.log" 2>&1 && git -C "$tb21" checkout --quiet "$tb_commit" || { log "cloning terminal-bench-2-1 at $tb_commit failed"; finish 3; }
  fi
  log "terminal-bench-2-1 at $(git -C "$tb21" rev-parse HEAD)"
  keyless=(env "${keyless_unset[@]}")
  if [ "$install_check" -eq 1 ]; then
    mkdir -p "$shard/results"
    phase run_start
    if [ "$n_qm" -gt 0 ]; then
      log "install check: $check (keyless, fake upstream, on its own cells file install-check-qm-prereg.json)"
      "${keyless[@]}" bash scripts/frontier-harbor/qm-install-check.sh "$shard/results" > "$shard/results/run.stdout.log" 2>&1
    else
      log "install check: scripts/frontier-harbor/install-check.sh (keyless, fake upstream)"
      "${keyless[@]}" bash scripts/frontier-harbor/install-check.sh "$shard/results" --prereg "$prereg" ${extra[@]+"${extra[@]}"} > "$shard/results/run.stdout.log" 2>&1
    fi
    rc=$?
    phase run_end
    tail -3 "$shard/results/run.stdout.log"
    log "$(basename "$check") exited $rc"
    finish "$rc"
  fi
  if [ "$smoke" -eq 1 ]; then
    mkdir -p "$shard/smoke/results"
    phase smoke_start
    if [ "$n_qm" -gt 0 ]; then log "smoke: $check (keyless, fake upstream)"; else log "smoke: scripts/frontier-harbor/install-check.sh (keyless, fake upstream)"; fi
    # A harness install that stalls in its download ends in Harbor's AgentSetupTimeoutError (hermes-opus-none at 1200 s,
    # 2026-11-15), and since #461 one missing none-arm request fails the whole gstack check. Only that failure is retried,
    # with the qm-driver smoke's tries and backoff (HE_SMOKE_TRIES, HE_RETRY_BASE_S doubling up to 120 s), from an empty
    # results directory, keeping each try's logs and report ($check_report) as ~/shard/smoke/try<n>.*; the installed runtime/
    # trees are not read. A try whose report also fails egress, canary or zdr, or whose gstack check reports
    # its own fake-key canary or packet-capture failure, is never retried. A zdr no_capture on a cell whose own trial ended
    # in AgentSetupTimeoutError does not stop it (that cell sent nothing to check). A results directory that cannot be
    # cleared ends the retries, so the shard stops on that try's report.
    smoke_args=()
    smoke_prereg="$shard/smoke/smoke-prereg.json"
    smoke_ov_rc=0
    python3 - "$smoke_prereg" "$prereg" "$cells" "$n_qm" <<'PY' || smoke_ov_rc=$?
import json, os, sys
out_path, prereg_path, cells_csv, n_qm = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4] or "0")
p = json.load(open(prereg_path))
hv = p.get("harness_versions") or {}
if not hv:
    sys.exit(10)
wanted_ids = set(cells_csv.split(","))
shard_cells = [c for c in p.get("cells") or [] if c.get("id") in wanted_ids]
pin_path = "scripts/frontier-harbor/pin.json"
pin = json.load(open(pin_path)) if os.path.exists(pin_path) else {"harnesses": {}}
overrides = {}
for h in sorted({c.get("harness") for c in shard_cells}):
    if h in hv:
        default_v = (pin.get("harnesses") or {}).get(h, {}).get("version")
        if hv[h] != default_v:
            overrides[h] = hv[h]
if not overrides:
    sys.exit(10)
base_file = "scripts/frontier-harbor/install-check-qm-prereg.json" if n_qm > 0 else "scripts/frontier-harbor/install-check-prereg.json"
if not os.path.exists(base_file):
    sys.exit(10)
base = json.load(open(base_file))
if n_qm == 0:
    shard_pairs = {(c.get("harness"), (c.get("model") or "").split(":")[0]) for c in shard_cells}
    filtered = [c for c in base["cells"] if (c.get("harness"), (c.get("model") or "").split(":")[0]) in shard_pairs]
    if filtered and not any((c.get("model") or "").startswith("openai:") and c.get("harness") != "mini-swe-agent" for c in filtered):
        oai = next((c for c in base["cells"] if c.get("harness") in overrides and (c.get("model") or "").startswith("openai:")), None) or next((c for c in base["cells"] if (c.get("model") or "").startswith("openai:") and c.get("harness") != "mini-swe-agent"), None)
        if oai and oai not in filtered:
            filtered.append(oai)
    if filtered:
        base["cells"] = filtered
        base["shards"][0]["cells"] = [c["id"] for c in filtered]
base["harness_versions"] = overrides
json.dump(base, open(out_path, "w"), indent=2)
sys.exit(0)
PY
    if [ "$smoke_ov_rc" -eq 0 ]; then
      smoke_args=(--prereg "$smoke_prereg")
      log "smoke: applying shard harness_versions override via $smoke_prereg"
    elif [ "$smoke_ov_rc" -ne 10 ]; then
      log "smoke: failed to derive harness_versions smoke plan (exit $smoke_ov_rc)"
      finish 2
    fi
    smoke_tries=${HE_SMOKE_TRIES:-4} wait_s=${HE_RETRY_BASE_S:-30}
    for ((try = 1; ; try++)); do
      if [ "$n_qm" -gt 0 ]; then
        "${keyless[@]}" bash scripts/frontier-harbor/qm-install-check.sh "$shard/smoke/results" ${smoke_args[@]+"${smoke_args[@]}"} > "$shard/smoke/results/run.stdout.log" 2>&1
      else
        "${keyless[@]}" bash scripts/frontier-harbor/install-check.sh "$shard/smoke/results" ${smoke_args[@]+"${smoke_args[@]}"} > "$shard/smoke/results/run.stdout.log" 2>&1
      fi
      rc=$?
      [ "$rc" -ne 0 ] && [ "$try" -lt "$smoke_tries" ] && grep -rqs --exclude-dir=runtime --include='*.log' --include=result.json AgentSetupTimeoutError "$shard/smoke/results" &&
        python3 - "$shard/smoke/results/$check_report" <<'PY' || break
import json, os, re, sys
report = json.load(open(sys.argv[1])) if os.path.exists(sys.argv[1]) else {}
cells = (report.get("agents") or {}).get("cells") or {}
def stops(reason):
    m = re.match(r"zdr: cell (\S+) no_capture: ", reason)
    if m:
        return (cells.get(m.group(1)) or {}).get("exception") != "AgentSetupTimeoutError"
    return re.match(r"(egress|canary|zdr): |gstack: agents: (the|no) fake-key canary |gstack: skill start \([^)]*\): (no packet capture|the tcpdump sidecar|\d+ packet)", reason) is not None
sys.exit(1 if any(stops(r) for r in report.get("reasons") or []) else 0)
PY
      cp "$shard/smoke/results/run.stdout.log" "$shard/smoke/try$try.run.stdout.log"
      for f in install-check.log "$check_report"; do [ ! -f "$shard/smoke/results/$f" ] || cp "$shard/smoke/results/$f" "$shard/smoke/try$try.$f"; done
      log "smoke try $try of $smoke_tries: an agent setup timed out (AgentSetupTimeoutError); next try in ${wait_s}s"
      rm -rf "$shard/smoke/results" && mkdir -p "$shard/smoke/results" || { log "smoke: could not clear smoke/results after try $try; no more tries"; break; }
      sleep "$wait_s"; wait_s=$(( wait_s * 2 > 120 ? 120 : wait_s * 2 ))
    done
    phase smoke_end
    [ "$rc" -eq 0 ] || { tail -5 "$shard/smoke/results/run.stdout.log"; log "smoke failed (exit $rc); the counted run does not start"; finish 4; }
  fi
  # The web-tools check (Captain ruling 2026-11-09): the tools each harness offered the model in the smoke's captured
  # requests, for every cell of the shard; a web search or web fetch tool, or a cell with no captured tool list (no
  # smoke), fails the shard before any counted trial. The list per cell goes to ~/shard/smoke/results/web-tools.json.
  mkdir -p "$shard/smoke/results"
  env -i "PATH=$PATH" "HOME=$HOME" "TZ=UTC" bun scripts/frontier-harbor/web-tools-check.ts --smoke "$shard/smoke/results" --prereg "$prereg" --name "$name" > "$shard/smoke/web-tools.log" 2>&1; web_tools_ok=$?
  while IFS= read -r l; do log "$l"; done < "$shard/smoke/web-tools.log"
  [ "$web_tools_ok" -eq 0 ] || { log "web-tools check failed (exit $web_tools_ok); the counted run does not start"; finish 4; }
  if [[ " ${extra[*]-} " != *" --gstack-bundle "* ]] && python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); arm={c["id"]: c.get("arm", "none") for c in p["cells"]}; sys.exit(0 if "gstack_delivery" in p and any(arm.get(c, "none") != "none" for c in sys.argv[2].split(",")) else 1)' "$prereg" "$cells"; then
    bundle=$(ls "$shard"/gstack-bundle/*.tgz 2>/dev/null | head -1)
    [ -n "$bundle" ] || { log "shard $name installs gstack and no bundle was uploaded: pass run-shard.sh --gstack-bundle <the tgz gstack-bundle.sh built>"; finish 2; }
    log "gstack bundle: $bundle (sha256 $(sha256sum "$bundle" | cut -d' ' -f1); vm-run.sh checks its content digest)"
    extra+=(--gstack-bundle "$bundle")
  fi
  phase run_start
  log "run: scripts/frontier-harbor/vm-run.sh --prereg $prereg --name $name --lease-usd $lease ${extra[*]-}"
  # The controller's SIGTERM reaches the whole process group; vm-run.sh traps it, drains its meter and writes its records.
  trap 'log "signal received; waiting for vm-run.sh to write its records"' TERM HUP
  mkdir -p "$shard/results"
  task_source=$(python3 -c 'import json,sys; f=json.load(open(sys.argv[1]))["task_list"]["file"]; d=json.load(open(f)); print(d["source"]["name"] if d.get("schema") == "frontier-harbor-source/1" else "")' "$prereg" 2>/dev/null || true)
  tasks_arg=(--tb21 "$tb21")
  [ -z "$task_source" ] || tasks_arg=(--tasks-src "$HOME/$task_source")
  log "task source: ${task_source:-terminal-bench-2.1}"
  with_cursor_key bash scripts/frontier-harbor/vm-run.sh --prereg "$prereg" --name "$name" --lease-usd "$lease" --out "$shard/results" "${tasks_arg[@]}" ${extra[@]+"${extra[@]}"} >> "$shard/results/run.stdout.log" 2>&1 &
  child=$!
  while :; do wait "$child"; rc=$?; kill -0 "$child" 2>/dev/null || break; done
  trap - TERM HUP
  phase run_end
  log "vm-run.sh exited $rc"
  finish "$rc"
fi

if [ "$workload" = qm-driver ]; then
  [ ${#sealed[@]} -eq 0 ] || { log "qm-driver takes no sealed flags"; finish 2; }
  mkdir -p "$shard/results"
  # Tasks on the VM: --tasks-bank <bank json> --tasks-seed <seed file> (paths in the checkout) among the shard's arguments
  # generate the task repositories here with edition-fixture.ts, keyless (env -i, no login shell), into ~/shard/tasks. The
  # seed is the seed file's exact bytes. fixtures.json must name the bank's and the seed file's sha256 and every task, and
  # each repository must sit at its recorded head with a clean tree. ~/shard/results/tasks-gen.json records the digests, the
  # pair becomes --tasks ~/shard/tasks/tasks.json, and any failure ends the shard before the smoke and any paid call (exit 4).
  tasks_bank="" tasks_seed="" pass=()
  for ((i = 0; i < ${#extra[@]}; i++)); do
    case ${extra[$i]} in
      --tasks-bank) tasks_bank=${extra[$((i + 1))]:-}; i=$((i + 1)) ;;
      --tasks-seed) tasks_seed=${extra[$((i + 1))]:-}; i=$((i + 1)) ;;
      *) pass+=("${extra[$i]}") ;;
    esac
  done
  if [ -n "$tasks_bank$tasks_seed" ]; then
    [ -f "$tasks_bank" ] && [ -f "$tasks_seed" ] || { log "tasks: --tasks-bank and --tasks-seed must both name files in the checkout"; finish 4; }
    phase tasks_start
    rm -rf "$shard/tasks"
    seed=$(cat "$tasks_seed"; printf x); seed=${seed%x}
    log "tasks: bun harnesses/qm/gstack/edition-fixture.ts --bank $tasks_bank --seed <the bytes of $tasks_seed> --out $shard/tasks (keyless)"
    env -i PATH="$PATH" HOME="$HOME" bun harnesses/qm/gstack/edition-fixture.ts --bank "$tasks_bank" --seed "$seed" --out "$shard/tasks" > "$shard/results/tasks-gen.log" 2>&1 \
      || { tail -5 "$shard/results/tasks-gen.log"; log "tasks: generation failed; no smoke and no counted call"; finish 4; }
    env -i PATH="$PATH" HOME="$HOME" python3 - "$shard/tasks" "$tasks_bank" "$tasks_seed" "$shard/results/tasks-gen.json" <<'PY' \
      || { log "tasks: the check against fixtures.json failed; no smoke and no counted call"; finish 4; }
import hashlib, json, os, subprocess, sys
out, bank, seed, record = sys.argv[1:5]
sha = lambda p: hashlib.sha256(open(p, 'rb').read()).hexdigest()
tasks_file, fixtures_file = os.path.join(out, 'tasks.json'), os.path.join(out, 'fixtures.json')
fx, tasks = json.load(open(fixtures_file)), json.load(open(tasks_file))
bad = []
if fx.get('bank_sha256') != sha(bank): bad.append('fixtures.json bank_sha256 is not the sha256 of ' + bank)
if fx.get('seed_sha256') != sha(seed): bad.append('fixtures.json seed_sha256 is not the sha256 of ' + seed)
if not tasks or sorted(t['id'] for t in tasks) != sorted(fx.get('tasks', {})): bad.append('tasks.json and fixtures.json name different tasks')
git = lambda d, *a: subprocess.run(['git', '-C', d, *a], capture_output=True, text=True)
for t in tasks:
    d, ident = t['repo_dir'], fx.get('tasks', {}).get(t['id'], {})
    if not d.startswith(os.path.join(out, 'repos') + os.sep): bad.append(t['id'] + ': repo_dir outside ' + out); continue
    if git(d, 'rev-parse', 'HEAD').stdout.strip() != ident.get('head') or git(d, 'status', '--porcelain').stdout: bad.append(t['id'] + ': repository is not at its recorded head with a clean tree')
if bad:
    print('tasks: ' + '; '.join(bad)); sys.exit(1)
rec = {'tasks': len(tasks), 'tasks_json_sha256': sha(tasks_file), 'fixtures_json_sha256': sha(fixtures_file), 'bank': bank, 'bank_sha256': fx['bank_sha256'], 'seed': seed, 'seed_sha256': fx['seed_sha256']}
json.dump(rec, open(record, 'w'), indent=2); open(record, 'a').write('\n')
print('tasks: %d tasks, tasks.json sha256 %s, fixtures.json sha256 %s' % (len(tasks), rec['tasks_json_sha256'], rec['fixtures_json_sha256']))
PY
    phase tasks_end
    extra=(${pass[@]+"${pass[@]}"} --tasks "$shard/tasks/tasks.json")
  fi
  build_flag=()
  if [ "$smoke" -eq 1 ]; then
    mkdir -p "$shard/smoke/results"
    phase smoke_start
    log "smoke: bun harnesses/qm/gstack/s1e-probe.ts --dry-run (keyless, fake upstream)"
    # The smoke builds the images, whose npm ci fetches from GitHub. Only a failed image build is retried, with backoff
    # (HE_SMOKE_TRIES tries, waits doubling from HE_RETRY_BASE_S up to 120 s; internal-task, 2026-11-08 GitHub 504s), and each
    # try keeps its log; any other smoke failure ends the shard at once.
    smoke_tries=${HE_SMOKE_TRIES:-4} wait_s=${HE_RETRY_BASE_S:-30}
    for ((try = 1; ; try++)); do
      env "${keyless_unset[@]}" bun harnesses/qm/gstack/s1e-probe.ts --dry-run --work "$shard/smoke/work" --out "$shard/smoke/results" > "$shard/smoke/results/run.stdout.log" 2>&1
      rc=$?
      [ "$rc" -ne 0 ] && [ "$try" -lt "$smoke_tries" ] && grep -q 's1e: image build .* failed' "$shard/smoke/results/run.stdout.log" || break
      cp "$shard/smoke/results/run.stdout.log" "$shard/smoke/results/run.stdout.try$try.log"
      log "smoke try $try of $smoke_tries: an image build failed; next try in ${wait_s}s"
      sleep "$wait_s"; wait_s=$(( wait_s * 2 > 120 ? 120 : wait_s * 2 ))
    done
    phase smoke_end
    [ "$rc" -eq 0 ] || { tail -5 "$shard/smoke/results/run.stdout.log"; log "smoke failed (exit $rc); the counted run does not start"; finish 4; }
    build_flag=(--skip-build)
  fi
  ledger=$shard/results/ledger.sqlite
  if [ ! -f "$ledger" ]; then
    bun runner/ledger/budget-ledger.ts init --budget-ledger "$ledger" --program-cap-usd "$lease" --reason "qm-driver shard $name" || { log "ledger init failed"; finish 2; }
  fi
  # The metering proxy opens its lease only on a lease ledger (BudgetRun.openLease), and the driver needs the file to exist.
  # A ledger with no runs whose program cap is the lease gets the lease_ledger marker, as openLease sets on a fresh file; one
  # already marked (a --resume) is kept; any other ledger that holds runs, or a cap that is not the lease, stops the shard.
  bun -e '
    const { Database } = require("bun:sqlite");
    const [path, lease] = [process.argv[1], Number(process.argv[2])];
    const db = new Database(path);
    const one = (sql, ...a) => db.query(sql).get(...a);
    const marked = one("SELECT value FROM ledger_meta WHERE key = ?", "lease_ledger")?.value === "1";
    const runs = db.query("SELECT run_id, runner FROM runs").all();
    const cap = one("SELECT program_cap_usd FROM caps ORDER BY seq DESC LIMIT 1")?.program_cap_usd;
    if (runs.length && marked) { console.log("ledger: lease ledger with " + runs.length + " run(s); the proxy continues its lease"); process.exit(0); }
    if (runs.length) { console.error("ledger: " + path + " holds " + runs.length + " run(s) (" + runs.map((r) => r.run_id + " by " + r.runner).join(", ") + ") and is not a lease ledger"); process.exit(1); }
    if (!(Math.abs(cap - lease) <= 1e-9)) { console.error("ledger: " + path + " has a program cap of $" + cap + ", not the lease $" + lease); process.exit(1); }
    db.query("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES (?, ?)").run("lease_ledger", "1");
    console.log("ledger: lease ledger at $" + lease + ", no runs yet");
  ' "$ledger" "$lease" || { log "ledger: $ledger is not usable as this shard's lease ledger; no counted call"; finish 2; }
  args=(--ledger "$ledger" --lease-usd "$lease" --out "$shard/results" --work "$shard/work" ${build_flag[@]+"${build_flag[@]}"} ${extra[@]+"${extra[@]}"})
  phase run_start
  log "run: bun harnesses/qm/gstack/s1e-probe.ts ${args[*]}"
  bun harnesses/qm/gstack/s1e-probe.ts "${args[@]}" >> "$shard/results/run.stdout.log" 2>&1
  rc=$?
  phase run_end
  log "s1e-probe.ts exited $rc"
  # internal-task Amendment 3: a main or forced shard of the QM edition eval is graded here, after the driver exits, by both plan
  # judges through the shard's own lease (harnesses/qm/gstack/judge-shard.ts reopens it). Only the main run id with
  # --stage main and the forced run id with --stage forced; the calibration, headroom and pilot runs are never graded here.
  # A judge failure is the shard's exit code when the driver exited 0 (5: the primary, 6: only the secondary).
  judge_run="" judge_stage=""
  for ((i = 0; i < ${#extra[@]}; i++)); do
    case ${extra[$i]} in
      --run-id) judge_run=${extra[$((i + 1))]:-} ;;
      --stage) judge_stage=${extra[$((i + 1))]:-} ;;
    esac
  done
  case "$judge_stage:$judge_run" in
    main:qm-s1-edition-2026-11-main|forced:qm-s1-edition-2026-11-forced)
      phase judge_start
      if [ -f "$shard/tasks/keys.json" ] && [ -f "$shard/tasks/tasks.json" ]; then
        log "judge: bun harnesses/qm/gstack/judge-shard.ts --results $shard/results --run-id $judge_run --lease-usd $lease (both judges, the shard's lease)"
        bun harnesses/qm/gstack/judge-shard.ts --results "$shard/results" --run-id "$judge_run" --lease-usd "$lease" --keys "$shard/tasks/keys.json" --tasks "$shard/tasks/tasks.json" >> "$shard/results/judge.stdout.log" 2>&1
        jrc=$?
        log "judge-shard.ts exited $jrc"
      else
        log "judge: no $shard/tasks/keys.json and tasks.json (the shard needs --tasks-bank and --tasks-seed); the plan trials are ungraded"
        jrc=5
      fi
      phase judge_end
      [ "$rc" -ne 0 ] || rc=$jrc
      ;;
  esac
  finish "$rc"
fi

# The one-trial smoke the Capy shards ran before every counted shard: a copy of the run's preregistration with only this
# shard's harness cells, each on one dev task with one repetition under its own lease and ledger, never counted.
# A sealed lane's smoke runs as a public dev run: no sealed flags and the public image (the runner refuses a sealed image for
# a run with no sealed root, HE-SEALED-005), so the counted run builds its receipt-bound sealed image itself.
smoke_image=(${image[@]+"${image[@]}"})
[ ${#sealed[@]} -eq 0 ] || smoke_image=(--gbrain-image harness-eval/gbrain:dev)
# A --task-half 2 shard (stage 2 of a run planned in two) skips the smoke: its one task would be the lone task runner/run.ts
# taskHalf puts in half 1, so half 2 would select none. A half 1 shard's smoke runs, and its one task is in half 1.
for ((i = 0; i < ${#extra[@]}; i++)); do [ "$smoke" -eq 1 ] && [ "${extra[$i]}" = --task-half ] && [ "${extra[$((i + 1))]:-}" = 2 ] && { smoke=0; log "smoke: skipped for a --task-half 2 shard (a one-task smoke has no half 2 task); the counted run builds its own images"; }; done
build_flag=()
if [ "$smoke" -eq 1 ]; then
  mkdir -p "$shard/smoke"
  smoke_prereg="$shard/smoke/prereg.json"
  if [ -z "$smoke_lease" ]; then
    max_out=128000
    for ((i = 0; i < ${#extra[@]}; i++)); do [ "${extra[$i]}" = "--max-output-tokens" ] && max_out=${extra[$((i + 1))]:-$max_out}; done
    lease_cells="$cells"
    if [ "$smoke_first" -eq 1 ]; then
      first_cell=$(python3 - "$prereg" "$cells" <<'PY'
import json, sys
p = json.load(open(sys.argv[1]))
by_id = {c['id']: c for c in p['cells']}
for cid in sys.argv[2].split(','):
    c = by_id.get(cid)
    if c and c.get('harness') != 'scripted' and c.get('harness_mode') != 'scripted':
        print(cid)
        break
PY
      )
      [ -n "$first_cell" ] && lease_cells="$first_cell"
    fi
    lease_opts=()
    [ -z "$smoke_concurrency" ] || lease_opts+=(--concurrency "$smoke_concurrency")
    [ -z "$smoke_headroom" ] || lease_opts+=(--headroom-usd "$smoke_headroom")
    # smoke-lease.ts prints the figure on stdout and its per-cell lines on stderr; the stderr goes through a file so the
    # relay's log lines cannot land in the captured figure (a process substitution inside $(...) writes into it).
    smoke_lease=$(bun "$(dirname "$0")/smoke-lease.ts" --prereg "$prereg" --cells "$lease_cells" --max-output-tokens "$max_out" ${lease_opts[@]+"${lease_opts[@]}"} 2> "$shard/smoke/smoke-lease.log"); lease_rc=$?
    while IFS= read -r l; do log "$l"; done < "$shard/smoke/smoke-lease.log"
    [ "$lease_rc" -eq 0 ] && [ -n "$smoke_lease" ] || { log "smoke lease: could not be derived; pass --smoke-lease-usd"; finish 2; }
    log "smoke lease: \$$smoke_lease (derived from the proxy's reservation at $max_out output tokens; --smoke-lease-usd overrides)"
  fi
  python3 - "$prereg" "$cells" "$name" "$smoke_task" "$smoke_lease" "$smoke_prereg" "$smoke_first" <<'PY' || finish 2
import json, os, sys
src, cells, name, task, lease, out, first = sys.argv[1:8]
p = json.load(open(src)); order = cells.split(','); want = set(order)
cells_out = [dict(c) for c in p['cells'] if c['id'] in want and c.get('harness') != 'scripted' and c.get('harness_mode') != 'scripted']
if not cells_out:
    print('vm-shard: no harness cell to smoke (scripted cells are free); skipping the smoke'); open(out, 'w').write(''); sys.exit(0)
if first == '1':
    cells_out = [min(cells_out, key=lambda c: order.index(c['id']))]
for c in cells_out:
    c['split'] = 'dev'
    c['repetitions'] = 1
    if c.get('slice') in ('skill-requests', 'skill-tasks'):
        # internal-task: a skill cell's trials are request rows or set T tasks, not multi-user tasks; the smoke takes the first one
        if c['slice'] == 'skill-requests':
            ids = c.get('tasks') or p.get('tasks', {}).get('skill-requests') or []
        else:
            root = os.path.join('tasks', 'skill-resolver', 'T', 'tasks')
            ids = c.get('tasks') or p.get('tasks', {}).get('skill-tasks') or sorted(d for d in os.listdir(root) if os.path.isfile(os.path.join(root, d, 'task.json')))
        if task and task not in ids: sys.exit(f"vm-shard: smoke task {task} is not one of cell {c['id']}'s {c['slice']} tasks")
        if not ids: sys.exit(f"vm-shard: cell {c['id']} has no {c['slice']} task to smoke")
        c['tasks'] = [task or ids[0]]
        continue
    if c.get('slice') == 'gbrain-first-wow':
        # a first-wow cell's trials are the seeds it lists (a coding cell's are its coding seeds); --smoke-task only when listed
        if not c.get('tasks'): sys.exit(f"vm-shard: cell {c['id']} lists no gbrain-first-wow seed to smoke")
        c['tasks'] = [task if task in c['tasks'] else c['tasks'][0]]
        continue
    # a return cell (memory_mode) runs a task set under tasks/repo/, as runner/run.ts taskDirFor reads it
    root = os.path.join('tasks', 'repo' if c.get('memory_mode') else 'multiuser', c['task_set'], 'dev') if c.get('task_set') and c['task_set'] != 'v0.1' else os.path.join('tasks', 'multiuser', 'dev')
    t = task or sorted(d for d in os.listdir(root) if os.path.isdir(os.path.join(root, d)))[0]
    if not os.path.isdir(os.path.join(root, t)): sys.exit(f'vm-shard: smoke task {t} is not under {root}')
    c['tasks'] = [t]
kept = {c['id'] for c in cells_out}
p['cells'] = cells_out
p['run_id'] = f"{p['run_id']}-smoke-{name}"
p['question'] = 'UNCOUNTED one-trial smoke of a shard at the preregistration commit, under a scratch ledger: proves the images, the adapter hash and the proxy wiring on this VM before the counted run. Never cited as a result. ' + p.get('question', '')
p['spend_cap_usd'] = float(lease)
for k in ('drop_order', 'minimum_v01'):
    if isinstance(p.get(k), list): p[k] = [x for x in p[k] if x in kept]
if isinstance(p.get('order'), dict) and isinstance(p['order'].get('blocks'), list):
    p['order']['blocks'] = [dict(b, cells=[x for x in b['cells'] if x in kept]) for b in p['order']['blocks'] if any(x in kept for x in b['cells'])]
json.dump(p, open(out, 'w'), indent=2); open(out, 'a').write('\n')
print('vm-shard: smoke preregistration', out, 'run_id', p['run_id'], 'cells', ','.join(c['id'] for c in cells_out), 'tasks', ','.join(c['tasks'][0] for c in cells_out))
PY
  if [ -s "$smoke_prereg" ]; then
    smoke_cells=$(python3 -c "import json,sys; print(','.join(c['id'] for c in json.load(open(sys.argv[1]))['cells']))" "$smoke_prereg")
    phase smoke_start
    smoke_args=(--prereg "$smoke_prereg" --name "smoke-$name" --cells "$smoke_cells" --lease-usd "$smoke_lease" --out "$shard/smoke/results" ${smoke_image[@]+"${smoke_image[@]}"} ${extra[@]+"${extra[@]}"})
    log "smoke: run-shard.sh ${smoke_args[*]}"
    with_cursor_key scripts/run-shard.sh "${smoke_args[@]}"
    rc=$?
    phase smoke_end
    python3 - "$shard/smoke/results/trials.jsonl" "$smoke_prereg" <<'PY'
import json, sys, os
p = sys.argv[1]
first_wow = {c['id'] for c in json.load(open(sys.argv[2]))['cells'] if c.get('slice') == 'gbrain-first-wow'}
if not os.path.exists(p): print('smoke: no trials.jsonl'); sys.exit(1)
rows = [json.loads(l) for l in open(p) if l.strip()]
# a skill-request trial the cell's request_cap stopped ended as preregistered (internal-task); half the pilot's did
bad = [r for r in rows if r.get('termination') != 'completed' and not (r.get('termination') == 'request_cap' and r.get('skill_request'))]
# a first-wow trial, plain arm included, also has to carry its score: the questions scored, or the coding check's grade
# (first_wow.score or first_wow.coding.grade, runner/trial/first-wow*.ts); a completed trial with neither proves nothing
def scored(r): fw = r.get('first_wow') or {}; return isinstance(fw.get('score'), dict) or isinstance((fw.get('coding') or {}).get('grade'), dict)
bad += [r for r in rows if r.get('cell') in first_wow and not scored(r) and r not in bad]
usd = sum((r.get('usage') or {}).get('usd', 0) for r in rows)
for r in rows: print(f"smoke trial {r['trial_id']}: termination={r.get('termination')} grade={r.get('grade')} wall_ms={r.get('wall_ms')} usd={(r.get('usage') or {}).get('usd')}")
print(f'smoke: {len(rows)} trial(s), {len(bad)} not completed or unscored, ${usd:.4f}')
sys.exit(1 if bad or not rows else 0)
PY
    smoke_ok=$?
    # internal-task: when the cells set log_sections, every forwarded chat line of the smoke carries sections and the cache-write fields.
    sections_ok=0
    if [ -f "$shard/smoke/results/manifest.json" ] && python3 -c "import json,sys; sys.exit(0 if any(c.get('log_sections') is True for c in json.load(open(sys.argv[1])).get('cells', [])) else 1)" "$shard/smoke/results/manifest.json"; then
      bun runner/run.ts check-sections --manifest "$shard/smoke/results/manifest.json" > "$shard/smoke/sections.log" 2>&1; sections_ok=$?
      while IFS= read -r l; do log "$l"; done < "$shard/smoke/sections.log"
    fi
    if [ "$rc" -ne 0 ] || [ "$smoke_ok" -ne 0 ] || [ "$sections_ok" -ne 0 ]; then
      log "smoke failed (run-shard exit $rc, trials check $smoke_ok, sections check $sections_ok); the counted run does not start"
      finish 4
    fi
    [ ${#sealed[@]} -gt 0 ] || [ "$smoke_first" -eq 1 ] || build_flag=(--skip-build)
  fi
fi

if [ "$resume" -eq 1 ] && [ -f "$shard/results/shard.json" ]; then
  log "resume: $(wc -l < "$shard/results/trials.jsonl" 2>/dev/null || echo 0) trial lines already recorded"
fi
args=(--prereg "$prereg" --name "$name" --cells "$cells" --lease-usd "$lease" --out "$shard/results" ${build_flag[@]+"${build_flag[@]}"} ${image[@]+"${image[@]}"} ${sealed[@]+"${sealed[@]}"} ${extra[@]+"${extra[@]}"})
[ "$resume" -eq 1 ] && args+=(--resume)
[ -n "$amendment" ] && args+=(--amendment "$amendment")
phase run_start
log "run: scripts/run-shard.sh ${args[*]}"
with_cursor_key scripts/run-shard.sh "${args[@]}"
rc=$?
phase run_end
log "run-shard.sh exited $rc"
finish "$rc"
