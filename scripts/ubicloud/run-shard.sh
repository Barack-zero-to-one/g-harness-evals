#!/usr/bin/env bash
# Run one shard of a sharded, preregistered run on an ephemeral Ubicloud VM instead of a Capy machine (docs/ubicloud.md).
# One VM per shard, the repository pinned at the preregistration commit, images built there, the one-trial smoke the Capy
# shards ran before every counted shard, then the repository's own scripts/run-shard.sh under the shard's lease, the
# results tree copied back and the VM destroyed on every exit path.
#
#   scripts/ubicloud/run-shard.sh --commit <sha> --prereg <path in the repo at that commit, or a scratch file> --name <shard>
#       --cells a,b --lease-usd <n> --dest <local directory> [--size standard-16] [--location eu-central-h1] [--storage GiB]
#       [--smoke-lease-usd <n>] [--smoke-concurrency <k>] [--smoke-headroom-usd <n>] [--smoke-task <task id>] [--smoke-first-cell] [--no-smoke] [--embedded] [--gbrain-image <tag>]
#       [--amendment <sha>]
#       [--resume] [--attach] [--poll-seconds 30] [--timeout-hours 12] [--sealed-root <local dir> --opening-receipt <local file>]
#       [--workload harness|gstack-laneb|qm-driver|frontier-harbor] [--install-check] [--laneb-root <dir from scripts/gstack-laneb/fetch.ts>]
#       [--replicate-seconds 1200] [--incremental-pull] [--replicate-to <dir>] [--skill-root <local dir>]
#       [--pre-smoke <script in the repository, e.g. scripts/ablation-golden.sh>] [--zdr-gate <install check results directory>]
#       [--gstack-bundle <local tgz>]
#
# --gstack-bundle (--workload frontier-harbor only, internal-task) uploads a tarball scripts/frontier-harbor/gstack-bundle.sh
# built on this machine to ~/shard/gstack-bundle/ on the VM, where vm-shard.sh hands it to vm-run.sh for a shard that
# installs gstack. Build it here, not on the VM: its content digest depends on the build host.
#       [-- <extra arguments for scripts/run-shard.sh>]
#
# --timeout-hours counts from this script's start, not from the launch on the VM: the sync, the bootstrap and the
# --pre-smoke run under what is left of it (and of the VM's TTL, below), and a step still running at the deadline is cut
# and the lane ends with exit 3 before any smoke or trial. A stalled download in the bootstrap used to hold the controller,
# and the VM, until the reaper took it.
#
# --zdr-gate (frontier-harbor shards with an openai: cell; refused without it): the OpenAI organization behind the shared
# key enforces zero data retention, so a Responses request chained on previous_response_id gets HTTP 400. Pass the results
# directory of a keyless install check (--workload frontier-harbor --install-check, whose fake upstream makes each harness
# send a tool turn and refuses a chained one; for QM cells, QM's own check, whose report is install-check-qm.json). Before any VM, scripts/frontier-harbor/zdr-check.ts must pass every OpenAI
# cell of the shard from that check's captures (HE-FRONTIER-013), and the check's commit must hold the same harness pins
# and settings as --commit (scripts/frontier-harbor/pin.json, frontier_settings.py, agents.py and harnesses/<harness>/).
# A harness-workload shard has no such gate: its smoke calls the real API, so a chained request fails there.
#
# Mid-run replication (CREW R16: no paid run may depend on one controller machine's local state). Every
# --replicate-seconds (default 1200, or UBI_REPLICATE_SECONDS; 0 turns it off) while the shard runs, the VM's ~/shard/results
# is pulled into a staging directory and merged over <dest>/results only when the pull brings back results/ and exits 0 or 1
# (tar's exit 1 says a live log changed while it was read). On a frontier-harbor shard the mid-run pull skips what the VM user
# cannot read (a running Harbor trial's container-owned files) and logs it instead of failing; the teardown pull and every
# other workload's pull stay strict, so an unreadable file fails them. So a failed or cut pull never touches the last good copy and the
# merge keeps what the VM lacks (a --resume upload leaves out state/ and workspace/); a failure is logged and retried at the next
# interval, never fatal. With --incremental-pull each mid-run pull copies only what changed on the VM since the last good one
# (ubi-runner.sh pull --since-mark, with every ledger and its journal each time) and leaves out a live trial's raw gbrain
# database and bun cache, which the trial packs or drops at its end. Each controller (a launch or an --attach) clears the
# VM's mark before its first incremental pull, so that pull is whole; a merge that fails resets the mark, and a reset that
# fails is retried before the next pull, which is whole until a reset succeeds. A listing find could not finish keeps the
# old mark. The teardown pull is always whole. The teardown pull goes through the same staging. With --replicate-to <dir> (or UBI_REPLICATE_TO;
# meant for a Capy drive folder, which outlives this machine), <dest> is mirrored to <dir>/<shard> after each replication
# and at teardown (without per-trial state/ and workspace/, and only after a scan finds no key-shaped text), and one line
# per VM event (created, attached, kept, destroyed, down-failed: shard, VM, owner, created_at, dest) is appended to
# <dir>/vm-map.jsonl as it happens, the created line as soon as the VM exists. --replicate-to is refused for a sealed shard.
# Before any VM a launch with --replicate-to runs replica_preflight (below) and refuses to start (exit 2) if it fails.
#
# --workload qm-driver runs the QM S1 edition driver (harnesses/qm/gstack/s1e-probe.ts) on the VM in place of
# scripts/run-shard.sh: its keyless --dry-run as the smoke (no key, no spend; it builds the rig images, so the counted run
# gets --skip-build; --no-smoke skips it), a ledger at ~/shard/results/ledger.sqlite created with the shard's lease as its
# program cap when missing, then the driver with --ledger, --lease-usd <the shard's lease>, --out ~/shard/results,
# --work ~/shard/work and every argument after -- passed through as given (--stage, --shards, --tasks, --seed, --models,
# --only and so on; the driver enforces the stage caps). Records are turns.jsonl lines. Sealed flags and --embedded are
# refused. --resume uploads <dest>/results (with its ledger and turns.jsonl) and needs <dest>/results/run.json. It needs
# --replicate-to: before any VM call a launch is checked against the stage ledger <replicate-to>/stage-ledger.jsonl
# (stage_ledger.py). A fan-out's reservation (UBI_LEASE_RESERVATION) must be there for this dest; a launch without one
# reserves its own only when every lease of the run id and --stage, from any dest, plus this one fits the
# preregistration's caps_usd entry for that stage. A --resume adds no lease of its own; when the last launch into its
# dest was settled, it reopens that launch's whole lease, under the stage ledger lock, and is refused past caps_usd.
#
# Any launch but --attach (a fresh one or a --resume) into a --dest whose cleanup-pending still lists a VM (kept after a
# failed final pull, so it may hold results <dest> lacks) is refused with exit 2, naming the VM and the recovery:
# --attach --dest <dest> (pull, then down). A new launch would overwrite shard-vm.json and lose track of the VM. Stale
# entries are pruned first (scripts/ubicloud/prune-pending.sh). The same launches are refused with exit 2, before any VM
# call, when <replicate-to>/<name>/shard-vm.json names a VM other than <dest>/shard-vm.json's whose cleanup is not "done"
# (say, a run whose controller died): the first mirror would overwrite the only copy of its results. They are refused too,
# before any VM call, when <dest>/shard-vm.json names a VM whose cleanup is not "done": a controller that died mid-run
# leaves it "pending" while the VM may still be running and spending its lease. The refusal says to run --attach first,
# which pulls the results and the ledger at teardown and records cleanup "done". A --resume is refused, before any VM
# call, unless <dest>/shard-vm.json says cleanup "done": a ledger from a mid-run pull can be up to one replicate interval
# stale, so a resume from it would understate spend (#294 open note t4#2).
#
# --pre-smoke runs a keyless check script from the pinned checkout on the VM after bootstrap and before any key
# reaches the VM, the smoke or the shard: bash <script> in the repository, its output in <dest>/lane.log. It is off unless
# given (put it in the fan-out manifest's options). A non-zero exit stops the lane with exit 4 before the smoke, so no
# trial runs. scripts/ablation-golden.sh, the layer filter's docker golden check, is the one in use. It must be a .sh file
# under scripts/ at the commit, and is refused for --attach and --workload gstack-laneb.
#
# --workload frontier-harbor (scripts/frontier-harbor/README.md) runs the frontier Harbor path on the VM: vm-shard.sh clones
# Terminal-Bench 2.1 at pin.json's commit, runs the keyless install check as the smoke (--no-smoke skips it), then
# scripts/frontier-harbor/vm-run.sh for the shard under its lease, the arguments after -- passed through (--stage <name>,
# --done <file>). The shard needs ANTHROPIC_API_KEY and OPENAI_API_KEY here. With --install-check the lane is the keyless
# install check alone (the preregistration is scripts/frontier-harbor/install-check-prereg.json, or a file whose every cell
# is one of its cells, such as a run's own install check): no key is required
# here and none goes to the VM; its results (install-check.json, agents/, baselines/, probe/) come back to <dest>/results.
# --embedded and the sealed flags are refused. A --resume uploads <dest>/results, and vm-run.sh skips every trial already
# in its trials.jsonl. Stopping the shard waits up to 240 s for vm-run.sh to drain its meter and write its records.
#
# --skill-root (internal-task, skill-resolver cells): a local directory holding kit/, gbrain-linux-x64-musl and inputs/ (scripts/run-shard.sh,
# --skill-root), streamed to ~/skill-root on the VM before the keys on every launch but --attach, and passed to the smoke's and
# the shard's scripts/run-shard.sh as --skill-root. It holds no key; its request set stays on the VM and goes down with it.
# Skill-arm cells with a rung (skills-at-scale, internal-task) take a root holding inputs/ alone: the request set and the rung catalogs,
# which scripts/skills-at-scale/shard-kit.ts checks against the preregistration's inputs on the VM. Symlinks in it are followed.
#
# --workload gstack-laneb (docs/gstack-laneb.md) runs the shard's cells through the Lane B bridge instead of the
# harness runner: the --laneb-root directory (default ~/.capy/work/gstack-laneb: the pinned gstack-evals checkout, the arm
# tars, and terminal-bench-2 when fetched) is streamed to ~/laneb on the VM without its .git directory (terminal-bench-2
# keeps its own), only the arms the shard's cells use plus none and placebo for the smoke; vm-shard.sh then runs the
# keyless bridge smoke (scripts/gstack-laneb/smoke.sh, fake upstream, no spend) in place of the harness smoke and
# scripts/gstack-laneb/vm-run.sh in place of scripts/run-shard.sh. Poll lines carry the count of finished Harbor trials
# only, never a log line. --resume, --embedded, --sealed-root and --opening-receipt are refused for this workload
# (held-out Lane B runs are not supported yet). Everything else (one VM per shard, the keys over SSH, the pull, the
# destroy) is the same.
#
# What happens, in order (every line goes to <dest>/lane.log with a UTC stamp):
#   1. The commit is resolved (fetched from origin if this checkout lacks it) and the preregistration checked: a path that
#      exists in the repository at that commit is used from the pinned checkout on the VM; any other readable file is a
#      scratch preregistration, copied to the VM and named as such.
#   2. A clean detached checkout of the commit is cloned from this repository into a scratch directory (a worktree's .git
#      file does not survive the sync, so pr-check.sh does the same); a dirty tree is impossible by construction, and the
#      VM refuses one anyway the way scripts/run-shard.sh does.
#   3. ubi-runner.sh up creates the VM (standard-16 unless --size), sync streams the scratch checkout to ~/work/<repo>,
#      bootstrap.sh installs Docker, Bun at ci.yml's pin, Node, python3 and jq, and vm-shard.sh is uploaded to ~/shard/bin.
#   4. With --sealed-root and --opening-receipt (docs/sealed-custody.md; both or neither, and refused when --dest is
#      inside a git work tree, since the raw sealed results come back there): the custodian's sealed root is streamed as a
#      tar to ~/sealed/root and the receipt to ~/sealed/opening-receipt.json on the VM, outside ~/work/harness-evals, with
#      no local staging copy; the lane log names the paths and the receipt's sha256 only, shard-vm.json records sealed=true,
#      and vm-shard.sh gets --sealed-root /home/ubi/sealed/root --opening-receipt /home/ubi/sealed/opening-receipt.json. A
#      --resume uploads them again to its fresh VM. The diagnostics of tar and the remote unpack (of the root, the receipt
#      and a sealed --resume's results) go to <dest>/sealed-upload.log only (removed by scripts/sealed/cleanup.ts), since they
#      can name a sealed path; a failed upload prints a fixed line naming that log. On the VM, scripts/run-shard.sh runs from its own copy of ~/sealed/root.
#   5. The provider keys scripts/ubicloud/provider-keys.sh lists (ANTHROPIC_API_KEY, OPENAI_API_KEY, PARTICLE_API_KEY,
#      OPENROUTER_API_KEY, GEMINI_API_KEY and XAI_API_KEY, each one that is set here; the run needs the first, --embedded
#      the second, and a Particle, OpenRouter, Google or xAI cell its own, which preflight requires; GEMINI_API_KEY only for a
#      shard with a gemini-cli cell on Gemini CLI's native route, shard_keys in provider-keys.sh) are written to ~/.ubirun-env on the
#      VM with umask 077 over the multiplexed SSH connection, exactly as ubi-runner.sh run --pass writes them. The
#      launcher reads the file into the shell and deletes it before vm-shard.sh starts, so no file on the VM holds a key
#      while the run is live; the keys live in that process's environment (the runner's own child processes inherit it)
#      and only the metering proxy uses them, as on a Capy shard; no container or image receives them. Nothing goes through cloud-init user data, images or logs.
#      CURSOR_API_KEY goes to no VM. Cursor's calls go to Cursor's servers, not through the metering proxy, so no lease
#      can see or cap them, and a shard whose cells run harness cursor is refused with exit 2 before any VM exists unless
#      it is the keyless rehearsal (-- --cursor-offline, harness workload) or the frontier Harbor --install-check
#      (harnesses/cursor/README.md). A Cursor shard may not mix Cursor cells with proxied ones, and it gets no key at all:
#      it needs none. After every pull (mid-run and at teardown) the results are still scanned here for the literal value
#      of a CURSOR_API_KEY set in this shell; a hit writes <dest>/CURSOR-KEY-FOUND and stops every mirror to
#      --replicate-to, and nothing prints the value. Pass --pre-smoke scripts/cursor/install-check.sh to run the keyless
#      install check on the VM first.
#   6. vm-shard.sh runs detached on the VM (setsid, nohup): checkout --detach, bun install, the smoke (a copy of the
#      preregistration with only this shard's harness cells on one dev task, one repetition, under its own lease and
#      ledger; it builds the images; a sealed lane's smoke is a public dev run, without the sealed flags and with the public
#      gbrain image), then scripts/run-shard.sh --skip-build for the shard (a sealed shard builds instead, for its
#      receipt-bound gbrain image) with --max-output-tokens 128000 as that script passes it. With --resume the local
#      <dest>/results tree (minus harness state) is uploaded first.
#   7. Every --poll-seconds this script appends the new bytes of the VM's run-shard.log, run.stdout.log and run.log to
#      <dest>/run-shard.log, <dest>/run.stdout.log and <dest>/run.log, and vm-shard's own output to <dest>/vm-shard.out.
#   8. On exit (the run finished, a failure, or an interrupt) the shard process on the VM is stopped if still running,
#      every ledger is checkpointed (PRAGMA wal_checkpoint(TRUNCATE)) so ledger.sqlite is complete on its own, the whole
#      results tree is copied back to <dest>/results (the smoke's to <dest>/smoke), a sealed shard's ~/sealed is deleted
#      from the VM, <dest>/results/shard-vm.json is written beside shard.json (VM name, size, location, timings, exit,
#      list-price cost), and the VM is destroyed. shard-vm.json says cleanup "pending" from creation, "done" with
#      destroyed_at only after ubi-runner.sh down exits 0, and "failed" (the VM id appended to <dest>/cleanup-pending) when
#      down fails; a sealed shard's poll lines carry the trial count only, never a log line. When the pull of the results
#      tree fails or <dest>/results is missing afterwards (any exit but 4, where the counted run never started), or the
#      pull could not read a ledger's -wal or -shm (ledger_stale, any exit), the VM is not destroyed: its id goes to
#      <dest>/cleanup-pending, shard-vm.json keeps cleanup "pending" with a cleanup_reason and ttl_ends_at,
#      a kept_vm line goes to <dest>/leases.jsonl (and, for qm-driver, the stage ledger), and the VM's TTL ends it unless
#      --attach pulls and destroys it first. A VM that answers that it holds no
#      ~/shard/results (a failure before the counted run wrote any) is destroyed as before.
#   --attach (with --dest) rejoins a VM an earlier invocation of this script left running (this machine slept or the
#   controller died): it reads the VM name (and whether the shard is sealed) from <dest>/shard-vm.json, polls, pulls,
#   deletes ~/sealed when sealed and destroys as above. A sealed attach whose --dest is inside a git work tree is refused
#   (HE-SEALED-002) before it polls, appends a log or pulls, and leaves the VM running.
#
# Exit code: scripts/run-shard.sh's; 4 when the --pre-smoke check failed or the smoke did not end with every trial
# completed (the counted run never started); 3 when the VM, the sync or the bootstrap failed before the run; 2 for a usage error; 130 on interrupt.
# A shard is never recorded as finished without something to show for it: one that never launched, or whose exit 0 left
# neither its run record (shard.json, run.json for qm-driver) nor a trial record in <dest>/results, gets exit 3 in
# shard-vm.json and as this script's exit code (internal-task). Frontier Harbor and Lane B shards keep their other records.
# Needs UBICLOUD_API_KEY and UBI_OWNER (your thread code) in the environment, git, python3, ssh and tar. Nothing here
# prints or stores a key. The VM's list price is the Germany per-minute rate (standard-8 $0.00416, standard-16 $0.00831,
# standard-30 $0.01559), minutes rounded up, plus the public IPv4 at $3 a month pro rata, as pr-check.sh computes it.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
runner=${UBI_RUNNER:-$here/ubi-runner.sh}
. "$here/provider-keys.sh"
# Eval fan-outs leave 48 of the shared project's 512 vCPUs free for merge checks and release canaries (org rule R15,
# 2026-11-16): ubi-runner.sh's quota preflight refuses a VM that would take the project past UBI_QUOTA_VCPUS, and
# UBI_QUOTA_WAIT=<seconds> waits for room instead. A caller's own value wins.
export UBI_QUOTA_VCPUS=${UBI_QUOTA_VCPUS:-464}
# The runner kills an ssh command that prints nothing for UBI_IDLE_TIMEOUT seconds (1800 by default). Bootstrap and the
# pre-smoke trial can stay quiet longer than that, so a shard allows two hours unless the caller sets its own value.
export UBI_IDLE_TIMEOUT=${UBI_IDLE_TIMEOUT:-7200}

# cursor_check: a shard with Cursor cells runs only Cursor cells, and only keyless (step 5).
cursor_check() {
  case " $shard_harnesses " in *" cursor "*) ;; *) return 0 ;; esac
  [ "$shard_harnesses" = cursor ] || { echo "run-shard (ubicloud): cells $cells mix harness cursor with $shard_harnesses; Cursor cells call Cursor's backend and the others the metering proxy, so they run as separate shards" >&2; exit 2; }
  [ "$workload" = harness ] && [[ " ${extra[*]-} " == *" --cursor-offline "* ]] || { echo "run-shard (ubicloud): cells $cells run harness cursor with a key, which is refused: Cursor's calls go to Cursor's servers, not through the metering proxy, so no lease can cap their spend. Nothing was created. fix: pass -- --cursor-offline for the keyless rehearsal" >&2; exit 2; }
}
shard_harnesses=""
commit="" prereg="" name="" cells="" lease="" dest="" size=standard-16 location="" storage="" smoke_lease="" smoke_concurrency="" smoke_headroom="" smoke_task="" smoke=1
smoke_first=0 embedded=0 gbrain_image="" amendment="" resume=0 attach=0 poll=30 timeout_h=12 sealed_root="" opening_receipt="" sealed=0
workload=harness laneb_root="$HOME/.capy/work/gstack-laneb" pre_smoke="" install_check=0 skill_root="" zdr_gate="" gstack_bundle=""
t_start=$(date +%s)
rep_s=${UBI_REPLICATE_SECONDS:-1200} replicate_to=${UBI_REPLICATE_TO:-} incremental=0 mark_fresh=0
extra=()
while [ $# -gt 0 ]; do
  case "$1" in
    --commit) commit=$2; shift 2 ;;
    --prereg) prereg=$2; shift 2 ;;
    --name) name=$2; shift 2 ;;
    --cells) cells=$2; shift 2 ;;
    --lease-usd) lease=$2; shift 2 ;;
    --dest) dest=$2; shift 2 ;;
    --size) size=$2; shift 2 ;;
    --location) location=$2; shift 2 ;;
    --storage) storage=$2; shift 2 ;;
    --smoke-lease-usd) smoke_lease=$2; shift 2 ;;
    --smoke-concurrency) smoke_concurrency=$2; shift 2 ;;
    --smoke-headroom-usd) smoke_headroom=$2; shift 2 ;;
    --smoke-task) smoke_task=$2; shift 2 ;;
    --smoke-first-cell) smoke_first=1; shift ;;
    --no-smoke) smoke=0; shift ;;
    --embedded) embedded=1; shift ;;
    --gbrain-image) gbrain_image=$2; shift 2 ;;
    --amendment) amendment=$2; shift 2 ;;
    --resume) resume=1; shift ;;
    --attach) attach=1; shift ;;
    --poll-seconds) poll=$2; shift 2 ;;
    --timeout-hours) timeout_h=$2; shift 2 ;;
    --sealed-root) sealed_root=$2; shift 2 ;;
    --opening-receipt) opening_receipt=$2; shift 2 ;;
    --workload) workload=$2; shift 2 ;;
    --install-check) install_check=1; shift ;;
    --laneb-root) laneb_root=$2; shift 2 ;;
    --skill-root) skill_root=$2; shift 2 ;;
    --pre-smoke) pre_smoke=$2; shift 2 ;;
    --gstack-bundle) gstack_bundle=$2; shift 2 ;;
    --replicate-seconds) rep_s=$2; shift 2 ;;
    --incremental-pull) incremental=1; shift ;;
    --replicate-to) replicate_to=$2; shift 2 ;;
    --zdr-gate) zdr_gate=$2; shift 2 ;;
    -h|--help) sed -n '2,/^set -euo pipefail/{/^set /!p}' "$0"; exit 0 ;;
    --) shift; extra=("$@"); break ;;
    *) echo "run-shard (ubicloud): unknown argument $1 (see --help)" >&2; exit 2 ;;
  esac
done
[ -n "$dest" ] || { echo "run-shard (ubicloud): --dest is required" >&2; exit 2; }
if [ -n "$skill_root" ]; then
  [ "$workload" = harness ] || { echo "run-shard (ubicloud): --skill-root applies to --workload harness only" >&2; exit 2; }
  [ "$attach" -eq 1 ] || { [ -d "$skill_root/kit" ] && [ -f "$skill_root/gbrain-linux-x64-musl" ] && [ -d "$skill_root/inputs" ]; } || { [ ! -e "$skill_root/kit" ] && [ ! -e "$skill_root/gbrain-linux-x64-musl" ] && [ -d "$skill_root/inputs" ]; } || { echo "run-shard (ubicloud): --skill-root $skill_root needs kit/, gbrain-linux-x64-musl and inputs/, or inputs/ alone for cells with a rung (scripts/run-shard.sh, --skill-root)" >&2; exit 2; }
fi
if [ -n "$pre_smoke" ]; then
  [ "$attach" -eq 0 ] && [ "$workload" = harness ] || { echo "run-shard (ubicloud): --pre-smoke applies only to a new harness shard, not --attach or --workload gstack-laneb" >&2; exit 2; }
  [[ "$pre_smoke" =~ ^scripts/[A-Za-z0-9._/-]+\.sh$ && "$pre_smoke" != *..* ]] || { echo "run-shard (ubicloud): --pre-smoke must be a .sh file under scripts/ in the repository, e.g. scripts/ablation-golden.sh" >&2; exit 2; }
fi
case $workload in harness) ;; gstack-laneb)
  [ "$resume" -eq 0 ] && [ "$embedded" -eq 0 ] || { echo "run-shard (ubicloud): --resume and --embedded do not apply to --workload gstack-laneb (docs/gstack-laneb.md)" >&2; exit 2; }
  [ -z "$sealed_root" ] && [ -z "$opening_receipt" ] || { echo "run-shard (ubicloud): --workload gstack-laneb runs public sets only; held-out (sealed) Lane B runs are not supported yet (docs/gstack-laneb.md, Known limits)" >&2; exit 2; }
  [ "$attach" -eq 1 ] || { [ -d "$laneb_root/gstack-evals" ] && [ -d "$laneb_root/arms" ]; } || { echo "run-shard (ubicloud): --laneb-root $laneb_root needs gstack-evals/ and arms/ (bun scripts/gstack-laneb/fetch.ts --out $laneb_root)" >&2; exit 2; } ;;
  qm-driver)
  [ "$embedded" -eq 0 ] && [ -z "$sealed_root" ] && [ -z "$opening_receipt" ] || { echo "run-shard (ubicloud): --workload qm-driver takes no --embedded, --sealed-root or --opening-receipt" >&2; exit 2; } ;;
  frontier-harbor)
  [ "$embedded" -eq 0 ] && [ -z "$sealed_root" ] && [ -z "$opening_receipt" ] || { echo "run-shard (ubicloud): --workload frontier-harbor takes no --embedded, --sealed-root or --opening-receipt" >&2; exit 2; } ;;
  *) echo "run-shard (ubicloud): --workload must be harness, gstack-laneb, qm-driver or frontier-harbor" >&2; exit 2 ;;
esac
[ "$install_check" -eq 0 ] || [ "$workload" = frontier-harbor ] || { echo "run-shard (ubicloud): --install-check applies only to --workload frontier-harbor" >&2; exit 2; }
if [ -n "$gstack_bundle" ]; then
  [ "$workload" = frontier-harbor ] && [ "$attach" -eq 0 ] || { echo "run-shard (ubicloud): --gstack-bundle applies only to a new --workload frontier-harbor shard" >&2; exit 2; }
  [ -f "$gstack_bundle" ] && [[ "$gstack_bundle" == *.tgz ]] || { echo "run-shard (ubicloud): --gstack-bundle $gstack_bundle is not a .tgz file" >&2; exit 2; }
fi
[ "$incremental" -eq 0 ] || [ "$workload" != frontier-harbor ] || { echo "run-shard (ubicloud): --incremental-pull does not apply to --workload frontier-harbor, whose mid-run pull skips unreadable files" >&2; exit 2; }
[[ "$rep_s" =~ ^[0-9]+$ ]] || { echo "run-shard (ubicloud): --replicate-seconds must be a whole number of seconds (0 turns replication off)" >&2; exit 2; }
[ -z "$replicate_to" ] || [ -z "$sealed_root" ] || { echo "run-shard (ubicloud): --replicate-to is refused for a sealed shard; its raw results stay in --dest (docs/sealed-custody.md)" >&2; exit 2; }
case $workload in qm-driver) records=turns.jsonl record_file=run.json ;; *) records=trials.jsonl record_file=shard.json ;; esac
if [ "$attach" -eq 0 ]; then
  [ -n "$commit" ] && [ -n "$prereg" ] && [ -n "$name" ] && [ -n "$cells" ] && [ -n "$lease" ] || { echo "run-shard (ubicloud): --commit, --prereg, --name, --cells, --lease-usd and --dest are required" >&2; exit 2; }
  # Cursor shards (step 5): the harnesses of the shard's cells, read from the preregistration when it is readable here now.
  shard_harnesses=$({ git -C "$root" show "$commit:$prereg" 2>/dev/null || cat "$prereg" 2>/dev/null; } | python3 -c 'import json,sys; p=json.load(sys.stdin); want=set(sys.argv[1].split(",")); print(" ".join(sorted({c["harness"] for c in p.get("cells", []) if c.get("id") in want and c.get("harness") != "scripted"})))' "$cells" 2>/dev/null) || shard_harnesses=""
  [ "$install_check" -eq 1 ] || cursor_check
  [ "$install_check" -eq 1 ] || [ "$shard_harnesses" = cursor ] || [ -n "${ANTHROPIC_API_KEY:-}" ] || { echo "run-shard (ubicloud): ANTHROPIC_API_KEY is not set in this shell; the metering proxy on the VM needs it" >&2; exit 2; }
  [ "$workload" != frontier-harbor ] || [ "$install_check" -eq 1 ] || [ "$shard_harnesses" = cursor ] || [ -n "${OPENAI_API_KEY:-}" ] || { echo "run-shard (ubicloud): --workload frontier-harbor needs OPENAI_API_KEY in this shell for its OpenAI cells" >&2; exit 2; }
  [ "$embedded" -eq 0 ] || [ -n "${OPENAI_API_KEY:-}" ] || { echo "run-shard (ubicloud): --embedded needs OPENAI_API_KEY in this shell" >&2; exit 2; }
  if [ -n "$sealed_root" ] || [ -n "$opening_receipt" ]; then
    [ -n "$sealed_root" ] && [ -n "$opening_receipt" ] || { echo "run-shard (ubicloud): --sealed-root and --opening-receipt go together; give both or neither" >&2; exit 2; }
    [ -d "$sealed_root" ] || { echo "run-shard (ubicloud): --sealed-root $sealed_root is not a directory" >&2; exit 2; }
    [ -f "$opening_receipt" ] || { echo "run-shard (ubicloud): --opening-receipt $opening_receipt does not exist" >&2; exit 2; }
    [ "$embedded" -eq 0 ] || { echo "run-shard (ubicloud): --embedded is not supported with --sealed-root (the embedded brains are built inside the checkout; docs/sealed-custody.md)" >&2; exit 2; }
    probe=$dest
    while [ ! -d "$probe" ]; do probe=$(dirname "$probe"); done
    if git -C "$probe" rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "HE-SEALED-002 run-shard (ubicloud): --dest $dest is inside a git work tree; the raw sealed results come back there, so keep --dest outside every checkout" >&2; exit 2; fi
    sealed_root=$(cd "$sealed_root" && pwd -P)
    opening_receipt=$(realpath "$opening_receipt")
    sealed=1
  fi
fi
[ -n "${UBI_OWNER:-}" ] || { echo "run-shard (ubicloud): set UBI_OWNER to your thread code so the VM carries its owner" >&2; exit 2; }
[ -n "${UBICLOUD_API_KEY:-${UBICLOUD_API_TOKEN:-}}" ] || { echo "run-shard (ubicloud): UBICLOUD_API_KEY is not set" >&2; exit 2; }
[ -f "$runner" ] || { echo "run-shard (ubicloud): ubi-runner.sh not found at $runner" >&2; exit 2; }
# A VM kept after a failed final pull may hold results <dest> lacks; a new launch would overwrite shard-vm.json and lose track of it.
if [ "$attach" -eq 0 ] && [ -s "$dest/cleanup-pending" ]; then
  [ ! -f "$here/prune-pending.sh" ] || UBI_RUNNER=$runner bash "$here/prune-pending.sh" "$dest" >&2 || true
  if [ -s "$dest/cleanup-pending" ]; then
    kept=$(sort -u "$dest/cleanup-pending" | paste -sd' ' -)
    echo "run-shard (ubicloud): refused: $dest has a kept VM ($kept, in $dest/cleanup-pending) that may still hold this shard's results; a new launch would overwrite shard-vm.json and lose track of it. Recover first: scripts/ubicloud/run-shard.sh --attach --dest $dest (pulls the results, then downs the VM), or bash $runner pull <vm> shard/results $dest then bash $runner down <vm>; then scripts/ubicloud/prune-pending.sh $dest" >&2
    exit 2
  fi
fi
# A mirror of another VM that was never cleaned up may be the only copy of that run's results; the first mirror would replace it.
if [ "$attach" -eq 0 ] && [ -n "$replicate_to" ] && [ -f "$replicate_to/$name/shard-vm.json" ]; then
  other=$(python3 - "$replicate_to/$name/shard-vm.json" "$dest/shard-vm.json" <<'PY'
import json, os, sys
r = json.load(open(sys.argv[1]))
mine = json.load(open(sys.argv[2])).get('vm') if os.path.exists(sys.argv[2]) else None
if r.get('vm') and r['vm'] != mine and r.get('cleanup') != 'done': print(r['vm'])
PY
) || other="unreadable shard-vm.json"
  if [ -n "$other" ]; then
    echo "run-shard (ubicloud): refused: $replicate_to/$name holds the mirror of another VM ($other) whose cleanup is not done, maybe a run whose controller died; this launch's first mirror would overwrite it. Recover first: scripts/ubicloud/run-shard.sh --attach --dest <its dest> on the machine that launched it (vm-map.jsonl names the dest), or copy $replicate_to/$name out and move it aside, or use a new --replicate-to" >&2
    exit 2
  fi
fi
[[ "$timeout_h" =~ ^[1-9][0-9]{0,2}$ ]] && [ "$timeout_h" -le 998 ] || { echo "run-shard (ubicloud): --timeout-hours must be a whole number of hours from 1 to 998" >&2; exit 2; }
# The VM's name carries its TTL (-t<hours>, ubi-runner.sh's header), after which gstack's reaper destroys it whoever owns it,
# so it must outlive the shard: --timeout-hours plus an hour for the stop, the copy back and the teardown (13 for the default
# 12). An inherited UBI_TTL_HOURS is kept when it is longer than --timeout-hours and refused otherwise.
if [ "$attach" -eq 0 ]; then
  if [ -z "${UBI_TTL_HOURS:-}" ]; then
    export UBI_TTL_HOURS=$(( timeout_h + 1 ))
  else
    ttl=$(bash "$runner" ttl) || exit 2
    [ "$ttl" -gt "$timeout_h" ] || { echo "run-shard (ubicloud): UBI_TTL_HOURS=$UBI_TTL_HOURS gives the VM a ${ttl}h TTL, which would let the reaper destroy it before --timeout-hours $timeout_h runs out; unset it or set it above $timeout_h" >&2; exit 2; }
  fi
fi
case $size in standard-2) rate=0.00104 ;; standard-4) rate=0.00208 ;; standard-8) rate=0.00416 ;; standard-16) rate=0.00831 ;; standard-30) rate=0.01559 ;; standard-60) rate=0.03117 ;; *) rate="" ;; esac

mkdir -p "$dest"
dest=$(cd "$dest" && pwd)
if [ -n "$replicate_to" ]; then
  mkdir -p "$replicate_to" && replicate_to=$(cd "$replicate_to" && pwd) || { echo "run-shard (ubicloud): --replicate-to $replicate_to cannot be created" >&2; exit 2; }
  case $replicate_to/ in "$dest"/*) echo "run-shard (ubicloud): --replicate-to must be outside --dest" >&2; exit 2 ;; esac
  case $dest/ in "$replicate_to/${name:-attach}"/*) echo "run-shard (ubicloud): --dest must be outside $replicate_to/${name:-attach}, where the mirror replaces what it finds" >&2; exit 2 ;; esac
fi
export TZ=UTC
stamp() { local line; while IFS= read -r line; do printf '%(%Y-%m-%dT%H:%M:%SZ)T %s\n' -1 "$line"; done; }
log() { printf '%(%Y-%m-%dT%H:%M:%SZ)T run-shard[%s]: %s\n' -1 "${name:-attach}" "$*" | tee -a "$dest/lane.log" >&2; }
fmt() { local s=$1; if [ -z "$s" ]; then printf '?'; elif [ "$s" -ge 3600 ]; then printf '%dh%02dm%02ds' $(( s / 3600 )) $(( s % 3600 / 60 )) $(( s % 60 )); elif [ "$s" -ge 60 ]; then printf '%dm%02ds' $(( s / 60 )) $(( s % 60 )); else printf '%ds' "$s"; fi; }
# jset key=jsonvalue ...: merge fields into <dest>/shard-vm.json (created if missing); teardown copies it beside shard.json.
jset() {
  python3 - "$dest/shard-vm.json" "$@" <<'PY'
import json, os, sys
p = sys.argv[1]
d = json.load(open(p)) if os.path.exists(p) else {}
for kv in sys.argv[2:]:
    k, v = kv.split('=', 1)
    d[k] = json.loads(v)
json.dump(d, open(p, 'w'), indent=1); open(p, 'a').write('\n')
PY
}
jq1() { python3 -c "import json,sys; d=json.load(open(sys.argv[1])); v=d.get(sys.argv[2]); print('' if v is None else v)" "$dest/shard-vm.json" "$1" 2>/dev/null || true; }
vm_owner() { local o; o=$(jq1 owner); echo "${o:-$UBI_OWNER}"; }
vssh() { bash "$runner" ssh "$vm" "$@"; }
# cap_deadline: a VM whose name carries a TTL (-t<hours>) is reaped once its epoch plus that many hours plus ten minutes
# has passed, so the shard is stopped half an hour before the TTL ends, whatever --timeout-hours says (an --attach after a
# long sleep included): the stop, the copy back and the destroy then happen while the VM still exists.
cap_deadline() {
  [[ "$vm" =~ -([0-9]{10})-.+-t([0-9]{1,3})$ ]] || return 0
  local ttl_stop=$(( 10#${BASH_REMATCH[1]} + 10#${BASH_REMATCH[2]} * 3600 - 1800 ))
  [ "$ttl_stop" -lt "$deadline" ] || return 0
  deadline=$ttl_stop
  log "$vm's TTL ends at $(date -u -d @$(( ttl_stop + 1800 )) +%Y-%m-%dT%H:%M:%SZ); the shard is stopped by $(date -u -d @"$ttl_stop" +%Y-%m-%dT%H:%M:%SZ) so its results come back first"
}
# ttl_at: when the TTL in the VM's name (-t<hours>, as cap_deadline reads it) ends; nothing when the name carries none
ttl_at() { [[ "$vm" =~ -([0-9]{10})-.+-t([0-9]{1,3})$ ]] && date -u -d @$(( 10#${BASH_REMATCH[1]} + 10#${BASH_REMATCH[2]} * 3600 )) +%Y-%m-%dT%H:%M:%SZ; }
# prestart <step> <command...>: a step before the shard starts (the sync, the bootstrap, --pre-smoke), run under what is
# left before the deadline; one still running then is cut, and one due after it never starts (exit 124 either way).
prestart() {
  local step=$1 left rc=0
  shift
  left=$(( deadline - $(now) ))
  if [ "$left" -le 0 ]; then log "timeout after $timeout_h h before the shard started: $step did not start; no smoke and no trial ran"; return 124; fi
  timeout -k 10 "$left" "$@" || rc=$?
  [ "$rc" -ne 124 ] && [ "$rc" -ne 137 ] || log "timeout after $timeout_h h before the shard started: $step was cut at the deadline; no smoke and no trial ran"
  return "$rc"
}
remote_home=/home/ubi
repo_dir=$remote_home/work/harness-evals
now() { date +%s; }
lines() { if [ -f "$1" ]; then wc -l < "$1"; else echo 0; fi; }
# pull_results [keep-staged] [--skip-unreadable] [since-mark]: ~/shard/results into <dest>/results through <dest>/.pull. It returns 1 when
# the pull exits above 1 or brings back no results/; exit 1 is tar's "file changed as we read it" on a live log, after a
# complete extract. With --skip-unreadable (only replicate passes it, only on a frontier-harbor shard) the pull skips what
# the VM user cannot read (ubi-runner.sh pull --skip-unreadable): while a frontier-harbor trial runs, Harbor's trial
# directory holds container-owned files until Harbor chowns them at the trial's end, and a plain tar exits 2 on them and
# lost the whole pull (internal-task stage 0). Every skipped path is logged after a good merge: inside a trial directory with no
# result.json it is a live trial, picked up by a later pull; anywhere else it is a WARNING naming the paths. Without it (the
# teardown pull, and every other workload, sealed shards included) the pull is strict as before: an unreadable file fails
# it, so teardown keeps the VM. The staged copy is
# merged over <dest>/results, so a failed, cut or empty pull never removes what an earlier pull brought back, and files the
# VM never had (a --resume upload leaves out each trial's state/ and workspace/) stay. An earlier pull leaves read-only
# files (git objects in a trial's workspace are 0444) that cp cannot open for writing, so both trees are made writable
# before the merge and before a removal. The merge passes --remove-destination so an earlier pull's dangling or live
# symlink is unlinked and replaced instead of failing with "not writing through dangling symlink" or writing through a
# symlink target, and unlinks any destination symlink whose incoming path is a real directory (GNU cp refuses to
# overwrite a non-directory with a directory even with --remove-destination) without removing real directories or files.
# A merge that still fails (a full disk, a file where the tree has a directory)
# returns 2 and deletes the staged copy, except that teardown (`pull_results keep-staged`) keeps the complete staged copy in
# <dest>/.pull to move into place; a sealed shard's staged plaintext is always deleted (scripts/sealed/cleanup.ts does not
# know .pull and the VM still holds the results). Removal diagnostics go to $errs, so a failure can name no sealed path on stderr. A *.sqlite that comes back without
# its -wal or -shm (teardown checkpoints and closes the ledger) drops the local one, which an earlier pull left and which
# would replay old pages over the newer database. When the pull's tar errors (kept in <dest>/.pull/pull.err on every pull)
# name that -wal or -shm as one tar could not stat, open or read (not one that vanished, "No such file or directory" or "File
# removed before we read it", which the checkpoint removed), the local database and its -wal and -shm all stay as the last
# pull left them, with a warning, and this pull's copy of that database is not used: an old -wal is never paired with a
# newer database, and a -wal that may hold committed pages is never deleted. A ledger.sqlite kept that way sets
# ledger_stale=1 until the next pull, so settle_lease does not settle from it.
merge_pull_results() {
  local src=$1 dst=$2 errs=$3 d
  mkdir -p "$dst" || return 1
  while IFS= read -r -d '' d; do
    d=${d#./}
    if [ -L "$dst/$d" ]; then rm -f -- "$dst/$d" 2>>"$errs" || return 1; fi
  done < <(cd "$src" && find . -mindepth 1 -type d -print0)
  cp -a --remove-destination "$src/." "$dst/" 2>>"$errs"
}
pull_results() {
  local rc=0 db s p a keep=0 skip=() inc=() err=$dest/.pull/pull.err live=() other=() errs=$dest/lane.log
  for a in "$@"; do case $a in keep-staged) keep=1 ;; --skip-unreadable) skip=(--skip-unreadable) ;; since-mark) inc=(--since-mark shard/.pull-mark --exclude '*/.gbrain/brain.pglite' --exclude '*/.bun/install/cache') ;; esac; done
  [ "$sealed" -eq 0 ] || errs=$dest/sealed-upload.log
  ledger_stale=0
  chmod -R u+w "$dest/.pull" 2>/dev/null; rm -rf "$dest/.pull" 2>>"$errs"
  mkdir -p "$dest/.pull" || err=/dev/null
  bash "$runner" pull "$vm" shard/results "$dest/.pull" ${skip[@]+"${skip[@]}"} ${inc[@]+"${inc[@]}"} 2>"$err" || rc=$?
  if [ "$rc" -gt 1 ] || [ ! -d "$dest/.pull/results" ]; then chmod -R u+w "$dest/.pull" 2>/dev/null; rm -rf "$dest/.pull" 2>>"$errs"; return 1; fi
  while IFS= read -r db; do
    db=${db#./} a=0
    for s in -wal -shm; do
      [ ! -e "$dest/.pull/results/$db$s" ] || continue
      ! grep -F -- "tar: results/$db$s: " "$err" 2>/dev/null | grep -vqE 'No such file or directory|File removed before we read it' || a=1
    done
    if [ "$a" -eq 1 ]; then
      rm -f "$dest/.pull/results/$db" "$dest/.pull/results/$db-wal" "$dest/.pull/results/$db-shm"
      case $db in ledger.sqlite|*/ledger.sqlite|preflight-api-ledger.sqlite|*/preflight-api-ledger.sqlite) ledger_stale=1 ;; esac
      [ "$sealed" -eq 1 ] || log "WARNING: pull: the VM's results/$db-wal or -shm could not be read, so results/$db and its -wal and -shm stay as the last pull left them"
    else
      for s in -wal -shm; do [ -e "$dest/.pull/results/$db$s" ] || rm -f "$dest/results/$db$s"; done
    fi
  done < <(cd "$dest/.pull/results" && find . -name '*.sqlite')
  chmod -R u+w "$dest/results" 2>/dev/null
  if ! merge_pull_results "$dest/.pull/results" "$dest/results" "$errs"; then
    [ ${#inc[@]} -eq 0 ] || vssh 'rm -f ~/shard/.pull-mark' >>"$errs" 2>&1 || mark_fresh=0
    [ "$sealed" -eq 1 ] || [ "$keep" -eq 0 ] || return 2
    chmod -R u+w "$dest/.pull" 2>/dev/null; rm -rf "$dest/.pull" 2>>"$errs"
    if [ "$sealed" -eq 0 ]; then [ ! -e "$dest/.pull" ] || log "WARNING: the staged copy $dest/.pull could not be deleted (diagnostics in $errs)"
    elif [ -e "$dest/.pull" ]; then log "WARNING: the sealed pull from $vm could not be merged into $dest/results and its staged plaintext copy $dest/.pull could not be deleted; delete it by hand (diagnostics in $errs, custody only)"; else log "WARNING: the sealed pull from $vm could not be merged into $dest/results; its staged plaintext copy $dest/.pull is deleted and the results stay on $vm (diagnostics in $errs, custody only)"; fi
    return 2
  fi
  if [ ${#skip[@]} -gt 0 ]; then
    while IFS= read -r p; do
      if [[ "$p" =~ ^results/(run/jobs/[^/]+/[^/]+)(/|$) ]] && [ ! -f "$dest/results/${BASH_REMATCH[1]}/result.json" ]; then live+=("${BASH_REMATCH[1]}"); else other+=("$p"); fi
    done < <(sed -n 's/^tar: \(.*\): Warning: Cannot [a-z]*: .*/\1/p' "$err")
  fi
  chmod -R u+w "$dest/.pull" 2>>"$errs"; rm -rf "$dest/.pull" 2>>"$errs"
  [ ${#live[@]} -eq 0 ] || log "pull: skipped ${#live[@]} unreadable path(s) in $(printf '%s\n' "${live[@]}" | sort -u | wc -l) live trial(s); a later pull copies them once Harbor finishes the trial"
  [ ${#other[@]} -eq 0 ] || log "WARNING: pull: ${#other[@]} path(s) on the VM could not be read and are not part of a live trial, so they are missing here: $(printf '%s ' "${other[@]:0:5}")"
  return 0
}
# mirror: <dest> to <replicate-to>/<shard> (without per-trial state/ and workspace/, and without the qm-driver smoke's gstack
# checkout smoke/work/gstack-edition, whose own tests hold key-shaped text), staged locally and scanned for key-shaped text
# first, then swapped in whole; a failure or a hit keeps the previous mirror and is logged. A
# frontier-harbor shard's mirror also leaves out every proxy-capture/ directory and results/run/ (Harbor's job tree, which
# vm-run.sh writes as records at finish(); mid-run, each finished trial's record reaches the mirror through
# results/trials.journal.jsonl, which vm-run.sh's to-trials.ts journal appends): a full run's request bodies do
# not fit a 2 GB Capy drive (internal-task stage 0). It also leaves out each host's installed gstack runtime from the gstack
# check under results/gstack/agents/run/gstack/<host>/runtime, where an --install-check shard's own check writes it: about
# 3.5 GB per shard, node_modules hard links the drive mount refuses, and gstack's own key-shaped test text. In the smoke,
# it leaves out the gstack check's whole Harbor run and trials trees (smoke/results/gstack/agents/run, which holds those
# runtimes and each host's home, and smoke/results/gstack/agents/trials): about 2,800 of a shard's 4,000 mirrored files,
# too many across 43 shards. The smoke's install-check.json, the check's gstack-check.json and log, its per-check summary
# files (trials.jsonl, run-summary.json, manifest.json and the rest beside run/) and every other smoke file are still
# mirrored and scanned. Each trial's work trees (results/trials/<cell>/<task>/<a>/harbor/artifacts/work/repo and
# remote.git) are left out until results/trials.jsonl or the journal records the trial as finished. Then
# scripts/frontier-harbor/work-git.sh packs them against the task's base (tasks/repo/*/*/<task>/environment/work.tar in this
# checkout) into <trial>/harbor/artifacts/work-git: git bundles of the new commits, refs, HEAD, reflogs and one binary diff
# of what was left uncommitted, checked by a rebuild before it is written; the raw trees and every new commit's patch text
# are scanned for key-shaped text too. A trial whose trees cannot be packed (no single base, a base the repository does
# not contain, a failed check) has its raw trees staged instead, with a log line. work-git.sh rebuild <work-git dir>
# <work.tar> <out> rebuilds them. A frontier-harbor replica is packed, not a tree: <replicate-to>/<shard>/results.tar.zst and
# smoke.tar.zst (.tar.gz where zstd is missing), each written to a temp name used once (part_name) and renamed into place,
# then checked by size (settle), beside the staged
# top-level files unpacked (shard-vm.json, which fanout.sh's and this script's other-VM guard read, and the logs; a file
# that fails to copy is logged and the archives are still written);
# vm-map.jsonl stays at <replicate-to>. A hit keeps every previous archive. to-trials.ts recover --mirror <replicate-to>/<shard>
# unpacks results.tar.* itself; by hand, tar -C <dir> --zstd -xf <replicate-to>/<shard>/results.tar.zst. The pull
# into <dest> still brings them back, and so does the teardown pull.
key_shapes='sk-''ant-((api|admin|oat)[0-9]{2}-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{40,})|sk-''(proj|svcacct|admin)-[A-Za-z0-9_-]{16,}|sk-''or-v1-[0-9a-f]{64}|xai''-[A-Za-z0-9]{20,}|AI''za[0-9A-Za-z_-]{35}|(^|[^0-9A-Za-z_-])A''Q\.[0-9A-Za-z_-]{40,}'
# cursor_scan <dir>: how many files under <dir> hold the literal CURSOR_API_KEY value (whole, first 16, last 12
# characters; gzip decoded; an unreadable file counts; regular files only, like find -type f, so a FIFO such as the
# Cursor adapter's never blocks the read), 0 when this shell has no key. Never prints the value or a path.
cursor_scan() {
  [ -n "${CURSOR_API_KEY:+x}" ] && [ -d "$1" ] || { echo 0; return 0; }
  python3 - "$1" <<'PY'
import gzip, os, sys
v = os.environ['CURSOR_API_KEY'].encode()
ns = [v] + ([v[:16]] if len(v) > 16 else []) + ([v[-12:]] if len(v) > 12 else [])
n = 0
for d, _, files in os.walk(sys.argv[1]):
    for f in files:
        p = os.path.join(d, f)
        if os.path.islink(p) or not os.path.isfile(p): continue
        try: b = open(p, 'rb').read()
        except OSError: n += 1; continue
        if p.endswith('.gz'):
            try: b += gzip.decompress(b)
            except Exception: pass
        if any(x in b for x in ns): n += 1
print(n)
PY
}
# cursor_guard: after a pull, a hit in <dest> writes <dest>/CURSOR-KEY-FOUND, which stops every later mirror.
cursor_guard() {
  local n
  n=$(cursor_scan "$dest/results"); [ "$n" = 0 ] || { log "HE-CURSOR-003 the CURSOR_API_KEY value is in $n file(s) under $dest/results; mirroring stops, and nothing there may be copied or published until it is cleaned (bun scripts/cursor/key-scan.ts $dest/results --list names them)"; echo "$n" > "$dest/CURSOR-KEY-FOUND"; }
  n=$(cursor_scan "$dest/smoke"); [ "$n" = 0 ] || { log "HE-CURSOR-003 the CURSOR_API_KEY value is in $n file(s) under $dest/smoke; mirroring stops"; echo "$n" >> "$dest/CURSOR-KEY-FOUND"; }
}
# finished_trees: <trial>/harbor/artifacts, relative to <dest>, of each trial that results/trials.jsonl or
# results/trials.journal.jsonl records as finished and whose work/repo or work/remote.git is in <dest>; a trial still running
# has no record yet, so its trees are neither packed nor mirrored until it finishes.
finished_trees() {
  python3 - "$dest/results" <<'PY'
import json, os, sys
root = sys.argv[1]
ids = set()
for f in ('trials.jsonl', 'trials.journal.jsonl'):
    try: lines = open(os.path.join(root, f), encoding='utf-8', errors='replace').read().splitlines()
    except OSError: continue
    for l in lines:
        try: o = json.loads(l)
        except ValueError: continue
        r = o.get('record', o) if isinstance(o, dict) else None
        t = r.get('trial_id') if isinstance(r, dict) else None
        if isinstance(t, str) and t.count('/') == 3 and '..' not in t: ids.add(t.split('/', 1)[1])
for t in sorted(ids):
    d = 'results/trials/' + t + '/harbor/artifacts'
    if any(os.path.isdir(os.path.join(root, '..', d, 'work', w)) for w in ('repo', 'remote.git')): print(d)
PY
}
# part_name <dir> <name>: a temp name in <dir> for one write of <name>, never used again. On the Capy drive mount a renamed
# file keeps the inode of the name it was created under, and a new file created under that name gets that inode again, so
# with any fixed temp name (X.tmp, X.part) mv -f fails as "the same file" from the second pass on.
part_name() { printf '%s/.%s.part.%s.%s' "$1" "$2" "$$" "$(date +%s%N)"; }
# clear_parts <dir>: deletes the part files in <dir> left by a controller killed mid-write, so they do not stay in the drive
# folder forever: those whose pid is no live process here and whose write started more than 6 hours ago (the time in the
# name). The folder is shared, so a fresh part file may be another machine's write in progress and stays, as a live pid's does.
clear_parts() {
  local p cut=$(( $(date +%s) - 21600 ))
  for p in "$1"/.*.part.*; do
    [[ $p =~ \.part\.([0-9]+)\.([0-9]{1,19})$ ]] && (( 10#${BASH_REMATCH[2]} / 1000000000 < cut )) && ! kill -0 "${BASH_REMATCH[1]}" 2>/dev/null && rm -f -- "$p"
  done
  return 0
}
# settle <tmp> <target>: renames <tmp> onto <target>, then checks that <target> holds as many bytes as <tmp> did; on a
# failure or a mismatch it logs, deletes <tmp> and returns 1.
settle() {
  local n got
  n=$(stat -c %s "$1") && mv -f "$1" "$2" || { rm -f "$1"; return 1; }
  got=$(stat -c %s "$2" 2>/dev/null) || got=none
  [ "$got" = "$n" ] || { log "WARNING: replicate: $2 holds $got bytes after the rename, not the $n written"; rm -f "$1"; return 1; }
}
# replica_preflight: before any VM, a probe is written to <replicate-to>/<shard>/.replica-probe twice through part_name and
# settle, the way mirror() writes, read back after each pass and deleted, so a mount where that fails costs no VM.
replica_preflight() {
  local to=$replicate_to/$name i p
  mkdir -p "$to" || return 1
  clear_parts "$to"
  for i in 1 2; do
    p=$(part_name "$to" .replica-probe)
    printf 'replica probe %s %s\n' "$$" "$i" > "$p" && settle "$p" "$to/.replica-probe" && [ "$(cat "$to/.replica-probe")" = "replica probe $$ $i" ] ||
      { rm -f "$p" "$to/.replica-probe"; return 1; }
  done
  rm -f "$to/.replica-probe"
}
mirror() {
  [ -n "$replicate_to" ] || return 0
  local stage=$dest/.mirror to=$replicate_to/${name:-attach} hits skip=()
  local packs=() found=() parts=() raw=() lit=() t e b p w c task bases rc why ext=gz other=zst comp=(gzip -c) real
  clear_parts "$to"
  if [ -e "$dest/CURSOR-KEY-FOUND" ]; then log "WARNING: replicate: $dest/CURSOR-KEY-FOUND exists (the Cursor key scan hit); no mirror to $replicate_to"; return 1; fi
  ! command -v zstd >/dev/null 2>&1 || { ext=zst other=gz; comp=(zstd -q -c -T0 -19); }
  [ "$workload" != frontier-harbor ] || skip=(--exclude=proxy-capture --exclude=./results/run --exclude=./smoke/results/gstack/agents/run --exclude=./smoke/results/gstack/agents/trials --exclude='./results/gstack/agents/run/gstack/*/runtime' --exclude='./results/trials/*/*/*/harbor/artifacts/work/repo' --exclude='./results/trials/*/*/*/harbor/artifacts/work/remote.git')
  [ "$workload" != frontier-harbor ] || mapfile -t found < <(finished_trees)
  # The pulled tree comes from a VM an agent ran on, so any folder on a trial's path may be a symlink (artifacts/work,
  # harbor, the trial folder), and following it would have git and cp work on a tree outside <dest>. A finished trial's
  # work/ must be the same path with symlinks followed and not, and work/repo and work/remote.git no symlinks; otherwise it
  # is logged and neither packed nor copied raw, and the first symlink on its path is left out of the staging tar, which
  # stores a symlink as a link and never follows it. That path is excluded literally (--no-wildcards), since a trial path
  # holding *, ? or [ would otherwise be read as a pattern and miss its symlink or leave out other trials.
  real=$(realpath -e "$dest")
  for t in ${found[@]+"${found[@]}"}; do
    if [ "$(realpath -e "$dest/$t/work" 2>/dev/null)" = "$real/$t/work" ] && [ ! -L "$dest/$t/work/repo" ] && [ ! -L "$dest/$t/work/remote.git" ]; then packs+=("$t"); continue; fi
    log "WARNING: replicate: $t/work has a symlink on its path; its work trees are neither packed nor copied into $to"
    IFS=/ read -ra parts <<<"$t/work"; p=.
    for c in "${parts[@]}"; do p=$p/$c; [ ! -L "$dest/$p" ] || { lit+=(--exclude="$p"); break; }; done
  done
  rm -rf "$stage" && mkdir -p "$stage" &&
    tar -C "$dest" -cf - --exclude='./.pull*' --exclude='./results.partial-*' --exclude=./.mirror --exclude=./smoke/work/gstack-edition --exclude='./results/kit-[0-9]*[0-9]' --exclude='./smoke/results/kit-[0-9]*[0-9]' --exclude='./results/trials/*/*/*/state' --exclude='./results/trials/*/*/*/workspace' ${skip[@]+"${skip[@]}"} ${lit[@]+--no-wildcards "${lit[@]}" --wildcards} . | tar -C "$stage" -xf - ||
    { log "WARNING: replicate: staging $dest for $to failed; the previous mirror stays"; rm -rf "$stage"; return 1; }
  for t in ${packs[@]+"${packs[@]}"}; do
    task=${t#results/trials/*/}; task=${task%%/*}
    bases=("$root"/tasks/repo/*/*/"$task"/environment/work.tar)
    rc=0 why=""
    if [ ${#bases[@]} -ne 1 ] || [ ! -f "${bases[0]}" ]; then
      why="no single tasks/repo/*/*/$task/environment/work.tar in $root"
    else
      why=$(bash "$root/scripts/frontier-harbor/work-git.sh" pack "$dest/$t/work" "${bases[0]}" "$stage/$t/work-git" --scan "$key_shapes" 2>&1 >/dev/null) || rc=$?
      [ "$rc" -ne 3 ] || { log "WARNING: replicate: ${why##*work-git: } in $t/work; $to keeps the previous mirror"; rm -rf "$stage"; return 1; }
      if [ "$rc" -eq 0 ]; then why=""; else why=${why##*work-git: }; fi
    fi
    [ -n "$why" ] || continue
    log "replicate: $t keeps its raw work trees in $to ($why)"
    rm -rf "$stage/$t/work-git"
    for w in repo remote.git; do
      [ ! -d "$dest/$t/work/$w" ] || { mkdir -p "$stage/$t/work" && cp -a "$dest/$t/work/$w" "$stage/$t/work/$w"; } ||
        { log "WARNING: replicate: staging the work trees of $t failed; $to keeps the previous mirror"; rm -rf "$stage"; return 1; }
    done
  done
  for t in ${packs[@]+"${packs[@]}"}; do for w in repo remote.git; do [ ! -d "$dest/$t/work/$w" ] || raw+=("$dest/$t/work/$w"); done; done
  hits=$({ grep -rIlE -f <(key_patterns "$key_shapes") "$stage" ${raw[@]+"${raw[@]}"} 2>/dev/null || true; } | sed -e "s#^$stage/##" -e "s#^$dest/##" | sort -u | head -3 | paste -sd' ' -)
  if [ -n "$hits" ]; then log "WARNING: replicate: key-shaped text in $hits; $to keeps the previous mirror"; rm -rf "$stage"; return 1; fi
  if [ "$workload" = frontier-harbor ] || [ "${UBI_MIRROR_PACK:-0}" = 1 ]; then
    mkdir -p "$to" || { log "WARNING: replicate: $to cannot be created; retried at the next interval"; rm -rf "$stage"; return 1; }
    rc=0
    for e in "$stage"/*; do
      [ -e "$e" ] || continue
      b=${e##*/}
      if [ -d "$e" ]; then
        p=$(part_name "$to" "$b.tar.$ext")
        tar -C "$stage" --sort=name -cf - "$b" | "${comp[@]}" > "$p" && settle "$p" "$to/$b.tar.$ext" && rm -rf "$to/$b" "$to/$b.tar.$other" ||
          { log "WARNING: replicate: packing $b into $to failed; its previous copy stays, retried at the next interval"; rm -f "$p"; rm -rf "$stage"; return 1; }
      else
        p=$(part_name "$to" "$b")
        cp -p "$e" "$p" && settle "$p" "$to/$b" ||
          { log "WARNING: replicate: copying $b into $to failed; its previous copy stays, retried at the next interval"; rm -f "$p"; rc=1; }
      fi
    done
    rm -rf "$stage"
    return "$rc"
  fi
  rm -rf "$to.new" "$to.old" && cp -a "$stage" "$to.new" && { [ ! -d "$to" ] || mv "$to" "$to.old"; } && mv "$to.new" "$to" && rm -rf "$to.old" "$stage" ||
    { log "WARNING: replicate: mirroring $dest to $to failed; retried at the next interval"; rm -rf "$stage" "$to.new"; return 1; }
}
# UBI_MIRROR_PACK=1 packs any shard's mirror the way a frontier-harbor one is packed: each top-level directory (results/,
# smoke/) as one archive and the control files beside them, so a shard costs the drive a dozen files instead of thousands (the
# project-user Capy drive stops saving past 100,000 files; internal-task, skills-at-scale, 2026-11-25).
# map_event <event>: one line in <replicate-to>/vm-map.jsonl (shard, VM, owner, created_at, dest), and shard-vm.json beside it.
map_event() {
  [ -n "$replicate_to" ] || return 0
  python3 - "$replicate_to/vm-map.jsonl" "$1" "${name:-}" "$vm" "$dest" "$replicate_to/${name:-attach}" "$dest/shard-vm.json" <<'PY' || log "WARNING: replicate: could not append to $replicate_to/vm-map.jsonl"
import json, os, sys, time
p, event, shard, vm, dest, replica, svj = sys.argv[1:]
d = json.load(open(svj)) if os.path.exists(svj) else {}
row = {'at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'event': event, 'shard': shard, 'vm': vm, 'owner': d.get('owner'),
       'created_at': d.get('created_at'), 'dest': dest, 'replica': replica, 'workload': d.get('workload'), 'commit': d.get('commit')}
with open(p, 'a') as f: f.write(json.dumps(row) + '\n')
PY
  mkdir -p "$replicate_to/${name:-attach}" && cp "$dest/shard-vm.json" "$replicate_to/${name:-attach}/shard-vm.json" 2>/dev/null || true
}
replicate() {
  local rc=0 skip=() inc=()
  [ "$workload" != frontier-harbor ] || skip=(--skip-unreadable)
  if [ "$incremental" -eq 1 ]; then
    [ "$mark_fresh" -eq 1 ] || { vssh 'rm -f ~/shard/.pull-mark' >>"$dest/lane.log" 2>&1 && mark_fresh=1; } || true
    [ "$mark_fresh" -eq 0 ] || inc=(since-mark)
  fi
  pull_results ${skip[@]+"${skip[@]}"} ${inc[@]+"${inc[@]}"} || rc=$?
  case $rc in
    0) cursor_guard; log "replicate: $(lines "$dest/results/$records") records$([ ${#skip[@]} -eq 0 ] || printf ', %s finished trial(s)' "$(find "$dest/results/run/jobs" -mindepth 3 -maxdepth 3 -name result.json 2>/dev/null | wc -l)") in $dest/results" ;;
    2) log "WARNING: replicate: the pull from $vm came back but could not be merged into $dest/results, so the previous mirror stays and the staged copy is deleted; retried in ${rep_s}s"; return ;;
    *) log "WARNING: replicate: the pull from $vm failed or brought back no results/; $dest/results keeps the last good copy; retried in ${rep_s}s" ;;
  esac
  mirror || true
}

vm="" scratch="" launched=0 exited=0 rc=3 no_run=0 ledger_stale=0 t_create="" t_ready="" t_sync0="" t_sync1="" t_boot0="" t_boot1="" t_pull0="" t_pull1=""
# seconds between two epoch values, or null when either is missing (for the timings in shard-vm.json)
span() { if [ -n "${1:-}" ] && [ -n "${2:-}" ]; then echo $(( $2 - $1 )); else echo null; fi; }
# settle_lease: a fresh launch that ended with an exit other than 0 and an empty or missing record file in <dest>/results,
# once its VM is destroyed and its results came back (or the VM had none), and before teardown records cleanup "done" (which
# a --resume needs, so a resume always sees the settlement), gets a settled line in leases.jsonl (and in the stage ledger for
# qm-driver): the dollars every ledger.sqlite under <dest>/results and <dest>/smoke committed (budget-ledger.ts status's
# committed_usd, an open reservation at its full amount), at most the lease. The harness smoke makes paid calls under its
# own ledger, so a harness launch whose shard/smoke did not come back in this teardown is not settled. fanout.sh and stage_ledger.py then count that, not the whole
# lease, against the stage cap, so a shard that failed before its first trial does not hold the cap. A ledger with an
# unmerged -wal, one that cannot be read, or one the teardown pull kept from an earlier pull (ledger_stale), settles
# nothing. A --resume launch, a Lane B shard and a launch with no line in leases.jsonl are not settled.
settle_lease() {
  [ "$rc" != 0 ] && [ "$workload" != gstack-laneb ] && [ ! -s "$dest/results/$records" ] || return 0
  [ "$exited" -eq 1 ] || { log "lease not settled: the shard on $vm was stopped, not seen to exit, so it may have spent after the pull; the whole lease still counts"; return 0; }
  [ "$vm_results" = no ] || { [ "$results_pulled" -eq 1 ] && [ -d "$dest/results" ]; } || { log "lease not settled: the results did not come back from $vm, so what its lease spent is not known; the whole lease still counts"; return 0; }
  [ "$ledger_stale" -eq 0 ] || { log "lease not settled: the teardown pull could not read a ledger's -wal or -shm on $vm, so the local ledger is the one an earlier pull left (or none) and may be short; the whole lease still counts"; return 0; }
  local out
  out=$(python3 - "$dest" "$vm" "$(jq1 launched_at)" "$vm_results" "$rc" "$workload" "$smoke_pulled" 2>&1 <<'PY'
import glob, json, os, sqlite3, sys, time, urllib.parse
dest, vm, at, none, rc, workload, smoke = sys.argv[1:8]
p = os.path.join(dest, 'leases.jsonl')
try: rows = [json.loads(l) for l in open(p) if l.strip()]
except (OSError, ValueError) as e: sys.exit('lease not settled: %s cannot be read (%s)' % (p, e))
mine = [e for e in rows if isinstance(e, dict) and at and e.get('launched_at') == at and e.get('vm') == vm]
launch = [e for e in mine if not e.get('settled')]
if not launch: sys.exit('lease not settled: %s has no launch line for %s at %s' % (p, vm, at or 'an unrecorded time'))
if launch[-1].get('resume'): sys.exit('lease not settled: this launch was a --resume, which continues an earlier lease')
if len(mine) > len(launch): sys.exit(0)
if workload == 'harness' and smoke != '1': sys.exit('lease not settled: the harness smoke spends under its own ledger on the VM and shard/smoke did not come back, so what it spent is not known; the whole lease still counts')
lease, spent, ledgers, seen_ledgers = float(launch[-1]['lease_usd']), 0.0, [], set()
candidates = []
for sub in ([] if none == 'no' else ['results']) + ['smoke']:
    for pat in ('ledger.sqlite', 'preflight-api-ledger.sqlite'):
        candidates.extend(sorted(glob.glob(os.path.join(dest, sub, '**', pat), recursive=True)))
top_preflight_ledger = os.path.join(dest, 'preflight-api-ledger.sqlite')
if os.path.isfile(top_preflight_ledger):
    candidates.append(top_preflight_ledger)
for f in candidates:
    rp = os.path.realpath(f)
    if rp in seen_ledgers: continue
    seen_ledgers.add(rp)
    if os.path.exists(f + '-wal') and os.path.getsize(f + '-wal') > 0: sys.exit('lease not settled: %s has an unmerged -wal, so its total may be short' % f)
    try:
        db = sqlite3.connect('file:%s?mode=ro' % urllib.parse.quote(f), uri=True)
        spent += float(db.execute('SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) FROM entries').fetchone()[0])
        db.close()
    except sqlite3.Error as e: sys.exit('lease not settled: %s cannot be read (%s)' % (f, e))
    ledgers.append(os.path.relpath(f, dest))
usd = round(min(spent, lease), 6)
why = 'exit %s before any record; %s' % (rc, 'metered $%g in %s' % (spent, ', '.join(ledgers)) if ledgers else ('the VM had no shard/results' if none == 'no' else 'no ledger.sqlite in results, so its lease was never opened'))
row = {'lease_usd': lease, 'launched_at': at, 'vm': vm, 'resume': False, 'settled': True, 'settled_usd': usd, 'settled_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'reason': why, 'by': 'run-shard.sh'}
if launch[-1].get('reservation'): row['reservation'] = launch[-1]['reservation']
open(p, 'a').write(json.dumps(row) + '\n')
print('\x1f'.join([str(usd), str(lease), row.get('reservation', ''), why]))
PY
) || { log "WARNING: ${out:-lease not settled}"; return 0; }
  [ -n "$out" ] || return 0
  local usd of rid why
  IFS=$'\x1f' read -r usd of rid why <<<"$out"
  log "lease settled at \$$usd of \$$of ($why); the stage cap counts that for this launch"
  [ "$workload" = qm-driver ] && [ -n "$rid" ] || return 0
  if [ -z "$replicate_to" ]; then log "WARNING: no --replicate-to, so the stage ledger is not settled; it still counts the whole lease"; return 0; fi
  python3 "$here/stage_ledger.py" settle "$replicate_to" "$dest" "$rid" "$usd" "$why" || log "WARNING: the stage ledger in $replicate_to was not settled; it still counts the whole lease"
}
teardown() {
  trap "" INT TERM HUP QUIT
  set +e
  [ -z "$scratch" ] || rm -rf "$scratch"
  [ -n "$vm" ] || return 0
  local results_pulled=1 vm_results="" smoke_pulled=0 keep_why=results-not-pulled
  if [ "$launched" -eq 1 ] && [ "$exited" -eq 0 ]; then
    if [ "$workload" = gstack-laneb ] || [ "$workload" = frontier-harbor ]; then
      # the Lane B and frontier Harbor shards drain its meter and writes its records after the signal (vm-shard.sh waits for vm-run.sh and
      # then writes ~/shard/exit), so wait for the exit file itself, up to 240 s
      log "stopping the shard on $vm (SIGTERM to its process group, up to 240 s for its records)"
      vssh 'pid=$(cat ~/shard/pid 2>/dev/null); [ -n "$pid" ] && kill -TERM -- -"$pid" 2>/dev/null; for i in $(seq 240); do [ -f ~/shard/exit ] && break; sleep 1; done; [ -f ~/shard/exit ] || echo interrupted > ~/shard/exit; cat ~/shard/exit' 2>>"$dest/lane.log" | stamp | tee -a "$dest/lane.log" >&2
    else
    log "stopping the shard on $vm (SIGTERM to its process group, up to 90 s)"
    vssh 'pid=$(cat ~/shard/pid 2>/dev/null); [ -n "$pid" ] && kill -TERM -- -"$pid" 2>/dev/null; for i in $(seq 90); do [ -f ~/shard/exit ] && break; kill -0 "$pid" 2>/dev/null || break; sleep 1; done; [ -f ~/shard/exit ] || echo interrupted > ~/shard/exit; cat ~/shard/exit' 2>>"$dest/lane.log" | stamp | tee -a "$dest/lane.log" >&2
    fi
  fi
  if [ "$launched" -eq 1 ]; then
    log "checkpointing ledgers and copying the results tree back to $dest"
    vssh 'for f in $(find ~/shard \( -name ledger.sqlite -o -name preflight-api-ledger.sqlite \) 2>/dev/null); do bun -e "const {Database}=require(\"bun:sqlite\"); const db=new Database(process.argv[1]); db.exec(\"PRAGMA wal_checkpoint(TRUNCATE)\"); db.close(); console.log(\"checkpointed\", process.argv[1])" "$f"; done' 2>>"$dest/lane.log" | stamp | tee -a "$dest/lane.log" >&2
    t_pull0=$(now)
    # A pull that came back whole but could not be merged replaces <dest>/results, and the earlier local tree moves aside
    # (shard-vm.json names it), so <dest>/results is the teardown pull that --resume and merge-shards.ts expect and the VM
    # can go. A sealed shard keeps its VM instead: cleanup.ts does not know the moved copy.
    local pull_rc=0 partial
    pull_results keep-staged || pull_rc=$?
    if [ "$pull_rc" -eq 2 ] && [ "$sealed" -eq 0 ]; then
      partial=$dest/results.partial-$(now)
      if mv "$dest/results" "$partial" && mv "$dest/.pull/results" "$dest/results"; then
        chmod -R u+w "$dest/.pull"; rm -rf "$dest/.pull"
        jset "results_partial=\"$partial\""
        log "WARNING: the pull from $vm came back whole but could not be merged over $dest/results, so $dest/results is now that pull and the earlier local tree is at $partial (files the VM never had, such as a --resume upload's state/ and workspace/, are only there); $vm is destroyed"
      else
        [ -e "$dest/results" ] || [ ! -d "$partial" ] || mv "$partial" "$dest/results" || jset "results_partial=\"$partial\""
        results_pulled=0; log "WARNING: the pull from $vm came back whole but neither merging it over $dest/results nor moving it into place worked; the pull is in $dest/.pull$([ -d "$partial" ] && echo " and the earlier local tree is at $partial")"
      fi
    elif [ "$pull_rc" -eq 2 ]; then
      results_pulled=0
    elif [ "$pull_rc" -ne 0 ]; then
      results_pulled=0; log "WARNING: the pull of shard/results from $vm failed or brought back no results/"
    fi
    # A ledger whose -wal or -shm the pull could not read is the one an earlier pull left (or none), so it may be short:
    # it is handled as results that did not come back, and the VM is kept for an --attach that pulls the ledger whole.
    if [ "$ledger_stale" -eq 1 ] && [ "$results_pulled" -eq 1 ]; then
      results_pulled=0 keep_why=stale-ledger
      log "WARNING: the teardown pull could not read a ledger's -wal or -shm on $vm, so the ledger in $dest/results is one an earlier pull left (or none) and may be short; it is handled as results that did not come back"
    fi
    # a private trial the smoke or the shard left unscrubbed (interrupted, or its scrub failed) never leaves the VM (internal-task);
    # the pull itself also leaves out every staging folder (runner/trial/run.ts privateTrialDir), so one a still-running
    # worker makes again after the check is not copied either
    if vssh 'rm -rf ~/shard/smoke/.*.private-trials ~/shard/.*.private-trials; ! ls -d ~/shard/smoke/.*.private-trials >/dev/null 2>&1' 2>>"$dest/lane.log"; then
      bash "$runner" pull "$vm" "shard/smoke" "$dest" --exclude '*/.*.private-trials' 2>/dev/null && smoke_pulled=1 || log "WARNING: no shard/smoke on the VM to pull"
    else
      log "WARNING: could not confirm that no unscrubbed private trial is left under shard/smoke on $vm, so shard/smoke is not pulled"
    fi
    cursor_guard
    for f in vm-shard.out phases.json exit bun-install.log prereg.json; do bash "$runner" pull "$vm" "shard/$f" "$dest" 2>/dev/null || true; done
    t_pull1=$(now)
    for f in run-shard.log run.stdout.log run.log vm-shard.out; do [ -f "$dest/results/$f" ] && cp "$dest/results/$f" "$dest/$f"; done
    [ -f "$dest/exit" ] && rc=$(cat "$dest/exit") && [ "$rc" != interrupted ] || true
    [ "$rc" = interrupted ] && rc=130
    log "pull took $(( t_pull1 - t_pull0 ))s; $(lines "$dest/results/$records") record lines in $dest/results/$records"
  fi
  # phases.json from the VM: checkout_start/end, smoke_start/end, run_start/end (epoch seconds).
  local ph="$dest/phases.json" checkout_s="" image_s="" smoke_s="" run_s=""
  if [ -f "$ph" ]; then
    checkout_s=$(python3 -c "import json;d=json.load(open('$ph'));print(d['checkout_end']-d['checkout_start'] if 'checkout_end' in d else '')")
    smoke_s=$(python3 -c "import json;d=json.load(open('$ph'));print(d['smoke_end']-d['smoke_start'] if 'smoke_end' in d else '')")
    run_s=$(python3 -c "import json;d=json.load(open('$ph'));print(d['run_end']-d['run_start'] if 'run_end' in d else '')")
    # The smoke's run-shard.log stamps the first image build and the preflight; the gap is the image build.
    if [ -f "$dest/smoke/results/run-shard.log" ]; then
      image_s=$(python3 - "$dest/smoke/results/run-shard.log" <<'PY'
import sys, datetime
t = lambda l: datetime.datetime.strptime(l.split(' ')[0], '%Y-%m-%dT%H:%M:%SZ')
lines = open(sys.argv[1]).read().splitlines()
b = [l for l in lines if ' building ' in l]; p = [l for l in lines if ': preflight --cells' in l or ': preflight skipped' in l]
print(int((t(p[0]) - t(b[0])).total_seconds()) if b and p else '')
PY
)
      [ -n "$image_s" ] && [ -n "$smoke_s" ] && smoke_s=$(( smoke_s - image_s ))
    fi
  fi
  if [ "$sealed" -eq 1 ]; then
    log "sealed: deleting ~/sealed (the sealed root and receipt) from $vm"
    vssh 'rm -rf ~/sealed' < /dev/null 2>>"$dest/lane.log" || log "WARNING: rm -rf ~/sealed on $vm failed; the VM is destroyed next"
  fi
  # A shard that got past the smoke (any exit but 4) has results only on the VM until this pull, so a failed pull or a
  # missing <dest>/results keeps the VM: destroying it would lose them. The VM id goes to cleanup-pending, shard-vm.json
  # keeps cleanup "pending" with the reason, and the VM's TTL bounds its life. A VM that answers that it has no
  # ~/shard/results (a checkout, install or smoke-lease failure before the counted run) has nothing to lose and is destroyed.
  # Exit 4 asks too, so a lease settlement (settle_lease) knows the VM had no results; an exit 4 whose ledger came back stale
  # is kept like any other. A kept VM is named, with the reason and its TTL, on stderr, in shard-vm.json, in a kept_vm line
  # in <dest>/leases.jsonl (when it exists: a dest from before it keeps counting its shard-vm.json lease) and, for qm-driver,
  # in the stage ledger, so whoever runs the fan-out destroys it.
  if [ "$launched" -eq 1 ] && { [ "$results_pulled" -eq 0 ] || [ ! -d "$dest/results" ]; }; then
    if vssh 'if [ -d ~/shard/results ]; then echo shard-results=yes; else echo shard-results=no; fi' < /dev/null 2>>"$dest/lane.log" | grep -qx 'shard-results=no'; then
      vm_results=no
      [ "$rc" = 4 ] || log "no shard/results on $vm (exit $rc: the counted run wrote none), so there is nothing to keep it for"
    elif [ "$rc" != 4 ] || [ "$keep_why" = stale-ledger ]; then
      local why="results not pulled" ttl ttl_end
      [ "$keep_why" = results-not-pulled ] || why="stale ledger: the teardown pull could not read a ledger's -wal or -shm"
      ttl_end=$(ttl_at)
      if [ -n "$ttl_end" ]; then ttl="its TTL ends at $ttl_end, when gstack's reaper destroys it"; else ttl="its name carries no TTL, so nothing reaps it: destroy it by hand"; fi
      log "WARNING: $why on $vm, so $vm is NOT destroyed ($ttl); pull it with run-shard.sh --attach --dest $dest, or bash $runner pull $vm shard/results $dest, then bash $runner down $vm. The VM id is in $dest/cleanup-pending"
      printf '%s\n' "$vm" >> "$dest/cleanup-pending"
      echo "UBICLOUD: left=1 owner=$(vm_owner) vm=$vm kept=1 reason=$keep_why ttl_ends=${ttl_end:-none}" >&2
      jset "exit=$rc" "cleanup=\"pending\"" "cleanup_reason=\"$why; VM kept\"" "ttl_ends_at=$([ -n "$ttl_end" ] && echo "\"$ttl_end\"" || echo null)"
      python3 - "$dest/leases.jsonl" "$vm" "$why" "$ttl_end" <<'PY' || log "WARNING: could not append the kept VM to $dest/leases.jsonl"
import json, os, sys, time
p, vm, why, ttl = sys.argv[1:]
if os.path.isfile(p): open(p, 'a').write(json.dumps({'kept_vm': vm, 'kept_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'reason': why, 'ttl_ends_at': ttl or None, 'by': 'run-shard.sh'}) + '\n')
PY
      [ "$workload" != qm-driver ] || [ -z "$replicate_to" ] || python3 "$here/stage_ledger.py" kept "$replicate_to" "$dest" "$vm" "$why" "$ttl_end" ||
        log "WARNING: could not append the kept VM to $replicate_to/stage-ledger.jsonl"
      map_event kept; mirror
      return 0
    fi
  fi
  # A shard that never launched, or that reports exit 0 with neither its run record nor a trial record in <dest>/results,
  # did not run (its sync, launch or run step is missing): it is recorded, and exits, as 3, never as finished (internal-task).
  if [ "$rc" = 0 ] && { [ "$launched" -eq 0 ] || { [ "$install_check" -eq 0 ] && case $workload in harness|qm-driver) true ;; *) false ;; esac && [ ! -f "$dest/results/$record_file" ] && [ "$(lines "$dest/results/$records")" -eq 0 ]; }; }; then
    rc=3 no_run=1
    log "the shard reported exit 0 but $([ "$launched" -eq 0 ] && echo "never launched" || echo "$dest/results holds no $record_file and no $records line"), so it is recorded as exit 3 (did not run), not as finished"
  fi
  t_down0=$(now)
  log "destroying $vm"
  bash "$runner" down "$vm" 2>&1 | stamp | tee -a "$dest/lane.log" >&2
  local down_rc=${PIPESTATUS[0]}
  t_down1=$(now)
  # The destroy is recorded only once down has confirmed it. A failed down keeps the VM id for a later sweep, and a
  # controller that dies before this line leaves cleanup "pending" in shard-vm.json, which scripts/sealed/cleanup.ts and
  # the sweep (ubi-runner.sh list --mine) treat as unresolved.
  if [ "$down_rc" -ne 0 ]; then
    log "WARNING: down $vm failed (exit $down_rc); the VM id is kept in $dest/cleanup-pending for a sweep: bash $runner list --mine, then down $vm"
    printf '%s\n' "$vm" >> "$dest/cleanup-pending"
    echo "UBICLOUD: left=1 owner=$(vm_owner) vm=$vm kept=1 reason=down-failed" >&2
    jset "exit=$rc" "cleanup=\"failed\""
    [ -f "$dest/results/$record_file" ] && cp "$dest/shard-vm.json" "$dest/results/shard-vm.json"
    map_event down-failed; mirror
    return 0
  fi
  [ "$launched" -eq 0 ] || settle_lease
  local created=${t_create:-$(jq1 created_epoch)} life=null minutes="" cost=""
  [ -z "$created" ] || life=$(( t_down1 - created ))
  if [ "$life" != null ] && [ -n "$rate" ]; then
    minutes=$(( (life + 59) / 60 ))
    cost=$(awk -v m="$minutes" -v r="$rate" 'BEGIN { printf "%.4f", m * (r + 3 / 43200) }')
  fi
  jset "exit=$rc" "cleanup=\"done\"" "destroyed_at=\"$(date -u -d @$t_down1 +%Y-%m-%dT%H:%M:%SZ)\"" \
    "timings_s={\"create_to_ready\": $(span "$t_create" "$t_ready"), \"sync\": $(span "$t_sync0" "$t_sync1"), \"bootstrap\": $(span "$t_boot0" "$t_boot1"), \"checkout_install\": ${checkout_s:-null}, \"image_build\": ${image_s:-null}, \"smoke\": ${smoke_s:-null}, \"run\": ${run_s:-null}, \"pull\": $(span "$t_pull0" "$t_pull1"), \"destroy\": $(( t_down1 - t_down0 )), \"vm_life\": $life}" \
    "cost={\"vm_minutes\": ${minutes:-null}, \"rate_usd_per_min\": ${rate:-null}, \"ipv4_usd_per_min\": $(awk 'BEGIN{printf "%.8f", 3/43200}'), \"list_price_usd\": ${cost:-null}, \"basis\": \"Ubicloud Germany list price per minute, VM life from create to confirmed destroy rounded up to the minute, plus the public IPv4 at USD 3 a month pro rata; the CLI reports no per-VM cost\"}"
  [ -f "$dest/results/$record_file" ] && cp "$dest/shard-vm.json" "$dest/results/shard-vm.json"
  if [ -s "$dest/cleanup-pending" ]; then grep -vxF -- "$vm" "$dest/cleanup-pending" > "$dest/cleanup-pending.tmp"; mv "$dest/cleanup-pending.tmp" "$dest/cleanup-pending"; [ -s "$dest/cleanup-pending" ] || rm -f "$dest/cleanup-pending"; fi
  map_event destroyed
  log "shard ${name:-?}: exit $rc, $(lines "$dest/results/$records") record lines, run $(fmt "${run_s:-}"), VM life $(fmt "$([ "$life" = null ] || echo "$life")") on $size, list price ${cost:+\$}${cost:-?}; $dest/shard-vm.json"
  mirror
  return 0
}

if [ "$attach" -eq 1 ]; then
  vm=$(jq1 vm); size=$(jq1 size); name=$(jq1 name)
  [ "$(jq1 sealed)" != True ] || sealed=1
  case $(jq1 workload) in gstack-laneb|qm-driver|frontier-harbor) workload=$(jq1 workload) ;; esac
  [ "$(jq1 install_check)" != True ] || install_check=1
  case $workload in qm-driver) records=turns.jsonl record_file=run.json ;; esac
  [ "$sealed" -eq 0 ] || [ -z "$replicate_to" ] || { echo "run-shard (ubicloud): --replicate-to is refused for a sealed shard; its raw results stay in --dest (docs/sealed-custody.md)" >&2; exit 2; }
  [ -n "$vm" ] || { echo "run-shard (ubicloud): --attach needs $dest/shard-vm.json (or $dest/results/shard-vm.json) with a vm field" >&2; exit 2; }
  [ -z "$replicate_to" ] || case $dest/ in "$replicate_to/${name:-attach}"/*) echo "run-shard (ubicloud): --dest must be outside $replicate_to/${name:-attach}, where the mirror replaces what it finds" >&2; exit 2 ;; esac
  # A sealed lane's raw logs and results come back to --dest, so an attach rechecks it once it knows the lane is sealed.
  if [ "$sealed" -eq 1 ] && git -C "$dest" rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "HE-SEALED-002 run-shard (ubicloud): --dest $dest is inside a git work tree and $vm runs a sealed shard, whose raw logs and results come back there; nothing was polled or pulled and $vm is still running. Move $dest outside every checkout and attach from there, or destroy the VM (its results are lost): bash $runner down $vm" >&2; exit 2; fi
  case $size in standard-2) rate=0.00104 ;; standard-4) rate=0.00208 ;; standard-8) rate=0.00416 ;; standard-16) rate=0.00831 ;; standard-30) rate=0.01559 ;; standard-60) rate=0.03117 ;; *) rate="" ;; esac
  trap 'teardown; [ "$no_run" -eq 0 ] || exit 3' EXIT
  trap 'exit 130' INT TERM HUP QUIT
  launched=1
  log "attaching to $vm ($size), results under $dest"
  map_event attached
else
  [ -z "$replicate_to" ] || replica_preflight || { echo "run-shard (ubicloud): refused: the replica preflight could not write, replace and read back a probe file twice in $replicate_to/$name through the mirror's temp-then-rename path, so the mirror would fail there. Nothing was created; check that the folder is writable and the mount renames files" >&2; exit 2; }
  # 1. commit and preregistration
  full=$(git -C "$root" rev-parse --verify --quiet "$commit^{commit}" || true)
  if [ -z "$full" ]; then git -C "$root" fetch -q origin "$commit" 2>/dev/null || true; full=$(git -C "$root" rev-parse --verify --quiet "$commit^{commit}" || true); fi
  [ -n "$full" ] || { echo "run-shard (ubicloud): commit $commit is not in this repository and could not be fetched from origin" >&2; exit 2; }
  commit=$full
  scratch_prereg=""
  if git -C "$root" cat-file -e "$commit:$prereg" 2>/dev/null; then
    remote_prereg="$repo_dir/$prereg"
  elif [ -f "$prereg" ]; then
    scratch_prereg=$(cd "$(dirname "$prereg")" && pwd)/$(basename "$prereg")
    remote_prereg="$remote_home/shard/prereg.json"
  else
    echo "run-shard (ubicloud): $prereg is neither a path in the repository at $commit nor a readable file" >&2; exit 2
  fi
  if [ -n "$scratch_prereg" ]; then run_id=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1]))['run_id'])" "$scratch_prereg"); else run_id=$(git -C "$root" show "$commit:$prereg" | python3 -c "import json,sys; print(json.load(sys.stdin)['run_id'])"); fi
  # the Cursor check again, now that the preregistration is resolved at the commit (it may have needed the fetch above)
  if [ -n "$scratch_prereg" ]; then prereg_text=$(cat "$scratch_prereg"); else prereg_text=$(git -C "$root" show "$commit:$prereg"); fi
  if [ -n "$skill_root" ] && [ ! -e "$skill_root/kit" ] && [ "$attach" -eq 0 ]; then
    printf '%s' "$prereg_text" | python3 -c 'import json,sys; w=set(sys.argv[1].split(",")); s=[c for c in json.load(sys.stdin).get("cells", []) if c.get("id") in w and c.get("skill_arm")]; sys.exit(0 if s and all(c.get("rung") is not None for c in s) else 1)' "$cells" || { echo "run-shard (ubicloud): --skill-root $skill_root holds inputs/ alone, which only skill-arm cells with a rung take (scripts/skills-at-scale/shard-kit.ts); this shard's cells need kit/ and gbrain-linux-x64-musl too" >&2; exit 2; }
  fi
  shard_harnesses=$(printf '%s' "$prereg_text" | python3 -c 'import json,sys; p=json.load(sys.stdin); want=set(sys.argv[1].split(",")); print(" ".join(sorted({c["harness"] for c in p.get("cells", []) if c.get("id") in want and c.get("harness") != "scripted"})))' "$cells") || { echo "run-shard (ubicloud): the preregistration's cells could not be read" >&2; exit 2; }
  shard_models=$(printf '%s' "$prereg_text" | python3 -c 'import json,sys; p=json.load(sys.stdin); want=set(sys.argv[1].split(",")); ms=set()
for c in p.get("cells", []):
  if c.get("id") in want and c.get("harness") != "scripted":
    ms.add(str(c.get("model")))
    sg=(c.get("ideal") or {}).get("stop_gate_model")
    if sg: ms.add(str(sg))
print(" ".join(sorted(ms)))' "$cells") || { echo "run-shard (ubicloud): the preregistration's cells could not be read" >&2; exit 2; }
  [ "$install_check" -eq 1 ] || cursor_check
  [ "$install_check" -eq 1 ] || [ "$shard_harnesses" = cursor ] || [ -n "${ANTHROPIC_API_KEY:-}" ] || { echo "run-shard (ubicloud): ANTHROPIC_API_KEY is not set in this shell; the metering proxy on the VM needs it" >&2; exit 2; }
  # The zero-data-retention gate (--zdr-gate, above): every OpenAI cell of a frontier-harbor shard, before any VM.
  if [ "$workload" = frontier-harbor ] && [ "$install_check" -eq 0 ]; then
    openai_cells=$(printf '%s' "$prereg_text" | python3 -c 'import json,sys; p=json.load(sys.stdin); want=set(sys.argv[1].split(",")); print(",".join(c["id"] for c in p.get("cells", []) if c.get("id") in want and str(c.get("model", "")).startswith("openai:")))' "$cells") || { echo "run-shard (ubicloud): the preregistration's cells could not be read" >&2; exit 2; }
    if [ -n "$openai_cells" ]; then
      [ -n "$zdr_gate" ] || { echo "run-shard (ubicloud): HE-FRONTIER-013 refused: cells $openai_cells call OpenAI, whose organization enforces zero data retention, and no --zdr-gate was given. Nothing was created. fix: pass --zdr-gate <the results directory of a keyless install check> (docs/errors.md)" >&2; exit 2; }
      gate_report=$zdr_gate/install-check.json
      [ -f "$gate_report" ] || [ ! -f "$zdr_gate/install-check-qm.json" ] || gate_report=$zdr_gate/install-check-qm.json
      gate_commit=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("repo_commit") or "")' "$gate_report" 2>/dev/null) || gate_commit=""
      [ -n "$gate_commit" ] && git -C "$root" cat-file -e "$gate_commit^{commit}" 2>/dev/null || { echo "run-shard (ubicloud): HE-FRONTIER-013 refused: $gate_report names no commit this repository holds. Nothing was created" >&2; exit 2; }
      pins=(scripts/frontier-harbor/pin.json scripts/frontier-harbor/frontier_settings.py scripts/frontier-harbor/agents.py)
      for h in $shard_harnesses; do pins+=("harnesses/$h"); done
      [[ " $shard_harnesses " != *" qm "* ]] || pins+=(scripts/frontier-harbor/qm_harbor.py scripts/frontier-harbor/qm-call.mjs scripts/frontier-harbor/qm-install-check.sh scripts/frontier-harbor/install-check-qm-prereg.json)
      git -C "$root" diff --quiet "$gate_commit" "$commit" -- "${pins[@]}" || { echo "run-shard (ubicloud): HE-FRONTIER-013 refused: the install check in $zdr_gate ran at $gate_commit, whose harness pins or settings (${pins[*]}) differ from $commit. Nothing was created. fix: rerun the install check at a commit that matches" >&2; exit 2; }
      zdr_prereg=$(mktemp)
      printf '%s' "$prereg_text" > "$zdr_prereg"
      zdr_rc=0
      bun "$root/scripts/frontier-harbor/zdr-check.ts" --smoke "$zdr_gate" --prereg "$zdr_prereg" --cells "$openai_cells" --out "$dest/zdr.json" >&2 || zdr_rc=$?
      rm -f "$zdr_prereg"
      [ "$zdr_rc" -eq 0 ] || { echo "run-shard (ubicloud): HE-FRONTIER-013 refused: the zero-data-retention check exited $zdr_rc (above; $dest/zdr.json). Nothing was created" >&2; exit 2; }
    fi
  fi
  [ "$resume" -eq 0 ] || [ -f "$dest/results/$record_file" ] || { echo "run-shard (ubicloud): --resume needs an earlier attempt's $dest/results/$record_file" >&2; exit 2; }
  read_key='import json,sys; print(json.load(sys.stdin).get("shard_resume", ""))'
  if [ -n "$scratch_prereg" ]; then shard_resume=$(python3 -c "$read_key" < "$scratch_prereg"); else shard_resume=$(git -C "$root" show "$commit:$prereg" | python3 -c "$read_key"); fi
  if [ "$shard_resume" = refused ] && { [ "$resume" -eq 1 ] || [[ " ${extra[*]-} " == *" --resume "* ]] || [ -f "$dest/results/shard.json" ] || [ -n "$(jq1 launched_at)" ]; }; then
    echo "run-shard (ubicloud): run $run_id's preregistration sets shard_resume refused: an interrupted shard ends its cell as incomplete and is never resumed or relaunched into $dest (merge with scripts/merge-shards.ts --partial --vm-lost <cell>)" >&2; exit 2
  fi
  # A VM this dest launched and never cleaned up may still be running under its lease; a new launch would overwrite shard-vm.json and lose track of it.
  if [ -f "$dest/shard-vm.json" ]; then
    live=$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); print(d['vm'] if d.get('vm') and d.get('cleanup') != 'done' else '')" "$dest/shard-vm.json" 2>/dev/null) || live="unreadable shard-vm.json"
    if [ -n "$live" ]; then
      echo "run-shard (ubicloud): refused: $dest/shard-vm.json names a VM ($live) whose cleanup is not done, so it may still be running and spending its lease; a new launch would overwrite shard-vm.json and lose track of it, and a --resume would upload a ledger that can miss spend since the last mid-run pull. Run --attach first: it pulls the results and the ledger at teardown, downs the VM and records cleanup done, and then a launch or a --resume can go ahead. The attach: scripts/ubicloud/run-shard.sh --attach --dest $dest. Only if the attach cannot reach the VM and the project's VM list (every owner) no longer shows it, move $dest/shard-vm.json aside. The list: bash $runner list" >&2
      exit 2
    fi
  fi
  # A --resume uploads <dest>/results with its ledger, which is complete only after a teardown pull (cleanup "done"); a
  # mid-run pull can be up to one replicate interval stale, so the resumed shard would start under its cap by that much.
  if [ "$resume" -eq 1 ]; then
    resume_cleanup=$(python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get('cleanup') or 'not recorded')" "$dest/shard-vm.json" 2>/dev/null) || resume_cleanup="no readable $dest/shard-vm.json"
    if [ "$resume_cleanup" != done ]; then
      echo "run-shard (ubicloud): refused: --resume needs $dest/shard-vm.json with cleanup \"done\" (here: $resume_cleanup), so the uploaded ledger is the one the teardown pull brought back and not a mid-run pull that can miss spend. Run --attach first when shard-vm.json names the VM: scripts/ubicloud/run-shard.sh --attach --dest $dest. Without shard-vm.json this dest cannot say which VM ran or whether it is gone; find it in <replicate-to>/vm-map.jsonl, and do not resume from here" >&2
      exit 2
    fi
    # A settled launch counts only what it metered against fanout.sh's stage_cap_usd; a --resume reopens its whole lease,
    # and only fanout.sh (which sets UBI_STAGE_CHECKED) checks that against the cap. qm-driver checks in stage_ledger.py.
    # A leases.jsonl that exists but cannot be read is refused too, as fanout.sh refuses it; only a missing one passes, and
    # any exit but 0 (a crash included) refuses.
    if [ "$workload" != qm-driver ] && [ "${UBI_STAGE_CHECKED:-}" != 1 ]; then
      guard_rc=0
      python3 - "$dest/leases.jsonl" <<'PY' || guard_rc=$?
import json, sys
try: rows = [json.loads(l) for l in open(sys.argv[1]) if l.strip()]
except FileNotFoundError: sys.exit(0)
except (OSError, ValueError): sys.exit(3)
if not all(isinstance(e, dict) for e in rows): sys.exit(3)
reopens = False
for e in rows:
    if e.get('settled'): reopens = True
    elif e.get('launched_at'): reopens = False
sys.exit(2 if reopens else 0)
PY
      case $guard_rc in
        0) ;;
        2) echo "run-shard (ubicloud): refused: the last launch into $dest was settled at what it metered, so a --resume reopens its whole lease, and only fanout.sh checks that against stage_cap_usd; resume it with fanout.sh --resume and the manifest that names this shard" >&2; exit 2 ;;
        *) echo "run-shard (ubicloud): refused: $dest/leases.jsonl cannot be read, so whether this --resume reopens a settled lease is not known; fix or restore it, or resume with fanout.sh --resume, which refuses it too" >&2; exit 2 ;;
      esac
    fi
  fi
  # 2. a clean detached checkout at $commit (created BEFORE gates so selftest checks the pinned commit when present)
  pre_launch_probe_ran=0
  pre_vm_settled=0
  ctl_spent_before="0"

  # Helper: settle a pre-VM reservation in BOTH stage-ledger.jsonl (qm-driver) and dest/leases.jsonl (when recorded there)
  # so fanout.sh never overwrites a metered pre-VM failure with a $0 release.
  settle_pre_vm_reservation() {
    local usd=$1 why=$2
    [ "$resume" -eq 0 ] || return 0
    [ "${UBI_STAGE_CHECKED:-0}" != 1 ] || return 0
    [ -n "${UBI_LEASE_RESERVATION:-}" ] || return 0
    [ "$pre_vm_settled" -eq 0 ] || return 0
    pre_vm_settled=1
    if [ "$workload" = qm-driver ] && [ -n "$replicate_to" ]; then
      python3 "$here/stage_ledger.py" settle "$replicate_to" "$dest" "$UBI_LEASE_RESERVATION" "$usd" "$why" || true
    fi
    python3 - "$dest/leases.jsonl" "$UBI_LEASE_RESERVATION" "$usd" "$why" <<'PY' || true
import json, os, sys, time
p, rid, usd_s, why = sys.argv[1:5]
if not os.path.isfile(p): sys.exit(0)
try: rows = [json.loads(l) for l in open(p) if l.strip()]
except (OSError, ValueError): sys.exit(0)
mine = [e for e in rows if isinstance(e, dict) and e.get('reservation') == rid]
if not mine or any(e.get('launched_at') or e.get('released') or e.get('settled') for e in mine): sys.exit(0)
row = {
    'reservation': rid,
    'lease_usd': mine[0].get('lease_usd'),
    'resume': False,
    'settled': True,
    'settled_usd': round(float(usd_s), 6),
    'settled_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
    'reason': why,
    'by': 'run-shard.sh',
}
with open(p, 'a') as f:
    f.write(json.dumps(row) + '\n')
PY
  }

  # Helper: read exact committed spend from a controller SQLite preflight ledger (fail-closed if unreadable or unmerged -wal).
  read_preflight_sqlite_usd() {
    python3 - "$1" <<'PY'
import os, sqlite3, sys, urllib.parse
p = sys.argv[1]
if not os.path.isfile(p):
    print('0')
    sys.exit(0)
if os.path.exists(p + '-wal') and os.path.getsize(p + '-wal') > 0:
    sys.exit('unmerged -wal on %s' % p)
try:
    db = sqlite3.connect('file:%s?mode=ro' % urllib.parse.quote(p), uri=True)
    spent = float(db.execute('SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) FROM entries').fetchone()[0])
    db.close()
except sqlite3.Error as e:
    sys.exit('unreadable %s (%s)' % (p, e))
print('%.6f' % round(spent, 6))
PY
  }

  # Helper: settle this launch's delta controller probe spend on pre-VM exits (before runner up creates a VM) for
  # standalone runs; once a VM is created, launched=0 holds the reservation fail-closed so VM cost is never discarded.
  settle_unlaunched_probe() {
    local why=$1 after delta
    [ "$resume" -eq 0 ] && [ "${UBI_STAGE_CHECKED:-0}" != 1 ] && [ -n "${UBI_LEASE_RESERVATION:-}" ] && [ "$pre_vm_settled" -eq 0 ] || return 0
    if after=$(read_preflight_sqlite_usd "$dest/preflight-api-ledger.sqlite" 2>/dev/null); then
      delta=$(python3 -c 'import sys; print("%.6f" % round(max(0.0, float(sys.argv[1]) - float(sys.argv[2])), 6))' "$after" "${ctl_spent_before:-0}")
      settle_pre_vm_reservation "$delta" "$why"
    else
      echo "run-shard (ubicloud): WARNING: $dest/preflight-api-ledger.sqlite is unreadable or has an unmerged -wal; reservation $UBI_LEASE_RESERVATION is NOT settled and remains counted in full" >&2
    fi
  }

  scratch=$(mktemp -d "${TMPDIR:-/tmp}/he-ubi-shard.XXXXXX")
  trap 'if [ "${launched:-0}" -eq 0 ] && [ "${pre_launch_probe_ran:-0}" -eq 1 ]; then settle_unlaunched_probe "pre-launch exit before VM launch"; fi; rm -rf "$scratch"' EXIT
  git clone -q --no-checkout "$root" "$scratch/harness-evals"
  git -C "$scratch/harness-evals" checkout -q --detach "$commit"
  [ -z "$(git -C "$scratch/harness-evals" status --porcelain)" ] || { echo "run-shard (ubicloud): the scratch checkout at $commit is not clean" >&2; exit 3; }

  # Refuse a damaged controller checkout (missing package.json while the pinned commit has package.json) so gates never
  # silently skip on a real repo; synthetic unit-test repos without package.json in either checkout stay unaffected.
  has_repo_pkg=0
  if [ -f "$root/package.json" ] || [ -f "$scratch/harness-evals/package.json" ]; then
    has_repo_pkg=1
    [ -f "$root/package.json" ] || { echo "run-shard (ubicloud): HE-EVAL-001 refused: controller checkout $root lacks package.json while pinned commit $commit has one. Nothing was created" >&2; exit 2; }
  fi

  # R152 mandatory pre-fleet fail-closed gate 1 (keyless planted-bug selftest, $0 API) BEFORE any stage-ledger launch
  # or Ubicloud VM creation — runs on --install-check too because install-check still boots a billable VM.
  # Always tests the clean detached $scratch checkout at $commit (never trusting dirty working-tree edits in $root)
  # AND enforces the full 5-suite selftest from $root whenever an older pinned commit lacks all 5 suites.
  if [ "$has_repo_pkg" -eq 1 ]; then
    [ -f "$root/scripts/eval-rigor/selftest.ts" ] || { echo "run-shard (ubicloud): HE-EVAL-001 refused: $root/scripts/eval-rigor/selftest.ts is missing. Nothing was created" >&2; exit 2; }
    mkdir -p "$dest"
    need_root_selftest=1
    if [ -f "$scratch/harness-evals/scripts/eval-rigor/selftest.ts" ] && [ -f "$scratch/harness-evals/package.json" ]; then
      selftest_linked_nm=0
      if [ ! -e "$scratch/harness-evals/node_modules" ] && [ -d "$root/node_modules" ]; then
        ln -s "$root/node_modules" "$scratch/harness-evals/node_modules"
        selftest_linked_nm=1
      fi
      selftest_rc=0
      (cd "$scratch/harness-evals" && bun scripts/eval-rigor/selftest.ts --json --out "$dest/preflight-selftest.json" >/dev/null) || selftest_rc=$?
      if [ "$selftest_linked_nm" -eq 1 ]; then rm -f "$scratch/harness-evals/node_modules"; fi
      [ -z "$(git -C "$scratch/harness-evals" status --porcelain)" ] || { echo "run-shard (ubicloud): the scratch checkout at $commit became dirty during selftest" >&2; exit 3; }
      [ "$selftest_rc" -eq 0 ] || { echo "run-shard (ubicloud): HE-EVAL-001 refused: keyless planted-bug selftest at pinned commit $commit failed ($dest/preflight-selftest.json). Nothing was created" >&2; exit 2; }
      if python3 - "$dest/preflight-selftest.json" <<'PY'
import json, sys
try:
    rep = json.load(open(sys.argv[1]))
except Exception:
    sys.exit(1)
suites = set(rep.get('suites') or [])
required = {'sandbox-hygiene', 'lane-matrix', 'proxy-reservation', 'shard-cap-stop', 'decoy-checks'}
passed = (rep.get('verdict') == 'pass') or (rep.get('ok') is True)
sys.exit(0 if passed and required.issubset(suites) else 1)
PY
      then
        need_root_selftest=0
      else
        cp "$dest/preflight-selftest.json" "$dest/preflight-selftest-commit.json" 2>/dev/null || true
      fi
    fi
    if [ "$need_root_selftest" -eq 1 ]; then
      selftest_rc=0
      (cd "$root" && bun scripts/eval-rigor/selftest.ts --json --out "$dest/preflight-selftest.json" >/dev/null) || selftest_rc=$?
      [ "$selftest_rc" -eq 0 ] || { echo "run-shard (ubicloud): HE-EVAL-001 refused: keyless 5-suite planted-bug selftest failed ($dest/preflight-selftest.json). Nothing was created" >&2; exit 2; }
    fi
  fi

  # A qm-driver launch counts against its stage's preregistered cap in <replicate-to>/stage-ledger.jsonl, whatever its dest
  # (stage_ledger.py): check and reserve BEFORE live API probes so a full stage sends zero paid probes.
  if [ "$workload" = qm-driver ]; then
    [ -n "$replicate_to" ] || { echo "run-shard (ubicloud): --workload qm-driver needs --replicate-to (or UBI_REPLICATE_TO): the stage ledger, which counts every launch of a stage whatever its dest, lives there" >&2; exit 2; }
    UBI_LEASE_RESERVATION=$(python3 "$here/stage_ledger.py" launch "$root" "$commit" "$prereg" "$replicate_to" "$dest" "$lease" "$resume" "${UBI_LEASE_RESERVATION:-}" ${extra[@]+"${extra[@]}"}) || exit 2
  fi

  # Verify the pinned commit holds the launch script and --pre-smoke before any paid probe or VM call.
  if [ ! -f "$scratch/harness-evals/scripts/run-shard.sh" ]; then
    settle_pre_vm_reservation "0" "refused: commit lacks scripts/run-shard.sh"
    echo "run-shard (ubicloud): $commit has no scripts/run-shard.sh; a shard runs the preregistration commit's own script" >&2; exit 2
  fi
  if [ -n "$pre_smoke" ] && [ ! -f "$scratch/harness-evals/$pre_smoke" ]; then
    settle_pre_vm_reservation "0" "refused: commit lacks --pre-smoke $pre_smoke"
    echo "run-shard (ubicloud): --pre-smoke $pre_smoke is not in the repository at $commit" >&2; exit 2
  fi

  # R152 mandatory pre-fleet fail-closed gate 2 (1-call live provider API key/quota preflight) BEFORE creating any VM.
  # Fresh runs debit this launch's controller probe spend from the VM lease ($vm_lease = $lease - this_launch_ctl_spent)
  # so total spend never exceeds the shard lease. Resumes join an open run in $dest/results/ledger.sqlite directly when
  # headroom permits (uploaded to the VM below) and preserve its exact lease amount so BudgetRun.openLease stays consistent.
  vm_lease=$lease
  api_fake_harbor=0
  if [ "$workload" = frontier-harbor ]; then
    api_has_fake=0
    api_has_fake_scope=0
    for ((ei=0; ei<${#extra[@]}; ei++)); do
      case "${extra[$ei]}" in
        --fake-upstream) api_has_fake=1 ;;
        --uncounted|--uncounted=*|--canary-spec|--canary-spec=*) api_has_fake_scope=1 ;;
      esac
    done
    [ "$api_has_fake" -eq 1 ] && [ "$api_has_fake_scope" -eq 1 ] && api_fake_harbor=1
  fi
  if [ "$install_check" -eq 0 ] && [ "$api_fake_harbor" -eq 0 ] && [ "$has_repo_pkg" -eq 1 ] && [ "$shard_harnesses" != cursor ]; then
    if [ ! -f "$root/scripts/eval-rigor/api-preflight.ts" ]; then
      settle_pre_vm_reservation "0" "HE-EVAL-002 missing api-preflight.ts"
      echo "run-shard (ubicloud): HE-EVAL-002 refused: $root/scripts/eval-rigor/api-preflight.ts is missing. Nothing was created" >&2; exit 2
    fi
    mkdir -p "$dest"
    api_gemini_route=native
    api_qm_models_raw=""
    api_qm_stage=""
    api_qm_run_id=""
    for ((ei=0; ei<${#extra[@]}; ei++)); do
      if [ "${extra[$ei]}" = "--gemini-cli-route" ] && [ $((ei + 1)) -lt ${#extra[@]} ]; then
        api_gemini_route=${extra[$((ei + 1))]}
      elif [ "${extra[$ei]}" = "--models" ] && [ $((ei + 1)) -lt ${#extra[@]} ]; then
        api_qm_models_raw=${extra[$((ei + 1))]}
      elif [[ "${extra[$ei]}" == --models=* ]]; then
        api_qm_models_raw=${extra[$ei]#--models=}
      elif [ "${extra[$ei]}" = "--stage" ] && [ $((ei + 1)) -lt ${#extra[@]} ]; then
        api_qm_stage=${extra[$((ei + 1))]}
      elif [ "${extra[$ei]}" = "--run-id" ] && [ $((ei + 1)) -lt ${#extra[@]} ]; then
        api_qm_run_id=${extra[$((ei + 1))]}
      fi
    done
    api_prereg=$(mktemp)
    printf '%s' "$prereg_text" > "$api_prereg"
    api_target_args=()
    if [ "$workload" = qm-driver ] && [ -n "$api_qm_models_raw" ]; then
      api_qm_judged=0
      case "$api_qm_stage:$api_qm_run_id" in
        main:qm-s1-edition-2026-11-main|forced:qm-s1-edition-2026-11-forced) api_qm_judged=1 ;;
      esac
      api_qm_resolved=$(python3 - "$api_qm_models_raw" "$api_prereg" "$api_qm_judged" <<'PY'
import json, sys
raw = [x.strip() for x in sys.argv[1].split(',') if x.strip()]
judged = sys.argv[3] == '1'
try: doc = json.load(open(sys.argv[2]))
except Exception: doc = {}
design_models = [m for m in (doc.get('models') or []) if isinstance(m, str) and ':' in m]
alias_prefix = {'opus': 'anthropic:', 'sol': 'openai:'}
alias_default = {'opus': 'anthropic:claude-opus-5-5', 'sol': 'openai:gpt-6.1-sol'}
out = []
for tok in raw:
    if ':' in tok:
        out.append(tok)
    elif tok in alias_prefix:
        matched = [m for m in design_models if m.startswith(alias_prefix[tok])]
        out.extend(matched if matched else [alias_default[tok]])
    else:
        sys.exit('unknown qm-driver --models entry: %s' % tok)
# Main/forced edition stages run BOTH pinned primary (Anthropic) and secondary (OpenAI) plan judges in vm-shard.sh.
if judged:
    out.extend((alias_default['opus'], alias_default['sol']))
print(','.join(dict.fromkeys(out)))
PY
      ) || {
        rm -f "$api_prereg"
        settle_pre_vm_reservation "0" "HE-EVAL-002 invalid qm-driver --models"
        echo "run-shard (ubicloud): HE-EVAL-002 refused: invalid qm-driver --models '$api_qm_models_raw'. Nothing was created" >&2; exit 2
      }
      rm -f "$api_prereg"
      api_prereg=""
      api_target_args=(--models "$api_qm_resolved")
    else
      api_target_args=(--prereg "$api_prereg")
      if [ "$workload" != qm-driver ]; then api_target_args+=(--cells "$cells"); fi
    fi

    # Snapshot prior controller preflight spend BEFORE probing so per-launch settlement and fresh VM lease deduction
    # account strictly for this launch's probe delta (and fail closed if the existing SQLite ledger is unreadable).
    ctl_spent_before=$(read_preflight_sqlite_usd "$dest/preflight-api-ledger.sqlite") || {
      [ -z "$api_prereg" ] || rm -f "$api_prereg"
      echo "run-shard (ubicloud): HE-EVAL-002 refused: cannot read $dest/preflight-api-ledger.sqlite before API preflight. Nothing was created" >&2; exit 2
    }

    # Determine whether a --resume can join an open run directly inside $dest/results/ledger.sqlite.
    api_ledger_args=(--ledger "$dest/preflight-api-ledger.sqlite")
    api_max_budget=$lease
    resume_joined=0
    resume_run_budget=""
    prev_recorded_lease=""
    r_mode="none"
    r_vm_committed="0"
    if [ "$resume" -eq 0 ] && [ "${UBI_STAGE_CHECKED:-0}" = 1 ]; then
      api_max_budget=$(python3 -c 'import sys; print("%.6f" % max(0.0, round(float(sys.argv[1]) - float(sys.argv[2]), 6)))' "$lease" "$ctl_spent_before")
    fi
    if [ "$resume" -eq 1 ]; then
      prev_recorded_lease=$(jq1 lease_usd 2>/dev/null || true)
      if [ -f "$dest/results/ledger.sqlite" ]; then
        resume_info=$(python3 - "$dest/results/ledger.sqlite" "$lease" "$ctl_spent_before" "$prev_recorded_lease" <<'PY'
import os, sqlite3, sys, urllib.parse
p, lease, prior_ctl = sys.argv[1], float(sys.argv[2]), float(sys.argv[3])
prev = float(sys.argv[4]) if sys.argv[4] else None
if os.path.exists(p + '-wal') and os.path.getsize(p + '-wal') > 0:
    sys.exit('unmerged -wal on %s' % p)
db = sqlite3.connect('file:%s?mode=ro' % urllib.parse.quote(p), uri=True)
rows = db.execute('SELECT run_id, budget_usd, committed_usd FROM runs WHERE finished_at IS NULL ORDER BY rowid DESC').fetchall()
total_vm_committed = float(db.execute('SELECT COALESCE(SUM(COALESCE(actual_usd, reserved_usd)), 0) FROM entries').fetchone()[0])
db.close()
if len(rows) == 1:
    rid, budget, committed = rows[0][0], float(rows[0][1]), float(rows[0][2])
    rem = max(0.0, budget - committed)
    growing = (prev is not None and lease > prev + 1e-6) or (prev is None and lease > budget + prior_ctl + 1e-4)
    if rem > 1e-6 and not growing:
        print('join\t%s\t%.6f\t%.6f\t%.6f' % (rid, budget, rem, total_vm_committed))
    elif growing:
        avail = max(0.0, round(lease - total_vm_committed - prior_ctl, 6))
        print('grow\t%s\t%.6f\t%.6f\t%.6f' % (rid, budget, avail, total_vm_committed))
    else:
        avail = max(0.0, round(lease - total_vm_committed - prior_ctl, 6))
        print('exhausted\t%s\t%.6f\t%.6f\t%.6f' % (rid, budget, avail, total_vm_committed))
else:
    avail = max(0.0, round(lease - total_vm_committed - prior_ctl, 6))
    print('none\t-\t-\t%.6f\t%.6f' % (avail, total_vm_committed))
PY
        ) || {
          [ -z "$api_prereg" ] || rm -f "$api_prereg"
          echo "run-shard (ubicloud): HE-EVAL-002 refused: cannot inspect $dest/results/ledger.sqlite before resume preflight. Nothing was created" >&2; exit 2
        }
        IFS=$'\t' read -r r_mode r_id r_budget r_avail r_vm_committed <<< "$resume_info"
        if [ "$r_mode" = "join" ]; then
          api_ledger_args=(--ledger "$dest/results/ledger.sqlite" --join-run-id "$r_id")
          api_max_budget=$r_budget
          resume_joined=1
          resume_run_budget=$r_budget
        else
          api_max_budget=$r_avail
        fi
      else
        api_max_budget=$(python3 -c 'import sys; print("%.6f" % max(0.0, round(float(sys.argv[1]) - float(sys.argv[2]), 6)))' "$lease" "$ctl_spent_before")
      fi
    fi

    pre_launch_probe_ran=1
    api_rc=0
    (cd "$root" && bun scripts/eval-rigor/api-preflight.ts --forbid-base-url-override ${api_target_args[@]+"${api_target_args[@]}"} --gemini-cli-route "$api_gemini_route" "${api_ledger_args[@]}" --max-budget-usd "$api_max_budget" --json --out "$dest/preflight-api.json" >/dev/null) || api_rc=$?
    [ -z "$api_prereg" ] || rm -f "$api_prereg"
    if [ "$api_rc" -ne 0 ]; then
      settle_unlaunched_probe "HE-EVAL-002 api preflight exited $api_rc"
      echo "run-shard (ubicloud): HE-EVAL-002 refused: live provider API key/quota preflight exited $api_rc ($dest/preflight-api.json). Nothing was created" >&2; exit 2
    fi

    # Deduct this launch's controller preflight spend from the VM lease on fresh launches (or cumulative ctl spend on
    # non-joined resumes) so total spend across controller preflight + VM never exceeds the authorized shard lease $lease.
    ctl_spent_after=$(read_preflight_sqlite_usd "$dest/preflight-api-ledger.sqlite") || {
      echo "run-shard (ubicloud): HE-EVAL-002 refused: cannot read $dest/preflight-api-ledger.sqlite after API preflight; nothing was created" >&2; exit 2
    }
    this_launch_ctl_spent=$(python3 -c 'import sys; print("%.6f" % round(max(0.0, float(sys.argv[1]) - float(sys.argv[2])), 6))' "$ctl_spent_after" "$ctl_spent_before")
    if [ "$resume_joined" -eq 1 ] && [ -n "$resume_run_budget" ]; then
      vm_lease=$(python3 - "$lease" "$prev_recorded_lease" "$resume_run_budget" "$ctl_spent_after" <<'PY'
import sys
lease = float(sys.argv[1])
prev = float(sys.argv[2]) if sys.argv[2] else None
run_budget = float(sys.argv[3])
ctl_spent = float(sys.argv[4])
if (prev is not None and abs(lease - prev) <= 1e-6) or (prev is None and abs(lease - (run_budget + ctl_spent)) <= 1e-4):
    rem = run_budget
else:
    rem = round(lease - ctl_spent, 6)
if rem <= 1e-6:
    sys.exit('controller preflight spend $%.6f exhausted shard lease $%.6f' % (ctl_spent, lease))
print('%.6f' % rem)
PY
      ) || {
        echo "run-shard (ubicloud): HE-EVAL-002 refused: controller preflight spend exhausted shard lease \$$lease. Nothing was created" >&2; exit 2
      }
    else
      if [ "$resume" -eq 1 ] && [ "$r_mode" != "grow" ]; then
        deduct_usd=$(python3 -c 'import sys; print("%.6f" % round(float(sys.argv[1]) + float(sys.argv[2]), 6))' "$r_vm_committed" "$ctl_spent_after")
      else
        deduct_usd=$([ "$resume" -eq 0 ] && [ "${UBI_STAGE_CHECKED:-0}" != 1 ] && echo "$this_launch_ctl_spent" || echo "$ctl_spent_after")
      fi
      vm_lease=$(python3 - "$lease" "$deduct_usd" <<'PY'
import sys
lease, ctl_spent = float(sys.argv[1]), float(sys.argv[2])
rem = round(lease - ctl_spent, 6)
if rem <= 1e-6:
    sys.exit('controller preflight spend $%.6f exhausted shard lease $%.6f' % (ctl_spent, lease))
print('%.6f' % rem)
PY
      ) || {
        settle_unlaunched_probe "HE-EVAL-002 controller preflight exhausted shard lease"
        echo "run-shard (ubicloud): HE-EVAL-002 refused: controller preflight spend (\$$deduct_usd) exhausted shard lease \$$lease. Nothing was created" >&2; exit 2
      }
    fi
  fi

  log "shard $name: commit $commit, run $run_id, cells $cells, lease \$$lease, ${scratch_prereg:+scratch }preregistration $prereg, $size${location:+ in $location}, dest $dest"

  # 3. the VM
  up_args=(-s "$size")
  [ -z "$location" ] || up_args+=(-l "$location")
  [ -z "$storage" ] || up_args+=(-S "$storage")
  t_create=$(now)
  vm=$(bash "$runner" up "${up_args[@]}" 2> >(stamp | tee -a "$dest/lane.log" >&2)) || { log "VM creation failed"; exit 3; }
  [ -n "$vm" ] || { log "VM creation returned no name"; exit 3; }
  t_ready=$(now)
  rm -f "$dest/exit"
  trap 'teardown; [ "$no_run" -eq 0 ] || exit 3' EXIT
  trap 'exit 130' INT TERM HUP QUIT
  location=$(sed -n 's/^LOCATION=//p' "${UBI_RUNNER_STATE:-${XDG_STATE_HOME:-$HOME/.local/state}/ubi-runner}/$vm/env" | tr -d "'" || true)
  jset "name=\"$name\"" "vm=\"$vm\"" "size=\"$size\"" "location=\"$location\"" "owner=\"$(bash "$runner" owner)\"" "commit=\"$commit\"" "run_id=\"$run_id\"" "cells=\"$cells\"" "lease_usd=$lease" "vm_lease_usd=$vm_lease" "prereg=\"$prereg\"" "scratch_prereg=$([ -n "$scratch_prereg" ] && echo true || echo false)" "sealed=$([ "$sealed" -eq 1 ] && echo true || echo false)" "workload=\"$workload\"" "install_check=$([ "$install_check" -eq 1 ] && echo true || echo false)" "created_at=\"$(date -u -d @$t_create +%Y-%m-%dT%H:%M:%SZ)\"" "created_epoch=$t_create" "ready_at=\"$(date -u -d @$t_ready +%Y-%m-%dT%H:%M:%SZ)\"" "dest=\"$dest\"" "cleanup=\"pending\"" "cleanup_reason=null"
  map_event created
  log "VM $vm ready in $(( t_ready - t_create ))s; $dest/shard-vm.json records it (run-shard.sh --attach --dest $dest rejoins it)"
  deadline=$(( t_start + timeout_h * 3600 ))
  cap_deadline

  t_sync0=$(now)
  prestart sync bash "$runner" sync "$vm" "$scratch/harness-evals" work/harness-evals 2> >(stamp | tee -a "$dest/lane.log" >&2) || { log "sync failed"; exit 3; }
  rm -rf "$scratch"
  vssh 'mkdir -p ~/shard/bin && cat > ~/shard/bin/provider-keys.sh' < "$here/provider-keys.sh"
  for f in bootstrap.sh vm-shard.sh smoke-lease.ts; do vssh "cat > ~/shard/bin/$f" < "$here/$f"; done
  [ ! -f "$here/apt-mirror.sh" ] || vssh "cat > ~/shard/bin/apt-mirror.sh" < "$here/apt-mirror.sh"
  [ -z "$scratch_prereg" ] || vssh 'cat > ~/shard/prereg.json' < "$scratch_prereg"
  t_sync1=$(now)
  t_boot0=$(now)
  log "bootstrap (Docker, Bun at ci.yml's pin, Node, python3, jq)"
  if ! prestart bootstrap bash "$runner" ssh "$vm" "cd $repo_dir && bash -l ~/shard/bin/bootstrap.sh" 2>&1 | stamp | tee -a "$dest/lane.log" >&2; then log "bootstrap failed"; exit 3; fi
  t_boot1=$(now)
  log "bootstrap done in $(( t_boot1 - t_boot0 ))s"

  # 3b. the --pre-smoke check, before any key reaches the VM; a failure ends the lane before the smoke (exit 4)
  if [ -n "$pre_smoke" ]; then
    log "pre-smoke: bash $pre_smoke (keyless, before the keys, the smoke and the shard)"
    pre_rc=0
    prestart pre-smoke bash "$runner" ssh "$vm" "cd $repo_dir && bash -l $(printf %q "$pre_smoke")" < /dev/null 2>&1 | stamp | tee -a "$dest/lane.log" >&2 || pre_rc=$?
    if [ "$pre_rc" -ne 0 ]; then rc=4; log "pre-smoke $pre_smoke failed (exit $pre_rc); no smoke and no trial ran"; exit 4; fi
    log "pre-smoke $pre_smoke passed"
  fi

  # 4. a sealed shard's root and receipt, streamed straight to ~/sealed (outside the checkout); no local staging copy
  if [ "$sealed" -eq 1 ]; then
    log "sealed: uploading $sealed_root to ~/sealed/root and $opening_receipt (sha256 $(sha256sum "$opening_receipt" | cut -d' ' -f1)) to ~/sealed/opening-receipt.json"
    # tar and the remote unpack can name an archive member (a sealed task path), so their diagnostics go to <dest>/sealed-upload.log, which cleanup.ts removes
    tar -C "$sealed_root" -czf - . 2>>"$dest/sealed-upload.log" | bash "$runner" unpack "$vm" sealed/root >>"$dest/sealed-upload.log" 2>&1 || { log "sealed upload failed; its diagnostics are in $dest/sealed-upload.log (custody only)"; exit 3; }
    vssh 'mkdir -p ~/sealed && cat > ~/sealed/opening-receipt.json' < "$opening_receipt" >>"$dest/sealed-upload.log" 2>&1 || { log "sealed receipt upload failed; its diagnostics are in $dest/sealed-upload.log (custody only)"; exit 3; }
  fi

  # 4b. the Lane B bridge's pinned checkout and arm tars (--workload gstack-laneb), streamed to ~/laneb; no key is in them
  if [ "$workload" = gstack-laneb ]; then
    laneb_arms=$(printf '%s\n' none placebo ${cells//,/ } | sed 's/.*\.//' | sort -u | sed 's#^#arms/#; s#$#.tar.gz#' | tr '\n' ' ')
    laneb_parts=(gstack-evals $laneb_arms)
    [ ! -d "$laneb_root/terminal-bench-2" ] || laneb_parts+=(terminal-bench-2)
    log "laneb: uploading $laneb_root (${laneb_parts[*]}) to ~/laneb"
    # shellcheck disable=SC2086
    tar -C "$laneb_root" -czf - --exclude=gstack-evals/.git "${laneb_parts[@]}" 2>>"$dest/lane.log" | bash "$runner" unpack "$vm" laneb >>"$dest/lane.log" 2>&1 || { log "laneb upload failed"; exit 3; }
  fi

  # 4b2. the gstack bundle (--gstack-bundle), streamed to ~/shard/gstack-bundle/; no key is in it
  if [ -n "$gstack_bundle" ]; then
    log "gstack bundle: uploading $(basename "$gstack_bundle") (sha256 $(sha256sum "$gstack_bundle" | cut -d' ' -f1)) to ~/shard/gstack-bundle"
    vssh "mkdir -p ~/shard/gstack-bundle && cat > ~/shard/gstack-bundle/$(basename "$gstack_bundle")" < "$gstack_bundle" >>"$dest/lane.log" 2>&1 || { log "gstack bundle upload failed"; exit 3; }
  fi

  # 4c. the skill-resolver kit, the musl resolver build and the cells' inputs (--skill-root), streamed to ~/skill-root; no key is in them
  if [ -n "$skill_root" ]; then
    skill_parts=(kit gbrain-linux-x64-musl inputs) skill_tar=-czf
    [ -e "$skill_root/kit" ] || skill_parts=(inputs) skill_tar=-czhf
    log "skill: uploading $skill_root (${skill_parts[*]}) to ~/skill-root"
    tar -C "$skill_root" "$skill_tar" - "${skill_parts[@]}" 2>>"$dest/lane.log" | bash "$runner" unpack "$vm" skill-root >>"$dest/lane.log" 2>&1 || { log "skill root upload failed"; exit 3; }
    extra+=(--skill-root "$remote_home/skill-root")
  fi

  # 5. the keys, over SSH only, into a 0600 file the launcher reads and deletes. Only the model keys go (provider_keys in
  # provider-keys.sh, each one that is set here); the custody identity (a file in the project-user drive, never in the environment) never
  # reaches the VM, which gets the opened plaintext and never decrypts.
  # The frontier Harbor install check is keyless: the file is written empty.
  # A Cursor shard (only ever the keyless rehearsal, step 5) gets no key either, and CURSOR_API_KEY goes to no VM.
  # GEMINI_API_KEY goes only to a shard with a google: cell model on the native google route (shard_keys; the route is
  # vm-run.sh's --gemini-cli-route after --, native unless it says openrouter-fallback).
  gemini_route=native
  for i in "${!extra[@]}"; do [ "${extra[$i]}" != --gemini-cli-route ] || gemini_route=${extra[$((i + 1))]:-}; done
  { [ "$install_check" -eq 1 ] || [ "$shard_harnesses" = cursor ] || for k in $(shard_keys "$shard_models" "$gemini_route"); do if [ -n "${!k:-}" ]; then printf 'export %s=%q\n' "$k" "${!k}"; fi; done; } | vssh 'umask 077 && cat > ~/.ubirun-env'

  if [ "$resume" -eq 1 ]; then
    log "resume: uploading $dest/results (without harness state and workspaces) to the VM"
    resume_tar=(tar -C "$dest" -czf - --exclude='results/trials/*/*/*/state' --exclude='results/trials/*/*/*/workspace' --exclude='results/shard-vm.json' results)
    if [ "$sealed" -eq 1 ]; then
      # sealed raw results: a tar diagnostic names a trial path, which carries a task id
      "${resume_tar[@]}" 2>>"$dest/sealed-upload.log" | bash "$runner" unpack "$vm" shard >>"$dest/sealed-upload.log" 2>&1 || { log "resume upload failed; its diagnostics are in $dest/sealed-upload.log (custody only)"; exit 3; }
    else
      "${resume_tar[@]}" | bash "$runner" unpack "$vm" shard
    fi
  fi

  # 6. launch vm-shard.sh detached
  vm_args=(--commit "$commit" --prereg "$remote_prereg" --name "$name" --cells "$cells" --lease-usd "$vm_lease")
  [ -z "$smoke_lease" ] || vm_args+=(--smoke-lease-usd "$smoke_lease")
  [ -z "$smoke_concurrency" ] || vm_args+=(--smoke-concurrency "$smoke_concurrency")
  [ -z "$smoke_headroom" ] || vm_args+=(--smoke-headroom-usd "$smoke_headroom")
  [ -z "$smoke_task" ] || vm_args+=(--smoke-task "$smoke_task")
  [ "$smoke_first" -eq 0 ] || vm_args+=(--smoke-first-cell)
  [ "$smoke" -eq 1 ] || vm_args+=(--no-smoke)
  [ "$resume" -eq 0 ] || vm_args+=(--resume)
  [ -z "$amendment" ] || vm_args+=(--amendment "$amendment")
  [ "$embedded" -eq 0 ] || vm_args+=(--embedded)
  [ -z "$gbrain_image" ] || vm_args+=(--gbrain-image "$gbrain_image")
  [ "$sealed" -eq 0 ] || vm_args+=(--sealed-root "$remote_home/sealed/root" --opening-receipt "$remote_home/sealed/opening-receipt.json")
  [ "$workload" = harness ] || vm_args+=(--workload "$workload")
  [ "$install_check" -eq 0 ] || vm_args+=(--install-check)
  [ ${#extra[@]} -eq 0 ] || vm_args+=(-- "${extra[@]}")
  qargs=$(printf '%q ' "${vm_args[@]}")
  jset "launch_started_at=\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\""
  printf '#!/usr/bin/env bash\nset -u\ncd ~/shard\n. ~/.ubirun-env\nrm -f ~/.ubirun-env\nsetsid nohup bash -l ~/shard/bin/vm-shard.sh %s > ~/shard/vm-shard.out 2>&1 < /dev/null &\necho $! > ~/shard/pid\necho "launched pid $(cat ~/shard/pid)"\n' "$qargs" | vssh 'cat > ~/shard/bin/launch.sh'
  vssh 'bash ~/shard/bin/launch.sh && ! test -e ~/.ubirun-env && echo "key file deleted"' 2>&1 | stamp | tee -a "$dest/lane.log" >&2
  launched=1
  launched_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  jset "launched_at=\"$launched_at\""
  # The lease history fanout.sh sums against a stage cap: one line per launch, never rewritten (jset keeps only the latest).
  python3 -c 'import json, sys; p, lease, at, vm, res, rid = sys.argv[1:]; e = {"lease_usd": float(lease), "launched_at": at, "vm": vm, "resume": res == "1"}; e.update({"reservation": rid} if rid else {}); open(p, "a").write(json.dumps(e) + "\n")' "$dest/leases.jsonl" "$lease" "$launched_at" "$vm" "$resume" "${UBI_LEASE_RESERVATION:-}"
  [ "$workload" != qm-driver ] || python3 "$here/stage_ledger.py" record "$root" "$commit" "$prereg" "$replicate_to" "$dest" "$lease" "$resume" "${UBI_LEASE_RESERVATION:-}" "$launched_at" "$vm" ${extra[@]+"${extra[@]}"} ||
    log "WARNING: could not append this launch to $replicate_to/stage-ledger.jsonl; its reservation there still counts it"
  log "vm-shard.sh running detached on $vm; tail -f $dest/run-shard.log (and run.stdout.log, run.log, vm-shard.out)"
fi

# 7. poll: append new bytes of the VM's logs, until ~/shard/exit exists or the deadline passes (set when the VM was
# created, from this script's start; an --attach counts --timeout-hours from now)
if [ "$attach" -eq 1 ]; then
  deadline=$(( $(now) + timeout_h * 3600 ))
  cap_deadline
fi
fails=0 polls=0 last_count=-1 last_rep=$(now)
while :; do
  sleep "$poll"
  polls=$(( polls + 1 ))
  if [ "$workload" = gstack-laneb ]; then count_cmd='find ~/shard/results/laneb/jobs -mindepth 3 -maxdepth 3 -name result.json 2>/dev/null | wc -l'; elif [ "$install_check" -eq 1 ]; then count_cmd='wc -l < ~/shard/results/agents/trials.jsonl 2>/dev/null || echo 0'; else count_cmd="wc -l < ~/shard/results/$records 2>/dev/null || echo 0"; fi
  out=$(vssh "cat ~/shard/exit 2>/dev/null; echo \"::trials \$($count_cmd)\"" 2>/dev/null) || { fails=$(( fails + 1 )); [ $(( fails % 10 )) -eq 0 ] && log "WARNING: $fails consecutive SSH failures to $vm"; [ "$(now)" -lt "$deadline" ] || { log "timeout after $timeout_h h"; exit 3; }; continue; }
  fails=0
  for f in results/run-shard.log results/run.stdout.log results/run.log vm-shard.out; do
    local_f="$dest/$(basename "$f")"
    have=$(stat -c %s "$local_f" 2>/dev/null || echo 0)
    vssh "tail -c +$(( have + 1 )) ~/shard/$f 2>/dev/null" >> "$local_f" 2>/dev/null || true
  done
  count=${out##*::trials }
  if [ "$count" != "$last_count" ] || [ $(( polls % 20 )) -eq 0 ]; then
    # A sealed shard's log lines can name sealed tasks, so the controller prints only the count (docs/sealed-custody.md).
    # A Lane B shard's logs can name its tasks too, so it prints only the count of finished Harbor trials.
    if [ "$workload" = gstack-laneb ]; then log "poll: $count finished Harbor trials"; elif [ "$sealed" -eq 1 ]; then log "poll: $count trial lines"; elif [ "$workload" = frontier-harbor ]; then log "poll: $count trial lines, $(tail -1 "$dest/run.stdout.log" 2>/dev/null | cut -c1-160)"; elif [ "$workload" = qm-driver ]; then log "poll: $count turn records, $(tail -1 "$dest/run.stdout.log" 2>/dev/null | cut -c1-160)"; else log "poll: $count trial lines, $(tail -1 "$dest/run-shard.log" 2>/dev/null | cut -c1-160)"; fi
    last_count=$count
  fi
  code=$(printf '%s\n' "$out" | sed -n '1{/^::trials/!p}')
  if [ -n "$code" ]; then
    exited=1
    case $code in interrupted) rc=130 ;; *) rc=$code ;; esac
    log "the shard on $vm exited $rc"
    break
  fi
  if [ "$rep_s" -gt 0 ] && [ $(( $(now) - last_rep )) -ge "$rep_s" ]; then replicate; last_rep=$(now); fi
  [ "$(now)" -lt "$deadline" ] || { log "timeout after $timeout_h h; stopping the shard"; exit 3; }
done
exit "$rc"
