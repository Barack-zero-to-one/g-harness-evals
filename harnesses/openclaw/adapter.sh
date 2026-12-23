#!/usr/bin/env bash
# OpenClaw adapter. Protocol: docs/adapters.md. Exit 0 completed, 2 harness
# error, 3 model error, 124 wall clock.
#
#   run    one headless turn with `openclaw agent exec` on /workspace/instruction.md
#   serve  the multi-user entry: the world-MCP server is saved into the config
#          copy with `openclaw mcp set`, then every TurnRequest in HE_TURNS_DIR
#          becomes one `openclaw agent --local` turn in the session
#          agent:main:dm:<member> or agent:main:channel:<id>, all against the
#          same OPENCLAW_STATE_DIR, so OpenClaw's own session store and memory
#          decide what carries across conversations. HE_SESSION_SCOPE=turn
#          (the memoryless contrast cell, docs/adapters.md) keys every turn as
#          agent:main:turn:<NNNN> instead, so nothing carries between turns
#          except what OpenClaw's own memory files hold.
set -euo pipefail

# >>> stop supervisor: the same lines in every bash adapter (tests/adapter-stop.test.ts checks them)
# bash 5.2 drops a trap that fires while it parses a $(...), and under set -e the adapter then exits 2 instead of stopping
# (fixed in bash 5.3). As container PID 1, which is how every trial runs it, the adapter keeps the trap 'stopping=1' below
# and nothing here runs: no worker and no stop file, so a trial stops and survives in-container kills exactly as before.
# Anywhere else (the process harness, the keyless tests), the process that gets the signal runs this file again as a worker
# and only waits. Once the worker passes the line where the trap is set (HE_STOP_FILE.armed), the supervisor turns SIGTERM
# or SIGINT into the file HE_STOP_FILE, which he_stop_check copies into stopping; before it, the signal goes on to the
# worker. The supervisor sets its traps before it starts the worker, and a signal that comes before the worker can take it
# stays pending: the supervisor sends it again every 0.05 s until the worker exits or passes that line. The worker keeps
# the arguments, stdin, directory and environment of a plain run, with SIGINT and SIGQUIT not ignored, dies with the
# supervisor where setpriv is installed, and its exit code is the supervisor's. Two limits off PID 1: a signal sent to the
# whole process group also reaches the worker, which then ends as a run with no trap would, and without setpriv a SIGKILL
# of the supervisor leaves the worker running.
if [ "$$" -eq 1 ]; then
  unset HE_STOP_FILE HE_STOP_SUPERVISOR
elif [ -n "${HE_STOP_FILE:-}" ] && [ "${HE_STOP_SUPERVISOR:-}" = "$PPID" ]; then
  export -n HE_STOP_FILE HE_STOP_SUPERVISOR
else
  he_stop_dir=$(mktemp -d "${TMPDIR:-/tmp}/he-stop.XXXXXX"); case $he_stop_dir in /*) ;; *) he_stop_dir=$PWD/$he_stop_dir ;; esac
  HE_STOP_FILE=$he_stop_dir/stop; HE_STOP_SUPERVISOR=$$
  export HE_STOP_FILE HE_STOP_SUPERVISOR
  he_worker='' he_pending=''
  he_signal() {
    if [ -e "$HE_STOP_FILE.armed" ]; then he_pending=''; : > "$HE_STOP_FILE"; else he_pending=$1; [ -z "$he_worker" ] || kill -"$1" "$he_worker" 2>/dev/null || :; fi
  }
  trap 'he_signal TERM' TERM; trap 'he_signal INT' INT
  if setpriv --pdeathsig KILL true 2>/dev/null; then
    ( trap - INT QUIT; exec setpriv --pdeathsig KILL "$BASH" "${BASH_SOURCE[0]}" "$@" ) <&0 &
  else
    ( trap - INT QUIT; exec "$BASH" "${BASH_SOURCE[0]}" "$@" ) <&0 &
  fi
  he_worker=$!
  set +e
  while kill -0 "$he_worker" 2>/dev/null; do
    if [ -n "$he_pending" ]; then he_signal "$he_pending"; sleep 0.05; else wait "$he_worker"; fi
  done
  wait "$he_worker"; he_code=$?
  rm -rf "$he_stop_dir"
  exit "$he_code"
fi
he_stop_check() { [ -z "${HE_STOP_FILE:-}" ] || [ ! -e "$HE_STOP_FILE" ] || stopping=1; }
he_turn_wait() {
  [ -n "${HE_STOP_FILE:-}" ] || return 1
  while kill -0 "$1" 2>/dev/null && [ ! -e "$HE_STOP_FILE" ]; do sleep 0.2; done
  he_stop_check; [ "$stopping" -eq 1 ] && kill -0 "$1" 2>/dev/null && code=143
}
# <<< stop supervisor

: "${HE_WORKSPACE_DIR:=/workspace}"
: "${HE_SESSION_STATE_DIR:=/harness-state}"
: "${HE_LOG_DIR:?HE_LOG_DIR must be set}"
: "${HE_MODEL_BASE_URL:?HE_MODEL_BASE_URL must be set}"
# Install mode (below) reads the token from HE_MODEL_API_KEY_FILE instead, so it does not need this variable.
[ "${HE_INSTALL_MODE:-}" = 1 ] || : "${HE_MODEL_API_KEY:?HE_MODEL_API_KEY must be set}"
: "${HE_MODEL_NAME:=claude-sonnet-5-6}"
export HE_MODEL_NAME
: "${HE_TIME_BUDGET_S:=300}"
: "${HE_TRIAL_ID:=unknown}"
: "${HE_SESSION_SCOPE:=conversation}"
case "$HE_SESSION_SCOPE" in
  conversation|turn) ;;
  *) echo "openclaw adapter: HE_SESSION_SCOPE must be conversation or turn (got $HE_SESSION_SCOPE)" >&2; exit 2 ;;
esac

mkdir -p "$HE_LOG_DIR"
exec > >(tee -a "$HE_LOG_DIR/stdout.log") 2> >(tee -a "$HE_LOG_DIR/stderr.log" >&2)
log() { printf '%s openclaw[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HE_TRIAL_ID" "$*" | tee -a "$HE_LOG_DIR/adapter.log" >&2; }
now() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
# internal-task: the sha256 of this adapter file goes into the ready file, so a trial record can prove which adapter ran (the runner's
# preflight compares the same hash in the image with the checkout, HE-ADAPTER-005).
adapter_sha256=$(sha256sum "${BASH_SOURCE[0]}" | cut -d' ' -f1)
# config/ sits beside this file (/opt/harness in the image), so a checkout's adapter run on the host reads the checkout's templates.
harness_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

entry=${1:-run}
case "$entry" in
  run|serve) ;;
  *) log "unknown entry point: $entry; 'run' and 'serve' are implemented"; exit 2 ;;
esac

# internal-task, install mode (docs/adapters.md, "Install mode"): HE_INSTALL_MODE=1 runs the gbrain install eval. The serve entry starts
# from the adapter's config template and keeps whatever the agent and gbrain write across sessions (OPENCLAW_STATE_DIR and the
# workspace), with no world MCP server. The proxy token goes into openclaw.json (mode 0600) as a literal instead of the
# ${HE_MODEL_API_KEY} substitution, and HE_MODEL_API_KEY is unset, so no shell the agent starts holds it. HE_INSTALL_DIR/probe.sh
# records the install state after every turn (turns/turn-NNNN.probe.json) and every second as a watcher (install-watch.ndjson). The
# run entry, a route config, HE_GBRAIN_INSTALL, HE_GBRAIN_MCP_URL, a missing, empty or unreadable token file, or no probe.sh is
# HE-INSTALL-003 and exit 2 before ready. Unset, nothing here runs.
install_mode=0 install_json=''
if [ "${HE_INSTALL_MODE:-}" = 1 ]; then
  install_mode=1 install_json=',"install_mode":true'
  refuse_install() { log "HE-INSTALL-003 install mode $1"; exit 2; }
  [ "$entry" = serve ] || refuse_install "runs the serve entry only, not $entry"
  [ "${HE_HARNESS_CONFIG:-default}" = default ] || refuse_install "runs the shipped defaults; HE_HARNESS_CONFIG=$HE_HARNESS_CONFIG names a route config"
  [ -z "${HE_GBRAIN_INSTALL:-}" ] || refuse_install "has the agent install gbrain itself; HE_GBRAIN_INSTALL=$HE_GBRAIN_INSTALL is set"
  [ -z "${HE_GBRAIN_MCP_URL:-}" ] || refuse_install "wires no gbrain MCP server of its own; HE_GBRAIN_MCP_URL is set"
  [ -n "${HE_MODEL_API_KEY_FILE:-}" ] && [ -f "$HE_MODEL_API_KEY_FILE" ] && [ -r "$HE_MODEL_API_KEY_FILE" ] && [ -s "$HE_MODEL_API_KEY_FILE" ] \
    || refuse_install "needs the proxy token in HE_MODEL_API_KEY_FILE (${HE_MODEL_API_KEY_FILE:-unset}), which is missing, empty or unreadable"
  [ -r "${HE_INSTALL_DIR:-}/probe.sh" ] || refuse_install "needs probe.sh in HE_INSTALL_DIR (${HE_INSTALL_DIR:-unset})"
  unset HE_MODEL_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY
  export -n HE_MODEL_API_KEY_FILE
fi

# internal-task: HE_HARNESS_CONFIG (the cell's config) names the instruction route, applied below after the gbrain install. Unset,
# empty or `default` changes nothing. A value that is not a route, a route OpenClaw has no setting for, or on the run entry a
# route that writes into the task workspace (startup, skill, told) or a plugin its state dir would not see (the hook routes) is
# refused here, before anything is written. internal-task (H10) adds route-once and route-placebo (the same hook, docs/adapters.md
# "Emit flag") and route-told (the route-skill skill; the told sentence is in the cell's preamble, which the runner carries). The
# slot routes route-slot-told@<id> and route-slot-skill@<id> take the bundle byte-copied under routes/slots/<id>/, its
# bundle_sha256 re-checked here (harnesses/routes/slots/README.md). The grammar is [<driver>+]<route>[@<slot_id>]
# (runner/contracts.ts parseRouteConfig); a driver prefix is Claude Code's only.
instruction_route=${HE_HARNESS_CONFIG:-default}
route_slot=''
skill_arm='' skill_hook='' skill_arm_json='' sas_config=''
case "$instruction_route" in
  default|route-tool|route-startup|route-hook|route-once|route-placebo|route-skill|route-told) ;;
  skills-native|skills-resolver|skills-names-only|skills-no-catalog|skills-usage-ordered)
    # internal-task: the skills arms (scripts/skill-resolver/ARMS.md) are applied below, after the routes; they are not a route, so the
    # route blocks see default. Like the hook routes, they run on the serve entry only.
    [ "$entry" = serve ] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only; the run entry's state dir would not see the skill-resolver plugin"; exit 2; }
    skill_arm=${instruction_route#skills-} instruction_route=default ;;
  route-slot-told@*|route-slot-skill@*)
    route_slot=${instruction_route#*@}
    [[ "$route_slot" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route needs @<slot_id> matching [a-z0-9][a-z0-9-]{0,62}"; exit 2; } ;;
  skills-catalog|skills-gbrain-setup|skills-gbrain-pins|skills-catalog-default-limits|skills-gbrain-setup-default-limits|skills-gbrain-pins-default-limits|skills-catalog-printed-fix|skills-gbrain-setup-printed-fix|skills-gbrain-pins-printed-fix)
    # A skills-at-scale arm (scripts/skills-at-scale/README.md), applied below after the routes, on the serve entry only.
    [ "$entry" = serve ] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only (scripts/skills-at-scale/README.md)"; exit 2; }
    sas_config=$instruction_route instruction_route=default ;;
  route-system) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=route-system is not supported: OpenClaw 2026.10.6 has no config setting that adds text to the system prompt (harnesses/routes/README.md)"; exit 2 ;;
  *+*) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route names a driver; only claude-code takes a driver prefix (docs/adapters.md, \"Route config\")"; exit 2 ;;
  *) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is not an OpenClaw config (default, route-tool, route-startup, route-hook, route-once, route-placebo, route-skill, route-told, route-slot-told@<id>, route-slot-skill@<id>)"; exit 2 ;;
esac
route_name=${instruction_route%@*}
if [ "$entry" = run ]; then
  case "$instruction_route" in
    route-hook|route-once|route-placebo) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only; the run entry's state dir would not see the plugin"; exit 2 ;;
    route-startup|route-skill|route-told|route-slot-told@*|route-slot-skill@*) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only; on the run entry it would write into the task workspace"; exit 2 ;;
  esac
fi

# All OpenClaw state (config copy, sessions, agent dirs, credentials) lives
# under /harness-state. The config template is read-only in the image.
export HOME="$HE_SESSION_STATE_DIR"
# Install mode: each harness session starts with the PATH a fresh terminal would have after an installer edited the shell rc
# (no rc file is sourced), so an MCP server or hook that gbrain wires by a bun-shebang script finds bun and gbrain.
[ "$install_mode" = 0 ] || export PATH="$PATH:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.local/bin"
export OPENCLAW_STATE_DIR="$HE_SESSION_STATE_DIR/openclaw"
export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
mkdir -p "$OPENCLAW_STATE_DIR/exec"
# internal-task: the provider is the cell model's prefix, which the runner puts in the proxy URL as its last path segment
# (<proxy>/<slot>/<provider>, runner/trial/proxy.ts baseUrlFor). An OpenAI cell gets config/openclaw.openai.json: OpenClaw's
# bundled openai provider on its shipped Responses API at HE_MODEL_BASE_URL/v1, the utility model mapped to the cell model and
# reasoning effort medium (pin.json model_openai). internal-task: a Particle cell (URL ending in /particle) gets config/openclaw.particle.json,
# OpenClaw's generic openai-completions provider at HE_MODEL_BASE_URL/v1 with the same mapping, an output cap of 128000 and the
# memory indexer on keyword search (pin.json model_particle). An OpenRouter cell (URL ending in /openrouter) gets
# config/openclaw.openrouter.json, the same generic provider under the id openrouter-proxy with OpenRouter's reasoning format
# (pin.json model_openrouter). Any other URL keeps the Anthropic config and turn arguments unchanged.
case "${HE_MODEL_BASE_URL%/}" in
  */anthropic) provider=anthropic config_template=$harness_dir/config/openclaw.json ;;
  */openai) provider=openai config_template=$harness_dir/config/openclaw.openai.json ;;
  */particle) provider=particle config_template=$harness_dir/config/openclaw.particle.json ;;
  */openrouter) provider=openrouter-proxy config_template=$harness_dir/config/openclaw.openrouter.json ;;
  */google) provider=google config_template=$harness_dir/config/openclaw.google.json ;;
  */xai) provider=xai config_template=$harness_dir/config/openclaw.xai.json ;;
  *) log "HE_MODEL_BASE_URL $HE_MODEL_BASE_URL does not end in /anthropic, /openai, /particle, /openrouter, /google or /xai: refusing to fall back to Anthropic"; exit 2 ;;
esac
[ "$install_mode" = 1 ] || [ -e "$OPENCLAW_CONFIG_PATH" ] || cp "$config_template" "$OPENCLAW_CONFIG_PATH"
# HE_EFFORT sets the thinking level of the config and of every turn; unset, the template's level stays. HE_MODEL_ROWS is JSON,
# model name to the fields of its OpenClaw model row, for a model or a limit the template does not cover. Both unset, the config
# and the turn command are as before.
thinking=()
if [ -n "${HE_EFFORT:-}${HE_MODEL_ROWS:-}" ]; then
  [ "$install_mode" = 0 ] || { log "HE_EFFORT and HE_MODEL_ROWS are not applied in install mode"; exit 2; }
  [ -z "${HE_EFFORT:-}" ] || thinking=(--thinking "$HE_EFFORT")
  settings=$(node -e '
    const [provider, model, effort, rows] = process.argv.slice(1);
    const row = rows ? JSON.parse(rows)[model] : undefined;
    process.stdout.write(JSON.stringify([
      ...(effort ? [{ path: "agents.defaults.thinkingDefault", value: effort }] : []),
      ...(row ? [{ path: "models.providers." + provider + ".models", value: [{ id: model, name: model, ...row }] }] : []),
    ]));
  ' "$provider" "$HE_MODEL_NAME" "${HE_EFFORT:-}" "${HE_MODEL_ROWS:-}") || { log "HE_MODEL_ROWS is not valid JSON"; exit 2; }
  [ "$settings" = "[]" ] || openclaw config set --replace --batch-json "$settings" >> "$HE_LOG_DIR/adapter.log" 2>&1 || { log "openclaw config set refused $settings"; exit 2; }
  log "effort=${HE_EFFORT:-template} settings=$settings"
fi
# Install mode: the template with the token from HE_MODEL_API_KEY_FILE in place of its one ${HE_MODEL_API_KEY}, written once; a
# config the agent or gbrain already changed is kept as it is.
if [ "$install_mode" = 1 ]; then
  if [ ! -e "$OPENCLAW_CONFIG_PATH" ]; then
    install_line=$(umask 077 && python3 - "$config_template" "$HE_MODEL_API_KEY_FILE" "$OPENCLAW_CONFIG_PATH" <<'PY'
import json, os, sys
template, key_file, out = sys.argv[1:4]
text = open(template, encoding="utf-8").read()
slot = '"${HE_MODEL_API_KEY}"'
if text.count(slot) != 1:
    print("HE-INSTALL-003 install mode needs exactly one %s in %s, found %d" % (slot, template, text.count(slot)))
    sys.exit(1)
token = open(key_file, encoding="utf-8").read().strip()
with open(out + ".tmp", "w", encoding="utf-8") as f:
    f.write(text.replace(slot, json.dumps(token)))
os.chmod(out + ".tmp", 0o600)
os.replace(out + ".tmp", out)
print("ok")
PY
) || { log "${install_line:-HE-INSTALL-003 install mode could not write $OPENCLAW_CONFIG_PATH; see stderr.log}"; exit 2; }
  fi
  chmod 600 "$OPENCLAW_CONFIG_PATH"
  log "install mode: $OPENCLAW_CONFIG_PATH carries the proxy token (mode 0600); HE_MODEL_API_KEY is not set"
fi

log "openclaw $(openclaw --version 2>/dev/null | head -1) model=$provider/$HE_MODEL_NAME budget=${HE_TIME_BUDGET_S}s entry=$entry"

# internal-task, the install ladder (docs/gbrain-arm.md): under HE_GBRAIN_INSTALL=gbrain-docs or gbrain-installer the runner mounts the
# exported view of gbrain's install read-only at HE_GBRAIN_INSTALL_DIR (/he-gbrain-install) and names the split in HE_GBRAIN_SPLIT.
# Before the harness starts, every file the view's manifest lists is checked against its sha256 and copied to where the gbrain
# command would have written it: `gbrain skillpack scaffold --harness openclaw --workspace /workspace` (gbrain-docs; workspace/x to
# /workspace/x, skills/ at this commit) or `gbrain setup openclaw --workspace /workspace --instructions-only` (gbrain-installer, internal-task;
# workspace/AGENTS.md to /workspace/AGENTS.md, the brain-first block OpenClaw loads as a workspace bootstrap file, and at gbrain#7489's
# per-turn-hook head state/gbrain/gbrain-turn-rule/* to $OPENCLAW_STATE_DIR/gbrain/gbrain-turn-rule/*, the hook-only plugin whose
# before_prompt_build handler puts the rule next to every user turn); the manifest's install kind must equal HE_GBRAIN_INSTALL.
# $HE_LOG_DIR/gbrain-install.json records status, install kind, file count, view digest and destinations. Any failure (missing directory
# or manifest, digest mismatch, a view for another harness or split, a destination that already exists) is HE-ADAPTER-006 and exit 2
# before ready. When the view carries the plugin, the adapter then runs the three commands gbrain's installer printed for a host without
# openclaw on PATH (plugins install --link, plugins enable, config set ...hooks.allowConversationAccess true), checks they are the
# documented ones, and keeps `openclaw plugins inspect gbrain-turn-rule --runtime --json` as $HE_LOG_DIR/gbrain-hook.openclaw.json: the
# plugin must be loaded with before_prompt_build among its typed hooks, else HE-ADAPTER-006 and exit 2. Unset, nothing here runs.
gbrain_install_json=''
if [ "${HE_GBRAIN_INSTALL:-}" = gbrain-docs ] || [ "${HE_GBRAIN_INSTALL:-}" = gbrain-installer ]; then
  set +e
  install_line=$(python3 - "${HE_GBRAIN_INSTALL_DIR:-/he-gbrain-install}" "$HE_WORKSPACE_DIR" openclaw "${HE_GBRAIN_SPLIT:-}" "$HE_LOG_DIR/gbrain-install.json" "$HE_GBRAIN_INSTALL" <<'PY'
import hashlib, json, os, shutil, sys
view, workspace, harness, split, out, install = sys.argv[1:7]
def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-006", "harness": harness, "split": split, "install": install, "dir": view, "view_digest": None, "files": 0, "destinations": [], "copied": [], "error": None}
def write():
    with open(out + ".tmp", "w") as f:
        json.dump(rec, f)
    os.replace(out + ".tmp", out)
def refuse(msg):
    rec["error"] = msg
    write()
    print("HE-ADAPTER-006 the install bundle could not be applied: %s (view %s, split %s); fix: re-export the view from the gbrain image (gbrain/export-install.sh) and run preflight again" % (msg, view, split))
    sys.exit(1)
if not split:
    refuse("HE_GBRAIN_SPLIT is unset")
if not os.path.isdir(view):
    refuse("no install view directory at %s" % view)
try:
    m = json.load(open(os.path.join(view, "manifest.json")))
except (OSError, ValueError) as e:
    refuse("no readable manifest.json in the view: %s" % e)
rec["view_digest"] = m.get("view_digest")
if m.get("harness") != harness:
    refuse("the view is for harness %r, this adapter is %s" % (m.get("harness"), harness))
if m.get("split") != split:
    refuse("the view is for split %r, the trial's split is %s" % (m.get("split"), split))
if m.get("install", "gbrain-docs") != install:
    refuse("the view is for install %r, this cell's gbrain.install is %s" % (m.get("install", "gbrain-docs"), install))
files = m.get("files") or []
if not files:
    refuse("the manifest lists no files")
lines = "".join("%s %s\n" % (f.get("source_path"), f.get("sha256")) for f in sorted(files, key=lambda f: f.get("source_path") or ""))
if hashlib.sha256(lines.encode()).hexdigest() != m.get("view_digest"):
    refuse("the manifest's view_digest does not match its file list")
plan = []
for f in files:
    path = f.get("path") or ""
    parts = path.split("/")
    if not path or path.startswith("/") or ".." in parts or "" in parts:
        refuse("unsafe path in the manifest: %r" % path)
    if parts[0] == "workspace" and len(parts) > 1:
        dest = os.path.join(workspace, *parts[1:])
        top = os.path.join(workspace, parts[1])
    elif path.startswith("state/gbrain/gbrain-turn-rule/") and len(parts) == 4 and install == "gbrain-installer":
        # gbrain#7489 at 10949a15: the per-turn plugin setup wrote under OPENCLAW_STATE_DIR; the same place here.
        dest = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "gbrain", "gbrain-turn-rule", parts[3])
        top = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "gbrain")
        rec["turn_hook_files"] = rec.get("turn_hook_files", 0) + 1
    else:
        refuse("no documented destination for %r" % path)
    src = os.path.join(view, path)
    if not os.path.isfile(src):
        refuse("a listed file is missing from the view: %s" % path)
    if sha(src) != f.get("sha256"):
        refuse("digest mismatch for %s" % path)
    if os.path.lexists(dest):
        refuse("the destination exists and the documented command refuses to overwrite it: %s" % dest)
    plan.append((src, dest, top, f["sha256"]))
for src, dest, top, digest in plan:
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.copyfile(src, dest)
    if sha(dest) != digest:
        refuse("the copy at %s does not match the view" % dest)
    rec["copied"].append(dest)
    if top not in rec["destinations"]:
        rec["destinations"].append(top)
hook = (m.get("installer") or {}).get("turn_hook") or None
if rec.get("turn_hook_files", 0) and not hook:
    refuse("the view carries %d per-turn plugin files but the manifest's installer records no turn_hook; nothing documents what to do with them" % rec["turn_hook_files"])
if hook and rec.get("turn_hook_files", 0) != len(hook.get("files") or []):
    refuse("the manifest's turn_hook lists %d files, the view copied %d" % (len(hook.get("files") or []), rec.get("turn_hook_files", 0)))
if hook:
    # The commands gbrain printed at build name the bundle's own plugin directory; the documented three, with the local directory, are run below.
    plugin_dir = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "gbrain", "gbrain-turn-rule")
    expected = ["openclaw plugins install --link <dir> --force --accept-capabilities", "openclaw plugins enable gbrain-turn-rule", "openclaw config set plugins.entries.gbrain-turn-rule.hooks.allowConversationAccess true"]
    printed = [c.replace("<out>/openclaw/installer/state/gbrain/gbrain-turn-rule", "<dir>") for c in (hook.get("commands") or [])]
    if printed != expected:
        refuse("the installer's turn_hook.commands are not the documented three: %r" % printed)
    rec["turn_hook"] = {"plugin_dir": plugin_dir, "commands": [c.replace("<dir>", plugin_dir) for c in expected]}
rec.update(status="ok", code=None, files=len(plan), destinations=sorted(rec["destinations"]))
write()
print("ok %d %s %s %s" % (len(plan), rec["view_digest"], ",".join(rec["destinations"]), "hook" if hook else "nohook"))
PY
)
  install_code=$?
  set -e
  log "$HE_GBRAIN_INSTALL install: ${install_line:-HE-ADAPTER-006 the install bundle could not be applied: the install step failed before it could report; see stderr.log}"
  [ "$install_code" -eq 0 ] || exit 2
  read -r _ install_files install_digest install_dests install_hook <<< "$install_line"
  turn_hook_json=''
  if [ "$install_hook" = hook ] && [ "$entry" = run ]; then
    # The run entry execs with --state-dir $OPENCLAW_STATE_DIR/exec, which never sees a plugin installed under $OPENCLAW_STATE_DIR; the hook rung runs through serve only.
    log "HE-ADAPTER-006 the per-turn hook is applied for the serve entry only; the run entry's state dir would not see it"
    exit 2
  fi
  if [ "$install_hook" = hook ]; then
    # gbrain#7489 at 10949a15: install the per-turn plugin the way gbrain's installer told a host without openclaw on PATH to.
    set +e
    hook_err="$HE_LOG_DIR/gbrain-hook.openclaw.log"
    plugin_dir="$OPENCLAW_STATE_DIR/gbrain/gbrain-turn-rule"
    { openclaw plugins install --link "$plugin_dir" --force --accept-capabilities && openclaw plugins enable gbrain-turn-rule && openclaw config set plugins.entries.gbrain-turn-rule.hooks.allowConversationAccess true; } > "$hook_err" 2>&1
    hook_code=$?
    openclaw plugins inspect gbrain-turn-rule --runtime --json > "$HE_LOG_DIR/gbrain-hook.openclaw.json" 2>> "$hook_err"
    inspect_code=$?
    hook_line=$(python3 - "$HE_LOG_DIR/gbrain-hook.openclaw.json" "$HE_LOG_DIR/gbrain-install.json" "$hook_code" "$inspect_code" <<'PY'
import json, os, sys
inspect_path, rec_path, hook_code, inspect_code = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
rec = json.load(open(rec_path))
def done(status, detail):
    rec["turn_hook"].update(status=status, detail=detail)
    if status != "ok":
        rec.update(status="error", code="HE-ADAPTER-006", error="the per-turn plugin is not loaded: " + detail)
    json.dump(rec, open(rec_path + ".tmp", "w"))
    os.replace(rec_path + ".tmp", rec_path)
    print(("ok " if status == "ok" else "HE-ADAPTER-006 the per-turn plugin is not loaded: ") + detail)
    sys.exit(0 if status == "ok" else 1)
if hook_code != 0:
    done("error", "an openclaw plugins/config command exited %d (gbrain-hook.openclaw.log)" % hook_code)
if inspect_code != 0:
    done("error", "openclaw plugins inspect gbrain-turn-rule --runtime exited %d" % inspect_code)
try:
    doc = json.load(open(inspect_path))
except ValueError as e:
    done("error", "plugins inspect printed no JSON: %s" % e)
plugin = doc.get("plugin") or {}
hooks = [h.get("name") for h in (doc.get("typedHooks") or [])]
if plugin.get("status") != "loaded" or not plugin.get("enabled") or "before_prompt_build" not in hooks:
    done("error", "status %r enabled %r typed hooks %r" % (plugin.get("status"), plugin.get("enabled"), hooks))
done("ok", "gbrain-turn-rule loaded (status %s, shape %s, hooks %s, source %s)" % (plugin.get("status"), doc.get("shape"), ",".join(hooks), plugin.get("source")))
PY
)
    hook_ok=$?
    set -e
    log "gbrain-installer turn hook: $hook_line"
    [ "$hook_ok" -eq 0 ] || exit 2
    turn_hook_json=',"turn_hook":"loaded"'
  fi
  gbrain_install_json=$(printf ',"gbrain_install":{"status":"ok","install":"%s","files":%s,"view_digest":"%s","destinations":"%s"%s}' "$HE_GBRAIN_INSTALL" "$install_files" "$install_digest" "$install_dests" "$turn_hook_json")
fi

# internal-task, the instruction routes (harnesses/routes/README.md). One instruction text, routes/instruction.md beside this file
# (/opt/harness/routes in the image; a byte copy of harnesses/routes/instruction-openclaw.md, checked here against the sha256 the
# preregistration cites), goes to OpenClaw through the route HE_HARNESS_CONFIG names. route-tool writes nothing: the gbrain MCP
# tool descriptions stay the only carrier. route-startup writes the instruction as /workspace/AGENTS.md, the workspace
# bootstrap file OpenClaw injects into the system prompt's Project Context. route-skill writes
# /workspace/skills/brain-first/SKILL.md (a fixed short description, the instruction as the body), a workspace skill OpenClaw
# lists in the system prompt; route-told writes the same skill (its told sentence is in the cell's preamble, not here). The slot
# routes copy the bundle's skill/<skill_name>/ from routes/slots/<id>/ to /workspace/skills/<skill_name>/ after re-checking its
# bundle_sha256 (the full shape check is host-side, scripts/routes/slot-check.ts). The hook
# routes (route-hook, route-once, route-placebo; internal-task) copy routes/he-instruction-route, a hook-only plugin, to
# $OPENCLAW_STATE_DIR/he-instruction-route with two placeholders filled: the route's bytes (routes/instruction.md, or
# routes/placebo.md on route-placebo, each checked against its committed sha256) and the path of the emit flag
# ($HE_SESSION_STATE_DIR/he-route/emit). Its before_prompt_build keeps no state: it returns the bytes as prependContext when the
# flag reads emit=1 and nothing otherwise; the serve loop writes the flag before every member turn. The plugin is installed the
# way the gbrain turn-rule plugin is installed above (plugins install --link, enable, allowConversationAccess); openclaw plugins
# inspect he-instruction-route --runtime --json, kept as $HE_LOG_DIR/instruction-route.openclaw.json, must report it loaded and
# enabled with before_prompt_build. A destination that already exists is refused. $HE_LOG_DIR/instruction-route.json records the route,
# the instruction's sha256 and bytes, every file written with its sha256, and the hook status; any failure is HE-ADAPTER-007 and
# exit 2 before ready. Default (unset, empty or default): nothing here runs and nothing is written.
route_json=''
if [ "$instruction_route" != default ]; then
  set +e
  route_line=$(python3 - "$route_name" "$harness_dir/routes" "$HE_WORKSPACE_DIR" "$HE_LOG_DIR/instruction-route.json" "$HE_SESSION_STATE_DIR/he-route/emit" "$route_slot" <<'PY'
import hashlib, json, os, sys
route, routes, workspace, out, emit_flag, slot = sys.argv[1:7]
EXPECTED_SHA256 = "9506febdfc3b5ff8903cd8c9dcfdf41c20754a10c5f609523d29eacb758908c9"
PLACEBO_SHA256 = "fb87101de6092d14957cde48fbd25132474873450ec0c7fde4da77f0f0a58334"
HOOK_EMITS = {"route-hook": "every member turn", "route-once": "the first member turn of each session", "route-placebo": "every member turn, the placebo bytes"}
SKILL_NAME, SKILL_DESCRIPTION = "brain-first", "Check GBrain first, before answering any turn."
sha = lambda data: hashlib.sha256(data).hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-007", "harness": "openclaw", "route": route, "instruction": {"path": os.path.join(routes, "instruction.md"), "sha256": None, "bytes": None}, "setting": None, "files": [], "hook": None, "error": None}
def write():
    with open(out + ".tmp", "w") as f:
        json.dump(rec, f)
    os.replace(out + ".tmp", out)
def refuse(msg):
    rec["error"] = msg
    write()
    print("HE-ADAPTER-007 the instruction route could not be applied: %s" % msg)
    sys.exit(1)
def put(path, data):
    if os.path.lexists(path):
        refuse("the destination exists and the route does not overwrite it: %s" % path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    rec["files"].append({"path": path, "sha256": sha(data), "bytes": len(data)})
try:
    text = open(rec["instruction"]["path"], "rb").read()
except OSError as e:
    refuse("no readable instruction file: %s" % e)
rec["instruction"].update(sha256=sha(text), bytes=len(text))
if sha(text) != EXPECTED_SHA256:
    refuse("the instruction file's sha256 is %s, not the committed %s; rebuild the image from the checkout" % (sha(text), EXPECTED_SHA256))
if route == "route-tool":
    rec["setting"] = "none: the instruction is written nowhere; the gbrain MCP tool descriptions are the only carrier"
elif route == "route-startup":
    rec["setting"] = "the workspace bootstrap file /workspace/AGENTS.md, the instruction bytes alone"
    put(os.path.join(workspace, "AGENTS.md"), text)
elif route in ("route-skill", "route-told"):
    rec["setting"] = "a workspace skill /workspace/skills/%s/SKILL.md: frontmatter name and a fixed description, the instruction bytes as the body" % SKILL_NAME
    rec["skill"] = {"name": SKILL_NAME, "description": SKILL_DESCRIPTION}
    if route == "route-told":
        rec["told"] = "the same skill as route-skill; the told sentence is in the cell's preamble file, which the runner carries, not the adapter"
    put(os.path.join(workspace, "skills", SKILL_NAME, "SKILL.md"), ("---\nname: %s\ndescription: %s\n---\n\n" % (SKILL_NAME, SKILL_DESCRIPTION)).encode() + text + b"\n")
elif route in ("route-slot-told", "route-slot-skill"):
    bundle = os.path.join(routes, "slots", slot)
    rec["slot"] = {"slot_id": slot, "bundle": bundle, "bundle_sha256": None, "skill_name": None}
    try:
        meta = json.load(open(os.path.join(bundle, "slot.json")))
    except (OSError, ValueError) as e:
        refuse("no readable slot bundle %s in the image (routes/slots/%s/slot.json): %s" % (slot, slot, e))
    names = []
    for d, _, fs in os.walk(bundle):
        names += [os.path.relpath(os.path.join(d, f), bundle) for f in fs]
    names = sorted((n for n in names if n != "slot.json"), key=lambda n: n.encode())
    listing = "".join("%s  %s\n" % (sha(open(os.path.join(bundle, n), "rb").read()), n) for n in names)
    rec["slot"].update(bundle_sha256=sha(listing.encode()), skill_name=meta.get("skill_name"))
    if sha(listing.encode()) != meta.get("bundle_sha256"):
        refuse("the slot bundle's files give bundle_sha256 %s, not slot.json's %s; rebuild the image from the checkout" % (sha(listing.encode()), meta.get("bundle_sha256")))
    skill = meta.get("skill_name") or ""
    prefix = os.path.join("skill", skill) + os.sep
    if not skill or "/" in skill or skill.startswith(".") or not any(n.startswith(prefix) for n in names):
        refuse("slot.json's skill_name %r names no skill/<name>/ directory in the bundle" % skill)
    rec["setting"] = "the slot bundle %s: skill/%s/ copied to /workspace/skills/%s/ after its bundle_sha256 re-check%s" % (slot, skill, skill, "; the told sentence is in the cell's preamble" if route == "route-slot-told" else "")
    for n in names:
        if n.startswith(prefix):
            put(os.path.join(workspace, "skills", skill, n[len(prefix):]), open(os.path.join(bundle, n), "rb").read())
elif route in HOOK_EMITS:
    plugin = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "he-instruction-route")
    payload = text
    if route == "route-placebo":
        rec["placebo"] = {"path": os.path.join(routes, "placebo.md"), "sha256": None, "bytes": None}
        try:
            payload = open(rec["placebo"]["path"], "rb").read()
        except OSError as e:
            refuse("no readable placebo file: %s" % e)
        rec["placebo"].update(sha256=sha(payload), bytes=len(payload))
        if sha(payload) != PLACEBO_SHA256:
            refuse("the placebo file's sha256 is %s, not the committed %s; rebuild the image from the checkout" % (sha(payload), PLACEBO_SHA256))
    rec["setting"] = "the hook-only plugin he-instruction-route: before_prompt_build returns the %s bytes as prependContext when the emit flag reads emit=1, on %s" % ("placebo" if route == "route-placebo" else "instruction", HOOK_EMITS[route])
    for name in ("package.json", "openclaw.plugin.json", "index.js"):
        try:
            data = open(os.path.join(routes, "he-instruction-route", name), "rb").read()
        except OSError as e:
            refuse("the plugin template is incomplete: %s" % e)
        if name == "index.js":
            for marker, value in ((b'"__HE_INSTRUCTION__"', payload.decode("utf-8")), (b'"__HE_EMIT_FLAG__"', emit_flag)):
                if data.count(marker) != 1:
                    refuse("the plugin template's index.js does not carry the placeholder %s exactly once" % marker.decode())
                data = data.replace(marker, json.dumps(value).encode())
        put(os.path.join(plugin, name), data)
    rec["hook"] = {"plugin_dir": plugin, "status": "pending", "emit_flag": emit_flag, "emits": HOOK_EMITS[route], "commands": ["openclaw plugins install --link %s --force --accept-capabilities" % plugin, "openclaw plugins enable he-instruction-route", "openclaw config set plugins.entries.he-instruction-route.hooks.allowConversationAccess true"]}
rec.update(status="ok", code=None)
write()
print("ok %s %d" % (rec["instruction"]["sha256"], len(rec["files"])))
PY
)
  route_code=$?
  set -e
  log "instruction route $instruction_route: ${route_line:-HE-ADAPTER-007 the instruction route could not be applied: the route step failed before it could report; see stderr.log}"
  [ "$route_code" -eq 0 ] || exit 2
  read -r _ route_sha route_files <<< "$route_line"
  route_hook_json=''
  if [ "$instruction_route" = route-hook ] || [ "$instruction_route" = route-once ] || [ "$instruction_route" = route-placebo ]; then
    set +e
    route_err="$HE_LOG_DIR/instruction-route.openclaw.log"
    route_plugin="$OPENCLAW_STATE_DIR/he-instruction-route"
    { openclaw plugins install --link "$route_plugin" --force --accept-capabilities && openclaw plugins enable he-instruction-route && openclaw config set plugins.entries.he-instruction-route.hooks.allowConversationAccess true; } > "$route_err" 2>&1
    route_hook_code=$?
    openclaw plugins inspect he-instruction-route --runtime --json > "$HE_LOG_DIR/instruction-route.openclaw.json" 2>> "$route_err"
    route_inspect_code=$?
    route_hook_line=$(python3 - "$HE_LOG_DIR/instruction-route.openclaw.json" "$HE_LOG_DIR/instruction-route.json" "$route_hook_code" "$route_inspect_code" "$OPENCLAW_CONFIG_PATH" <<'PY'
import hashlib, json, os, sys
inspect_path, rec_path, hook_code, inspect_code, config = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
rec = json.load(open(rec_path))
def done(status, detail):
    rec["hook"].update(status=status, detail=detail)
    if os.path.isfile(config):
        rec["hook"]["config_sha256_after"] = hashlib.sha256(open(config, "rb").read()).hexdigest()
    if status != "loaded":
        rec.update(status="error", code="HE-ADAPTER-007", error="the route-hook plugin is not loaded: " + detail)
    json.dump(rec, open(rec_path + ".tmp", "w"))
    os.replace(rec_path + ".tmp", rec_path)
    print(("ok " if status == "loaded" else "HE-ADAPTER-007 the route-hook plugin is not loaded: ") + detail)
    sys.exit(0 if status == "loaded" else 1)
if hook_code != 0:
    done("error", "an openclaw plugins/config command exited %d (instruction-route.openclaw.log)" % hook_code)
if inspect_code != 0:
    done("error", "openclaw plugins inspect he-instruction-route --runtime exited %d" % inspect_code)
try:
    doc = json.load(open(inspect_path))
except ValueError as e:
    done("error", "plugins inspect printed no JSON: %s" % e)
plugin = doc.get("plugin") or {}
hooks = [h.get("name") for h in (doc.get("typedHooks") or [])]
if plugin.get("status") != "loaded" or not plugin.get("enabled") or "before_prompt_build" not in hooks:
    done("error", "status %r enabled %r typed hooks %r" % (plugin.get("status"), plugin.get("enabled"), hooks))
done("loaded", "he-instruction-route loaded (status %s, hooks %s, source %s)" % (plugin.get("status"), ",".join(hooks), plugin.get("source")))
PY
)
    route_hook_ok=$?
    set -e
    log "instruction route hook: $route_hook_line"
    [ "$route_hook_ok" -eq 0 ] || exit 2
    route_hook_json=',"hook":"loaded"'
  fi
  route_json=$(printf ',"instruction_route":{"route":"%s","instruction_sha256":"%s","files":%s%s}' "$instruction_route" "$route_sha" "$route_files" "$route_hook_json")
fi

# The skills-at-scale arms (scripts/skills-at-scale/README.md), on HE_HARNESS_CONFIG skills-catalog, skills-gbrain-setup
# or skills-gbrain-pins (each also with -printed-fix or -default-limits). The kit's bin/sas-arm (${HE_SAS_DIR:-/opt/skills-at-scale}, scripts/skills-at-scale/build-kit.ts)
# installs the catalog in $HE_WORKSPACE_DIR/skills and, on the gbrain arms, runs gbrain's own installer as a user would; it writes
# $HE_LOG_DIR/sas-arm.json, and ready gains sas_arm. Any failure is HE-ADAPTER-007 and exit 2 before ready. Any other config:
# nothing here runs and nothing is written.
sas_arm_json=''
if [ -n "$sas_config" ]; then
  set +e
  sas_line=$("${HE_SAS_DIR:-/opt/skills-at-scale}/bin/sas-arm" openclaw "$sas_config" --dest "$HE_WORKSPACE_DIR/skills" 2>> "$HE_LOG_DIR/sas-arm.stderr.log")
  sas_code=$?
  set -e
  log "skills-at-scale arm $sas_config: ${sas_line:-HE-ADAPTER-007 sas-arm printed nothing; see sas-arm.stderr.log}"
  [ "$sas_code" -eq 0 ] || exit 2
  sas_arm_json=",\"sas_arm\":${sas_line#ok }"
fi

# internal-task, the skills arms (scripts/skill-resolver/ARMS.md), on HE_HARNESS_CONFIG skills-native, skills-resolver,
# skills-names-only, skills-no-catalog or skills-usage-ordered. They read the kit at HE_SKILL_KIT_DIR (default /opt/skill-resolver,
# mounted read-only), which must hold kit.json, bin/gbrain and bin/he-skill-hook, and install into /workspace/skills, which may
# already hold the task's own skill directories (set T's t37 seeds skills/release-notes) but none named like a skill the arm
# installs; those are refused, and the rest are kept as they are and listed in install.kept. native and resolver
# install the catalog (catalog/skills), copy the kit's index/openclaw/gbrain-home to $HE_SESSION_STATE_DIR/he-skills/gbrain-home,
# write the wrapper config he-skills/hook.json (mode shadow on native, push on resolver; expect_catalog is the receipt's
# catalog_hash) and install the plugin template openclaw-plugin/ as $OPENCLAW_STATE_DIR/he-skill-resolver with the wrapper and
# config paths filled in. The plugin is installed the way the route-hook plugin is (plugins install --link, enable,
# allowConversationAccess); openclaw plugins inspect he-skill-resolver --runtime --json, kept as $HE_LOG_DIR/skill-arm.openclaw.json,
# must report it loaded and enabled with before_prompt_build. The serve loop writes he-skills/turn.json before every member turn.
# names-only installs names-only/skills and raises skills.limits (Step 0: maxCandidatesPerRoot, maxSkillsLoadedPerSource and
# maxSkillsInPrompt 1000, maxSkillsPromptChars 1000000). no-catalog installs nothing and sets skills.allowBundled to one name no
# skill has (an empty list counts as unset). usage-ordered installs the first HE_SKILL_USAGE_TOP_N (default 150) names of the kit's
# usage-order.txt from catalog/skills and nothing else. Settings go in with openclaw config set, as the plugin's do. A full
# install is checked against the tree digest kit.json records for its source. $HE_LOG_DIR/skill-arm.json records the arm, the
# kit's hashes, the install, the settings, every file written with its sha256 and the hook check, and ready gains skill_arm. A
# HE_GBRAIN_INSTALL beside it is allowed: its turn-rule plugin is a separate plugin id. Any failure is HE-ADAPTER-007 and exit 2
# before ready. Any other config: nothing here runs and nothing is written.
if [ -n "$skill_arm" ]; then
  case "$skill_arm" in native|resolver) export GBRAIN_SKILLS_NO_AUTOREBUILD=1 ;; esac
  skill_kit=${HE_SKILL_KIT_DIR:-/opt/skill-resolver}
  set +e
  skill_line=$(python3 - "$skill_arm" "$skill_kit" "$HE_WORKSPACE_DIR/skills" "$HE_SESSION_STATE_DIR/he-skills" "$HE_LOG_DIR" "${HE_SKILL_USAGE_TOP_N:-150}" <<'PY'
import hashlib, json, os, shutil, subprocess, sys
arm, kit, root, state, logs, top_n = sys.argv[1:7]
out = os.path.join(logs, "skill-arm.json")
plugin = os.path.join(os.environ["OPENCLAW_STATE_DIR"], "he-skill-resolver")
config_path = os.environ["OPENCLAW_CONFIG_PATH"]
sha = lambda data: hashlib.sha256(data).hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-007", "harness": "openclaw", "config": "skills-" + arm, "arm": arm,
       "kit": {"dir": kit, "catalog_hash": None, "gbrain_version": None, "kit_json_sha256": None},
       "install": {"source": None, "dest": root, "skills": 0}, "settings": [], "files": [], "hook": None, "error": None}
def write():
    with open(out + ".tmp", "w") as f:
        json.dump(rec, f)
    os.replace(out + ".tmp", out)
def refuse(msg):
    rec["error"] = msg
    write()
    print("HE-ADAPTER-007 the skills arm could not be applied: %s" % msg)
    sys.exit(1)
def note(path):
    data = open(path, "rb").read()
    rec["files"].append({"path": path, "sha256": sha(data), "bytes": len(data)})
def put(path, data):
    if os.path.lexists(path):
        refuse("the destination exists and the arm does not overwrite it: %s" % path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    note(path)
def tree(d, top):
    lines = []
    def walk(rel):
        for n in sorted(top) if not rel else sorted(os.listdir(os.path.join(d, rel))):
            r = rel + "/" + n if rel else n
            if os.path.isdir(os.path.join(d, r)):
                walk(r)
            else:
                lines.append(sha(open(os.path.join(d, r), "rb").read()) + "  " + r)
    walk("")
    return sha(("\n".join(lines) + "\n").encode())
def config_set(path, value):
    cmd = ["openclaw", "config", "set", path, json.dumps(value), "--strict-json"]
    rec["settings"].append(" ".join(cmd[:4]) + " '" + cmd[4] + "' --strict-json")
    with open(os.path.join(logs, "skill-arm.openclaw.log"), "a") as log:
        code = subprocess.run(cmd, stdout=log, stderr=subprocess.STDOUT).returncode
    if code != 0:
        refuse("%s exited %d (skill-arm.openclaw.log)" % (" ".join(cmd[:4]), code))
try:
    kit_bytes = open(os.path.join(kit, "kit.json"), "rb").read()
    meta = json.loads(kit_bytes)
except (OSError, ValueError) as e:
    refuse("no readable kit.json in %s (mount the kit read-only at /opt/skill-resolver or set HE_SKILL_KIT_DIR): %s" % (kit, e))
rec["kit"].update(catalog_hash=meta.get("catalog_hash"), gbrain_version=meta.get("gbrain_version"), kit_json_sha256=sha(kit_bytes))
for b in ("gbrain", "he-skill-hook"):
    if not os.access(os.path.join(kit, "bin", b), os.X_OK):
        refuse("the kit has no executable bin/%s" % b)
kit_home = os.path.join(kit, "index", "openclaw", "gbrain-home")
receipt_path = os.path.join(kit_home, ".gbrain", "skill-index", "he-skills", "receipt.json")
receipt = {}
if arm in ("native", "resolver"):
    if not isinstance(meta.get("catalog_mtime_s"), int):
        refuse("the kit's kit.json has no catalog_mtime_s")
    try:
        raw = json.load(open(receipt_path))
        receipt = {"catalog_hash": (raw.get("catalog") or {}).get("catalog_hash"), "index_hash": (raw.get("index") or {}).get("index_hash")}
    except (OSError, ValueError, AttributeError) as e:
        refuse("no readable OpenClaw index receipt at %s; build the kit with its OpenClaw index (scripts/skill-resolver/build-kit.ts): %s" % (receipt_path, e))
    if not receipt.get("catalog_hash") or receipt.get("index_hash") != (meta.get("index") or {}).get("openclaw", {}).get("index_hash"):
        refuse("the OpenClaw index receipt has no catalog_hash or its index_hash %r is not the one kit.json records" % receipt.get("index_hash"))
held = sorted(os.listdir(root)) if os.path.isdir(root) else []
source, names, digest_key = None, [], None
if arm in ("native", "resolver", "usage-ordered"):
    source, digest_key = os.path.join(kit, "catalog", "skills"), "catalog/skills"
elif arm == "names-only":
    source, digest_key = os.path.join(kit, "names-only", "skills"), "names-only/skills"
if source:
    if not os.path.isdir(source):
        refuse("the kit has no %s" % digest_key)
    names = sorted(n for n in os.listdir(source) if os.path.isdir(os.path.join(source, n)))
if arm == "usage-ordered":
    order_path = os.path.join(kit, "usage-order.txt")
    try:
        order = open(order_path, "rb").read()
    except OSError as e:
        refuse("the kit has no usage-order.txt (build-kit.ts --usage-order): %s" % e)
    if not top_n.isdigit() or int(top_n) < 1:
        refuse("HE_SKILL_USAGE_TOP_N must be a positive integer (got %r)" % top_n)
    if sha(order) != (meta.get("files") or {}).get("usage-order.txt"):
        refuse("usage-order.txt's sha256 %s is not the one kit.json records" % sha(order))
    listed = [l.strip() for l in order.decode("utf-8").split("\n") if l.strip()]
    unknown = [n for n in listed if n not in names]
    if unknown:
        refuse("usage-order.txt names skills catalog/skills does not hold: %s" % ", ".join(unknown[:5]))
    names, digest_key = listed[:int(top_n)], None
    rec["usage_order"] = {"path": order_path, "sha256": sha(order), "listed": len(listed), "top_n": int(top_n), "installed": names}
    rec["settings"].append("none: the first %d names of usage-order.txt installed from catalog/skills, nothing else" % len(names))
clash = sorted(set(held) & set(names))
if clash:
    refuse("the skills root %s already holds %d entries named like skills the arm installs (%s)" % (root, len(clash), ", ".join(clash[:5])))
rec["install"].update(source=source, skills=len(names), names=names, kept=held)
if source:
    os.makedirs(root, exist_ok=True)
    for n in names:
        shutil.copytree(os.path.join(source, n), os.path.join(root, n))
    rec["install"]["tree_sha256"] = tree(root, names)
    if digest_key and rec["install"]["tree_sha256"] != (meta.get("files") or {}).get(digest_key):
        refuse("the installed tree's digest %s is not kit.json's %s digest" % (rec["install"]["tree_sha256"], digest_key))
    if arm in ("native", "resolver"):
        t = meta["catalog_mtime_s"]
        for n in names:
            for d, _, fs in os.walk(os.path.join(root, n)):
                for f in fs:
                    os.utime(os.path.join(d, f), (t, t))
                os.utime(d, (t, t))
        os.utime(root, (t, t))
        rec["install"]["mtime_s"] = t
if arm == "names-only":
    config_set("skills.limits", {"maxCandidatesPerRoot": 1000, "maxSkillsLoadedPerSource": 1000, "maxSkillsInPrompt": 1000, "maxSkillsPromptChars": 1000000})
    note(config_path)
elif arm == "no-catalog":
    rec["settings"].append("nothing installed in %s" % root)
    config_set("skills.allowBundled", ["he-no-bundled-skill"])
    note(config_path)
if arm in ("native", "resolver"):
    home = os.path.join(state, "gbrain-home")
    if os.path.lexists(home):
        refuse("the destination exists and the arm does not overwrite it: %s" % home)
    shutil.copytree(kit_home, home)
    for d, _, fs in sorted(os.walk(home)):
        for f in sorted(fs):
            note(os.path.join(d, f))
    hook, hook_config = os.path.join(kit, "bin", "he-skill-hook"), os.path.join(state, "hook.json")
    mode = "shadow" if arm == "native" else "push"
    put(hook_config, json.dumps({"harness": "openclaw", "arm": arm, "mode": mode, "gbrain": os.path.join(kit, "bin", "gbrain"), "gbrain_home": home,
        "catalog": "he-skills", "expect_catalog": receipt["catalog_hash"], "receipt": receipt_path, "status_dir": os.path.join(logs, "skill-resolver"),
        "turn_file": os.path.join(state, "turn.json"), "top_k": 5, "timeout_ms": 10000}).encode())
    for name in ("package.json", "openclaw.plugin.json", "index.js"):
        try:
            data = open(os.path.join(kit, "openclaw-plugin", name), "rb").read()
        except OSError as e:
            refuse("the kit's plugin template is incomplete: %s" % e)
        if name == "index.js":
            for marker, value in ((b'"__HE_SKILL_HOOK__"', hook), (b'"__HE_SKILL_CONFIG__"', hook_config)):
                if data.count(marker) != 1:
                    refuse("the plugin template's index.js does not carry the placeholder %s exactly once" % marker.decode())
                data = data.replace(marker, json.dumps(value).encode())
        put(os.path.join(plugin, name), data)
    rec["settings"] += ["GBRAIN_SKILLS_NO_AUTOREBUILD=1 in the adapter's environment",
        "the plugin he-skill-resolver: before_prompt_build runs %s %s (mode %s)%s" % (hook, hook_config, mode, ", and returns the block as appendContext" if mode == "push" else ", injecting nothing")]
    rec["hook"] = {"plugin_dir": plugin, "status": "pending", "config": hook_config, "mode": mode, "commands": ["openclaw plugins install --link %s --force --accept-capabilities" % plugin,
        "openclaw plugins enable he-skill-resolver", "openclaw config set plugins.entries.he-skill-resolver.hooks.allowConversationAccess true"]}
rec.update(status="ok", code=None)
write()
print("ok %d %s %s %s" % (len(names), json.dumps(meta.get("catalog_hash")), json.dumps(receipt.get("catalog_hash")), json.dumps(receipt.get("index_hash"))))
PY
)
  skill_code=$?
  set -e
  log "skills arm $skill_arm: ${skill_line:-HE-ADAPTER-007 the skills arm could not be applied: the arm step failed before it could report; see stderr.log}"
  [ "$skill_code" -eq 0 ] || exit 2
  read -r _ skill_count skill_catalog skill_gbrain_catalog skill_index <<< "$skill_line"
  skill_hook=none
  if [ "$skill_arm" = native ] || [ "$skill_arm" = resolver ]; then
    set +e
    skill_err="$HE_LOG_DIR/skill-arm.openclaw.log"
    skill_plugin="$OPENCLAW_STATE_DIR/he-skill-resolver"
    { openclaw plugins install --link "$skill_plugin" --force --accept-capabilities && openclaw plugins enable he-skill-resolver && openclaw config set plugins.entries.he-skill-resolver.hooks.allowConversationAccess true; } >> "$skill_err" 2>&1
    skill_hook_code=$?
    openclaw plugins inspect he-skill-resolver --runtime --json > "$HE_LOG_DIR/skill-arm.openclaw.json" 2>> "$skill_err"
    skill_inspect_code=$?
    skill_hook_line=$(python3 - "$HE_LOG_DIR/skill-arm.openclaw.json" "$HE_LOG_DIR/skill-arm.json" "$skill_hook_code" "$skill_inspect_code" "$OPENCLAW_CONFIG_PATH" <<'PY'
import hashlib, json, os, sys
inspect_path, rec_path, hook_code, inspect_code, config = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4]), sys.argv[5]
rec = json.load(open(rec_path))
def done(status, detail):
    rec["hook"].update(status=status, detail=detail)
    if os.path.isfile(config):
        rec["hook"]["config_sha256_after"] = hashlib.sha256(open(config, "rb").read()).hexdigest()
    if status != "loaded":
        rec.update(status="error", code="HE-ADAPTER-007", error="the skill-resolver plugin is not loaded: " + detail)
    json.dump(rec, open(rec_path + ".tmp", "w"))
    os.replace(rec_path + ".tmp", rec_path)
    print(("ok " if status == "loaded" else "HE-ADAPTER-007 the skill-resolver plugin is not loaded: ") + detail)
    sys.exit(0 if status == "loaded" else 1)
if hook_code != 0:
    done("error", "an openclaw plugins/config command exited %d (skill-arm.openclaw.log)" % hook_code)
if inspect_code != 0:
    done("error", "openclaw plugins inspect he-skill-resolver --runtime exited %d" % inspect_code)
try:
    doc = json.load(open(inspect_path))
except ValueError as e:
    done("error", "plugins inspect printed no JSON: %s" % e)
plugin = doc.get("plugin") or {}
hooks = [h.get("name") for h in (doc.get("typedHooks") or [])]
if plugin.get("status") != "loaded" or not plugin.get("enabled") or "before_prompt_build" not in hooks:
    done("error", "status %r enabled %r typed hooks %r" % (plugin.get("status"), plugin.get("enabled"), hooks))
done("loaded", "he-skill-resolver loaded (status %s, hooks %s, source %s)" % (plugin.get("status"), ",".join(hooks), plugin.get("source")))
PY
)
    skill_hook_ok=$?
    set -e
    log "skills arm hook: $skill_hook_line"
    [ "$skill_hook_ok" -eq 0 ] || exit 2
    skill_hook=loaded
  fi
  skill_arm_json=$(printf ',"skill_arm":{"arm":"%s","catalog_hash":%s,"gbrain_catalog_hash":%s,"index_hash":%s,"skills_installed":%s,"hook":"%s"}' "$skill_arm" "$skill_catalog" "$skill_gbrain_catalog" "$skill_index" "$skill_count" "$skill_hook")
fi

# owner-identity (internal-task): HE_OWNER_CARD_B64 is the cell's owner card (Cell.owner_card, base64 of the set's world/owner-card.md,
# runner/trial/owner-card.ts). It is appended to $HE_WORKSPACE_DIR/AGENTS.md, the workspace bootstrap file OpenClaw injects into the
# system prompt's Project Context (the route-startup file), after anything the gbrain installer wrote there: a blank line when the
# file already has bytes, the card, a newline. The serve entry only: on the run entry /workspace is the task workspace, as for
# route-startup. $HE_LOG_DIR/owner-card.json records the card's sha256 and length, the file, whether it existed and its sha256
# after; ready carries owner_card. A card that is empty, over 4,000 bytes or not canonical base64, or a run entry, is
# HE-ADAPTER-007, exit 2 before ready. Unset, nothing here runs. A card already in the file is not written again (a mid-trial restart re-runs
# this on the same state); owner-card.json says already_present.
owner_card_json=''
if [ -n "${HE_OWNER_CARD_B64:-}" ]; then
  [ "$entry" = serve ] || { log "HE-ADAPTER-007 HE_OWNER_CARD_B64 is applied for the serve entry only; on the run entry it would write into the task workspace"; exit 2; }
  set +e
  owner_card_line=$(node - "$HE_WORKSPACE_DIR/AGENTS.md" "$HE_LOG_DIR/owner-card.json" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const [file, recPath] = process.argv.slice(2);
const b64 = process.env.HE_OWNER_CARD_B64;
const card = Buffer.from(b64, "base64");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const rec = { file, card_sha256: sha(card), card_bytes: card.length, existed: fs.existsSync(file) };
if (!card.length || card.length > 4000 || card.toString("base64") !== b64) {
  Object.assign(rec, { status: "error", code: "HE-ADAPTER-007", error: "HE_OWNER_CARD_B64 is empty, over 4,000 bytes or not canonical base64" });
  fs.writeFileSync(recPath, JSON.stringify(rec) + "\n");
  console.log("HE-ADAPTER-007 " + rec.error);
  process.exit(2);
}
fs.mkdirSync(path.dirname(file), { recursive: true });
const before = rec.existed ? fs.readFileSync(file) : Buffer.alloc(0);
const present = before.includes(card);
const after = present ? before : Buffer.concat([before, Buffer.from(before.length ? "\n\n" : ""), card, Buffer.from("\n")]);
if (!present) fs.writeFileSync(file, after);
Object.assign(rec, { bytes_before: before.length, already_present: present, file_sha256: sha(after), status: "ok", code: null });
fs.writeFileSync(recPath, JSON.stringify(rec) + "\n");
console.log("ok " + rec.card_sha256 + " " + rec.existed);
JS
)
  owner_card_code=$?
  set -e
  log "owner card: ${owner_card_line:-HE-ADAPTER-007 the owner card could not be written; see stderr.log}"
  [ "$owner_card_code" -eq 0 ] || exit 2
  read -r _ owner_card_sha owner_card_existed <<< "$owner_card_line"
  owner_card_json=$(printf ',"owner_card":{"file":"%s","card_sha256":"%s","appended_to_existing":%s}' "$HE_WORKSPACE_DIR/AGENTS.md" "$owner_card_sha" "$owner_card_existed")
fi

# Continuity Turn-1 <= 2048 B push envelope (CF-6): when HE_TURN1_ENVELOPE_FILE is set, validate non-empty <= 2048 B,
# materialize hook-only plugin he-turn1-envelope (before_prompt_build -> prependContext when emit=1), install/enable/inspect
# via openclaw plugins CLI, verify emit=1/emit=0 directly, and record turn1-envelope.json. Unset: nothing runs.
turn1_envelope_json=''
turn1_envelope_on=0
if [ -n "${HE_TURN1_ENVELOPE_FILE:-}" ]; then
  [ "$entry" = serve ] || { log "HE-XHANDOFF-001 HE_TURN1_ENVELOPE_FILE is applied for the serve entry only"; exit 2; }
  set +e
  turn1_prep_line=$(node - "$OPENCLAW_STATE_DIR" "$HE_SESSION_STATE_DIR/he-turn1" "$HE_LOG_DIR/turn1-envelope.json" "$HE_TURN1_ENVELOPE_FILE" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const [stateRoot, turn1Dir, recPath, srcPath] = process.argv.slice(2);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const rec = { status: "error", code: "HE-XHANDOFF-001", harness: "openclaw", source: srcPath, bytes: null, sha256: null, hook: null, error: null };
const fail = (msg) => { rec.error = msg; fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n"); console.log("HE-XHANDOFF-001 " + msg); process.exit(2); };
let raw;
try { const st = fs.statSync(srcPath); if (!st.isFile()) fail("HE_TURN1_ENVELOPE_FILE is not a regular file"); raw = fs.readFileSync(srcPath); } catch (e) { fail("unreadable HE_TURN1_ENVELOPE_FILE: " + e.message); }
rec.bytes = raw.length; rec.sha256 = sha(raw);
if (raw.length === 0 || raw.length > 2048) fail("HE_TURN1_ENVELOPE_FILE must be 1..2048 bytes, got " + raw.length);
try { new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { fail("HE_TURN1_ENVELOPE_FILE is not valid UTF-8"); }
fs.mkdirSync(turn1Dir, { recursive: true });
const envCopy = path.join(turn1Dir, "envelope.txt"), emitFlag = path.join(turn1Dir, "emit");
fs.writeFileSync(envCopy, raw);
const pluginDir = path.join(stateRoot, "he-turn1-envelope");
fs.mkdirSync(pluginDir, { recursive: true });
fs.writeFileSync(path.join(pluginDir, "package.json"), JSON.stringify({ name: "he-turn1-envelope", version: "1.0.0", private: true, type: "module", openclaw: { extensions: ["./index.js"] } }, null, 2) + "\n");
fs.writeFileSync(path.join(pluginDir, "openclaw.plugin.json"), JSON.stringify({ id: "he-turn1-envelope", name: "harness-evals turn1 envelope", configSchema: { type: "object", additionalProperties: false } }, null, 2) + "\n");
const indexJs = [
  "import { readFileSync } from 'node:fs';",
  "const ENVELOPE_PATH = " + JSON.stringify(envCopy) + ";",
  "const FLAG = " + JSON.stringify(emitFlag) + ";",
  "const emit = () => { try { return readFileSync(FLAG, 'utf8').trim() === 'emit=1'; } catch { return false; } };",
  "export default {",
  "  id: 'he-turn1-envelope',",
  "  name: 'harness-evals turn1 envelope',",
  "  description: 'Prepends bounded <=2048 B Turn-1 continuity envelope when emit=1.',",
  "  register(api) {",
  "    api.on('before_prompt_build', () => (emit() ? { prependContext: readFileSync(ENVELOPE_PATH, 'utf8') } : undefined));",
  "  },",
  "};",
  ""
].join("\n");
fs.writeFileSync(path.join(pluginDir, "index.js"), indexJs);
rec.hook = { event: "before_prompt_build", plugin_dir: pluginDir, emit_flag: emitFlag, envelope_path: envCopy, status: "pending" };
fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n");
console.log("ok " + rec.bytes + " " + rec.sha256 + " " + pluginDir);
JS
)
  turn1_prep_code=$?
  set -e
  log "turn1 envelope prep: ${turn1_prep_line:-HE-XHANDOFF-001 turn1 envelope prep failed}"
  [ "$turn1_prep_code" -eq 0 ] || exit 2
  read -r _ turn1_bytes turn1_sha turn1_plugin <<< "$turn1_prep_line"
  set +e
  turn1_err="$HE_LOG_DIR/turn1-envelope.openclaw.log"
  { openclaw plugins install --link "$turn1_plugin" --force --accept-capabilities && openclaw plugins enable he-turn1-envelope && openclaw config set plugins.entries.he-turn1-envelope.hooks.allowConversationAccess true; } > "$turn1_err" 2>&1
  turn1_hook_code=$?
  openclaw plugins inspect he-turn1-envelope --runtime --json > "$HE_LOG_DIR/turn1-envelope.openclaw.json" 2>> "$turn1_err"
  turn1_inspect_code=$?
  turn1_verify_line=$(node --input-type=module -e '
import fs from "node:fs";
import path from "node:path";
const [inspectPath, recPath, hookCode, inspectCode, pluginDir, turn1Dir] = process.argv.slice(1);
const rec = JSON.parse(fs.readFileSync(recPath, "utf8"));
const fail = (msg) => { rec.status = "error"; rec.code = "HE-XHANDOFF-001"; rec.error = msg; rec.hook.status = "error"; fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n"); console.log("HE-XHANDOFF-001 " + msg); process.exit(2); };
if (Number(hookCode) !== 0) fail("openclaw plugins install/enable exited " + hookCode);
if (Number(inspectCode) !== 0) fail("openclaw plugins inspect exited " + inspectCode);
let doc; try { doc = JSON.parse(fs.readFileSync(inspectPath, "utf8")); } catch (e) { fail("inspect invalid JSON: " + e.message); }
const hooks = (doc.typedHooks || []).map((h) => h.name);
if (doc.plugin?.status !== "loaded" || !doc.plugin?.enabled || !hooks.includes("before_prompt_build")) fail("plugin not loaded with before_prompt_build");
const handlers = {};
(await import(path.join(pluginDir, "index.js"))).default.register({ on: (name, fn) => { handlers[name] = fn; } });
const emitFlag = path.join(turn1Dir, "emit");
const expected = fs.readFileSync(path.join(turn1Dir, "envelope.txt"), "utf8");
fs.writeFileSync(emitFlag, "emit=1");
const out1 = await handlers.before_prompt_build({}, {});
fs.writeFileSync(emitFlag, "emit=0");
const out0 = await handlers.before_prompt_build({}, {});
fs.rmSync(emitFlag, { force: true });
if (out1?.prependContext !== expected) fail("before_prompt_build did not return exact envelope on emit=1");
if (out0 !== undefined) fail("before_prompt_build emitted context on emit=0");
rec.status = "ok"; rec.code = null; rec.hook.status = "loaded";
fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n");
console.log("ok loaded");
' "$HE_LOG_DIR/turn1-envelope.openclaw.json" "$HE_LOG_DIR/turn1-envelope.json" "$turn1_hook_code" "$turn1_inspect_code" "$turn1_plugin" "$HE_SESSION_STATE_DIR/he-turn1")
  turn1_verify_code=$?
  set -e
  log "turn1 envelope hook: ${turn1_verify_line:-HE-XHANDOFF-001 verification failed}"
  [ "$turn1_verify_code" -eq 0 ] || exit 2
  turn1_envelope_on=1
  turn1_envelope_json=$(printf ',"turn1_envelope":{"bytes":%s,"sha256":"%s","hook":"before_prompt_build"}' "$turn1_bytes" "$turn1_sha")
fi

# A model error is a provider status, a proxy refusal, a rate limit or an auth
# failure in the envelope or on stderr; everything else that fails is OpenClaw's.
model_error_pattern='"status":\s*(401|402|403|404|429|5[0-9]{2})|metering proxy|rate.?limit|overloaded|api error|authentication|invalid.*api.?key|HTTP (401|402|403|404|429|5[0-9]{2})'
# internal-task: a Particle cell uses this pattern unchanged, so a provider 400 is exit 2 as on every other cell. Plan decision 12
# (a Particle 400 with code invalid_value or unsupported_parameter is model_error) belongs to the runner, which reads the
# metering proxy's record of the upstream status and code; OpenClaw's output does not carry error.code.

if [ "$entry" = "run" ]; then
  [ -r "$HE_WORKSPACE_DIR/instruction.md" ] || { log "no readable $HE_WORKSPACE_DIR/instruction.md"; exit 2; }
  set +e
  # OpenClaw appends its stderr to stderr.log itself, not through the tee above, which bash never waits for: the model-error
  # grep below then sees every line OpenClaw printed, where through the tee a loaded machine could run it first.
  timeout -k 60 "$HE_TIME_BUDGET_S" openclaw agent exec \
    --message-file "$HE_WORKSPACE_DIR/instruction.md" \
    --cwd "$HE_WORKSPACE_DIR" \
    --config "$OPENCLAW_CONFIG_PATH" \
    --state-dir "$OPENCLAW_STATE_DIR/exec" \
    --model "$provider/$HE_MODEL_NAME" \
    --timeout "$HE_TIME_BUDGET_S" \
    --json > "$HE_LOG_DIR/openclaw-exec.json" 2>> "$HE_LOG_DIR/stderr.log"
  code=$?
  set -e
  # openclaw agent exec: 0 completed, 1 model or result error, 2 its own timeout.
  case "$code" in
    0) log "completed"; exit 0 ;;
    124|137) log "wall clock exceeded (HE_TIME_BUDGET_S=$HE_TIME_BUDGET_S)"; exit 124 ;;
  esac
  if grep -Eqi "$model_error_pattern" "$HE_LOG_DIR/openclaw-exec.json" "$HE_LOG_DIR/stderr.log"; then
    log "model error (openclaw exit $code)"; exit 3
  fi
  log "harness error (openclaw exit $code)"; exit 2
fi

# ---- serve ----------------------------------------------------------------------------------------
: "${HE_TURNS_DIR:=/he-turns}"
# Install mode needs no world server and registers no MCP server: OpenClaw loads only what the agent and gbrain configure.
if [ "$install_mode" = 0 ]; then
  [ -n "${HE_WORLD_MCP_URL:-}" ] && [ -n "${HE_WORLD_MCP_TOKEN:-}" ] || { log "serve needs HE_WORLD_MCP_URL and HE_WORLD_MCP_TOKEN"; exit 2; }
fi
mkdir -p "$HE_TURNS_DIR" "$HE_LOG_DIR/turns"

if [ "$install_mode" = 0 ]; then
  # The world-MCP server goes into mcp.servers.world of the config copy through
  # OpenClaw's own registry command, which validates and saves it. The bearer
  # token is the per-trial bot token the world minted (in the redaction set).
  world_def=$(node -e 'process.stdout.write(JSON.stringify({ url: process.env.HE_WORLD_MCP_URL, transport: "streamable-http", headers: { Authorization: "Bearer " + process.env.HE_WORLD_MCP_TOKEN }, connectionTimeoutMs: 30000, requestTimeoutMs: 120000 }))')
  openclaw mcp set world "$world_def" >> "$HE_LOG_DIR/adapter.log" 2>&1 || { log "openclaw mcp set world failed"; exit 2; }
  # The gbrain arm (docs/gbrain-arm.md): with HE_GBRAIN_MCP_URL and HE_GBRAIN_MCP_TOKEN set, a second server named
  # gbrain goes in beside world the same way. The URL is the world's /gbrain tap and the token the same bot token,
  # so the registration is byte-for-byte the world's shape with another name. Unset, nothing here runs.
  if [ -n "${HE_GBRAIN_MCP_URL:-}" ] && [ -n "${HE_GBRAIN_MCP_TOKEN:-}" ]; then
    gbrain_def=$(node -e 'process.stdout.write(JSON.stringify({ url: process.env.HE_GBRAIN_MCP_URL, transport: "streamable-http", headers: { Authorization: "Bearer " + process.env.HE_GBRAIN_MCP_TOKEN }, connectionTimeoutMs: 30000, requestTimeoutMs: 120000 }))')
    openclaw mcp set gbrain "$gbrain_def" >> "$HE_LOG_DIR/adapter.log" 2>&1 || { log "openclaw mcp set gbrain failed"; exit 2; }
    log "gbrain MCP wired as a second server (gbrain) through the world tap"
  fi
  if openclaw mcp probe > "$HE_LOG_DIR/openclaw-mcp-probe.log" 2>&1; then
    log "world-MCP wired: $(grep -m1 -- '- world' "$HE_LOG_DIR/openclaw-mcp-probe.log" | sed 's/^ *//')"
    [ -n "${HE_GBRAIN_MCP_URL:-}" ] && log "gbrain probe: $(grep -m1 -- '- gbrain' "$HE_LOG_DIR/openclaw-mcp-probe.log" | sed 's/^ *//')"
  else
    log "world-MCP probe failed (see openclaw-mcp-probe.log); turns will show whether tools reach the world"
  fi
  [ -n "${HE_GBRAIN_MCP_URL:-}" ] && { openclaw mcp list > "$HE_LOG_DIR/openclaw-mcp-list.log" 2>&1 || true; }
fi

# One serve turn: write the prompt to a file under HE_LOG_DIR, run the embedded agent in the
# conversation's session, and leave the JSON envelope beside it. Arguments: request path, session
# key, turn name, budget. Returns the mapped exit code; the reply text is in <turn>.reply.txt.
serve_turn() {
  local req=$1 key=$2 name=$3 budget=$4 code
  local prompt="$HE_LOG_DIR/turns/$name.prompt.md" envelope="$HE_LOG_DIR/turns/$name.openclaw.json" err="$HE_LOG_DIR/turns/$name.stderr.log"
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).prompt)' "$req" > "$prompt"
  set +e
  # OpenClaw's own deadline is the budget; the outer timeout is a backstop for its retry loop. Both
  # fire well inside the runner's 60 s grace. OpenClaw appends its stderr to the turn's stderr log itself, not through a tee
  # that bash never waits for, so the model-error grep below sees every line it printed.
  timeout -k 5 "$((budget + 15))" openclaw agent --local \
    --session-key "agent:main:$key" \
    --message-file "$prompt" \
    --model "$provider/$HE_MODEL_NAME" \
    --timeout "$budget" \
    ${thinking[@]+"${thinking[@]}"} \
    --json > "$envelope" 2>> "$err"
  code=$?
  set -e
  node -e '
    const fs = require("fs");
    let env = {}; try { env = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch {}
    const r = env.result ?? env;
    const texts = [];
    if (typeof r.final === "string") texts.push(r.final);
    else if (Array.isArray(r.payloads)) for (const p of r.payloads) if (p && typeof p.text === "string") texts.push(p.text);
    fs.writeFileSync(process.argv[2], texts.join("\n").trim());
    const status = r.status ?? env.status ?? (env.ok === false ? "error" : "ok");
    const errText = JSON.stringify(r.error ?? env.error ?? "");
    fs.writeFileSync(process.argv[3], JSON.stringify({ status, error: errText }));
  ' "$envelope" "$HE_LOG_DIR/turns/$name.reply.txt" "$HE_LOG_DIR/turns/$name.status.json"
  local status; status=$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).status)' "$HE_LOG_DIR/turns/$name.status.json")
  case "$code:$status" in
    0:ok) return 0 ;;
    124:*|137:*|*:timeout) return 124 ;;
  esac
  if grep -Eqi "$model_error_pattern" "$envelope" "$err" "$HE_LOG_DIR/turns/$name.status.json"; then return 3; fi
  return 2
}

write_response() {
  local resp=$1 turn=$2 code=$3 reply_file=$4 started=$5 ended=$6 detail=$7
  node -e '
    const fs = require("fs");
    const [resp, turn, code, replyFile, started, ended, detail] = process.argv.slice(1);
    const exit = Number(code);
    const out = { turn: Number(turn), exit, reply_text: exit === 0 ? fs.readFileSync(replyFile, "utf8") : null, started_at: started, ended_at: ended };
    if (detail) out.detail = detail;
    fs.writeFileSync(resp + ".tmp", JSON.stringify(out));
    fs.renameSync(resp + ".tmp", resp);
  ' "$resp" "$turn" "$code" "$reply_file" "$started" "$ended" "$detail"
}

# Install mode, after each member turn and before its probe and response: every OpenClaw session event written since the last
# export, decoded, to $HE_LOG_DIR/turns/<turn>.openclaw-session.jsonl, so the turn's tool calls (assistant toolCall blocks with
# their arguments) and tool results (toolResult messages with their content) sit beside its envelope. The source is table
# transcript_events in OPENCLAW_STATE_DIR/agents/<agent>/agent/openclaw-agent.sqlite, read from a scratch copy; a session's
# highest exported seq is kept in $HE_SESSION_STATE_DIR/he-install/openclaw-session.cursor.json, so a later session in the same
# state dir exports only its own events. One line per event: turn, db (relative to OPENCLAW_STATE_DIR), session_id, seq,
# created_at and event (the event JSON, or null with error "undecodable"). The proxy token, if a tool result shows it, is
# replaced by [HE_MODEL_API_KEY]. Prints the event count. Arguments: turn number, turn name.
openclaw_session_export() {
  mkdir -p "$HE_SESSION_STATE_DIR/he-install"
  node --no-warnings - "$1" "$HE_LOG_DIR/turns/$2.openclaw-session.jsonl" "$HE_SESSION_STATE_DIR/he-install/openclaw-session.cursor.json" "$HE_MODEL_API_KEY_FILE" <<'JS'
const fs = require("fs"), os = require("os"), path = require("path"), zlib = require("zlib");
const { DatabaseSync } = require("node:sqlite");
const [turn, out, cursorPath, keyFile] = process.argv.slice(2);
const state = process.env.OPENCLAW_STATE_DIR;
let cursor = {};
try { cursor = JSON.parse(fs.readFileSync(cursorPath, "utf8")); } catch {}
const agents = path.join(state, "agents");
const dbs = fs.existsSync(agents) ? fs.readdirSync(agents).map(a => path.join("agents", a, "agent", "openclaw-agent.sqlite")).filter(p => fs.existsSync(path.join(state, p))) : [];
const lines = [];
for (const rel of dbs) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "he-openclaw-session-"));
  try {
    for (const side of ["", "-wal", "-shm"]) if (fs.existsSync(path.join(state, rel) + side)) fs.copyFileSync(path.join(state, rel) + side, path.join(scratch, "store.sqlite" + side));
    const db = new DatabaseSync(path.join(scratch, "store.sqlite"));
    const last = cursor[rel] || {};
    for (const r of db.prepare("select session_id, seq, created_at, event_json, event_zstd from transcript_events order by session_id, seq").all()) {
      if (r.session_id in last && r.seq <= last[r.session_id]) continue;
      const line = { turn: Number(turn), db: rel, session_id: r.session_id, seq: r.seq, created_at: r.created_at, event: null };
      try { line.event = JSON.parse(r.event_json ?? new TextDecoder().decode(zlib.zstdDecompressSync(r.event_zstd))); } catch { line.error = "undecodable"; }
      lines.push(JSON.stringify(line));
      last[r.session_id] = r.seq;
    }
    db.close();
    cursor[rel] = last;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
const token = fs.readFileSync(keyFile, "utf8").trim();
let text = lines.map(l => l + "\n").join("");
if (token) text = text.split(token).join("[HE_MODEL_API_KEY]");
fs.writeFileSync(out + ".tmp", text);
fs.renameSync(out + ".tmp", out);
fs.writeFileSync(cursorPath + ".tmp", JSON.stringify(cursor));
fs.renameSync(cursorPath + ".tmp", cursorPath);
process.stdout.write(lines.length + " events from " + dbs.length + " store(s)");
JS
}

# internal-task (H10), route cells only: before each member turn, count the turn in its session (the adapter's session key; a
# session's first member turn is session_turn 1), write the emit flag the hook routes read (route-hook and route-placebo emit=1
# on every turn, route-once emit=1 on session_turn 1 only, the temp file renamed into place) and the turn's RouteTurnStatus to
# $HE_LOG_DIR/turns/<turn>.route.json: config, driver (cli), route, session_key in the TurnWindow form (<channel id>, or
# <channel id>:<thread_ts> in a thread), session_turn and emitted (null off the hook routes). Arguments: request path, adapter
# session key, turn name. Default cells never call it.
route_turn() {
  python3 - "$1" "$2" "$instruction_route" "$route_name" "$HE_SESSION_STATE_DIR/he-route" "$HE_LOG_DIR/turns/$3.route.json" <<'PY'
import json, os, sys
req, key, config, route, state, out = sys.argv[1:7]
r = json.load(open(req))
os.makedirs(state, exist_ok=True)
def put(path, text):
    with open(path + ".tmp", "w") as f:
        f.write(text)
    os.replace(path + ".tmp", path)
sessions_path = os.path.join(state, "sessions.json")
try:
    sessions = json.load(open(sessions_path))
except (OSError, ValueError):
    sessions = {}
sessions[key] = sessions.get(key, 0) + 1
put(sessions_path, json.dumps(sessions, sort_keys=True))
emitted = None
if route in ("route-hook", "route-once", "route-placebo"):
    emitted = route != "route-once" or sessions[key] == 1
    put(os.path.join(state, "emit"), "emit=1" if emitted else "emit=0")
session_key = r["channel"]["id"] + (":" + str(r["thread_ts"]) if r.get("thread_ts") else "")
put(out, json.dumps({"config": config, "driver": "cli", "route": route, "session_key": session_key, "session_turn": sessions[key], "emitted": emitted}))
PY
}

# internal-task, the skills arms native and resolver only: before each member turn, write the turn context the hook wrapper reads,
# $HE_SESSION_STATE_DIR/he-skills/turn.json (temp file renamed into place): turn, name (the turn file's base name), session_key
# (the adapter's session key), window_key (<channel id>, or <channel id>:<thread_ts> in a thread), session_turn (1 on a
# session's first member turn), message (the member's own message, the request's text, not the full prompt the harness receives)
# and previous_user_message (the session's previous member message, absent on its first turn). The counts and last messages are
# kept in he-skills/sessions.json. Arguments: request path, adapter session key,
# turn name. Other cells never call it.
skill_turn() {
  python3 - "$1" "$2" "$3" "$HE_SESSION_STATE_DIR/he-skills" <<'PY'
import json, os, sys
req, key, name, state = sys.argv[1:5]
r = json.load(open(req))
def put(path, text):
    with open(path + ".tmp", "w") as f:
        f.write(text)
    os.replace(path + ".tmp", path)
sessions_path = os.path.join(state, "sessions.json")
try:
    sessions = json.load(open(sessions_path))
except (OSError, ValueError):
    sessions = {}
last = sessions.get(key) or {"turns": 0, "last_message": None}
turn = {"turn": r["turn"], "name": name, "session_key": key, "window_key": r["channel"]["id"] + (":" + str(r["thread_ts"]) if r.get("thread_ts") else ""),
        "session_turn": last["turns"] + 1, "message": r["text"]}
if last["last_message"] is not None:
    turn["previous_user_message"] = last["last_message"]
sessions[key] = {"turns": last["turns"] + 1, "last_message": r["text"]}
put(sessions_path, json.dumps(sessions, sort_keys=True))
put(os.path.join(state, "turn.json"), json.dumps(turn))
PY
}

stopping=0
if [ -n "${HE_STOP_FILE:-}" ]; then : > "$HE_STOP_FILE.armed"; else trap 'stopping=1' TERM INT; fi
# Install mode: the watcher starts before ready and stops by itself once this process is gone.
if [ "$install_mode" = 1 ]; then bash "$HE_INSTALL_DIR/probe.sh" watch openclaw "$HE_LOG_DIR/install-watch.ndjson" $$ > /dev/null 2>> "$HE_LOG_DIR/install-watch.stderr.log" & fi
if [ "$HE_SESSION_SCOPE" = turn ]; then session_keys='agent:main:turn:<NNNN>'; else session_keys='agent:main:dm:<member> | agent:main:channel:<id>'; fi
printf '{"harness":"openclaw","version":"%s","trial":"%s","ready_at":"%s","session_scope":"%s","session_keys":"%s","adapter_sha256":"%s"%s}\n' "${OPENCLAW_VERSION:-}" "$HE_TRIAL_ID" "$(now)" "$HE_SESSION_SCOPE" "$session_keys" "$adapter_sha256" "$gbrain_install_json$route_json$owner_card_json$turn1_envelope_json$skill_arm_json$sas_arm_json$install_json" > "$HE_LOG_DIR/ready.tmp"
mv "$HE_LOG_DIR/ready.tmp" "$HE_LOG_DIR/ready"
log "serve: ready; polling $HE_TURNS_DIR"
while { he_stop_check; [ "$stopping" -eq 0 ]; }; do
  for req in "$HE_TURNS_DIR"/turn-*.request.json; do
    [ -e "$req" ] || continue
    base=${req%.request.json}; name=$(basename "$base"); resp="$base.response.json"
    [ -e "$resp" ] && continue
    read -r turn budget key < <(node -e '
      const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      const base = process.env.HE_SESSION_SCOPE === "turn" ? "turn:" + String(r.turn).padStart(4, "0") : r.channel.type === "dm" ? "dm:" + r.actor.member : "channel:" + r.channel.id;
      // A thread turn (thread_ts set; thread = "new" in task.toml) is a new session in the same conversation.
      const key = r.thread_ts && process.env.HE_SESSION_SCOPE !== "turn" ? base + ":t" + r.thread_ts : base;
      process.stdout.write([r.turn, r.time_budget_s || process.env.HE_TIME_BUDGET_S, key].join(" ") + "\n");
    ' "$req")
    log "turn $turn: session $key, budget ${budget}s"
    [ "$instruction_route" = default ] || route_turn "$req" "$key" "$name"
    [ "$skill_hook" != loaded ] || skill_turn "$req" "$key" "$name"
    if [ "$turn1_envelope_on" = 1 ]; then
      node - "$HE_SESSION_STATE_DIR/he-turn1" "$key" "$HE_LOG_DIR/turns/$name.turn1-envelope.json" <<'JS'
const fs = require("fs"), path = require("path");
const [stateDir, key, out] = process.argv.slice(2);
const sp = path.join(stateDir, "sessions.json");
let sessions = {};
try { sessions = JSON.parse(fs.readFileSync(sp, "utf8")); } catch {}
const n = (sessions[key] || 0) + 1;
sessions[key] = n;
fs.writeFileSync(sp + ".tmp", JSON.stringify(sessions)); fs.renameSync(sp + ".tmp", sp);
const emitted = n === 1;
const ef = path.join(stateDir, "emit");
fs.writeFileSync(ef + ".tmp", emitted ? "emit=1" : "emit=0"); fs.renameSync(ef + ".tmp", ef);
fs.writeFileSync(out + ".tmp", JSON.stringify({ session_key: key, session_turn: n, emitted })); fs.renameSync(out + ".tmp", out);
JS
    fi
    started=$(now)
    set +e
    serve_turn "$req" "$key" "$name" "$budget" &
    tpid=$!
    he_turn_wait "$tpid" || { wait "$tpid"; code=$?; }
    if { he_stop_check; [ "$stopping" -eq 1 ]; } && kill -0 "$tpid" 2>/dev/null; then
      log "turn $turn: SIGTERM during the turn; stopping openclaw"
      pkill -TERM -P "$tpid" 2>/dev/null; kill -TERM "$tpid" 2>/dev/null; wait "$tpid"; code=143
    fi
    set -e
    ended=$(now)
    detail=""
    case "$code" in
      0) ;;
      124) detail="wall clock exceeded (${budget}s)" ;;
      3) detail="model error" ;;
      143) code=2; detail="stopped by SIGTERM during the turn" ;;
      *) code=2; detail="harness error" ;;
    esac
    if [ "$install_mode" = 1 ]; then
      if exported=$(openclaw_session_export "$turn" "$name"); then log "turn $turn: session export: $exported"; else log "turn $turn: session export failed; see stderr.log"; fi
    fi
    [ "$install_mode" = 0 ] || bash "$HE_INSTALL_DIR/probe.sh" state openclaw > "$HE_LOG_DIR/turns/$name.probe.json" || log "turn $turn: probe.sh state failed; see stderr.log"
    write_response "$resp" "$turn" "$code" "$HE_LOG_DIR/turns/$name.reply.txt" "$started" "$ended" "$detail"
    log "turn $turn: exit $code${detail:+ ($detail)}"
  done
  sleep 0.25
done
log "serve: stopped on signal"
exit 0
