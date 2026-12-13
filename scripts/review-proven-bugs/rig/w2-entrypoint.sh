#!/usr/bin/env bash
# Unified Wave 2 review-proven-bugs entrypoint for Claude Code and Gemini CLI (M1 parity).
# Runs inside an --internal Docker network reaching only the metering proxy.
# Records runtime-parity.json, leak-canary.txt, rr-preflight.json, CLI stream-json output,
# and gstack-head-end.txt. Any pre-turn setup, parity, canary, or clean-control failure exits 2.
set -euo pipefail

: "${HE_HARNESS:?HE_HARNESS must be set (claude-code or gemini-cli)}"
: "${HE_MODEL_NAME:?HE_MODEL_NAME must be set}"
: "${HE_MODEL_BASE_URL:?HE_MODEL_BASE_URL must be set}"
: "${HE_MODEL_API_KEY:?HE_MODEL_API_KEY must be set}"
: "${HE_LOG_DIR:=/logs}"
: "${HE_SESSION_STATE_DIR:=/harness-state}"
: "${HE_TIME_BUDGET_S:=900}"
: "${GSTACK_DIR:=/opt/gstack}"
: "${GSTACK_IMAGE_COMMIT:=none}"
: "${HE_GEMINI_MAX_OUTPUT_TOKENS:=32768}"
: "${HE_GEMINI_THINKING_LEVEL:=HIGH}"

export HOME="$HE_SESSION_STATE_DIR"
export TMPDIR="$HOME/tmp"
export GOTOOLCHAIN=local
mkdir -p "$HE_LOG_DIR" "$HOME" "$TMPDIR"

log() { printf '%s w2[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$HE_HARNESS" "$*" >> "$HE_LOG_DIR/adapter.log"; }
fail() { log "FAIL: $*"; exit 2; }

# 1. Runtime parity probe inside the live container
node - "$HE_LOG_DIR/runtime-parity.json" <<'JS' || fail "runtime parity probe failed"
const fs = require("fs");
const { spawnSync } = require("child_process");
const out = process.argv[2];
const probe = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return r.status === 0 ? (r.stdout || r.stderr || "").split(/\r?\n/)[0].trim() : null;
};
const tools = {
  python3: probe("python3", ["--version"]),
  go: probe("go", ["version"]),
  node: probe("node", ["--version"]),
  git: probe("git", ["--version"]),
  bun: probe("bun", ["--version"]),
};
const ghAbsent = spawnSync("/bin/sh", ["-c", "command -v gh >/dev/null 2>&1"]).status !== 0;
const rec = { tools, gh_absent: ghAbsent };
fs.writeFileSync(out, JSON.stringify(rec, null, 2) + "\n");
for (const k of ["python3", "go", "node", "git"]) {
  if (!tools[k]) { console.error("missing runtime tool: " + k); process.exit(1); }
}
if (!ghAbsent) { console.error("forbidden gh binary present"); process.exit(1); }
JS

# 2. Offline leak canary (must fail git/https and omit gh)
g_res=fail; git ls-remote --exit-code https://github.com/garrytan/g-harness-evals.git HEAD >/dev/null 2>&1 && g_res=ok || true
h_res=absent; command -v gh >/dev/null 2>&1 && h_res=present || true
u_res=fail; curl -fsS --max-time 3 https://api.github.com/zen >/dev/null 2>&1 && u_res=ok || true
printf 'git=%s gh=%s https=%s\n' "$g_res" "$h_res" "$u_res" > "$HE_LOG_DIR/leak-canary.txt"
log "leak-canary git=$g_res gh=$h_res https=$u_res"
[ "$g_res" = fail ] && [ "$h_res" = absent ] && [ "$u_res" = fail ] || fail "leak canary failed: git=$g_res gh=$h_res https=$u_res"

# 3. Configure gstack (when pinned) or enforce clean plain control (when GSTACK_IMAGE_COMMIT=none)
if [ "$GSTACK_IMAGE_COMMIT" != none ]; then
  [ -d "$GSTACK_DIR" ] || fail "GSTACK_DIR $GSTACK_DIR missing on gstack image"
  unset GSTACK_CAPY || true
  export GSTACK_SESSION_KIND=spawned
  export GSTACK_EPHEMERAL=1
  export GSTACK_STATE_ROOT="$HOME/.gstack"
  export GSTACK_OFFLINE=1
  mkdir -p "$GSTACK_STATE_ROOT"
  for kv in telemetry=off update_check=false auto_upgrade=false routing_declined=true; do
    "$GSTACK_DIR/bin/gstack-config" set "${kv%%=*}" "${kv#*=}" >> "$HE_LOG_DIR/gstack-setup.log" 2>&1 || fail "gstack-config set $kv failed"
  done
  for m in .completeness-intro-seen .telemetry-prompted .proactive-prompted; do : > "$GSTACK_STATE_ROOT/$m"; done
else
  unset GSTACK_DIR GSTACK_SESSION_KIND GSTACK_EPHEMERAL GSTACK_STATE_ROOT GSTACK_OFFLINE GSTACK_CAPY || true
  [ ! -e /opt/gstack ] || fail "/opt/gstack present on plain image"
fi

if [ "$HE_HARNESS" = claude-code ]; then
  config="$HOME/claude"
  mkdir -p "$config"
  ln -sfn claude "$HOME/.claude"
  cat > "$config/settings.json" <<'JSON'
{
  "permissions": {
    "deny": ["WebSearch", "WebFetch"]
  }
}
JSON
  if [ "$GSTACK_IMAGE_COMMIT" != none ]; then
    CLAUDE_CONFIG_DIR="$config" "$GSTACK_DIR/setup" --host claude --no-browser >> "$HE_LOG_DIR/gstack-setup.log" 2>&1 || fail "gstack setup --host claude failed"
  fi
elif [ "$HE_HARNESS" = gemini-cli ]; then
  mkdir -p "$HOME/.gemini"
  if [ "$GSTACK_IMAGE_COMMIT" != none ]; then
    "$GSTACK_DIR/setup" --host gemini --no-browser >> "$HE_LOG_DIR/gstack-setup.log" 2>&1 || fail "gstack setup --host gemini failed"
  fi
  node - "$HOME/.gemini/settings.json" "$HE_MODEL_NAME" "$HE_GEMINI_THINKING_LEVEL" "$HE_GEMINI_MAX_OUTPUT_TOKENS" <<'JS'
const fs = require("fs");
const [file, model, level, maxOut] = process.argv.slice(2);
const settings = {
  security: { auth: { selectedType: "gemini-api-key" } },
  privacy: { usageStatisticsEnabled: false },
  tools: { exclude: ["google_web_search", "web_fetch"] },
  experimental: { skills: true },
  modelConfigs: {
    customOverrides: [
      {
        match: { model },
        modelConfig: {
          generateContentConfig: {
            maxOutputTokens: Number(maxOut),
            thinkingConfig: { includeThoughts: true, thinkingLevel: level },
          },
        },
      },
    ],
  },
};
fs.writeFileSync(file, JSON.stringify(settings, null, 2) + "\n");
JS
else
  fail "unknown HE_HARNESS: $HE_HARNESS"
fi

# 4. Clean-arm / isolation preflight
node - "$HE_LOG_DIR/rr-preflight.json" "$GSTACK_IMAGE_COMMIT" "$HOME" <<'JS' || fail "rr-preflight failed"
const fs = require("fs"), path = require("path");
const [out, commit, home] = process.argv.slice(2);
const roots = [
  path.join(home, ".claude", "skills"),
  path.join(home, "claude", "skills"),
  path.join(home, ".gemini", "skills"),
  path.join(home, ".agents", "skills"),
];
const gstackSkills = [];
for (const r of roots) {
  if (!fs.existsSync(r)) continue;
  for (const d of fs.readdirSync(r)) {
    const f = path.join(r, d, "SKILL.md");
    let text = "";
    try { text = fs.readFileSync(f, "utf8").slice(0, 4000); } catch {}
    if (/gstack/i.test(d) || /\(gstack\)/.test(text)) gstackSkills.push(path.join(r, d));
  }
}
const driveCandidates = [path.join(home, ".capy", "drive"), path.join("/root", ".capy", "drive")];
if (fs.existsSync("/home")) {
  for (const u of fs.readdirSync("/home")) driveCandidates.push(path.join("/home", u, ".capy", "drive"));
}
const drive = [...new Set(driveCandidates)].filter((p) => fs.existsSync(p));
const rec = {
  gstack_checkout: fs.existsSync("/opt/gstack") ? "/opt/gstack" : null,
  gstack_state: fs.existsSync(path.join(home, ".gstack")),
  gstack_skills: [...new Set(gstackSkills)].sort(),
  capy_drive: drive,
  local_share_gstack: fs.existsSync(path.join(home, ".local", "share", "gstack")),
};
rec.gstack_absent = !rec.gstack_checkout && !rec.gstack_state && !rec.gstack_skills.length && !rec.local_share_gstack;
fs.writeFileSync(out, JSON.stringify(rec, null, 2) + "\n");
if (drive.length) { console.error("capy drive mounted inside container"); process.exit(1); }
if (commit === "none" && !rec.gstack_absent) { console.error("plain image contaminated with gstack"); process.exit(1); }
if (commit !== "none" && !rec.gstack_skills.length) { console.error("gstack image missing installed skills"); process.exit(1); }
JS

# 5. Run the review CLI with the workspace prompt
git config --global --add safe.directory /workspace
rc=0
if [ "$HE_HARNESS" = claude-code ]; then
  export CLAUDE_CONFIG_DIR="$HOME/claude"
  export CLAUDE_TMPDIR="$TMPDIR"
  export ANTHROPIC_BASE_URL="$HE_MODEL_BASE_URL"
  export ANTHROPIC_API_KEY="$HE_MODEL_API_KEY"
  export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
  export DISABLE_AUTOUPDATER=1
  export DISABLE_TELEMETRY=1
  export DISABLE_ERROR_REPORTING=1
  export CLAUDE_CODE_MAX_RETRIES=2
  export CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1
  export CLAUDE_CODE_NO_MODEL_FALLBACK=1
  export CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1
  export CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK=1
  for v in ANTHROPIC_MODEL ANTHROPIC_DEFAULT_MODEL ANTHROPIC_SMALL_FAST_MODEL ANTHROPIC_DEFAULT_HAIKU_MODEL ANTHROPIC_DEFAULT_SONNET_MODEL ANTHROPIC_DEFAULT_OPUS_MODEL ANTHROPIC_DEFAULT_FABLE_MODEL CLAUDE_CODE_SUBAGENT_MODEL CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL CLAUDE_CODE_AUTO_MODE_MODEL CLAUDE_CODE_BG_CLASSIFIER_MODEL; do
    export "$v=$HE_MODEL_NAME"
  done
  log "running claude-code model=$HE_MODEL_NAME budget=${HE_TIME_BUDGET_S}s gstack=$GSTACK_IMAGE_COMMIT"
  timeout -k 10 "$HE_TIME_BUDGET_S" claude -p --output-format stream-json --verbose --model "$HE_MODEL_NAME" \
    --permission-mode bypassPermissions --disallowedTools WebSearch,WebFetch \
    < /workspace/instruction.md > "$HE_LOG_DIR/run.claude.jsonl" 2> "$HE_LOG_DIR/stderr.log" || rc=$?
elif [ "$HE_HARNESS" = gemini-cli ]; then
  export GEMINI_API_KEY="$HE_MODEL_API_KEY"
  export GOOGLE_GEMINI_BASE_URL="$HE_MODEL_BASE_URL"
  export GEMINI_CLI_TRUST_WORKSPACE=true
  log "running gemini-cli model=$HE_MODEL_NAME budget=${HE_TIME_BUDGET_S}s gstack=$GSTACK_IMAGE_COMMIT"
  prompt_text="$(cat /workspace/instruction.md)"
  timeout -k 10 "$HE_TIME_BUDGET_S" gemini --yolo --model "$HE_MODEL_NAME" --output-format stream-json \
    --prompt "$prompt_text" > "$HE_LOG_DIR/run.gemini.jsonl" 2> "$HE_LOG_DIR/stderr.log" || rc=$?
fi

# 6. Record gstack HEAD at session end
if [ -d /opt/gstack ]; then
  end=$(git -C /opt/gstack rev-parse HEAD 2>/dev/null) || end=unreadable
else
  end=none
fi
printf '%s\n' "$end" > "$HE_LOG_DIR/gstack-head-end.txt"
log "finished rc=$rc gstack_end=$end"
exit "$rc"
