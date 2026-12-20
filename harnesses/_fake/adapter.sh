#!/usr/bin/env bash
# Fake harness adapter. It honours the adapter protocol in docs/adapters.md
# without calling a model, so the conformance test can check the protocol
# itself: exit codes, where state and logs go, that a run completes with
# stdin closed and no TTY, and the serve file queue.
#
# Behaviour is driven by markers in the text (instruction.md for run, the
# TurnRequest prompt for serve):
#   [fake:harness_error]        exit 2 before doing anything
#   [fake:model_error]          exit 3 (as if the proxy refused the call)
#   [fake:sleep N]              pretend the turn takes N seconds (for the wall clock)
#   [fake:call <tool> <json>]   serve only: call that world-MCP tool with those
#                               arguments as the bot (one marker per line)
#   [fake:gbrain <tool> <json>] serve only: call that gbrain tool through the
#                               world's gbrain tap (HE_GBRAIN_MCP_URL), the way
#                               a real harness with gbrain registered would
#   "hello.txt"                 run only: write "hello" to hello.txt in the workspace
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
: "${HE_TIME_BUDGET_S:=60}"
: "${HE_TRIAL_ID:=unknown}"

mkdir -p "$HE_LOG_DIR" "$HE_SESSION_STATE_DIR/fake"
exec > >(tee -a "$HE_LOG_DIR/stdout.log") 2> >(tee -a "$HE_LOG_DIR/stderr.log" >&2)

log() { printf '%s fake[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HE_TRIAL_ID" "$*" | tee -a "$HE_LOG_DIR/adapter.log" >&2; }
now() { date -u +%Y-%m-%dT%H:%M:%S.%3NZ; }
# internal-task: the sha256 of this adapter file goes into the ready file, so a trial record can prove which adapter ran (the runner's
# preflight compares the same hash in the image with the checkout, HE-ADAPTER-005).
adapter_sha256=$(sha256sum "${BASH_SOURCE[0]}" | cut -d' ' -f1)

export HOME="$HE_SESSION_STATE_DIR"

# ---- serve: answer TurnRequest files until SIGTERM ------------------------------------------------

# The body of one serve turn, run under `timeout` so the wall clock applies.
# Arguments: request path, session key. Prints the reply on stdout.
serve_turn() {
  local req=$1 key=$2 prompt name turn ctype cid line tool args rpc out
  prompt=$(jq -r '.prompt' "$req")
  name=$(jq -r '.actor.name' "$req")
  turn=$(jq -r '.turn' "$req")
  ctype=$(jq -r '.channel.type' "$req")
  cid=$(jq -r '.channel.id' "$req")
  if [[ "$prompt" =~ \[fake:sleep\ ([0-9]+)\] ]]; then
    sleep "${BASH_REMATCH[1]}"
  fi
  if [[ "$prompt" == *"[fake:harness_error]"* ]]; then
    echo "fake: prompt asks for a harness error" >&2
    return 2
  fi
  if [[ "$prompt" == *"[fake:model_error]"* ]]; then
    echo "metering proxy: refused" >&2
    return 3
  fi
  while IFS= read -r line; do
    if [[ "$line" =~ \[fake:gbrain\ ([a-z0-9_./-]+)\ (\{.*\})\] ]]; then
      tool=${BASH_REMATCH[1]} args=${BASH_REMATCH[2]}
      if [ -z "${HE_GBRAIN_MCP_URL:-}" ] || [ -z "${HE_GBRAIN_MCP_TOKEN:-}" ]; then
        echo "fake: [fake:gbrain] needs HE_GBRAIN_MCP_URL and HE_GBRAIN_MCP_TOKEN" >&2
        return 2
      fi
      if [ "$tool" = "tools/list" ]; then
        rpc='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
      else
        rpc=$(jq -cn --arg tool "$tool" --argjson args "$args" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:$tool,arguments:$args}}')
      fi
      # gbrain answers with SSE-framed JSON-RPC; keep the data line.
      out=$(curl -sS --max-time 30 -X POST "$HE_GBRAIN_MCP_URL" \
        -H "Authorization: Bearer $HE_GBRAIN_MCP_TOKEN" -H 'content-type: application/json' \
        -H 'accept: application/json, text/event-stream' --data "$rpc" | sed -n 's/^data: //p; /^[{[]/p' | head -1) || { echo "fake: gbrain call failed" >&2; return 2; }
      printf '%s\n' "$out" >> "$HE_LOG_DIR/gbrain-calls.jsonl"
      echo "fake: gbrain $tool -> isError=$(printf '%s' "$out" | jq -c '.result.isError // false' 2>/dev/null || echo unparsed)" >&2
      continue
    fi
    [[ "$line" =~ \[fake:call\ ([a-z0-9_./-]+)\ (\{.*\})\] ]] || continue
    tool=${BASH_REMATCH[1]} args=${BASH_REMATCH[2]}
    if [ -z "${HE_WORLD_MCP_URL:-}" ] || [ -z "${HE_WORLD_MCP_TOKEN:-}" ]; then
      echo "fake: [fake:call] needs HE_WORLD_MCP_URL and HE_WORLD_MCP_TOKEN" >&2
      return 2
    fi
    rpc=$(jq -cn --arg tool "$tool" --argjson args "$args" '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:$tool,arguments:$args}}')
    out=$(curl -sS --max-time 30 -X POST "$HE_WORLD_MCP_URL" \
      -H "Authorization: Bearer $HE_WORLD_MCP_TOKEN" -H 'content-type: application/json' \
      -H 'accept: application/json, text/event-stream' --data "$rpc") || { echo "fake: world-MCP call failed" >&2; return 2; }
    printf '%s\n' "$out" >> "$HE_LOG_DIR/world-mcp-calls.jsonl"
    echo "fake: world-MCP $tool -> isError=$(printf '%s' "$out" | jq -c '.result.isError // false')" >&2
  done <<< "$prompt"
  # Per-session state, as a real harness keeps between turns of one conversation.
  local sfile="$HE_SESSION_STATE_DIR/fake/sessions/$(printf '%s' "$key" | tr -c 'a-zA-Z0-9_.-' '_').json"
  mkdir -p "$(dirname "$sfile")"
  local count=0
  [ -r "$sfile" ] && count=$(jq -r '.turns' "$sfile")
  count=$((count + 1))
  jq -cn --arg key "$key" --argjson turns "$count" '{session:$key,turns:$turns}' > "$sfile"
  printf 'Hi %s. Fake harness answering turn %s in %s:%s (session %s, turn %s of this session).' "$name" "$turn" "$ctype" "$cid" "$key" "$count"
}

serve() {
  : "${HE_TURNS_DIR:=/he-turns}"
  mkdir -p "$HE_TURNS_DIR"
  local stopping=0 tpid=''
  # The trap also ends a turn that is already running: a SIGTERM that lands after the turn was
  # spawned but before the wait below starts would otherwise leave the wait sitting through the
  # whole turn (seen on the check lane under load as "serve did not stop within 5 s").
  if [ -n "${HE_STOP_FILE:-}" ]; then : > "$HE_STOP_FILE.armed"; else trap 'stopping=1; if [ -n "$tpid" ]; then kill -TERM "$tpid" 2>/dev/null || true; fi' TERM INT; fi
  printf '{"trial":"%s","mode":"serve","model":"%s"}\n' "$HE_TRIAL_ID" "${HE_MODEL_NAME:-none}" > "$HE_SESSION_STATE_DIR/fake/session.json"
  export -f serve_turn
  export HE_LOG_DIR HE_SESSION_STATE_DIR HE_WORLD_MCP_URL HE_WORLD_MCP_TOKEN HE_GBRAIN_MCP_URL HE_GBRAIN_MCP_TOKEN
  # internal-task: under HE_GBRAIN_INSTALL=gbrain-docs or gbrain-installer the runner mounts the install bundle view read-only at HE_GBRAIN_INSTALL_DIR;
  # the fake harness applies nothing and reports what it was given, so a trial record can prove the mount.
  local install='' turn1_envelope='' turn1_on=0
  if [ "${HE_GBRAIN_INSTALL:-}" = "gbrain-docs" ] || [ "${HE_GBRAIN_INSTALL:-}" = "gbrain-installer" ]; then
    install=$(printf ',"gbrain_install":{"dir":"%s","split":"%s","files":%s,"writable":%s}' "${HE_GBRAIN_INSTALL_DIR:-}" "${HE_GBRAIN_SPLIT:-}" "$(find "${HE_GBRAIN_INSTALL_DIR:-/nonexistent}" -type f 2>/dev/null | wc -l | tr -d ' ')" "$(touch "${HE_GBRAIN_INSTALL_DIR:-/nonexistent}/.he-write-probe" 2>/dev/null && echo true || echo false)")
  fi
  if [ -n "${HE_TURN1_ENVELOPE_FILE:-}" ]; then
    if [ ! -f "$HE_TURN1_ENVELOPE_FILE" ]; then
      log "HE-XHANDOFF-001 HE_TURN1_ENVELOPE_FILE is not a readable regular file"
      exit 2
    fi
    local t1_bytes t1_sha
    t1_bytes=$(wc -c < "$HE_TURN1_ENVELOPE_FILE" | tr -d ' ')
    t1_sha=$(sha256sum "$HE_TURN1_ENVELOPE_FILE" | cut -d' ' -f1)
    if [ "$t1_bytes" -eq 0 ] || [ "$t1_bytes" -gt 2048 ]; then
      jq -cn --arg src "$HE_TURN1_ENVELOPE_FILE" --argjson bytes "$t1_bytes" --arg sha "$t1_sha" '{status:"error",code:"HE-XHANDOFF-001",harness:"_fake",source:$src,bytes:$bytes,sha256:$sha,error:"HE_TURN1_ENVELOPE_FILE must be 1..2048 bytes"}' > "$HE_LOG_DIR/turn1-envelope.json"
      log "HE-XHANDOFF-001 HE_TURN1_ENVELOPE_FILE must be 1..2048 bytes, got $t1_bytes"
      exit 2
    fi
    if ! python3 -c 'import sys; open(sys.argv[1], "rb").read().decode("utf-8")' "$HE_TURN1_ENVELOPE_FILE" 2>/dev/null; then
      jq -cn --arg src "$HE_TURN1_ENVELOPE_FILE" --argjson bytes "$t1_bytes" --arg sha "$t1_sha" '{status:"error",code:"HE-XHANDOFF-001",harness:"_fake",source:$src,bytes:$bytes,sha256:$sha,error:"HE_TURN1_ENVELOPE_FILE is not valid UTF-8"}' > "$HE_LOG_DIR/turn1-envelope.json"
      log "HE-XHANDOFF-001 HE_TURN1_ENVELOPE_FILE is not valid UTF-8"
      exit 2
    fi
    mkdir -p "$HE_SESSION_STATE_DIR/he-turn1"
    cp "$HE_TURN1_ENVELOPE_FILE" "$HE_SESSION_STATE_DIR/he-turn1/envelope.txt"
    jq -cn --arg src "$HE_TURN1_ENVELOPE_FILE" --argjson bytes "$t1_bytes" --arg sha "$t1_sha" --arg dst "$HE_SESSION_STATE_DIR/he-turn1/envelope.txt" '{status:"ok",code:null,harness:"_fake",source:$src,bytes:$bytes,sha256:$sha,hook:{event:"fake_turn1",envelope_path:$dst,status:"loaded"}}' > "$HE_LOG_DIR/turn1-envelope.json"
    turn1_on=1
    turn1_envelope=$(printf ',"turn1_envelope":{"bytes":%s,"sha256":"%s","hook":"fake_turn1"}' "$t1_bytes" "$t1_sha")
  fi
  printf '{"harness":"_fake","trial":"%s","ready_at":"%s","adapter_sha256":"%s","world_mcp":%s%s%s%s}\n' "$HE_TRIAL_ID" "$(now)" "$adapter_sha256" "$([ -n "${HE_WORLD_MCP_URL:-}" ] && echo true || echo false)" "$([ -n "${HE_GBRAIN_MCP_URL:-}" ] && echo ',"gbrain_mcp":true')" "$install" "$turn1_envelope" > "$HE_LOG_DIR/ready.tmp"
  mv "$HE_LOG_DIR/ready.tmp" "$HE_LOG_DIR/ready"
  log "serve: ready; polling $HE_TURNS_DIR"
  while { he_stop_check; [ "$stopping" -eq 0 ]; }; do
    local req resp base turn key budget started ended code reply detail
    for req in "$HE_TURNS_DIR"/turn-*.request.json; do
      [ -e "$req" ] || continue
      base=${req%.request.json}
      resp="$base.response.json"
      [ -e "$resp" ] && continue
      turn=$(jq -r '.turn' "$req")
      budget=$(jq -r '.time_budget_s // empty' "$req")
      budget=${budget:-$HE_TIME_BUDGET_S}
      if [ "$(jq -r '.channel.type' "$req")" = "dm" ]; then
        key="dm:$(jq -r '.actor.member' "$req")"
      else
        key="channel:$(jq -r '.channel.id' "$req")"
      fi
      # A thread turn (thread_ts set; thread = "new" in task.toml) is a new session in the same conversation.
      tts=$(jq -r '.thread_ts // empty' "$req"); [ -n "$tts" ] && key="$key:t$tts"
      log "turn $turn: session $key, budget ${budget}s"
      if [ "$turn1_on" = 1 ]; then
        mkdir -p "$HE_LOG_DIR/turns"
        local t1_sfile="$HE_SESSION_STATE_DIR/he-turn1/sessions.json" t1_n=0 t1_emitted=false t1_name
        t1_name=$(basename "$base")
        [ -r "$t1_sfile" ] && t1_n=$(jq -r --arg k "$key" '.[$k] // 0' "$t1_sfile")
        t1_n=$((t1_n + 1))
        if [ -r "$t1_sfile" ]; then
          jq -c --arg k "$key" --argjson n "$t1_n" '.[$k] = $n' "$t1_sfile" > "$t1_sfile.tmp"
        else
          jq -cn --arg k "$key" --argjson n "$t1_n" '{($k): $n}' > "$t1_sfile.tmp"
        fi
        mv "$t1_sfile.tmp" "$t1_sfile"
        if [ "$t1_n" -eq 1 ]; then
          t1_emitted=true
          printf 'emit=1' > "$HE_SESSION_STATE_DIR/he-turn1/emit"
        else
          printf 'emit=0' > "$HE_SESSION_STATE_DIR/he-turn1/emit"
        fi
        jq -cn --arg k "$key" --argjson n "$t1_n" --argjson e "$t1_emitted" '{session_key:$k,session_turn:$n,emitted:$e}' > "$HE_LOG_DIR/turns/$t1_name.turn1-envelope.json"
      fi
      started=$(now)
      # The turn runs in the background so a SIGTERM during it reaches the trap at once; the trap's
      # flag then ends the turn and the loop. A SIGTERM that lands between the log line above and the
      # wait sets the flag before the wait starts, and the wait would then sit through the whole turn,
      # so the flag is checked once more after the turn is spawned and the turn is killed at once.
      set +e
      timeout -k 5 "$budget" bash -c 'serve_turn "$1" "$2"' _ "$req" "$key" > "$resp.reply" 2>>"$HE_LOG_DIR/stderr.log" &
      tpid=$!
      { he_stop_check; [ "$stopping" -eq 0 ]; } || kill -TERM "$tpid" 2>/dev/null
      he_turn_wait "$tpid" || { wait "$tpid"; code=$?; }
      if { he_stop_check; [ "$stopping" -eq 1 ]; } && { [ "$code" -eq 143 ] || kill -0 "$tpid" 2>/dev/null; }; then
        log "turn $turn: SIGTERM during the turn; stopping the harness"
        kill -TERM "$tpid" 2>/dev/null; wait "$tpid" 2>/dev/null; code=143
      fi
      tpid=''
      set -e
      # A turn killed right after it was spawned may not have opened its reply file yet.
      reply=$(cat "$resp.reply" 2>/dev/null || true); rm -f "$resp.reply"
      ended=$(now)
      if [[ "$ended" < "$started" ]]; then ended=$started; fi
      detail=""
      case "$code" in
        0) ;;
        124|137) code=124; detail="wall clock exceeded (${budget}s)"; reply="" ;;
        3) detail="model error"; reply="" ;;
        143) detail="stopped by SIGTERM during the turn"; code=2; reply="" ;;
        *) detail="harness error (inner exit $code)"; code=2; reply="" ;;
      esac
      jq -n --argjson turn "$turn" --argjson exit "$code" --arg reply "$reply" --arg started "$started" --arg ended "$ended" --arg detail "$detail" \
        '{turn:$turn, exit:$exit, reply_text:(if $exit == 0 then $reply else null end), started_at:$started, ended_at:$ended} + (if $detail == "" then {} else {detail:$detail} end)' \
        > "$resp.tmp"
      mv "$resp.tmp" "$resp"
      log "turn $turn: exit $code${detail:+ ($detail)}"
    done
    sleep 0.25
  done
  log "serve: stopped on signal"
  exit 0
}

case "${1:-run}" in
  run)
    if [ -n "${HE_TURN1_ENVELOPE_FILE:-}" ]; then
      log "HE-XHANDOFF-001 HE_TURN1_ENVELOPE_FILE is applied for the serve entry only"
      exit 2
    fi
    ;;
  serve) serve ;;
  *) log "unknown entry point: ${1:-}; only 'run' and 'serve' are implemented (see docs/adapters.md)"; exit 2 ;;
esac

# ---- run: one headless turn from instruction.md ---------------------------------------------------

instruction="$HE_WORKSPACE_DIR/instruction.md"
if [ ! -r "$instruction" ]; then
  log "no readable $instruction"
  exit 2
fi
text=$(cat "$instruction")

if [[ "$text" == *"[fake:harness_error]"* ]]; then
  log "instruction asks for a harness error"
  exit 2
fi

# State lives in /harness-state, like a real harness's HOME.
printf '{"trial":"%s","turns":1,"model":"%s"}\n' "$HE_TRIAL_ID" "${HE_MODEL_NAME:-none}" > "$HE_SESSION_STATE_DIR/fake/session.json"

turn() {
  if [[ "$text" =~ \[fake:sleep\ ([0-9]+)\] ]]; then
    sleep "${BASH_REMATCH[1]}"
  fi
  if [[ "$text" == *"[fake:model_error]"* ]]; then
    echo "metering proxy: refused" >&2
    return 3
  fi
  if [[ "$text" == *"hello.txt"* ]]; then
    printf 'hello' > "$HE_WORKSPACE_DIR/hello.txt"
  fi
  echo "fake turn complete"
}

export text HE_WORKSPACE_DIR
set +e
timeout -k 5 "$HE_TIME_BUDGET_S" bash -c "$(declare -f turn); turn"
code=$?
set -e

case "$code" in
  0) log "completed"; exit 0 ;;
  124|137) log "wall clock exceeded (HE_TIME_BUDGET_S=$HE_TIME_BUDGET_S)"; exit 124 ;;
  3) log "model error"; exit 3 ;;
  *) log "harness error (inner exit $code)"; exit 2 ;;
esac
