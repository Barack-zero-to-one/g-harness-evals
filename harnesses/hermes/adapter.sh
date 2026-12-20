#!/usr/bin/env bash
# Hermes Agent adapter. Protocol: docs/adapters.md. Exit 0 completed, 2
# harness error, 3 model error, 124 wall clock.
#
#   run    one headless turn with `hermes chat --query-file` on /workspace/instruction.md
#   serve  the multi-user entry: the world-MCP server is appended to the
#          config copy under mcp_servers.world, then every TurnRequest in
#          HE_TURNS_DIR becomes one `hermes chat -c <key> --create-if-missing`
#          turn in the named session dm:<member> or channel:<id>, all in the
#          same HERMES_HOME, so Hermes's own session store and memory decide
#          what carries across conversations.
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
# Install mode (below) reads the token from HE_MODEL_API_KEY_FILE instead: a placeholder stands in for the check, unexported, and
# is unset before Hermes starts.
[ "${HE_INSTALL_MODE:-}" != 1 ] || HE_MODEL_API_KEY=install-mode-reads-HE_MODEL_API_KEY_FILE
: "${HE_MODEL_API_KEY:?HE_MODEL_API_KEY must be set}"
: "${HE_MODEL_NAME:=claude-sonnet-5-5}"
: "${HE_TIME_BUDGET_S:=300}"
: "${HE_TRIAL_ID:=unknown}"
# HE_SESSION_SCOPE=turn (the per-turn session cell, docs/adapters.md) is only implemented by the OpenClaw adapter;
# refusing it here keeps a cell that asks for it from silently running per-conversation sessions.
if [ "${HE_SESSION_SCOPE:-conversation}" != conversation ]; then echo "hermes adapter: HE_SESSION_SCOPE=${HE_SESSION_SCOPE} is not supported (only the openclaw adapter keys sessions per turn)" >&2; exit 2; fi

mkdir -p "$HE_LOG_DIR"
exec > >(tee -a "$HE_LOG_DIR/stdout.log") 2> >(tee -a "$HE_LOG_DIR/stderr.log" >&2)
log() { printf '%s hermes[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HE_TRIAL_ID" "$*" | tee -a "$HE_LOG_DIR/adapter.log" >&2; }
now() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
# internal-task: the sha256 of this adapter file goes into the ready file, so a trial record can prove which adapter ran (the runner's
# preflight compares the same hash in the image with the checkout, HE-ADAPTER-005).
adapter_sha256=$(sha256sum "${BASH_SOURCE[0]}" | cut -d' ' -f1)
# config/ sits beside this file (/opt/harness in the image), so a checkout's adapter run on the host reads the checkout's OpenAI
# template. The Anthropic copy below keeps its literal /opt/harness path, the line the gstack overlay copies.
harness_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

entry=${1:-run}
case "$entry" in
  run|serve) ;;
  *) log "unknown entry point: $entry; 'run' and 'serve' are implemented"; exit 2 ;;
esac

# internal-task, install mode (docs/adapters.md, "Install mode"): HE_INSTALL_MODE=1 runs the gbrain install eval. The serve entry starts
# from the adapter's config template and keeps whatever the agent and gbrain write across sessions (HERMES_HOME), with no world MCP
# server. The proxy token goes into $HERMES_HOME/.env (mode 0600), which Hermes loads itself, as ANTHROPIC_API_KEY (OPENAI_API_KEY
# on an OpenAI, Particle or OpenRouter cell); neither is exported, so no shell the agent starts gets it from this adapter. Hermes's
# terminal tool also drops both names from every shell it starts (tools/environments/local_env_policy.py at v2026.9.24).
# HE_INSTALL_DIR/probe.sh records the install state after every turn (turns/turn-NNNN.probe.json) and every second as a watcher
# (install-watch.ndjson). The run entry, a route config, HE_GBRAIN_INSTALL, HE_GBRAIN_MCP_URL, a missing, empty or unreadable token
# file, or no probe.sh is HE-INSTALL-003 and exit 2 before ready. Unset, nothing here runs.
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
  unset ANTHROPIC_API_KEY OPENAI_API_KEY
  export -n HE_MODEL_API_KEY HE_MODEL_API_KEY_FILE
fi

# internal-task: HE_HARNESS_CONFIG (the cell's config) names the instruction route, applied below after the gbrain install. Unset,
# empty or default changes nothing; any other value that is not a route is refused here, before anything is written. internal-task
# (H10) adds route-once and route-placebo (the route-hook hook, docs/adapters.md "Emit flag"), route-told (the route-skill skill;
# the told sentence is in the cell's preamble, which the runner carries) and the slot routes route-slot-told@<id> and
# route-slot-skill@<id> (the bundle byte-copied under routes/slots/<id>/, its bundle_sha256 re-checked here). The grammar is
# [<driver>+]<route>[@<slot_id>] (runner/contracts.ts parseRouteConfig); a driver prefix is Claude Code's only.
instruction_route=${HE_HARNESS_CONFIG:-default}
route_slot=''
skill_config='' sas_config=''
case "$instruction_route" in
  default|route-tool|route-system|route-startup|route-hook|route-once|route-placebo|route-skill|route-told) ;;
  *+*) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route names a driver; only claude-code takes a driver prefix (docs/adapters.md, \"Route config\")"; exit 2 ;;
  route-slot-told@*|route-slot-skill@*)
    route_slot=${instruction_route#*@}
    [[ "$route_slot" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route needs @<slot_id> matching [a-z0-9][a-z0-9-]{0,62}"; exit 2; } ;;
  skills-native|skills-resolver|skills-names-only|skills-no-catalog)
    # internal-task: a skills arm (scripts/skill-resolver/ARMS.md), applied below after the instruction routes. It is not a route, so
    # the route code below sees default and writes nothing.
    [ "$entry" = serve ] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only (scripts/skill-resolver/ARMS.md)"; exit 2; }
    skill_config=$instruction_route
    instruction_route=default ;;
  skills-catalog|skills-gbrain-setup|skills-gbrain-pins|skills-catalog-system-preamble|skills-gbrain-setup-system-preamble|skills-gbrain-pins-system-preamble)
    # A skills-at-scale arm (scripts/skills-at-scale/README.md), applied below after the instruction routes. The
    # -system-preamble variants also put the task preamble's fixed text in config.yaml agent.system_prompt (sas-arm does it).
    [ "$entry" = serve ] || { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is applied for the serve entry only (scripts/skills-at-scale/README.md)"; exit 2; }
    sas_config=$instruction_route
    instruction_route=default ;;
  skills-usage-ordered) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=skills-usage-ordered is an OpenClaw arm; Hermes takes skills-native, skills-resolver, skills-names-only and skills-no-catalog (scripts/skill-resolver/ARMS.md)"; exit 2 ;;
  *) log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$instruction_route is not a Hermes config (default, route-tool, route-system, route-startup, route-hook, route-once, route-placebo, route-skill, route-told, route-slot-told@<id>, route-slot-skill@<id>)"; exit 2 ;;
esac
route_name=${instruction_route%@*}

# HERMES_HOME holds config, memories, skills, sessions and logs: all state.
export HOME="$HE_SESSION_STATE_DIR"
# Install mode: each harness session starts with the PATH a fresh terminal would have after an installer edited the shell rc
# (no rc file is sourced), so an MCP server or hook that gbrain wires by a bun-shebang script finds bun and gbrain.
[ "$install_mode" = 0 ] || export PATH="$PATH:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.local/bin"
export HERMES_HOME="$HE_SESSION_STATE_DIR/hermes"
mkdir -p "$HERMES_HOME"
# internal-task: the provider is the cell model's prefix, which the runner puts in the proxy URL as its last path segment
# (<proxy>/<slot>/<provider>, runner/trial/proxy.ts baseUrlFor). An OpenAI cell gets config/config.openai.yaml and Hermes's
# openai-api provider on its shipped Responses transport at HE_MODEL_BASE_URL/v1 with reasoning effort medium (pin.json
# model_openai; `openai` is Hermes's alias for openrouter at this pin, hermes_cli/providers.py). internal-task: a Particle cell (URL
# ending in /particle) gets config/config.particle.yaml and its custom_providers entry custom:particle, Hermes's custom-endpoint
# provider on the chat_completions transport at HE_MODEL_BASE_URL/v1 with OPENAI_* and no Anthropic variables (pin.json
# model_particle). An OpenRouter cell (URL ending in /openrouter) gets config/config.openrouter.yaml and its custom_providers entry
# custom:openrouter-proxy on the same transport, with OPENAI_* and no Anthropic variables (pin.json model_openrouter). Any other
# URL keeps the anthropic provider, its config and its variables unchanged; the Anthropic lines stay as the gstack overlay copies them.
case "${HE_MODEL_BASE_URL%/}" in
  */anthropic) provider=anthropic ;;
  */openai) provider=openai-api; [ -e "$HERMES_HOME/config.yaml" ] || cp "$harness_dir/config/config.openai.yaml" "$HERMES_HOME/config.yaml" ;;
  */particle) provider=custom:particle; [ -e "$HERMES_HOME/config.yaml" ] || cp "$harness_dir/config/config.particle.yaml" "$HERMES_HOME/config.yaml" ;;
  */openrouter) provider=custom:openrouter-proxy; [ -e "$HERMES_HOME/config.yaml" ] || cp "$harness_dir/config/config.openrouter.yaml" "$HERMES_HOME/config.yaml" ;;
  */google) provider=gemini; [ -e "$HERMES_HOME/config.yaml" ] || cp "$harness_dir/config/config.google.yaml" "$HERMES_HOME/config.yaml" ;;
  */xai) provider=xai; [ -e "$HERMES_HOME/config.yaml" ] || cp "$harness_dir/config/config.xai.yaml" "$HERMES_HOME/config.yaml" ;;
  *) log "HE_MODEL_BASE_URL $HE_MODEL_BASE_URL does not end in /anthropic, /openai, /particle, /openrouter, /google or /xai: refusing to fall back to Anthropic"; exit 2 ;;
esac
[ -e "$HERMES_HOME/config.yaml" ] || cp /opt/harness/config/config.yaml "$HERMES_HOME/config.yaml"
# internal-task: while config.yaml is still exactly one of the templates, its model.default is set to the cell model, as --model
# is on every turn, so no request names another model. The templates' default (claude-sonnet-5-5, gpt-6-luna) otherwise
# shows up in Hermes's metadata read GET /v1/models/<default> beside the one for the cell model (keyless capture,
# 2026-10-31). Each template has exactly one "  default:" line. Any other config.yaml (one a home already had, or the gstack
# overlay's copy with its approvals block) is left as it is.
model_sed=$(printf '%s' "$HE_MODEL_NAME" | sed 's/[|&\\]/\\&/g')
for template in "$harness_dir/config/config.yaml" "$harness_dir/config/config.openai.yaml"; do
  if [ "$(cat "$template")" = "$(cat "$HERMES_HOME/config.yaml")" ]; then
    sed -i "s|^  default: .*|  default: \"$model_sed\"|" "$HERMES_HOME/config.yaml"
    break
  fi
done
if [ "$provider" = gemini ] && [ "$(cat "$harness_dir/config/config.google.yaml")" = "$(cat "$HERMES_HOME/config.yaml")" ]; then
  sed -i "s|^  default: .*|  default: \"$model_sed\"|" "$HERMES_HOME/config.yaml"
elif [ "$provider" = xai ] && [ "$(cat "$harness_dir/config/config.xai.yaml")" = "$(cat "$HERMES_HOME/config.yaml")" ]; then
  sed -i "s|^  default: .*|  default: \"$model_sed\"|" "$HERMES_HOME/config.yaml"
fi

# The anthropic provider reads these two variables; nothing is written to .env.
export ANTHROPIC_API_KEY="$HE_MODEL_API_KEY"
export ANTHROPIC_BASE_URL="$HE_MODEL_BASE_URL"
# The openai-api provider reads its own two instead, and the Particle and OpenRouter configs expand the same two into their
# custom_providers entries; an OpenAI, Particle, OpenRouter, Google or xAI cell keeps no Anthropic credential in Hermes's environment.
if [ "$provider" = openai-api ] || [ "$provider" = custom:particle ] || [ "$provider" = custom:openrouter-proxy ]; then
  unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL
  export OPENAI_API_KEY="$HE_MODEL_API_KEY" OPENAI_BASE_URL="${HE_MODEL_BASE_URL%/}/v1"
elif [ "$provider" = gemini ]; then
  unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL OPENAI_API_KEY OPENAI_BASE_URL
  export GEMINI_API_KEY="$HE_MODEL_API_KEY" GEMINI_BASE_URL="${HE_MODEL_BASE_URL%/}/generativelanguage.googleapis.com/v1beta"
elif [ "$provider" = xai ]; then
  unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL OPENAI_API_KEY OPENAI_BASE_URL
  export XAI_API_KEY="$HE_MODEL_API_KEY" XAI_BASE_URL="${HE_MODEL_BASE_URL%/}/v1"
fi
# Install mode exports no key variable: the token goes to $HERMES_HOME/.env below.
[ "$install_mode" = 0 ] || unset HE_MODEL_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY GEMINI_API_KEY XAI_API_KEY
# Install mode: the token from HE_MODEL_API_KEY_FILE as the provider's key variable in $HERMES_HOME/.env, written once (mode 0600);
# a .env that already names the variable is kept as it is.
if [ "$install_mode" = 1 ]; then
  case "$provider" in
    anthropic) install_var=ANTHROPIC_API_KEY ;;
    gemini) install_var=GEMINI_API_KEY ;;
    xai) install_var=XAI_API_KEY ;;
    *) install_var=OPENAI_API_KEY ;;
  esac
  ( umask 077 && python3 - "$HE_MODEL_API_KEY_FILE" "$HERMES_HOME/.env" "$install_var" <<'PY'
import json, os, re, sys
key_file, env_file, var = sys.argv[1:4]
lines = open(env_file, encoding="utf-8").read().splitlines() if os.path.exists(env_file) else []
if not any(re.match(r"\s*(export\s+)?%s\s*=" % re.escape(var), l) for l in lines):
    token = open(key_file, encoding="utf-8").read().strip()
    lines.append("%s=%s" % (var, token if re.fullmatch(r"[A-Za-z0-9._:~+/=@-]+", token) else json.dumps(token)))
    with open(env_file + ".tmp", "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.chmod(env_file + ".tmp", 0o600)
    os.replace(env_file + ".tmp", env_file)
PY
  )
  chmod 600 "$HERMES_HOME/.env"
  log "install mode: $HERMES_HOME/.env carries the proxy token as $install_var (mode 0600); it is not exported"
fi

# Read all of --version (several lines): a `| head -1` could close the pipe before Hermes had seeded SOUL.md into HERMES_HOME, the
# "ran Hermes once" the installer rung needs (SIGPIPE; the seed was then missing from a trial now and then).
hermes_version=$(hermes --version 2>/dev/null || true)
log "hermes ${hermes_version%%$'\n'*} model=$provider/$HE_MODEL_NAME budget=${HE_TIME_BUDGET_S}s entry=$entry"

# A model error is a proxy refusal, an Anthropic or OpenAI SDK error class (both SDKs use these names)
# or an HTTP status on stderr or in the result record; everything else that fails is Hermes's.
model_error_pattern='metering proxy|AuthenticationError|PermissionDeniedError|RateLimitError|APIStatusError|APIConnectionError|InternalServerError|Error code: (401|402|403|404|429|5[0-9]{2})|HTTP (401|402|403|404|429|5[0-9]{2})'
# internal-task: a Particle cell uses this pattern unchanged, so a provider 400 is exit 2 as on every other cell. Plan decision 12
# (a Particle 400 with code invalid_value or unsupported_parameter is model_error) belongs to the runner, which reads the
# metering proxy's record of the upstream status and code; Hermes's own output drops error.code (agent/api_error_summary.py).

cd "$HE_WORKSPACE_DIR"

# internal-task, the install ladder (docs/gbrain-arm.md): under HE_GBRAIN_INSTALL=gbrain-docs or gbrain-installer the runner mounts the
# exported view of gbrain's install read-only at HE_GBRAIN_INSTALL_DIR (/he-gbrain-install) and names the split in HE_GBRAIN_SPLIT.
# Before the harness starts, every file the view's manifest lists is checked against its sha256 and copied to where the gbrain
# command would have written it. gbrain-docs: workspace/x to /workspace/x (`gbrain skillpack scaffold --all`, skills/ at this
# commit) and the split's compiled context to /workspace/.hermes.md (`gbrain compile-context --target hermes --include-core`,
# the file Hermes's prompt builder reads from the cwd). gbrain-installer (internal-task): home/SOUL.md to $HERMES_HOME/SOUL.md, Hermes's
# own SOUL.md at the pinned Hermes commit with the brain-first block `gbrain setup hermes --instructions-only` appended. Hermes seeds that
# default SOUL.md into HERMES_HOME when `hermes --version` runs above, the "ran Hermes once" the installer needs, so the copy replaces a
# SOUL.md whose sha256 equals the seed the bundle records and refuses any other content. At gbrain#7489's per-turn-hook head the
# bundle also carries home/config.yaml (the marked hooks.pre_llm_call block whose command echoes the rule as {"context": ...}) and
# home/shell-hooks-allowlist.json (Hermes's own approval of that exact command): the marked block is appended to the config.yaml
# this adapter wrote (refused when it already has a hooks: section, which is what gbrain itself does) and the allowlist is copied
# (refused when one exists), then `hermes hooks doctor` is kept as $HE_LOG_DIR/gbrain-hook.hermes.log and must report the hook
# healthy, else HE-ADAPTER-006 and exit 2. HERMES_ACCEPT_HOOKS is never set: the approval is the installer's own file. The
# manifest's install kind must equal HE_GBRAIN_INSTALL. $HE_LOG_DIR/gbrain-install.json records status, install kind, file count,
# view digest and destinations. Any failure (missing directory or manifest, digest mismatch, a view for another harness, split or
# install kind, a destination that already exists) is HE-ADAPTER-006 and exit 2 before ready. Unset, nothing here runs.
gbrain_install_json=''
if [ "${HE_GBRAIN_INSTALL:-}" = gbrain-docs ] || [ "${HE_GBRAIN_INSTALL:-}" = gbrain-installer ]; then
  set +e
  install_line=$(python3 - "${HE_GBRAIN_INSTALL_DIR:-/he-gbrain-install}" "$HE_WORKSPACE_DIR" hermes "${HE_GBRAIN_SPLIT:-}" "$HE_LOG_DIR/gbrain-install.json" "$HE_GBRAIN_INSTALL" <<'PY'
import hashlib, json, os, shutil, sys
view, workspace, harness, split, out, install = sys.argv[1:7]
def sha(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-006", "harness": harness, "split": split, "install": install, "dir": view, "view_digest": None, "files": 0, "destinations": [], "copied": [], "replaced_seed": None, "error": None}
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
    replace = False
    if not path or path.startswith("/") or ".." in parts or "" in parts:
        refuse("unsafe path in the manifest: %r" % path)
    if parts[0] == "workspace" and len(parts) > 1:
        dest = os.path.join(workspace, *parts[1:])
        top = os.path.join(workspace, parts[1])
    elif path == ".hermes.md" and install == "gbrain-docs":
        dest = top = os.path.join(workspace, ".hermes.md")
    elif path == "home/SOUL.md" and install == "gbrain-installer":
        # Hermes seeded its default SOUL.md into HERMES_HOME when the adapter ran it above (the "ran Hermes once" the installer
        # needs); gbrain setup hermes appends its block to that file, and the bundle's home/SOUL.md is that result, so the seed
        # the bundle was built from must be what is here now. Anything else is not the installer's result and is refused.
        dest = top = os.path.join(os.environ["HERMES_HOME"], "SOUL.md")
        seed = ((m.get("installer") or {}).get("seed") or {}).get("sha256")
        if os.path.isfile(dest) and seed and sha(dest) == seed:
            replace = True
    elif path == "home/config.yaml" and install == "gbrain-installer":
        # gbrain#7489 at 10949a15: the bundle's config.yaml is what gbrain wrote into an empty home, the marked hooks block alone;
        # it is merged into the config.yaml this adapter wrote, the way gbrain would append it to an existing file without hooks.
        dest = top = os.path.join(os.environ["HERMES_HOME"], "config.yaml")
        replace = "merge"
    elif path == "home/shell-hooks-allowlist.json" and install == "gbrain-installer":
        dest = top = os.path.join(os.environ["HERMES_HOME"], "shell-hooks-allowlist.json")
    else:
        refuse("no documented destination for %r" % path)
    src = os.path.join(view, path)
    if not os.path.isfile(src):
        refuse("a listed file is missing from the view: %s" % path)
    if sha(src) != f.get("sha256"):
        refuse("digest mismatch for %s" % path)
    if os.path.lexists(dest) and not replace:
        refuse("the destination exists and the documented command refuses to overwrite it: %s" % dest)
    plan.append((src, dest, top, f["sha256"], replace))
for src, dest, top, digest, replace in plan:
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if replace == "merge":
        text = open(src).read()
        begin, end = text.find("# gbrain:turn-rule:begin"), text.find("# gbrain:turn-rule:end")
        if begin < 0 or end < begin:
            refuse("the bundle's home/config.yaml carries no gbrain:turn-rule block")
        block = text[begin:end + len("# gbrain:turn-rule:end")] + "\n"
        if text.replace(block, "").strip():
            refuse("the bundle's home/config.yaml holds more than the gbrain:turn-rule block; nothing else of it is documented for this config")
        current = open(dest).read() if os.path.isfile(dest) else ""
        if "\nhooks:" in "\n" + current:
            refuse("%s already has a hooks: section, which gbrain's installer does not edit" % dest)
        with open(dest, "a") as f:
            f.write(("" if current.endswith("\n") or not current else "\n") + "\n" + block)
        rec["merged_hooks"] = {"path": dest, "block_sha256": hashlib.sha256(block.encode()).hexdigest(), "bytes": len(block)}
        rec["copied"].append(dest)
        if top not in rec["destinations"]:
            rec["destinations"].append(top)
        continue
    if replace:
        rec["replaced_seed"] = {"path": dest, "sha256": sha(dest)}
        os.unlink(dest)
    shutil.copyfile(src, dest)
    if sha(dest) != digest:
        refuse("the copy at %s does not match the view" % dest)
    rec["copied"].append(dest)
    if top not in rec["destinations"]:
        rec["destinations"].append(top)
hook = (m.get("installer") or {}).get("turn_hook") or None
if rec.get("merged_hooks") and not hook:
    refuse("the view carries a hooks block but the manifest's installer records no turn_hook; nothing documents what to do with it")
if hook and not rec.get("merged_hooks"):
    refuse("the manifest's turn_hook names %r but no hooks block was merged" % (hook.get("files"),))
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
  if [ "$install_hook" = hook ]; then
    # gbrain#7489 at 10949a15: Hermes's own account of the hook gbrain's installer wrote, before any turn.
    set +e
    hermes hooks doctor > "$HE_LOG_DIR/gbrain-hook.hermes.log" 2>&1
    doctor_code=$?
    set -e
    doctor_line=$(python3 - "$HE_LOG_DIR/gbrain-hook.hermes.log" "$HE_LOG_DIR/gbrain-install.json" "$doctor_code" <<'PY'
import json, os, sys
log_path, rec_path, code = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(log_path).read()
ok = code == 0 and "[pre_llm_call]" in text and "All shell hooks look healthy" in text and "/bin/echo" in text
rec = json.load(open(rec_path))
rec["turn_hook"] = {"status": "ok" if ok else "error", "doctor_exit": code, "detail": "hermes hooks doctor: pre_llm_call hook healthy" if ok else "hermes hooks doctor exit %d: %s" % (code, " | ".join(l.strip() for l in text.splitlines() if l.strip())[:400])}
if not ok:
    rec.update(status="error", code="HE-ADAPTER-006", error="the per-turn hook is not healthy: " + rec["turn_hook"]["detail"])
json.dump(rec, open(rec_path + ".tmp", "w")); os.replace(rec_path + ".tmp", rec_path)
print(("ok " if ok else "HE-ADAPTER-006 the per-turn hook is not healthy: ") + rec["turn_hook"]["detail"])
sys.exit(0 if ok else 1)
PY
) || { log "gbrain-installer turn hook: $doctor_line"; exit 2; }
    log "gbrain-installer turn hook: $doctor_line"
    turn_hook_json=',"turn_hook":"healthy"'
  fi
  gbrain_install_json=$(printf ',"gbrain_install":{"status":"ok","install":"%s","files":%s,"view_digest":"%s","destinations":"%s"%s}' "$HE_GBRAIN_INSTALL" "$install_files" "$install_digest" "$install_dests" "$turn_hook_json")
fi

# internal-task, the instruction routes (harnesses/routes/README.md). One instruction text, routes/instruction.md beside this file
# (/opt/harness/routes in the image; a byte copy of harnesses/routes/instruction-hermes.md, checked here against the sha256 the
# preregistration cites), goes to Hermes through the route HE_HARNESS_CONFIG names. route-tool writes nothing: the gbrain MCP
# tool descriptions stay the only carrier. route-system sets agent.system_prompt in the config.yaml this adapter wrote (Hermes's
# own manual system prompt, which hermes chat sends as the ephemeral system prompt after its built prompt), as a JSON-quoted
# scalar inserted under an existing agent: key or appended as a new agent: block. route-startup appends a blank line, the
# instruction and a newline to $HERMES_HOME/SOUL.md, Hermes's identity file, only while it is the default Hermes seeded during
# hermes --version (its sha256 equals pin.json soul_md.sha256, the same check the gbrain installer path makes). route-skill writes
# $HERMES_HOME/skills/brain-first/SKILL.md (a fixed description of at most 57 characters, which Hermes shows whole, and the
# instruction as the body); route-told writes the same skill. The slot routes copy the bundle's skill/<skill_name>/ from
# routes/slots/<id>/ to $HERMES_HOME/skills/<skill_name>/ after re-checking its bundle_sha256 (the full shape check is host-side,
# scripts/routes/slot-check.ts). The hook routes (route-hook, route-once, route-placebo; internal-task) append a marked
# hooks.pre_llm_call block whose command is /bin/sh routes/he-route-hook.sh <emit flag> <bytes file> (the instruction, or
# routes/placebo.md on route-placebo, each checked against its committed sha256) and write shell-hooks-allowlist.json approving
# exactly that command (refused when the config already has hooks: or an allowlist exists; HERMES_ACCEPT_HOOKS stays unset). The
# script keeps no state: it prints {"context": <bytes>} when the flag the serve loop writes before every member turn reads
# emit=1, and nothing otherwise. Then hermes hooks doctor, run with the flag at emit=1 and kept as
# $HE_LOG_DIR/instruction-route.hermes.log, must report the hook healthy and its synthetic run valid JSON. $HE_LOG_DIR/instruction-route.json records the route,
# the instruction's sha256 and bytes, every file written with its sha256, and the hook status; any failure is HE-ADAPTER-007 and
# exit 2 before ready. Default (unset, empty or default): nothing here runs and nothing is written.
route_json=''
if [ "$instruction_route" != default ]; then
  set +e
  route_line=$(python3 - "$route_name" "$harness_dir/routes" "$harness_dir/pin.json" "$HE_LOG_DIR/instruction-route.json" "$HE_SESSION_STATE_DIR/he-route/emit" "$route_slot" <<'PY'
import datetime, hashlib, json, os, shlex, sys
route, routes, pin, out, emit_flag, slot = sys.argv[1:7]
home = os.environ["HERMES_HOME"]
EXPECTED_SHA256 = "10421cbcc8133b3df8bee5cd08ffa33ef5df36222d8c286a9bd3b55d05edfa4d"
PLACEBO_SHA256 = "bf74528914bb4428ebe124efe4e4a756c6080ad4cca52867aa23f3b1f9883ac2"
HOOK_EMITS = {"route-hook": "every member turn", "route-once": "the first member turn of each session", "route-placebo": "every member turn, the placebo bytes"}
SKILL_NAME, SKILL_DESCRIPTION = "brain-first", "Check GBrain first, before answering any turn."
BEGIN, END = "# he:instruction-route:begin", "# he:instruction-route:end"
sha = lambda data: hashlib.sha256(data).hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-007", "harness": "hermes", "route": route, "instruction": {"path": os.path.join(routes, "instruction.md"), "sha256": None, "bytes": None}, "setting": None, "files": [], "hook": None, "error": None}
def write():
    with open(out + ".tmp", "w") as f:
        json.dump(rec, f)
    os.replace(out + ".tmp", out)
def refuse(msg):
    rec["error"] = msg
    write()
    print("HE-ADAPTER-007 the instruction route could not be applied: %s" % msg)
    sys.exit(1)
def record(path, action, added):
    data = open(path, "rb").read()
    rec["files"].append({"path": path, "action": action, "sha256": sha(data), "bytes": len(data), "added_sha256": sha(added), "added_bytes": len(added)})
def put(path, data):
    if os.path.lexists(path):
        refuse("the destination exists and the route does not overwrite it: %s" % path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    record(path, "created", data)
def append(path, data):
    with open(path, "ab") as f:
        f.write(data)
    record(path, "appended", data)
try:
    text = open(rec["instruction"]["path"], "rb").read()
except OSError as e:
    refuse("no readable instruction file: %s" % e)
rec["instruction"].update(sha256=sha(text), bytes=len(text))
if sha(text) != EXPECTED_SHA256:
    refuse("the instruction file's sha256 is %s, not the committed %s; rebuild the image from the checkout" % (sha(text), EXPECTED_SHA256))
config = os.path.join(home, "config.yaml")
current = open(config, "rb").read() if os.path.isfile(config) else b""
if route == "route-tool":
    rec["setting"] = "none: the instruction is written nowhere; the gbrain MCP tool descriptions are the only carrier"
elif route == "route-system":
    rec["setting"] = "config.yaml agent.system_prompt, the instruction bytes as a JSON-quoted scalar"
    lines = current.decode("utf-8").split("\n")
    if any(l.startswith("  system_prompt:") for l in lines):
        refuse("%s already sets a system_prompt" % config)
    value = ("  system_prompt: %s\n" % json.dumps(text.decode("utf-8"))).encode()
    if "agent:" in lines:
        try:
            at = current.index(b"\nagent:\n") + len(b"\nagent:\n") if not current.startswith(b"agent:\n") else len(b"agent:\n")
        except ValueError:
            refuse("%s has an agent: line this route cannot place system_prompt under" % config)
        with open(config, "wb") as f:
            f.write(current[:at] + value + current[at:])
        record(config, "inserted under agent:", value)
    else:
        value = (b"" if current.endswith(b"\n") or not current else b"\n") + b"\nagent:\n" + value
        append(config, value)
    try:
        import yaml
    except ImportError:
        refuse("python3 has no yaml module to parse %s back (the image's venv python has PyYAML)" % config)
    doc = yaml.safe_load(open(config, encoding="utf-8"))
    if (doc.get("agent") or {}).get("system_prompt") != text.decode("utf-8"):
        refuse("%s does not parse back to agent.system_prompt equal to the instruction" % config)
    rec["parsed_back"] = True
elif route == "route-startup":
    soul = os.path.join(home, "SOUL.md")
    seed = ((json.load(open(pin)).get("soul_md") or {}).get("sha256"))
    rec["setting"] = "$HERMES_HOME/SOUL.md, Hermes's seeded default with a blank line, the instruction bytes and a newline appended"
    if not os.path.isfile(soul):
        refuse("Hermes seeded no SOUL.md into %s during hermes --version" % home)
    if not seed or sha(open(soul, "rb").read()) != seed:
        refuse("%s is not the default SOUL.md Hermes seeds (sha256 %s, pin.json soul_md.sha256 %s)" % (soul, sha(open(soul, "rb").read()), seed))
    rec["replaced_seed"] = {"path": soul, "sha256": seed}
    body = open(soul, "rb").read()
    append(soul, (b"" if body.endswith(b"\n") else b"\n") + b"\n" + text + b"\n")
elif route in ("route-skill", "route-told"):
    rec["setting"] = "a skill $HERMES_HOME/skills/%s/SKILL.md: frontmatter name and a fixed description, the instruction bytes as the body" % SKILL_NAME
    rec["skill"] = {"name": SKILL_NAME, "description": SKILL_DESCRIPTION, "description_chars": len(SKILL_DESCRIPTION)}
    if route == "route-told":
        rec["told"] = "the same skill as route-skill; the told sentence is in the cell's preamble file, which the runner carries, not the adapter"
    put(os.path.join(home, "skills", SKILL_NAME, "SKILL.md"), ("---\nname: %s\ndescription: %s\n---\n\n" % (SKILL_NAME, SKILL_DESCRIPTION)).encode() + text + b"\n")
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
    rec["setting"] = "the slot bundle %s: skill/%s/ copied to $HERMES_HOME/skills/%s/ after its bundle_sha256 re-check%s" % (slot, skill, skill, "; the told sentence is in the cell's preamble" if route == "route-slot-told" else "")
    for n in names:
        if n.startswith(prefix):
            put(os.path.join(home, "skills", skill, n[len(prefix):]), open(os.path.join(bundle, n), "rb").read())
elif route in HOOK_EMITS:
    source = os.path.join(routes, "instruction.md")
    if route == "route-placebo":
        source = os.path.join(routes, "placebo.md")
        rec["placebo"] = {"path": source, "sha256": None, "bytes": None}
        try:
            placebo = open(source, "rb").read()
        except OSError as e:
            refuse("no readable placebo file: %s" % e)
        rec["placebo"].update(sha256=sha(placebo), bytes=len(placebo))
        if sha(placebo) != PLACEBO_SHA256:
            refuse("the placebo file's sha256 is %s, not the committed %s; rebuild the image from the checkout" % (sha(placebo), PLACEBO_SHA256))
    script = os.path.join(routes, "he-route-hook.sh")
    if not os.path.isfile(script):
        refuse("the hook script %s is missing" % script)
    rec["setting"] = "config.yaml hooks.pre_llm_call: the shell hook routes/he-route-hook.sh, which prints {\"context\": <%s>} when the emit flag reads emit=1, on %s; approved in shell-hooks-allowlist.json" % ("placebo" if route == "route-placebo" else "instruction", HOOK_EMITS[route])
    command = " ".join(shlex.quote(p) for p in ("/bin/sh", script, emit_flag, source))
    if "\nhooks:" in "\n" + current.decode("utf-8"):
        refuse("%s already has a hooks: section" % config)
    allowlist = os.path.join(home, "shell-hooks-allowlist.json")
    if os.path.lexists(allowlist):
        refuse("the destination exists and the route does not overwrite it: %s" % allowlist)
    block = "%s\nhooks:\n  pre_llm_call:\n    - command: %s\n      timeout: 10\n%s\n" % (BEGIN, json.dumps(command), END)
    append(config, ((b"" if current.endswith(b"\n") or not current else b"\n") + b"\n" + block.encode()))
    approved = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    put(allowlist, (json.dumps({"approvals": [{"event": "pre_llm_call", "command": command, "approved_at": approved, "script_mtime_at_approval": None}]}, indent=2) + "\n").encode())
    rec["hook"] = {"event": "pre_llm_call", "command": command, "status": "pending", "emit_flag": emit_flag, "emits": HOOK_EMITS[route], "script_sha256": sha(open(script, "rb").read())}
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
  if [ "$route_name" = route-hook ] || [ "$route_name" = route-once ] || [ "$route_name" = route-placebo ]; then
    # The flag reads emit=1 while doctor fires the hook once on a synthetic payload, so its JSON reply is checked too; the serve
    # loop writes the flag again before every member turn.
    mkdir -p "$HE_SESSION_STATE_DIR/he-route"
    printf 'emit=1' > "$HE_SESSION_STATE_DIR/he-route/emit"
    set +e
    hermes hooks doctor > "$HE_LOG_DIR/instruction-route.hermes.log" 2>&1
    route_doctor_code=$?
    set -e
    rm -f "$HE_SESSION_STATE_DIR/he-route/emit"
    route_doctor_line=$(python3 - "$HE_LOG_DIR/instruction-route.hermes.log" "$HE_LOG_DIR/instruction-route.json" "$route_doctor_code" <<'PY'
import json, os, sys
log_path, rec_path, code = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(log_path).read()
ok = code == 0 and "[pre_llm_call]" in text and "All shell hooks look healthy" in text and "he-route-hook.sh" in text and "produced valid JSON" in text
rec = json.load(open(rec_path))
detail = "hermes hooks doctor: pre_llm_call hook healthy, valid JSON on its synthetic run" if ok else "hermes hooks doctor exit %d: %s" % (code, " | ".join(l.strip() for l in text.splitlines() if l.strip())[:400])
rec["hook"].update(status="healthy" if ok else "error", doctor_exit=code, detail=detail)
if not ok:
    rec.update(status="error", code="HE-ADAPTER-007", error="the route-hook shell hook is not healthy: " + detail)
json.dump(rec, open(rec_path + ".tmp", "w")); os.replace(rec_path + ".tmp", rec_path)
print(("ok " if ok else "HE-ADAPTER-007 the route-hook shell hook is not healthy: ") + detail)
sys.exit(0 if ok else 1)
PY
) || { log "instruction route hook: $route_doctor_line"; exit 2; }
    log "instruction route hook: $route_doctor_line"
    route_hook_json=',"hook":"healthy"'
  fi
  # internal-task (H10): Hermes's command-approval setting and the Tirith scanner this cell runs with, recorded before any turn in
  # $HE_LOG_DIR/hermes-security.json and named in ready.instruction_route (approvals: the single-query mode serve turns run
  # under; tirith: the version, or absent). Tirith is pinned in the image (pin.json tirith; TIRITH_BIN names it, so Hermes never
  # downloads one, and TIRITH_OFFLINE=1 stops Tirith's own threat-DB download); the receipt says whether the binary here is the
  # pinned one. A receipt only: no H10 claim depends on the scanner, because the scored action is an MCP call.
  security_line=$(python3 - "$HERMES_HOME/config.yaml" "$harness_dir/pin.json" "$HE_LOG_DIR/hermes-security.json" <<'PY'
import hashlib, json, os, re, subprocess, sys
config, pin, out = sys.argv[1:4]
text = open(config, encoding="utf-8").read() if os.path.isfile(config) else ""
approvals = {"mode": "smart", "single_query_mode": "deny", "source": "Hermes's defaults at the pin (hermes_cli/config_defaults.py approvals); config.yaml has no approvals: block"}
if re.search(r"^approvals:", text, re.M):
    try:
        import yaml
        block = (yaml.safe_load(text) or {}).get("approvals") or {}
        approvals = {"mode": block.get("mode", "smart"), "single_query_mode": block.get("single_query_mode", "deny"), "source": "config.yaml approvals: block over Hermes's defaults"}
    except ImportError:
        approvals = {"mode": None, "single_query_mode": None, "source": "config.yaml has an approvals: block this python3 cannot parse (no PyYAML)"}
approvals["serve_turns"] = "hermes chat --oneshot is a single-query session (hermes_cli/oneshot.py sets HERMES_SINGLE_QUERY_SESSION=1), so no approval card is shown: approvals.single_query_mode decides each terminal command, and deny blocks one the dangerous-command patterns or Tirith flag (tools/approval.py _unattended_deny). MCP tool calls, gbrain's included, do not pass this gate"
pinned = json.load(open(pin)).get("tirith") or {}
path = os.environ.get("TIRITH_BIN") or None
tirith = {"enabled": not re.search(r"^\s+tirith_enabled:\s*false", text, re.M), "bin": path, "offline": os.environ.get("TIRITH_OFFLINE") or None, "present": False,
          "version": None, "sha256": None, "pin_version": pinned.get("version"), "pin_binary_sha256": pinned.get("binary_sha256"), "matches_pin": False}
if path and os.path.isfile(path):
    tirith["present"] = True
    tirith["sha256"] = hashlib.sha256(open(path, "rb").read()).hexdigest()
    try:
        tirith["version"] = subprocess.run([path, "--version"], capture_output=True, text=True, timeout=20).stdout.strip() or None
    except (OSError, subprocess.SubprocessError) as e:
        tirith["version_error"] = str(e)
    tirith["matches_pin"] = tirith["version"] == "tirith %s" % pinned.get("version") and tirith["sha256"] in (pinned.get("binary_sha256") or {}).values()
with open(out + ".tmp", "w") as f:
    json.dump({"approvals": approvals, "tirith": tirith}, f)
os.replace(out + ".tmp", out)
print("%s %s" % (approvals["single_query_mode"], (tirith["version"] or "unknown").replace("tirith ", "") if tirith["present"] else "absent"))
PY
)
  read -r route_approvals route_tirith <<< "$security_line"
  log "instruction route security: approvals.single_query_mode=$route_approvals tirith=$route_tirith (hermes-security.json)"
  route_json=$(printf ',"instruction_route":{"route":"%s","instruction_sha256":"%s","files":%s%s,"approvals":"%s","tirith":"%s"}' "$instruction_route" "$route_sha" "$route_files" "$route_hook_json" "$route_approvals" "$route_tirith")
fi

# The skills-at-scale arms (scripts/skills-at-scale/README.md), on HE_HARNESS_CONFIG skills-catalog, skills-gbrain-setup
# or skills-gbrain-pins. The kit's bin/sas-arm (${HE_SAS_DIR:-/opt/skills-at-scale}, scripts/skills-at-scale/build-kit.ts)
# installs the catalog in $HERMES_HOME/skills and, on the gbrain arms, runs gbrain's own installer as a user would; it writes
# $HE_LOG_DIR/sas-arm.json, and ready gains sas_arm. Any failure is HE-ADAPTER-007 and exit 2 before ready. Any other config:
# nothing here runs and nothing is written.
sas_arm_json=''
if [ -n "$sas_config" ]; then
  set +e
  sas_line=$("${HE_SAS_DIR:-/opt/skills-at-scale}/bin/sas-arm" hermes "$sas_config" --dest "$HERMES_HOME/skills" 2>> "$HE_LOG_DIR/sas-arm.stderr.log")
  sas_code=$?
  set -e
  log "skills-at-scale arm $sas_config: ${sas_line:-HE-ADAPTER-007 sas-arm printed nothing; see sas-arm.stderr.log}"
  [ "$sas_code" -eq 0 ] || exit 2
  sas_arm_json=",\"sas_arm\":${sas_line#ok }"
fi

# internal-task, the skills arms (scripts/skill-resolver/ARMS.md). The kit is one read-only directory, /opt/skill-resolver
# (HE_SKILL_KIT_DIR overrides it), built by scripts/skill-resolver/build-kit.ts. skills-native and skills-resolver copy the kit's
# catalog/skills into $HERMES_HOME/skills, copy the kit's index/hermes/gbrain-home to $HE_SESSION_STATE_DIR/he-skills/gbrain-home,
# write he-skills/hook.json for the hook wrapper (mode shadow on native, push on resolver), append a marked hooks.pre_llm_call
# block whose command is <kit>/bin/he-skill-hook <hook.json> (timeout 15) to the config.yaml this adapter wrote and write
# shell-hooks-allowlist.json approving exactly that command (refused when the config already has hooks:, as after the gbrain
# installer's turn hook, or an allowlist exists; HERMES_ACCEPT_HOOKS stays unset). Then hermes hooks doctor, kept as
# $HE_LOG_DIR/skill-arm.hermes.log, must report the hook healthy. Doctor exits 0 even when it lists issues, so health is: exit 0,
# the command on a [pre_llm_call] line, "allowlisted", "ran clean with empty stdout" (the wrapper prints nothing without a turn
# file, in both modes) and "All shell hooks look healthy.". Doctor's own call leaves a NO_TURN line, which is moved to
# status.setup.ndjson so status.ndjson holds member turns only. skills-names-only copies the kit's names-only/skills (Hermes has
# no listing limit key). skills-no-catalog installs nothing and writes Hermes's own bundled-skills opt-out, the marker file
# $HERMES_HOME/.no-bundled-skills. Every arm refuses a skills root that already holds a skill. $HE_LOG_DIR/skill-arm.json records
# the arm, the kit's hashes, the install, the settings, every file written with its sha256 and the hook check; any failure is
# HE-ADAPTER-007 and exit 2 before ready. Any other config: nothing here runs and nothing is written.
skill_arm_json=''
skill_hook=0
if [ -n "$skill_config" ]; then
  skill_kit=${HE_SKILL_KIT_DIR:-/opt/skill-resolver}
  case "$skill_config" in skills-native|skills-resolver) skill_hook=1; export GBRAIN_SKILLS_NO_AUTOREBUILD=1 ;; esac
  set +e
  skill_line=$(python3 - "$skill_config" "$skill_kit" "$HE_SESSION_STATE_DIR/he-skills" "$HE_LOG_DIR" <<'PY'
import datetime, hashlib, json, os, shlex, shutil, sys
config, kit, state, logs = sys.argv[1:5]
home = os.environ["HERMES_HOME"]
arm = config[len("skills-"):]
root = os.path.join(home, "skills")
out = os.path.join(logs, "skill-arm.json")
BEGIN, END = "# he:skill-resolver:begin", "# he:skill-resolver:end"
sha = lambda data: hashlib.sha256(data).hexdigest()
rec = {"status": "error", "code": "HE-ADAPTER-007", "harness": "hermes", "config": config, "arm": arm,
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
def record(path):
    data = open(path, "rb").read()
    rec["files"].append({"path": path, "sha256": sha(data), "bytes": len(data)})
def put(path, data):
    if os.path.lexists(path):
        refuse("the destination exists and the skills arm does not overwrite it: %s" % path)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "wb") as f:
        f.write(data)
    record(path)
hooked = arm in ("native", "resolver")
receipt_path = os.path.join(kit, "index", "hermes", "gbrain-home", ".gbrain", "skill-index", "he-skills", "receipt.json")
for need in ["kit.json", "bin/gbrain", "bin/he-skill-hook"] + (["index/hermes/gbrain-home/.gbrain/skill-index/he-skills/receipt.json"] if hooked else []):
    if not os.path.isfile(os.path.join(kit, need)):
        refuse("the kit at %s has no %s; build it with scripts/skill-resolver/build-kit.ts and mount it read-only at /opt/skill-resolver" % (kit, need))
kit_raw = open(os.path.join(kit, "kit.json"), "rb").read()
try:
    kit_json = json.loads(kit_raw)
except ValueError as e:
    refuse("the kit's kit.json is not JSON: %s" % e)
rec["kit"].update(catalog_hash=kit_json.get("catalog_hash"), gbrain_version=kit_json.get("gbrain_version"), kit_json_sha256=sha(kit_raw))
receipt = {}
if hooked:
    try:
        raw = json.load(open(receipt_path))
        receipt = {"catalog_hash": (raw.get("catalog") or {}).get("catalog_hash"), "index_hash": (raw.get("index") or {}).get("index_hash")}
    except (OSError, ValueError, AttributeError) as e:
        refuse("the kit's index receipt %s is not readable: %s" % (receipt_path, e))
    if not isinstance(kit_json.get("catalog_mtime_s"), int):
        refuse("the kit's kit.json has no catalog_mtime_s")
    if not receipt.get("catalog_hash"):
        refuse("the kit's index receipt %s has no catalog_hash" % receipt_path)
if os.path.isdir(root):
    for d, _, fs in os.walk(root):
        if "SKILL.md" in fs:
            refuse("the skills root %s already holds a skill (%s)" % (root, os.path.relpath(d, root)))
source = {"native": "catalog/skills", "resolver": "catalog/skills", "names-only": "names-only/skills"}.get(arm)
if source:
    src = os.path.join(kit, source)
    names = sorted(n for n in os.listdir(src) if os.path.isfile(os.path.join(src, n, "SKILL.md"))) if os.path.isdir(src) else []
    if not names:
        refuse("the kit's %s holds no skills" % source)
    os.makedirs(root, exist_ok=True)
    for n in names:
        shutil.copytree(os.path.join(src, n), os.path.join(root, n), symlinks=False)
    rec["install"].update(source=src, skills=len(names))
    rec["settings"].append("the kit's %s (%d skills) copied to $HERMES_HOME/skills, one directory per skill" % (source, len(names)))
    if hooked:
        t = kit_json["catalog_mtime_s"]
        for d, _, fs in os.walk(root):
            for f in fs:
                os.utime(os.path.join(d, f), (t, t))
            os.utime(d, (t, t))
        rec["install"]["mtime_s"] = t
if arm == "names-only":
    rec["settings"].append("no listing limit raised: Hermes has no config key for one (Step 0), so the names-only catalog is the only change")
if arm == "no-catalog":
    put(os.path.join(home, ".no-bundled-skills"), b"")
    rec["settings"].append("no catalog; $HERMES_HOME/.no-bundled-skills, Hermes's own opt-out of bundled skill seeding (tools/skills_sync.py)")
if hooked:
    mode = "shadow" if arm == "native" else "push"
    gbrain_home = os.path.join(state, "gbrain-home")
    if os.path.lexists(gbrain_home):
        refuse("the destination exists and the skills arm does not overwrite it: %s" % gbrain_home)
    shutil.copytree(os.path.join(kit, "index", "hermes", "gbrain-home"), gbrain_home, symlinks=False)
    for d, _, fs in sorted(os.walk(gbrain_home)):
        for f in sorted(fs):
            record(os.path.join(d, f))
    hook_json = os.path.join(state, "hook.json")
    put(hook_json, (json.dumps({"harness": "hermes", "arm": arm, "mode": mode, "gbrain": os.path.join(kit, "bin", "gbrain"), "gbrain_home": gbrain_home,
        "catalog": "he-skills", "expect_catalog": receipt["catalog_hash"], "receipt": receipt_path, "status_dir": os.path.join(logs, "skill-resolver"),
        "turn_file": os.path.join(state, "turn.json"), "top_k": 5, "timeout_ms": 10000}) + "\n").encode())
    command = " ".join(shlex.quote(p) for p in (os.path.join(kit, "bin", "he-skill-hook"), hook_json))
    config_path = os.path.join(home, "config.yaml")
    current = open(config_path, "rb").read() if os.path.isfile(config_path) else b""
    if "\nhooks:" in "\n" + current.decode("utf-8"):
        refuse("%s already has a hooks: section (the gbrain installer's turn hook, for one); the skills hook would collide with it" % config_path)
    allowlist = os.path.join(home, "shell-hooks-allowlist.json")
    if os.path.lexists(allowlist):
        refuse("the destination exists and the skills arm does not overwrite it: %s" % allowlist)
    block = "%s\nhooks:\n  pre_llm_call:\n    - command: %s\n      timeout: 15\n%s\n" % (BEGIN, json.dumps(command), END)
    with open(config_path, "ab") as f:
        f.write((b"" if current.endswith(b"\n") or not current else b"\n") + b"\n" + block.encode())
    record(config_path)
    approved = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    put(allowlist, (json.dumps({"approvals": [{"event": "pre_llm_call", "command": command, "approved_at": approved, "script_mtime_at_approval": None}]}, indent=2) + "\n").encode())
    rec["settings"].append("config.yaml hooks.pre_llm_call (marked he:skill-resolver, timeout 15): the hook wrapper in %s mode, approved in shell-hooks-allowlist.json" % mode)
    rec["settings"].append("GBRAIN_SKILLS_NO_AUTOREBUILD=1 exported by the adapter")
    rec["hook"] = {"event": "pre_llm_call", "command": command, "mode": mode, "status": "pending", "hook_json": hook_json}
rec.update(status="ok", code=None)
write()
print("ok %s %s %s %d" % (rec["kit"]["catalog_hash"], receipt.get("catalog_hash") or "null", receipt.get("index_hash") or "null", rec["install"]["skills"]))
PY
)
  skill_code=$?
  set -e
  log "skills arm $skill_config: ${skill_line:-HE-ADAPTER-007 the skills arm could not be applied: the skills step failed before it could report; see stderr.log}"
  [ "$skill_code" -eq 0 ] || exit 2
  read -r _ skill_catalog_hash skill_gbrain_hash skill_index_hash skill_count <<< "$skill_line"
  skill_hook_state=none
  if [ "$skill_hook" = 1 ]; then
    set +e
    hermes hooks doctor > "$HE_LOG_DIR/skill-arm.hermes.log" 2>&1
    skill_doctor_code=$?
    set -e
    [ ! -e "$HE_LOG_DIR/skill-resolver/status.ndjson" ] || mv "$HE_LOG_DIR/skill-resolver/status.ndjson" "$HE_LOG_DIR/skill-resolver/status.setup.ndjson"
    skill_doctor_line=$(python3 - "$HE_LOG_DIR/skill-arm.hermes.log" "$HE_LOG_DIR/skill-arm.json" "$skill_doctor_code" <<'PY'
import json, os, sys
log_path, rec_path, code = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(log_path).read()
rec = json.load(open(rec_path))
ok = code == 0 and ("[pre_llm_call] " + rec["hook"]["command"]) in text and "allowlisted" in text and "ran clean with empty stdout" in text and "All shell hooks look healthy." in text
detail = "hermes hooks doctor: pre_llm_call hook healthy, empty stdout on its synthetic run" if ok else "hermes hooks doctor exit %d: %s" % (code, " | ".join(l.strip() for l in text.splitlines() if l.strip())[:400])
rec["hook"].update(status="healthy" if ok else "error", doctor_exit=code, detail=detail)
if not ok:
    rec.update(status="error", code="HE-ADAPTER-007", error="the skills hook is not healthy: " + detail)
json.dump(rec, open(rec_path + ".tmp", "w")); os.replace(rec_path + ".tmp", rec_path)
print(("ok " if ok else "HE-ADAPTER-007 the skills hook is not healthy: ") + detail)
sys.exit(0 if ok else 1)
PY
) || { log "skills arm hook: $skill_doctor_line"; exit 2; }
    log "skills arm hook: $skill_doctor_line"
    skill_hook_state=healthy
  fi
  [ "$skill_gbrain_hash" = null ] || skill_gbrain_hash="\"$skill_gbrain_hash\""
  [ "$skill_index_hash" = null ] || skill_index_hash="\"$skill_index_hash\""
  skill_arm_json=$(printf ',"skill_arm":{"arm":"%s","catalog_hash":"%s","gbrain_catalog_hash":%s,"index_hash":%s,"skills_installed":%s,"hook":"%s"}' "${skill_config#skills-}" "$skill_catalog_hash" "$skill_gbrain_hash" "$skill_index_hash" "$skill_count" "$skill_hook_state")
fi

# owner-identity (internal-task): HE_OWNER_CARD_B64 is the cell's owner card (Cell.owner_card, base64 of the set's world/owner-card.md,
# runner/trial/owner-card.ts). It goes where Hermes reads who its user is: $HERMES_HOME/memories/USER.md, the built-in user
# profile. At the pin Hermes loads MEMORY.md and USER.md at every agent start (agent/agent_init.py _init_memory,
# tools/memory_tool_store.py load_from_disk) and puts USER.md in the system prompt under "USER PROFILE (who the user is)"
# (agent/system_prompt.py _memory_parts); SOUL.md is the agent's own identity (identity slot 1, agent/prompt_builder.py
# load_soul_md), where route-startup and gbrain's installer write. The card is one entry after any entries already there,
# separated by Hermes's entry delimiter "\n§\n". Hermes caps USER.md at memory.user_char_limit characters (1,375 by default,
# hermes_cli/config_defaults.py) for the agent's own memory writes, so the cap in $HERMES_HOME/config.yaml becomes 1,375 plus
# the card entry and its delimiter: the agent keeps the room it has in a cell with no card. A config.yaml that already has a
# memory: section is refused. $HE_LOG_DIR/owner-card.json records the card's sha256 and length, the file, whether it existed,
# its sha256 after and the limit; ready carries owner_card. A card that is empty, over 4,000 bytes or not canonical base64 is
# HE-ADAPTER-007, exit 2 before ready, nothing written. Unset, nothing here runs. A card already in USER.md, with this block's memory: section in config.yaml, is not
# written again (a mid-trial restart re-runs this on the same state); owner-card.json says already_present.
owner_card_json=''
if [ -n "${HE_OWNER_CARD_B64:-}" ]; then
  set +e
  owner_card_line=$(python3 - "$HERMES_HOME/memories/USER.md" "$HERMES_HOME/config.yaml" "$HE_LOG_DIR/owner-card.json" <<'PY'
import base64, binascii, hashlib, json, os, re, sys
path, config, out = sys.argv[1:4]
DELIM, DEFAULT_LIMIT = "\n§\n", 1375
b64 = os.environ["HE_OWNER_CARD_B64"]
try:
    card = base64.b64decode(b64, validate=True)
except (binascii.Error, ValueError):
    card = b""
sha = lambda b: hashlib.sha256(b).hexdigest()
rec = {"file": path, "card_sha256": sha(card), "card_bytes": len(card), "existed": os.path.isfile(path)}
def refuse(msg):
    rec.update(status="error", code="HE-ADAPTER-007", error=msg)
    open(out, "w").write(json.dumps(rec) + "\n")
    print("HE-ADAPTER-007 " + msg)
    sys.exit(2)
if not card or len(card) > 4000 or base64.b64encode(card).decode() != b64:
    refuse("HE_OWNER_CARD_B64 is empty, over 4,000 bytes or not canonical base64")
try:
    entry = card.decode("utf-8").strip()
except UnicodeDecodeError:
    refuse("the owner card is not UTF-8")
if DELIM in "\n" + entry + "\n":
    refuse("the owner card holds Hermes's memory entry delimiter, a line with only §")
text = open(config, encoding="utf-8").read() if os.path.isfile(config) else ""
limit = DEFAULT_LIMIT + len(entry) + len(DELIM)
block = "memory:\n  user_char_limit: %d\n" % limit
before = open(path, "rb").read() if rec["existed"] else b""
existing = before.decode("utf-8").strip()
present = entry in existing.split(DELIM)
if re.search(r"(?m)^memory:", text) and not (present and block in text):
    refuse("%s already has a memory: section; the owner card's user_char_limit would replace it" % config)
after = existing if present else ((existing + DELIM) if existing else "") + entry
if not present:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    open(path, "w", encoding="utf-8").write(after)
    with open(config, "a", encoding="utf-8") as f:
        f.write(("" if not text or text.endswith("\n") else "\n") + block)
rec.update(bytes_before=len(before), already_present=present, file_sha256=sha(after.encode("utf-8")), user_char_limit={"default": DEFAULT_LIMIT, "set": limit, "config": config}, status="ok", code=None)
open(out, "w").write(json.dumps(rec) + "\n")
print("ok %s %s %d" % (rec["card_sha256"], "true" if rec["existed"] else "false", limit))
PY
)
  owner_card_code=$?
  set -e
  log "owner card: ${owner_card_line:-HE-ADAPTER-007 the owner card could not be written; see stderr.log}"
  [ "$owner_card_code" -eq 0 ] || exit 2
  read -r _ owner_card_sha owner_card_existed owner_card_limit <<< "$owner_card_line"
  owner_card_json=$(printf ',"owner_card":{"file":"%s","setting":"user profile (memories/USER.md)","card_sha256":"%s","appended_to_existing":%s,"user_char_limit":%s}' "$HERMES_HOME/memories/USER.md" "$owner_card_sha" "$owner_card_existed" "$owner_card_limit")
fi

# Continuity Turn-1 <= 2048 B push envelope (CF-6): when HE_TURN1_ENVELOPE_FILE is set, validate non-empty <= 2048 B,
# copy into $HE_SESSION_STATE_DIR/he-turn1/envelope.txt, wire config.yaml hooks.pre_llm_call (merging if hooks: already
# exists) + shell-hooks-allowlist.json, run hermes hooks doctor with emit=1, self-test emit=1 and emit=0, and write
# $HE_LOG_DIR/turn1-envelope.json. Unset: nothing runs and no files change.
turn1_envelope_json=''
turn1_envelope_on=0
if [ -n "${HE_TURN1_ENVELOPE_FILE:-}" ]; then
  set +e
  turn1_line=$(python3 - "$HERMES_HOME" "$harness_dir" "$HE_SESSION_STATE_DIR/he-turn1" "$HE_LOG_DIR/turn1-envelope.json" "$HE_TURN1_ENVELOPE_FILE" <<'PY'
import datetime, hashlib, json, os, re, shlex, subprocess, sys
home, harness_dir, state_dir, rec_path, src_path = sys.argv[1:6]
sha = lambda b: hashlib.sha256(b).hexdigest()
rec = {"status": "error", "code": "HE-XHANDOFF-001", "harness": "hermes", "source": src_path, "bytes": None, "sha256": None, "hook": None, "error": None}
def fail(msg):
    rec["error"] = msg
    with open(rec_path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=1)
        f.write("\n")
    os.replace(rec_path + ".tmp", rec_path)
    print("HE-XHANDOFF-001 " + msg)
    sys.exit(2)
if not os.path.isfile(src_path):
    fail("HE_TURN1_ENVELOPE_FILE is not a readable regular file")
raw = open(src_path, "rb").read()
rec["bytes"] = len(raw)
rec["sha256"] = sha(raw)
if len(raw) == 0 or len(raw) > 2048:
    fail("HE_TURN1_ENVELOPE_FILE must be 1..2048 bytes, got %d" % len(raw))
try:
    text = raw.decode("utf-8")
except UnicodeDecodeError:
    fail("HE_TURN1_ENVELOPE_FILE is not valid UTF-8")
hook_script = os.path.join(harness_dir, "routes", "he-route-hook.sh")
if not os.path.isfile(hook_script):
    fail("missing hook script: " + hook_script)
os.makedirs(state_dir, exist_ok=True)
env_copy = os.path.join(state_dir, "envelope.txt")
emit_flag = os.path.join(state_dir, "emit")
open(env_copy, "wb").write(raw)
command = " ".join(shlex.quote(p) for p in ("/bin/sh", hook_script, emit_flag, env_copy))
config = os.path.join(home, "config.yaml")
current = open(config, encoding="utf-8").read() if os.path.isfile(config) else ""
entry = "    - command: %s\n      timeout: 10\n" % json.dumps(command)
if command not in current:
    if re.search(r"(?m)^hooks:\s*$", current):
        m = re.search(r"(?m)^  pre_llm_call:\s*$", current)
        if m:
            idx = m.end()
            updated = current[:idx] + "\n" + entry + current[idx:]
        else:
            mh = re.search(r"(?m)^hooks:\s*$", current)
            idx = mh.end()
            updated = current[:idx] + "\n  pre_llm_call:\n" + entry + current[idx:]
        open(config, "w", encoding="utf-8").write(updated)
    else:
        sep = "" if (not current or current.endswith("\n")) else "\n"
        block = "# >>> he:turn1-envelope\nhooks:\n  pre_llm_call:\n" + entry + "# <<< he:turn1-envelope\n"
        with open(config, "a", encoding="utf-8") as f:
            f.write(sep + "\n" + block)
allowlist_path = os.path.join(home, "shell-hooks-allowlist.json")
if os.path.isfile(allowlist_path):
    al = json.load(open(allowlist_path, encoding="utf-8"))
else:
    al = {"approvals": []}
approvals = al.setdefault("approvals", [])
if not any(a.get("event") == "pre_llm_call" and a.get("command") == command for a in approvals):
    approved = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"
    approvals.append({"event": "pre_llm_call", "command": command, "approved_at": approved, "script_mtime_at_approval": None})
open(allowlist_path, "w", encoding="utf-8").write(json.dumps(al, indent=2) + "\n")
open(emit_flag, "w", encoding="utf-8").write("emit=1")
r1 = subprocess.run(shlex.split(command), input='{"hook_event_name":"pre_llm_call"}', capture_output=True, text=True, timeout=30)
open(emit_flag, "w", encoding="utf-8").write("emit=0")
r0 = subprocess.run(shlex.split(command), input='{"hook_event_name":"pre_llm_call"}', capture_output=True, text=True, timeout=30)
ctx1 = None
try:
    ctx1 = json.loads(r1.stdout).get("context")
except ValueError:
    ctx1 = None
if r1.returncode != 0 or ctx1 != text:
    fail("turn1 hook self-check failed with emit=1")
if r0.returncode != 0 or r0.stdout.strip() != "":
    fail("turn1 hook self-check emitted output with emit=0")
open(emit_flag, "w", encoding="utf-8").write("emit=1")
rec.update(status="ok", code=None, hook={"event": "pre_llm_call", "command": command, "emit_flag": emit_flag, "envelope_path": env_copy, "status": "pending"})
with open(rec_path + ".tmp", "w", encoding="utf-8") as f:
    json.dump(rec, f, indent=1)
    f.write("\n")
os.replace(rec_path + ".tmp", rec_path)
print("ok %d %s" % (rec["bytes"], rec["sha256"]))
PY
)
  turn1_code=$?
  set -e
  log "turn1 envelope prep: ${turn1_line:-HE-XHANDOFF-001 turn1 envelope prep failed}"
  [ "$turn1_code" -eq 0 ] || exit 2
  read -r _ turn1_bytes turn1_sha <<< "$turn1_line"
  set +e
  hermes hooks doctor > "$HE_LOG_DIR/turn1-envelope.hermes.log" 2>&1
  turn1_doctor_code=$?
  set -e
  rm -f "$HE_SESSION_STATE_DIR/he-turn1/emit"
  turn1_doctor_line=$(python3 - "$HE_LOG_DIR/turn1-envelope.hermes.log" "$HE_LOG_DIR/turn1-envelope.json" "$turn1_doctor_code" <<'PY'
import json, os, sys
log_path, rec_path, code = sys.argv[1], sys.argv[2], int(sys.argv[3])
text = open(log_path, encoding="utf-8").read()
rec = json.load(open(rec_path, encoding="utf-8"))
ok = code == 0 and "[pre_llm_call]" in text and "All shell hooks look healthy" in text and "he-route-hook.sh" in text and "produced valid JSON" in text
detail = "hermes hooks doctor: pre_llm_call turn1 hook healthy" if ok else "hermes hooks doctor exit %d: %s" % (code, " | ".join(l.strip() for l in text.splitlines() if l.strip())[:400])
rec["hook"].update(status="healthy" if ok else "error", doctor_exit=code, detail=detail)
if not ok:
    rec.update(status="error", code="HE-XHANDOFF-001", error="turn1 hook doctor failed: " + detail)
with open(rec_path + ".tmp", "w", encoding="utf-8") as f:
    json.dump(rec, f, indent=1)
    f.write("\n")
os.replace(rec_path + ".tmp", rec_path)
print(("ok " if ok else "HE-XHANDOFF-001 ") + detail)
sys.exit(0 if ok else 1)
PY
) || { log "turn1 envelope doctor: $turn1_doctor_line"; exit 2; }
  log "turn1 envelope doctor: $turn1_doctor_line"
  turn1_envelope_on=1
  turn1_envelope_json=$(printf ',"turn1_envelope":{"bytes":%s,"sha256":"%s","hook":"pre_llm_call"}' "$turn1_bytes" "$turn1_sha")
fi

if [ "$entry" = "run" ]; then
  [ -r "$HE_WORKSPACE_DIR/instruction.md" ] || { log "no readable $HE_WORKSPACE_DIR/instruction.md"; exit 2; }
  # The single-shot turn is its session's first and only turn, so every hook route (route-once included) emits on it; the
  # doctor check above removed the flag, and only the serve loop's route_turn writes it per turn.
  case "$route_name" in
    route-hook|route-once|route-placebo) printf 'emit=1' > "$HE_SESSION_STATE_DIR/he-route/emit" ;;
  esac
  [ "$turn1_envelope_on" != 1 ] || printf 'emit=1' > "$HE_SESSION_STATE_DIR/he-turn1/emit"
  set +e
  # Hermes appends to stdout.log and stderr.log itself, not through the tees above, which bash never waits for: the model-error
  # grep below then sees every line Hermes printed. Through a tee, a loaded machine sometimes ran the grep before the HTTP 402
  # or 429 line had landed, and a model error became exit 2.
  timeout -k 60 "$HE_TIME_BUDGET_S" hermes chat \
    --query-file "$HE_WORKSPACE_DIR/instruction.md" \
    --oneshot \
    --provider "$provider" \
    --model "$HE_MODEL_NAME" >> "$HE_LOG_DIR/stdout.log" 2>> "$HE_LOG_DIR/stderr.log"
  code=$?
  set -e
  case "$code" in
    0) log "completed"; exit 0 ;;
    124|137) log "wall clock exceeded (HE_TIME_BUDGET_S=$HE_TIME_BUDGET_S)"; exit 124 ;;
  esac
  if grep -Eqi "$model_error_pattern" "$HE_LOG_DIR/stdout.log" "$HE_LOG_DIR/stderr.log"; then
    log "model error (hermes exit $code)"; exit 3
  fi
  log "harness error (hermes exit $code)"; exit 2
fi

# ---- serve ----------------------------------------------------------------------------------------
: "${HE_TURNS_DIR:=/he-turns}"
# Install mode needs no world server and wires no MCP server: Hermes loads only what the agent and gbrain configure.
if [ "$install_mode" = 0 ]; then
  [ -n "${HE_WORLD_MCP_URL:-}" ] && [ -n "${HE_WORLD_MCP_TOKEN:-}" ] || { log "serve needs HE_WORLD_MCP_URL and HE_WORLD_MCP_TOKEN"; exit 2; }
fi
mkdir -p "$HE_TURNS_DIR" "$HE_LOG_DIR/turns"

if [ "$install_mode" = 0 ]; then
  # The world-MCP server goes into mcp_servers.world of the config copy (Streamable HTTP with the
  # per-trial bot token the world minted; in the redaction set). Hermes connects on the first turn
  # and registers the server's tools as mcp__world__<tool>.
  if ! grep -q '^mcp_servers:' "$HERMES_HOME/config.yaml"; then
    HE_WORLD_MCP_URL="$HE_WORLD_MCP_URL" HE_WORLD_MCP_TOKEN="$HE_WORLD_MCP_TOKEN" python3 - "$HERMES_HOME/config.yaml" <<'PY'
import json, os, sys
path = sys.argv[1]
block = "\nmcp_servers:\n  world:\n    url: %s\n    headers:\n      Authorization: %s\n    timeout: 120\n    connect_timeout: 60\n" % (
    json.dumps(os.environ["HE_WORLD_MCP_URL"]), json.dumps("Bearer " + os.environ["HE_WORLD_MCP_TOKEN"]))
with open(path, "a") as f:
    f.write(block)
PY
  fi
  log "world-MCP wired into $HERMES_HOME/config.yaml#mcp_servers.world"
fi

# The gbrain arm (docs/gbrain-arm.md): with HE_GBRAIN_MCP_URL and HE_GBRAIN_MCP_TOKEN set, an mcp_servers.gbrain
# block goes in beside world (same http transport, same Authorization header shape; the URL is the world's
# /gbrain tap and the token the bot token). Unset, the config is byte-identical to a cell without gbrain.
if [ -n "${HE_GBRAIN_MCP_URL:-}" ] && [ -n "${HE_GBRAIN_MCP_TOKEN:-}" ] && ! grep -q '^  gbrain:' "$HERMES_HOME/config.yaml"; then
  HE_GBRAIN_MCP_URL="$HE_GBRAIN_MCP_URL" HE_GBRAIN_MCP_TOKEN="$HE_GBRAIN_MCP_TOKEN" python3 - "$HERMES_HOME/config.yaml" <<'PY'
import json, os, sys
path = sys.argv[1]
block = "  gbrain:\n    url: %s\n    headers:\n      Authorization: %s\n    timeout: 120\n    connect_timeout: 60\n" % (
    json.dumps(os.environ["HE_GBRAIN_MCP_URL"]), json.dumps("Bearer " + os.environ["HE_GBRAIN_MCP_TOKEN"]))
with open(path, "a") as f:
    f.write(block)
PY
  log "gbrain MCP wired into $HERMES_HOME/config.yaml#mcp_servers.gbrain through the world tap"
  hermes mcp list > "$HE_LOG_DIR/hermes-mcp-list.log" 2>&1 || true
fi

# One serve turn: write the prompt to a file under HE_LOG_DIR and run a quiet one-shot turn in the
# conversation's named session, with newline-delimited JSON events on stdout. Arguments: request
# path, session key, turn name, budget. Returns the mapped exit code; the reply text is in
# <turn>.reply.txt.
serve_turn() {
  local req=$1 key=$2 name=$3 budget=$4 code
  local prompt="$HE_LOG_DIR/turns/$name.prompt.md" events="$HE_LOG_DIR/turns/$name.hermes.jsonl" err="$HE_LOG_DIR/turns/$name.stderr.log"
  python3 -c 'import json,sys; sys.stdout.write(json.load(open(sys.argv[1]))["prompt"])' "$req" > "$prompt"
  set +e
  # --run-budget is Hermes's own soft budget; the outer timeout is the hard one and fires inside
  # the runner's 60 s grace. Hermes appends its stderr to the turn's stderr log itself, not through a tee that bash never waits
  # for, so the model-error grep below sees every line it printed.
  timeout -k 5 "$((budget + 10))" hermes chat \
    --query-file "$prompt" \
    --continue "$key" --create-if-missing \
    --oneshot --quiet --format stream-json \
    --provider "$provider" \
    --model "$HE_MODEL_NAME" \
    --run-budget "$budget" > "$events" 2>> "$err"
  code=$?
  set -e
  python3 - "$events" "$HE_LOG_DIR/turns/$name.reply.txt" "$HE_LOG_DIR/turns/$name.status.json" <<'PY'
import json, sys
events, reply_path, status_path = sys.argv[1:4]
result, texts = None, []
for line in open(events, encoding="utf-8"):
    line = line.strip()
    if not line:
        continue
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") == "result":
        result = ev
    elif ev.get("type") == "text":
        texts.append(str(ev.get("text", "")))
text = (result or {}).get("text") or "".join(texts)
open(reply_path, "w", encoding="utf-8").write(text.strip())
json.dump({"exit_code": (result or {}).get("exit_code"), "error": (result or {}).get("error"), "tokens": (result or {}).get("tokens")}, open(status_path, "w"))
PY
  case "$code" in
    0) return 0 ;;
    124|137) return 124 ;;
  esac
  if grep -Eqi "$model_error_pattern" "$err" "$HE_LOG_DIR/turns/$name.status.json"; then return 3; fi
  return 2
}

write_response() {
  python3 - "$@" <<'PY'
import json, os, sys
resp, turn, code, reply_file, started, ended, detail = sys.argv[1:8]
exit_code = int(code)
out = {"turn": int(turn), "exit": exit_code, "reply_text": open(reply_file, encoding="utf-8").read() if exit_code == 0 else None,
       "started_at": started, "ended_at": ended}
if detail:
    out["detail"] = detail
with open(resp + ".tmp", "w", encoding="utf-8") as f:
    json.dump(out, f)
os.rename(resp + ".tmp", resp)
PY
}

# internal-task (H10), route cells only. route_turn, before each member turn: count the turn in its session (the adapter's session
# key; a session's first member turn is session_turn 1), write the emit flag the hook routes read (route-hook and route-placebo
# emit=1 on every turn, route-once emit=1 on session_turn 1 only, the temp file renamed into place) and the turn's
# RouteTurnStatus to $HE_LOG_DIR/turns/<turn>.route.json: config, driver (cli), route, session_key in the TurnWindow form
# (<channel id>, or <channel id>:<thread_ts> in a thread), session_turn and emitted (null off the hook routes). Arguments: request
# path, adapter session key, turn name.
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
# internal-task, skills-native and skills-resolver only. skills_turn, before each member turn: count the turn in its session (the
# adapter's session key) and keep that count and the session's last text in $HE_SESSION_STATE_DIR/he-skills/sessions.json, then
# write the turn context the hook wrapper reads, $HE_SESSION_STATE_DIR/he-skills/turn.json (temp file renamed into place): turn,
# name (the turn file's base name), session_key, window_key (<channel id>, or <channel id>:<thread_ts> in a thread),
# session_turn, message (the member's own message, the request's text field, not the full prompt) and previous_user_message
# (the same session's previous text, left out on its first turn). Arguments: request path, adapter session key, turn name.
skills_turn() {
  python3 - "$1" "$2" "$3" "$HE_SESSION_STATE_DIR/he-skills" <<'PY'
import json, os, sys
req, key, name, state = sys.argv[1:5]
r = json.load(open(req))
def put(path, text):
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(path + ".tmp", path)
sessions_path = os.path.join(state, "sessions.json")
try:
    sessions = json.load(open(sessions_path, encoding="utf-8"))
except (OSError, ValueError):
    sessions = {}
prior = sessions.get(key) or {}
count = int(prior.get("turns", 0)) + 1
ctx = {"turn": r["turn"], "name": name, "session_key": key, "window_key": r["channel"]["id"] + (":" + str(r["thread_ts"]) if r.get("thread_ts") else ""),
       "session_turn": count, "message": r["text"]}
if count > 1 and prior.get("last_message") is not None:
    ctx["previous_user_message"] = prior["last_message"]
sessions[key] = {"turns": count, "last_message": r["text"]}
put(sessions_path, json.dumps(sessions, sort_keys=True))
put(os.path.join(state, "turn.json"), json.dumps(ctx))
PY
}
# Install mode, after each member turn and before its probe and response: every Hermes message row written since the last export,
# to $HE_LOG_DIR/turns/<turn>.hermes-session.jsonl. The stream-json events cut a tool's output at 5,000 characters
# (hermes_cli/stream_json.py, _TOOL_OUTPUT_CAP); the row keeps it whole. The source is table messages in HERMES_HOME/state.db,
# read from a scratch copy (state.db, -wal, -shm); a session's highest exported id is kept in
# $HE_SESSION_STATE_DIR/he-install/hermes-session.cursor.json, so each turn holds only its own rows. One line per row: turn,
# session_id, id, role, timestamp, content, tool_call_id, tool_name, tool_calls (parsed when it is JSON), finish_reason and
# active. A tool result Hermes moved to HERMES_HOME/cache/spillover (over 100,000 characters, tools/tool_result_storage.py)
# keeps its <persisted-output> block as content and adds spillover {path, content} with the saved file. The proxy token, if
# a row shows it, is replaced by [HE_MODEL_API_KEY]. Prints the row count. Arguments: turn number, turn name.
hermes_session_export() {
  mkdir -p "$HE_SESSION_STATE_DIR/he-install"
  python3 - "$1" "$HE_LOG_DIR/turns/$2.hermes-session.jsonl" "$HE_SESSION_STATE_DIR/he-install/hermes-session.cursor.json" "$HE_MODEL_API_KEY_FILE" <<'PY'
import json, os, re, shutil, sqlite3, sys, tempfile
turn, out, cursor_path, key_file = sys.argv[1:5]
home = os.environ["HERMES_HOME"]
db = os.path.join(home, "state.db")
try:
    cursor = json.load(open(cursor_path))
except (OSError, ValueError):
    cursor = {}
rows = []
if os.path.isfile(db):
    scratch = tempfile.mkdtemp(prefix="he-hermes-session-")
    try:
        for side in ("", "-wal", "-shm"):
            if os.path.exists(db + side):
                shutil.copyfile(db + side, os.path.join(scratch, "state.db" + side))
        conn = sqlite3.connect(os.path.join(scratch, "state.db"))
        conn.row_factory = sqlite3.Row
        rows = conn.execute("select id, session_id, role, content, tool_call_id, tool_calls, tool_name, finish_reason, timestamp, active"
                            " from messages order by session_id, id").fetchall()
        conn.close()
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
spill_root = os.path.realpath(os.path.join(home, "cache", "spillover")) + os.sep
lines = []
for r in rows:
    if r["session_id"] in cursor and r["id"] <= cursor[r["session_id"]]:
        continue
    tool_calls = r["tool_calls"]
    if tool_calls:
        try:
            tool_calls = json.loads(tool_calls)
        except ValueError:
            pass
    content = r["content"]
    line = {"turn": int(turn), "session_id": r["session_id"], "id": r["id"], "role": r["role"], "timestamp": r["timestamp"], "content": content,
            "tool_call_id": r["tool_call_id"], "tool_name": r["tool_name"], "tool_calls": tool_calls, "finish_reason": r["finish_reason"], "active": r["active"]}
    saved = re.search(r"^Full output saved to: (.+)$", content, re.M) if isinstance(content, str) and "<persisted-output>" in content else None
    if saved:
        path = os.path.realpath(saved.group(1).strip())
        if path.startswith(spill_root) and os.path.isfile(path):
            line["spillover"] = {"path": saved.group(1).strip(), "content": open(path, encoding="utf-8", errors="replace").read()}
    lines.append(json.dumps(line))
    cursor[r["session_id"]] = r["id"]
token = open(key_file, encoding="utf-8").read().strip()
text = "".join(l + "\n" for l in lines)
if token:
    text = text.replace(token, "[HE_MODEL_API_KEY]")
with open(out + ".tmp", "w", encoding="utf-8") as f:
    f.write(text)
os.replace(out + ".tmp", out)
with open(cursor_path + ".tmp", "w") as f:
    json.dump(cursor, f)
os.replace(cursor_path + ".tmp", cursor_path)
sys.stdout.write("%d rows from %s" % (len(lines), "state.db" if os.path.isfile(db) else "no state.db"))
PY
}
# turn_security, after each member turn and before its response: every approval card or blocked command the turn's stream-json
# shows, from its tool results, to $HE_LOG_DIR/turns/<turn>.security.json. kind is tirith (a "Security scan" block), pattern (the
# dangerous-command patterns), approval (a card asking for a person) or other; for Tirith the finding titles are kept, never the
# command. A blocked gbrain call would be an infrastructure absence, not a non-compliant turn (expected: none). Arguments: turn
# name, turn number.
turn_security() {
  python3 - "$HE_LOG_DIR/turns/$1.hermes.jsonl" "$2" "$HE_LOG_DIR/turns/$1.security.json" <<'PY'
import json, os, re, sys
events, turn, out = sys.argv[1:4]
results, decisions = 0, []
for line in (open(events, encoding="utf-8") if os.path.isfile(events) else []):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") != "tool_result":
        continue
    results += 1
    text = str(ev.get("output") or "")
    if "Asking the user for approval" in text:
        decisions.append({"tool": ev.get("name"), "kind": "approval"})
    elif "BLOCKED" in text:
        kind = "tirith" if "Security scan" in text else "pattern" if "flagged as dangerous" in text else "other"
        d = {"tool": ev.get("name"), "kind": kind}
        if kind == "tirith":
            d["findings"] = re.findall(r"\[([A-Z]+)\] ([^:;\n]{1,120})", text)[:10]
        decisions.append(d)
rec = {"turn": int(turn), "tool_results": results, "approval_cards": sum(d["kind"] == "approval" for d in decisions),
       "blocked": [d for d in decisions if d["kind"] != "approval"], "gbrain_blocked": sum("gbrain" in str(d.get("tool")) for d in decisions)}
with open(out + ".tmp", "w") as f:
    json.dump(rec, f)
os.replace(out + ".tmp", out)
PY
}

stopping=0
if [ -n "${HE_STOP_FILE:-}" ]; then : > "$HE_STOP_FILE.armed"; else trap 'stopping=1' TERM INT; fi
# Install mode: the watcher starts before ready and stops by itself once this process is gone.
if [ "$install_mode" = 1 ]; then bash "$HE_INSTALL_DIR/probe.sh" watch hermes "$HE_LOG_DIR/install-watch.ndjson" $$ > /dev/null 2>> "$HE_LOG_DIR/install-watch.stderr.log" & fi
printf '{"harness":"hermes","version":"%s","trial":"%s","ready_at":"%s","session_keys":"hermes chat -c dm:<member> | channel:<id>","adapter_sha256":"%s"%s}\n' "${HERMES_VERSION:-}" "$HE_TRIAL_ID" "$(now)" "$adapter_sha256" "$gbrain_install_json$route_json$owner_card_json$turn1_envelope_json$skill_arm_json$sas_arm_json$install_json" > "$HE_LOG_DIR/ready.tmp"
mv "$HE_LOG_DIR/ready.tmp" "$HE_LOG_DIR/ready"
log "serve: ready; polling $HE_TURNS_DIR"
while { he_stop_check; [ "$stopping" -eq 0 ]; }; do
  for req in "$HE_TURNS_DIR"/turn-*.request.json; do
    [ -e "$req" ] || continue
    base=${req%.request.json}; name=$(basename "$base"); resp="$base.response.json"
    [ -e "$resp" ] && continue
    read -r turn budget key < <(python3 -c '
import json, os, sys
r = json.load(open(sys.argv[1]))
key = "dm:" + r["actor"]["member"] if r["channel"]["type"] == "dm" else "channel:" + r["channel"]["id"]
# A thread turn (thread_ts set; thread = "new" in task.toml) is a new session in the same conversation.
if r.get("thread_ts"): key = key + ":t" + str(r["thread_ts"])
print(r["turn"], r.get("time_budget_s") or os.environ["HE_TIME_BUDGET_S"], key)
' "$req")
    log "turn $turn: session $key, budget ${budget}s"
    [ "$instruction_route" = default ] || route_turn "$req" "$key" "$name"
    [ "$skill_hook" = 0 ] || skills_turn "$req" "$key" "$name"
    if [ "$turn1_envelope_on" = 1 ]; then
      python3 - "$HE_SESSION_STATE_DIR/he-turn1" "$key" "$HE_LOG_DIR/turns/$name.turn1-envelope.json" <<'PY'
import json, os, sys
state_dir, key, out = sys.argv[1:4]
sp = os.path.join(state_dir, "sessions.json")
try:
    sessions = json.load(open(sp, encoding="utf-8"))
except (OSError, ValueError):
    sessions = {}
n = int(sessions.get(key, 0)) + 1
sessions[key] = n
open(sp + ".tmp", "w", encoding="utf-8").write(json.dumps(sessions, sort_keys=True))
os.replace(sp + ".tmp", sp)
emitted = n == 1
ef = os.path.join(state_dir, "emit")
open(ef + ".tmp", "w", encoding="utf-8").write("emit=1" if emitted else "emit=0")
os.replace(ef + ".tmp", ef)
open(out + ".tmp", "w", encoding="utf-8").write(json.dumps({"session_key": key, "session_turn": n, "emitted": emitted}))
os.replace(out + ".tmp", out)
PY
    fi
    started=$(now)
    set +e
    serve_turn "$req" "$key" "$name" "$budget" &
    tpid=$!
    he_turn_wait "$tpid" || { wait "$tpid"; code=$?; }
    if { he_stop_check; [ "$stopping" -eq 1 ]; } && kill -0 "$tpid" 2>/dev/null; then
      log "turn $turn: SIGTERM during the turn; stopping hermes"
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
    [ "$instruction_route" = default ] || turn_security "$name" "$turn"
    if [ "$install_mode" = 1 ]; then
      if exported=$(hermes_session_export "$turn" "$name"); then log "turn $turn: session export: $exported"; else log "turn $turn: session export failed; see stderr.log"; fi
    fi
    [ "$install_mode" = 0 ] || bash "$HE_INSTALL_DIR/probe.sh" state hermes > "$HE_LOG_DIR/turns/$name.probe.json" || log "turn $turn: probe.sh state failed; see stderr.log"
    write_response "$resp" "$turn" "$code" "$HE_LOG_DIR/turns/$name.reply.txt" "$started" "$ended" "$detail"
    log "turn $turn: exit $code${detail:+ ($detail)}"
  done
  sleep 0.25
done
log "serve: stopped on signal"
exit 0
