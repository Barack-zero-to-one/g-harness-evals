#!/usr/bin/env bash
# Codex CLI adapter. Protocol: docs/adapters.md. Exit 0 completed, 2 harness
# error, 3 model error, 124 wall clock.
#
#   run    one headless turn: "codex exec --json --skip-git-repo-check -C /workspace -" with
#          /workspace/instruction.md on stdin
#   serve  the multi-user entry: [mcp_servers.world] (and [mcp_servers.gbrain] on a
#          gbrain cell) is appended to the config and each server must answer
#          tools/list before ready; then every TurnRequest in HE_TURNS_DIR becomes one
#          "codex exec" turn for a session key seen for the first time (its thread id
#          is recorded from thread.started) or one "codex exec resume <thread id>" turn
#          for a key seen before, all in one CODEX_HOME, so Codex's own thread store
#          decides what carries across conversations.
#
# Exit mapping of one turn (pin.json exit_mapping):
#   0    codex exited 0 with turn.completed and no MCP transport error
#   124  the budget ran out: SIGTERM to the turn's process group, SIGKILL after the
#        grace (60 s for run, 5 s for serve), then every process the turn started is killed
#   3    turn.failed carries an HTTP status from the provider or the proxy: codex 0.165.0
#        prints "unexpected status NNN ..." or "last status: NNN" for most statuses, the raw
#        error body ({"error": ...}) for a 400 and "We're currently experiencing high demand"
#        for a 500; or the model endpoint could not be reached ("Connection failed: error
#        sending request", the proxy unreachable after the retries), as Claude Code and Hermes
#        map it; the interim "Reconnecting..." error events are ignored
#   2    anything else: an rmcp transport error (a failed mcp_tool_call item or rmcp on
#        stderr), a model this Codex doesn't know (HE-ADAPTER-009), a CLI version other than pin.json's, a crash, HE_MODEL_BASE_URL not ending
#        in /openai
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
: "${HE_MODEL_NAME:=gpt-6-luna}"
: "${HE_TIME_BUDGET_S:=300}"
: "${HE_TRIAL_ID:=unknown}"
# HE_SESSION_SCOPE=turn (the per-turn session cell, docs/adapters.md) is only implemented by the OpenClaw adapter;
# refusing it here keeps a cell that asks for it from silently running per-conversation sessions.
if [ "${HE_SESSION_SCOPE:-conversation}" != conversation ]; then echo "codex adapter: HE_SESSION_SCOPE=${HE_SESSION_SCOPE} is not supported (only the openclaw adapter keys sessions per turn)" >&2; exit 2; fi

mkdir -p "$HE_LOG_DIR"
exec > >(tee -a "$HE_LOG_DIR/stdout.log") 2> >(tee -a "$HE_LOG_DIR/stderr.log" >&2)
log() { printf '%s codex[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HE_TRIAL_ID" "$*" | tee -a "$HE_LOG_DIR/adapter.log" >&2; }
now() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
# internal-task: the sha256 of this adapter file goes into the ready file, so a trial record can prove which adapter ran (the runner's
# preflight compares the same hash in the image with the checkout, HE-ADAPTER-005).
adapter_sha256=$(sha256sum "${BASH_SOURCE[0]}" | cut -d' ' -f1)
harness_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
pin_version=$(jq -r '.version' "$harness_dir/pin.json")

entry=${1:-run}
case "$entry" in
  run|serve) ;;
  *) log "unknown entry point: $entry; 'run' and 'serve' are implemented"; exit 2 ;;
esac

# The he-proxy provider speaks the OpenAI Responses API only, so the runner's proxy route must be the openai provider's
# (<proxy>/<slot>/openai, runner/trial/proxy.ts baseUrlFor). A cell on another provider stops here instead of sending
# Responses requests to that provider's route.
case "${HE_MODEL_BASE_URL%/}" in
  */openai) ;;
  *) log "HE_MODEL_BASE_URL $HE_MODEL_BASE_URL does not end in /openai: codex runs only on an openai cell (the proxy route <proxy>/<slot>/openai)"; exit 2 ;;
esac

# internal-task, install mode (docs/adapters.md, "Install mode"): HE_INSTALL_MODE=1 runs the gbrain install eval. The serve entry starts
# from Codex's shipped defaults and keeps whatever the agent and gbrain write across sessions: config.toml is written once, before
# the first turn, and never regenerated; it has no MCP server of ours, and the web_search and external_web_access disables and
# plugins = false are left out so the shipped defaults apply. env_key stays HE_MODEL_API_KEY, but the variable is set only in each
# codex process's own environment, read from HE_MODEL_API_KEY_FILE, and [shell_environment_policy] exclude keeps it out of every
# shell Codex starts (codex 0.165.0 inherits the whole environment by default: ignore_default_excludes defaults to true).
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
  unset HE_MODEL_API_KEY ANTHROPIC_API_KEY OPENAI_API_KEY
  export -n HE_MODEL_API_KEY_FILE
fi

# The install ladder (docs/gbrain-arm.md): gbrain documents one install for Codex, its installer (gbrain-installer, applied below
# once config.toml is written). A cell that asks for another stops before ready instead of running without it.
if [ -n "${HE_GBRAIN_INSTALL:-}" ] && [ "$HE_GBRAIN_INSTALL" != gbrain-installer ]; then
  msg="HE-ADAPTER-006 the install bundle could not be applied: the codex adapter has no documented install for HE_GBRAIN_INSTALL=$HE_GBRAIN_INSTALL (gbrain documents only gbrain-installer for codex); fix: run this cell without gbrain.install or with gbrain-installer"
  jq -n --arg install "$HE_GBRAIN_INSTALL" --arg split "${HE_GBRAIN_SPLIT:-}" --arg dir "${HE_GBRAIN_INSTALL_DIR:-/he-gbrain-install}" --arg error "$msg" \
    '{status:"error", code:"HE-ADAPTER-006", harness:"codex", split:$split, install:$install, dir:$dir, view_digest:null, files:0, destinations:[], copied:[], error:$error}' > "$HE_LOG_DIR/gbrain-install.json"
  log "$msg"
  exit 2
fi

# H10 (internal-task): HE_HARNESS_CONFIG names the instruction route, [<driver>+]<route>[@<slot_id>] (docs/adapters.md, "Route config",
# the grammar parseRouteConfig in runner/contracts.ts reads), applied below once config.toml is written. Unset, empty or default
# changes nothing; official-minimal (internal-task, below) is no route.
# A driver prefix is claude-code's alone, and the slot routes run on Claude Code only in H10 (Codex takes a slot
# bundle in a later run), so both stop here. A route beside HE_GBRAIN_INSTALL is refused too: the installer writes gbrain's own rule
# into AGENTS.md and its own UserPromptSubmit hook, so the cell would carry two carriers. Every refusal is HE-ADAPTER-007, exit 2,
# before anything is written.
route_config=${HE_HARNESS_CONFIG:-} route=${HE_HARNESS_CONFIG:-default}
refuse_route() { log "HE-ADAPTER-007 HE_HARNESS_CONFIG=$route_config $1"; exit 2; }
[[ $route != *+* ]] || refuse_route "carries a driver prefix, which only claude-code takes (harness codex)"
skill_arm='' sas_config=''
case "$route" in
  official-minimal) route=default ;;
  skills-native|skills-resolver|skills-names-only|skills-no-catalog)
    [ "$entry" = serve ] || refuse_route "is applied for the serve entry only (scripts/skill-resolver/ARMS.md)"
    skill_arm=${route#skills-} route=default ;;
  skills-catalog|skills-gbrain-setup|skills-gbrain-pins)
    [ "$entry" = serve ] || refuse_route "is applied for the serve entry only (scripts/skills-at-scale/README.md)"
    sas_config=$route route=default ;;
  skills-usage-ordered) refuse_route "is OpenClaw's usage-ordered arm; codex has no such arm (scripts/skill-resolver/ARMS.md)" ;;
  default|route-tool|route-hook|route-once|route-system|route-startup|route-skill|route-told|route-placebo) ;;
  route-slot-told@*|route-slot-skill@*) refuse_route "is a slot route, which H10 runs on claude-code only; codex takes a slot bundle in a later run" ;;
  *) refuse_route "is not a codex config (default, official-minimal) and names no known codex route (route-tool, route-hook, route-once, route-system, route-startup, route-skill, route-told, route-placebo)" ;;
esac
if [ "$route" != default ] && [ -n "${HE_GBRAIN_INSTALL:-}" ]; then refuse_route "is a route and HE_GBRAIN_INSTALL=$HE_GBRAIN_INSTALL writes gbrain's own rule into AGENTS.md and hooks.json; a route cell runs without gbrain.install"; fi

# CODEX_HOME holds config.toml, the thread store (sessions/ and the state and thread history databases), skills and logs:
# all state. TMPDIR moves Codex's scratch files off the image.
export HOME="$HE_SESSION_STATE_DIR"
# Install mode: each harness session starts with the PATH a fresh terminal would have after an installer edited the shell rc
# (no rc file is sourced), so an MCP server or hook that gbrain wires by a bun-shebang script finds bun and gbrain.
[ "$install_mode" = 0 ] || export PATH="$PATH:$HOME/.bun/bin:$HOME/.npm-global/bin:$HOME/.local/bin"
export CODEX_HOME="$HE_SESSION_STATE_DIR/codex"
export TMPDIR="$HE_SESSION_STATE_DIR/tmp"
mkdir -p "$CODEX_HOME" "$TMPDIR"
threads="$HE_SESSION_STATE_DIR/codex-threads.json"

cli_version() { local v; v=$(codex --version 2>/dev/null || true); v=${v%%$'\n'*}; printf '%s' "${v##* }"; }
version=$(cli_version)
log "codex-cli ${version:-unknown} (pin.json $pin_version) model=he-proxy/$HE_MODEL_NAME budget=${HE_TIME_BUDGET_S}s entry=$entry"
[ "$version" = "$pin_version" ] || { log "codex-cli ${version:-unknown} is not the pinned $pin_version"; exit 2; }

# internal-task: HE_HARNESS_CONFIG (the cell's config) official-minimal replaces Codex's own base instructions with one fixed text,
# ablation/official-minimal.txt beside this file (/opt/harness/ablation in the image; a byte copy of
# harnesses/ablation/official-minimal.txt, checked against pin.json official_minimal.sha256), named by model_instructions_file at
# the top of config.toml. Unset, empty or default adds nothing, so config.toml is byte-identical to before; any other value is a
# route (parsed above, which refuses an unknown one), and a text file with another sha256 is HE-ADAPTER-007 and exit 2 before ready.
model_instructions_file=''
official_minimal_json=''
case "${HE_HARNESS_CONFIG:-default}" in
  official-minimal)
    om_file="$harness_dir/ablation/official-minimal.txt"
    om_expected=$(jq -r '.official_minimal.sha256 // empty' "$harness_dir/pin.json")
    om_sha=$(sha256sum "$om_file" 2>/dev/null | cut -d' ' -f1) || true
    if [ -z "$om_expected" ] || [ "$om_sha" != "$om_expected" ]; then
      log "HE-ADAPTER-007 HE_HARNESS_CONFIG=official-minimal: $om_file has sha256 '${om_sha:-missing}', pin.json official_minimal.sha256 is '$om_expected'"
      exit 2
    fi
    model_instructions_file=$om_file
    official_minimal_json=,\"official_minimal\":$(jq -cn --arg path "$om_file" --arg sha "$om_sha" --argjson bytes "$(wc -c < "$om_file")" '{path: $path, sha256: $sha, bytes: $bytes}')
    log "HE_HARNESS_CONFIG=official-minimal: model_instructions_file = $om_file (sha256 $om_sha)"
    ;;
esac

# A model newer than this Codex is missing from its built-in list of models, and Codex then runs it on fallback settings, which
# change its system prompt and its tool settings. For a model named in pin.json codex_config.behaves_as, the adapter writes
# Codex's own list plus a copy of the older model's entry under the new name, and points model_catalog_json at it.
model_catalog=''
behaves_as=$(jq -r --arg m "$HE_MODEL_NAME" '.codex_config.behaves_as[$m] // empty' "$harness_dir/pin.json")
if [ -n "$behaves_as" ]; then
  model_catalog="$CODEX_HOME/model-catalog.json"
  if ! codex debug models --bundled 2>/dev/null | jq -ce --arg m "$HE_MODEL_NAME" --arg old "$behaves_as" '
      (.models | map(select(.slug == $old))) as $entry
      | if ($entry | length) != 1 or any(.models[]; .slug == $m) then error("catalog") else .models += [$entry[0] + {slug: $m, display_name: $m}] end
    ' > "$model_catalog"; then
    log "HE-ADAPTER-009 codex-cli $version has no single $behaves_as entry to copy for $HE_MODEL_NAME, or already knows $HE_MODEL_NAME (pin.json codex_config.behaves_as)"
    exit 2
  fi
  log "codex-cli $version doesn't know $HE_MODEL_NAME, so it runs on a copy of the $behaves_as settings ($model_catalog)"
fi

# config.toml from the template and pin.json codex_config: the cell model in every model key Codex reads, the proxy as the
# only provider (base URL HE_MODEL_BASE_URL/v1, the per-trial token from HE_MODEL_API_KEY), low retry counts.
jq -Rjs --slurpfile pin "$harness_dir/pin.json" --arg model "$HE_MODEL_NAME" --arg base "${HE_MODEL_BASE_URL%/}/v1" --arg mi "$model_instructions_file" --arg mc "$model_catalog" '
  $pin[0].codex_config as $c
  | gsub("@MODEL@"; $model | tojson) | gsub("@BASE_URL@"; $base | tojson) | gsub("@EFFORT@"; $c.model_reasoning_effort | tojson)
  | gsub("@REQUEST_RETRIES@"; $c.request_max_retries | tostring) | gsub("@STREAM_RETRIES@"; $c.stream_max_retries | tostring)
  | if $mi == "" then . else sub("\nmodel = "; "\nmodel_instructions_file = " + ($mi | tojson) + "\nmodel = ") end
  | if $mc == "" then . else sub("\nmodel = "; "\nmodel_catalog_json = " + ($mc | tojson) + "\nmodel = ") end
' "$harness_dir/config/config.toml" > "$CODEX_HOME/config.toml.tmp"
# Install mode: the template without its web and plugin disables, plus the shell policy that keeps the token out of every shell.
if [ "$install_mode" = 1 ]; then
  sed -i -e '/^web_search = /d' -e '/^external_web_access = /d' -e '/^plugins = false$/d' "$CODEX_HOME/config.toml.tmp"
  printf '\n[shell_environment_policy]\nexclude = ["HE_MODEL_API_KEY"]\n' >> "$CODEX_HOME/config.toml.tmp"
fi

# One MCP server block: Streamable HTTP, the bearer read by Codex from the named variable, required so a server that does
# not start fails the turn instead of leaving the harness without its tools.
mcp_block() {
  jq -rn --arg name "$1" --arg url "$2" --arg var "$3" \
    '"\n[mcp_servers.\($name)]\nurl = \($url | tojson)\nbearer_token_env_var = \($var | tojson)\nstartup_timeout_sec = 60\ntool_timeout_sec = 120\nrequired = true"'
}

# tools/list as the bot, before ready: a server that does not answer with tools is a harness error (exit 2), the way QM's
# core probes before saving. The tool names are kept as $HE_LOG_DIR/mcp-probe.<name>.json.
mcp_probe() {
  local name=$1 url=$2 token=$3 out names
  out=$(curl -sS --max-time 30 -X POST "$url" -H "Authorization: Bearer $token" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' 2>&1) \
    || { log "MCP $name: tools/list failed: ${out:0:200}"; return 1; }
  out=$(printf '%s\n' "$out" | sed -n 's/^data: //p; /^[{[]/p' | head -1)
  names=$(printf '%s' "$out" | jq -c '[.result.tools[]?.name]' 2>/dev/null || echo '[]')
  if [ "$names" = '[]' ]; then log "MCP $name: tools/list returned no tools: ${out:0:200}"; return 1; fi
  printf '%s\n' "$names" > "$HE_LOG_DIR/mcp-probe.$name.json"
  log "MCP $name: tools/list ok, $(printf '%s' "$names" | jq 'length') tools"
}

mcp_servers='[]'
if [ "$entry" = serve ] && [ "$install_mode" = 0 ]; then
  [ -n "${HE_WORLD_MCP_URL:-}" ] && [ -n "${HE_WORLD_MCP_TOKEN:-}" ] || { log "serve needs HE_WORLD_MCP_URL and HE_WORLD_MCP_TOKEN"; exit 2; }
  mcp_block world "$HE_WORLD_MCP_URL" HE_WORLD_MCP_TOKEN >> "$CODEX_HOME/config.toml.tmp"
  mcp_probe world "$HE_WORLD_MCP_URL" "$HE_WORLD_MCP_TOKEN" || exit 2
  mcp_servers='["world"]'
  # The gbrain arm (docs/gbrain-arm.md): with HE_GBRAIN_MCP_URL and HE_GBRAIN_MCP_TOKEN set, [mcp_servers.gbrain] goes in
  # beside world with the same shape (the URL is the world's /gbrain tap, the token the bot token). Unset, the config is
  # byte-identical to a cell without gbrain.
  if [ -n "${HE_GBRAIN_MCP_URL:-}" ] && [ -n "${HE_GBRAIN_MCP_TOKEN:-}" ]; then
    mcp_block gbrain "$HE_GBRAIN_MCP_URL" HE_GBRAIN_MCP_TOKEN >> "$CODEX_HOME/config.toml.tmp"
    mcp_probe gbrain "$HE_GBRAIN_MCP_URL" "$HE_GBRAIN_MCP_TOKEN" || exit 2
    mcp_servers='["world","gbrain"]'
  fi
fi
if [ "$install_mode" = 1 ] && [ -e "$CODEX_HOME/config.toml" ]; then
  rm -f "$CODEX_HOME/config.toml.tmp"
  log "install mode: kept $CODEX_HOME/config.toml as the agent and gbrain left it (written once, never regenerated)"
else
  mv "$CODEX_HOME/config.toml.tmp" "$CODEX_HOME/config.toml"
  log "config written to $CODEX_HOME/config.toml (mcp_servers $mcp_servers)"
fi

# internal-task, the installer rung (docs/gbrain-arm.md, "The install ladder"): under HE_GBRAIN_INSTALL=gbrain-installer the runner mounts
# the exported view of what `gbrain setup codex --instructions-only` wrote at gbrain image build (gbrain#7989) read-only at
# HE_GBRAIN_INSTALL_DIR. Setup ran there with HOME=/harness-state and CODEX_HOME=/harness-state/codex, so every path in it is this
# container's: home/codex/AGENTS.md (the brain-first block, Codex's global instructions), home/codex/hooks.json (the
# UserPromptSubmit turn-rule group), home/codex/config.toml (the [hooks.state."<CODEX_HOME>/hooks.json:user_prompt_submit:<i>:0"]
# table that trusts it, so Codex runs it with no one at /hooks), home/.gbrain/agent-instructions.json (gbrain's ledger, where the
# hook reads the rule), home/.local/bin/gbrain (gbrain compiled from the same checkout, the hook's command) and, from gbrain#8424
# (v0.60.547.0), home/.gbrain/hook-launcher/gbrain-hook (the launcher the hook command, and from gbrain#8437 any stdio MCP command,
# starts gbrain through; it refuses to run when anything else is in its directory, so it must land alone there, executable, and every
# command must name this path). Each file is checked
# against the manifest and copied to HE_SESSION_STATE_DIR/<path>, which must be the view's state_root, except the trust table, which
# is appended to the config.toml written above the way setup appends it to an existing file (a newline, then the table); no other
# destination may exist. The trust hash is recomputed as Codex and gbrain compute it (sha256 over the canonical JSON of the event and
# its handler), and the hook is run with a UserPromptSubmit payload on stdin and must print the rule the bundle recorded (kept as
# $HE_LOG_DIR/gbrain-hook.codex.json); ready says turn_hook "ran". Every turn then records how many times Codex ran the hook (gbrain
# appends one heartbeat line per run). Any failure is HE-ADAPTER-006 and exit 2 before ready, recorded in
# $HE_LOG_DIR/gbrain-install.json. Unset, nothing here runs.
gbrain_install_json='' hook_heartbeat=''
if [ "${HE_GBRAIN_INSTALL:-}" = gbrain-installer ]; then
  set +e
  install_line=$(node - "${HE_GBRAIN_INSTALL_DIR:-/he-gbrain-install}" "$HE_SESSION_STATE_DIR" "${HE_GBRAIN_SPLIT:-}" "$HE_LOG_DIR" "$harness_dir/trust-hash.cjs" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto"), cp = require("child_process");
const [view, state, split, logs, trustJs] = process.argv.slice(2);
const { trustedHash, trustKey } = require(trustJs);
const out = path.join(logs, "gbrain-install.json"), codexHome = path.join(state, "codex");
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const rec = { status: "error", code: "HE-ADAPTER-006", harness: "codex", split, install: "gbrain-installer", dir: view, view_digest: null, files: 0, destinations: [], copied: [], error: null };
const write = () => { fs.writeFileSync(out + ".tmp", JSON.stringify(rec)); fs.renameSync(out + ".tmp", out); };
const refuse = (msg) => {
  rec.error = msg; write();
  console.log("HE-ADAPTER-006 the install bundle could not be applied: " + msg + " (view " + view + ", split " + split + "); fix: re-export the view from the gbrain image (gbrain/export-install.sh) and run preflight again");
  process.exit(1);
};
if (!split) refuse("HE_GBRAIN_SPLIT is unset");
let m;
try { m = JSON.parse(fs.readFileSync(path.join(view, "manifest.json"), "utf8")); } catch (e) { refuse("no readable manifest.json in the view: " + e.message); }
rec.view_digest = m.view_digest ?? null;
if (m.harness !== "codex") refuse("the view is for harness " + JSON.stringify(m.harness) + ", this adapter is codex");
if (m.split !== split) refuse("the view is for split " + JSON.stringify(m.split) + ", the trial's split is " + split);
if ((m.install ?? "gbrain-docs") !== "gbrain-installer") refuse("the view is for install " + JSON.stringify(m.install ?? "gbrain-docs") + ", this cell's gbrain.install is gbrain-installer");
const files = m.files ?? [];
if (!files.length) refuse("the manifest lists no files");
const lines = [...files].sort((a, b) => (a.source_path < b.source_path ? -1 : a.source_path > b.source_path ? 1 : 0)).map((f) => f.source_path + " " + f.sha256 + "\n").join("");
if (sha(lines) !== m.view_digest) refuse("the manifest's view_digest does not match its file list");
const inst = m.installer ?? {};
if (inst.state_root !== state) refuse("the view was installed with HOME " + JSON.stringify(inst.state_root) + " (its hook command, gbrain's ledger and Codex's trust key name it), this trial's state dir is " + state);
const known = [".local/bin/gbrain", ".gbrain/agent-instructions.json", ".gbrain/hook-launcher/gbrain-hook", "codex/AGENTS.md", "codex/hooks.json", "codex/config.toml"];
const plan = [];
for (const f of files) {
  const rel = (f.path ?? "").replace(/^home\//, "");
  if (!f.path?.startsWith("home/") || !known.includes(rel)) refuse("no documented destination for " + JSON.stringify(f.path));
  const src = path.join(view, f.path), dest = path.join(state, rel);
  if (!fs.existsSync(src)) refuse("a listed file is missing from the view: " + f.path);
  if (sha(fs.readFileSync(src)) !== f.sha256) refuse("digest mismatch for " + f.path);
  if (rel === "codex/config.toml") {
    if (!fs.existsSync(dest)) refuse("no config.toml at " + dest + " to append the trust table to");
    const body = fs.readFileSync(src, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (body.length !== 2 || !/^\[hooks\.state\."[^"]+"\]$/.test(body[0]) || !/^trusted_hash = "sha256:[0-9a-f]{64}"$/.test(body[1])) refuse("the view's config.toml holds more than the one [hooks.state] trust table gbrain setup writes");
  }
  else if (fs.existsSync(dest)) refuse("the destination exists and gbrain setup would not have created it: " + dest);
  plan.push({ src, dest, rel, digest: f.sha256 });
}
for (const p of plan) {
  fs.mkdirSync(path.dirname(p.dest), { recursive: true });
  if (p.rel === "codex/config.toml") fs.appendFileSync(p.dest, "\n" + fs.readFileSync(p.src, "utf8"));
  else {
    fs.copyFileSync(p.src, p.dest);
    fs.chmodSync(p.dest, fs.statSync(p.src).mode & 0o777);
    if (sha(fs.readFileSync(p.dest)) !== p.digest) refuse("the copy at " + p.dest + " does not match the view");
  }
  rec.copied.push(p.dest);
  if (!rec.destinations.includes(path.dirname(p.dest))) rec.destinations.push(path.dirname(p.dest));
}
rec.destinations.sort();
// gbrain#8424 and later start gbrain through a launcher (the turn-rule hook; from gbrain#8437 any other hook lane or stdio MCP command
// too): every launcher a command names must be the one the view placed, alone in its directory and executable, or it refuses to run.
const launcher = path.join(state, ".gbrain/hook-launcher/gbrain-hook");
const launcherFiles = [path.join(codexHome, "hooks.json"), path.join(codexHome, "config.toml")];
const named = [...new Set(launcherFiles.filter((f) => fs.existsSync(f)).flatMap((f) => fs.readFileSync(f, "utf8").match(/\/[^\s"'\\]*\/hook-launcher\/gbrain-hook(?![^\s"'\\])/g) ?? []))];
if (named.some((l) => l !== launcher)) refuse("a command in " + launcherFiles.join(", ") + " starts gbrain through " + named.filter((l) => l !== launcher).join(", ") + ", not the hook launcher the view places at " + launcher);
if (named.length && !rec.copied.includes(launcher)) refuse("a command in " + launcherFiles.join(", ") + " starts gbrain through " + launcher + ", which the view does not place");
if (rec.copied.includes(launcher)) {
  const others = fs.readdirSync(path.dirname(launcher)).filter((n) => n !== "gbrain-hook");
  if (others.length) refuse(path.dirname(launcher) + " holds " + others.join(", ") + " beside the hook launcher, which then refuses to start gbrain");
  if (!(fs.statSync(launcher).mode & 0o100)) refuse("the hook launcher " + launcher + " is not executable");
}
let hook = "nohook";
if (inst.turn_hook) {
  const groups = JSON.parse(fs.readFileSync(path.join(codexHome, "hooks.json"), "utf8")).hooks?.UserPromptSubmit ?? [];
  const ours = groups.map((g, index) => ({ index, h: (g.hooks ?? [])[0] })).filter((g) => typeof g.h?.command === "string" && g.h.command.includes("GBRAIN_HOOK_LANE=turn-rule"));
  if (ours.length !== 1) refuse("hooks.json holds " + ours.length + " gbrain turn-rule UserPromptSubmit groups, not one");
  const { index, h } = ours[0];
  const trusted = trustedHash(h.command, h.timeout);
  const key = trustKey(path.join(codexHome, "hooks.json"), index);
  const config = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
  if (!config.includes("[hooks.state." + JSON.stringify(key) + "]\ntrusted_hash = " + JSON.stringify(trusted) + "\n")) refuse("config.toml has no [hooks.state." + JSON.stringify(key) + "] trusting the hook with " + trusted + ", so Codex would not run it");
  const r = cp.spawnSync("sh", ["-c", h.command], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "", session_id: "he-install-check" }), cwd: state, encoding: "utf8", timeout: 60000,
    env: { PATH: process.env.PATH, HOME: state, CODEX_HOME: codexHome } });
  let context = null;
  try { context = JSON.parse(r.stdout.trim()).hookSpecificOutput?.additionalContext ?? null; } catch {}
  fs.writeFileSync(path.join(logs, "gbrain-hook.codex.json"), JSON.stringify({ command: h.command, trust_key: key, trusted_hash: trusted, exit: r.status, stdout: r.stdout, stderr: (r.stderr ?? "").slice(0, 2000), rule_matches: context === inst.turn_hook.rule }, null, 1) + "\n");
  if (r.status !== 0 || context !== inst.turn_hook.rule) refuse("the UserPromptSubmit hook " + h.command + " exited " + r.status + " and did not print the rule the bundle recorded (gbrain-hook.codex.json)");
  rec.turn_hook = { command: h.command, trust_key: key, status: "ran", heartbeat: path.join(state, ".gbrain/integrations/hooks/heartbeat.jsonl") };
  hook = "ran";
}
rec.status = "ok"; rec.code = null; rec.files = plan.length;
write();
console.log("ok " + plan.length + " " + rec.view_digest + " " + rec.destinations.join(",") + " " + hook);
JS
)
  install_code=$?
  set -e
  log "gbrain-installer install: ${install_line:-HE-ADAPTER-006 the install bundle could not be applied: the install step failed before it could report; see stderr.log}"
  [ "$install_code" -eq 0 ] || exit 2
  read -r _ install_files install_digest install_dests install_hook <<< "$install_line"
  turn_hook_json=''
  if [ "$install_hook" = ran ]; then hook_heartbeat="$HE_SESSION_STATE_DIR/.gbrain/integrations/hooks/heartbeat.jsonl"; turn_hook_json=',"turn_hook":"ran"'; fi
  gbrain_install_json=$(printf ',"gbrain_install":{"status":"ok","install":"gbrain-installer","files":%s,"view_digest":"%s","destinations":"%s"%s}' "$install_files" "$install_digest" "$install_dests" "$turn_hook_json")
fi
# The number of times gbrain's turn hook has run in this state dir: one heartbeat line per UserPromptSubmit.
hook_runs() { cat "$hook_heartbeat" 2>/dev/null | grep -c '"event":"user-prompt"' || true; }

# H10 (internal-task), the instruction routes (harnesses/routes/README.md, "Routes on four harnesses"). One instruction, routes/instruction.md
# beside this file (/opt/harness/routes in the image, a byte copy of harnesses/routes/instruction.md checked against the sha256 the
# preregistration cites; routes/placebo.md likewise), reaches Codex through the route the config names:
#   route-tool                  nothing written: the gbrain MCP tool descriptions stay the only carrier
#   route-system                developer_instructions = <instruction> as a top-level key of config.toml, inserted before its first
#                               table. Codex 0.165.0 declares it in ConfigToml (codex-rs config/src/config_toml.rs, "Developer
#                               instructions inserted as a developer role message") and loads it under --strict-config
#   route-startup               $CODEX_HOME/AGENTS.md, the instruction bytes alone (Codex's global instructions)
#   route-skill, route-told     $CODEX_HOME/skills/brain-first/SKILL.md: name, the fixed description, the instruction as the body
#                               (route-told's sentence is in the cell's preamble, which the runner writes, not this adapter)
#   route-hook, route-once,     $CODEX_HOME/hooks.json with one UserPromptSubmit group running routes/he-route-hook.sh, trusted by a
#   route-placebo               [hooks.state] table appended to config.toml (trust-hash.cjs, the helper the installer check uses);
#                               the script prints the instruction (the placebo for route-placebo) as additionalContext when the
#                               turn's emit flag is 1, which route_turn writes before each turn (always 1, or 1 only on a session's
#                               first turn for route-once). The hook is run once here with the flag set and must print the bytes
# $HE_LOG_DIR/instruction-route.json records the route, the bytes' sha256, every file written and the hook check; ready carries
# instruction_route. A destination that already exists, a config.toml that already sets developer_instructions or hooks, a bytes
# file with another sha256 or a hook that does not print its bytes is HE-ADAPTER-007, exit 2 before ready. Default writes nothing.
route_json=''
route_emit="$HE_SESSION_STATE_DIR/he-route/emit" route_sessions="$HE_SESSION_STATE_DIR/he-route/sessions.json"
if [ "$route" != default ]; then
  set +e
  route_line=$(node - "$route" "$harness_dir" "$CODEX_HOME" "$route_emit" "$HE_LOG_DIR/instruction-route.json" "$route_config" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto"), cp = require("child_process");
const [route, harness, codexHome, emit, out, config] = process.argv.slice(2);
const SHA = { "instruction.md": "4a81cb9b35d6ad6f205723618f15e6c3dc66586cbb41f0ebc72141b74669230f", "placebo.md": "b66810fe132a2a9988100dcd01a9c8a03665265ff01555f17cd9b1955047dd34" };
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const routes = path.join(harness, "routes"), configToml = path.join(codexHome, "config.toml");
const bytesFile = route === "route-placebo" ? "placebo.md" : "instruction.md";
const rec = { status: "error", code: "HE-ADAPTER-007", harness: "codex", config, driver: "cli", route, slot: null, bytes: { path: path.join(routes, bytesFile), sha256: null, bytes: null }, setting: null, files: [], hook: null, error: null };
const write = () => { fs.writeFileSync(out + ".tmp", JSON.stringify(rec, null, 1) + "\n"); fs.renameSync(out + ".tmp", out); };
const refuse = (msg) => { rec.error = msg; write(); console.log("HE-ADAPTER-007 the instruction route could not be applied: " + msg); process.exit(1); };
const record = (p) => { const b = fs.readFileSync(p); rec.files.push({ path: p, sha256: sha(b), bytes: b.length }); };
const put = (p, body) => { if (fs.existsSync(p)) refuse("the destination exists and the route does not overwrite it: " + p); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); record(p); };
let text;
try { text = fs.readFileSync(rec.bytes.path); } catch (e) { refuse("no readable " + bytesFile + ": " + e.message); }
Object.assign(rec.bytes, { sha256: sha(text), bytes: text.length });
if (rec.bytes.sha256 !== SHA[bytesFile]) refuse("routes/" + bytesFile + "'s sha256 is " + rec.bytes.sha256 + ", not the committed " + SHA[bytesFile] + "; rebuild the image from the checkout");
const toml = fs.readFileSync(configToml, "utf8");
let hook = "none";
if (route === "route-tool") rec.setting = "none: the instruction is written nowhere; the gbrain MCP tool descriptions are the only carrier";
else if (route === "route-system") {
  rec.setting = "config.toml developer_instructions, the instruction bytes as a TOML basic string, inserted before the first table";
  const lines = toml.split("\n");
  if (lines.some((l) => /^\s*developer_instructions\s*=/.test(l))) refuse(configToml + " already sets developer_instructions");
  const first = lines.findIndex((l) => /^\s*\[/.test(l));
  if (first < 0) refuse(configToml + " has no table to insert developer_instructions before");
  lines.splice(first, 0, "developer_instructions = " + JSON.stringify(text.toString("utf8")), "");
  fs.writeFileSync(configToml, lines.join("\n"));
  record(configToml);
} else if (route === "route-startup") { rec.setting = "$CODEX_HOME/AGENTS.md, the instruction bytes alone"; put(path.join(codexHome, "AGENTS.md"), text); }
else if (route === "route-skill" || route === "route-told") {
  rec.setting = "a skill $CODEX_HOME/skills/brain-first/SKILL.md: frontmatter name and a fixed description, the instruction bytes as the body";
  put(path.join(codexHome, "skills", "brain-first", "SKILL.md"), Buffer.concat([Buffer.from("---\nname: brain-first\ndescription: Check GBrain first, before answering any turn.\n---\n\n"), text, Buffer.from("\n")]));
} else {
  rec.setting = "hooks.json UserPromptSubmit, trusted in config.toml: routes/he-route-hook.sh prints routes/" + bytesFile + " as additionalContext when the turn's emit flag is 1 (" + (route === "route-once" ? "a session's first turn only" : "every turn") + ")";
  if (/^\s*\[hooks[.\]]/m.test(toml)) refuse(configToml + " already has a [hooks] table");
  const script = path.join(routes, "he-route-hook.sh");
  if (/\s/.test(script + emit + rec.bytes.path)) refuse("a hook path holds whitespace: " + script + " " + emit + " " + rec.bytes.path);
  const command = "sh " + script + " " + emit + " " + rec.bytes.path, timeout = 30, hooksJson = path.join(codexHome, "hooks.json");
  put(hooksJson, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command, timeout }] }] } }, null, 2) + "\n");
  const { trustTable } = require(path.join(harness, "trust-hash.cjs"));
  fs.appendFileSync(configToml, "\n" + trustTable(hooksJson, 0, command, timeout));
  record(configToml);
  fs.mkdirSync(path.dirname(emit), { recursive: true });
  fs.writeFileSync(emit, "emit=1");
  const r = cp.spawnSync("sh", ["-c", command], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "", session_id: "he-route-check" }), encoding: "utf8", timeout: 30000 });
  fs.rmSync(emit, { force: true });
  let context = null;
  try { context = JSON.parse(r.stdout).hookSpecificOutput.additionalContext; } catch {}
  if (r.status !== 0 || context !== text.toString("utf8")) refuse("the route hook " + command + " exited " + r.status + " and did not print routes/" + bytesFile + " as additionalContext with the flag set");
  rec.hook = { command, timeout, trust: trustTable(hooksJson, 0, command, timeout).trim(), check: "printed the bytes with emit=1" };
  hook = "checked";
}
rec.status = "ok"; rec.code = null;
write();
console.log("ok " + rec.bytes.sha256 + " " + rec.files.length + " " + hook);
JS
)
  route_code=$?
  set -e
  log "instruction route $route_config: ${route_line:-HE-ADAPTER-007 the instruction route could not be applied: the route step failed before it could report; see stderr.log}"
  [ "$route_code" -eq 0 ] || exit 2
  read -r _ route_sha route_files route_hook <<< "$route_line"
  route_json=$(printf ',"instruction_route":{"config":"%s","driver":"cli","route":"%s","bytes_sha256":"%s","files":%s,"hook":"%s"}' "$route_config" "$route" "$route_sha" "$route_files" "$route_hook")
fi

# The skills-at-scale arms (scripts/skills-at-scale/README.md), on HE_HARNESS_CONFIG skills-catalog, skills-gbrain-setup
# or skills-gbrain-pins. The kit's bin/sas-arm (${HE_SAS_DIR:-/opt/skills-at-scale}, scripts/skills-at-scale/build-kit.ts)
# installs the catalog in $CODEX_HOME/skills and, on the gbrain arms, runs gbrain's own installer as a user would; it writes
# $HE_LOG_DIR/sas-arm.json, and ready gains sas_arm. Any failure is HE-ADAPTER-007 and exit 2 before ready. Any other config:
# nothing here runs and nothing is written.
sas_arm_json=''
if [ -n "$sas_config" ]; then
  set +e
  sas_line=$("${HE_SAS_DIR:-/opt/skills-at-scale}/bin/sas-arm" codex "$sas_config" --dest "$CODEX_HOME/skills" 2>> "$HE_LOG_DIR/sas-arm.stderr.log")
  sas_code=$?
  set -e
  log "skills-at-scale arm $sas_config: ${sas_line:-HE-ADAPTER-007 sas-arm printed nothing; see sas-arm.stderr.log}"
  [ "$sas_code" -eq 0 ] || exit 2
  sas_arm_json=",\"sas_arm\":${sas_line#ok }"
fi

# owner-identity (internal-task): HE_OWNER_CARD_B64 is the cell's owner card (Cell.owner_card, base64 of the set's world/owner-card.md,
# runner/trial/owner-card.ts). It is appended to $CODEX_HOME/AGENTS.md (Codex's global instructions) after anything the gbrain installer wrote there: a blank line
# when the file already has bytes, the card, a newline. $HE_LOG_DIR/owner-card.json records the card's sha256 and length, the file,
# whether it existed and its sha256 after; ready carries owner_card. A card that is empty, over 4,000 bytes or not canonical base64
# is HE-ADAPTER-007, exit 2 before ready. Unset, nothing here runs. A card already in the file is not written again (a mid-trial restart re-runs
# this on the same state); owner-card.json says already_present.
owner_card_json=''
if [ -n "${HE_OWNER_CARD_B64:-}" ]; then
  set +e
  owner_card_line=$(node - "$CODEX_HOME/AGENTS.md" "$HE_LOG_DIR/owner-card.json" <<'JS'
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
  owner_card_json=$(printf ',"owner_card":{"file":"%s","card_sha256":"%s","appended_to_existing":%s}' "$CODEX_HOME/AGENTS.md" "$owner_card_sha" "$owner_card_existed")
fi

# Continuity Turn-1 <= 2048 B push envelope (CF-6): when HE_TURN1_ENVELOPE_FILE is set, validate non-empty <= 2048 B,
# copy into $HE_SESSION_STATE_DIR/he-turn1/envelope.txt, append a trusted UserPromptSubmit hook group in hooks.json
# + config.toml [hooks.state] using trust-hash.cjs, self-test emit=1 and emit=0, and record turn1-envelope.json.
# Unset: nothing runs and no files change.
turn1_envelope_json=''
turn1_envelope_on=0
if [ -n "${HE_TURN1_ENVELOPE_FILE:-}" ]; then
  set +e
  turn1_line=$(node - "$CODEX_HOME" "$harness_dir" "$HE_SESSION_STATE_DIR/he-turn1" "$HE_LOG_DIR/turn1-envelope.json" "$HE_TURN1_ENVELOPE_FILE" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto"), cp = require("child_process");
const [codexHome, harnessDir, stateDir, recPath, srcPath] = process.argv.slice(2);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const rec = { status: "error", code: "HE-XHANDOFF-001", harness: "codex", source: srcPath, bytes: null, sha256: null, hook: null, error: null };
const fail = (msg) => { rec.error = msg; fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n"); console.log("HE-XHANDOFF-001 " + msg); process.exit(2); };
let raw;
try { const st = fs.statSync(srcPath); if (!st.isFile()) fail("HE_TURN1_ENVELOPE_FILE is not a regular file"); raw = fs.readFileSync(srcPath); } catch (e) { fail("unreadable HE_TURN1_ENVELOPE_FILE: " + e.message); }
rec.bytes = raw.length; rec.sha256 = sha(raw);
if (raw.length === 0 || raw.length > 2048) fail("HE_TURN1_ENVELOPE_FILE must be 1..2048 bytes, got " + raw.length);
let decoded;
try { decoded = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch { fail("HE_TURN1_ENVELOPE_FILE is not valid UTF-8"); }
const hookScript = path.join(harnessDir, "routes", "he-route-hook.sh");
if (!fs.existsSync(hookScript)) fail("missing hook script: " + hookScript);
fs.mkdirSync(stateDir, { recursive: true });
const envCopy = path.join(stateDir, "envelope.txt"), emitFlag = path.join(stateDir, "emit");
fs.writeFileSync(envCopy, raw);
if (/\s/.test(hookScript + emitFlag + envCopy)) fail("hook path contains whitespace");
const command = "sh " + hookScript + " " + emitFlag + " " + envCopy, timeout = 30;
const hooksJson = path.join(codexHome, "hooks.json"), configToml = path.join(codexHome, "config.toml");
const h = fs.existsSync(hooksJson) ? JSON.parse(fs.readFileSync(hooksJson, "utf8")) : { hooks: {} };
h.hooks = h.hooks || {};
const groups = h.hooks.UserPromptSubmit || [];
const existingIdx = groups.findIndex((g) => g && Array.isArray(g.hooks) && g.hooks.some((x) => x && typeof x.command === "string" && x.command.includes("/he-turn1/")));
const idx = existingIdx >= 0 ? existingIdx : groups.length;
const nextGroups = [...groups];
nextGroups[idx] = { hooks: [{ type: "command", command, timeout }] };
h.hooks.UserPromptSubmit = nextGroups;
fs.writeFileSync(hooksJson, JSON.stringify(h, null, 2) + "\n");
const { trustTable } = require(path.join(harnessDir, "trust-hash.cjs"));
const trust = trustTable(hooksJson, idx, command, timeout);
const trustHeader = trust.trim().split(/\r?\n/)[0];
const prevToml = fs.existsSync(configToml) ? fs.readFileSync(configToml, "utf8") : "";
const keptLines = [];
let skipping = false;
for (const line of prevToml.split(/\r?\n/)) {
  const trimmed = line.trim();
  if (trimmed === trustHeader) { skipping = true; continue; }
  if (skipping && /^\[/.test(trimmed)) skipping = false;
  if (!skipping) keptLines.push(line);
}
const cleanedToml = keptLines.join("\n").replace(/\n+$/, "");
fs.writeFileSync(configToml, (cleanedToml ? cleanedToml + "\n\n" : "") + trust.trim() + "\n");
fs.writeFileSync(emitFlag, "emit=1");
const r1 = cp.spawnSync("sh", ["-c", command], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "", session_id: "he-turn1-check" }), encoding: "utf8", timeout: 30000 });
fs.writeFileSync(emitFlag, "emit=0");
const r0 = cp.spawnSync("sh", ["-c", command], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "", session_id: "he-turn1-check" }), encoding: "utf8", timeout: 30000 });
fs.rmSync(emitFlag, { force: true });
let ctx1 = null;
try { ctx1 = JSON.parse(r1.stdout).hookSpecificOutput.additionalContext; } catch {}
if (r1.status !== 0 || ctx1 !== decoded) fail("turn1 hook self-check failed with emit=1");
if (r0.status !== 0 || r0.stdout.trim() !== "") fail("turn1 hook self-check emitted output with emit=0");
rec.status = "ok"; rec.code = null; rec.hook = { event: "UserPromptSubmit", group: idx, command, timeout, trust: trust.trim(), emit_flag: emitFlag, envelope_path: envCopy };
fs.writeFileSync(recPath, JSON.stringify(rec, null, 1) + "\n");
console.log("ok " + rec.bytes + " " + rec.sha256);
JS
)
  turn1_code=$?
  set -e
  log "turn1 envelope: ${turn1_line:-HE-XHANDOFF-001 turn1 envelope wiring failed}"
  [ "$turn1_code" -eq 0 ] || exit 2
  read -r _ turn1_bytes turn1_sha <<< "$turn1_line"
  turn1_envelope_on=1
  turn1_envelope_json=$(printf ',"turn1_envelope":{"bytes":%s,"sha256":"%s","hook":"UserPromptSubmit"}' "$turn1_bytes" "$turn1_sha")
fi

# owner identity family C (internal-task, docs/owner-identity.md "Family C"): HE_OI_CAPTURE_B64 is the task's capture plan (the runner's
# runner/trial/oi-capture.ts, from the task's capture.json). capture/wire-capture.cjs beside this file adds gbrain's SessionEnd
# capture group to hooks.json and its trust table to config.toml in the shape `gbrain bootstrap harness` writes, with the gbrain
# binary and hook launcher the installer view placed, and writes the plan /opt/harness/capture/launch-workers.sh reads into
# /tmp/he-oi-capture (container-local): the workers' briefs and GBRAIN_SESSION_AGENT labels and worker.env, the variables these turns
# carry (Codex's shell drops the token variables from its tools' environment, so the workers need them written). The owner's last
# turn asks the harness to run the launcher, so the workers are headless codex exec sessions under this harness's own session. It runs
# only with the default route and HE_GBRAIN_INSTALL=gbrain-installer; anything else, or a failed wiring, is HE-ADAPTER-008 and exit 2
# before ready, recorded in $HE_LOG_DIR/oi-capture.json. ready carries oi_capture. Unset, nothing here runs.
oi_capture_json=''
if [ -n "${HE_OI_CAPTURE_B64:-}" ]; then
  if [ "$route" != default ] || [ -n "$skill_arm" ] || [ "$install_mode" = 1 ] || [ "${HE_GBRAIN_INSTALL:-}" != gbrain-installer ]; then
    log "HE-ADAPTER-008 family C capture runs with the default route and HE_GBRAIN_INSTALL=gbrain-installer only (HE_HARNESS_CONFIG=${route_config:-default}, HE_GBRAIN_INSTALL=${HE_GBRAIN_INSTALL:-unset})"
    exit 2
  fi
  set +e
  oi_capture_line=$(node "$harness_dir/capture/wire-capture.cjs" codex "$HE_SESSION_STATE_DIR" "$CODEX_HOME" "$HE_LOG_DIR" /tmp/he-oi-capture "$HE_WORKSPACE_DIR")
  oi_capture_code=$?
  set -e
  log "family C capture: ${oi_capture_line:-HE-ADAPTER-008 the capture wiring failed before it could report; see stderr.log}"
  [ "$oi_capture_code" -eq 0 ] || exit 2
  read -r _ oi_capture_hook oi_capture_workers <<< "$oi_capture_line"
  oi_capture_json=$(printf ',"oi_capture":{"hook_file":"%s","workers":%s,"launcher":"%s","record":"%s"}' "$oi_capture_hook" "$oi_capture_workers" "$harness_dir/capture/launch-workers.sh" "$HE_LOG_DIR/oi-capture.json")
fi

# internal-task, the skill-resolver arms (scripts/skill-resolver/ARMS.md). HE_HARNESS_CONFIG skills-<arm> reads the kit at
# ${HE_SKILL_KIT_DIR:-/opt/skill-resolver} (scripts/skill-resolver/build-kit.ts):
#   skills-native      the catalog in $CODEX_HOME/skills; a UserPromptSubmit group of its own in hooks.json, trusted by its own
#                      [hooks.state] table (trust-hash.cjs), runs the hook wrapper with the resolver in shadow mode each turn
#   skills-resolver    the same, the wrapper pushing the resolver's block as additionalContext (a developer message)
#   skills-names-only  the names-only catalog copy; [skills] max_context_tokens = 10000 (the cap) appended to config.toml
#   skills-no-catalog  no catalog; [skills.bundled] enabled = false appended to config.toml
# The resolver group's command does not carry GBRAIN_HOOK_LANE=turn-rule, so the installer check above still finds exactly one
# gbrain turn-rule group and its trust table is untouched; the resolver group is appended after it. The adapter writes the
# wrapper's hook.json and, before each turn, its turn.json (skills_turn). $HE_LOG_DIR/skill-arm.json records the arm, the kit, every
# file written and the settings; ready carries skill_arm. A missing kit file, a skills root that already holds skills or a
# config.toml that already has a [skills] table is HE-ADAPTER-007, exit 2 before ready. Any other config runs none of this.
skill_arm_json='' skill_dir="$HE_SESSION_STATE_DIR/he-skills"
if [ -n "$skill_arm" ]; then
  set +e
  skill_line=$(node - "$skill_arm" "${HE_SKILL_KIT_DIR:-/opt/skill-resolver}" "$CODEX_HOME" "$skill_dir" "$HE_LOG_DIR" "$route_config" "$harness_dir/trust-hash.cjs" <<'JS'
const fs = require("fs"), path = require("path"), crypto = require("crypto");
const [arm, kit, codexHome, dir, logs, config, trustJs] = process.argv.slice(2);
const sha = (b) => crypto.createHash("sha256").update(b).digest("hex");
const out = path.join(logs, "skill-arm.json");
const rec = { status: "error", code: "HE-ADAPTER-007", harness: "codex", config, arm, kit: { dir: kit, catalog_hash: null, gbrain_version: null, kit_json_sha256: null }, install: null, settings: [], files: [], hook: null, error: null };
const write = () => { fs.writeFileSync(out + ".tmp", JSON.stringify(rec, null, 1) + "\n"); fs.renameSync(out + ".tmp", out); };
const refuse = (msg) => { rec.error = msg; write(); console.log("HE-ADAPTER-007 the skills arm could not be applied: " + msg); process.exit(1); };
const record = (p) => { const b = fs.readFileSync(p); rec.files = rec.files.filter((f) => f.path !== p); rec.files.push({ path: p, sha256: sha(b), bytes: b.length }); };
let k;
try { const body = fs.readFileSync(path.join(kit, "kit.json")); k = JSON.parse(body); rec.kit.kit_json_sha256 = sha(body); } catch (e) { refuse("no readable kit.json under " + kit + ": " + e.message); }
Object.assign(rec.kit, { catalog_hash: k.catalog_hash ?? null, gbrain_version: k.gbrain_version ?? null });
for (const b of ["bin/gbrain", "bin/he-skill-hook"]) { try { fs.accessSync(path.join(kit, b), fs.constants.X_OK); } catch { refuse("the kit has no executable " + b); } }
const skills = path.join(codexHome, "skills"), configToml = path.join(codexHome, "config.toml");
if (fs.existsSync(skills) && fs.readdirSync(skills).length) refuse(skills + " already holds skills");
const toml = fs.readFileSync(configToml, "utf8");
if (/^\s*\[skills[.\]]/m.test(toml)) refuse(configToml + " already has a [skills] table");
const source = { native: "catalog", resolver: "catalog", "names-only": "names-only", "no-catalog": null }[arm];
let installed = 0;
if (source) {
  const src = path.join(kit, source, "skills");
  if (!fs.existsSync(src)) refuse("the kit has no " + source + "/skills");
  fs.mkdirSync(skills, { recursive: true });
  for (const name of fs.readdirSync(src).sort()) { fs.cpSync(path.join(src, name), path.join(skills, name), { recursive: true }); installed++; }
  rec.install = { source: src, dest: skills, skills: installed };
}
const table = { "names-only": "\n[skills]\nmax_context_tokens = 10000\n", "no-catalog": "\n[skills.bundled]\nenabled = false\n" }[arm];
if (table) { fs.appendFileSync(configToml, table); record(configToml); rec.settings.push(table.trim().replace(/\n/g, " ") + " (config.toml)"); }
let receipt = null, hook = "none";
if (arm === "native" || arm === "resolver") {
  const home = path.join(kit, "index", "codex", "gbrain-home");
  const receiptPath = path.join(home, ".gbrain", "skill-index", "he-skills", "receipt.json");
  try { const r = JSON.parse(fs.readFileSync(receiptPath, "utf8")); receipt = { catalog_hash: r.catalog?.catalog_hash ?? null, index_hash: r.index?.index_hash ?? null }; } catch (e) { refuse("no readable build receipt at " + receiptPath + ": " + e.message); }
  if (typeof k.catalog_mtime_s !== "number") refuse("kit.json has no catalog_mtime_s");
  const setTime = (p) => { if (fs.statSync(p).isDirectory()) for (const n of fs.readdirSync(p)) setTime(path.join(p, n)); fs.utimesSync(p, k.catalog_mtime_s, k.catalog_mtime_s); };
  setTime(skills);
  rec.install.mtime_s = k.catalog_mtime_s;
  if (fs.existsSync(dir)) refuse("the destination exists and the arm does not overwrite it: " + dir);
  fs.cpSync(home, path.join(dir, "gbrain-home"), { recursive: true });
  const hookJson = path.join(dir, "hook.json");
  fs.writeFileSync(hookJson, JSON.stringify({ harness: "codex", arm, mode: arm === "native" ? "shadow" : "push", gbrain: path.join(kit, "bin", "gbrain"), gbrain_home: path.join(dir, "gbrain-home"),
    catalog: "he-skills", expect_catalog: receipt.catalog_hash, receipt: receiptPath, status_dir: path.join(logs, "skill-resolver"), turn_file: path.join(dir, "turn.json"), top_k: 5, timeout_ms: 10000 }, null, 1) + "\n");
  record(hookJson);
  const wrapper = path.join(kit, "bin", "he-skill-hook");
  if (/\s/.test(wrapper + hookJson)) refuse("a hook path holds whitespace: " + wrapper + " " + hookJson);
  const command = wrapper + " " + hookJson, timeout = 30, hooksJson = path.join(codexHome, "hooks.json");
  let h = { hooks: {} };
  if (fs.existsSync(hooksJson)) { try { h = JSON.parse(fs.readFileSync(hooksJson, "utf8")); } catch (e) { refuse(hooksJson + " is not JSON: " + e.message); } }
  h.hooks = h.hooks ?? {};
  const groups = h.hooks.UserPromptSubmit ?? [];
  const index = groups.length;
  h.hooks.UserPromptSubmit = [...groups, { hooks: [{ type: "command", command, timeout }] }];
  fs.writeFileSync(hooksJson, JSON.stringify(h, null, 2) + "\n");
  record(hooksJson);
  const { trustTable } = require(trustJs);
  fs.appendFileSync(configToml, "\n" + trustTable(hooksJson, index, command, timeout));
  record(configToml);
  rec.settings.push("GBRAIN_SKILLS_NO_AUTOREBUILD=1 (environment)");
  rec.hook = { event: "UserPromptSubmit", group: index, command, timeout, mode: arm === "native" ? "shadow" : "push", trust: trustTable(hooksJson, index, command, timeout).trim(),
    gbrain_turn_rule_groups: h.hooks.UserPromptSubmit.filter((g) => String((g.hooks ?? [])[0]?.command ?? "").includes("GBRAIN_HOOK_LANE=turn-rule")).length };
  hook = "trusted";
}
rec.status = "ok"; rec.code = null;
write();
console.log(["ok", installed, rec.kit.catalog_hash, receipt?.catalog_hash ?? "null", receipt?.index_hash ?? "null", hook].join(" "));
JS
)
  skill_code=$?
  set -e
  log "skills arm $route_config: ${skill_line:-HE-ADAPTER-007 the skills arm could not be applied: the step failed before it could report; see stderr.log}"
  [ "$skill_code" -eq 0 ] || exit 2
  read -r _ skill_n skill_catalog skill_gcatalog skill_index skill_hook <<< "$skill_line"
  case "$skill_arm" in native|resolver) export GBRAIN_SKILLS_NO_AUTOREBUILD=1 ;; esac
  skill_q() { if [ "$1" = null ]; then printf null; else printf '"%s"' "$1"; fi; }
  skill_arm_json=$(printf ',"skill_arm":{"arm":"%s","catalog_hash":"%s","gbrain_catalog_hash":%s,"index_hash":%s,"skills_installed":%s,"hook":"%s"}' "$skill_arm" "$skill_catalog" "$(skill_q "$skill_gcatalog")" "$(skill_q "$skill_index")" "$skill_n" "$skill_hook")
fi

# Before each turn of the skills-native and skills-resolver arms: count the turn against its session and write the wrapper's turn
# context (temp file, then rename): the turn, its file name, the session key, the session's turn count, the member's own message
# (the request's text, not the full prompt the harness receives) and the previous member message of the same session.
# Arguments: file stem, turn request file, adapter key, window key.
skills_turn() {
  node - "$skill_dir/sessions.json" "$skill_dir/turn.json" "$1" "$2" "$3" "$4" <<'JS'
const fs = require("fs"), path = require("path");
const [sessions, out, stem, requestFile, key, windowKey] = process.argv.slice(2);
const atomic = (p, body) => { fs.writeFileSync(p + ".tmp", body); fs.renameSync(p + ".tmp", p); };
const all = fs.existsSync(sessions) ? JSON.parse(fs.readFileSync(sessions, "utf8")) : {};
const message = JSON.parse(fs.readFileSync(requestFile, "utf8")).text;
const prev = all[key] ?? { n: 0, last: null };
const name = path.basename(stem);
const turn = /^turn-\d+$/.test(name) ? Number(name.slice(5)) : name;
atomic(out, JSON.stringify({ turn, name, session_key: key, window_key: windowKey, session_turn: prev.n + 1, message, ...(prev.last !== null ? { previous_user_message: prev.last } : {}) }));
all[key] = { n: prev.n + 1, last: message };
atomic(sessions, JSON.stringify(all));
console.log("session_turn " + (prev.n + 1));
JS
}

# Before each turn of a route cell: count the turn against its session (the adapter's key, so the count follows the Codex thread
# it resumes), write the emit flag for a hook route (temp file, then rename) and record the turn's RouteTurnStatus
# (runner/contracts.ts) at <stem>.route.json, with session_key in TurnWindow's form (<channel id>[:<thread_ts>]). Arguments:
# file stem, adapter key, window key. Default does nothing.
route_turn() {
  [ "$route" != default ] || return 0
  node - "$route_sessions" "$route_emit" "$1.route.json" "$2" "$3" "$route_config" "$route" <<'JS'
const fs = require("fs"), path = require("path");
const [sessions, emit, out, key, windowKey, config, route] = process.argv.slice(2);
const atomic = (p, body) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p + ".tmp", body); fs.renameSync(p + ".tmp", p); };
const counts = fs.existsSync(sessions) ? JSON.parse(fs.readFileSync(sessions, "utf8")) : {};
const n = (counts[key] ?? 0) + 1;
counts[key] = n;
atomic(sessions, JSON.stringify(counts));
const hook = ["route-hook", "route-once", "route-placebo"].includes(route);
const emitted = hook ? (route === "route-once" ? n === 1 : true) : null;
if (hook) atomic(emit, emitted ? "emit=1" : "emit=0");
atomic(out, JSON.stringify({ config, driver: "cli", route, session_key: windowKey, session_turn: n, emitted }) + "\n");
console.log("session_turn " + n + " emitted " + emitted);
JS
}

cd "$HE_WORKSPACE_DIR"
stopping=0
cpid=''
if [ -n "${HE_STOP_FILE:-}" ]; then : > "$HE_STOP_FILE.armed"; else trap 'stopping=1' TERM INT; fi

# Every process a turn starts carries HE_CODEX_TURN=<marker> in its environment, including the PTY sessions Codex's
# exec_command opens in their own session (outside the process group); after the turn they are all killed.
sweep() {
  local p
  for p in /proc/[0-9]*; do
    [ "${p#/proc/}" = "$$" ] && continue
    if tr '\0' '\n' 2>/dev/null < "$p/environ" | grep -qxF "HE_CODEX_TURN=$1"; then kill -KILL "${p#/proc/}" 2>/dev/null || true; fi
  done
}

# gbrain's Codex SessionEnd hook (gbrain src/core/bootstrap/codex-hooks.ts) returns inside Codex's 3 s hook kill and leaves the
# capture to a nohup'd grandchild that has GBRAIN_HOOK_LAUNCHER in its environment, so the capture outlives codex and carries the
# turn's marker. Before the sweep, wait for those (at most $2 seconds) so they bank the session instead of being killed with the rest.
drain_session_end() {
  local p e live deadline=$((SECONDS + $2))
  while :; do
    live=0
    for p in /proc/[0-9]*; do
      [ "${p#/proc/}" = "$$" ] && continue
      e=$'\n'$(tr '\0' '\n' 2>/dev/null < "$p/environ")$'\n' || continue
      if [[ $e == *$'\n'"HE_CODEX_TURN=$1"$'\n'* && $e == *$'\n'GBRAIN_HOOK_LAUNCHER=* ]]; then live=1; break; fi
    done
    [ "$live" -eq 1 ] || return 0
    if [ "$SECONDS" -ge "$deadline" ]; then log "turn $1: gbrain's SessionEnd capture still running after $2 s; the sweep kills it"; return 0; fi
    sleep 0.2
  done
}

record_thread() {
  local tmp="$threads.tmp.$$"
  { if [ -s "$threads" ]; then cat "$threads"; else echo '{}'; fi; } | jq --arg k "$1" --arg v "$2" '.[$k] = $v' > "$tmp"
  mv "$tmp" "$threads"
}

http_status() {
  local m=$1
  if [[ $m =~ unexpected\ status\ ([0-9]{3}) ]] || [[ $m =~ last\ status:\ ([0-9]{3}) ]]; then printf '%s' "${BASH_REMATCH[1]}"
  elif [[ $m =~ ^[[:space:]]*\{[[:space:]]*\"error\"[[:space:]]*: ]]; then printf 400
  elif [[ $m == *"experiencing high demand"* ]]; then printf 500
  fi
}

# One Codex turn. Arguments: prompt file, session key (empty for run), file stem, budget, kill grace, and the session key in
# TurnWindow's form for the route status. Sets turn_code and turn_detail; the reply is in <stem>.reply.txt, the JSONL events in
# <stem>.codex.jsonl, a summary in <stem>.status.json.
codex_turn() {
  local prompt=$1 key=$2 stem=$3 budget=$4 grace=$5 window_key=$6
  local events="$stem.codex.jsonl" err="$stem.stderr.log" thread='' marker deadline timed_out=0 stopped=0 code v status failed st route_status
  local -a args
  turn_detail=''
  : > "$stem.reply.txt"
  v=$(cli_version)
  log "turn ${stem##*/}: codex-cli ${v:-unknown}"
  if [ "$v" != "$pin_version" ]; then turn_code=2; turn_detail="codex-cli ${v:-unknown} is not the pinned $pin_version"; return; fi
  if [ -n "$key" ] && [ -s "$threads" ]; then thread=$(jq -r --arg k "$key" '.[$k] // empty' "$threads"); fi
  if [ -n "$thread" ]; then
    args=(exec resume "$thread" --json --skip-git-repo-check --strict-config -)
  else
    args=(exec --json --skip-git-repo-check --strict-config -C "$HE_WORKSPACE_DIR" -)
  fi
  if [ "$route" != default ]; then
    if ! route_status=$(route_turn "$stem" "${key:-run:$HE_TRIAL_ID}" "$window_key"); then turn_code=2; turn_detail="the route status for this turn could not be written"; return; fi
    log "turn ${stem##*/}: route $route $route_status"
  fi
  if [ "$skill_arm" = native ] || [ "$skill_arm" = resolver ]; then
    if ! skill_status=$(skills_turn "$stem" "$HE_TURNS_DIR/${stem##*/}.request.json" "${key:-run:$HE_TRIAL_ID}" "$window_key"); then turn_code=2; turn_detail="the skills turn context for this turn could not be written"; return; fi
    log "turn ${stem##*/}: skills arm $skill_arm $skill_status"
  fi
  if [ "$turn1_envelope_on" = 1 ]; then
    node - "$HE_SESSION_STATE_DIR/he-turn1" "${key:-run:$HE_TRIAL_ID}" "$stem.turn1-envelope.json" <<'JS'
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
  marker="$HE_TRIAL_ID.${stem##*/}.$$.$RANDOM"
  [ -z "$hook_heartbeat" ] || hook_before=$(hook_runs)
  if [ "$install_mode" = 1 ]; then
    HE_MODEL_API_KEY="$(cat "$HE_MODEL_API_KEY_FILE")" HE_CODEX_TURN="$marker" setsid codex "${args[@]}" < "$prompt" > "$events" 2> "$err" &
  else
    HE_CODEX_TURN="$marker" setsid codex "${args[@]}" < "$prompt" > "$events" 2> "$err" &
  fi
  cpid=$!
  deadline=$((SECONDS + budget))
  while kill -0 "$cpid" 2>/dev/null; do
    if { he_stop_check; [ "$stopping" -eq 1 ]; }; then stopped=1; break; fi
    if [ "$SECONDS" -ge "$deadline" ]; then timed_out=1; break; fi
    sleep 0.2
  done
  if [ "$stopped" -eq 1 ] || [ "$timed_out" -eq 1 ]; then
    kill -TERM -- "-$cpid" 2>/dev/null || true
    for _ in $(seq $((grace * 5))); do kill -0 "$cpid" 2>/dev/null || break; sleep 0.2; done
    kill -KILL -- "-$cpid" 2>/dev/null || true
  fi
  set +e; wait "$cpid"; code=$?; set -e
  cpid=''
  [ "$stopped" -eq 1 ] || drain_session_end "$marker" 60
  sweep "$marker"
  cat "$err" >&2 || true
  status=$(jq -Rsc --arg code "$code" '
    split("\n") | map(fromjson? // empty) as $ev
    | ($ev | map(select(.type == "item.completed") | .item)) as $items
    | {codex_exit: ($code | tonumber),
       thread_id: ($ev | map(select(.type == "thread.started") | .thread_id) | first),
       completed: ($ev | any(.type == "turn.completed")),
       failed: ($ev | map(select(.type == "turn.failed") | .error.message // "") | last),
       reply: ($items | map(select(.type == "agent_message") | .text) | last),
       mcp_transport_errors: ($items | map(select(.type == "mcp_tool_call" and ((.error.message // "") | test("Transport (send )?error|rmcp::transport")))) | length),
       usage: ($ev | map(select(.type == "turn.completed") | .usage) | last)}
      + ($items | map(select(.type == "error") | .message // "" | select(startswith("Model metadata for "))) | if length > 0 then {unknown_model: first} else {} end)' "$events")
  if [ -n "$hook_heartbeat" ]; then
    hook_ran=$(( $(hook_runs) - hook_before ))
    status=$(printf '%s' "$status" | jq -c --argjson n "$hook_ran" '. + {gbrain_turn_hook_runs: $n}')
    log "turn ${stem##*/}: gbrain's UserPromptSubmit hook ran $hook_ran time(s) in this turn"
  fi
  printf '%s\n' "$status" > "$stem.status.json"
  printf '%s' "$status" | jq -j '.reply // ""' > "$stem.reply.txt"
  if [ -n "$key" ] && [ -z "$thread" ]; then
    thread=$(printf '%s' "$status" | jq -r '.thread_id // empty')
    if [ -n "$thread" ]; then record_thread "$key" "$thread"; log "session $key -> thread $thread"; fi
  fi
  failed=$(printf '%s' "$status" | jq -r '.failed // empty')
  unknown_model=$(printf '%s' "$status" | jq -r '.unknown_model // empty')
  if [ -n "$unknown_model" ]; then turn_code=2; turn_detail="HE-ADAPTER-009 codex-cli $version doesn't know $HE_MODEL_NAME and ran it on fallback settings: $unknown_model"
  elif [ "$timed_out" -eq 1 ]; then turn_code=124; turn_detail="wall clock exceeded (${budget}s)"
  elif [ "$stopped" -eq 1 ]; then turn_code=143; turn_detail="stopped by SIGTERM during the turn"
  elif [ "$(printf '%s' "$status" | jq -r '.mcp_transport_errors')" -gt 0 ] || grep -Eq 'rmcp::transport|Transport \[codex_rmcp_client' "$err"; then
    turn_code=2; turn_detail="MCP transport error"
  elif [ -n "$failed" ]; then
    st=$(http_status "$failed")
    if [ -n "$st" ]; then turn_code=3; turn_detail="model error (HTTP $st)"
    elif [[ $failed == *"Connection failed: error sending request"* ]]; then turn_code=3; turn_detail="model error (the model endpoint is unreachable: ${failed:0:200})"
    else turn_code=2; turn_detail="harness error: ${failed:0:200}"; fi
  elif [ "$code" -eq 0 ] && [ "$(printf '%s' "$status" | jq -r '.completed')" = true ]; then turn_code=0
  else turn_code=2; turn_detail="harness error (codex exit $code)"
  fi
}

if [ "$entry" = run ]; then
  [ -r "$HE_WORKSPACE_DIR/instruction.md" ] || { log "no readable $HE_WORKSPACE_DIR/instruction.md"; exit 2; }
  codex_turn "$HE_WORKSPACE_DIR/instruction.md" '' "$HE_LOG_DIR/run" "$HE_TIME_BUDGET_S" 60 "run:$HE_TRIAL_ID"
  [ "$turn_code" -ne 143 ] || turn_code=2
  log "exit $turn_code${turn_detail:+ ($turn_detail)}"
  exit "$turn_code"
fi

# ---- serve ----------------------------------------------------------------------------------------
: "${HE_TURNS_DIR:=/he-turns}"
mkdir -p "$HE_TURNS_DIR" "$HE_LOG_DIR/turns"
# Install mode: the watcher starts before ready and stops by itself once this process is gone.
if [ "$install_mode" = 1 ]; then bash "$HE_INSTALL_DIR/probe.sh" watch codex "$HE_LOG_DIR/install-watch.ndjson" $$ > /dev/null 2>> "$HE_LOG_DIR/install-watch.stderr.log" & fi
printf '{"harness":"codex","version":"%s","trial":"%s","ready_at":"%s","session_keys":"codex exec (first turn of a key) | codex exec resume <thread id>; dm:<member> | channel:<id>","mcp_servers":%s,"adapter_sha256":"%s"%s}\n' \
  "$version" "$HE_TRIAL_ID" "$(now)" "$mcp_servers" "$adapter_sha256" "$official_minimal_json$gbrain_install_json$route_json$owner_card_json$turn1_envelope_json$skill_arm_json$sas_arm_json$install_json$oi_capture_json" > "$HE_LOG_DIR/ready.tmp"
mv "$HE_LOG_DIR/ready.tmp" "$HE_LOG_DIR/ready"
log "serve: ready; polling $HE_TURNS_DIR"
while { he_stop_check; [ "$stopping" -eq 0 ]; }; do
  for req in "$HE_TURNS_DIR"/turn-*.request.json; do
    [ -e "$req" ] || continue
    { he_stop_check; [ "$stopping" -eq 0 ]; } || break
    base=${req%.request.json}; name=$(basename "$base"); resp="$base.response.json"
    [ -e "$resp" ] && continue
    turn=$(jq -r '.turn' "$req")
    budget=$(jq -r '.time_budget_s // empty' "$req"); budget=${budget:-$HE_TIME_BUDGET_S}
    # A thread turn (thread_ts set; thread = "new" in task.toml) is a new session in the same conversation.
    key=$(jq -r 'if .channel.type == "dm" then "dm:" + .actor.member else "channel:" + .channel.id end + (if .thread_ts then ":t" + (.thread_ts | tostring) else "" end)' "$req")
    window_key=$(jq -r '.channel.id + (if .thread_ts then ":" + (.thread_ts | tostring) else "" end)' "$req")
    jq -j '.prompt' "$req" > "$HE_LOG_DIR/turns/$name.prompt.md"
    log "turn $turn: session $key, budget ${budget}s"
    started=$(now)
    codex_turn "$HE_LOG_DIR/turns/$name.prompt.md" "$key" "$HE_LOG_DIR/turns/$name" "$budget" 5 "$window_key"
    ended=$(now)
    [ "$install_mode" = 0 ] || bash "$HE_INSTALL_DIR/probe.sh" state codex > "$HE_LOG_DIR/turns/$name.probe.json" || log "turn $turn: probe.sh state failed; see stderr.log"
    code=$turn_code
    [ "$code" -ne 143 ] || code=2
    jq -n --argjson turn "$turn" --argjson exit "$code" --rawfile reply "$HE_LOG_DIR/turns/$name.reply.txt" --arg started "$started" --arg ended "$ended" --arg detail "$turn_detail" \
      '{turn:$turn, exit:$exit, reply_text:(if $exit == 0 then $reply else null end), started_at:$started, ended_at:$ended} + (if $detail == "" then {} else {detail:$detail} end)' > "$resp.tmp"
    mv "$resp.tmp" "$resp"
    log "turn $turn: exit $code${turn_detail:+ ($turn_detail)}"
  done
  sleep 0.25
done
log "serve: stopped on signal"
exit 0
